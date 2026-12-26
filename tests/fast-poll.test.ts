import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { Item } from "../src/modules/activity/index";
import {
  createItemRepository,
  createPendingPrChecksWatcher,
  PENDING_CHECK_INTERVAL_MS,
  PENDING_CHECK_MAX_WINDOW_MS,
} from "../src/modules/activity/server/index";
import { createDispatchService } from "../src/modules/dispatch/server/index";
import {
  createPlacementService,
  createProjectFoldersClient,
} from "../src/modules/placement/server/index";
import { configSchema } from "../src/modules/settings/index";
import { createConfigRepository } from "../src/modules/settings/server/index";

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
  vi.useRealTimers();
});

function makeKv() {
  const store = new Map<string, unknown>();
  return {
    store,
    kv: {
      get: async <T>(key: string) => store.get(key) as T | undefined,
      set: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      delete: async (key: string) => {
        store.delete(key);
      },
      list: async (prefix: string) =>
        [...store.keys()].filter((k) => k.startsWith(prefix)),
    },
  };
}

function makePrItem(overrides: Partial<Item> & { number: number }): Item {
  const num = overrides.number;
  return {
    id: `owner/repo:pr:${num}`,
    repo: "owner/repo",
    kind: "pr",
    number: num,
    author: "owner",
    title: `PR #${num}`,
    url: `https://github.com/owner/repo/pull/${num}`,
    updated: "2026-10-16T08:00:00Z",
    fingerprint: `fp-${num}`,
    status: "new",
    closed: false,
    headSha: `sha_${num}`,
    isDraft: false,
    prChecksState: "passing",
    prFiles: ["src/a.ts"],
    prChangedLines: 10,
    ...overrides,
  };
}

describe("pending PR checks watcher (5m cadence, 30m cap)", () => {
  it("makes zero GitHub requests when no in-work PR has pending checks (including untouched new PRs)", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const untouchedPending = makePrItem({
      number: 1,
      status: "new",
      prChecksState: "pending",
    });
    const workedPassing = makePrItem({
      number: 2,
      status: "waiting",
      threadId: "thr_2",
      prChecksState: "passing",
    });
    const donePending = makePrItem({
      number: 3,
      status: "done",
      threadId: "thr_3",
      prChecksState: "pending",
    });
    const rejectedPending = makePrItem({
      number: 4,
      status: "rejected",
      threadId: "thr_4",
      prChecksState: "pending",
    });
    const mutedPending = makePrItem({
      number: 5,
      status: "muted",
      threadId: "thr_5",
      prChecksState: "pending",
    });
    const items = new Map<string, Item>([
      [untouchedPending.id, untouchedPending],
      [workedPassing.id, workedPassing],
      [donePending.id, donePending],
      [rejectedPending.id, rejectedPending],
      [mutedPending.id, mutedPending],
    ]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
    });
    let fetchCalls = 0;
    let now = 1_000_000;
    const watcher = createPendingPrChecksWatcher({
      items,
      archivedRepos: new Set(),
      repository,
      getConfig: () => config,
      resolveGithubToken: async () => "tok",
      now: () => now,
      fetcher: async () => {
        fetchCalls++;
        return new Response("{}", { status: 200 });
      },
    });

    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    now += PENDING_CHECK_INTERVAL_MS * 2;
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    expect(fetchCalls).toBe(0);
  });

  it("polls an in-work pending PR every 5 minutes, stops after 30 minutes, and triggers automation when checks pass", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const inWorkPr = makePrItem({
      number: 10,
      status: "waiting",
      threadId: "thr_10",
      takeoverPending: true,
      prChecksState: "pending",
    });
    const items = new Map<string, Item>([[inWorkPr.id, inWorkPr]]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
      prAutomation: { enabled: true, requiredChecks: [] },
    });

    let now = 10_000_000;
    let conclusion: "in_progress" | "success" = "in_progress";
    let fetchCalls = 0;
    const triggeredSets: string[][] = [];
    const makeWatcher = () =>
      createPendingPrChecksWatcher({
        items,
        archivedRepos: new Set(),
        repository,
        kv,
        getConfig: () => config,
        resolveGithubToken: async () => "tok",
        now: () => now,
        onChanges: async (changedIds) => {
          triggeredSets.push([...changedIds]);
        },
        fetcher: async (input) => {
          fetchCalls++;
          const url = new URL(String(input));
          if (url.pathname.endsWith("/check-runs")) {
            return new Response(
              JSON.stringify({
                check_runs: [
                  {
                    name: "ci",
                    status: conclusion === "success" ? "completed" : "in_progress",
                    conclusion: conclusion === "success" ? "success" : null,
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (url.pathname.endsWith("/status")) {
            return new Response(JSON.stringify({ state: "pending", statuses: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({ workflow_runs: [] }), { status: 200 });
        },
      });
    let watcher = makeWatcher();

    // t=0: registers watch window, makes 0 requests.
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    expect(fetchCalls).toBe(0);

    // t=4m: before 5m interval, still 0 requests.
    now += 4 * 60_000;
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    expect(fetchCalls).toBe(0);

    // t=5m: first check runs.
    now += 60_000;
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 1, changed: 0 });
    const callsAfterFirst = fetchCalls;
    expect(callsAfterFirst).toBeGreaterThan(0);

    // t=31m: beyond 30m cap even after reload (fresh watcher reading KV), still 0 extra requests.
    now = 10_000_000 + PENDING_CHECK_MAX_WINDOW_MS + 60_000;
    watcher = makeWatcher();
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    now += PENDING_CHECK_INTERVAL_MS;
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    expect(fetchCalls).toBe(callsAfterFirst);

    // New headSha starts a fresh 30m watch window and flips pending -> passing -> scoped onChanges(changedIds)!
    items.set(inWorkPr.id, { ...inWorkPr, headSha: "sha_10_new", prChecksState: "pending" });
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 0, changed: 0 });
    now += PENDING_CHECK_INTERVAL_MS;
    conclusion = "success";
    expect(await watcher.pollPendingPrChecks()).toEqual({ checked: 1, changed: 1 });
    expect(items.get(inWorkPr.id)?.prChecksState).toBe("passing");
    expect(triggeredSets).toEqual([[inWorkPr.id]]);
  });

  it("resumes pending releases on startup and preserves frequent nextCheck across reload with zero GitHub poll requests", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-26T10:30:00Z"));
    let fetchCalls = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (url.pathname === "/repos/owner/repo" && method === "GET")
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      if (url.pathname.includes("/pulls/") && url.pathname.endsWith("/commits"))
        return new Response(JSON.stringify([]), { status: 200 });
      if (url.pathname.includes("/releases/tags/"))
        return new Response("Not Found", { status: 404 });
      if (method === "POST" && url.pathname.endsWith("/releases"))
        return new Response(JSON.stringify({ id: 1, tag_name: "v1.0.1", html_url: "https://github.com/owner/repo/releases/tag/v1.0.1" }), { status: 201 });
      if (url.pathname.endsWith("/comments") && method === "GET")
        return new Response(JSON.stringify([]), { status: 200 });
      if (url.pathname.endsWith("/comments") && method === "POST")
        return new Response(JSON.stringify({ id: 2 }), { status: 201 });
      fetchCalls++;
      return new Response(JSON.stringify([]), { status: 200 });
    };

    const releaseCalls: string[] = [];
    const h = createFakePluginHost({
      settings: { githubToken: "tok" },
      experimental_callHostRpc: async (call: any) => {
        if (call.method === "inspect") return { path: call.input.path };
        if (call.method === "release") {
          releaseCalls.push(call.input.repo);
          return {
            status: "released",
            version: "1.0.1",
            tagName: "v1.0.1",
            bump: "patch",
            releaseSha: "rel_1",
            changelogBody: "- fix (#49, @alice)",
            releasedMergeShas: ["merge_sha_49"],
            releasedPrNumbers: [49],
          };
        }
        return { status: "running", pluginId: "repo", version: "1.0.1" };
      },
      sdk: {
        plugins: {
          list: async () => ({ plugins: [] }),
          callRpc: async () => ({
            sections: [
              {
                id: "sec_1",
                kind: "folder",
                name: "repo",
                projectId: "project",
                hostId: "host",
                path: "/work/repo",
              },
            ],
          }),
        },
        threads: {
          get: async ({ threadId }: any) => makeThreadResponse({ id: threadId, status: "idle" }),
        },
      },
    } as any);

    await h.bb.storage.kv.set(
      "config",
      configSchema.parse({
        owner: "owner",
        repositories: ["owner/repo"],
        projectId: "project",
        hostId: "host",
        checkouts: { "owner/repo": "/work/repo" },
        intervalMinutes: 120,
        schedule: { mode: "frequent" },
        marketplace: false,
      }),
    );
    await h.bb.storage.kv.set("meta", {
      lastCheck: "2026-12-26T10:00:00.000Z",
      errors: [],
      authenticated: true,
      remaining: 4990,
    });
    const pendingPr = makePrItem({
      number: 49,
      closed: true,
      status: "waiting",
      mergedAt: "2026-12-26T10:05:00.000Z",
      mergeCommitSha: "merge_sha_49",
    });
    await h.bb.storage.kv.set(`item:${pendingPr.id}`, pendingPr);

    await plugin(h.bb);
    try {
      // Real nextCheck is lastCheck (10:00) + 120m = 12:00 (not 10:30 + 120m = 12:30).
      const snap = (await h.harness.behavior.callRpc("list", null)) as any;
      expect(snap.nextCheck).toBe("2026-12-26T12:00:00.000Z");

      // Startup resumes pending release immediately without running a GitHub repo poll!
      await h.harness.behavior.runService("startup").done;
      await vi.waitFor(async () => {
        const after = (await h.harness.behavior.callRpc("list", null)) as any;
        expect(after.items[0].status).toBe("done");
      });
      expect(releaseCalls).toEqual(["owner/repo"]);
      expect(fetchCalls).toBe(0);
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });
});

describe("parallel PR review orchestrator", () => {
  async function setupOrchestrator(initialItems: Item[]) {
    const { kv } = makeKv();
    const itemRepo = createItemRepository({ kv });
    const items = new Map<string, Item>(initialItems.map((i) => [i.id, i]));
    let config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
      hostId: "host",
      checkouts: { "owner/repo": "/work/repo" },
    });
    const spawned: Array<{ id: string; metadata: any }> = [];
    const threadStatuses = new Map<string, string>();
    const logs: string[] = [];

    const threads = {
      spawn: async (input: any) => {
        const id = `thr_${spawned.length + 1}`;
        spawned.push({ id, metadata: input.pluginMetadata });
        threadStatuses.set(id, "active");
        return { id } as any;
      },
      get: async ({ threadId }: { threadId: string }) =>
        makeThreadResponse({
          id: threadId,
          status: (threadStatuses.get(threadId) ?? "idle") as any,
        }),
      send: async () => ({ ok: true }) as any,
      stop: async () => ({ ok: true }) as any,
    };

    const plugins = {
      list: async () => ({ plugins: [] }),
      callRpc: async (args: any) => {
        if (args.method === "sections_list")
          return {
            sections: [
              {
                id: "folder",
                projectId: "project",
                hostId: "host",
                name: "repo",
                parentId: null,
                path: "/work/repo",
                kind: "folder",
              },
              {
                id: "pr-group",
                projectId: "project",
                hostId: "host",
                name: "PR",
                parentId: "folder",
                path: "/work/repo",
                kind: "group",
              },
            ],
          };
        return { ok: true };
      },
    };

    const projectFolders = createProjectFoldersClient(plugins as any);
    const placementService = createPlacementService({
      projectFolders,
      kv,
      threads: threads as any,
    });
    const configRepo = createConfigRepository({
      kv,
      settings: { get: async () => undefined } as any,
      plugins: plugins as any,
    });

    const hostCalls: Array<{ method: string; input: any }> = [];
    const dispatch = createDispatchService({
      plugins: plugins as any,
      threads: threads as any,
      realtime: { publish: () => {} } as any,
      host: {
        call: async (method: any, input: any) => {
          hostCalls.push({ method, input });
          if (method === "release")
            return {
              status: "released",
              version: "1.0.1",
              tagName: "v1.0.1",
              releaseSha: "rel_sha",
              bump: "patch",
              changelogBody: "## 1.0.1",
              releasedMergeShas: (input.prs ?? []).map(
                (p: any) => p.mergeCommitSha,
              ),
              releasedPrNumbers: (input.prs ?? []).map((p: any) => p.number),
            } as any;
          if (method === "update_hub")
            return {
              status: "running",
              pluginId: "repo",
              version: input.expectedVersion,
            } as any;
          return { path: input.path } as any;
        },
      },
      kv,
      configRepo,
      itemRepo,
      projectFolders,
      placementService,
      pollService: {
        poll: async () => ({
          lastCheck: null,
          errors: [],
          authenticated: true,
          remaining: 5000,
          limits: {},
        }),
      },
      items,
      archivedRepos: new Set(),
      lifecycle: new AbortController(),
      getConfig: () => config,
      setConfig: (next) => {
        config = next;
      },
      getMeta: () => ({
        lastCheck: null,
        errors: [],
        authenticated: true,
        remaining: 5000,
        limits: {},
      }),
      setMeta: () => {},
      getScheduledAt: () => null,
      setScheduledAt: () => {},
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname === "/repos/owner/repo")
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        if (method === "GET" && url.pathname.includes("/releases/tags/"))
          return new Response("Not Found", { status: 404 });
        if (method === "POST" && url.pathname.endsWith("/releases"))
          return new Response(JSON.stringify({ id: 1, tag_name: "v1.0.1", html_url: "https://github.com/owner/repo/releases/tag/v1.0.1" }), { status: 201 });
        if (method === "POST" && url.pathname.endsWith("/comments"))
          return new Response(JSON.stringify({ id: 9 }), { status: 201 });
        return new Response(JSON.stringify([]), { status: 200 });
      },
      logger: {
        info: (m) => logs.push(m),
        warn: (m) => logs.push(m),
        error: (m) => logs.push(m),
      },
    });

    return { dispatch, items, spawned, threadStatuses, logs, hostCalls };
  }

  it("dispatches up to 3 concurrent reviews in the same repo, defers the 4th until a slot frees, and is not blocked by awaiting_decision", async () => {
    const waitingOwner = makePrItem({
      number: 1,
      status: "awaiting_decision",
      lastReviewedSha: "sha_1",
      reviewVerdict: "needs_owner",
    });
    const pr2 = makePrItem({ number: 2 });
    const pr3 = makePrItem({ number: 3 });
    const pr4 = makePrItem({ number: 4 });
    const pr5 = makePrItem({ number: 5 });

    const { dispatch, items, spawned, threadStatuses, logs } =
      await setupOrchestrator([waitingOwner, pr2, pr3, pr4, pr5]);

    await dispatch.runPrAutomation();

    expect(spawned).toHaveLength(3);
    expect(spawned.map((s) => s.metadata.phase)).toEqual([
      "review",
      "review",
      "review",
    ]);
    expect(items.get(pr2.id)?.status).toBe("analysis");
    expect(items.get(pr3.id)?.status).toBe("analysis");
    expect(items.get(pr4.id)?.status).toBe("analysis");
    expect(items.get(pr5.id)?.status).toBe("new");
    expect(
      logs.some(
        (l) => l.includes("[orchestrator]") && l.includes("activeReviews=3/3"),
      ),
    ).toBe(true);

    const pr2ThreadId = items.get(pr2.id)!.threadId!;
    threadStatuses.set(pr2ThreadId, "idle");
    items.set(pr2.id, {
      ...items.get(pr2.id)!,
      status: "done",
      closed: true,
      lastReviewedSha: "sha_2",
      reviewVerdict: "approve_auto",
    });

    await dispatch.runPrAutomation();
    expect(spawned).toHaveLength(4);
    expect(spawned[3].metadata.phase).toBe("review");
    expect(items.get(pr5.id)?.status).toBe("analysis");
  });

  it("allows maintainer_takeover on one PR without blocking review on another PR in the same repo", async () => {
    const takeoverPr = makePrItem({
      number: 11,
      status: "waiting",
      lastReviewedSha: "sha_11",
      reviewVerdict: "request_changes",
      reviewRounds: 3,
    });
    const reviewPr = makePrItem({
      number: 12,
      status: "new",
    });

    const { dispatch, items, spawned } = await setupOrchestrator([
      takeoverPr,
      reviewPr,
    ]);

    await dispatch.runPrAutomation();
    expect(spawned).toHaveLength(2);
    expect(spawned.map((s) => s.metadata.phase)).toEqual([
      "maintainer_takeover",
      "review",
    ]);
    expect(items.get(takeoverPr.id)?.status).toBe("implementing");
    expect(items.get(reviewPr.id)?.status).toBe("analysis");
  });

  it("runs scripted non-LLM release once per repository for pending merged PRs without spawning LLM threads", async () => {
    const merged1 = makePrItem({
      number: 20,
      closed: true,
      status: "waiting",
      mergedAt: "2026-10-16T10:00:00Z",
      mergeCommitSha: "merge_sha_20",
    });
    const merged2 = makePrItem({
      number: 21,
      closed: true,
      status: "waiting",
      mergedAt: "2026-10-16T10:05:00Z",
      mergeCommitSha: "merge_sha_21",
    });

    const { dispatch, spawned, hostCalls } = await setupOrchestrator([
      merged1,
      merged2,
    ]);

    await dispatch.runPrAutomation();
    await dispatch.waitForReleaseIdle();
    expect(spawned).toHaveLength(0);
    const releaseCalls = hostCalls.filter((c) => c.method === "release");
    expect(releaseCalls).toHaveLength(1);
    expect(releaseCalls[0].input.prs.map((p: any) => p.number)).toEqual([
      20, 21,
    ]);
  });

  it("starts release in background without blocking runPrAutomation or waiting for another PR's fixer agent", async () => {
    let releaseStarted!: () => void;
    const startedPromise = new Promise<void>((r) => {
      releaseStarted = r;
    });
    let unblockRelease!: () => void;
    const releaseGate = new Promise<void>((r) => {
      unblockRelease = r;
    });

    const mergedPr = makePrItem({
      number: 49,
      closed: true,
      status: "waiting",
      mergedAt: "2026-10-16T10:00:00Z",
      mergeCommitSha: "merge_sha_49",
    });
    const fixerPr = makePrItem({
      number: 51,
      status: "implementing",
      threadId: "thr_reviewer_51",
      fixerThreadId: "thr_fixer_51",
      lastTakeoverSha: "sha_51",
    });

    const { kv } = makeKv();
    await kv.set("pr-run:thr_fixer_51", {
      phase: "maintainer_takeover",
      itemId: fixerPr.id,
      headSha: "sha_51",
    });
    const items = new Map<string, Item>([
      [mergedPr.id, mergedPr],
      [fixerPr.id, fixerPr],
    ]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
      hostId: "host",
      checkouts: { "owner/repo": "/tmp/repo" },
      prAutomation: {
        enabled: true,
        autoReleaseOnMergedPr: true,
      },
    });
    const hostCalls: string[] = [];
    const dispatch = createDispatchService({
      plugins: { list: async () => ({ plugins: [] }), callRpc: async () => ({}) } as any,
      threads: {
        get: async ({ threadId }: any) => ({
          id: threadId,
          status: threadId === "thr_fixer_51" ? "active" : "idle",
        }),
        spawn: async () => {
          throw new Error("should not spawn");
        },
      } as any,
      realtime: { publish: () => {} } as any,
      host: {
        call: async (method: string, input: any) => {
          hostCalls.push(method);
          if (method === "inspect") return { path: input.path };
          if (method === "release") {
            releaseStarted();
            await releaseGate;
            return {
              status: "released",
              version: "0.26.1",
              tagName: "v0.26.1",
              bump: "patch",
              releaseSha: "rel_49",
              changelogBody: "- fix (#49, @alice)",
              releasedMergeShas: ["merge_sha_49"],
              releasedPrNumbers: [49],
            };
          }
          return { status: "running", pluginId: "repo", version: "0.26.1" };
        },
      } as any,
      kv,
      configRepo: {
        saveConfig: async (c) => c,
        resolveGithubToken: async () => "tok",
      },
      itemRepo: createItemRepository({ kv }),
      projectFolders: {
        list: async () => [
          {
            id: "sec_1",
            kind: "folder",
            name: "repo",
            projectId: "project",
            hostId: "host",
            path: "/tmp/repo",
          },
        ],
      } as any,
      placementService: {} as any,
      pollService: { poll: async () => ({} as any) },
      items,
      archivedRepos: new Set(),
      lifecycle: new AbortController(),
      getConfig: () => config,
      setConfig: () => {},
      getMeta: () => ({
        lastCheck: null,
        errors: [],
        authenticated: true,
        remaining: 5000,
        limits: {},
      }),
      setMeta: () => {},
      getScheduledAt: () => null,
      setScheduledAt: () => {},
      fetcher: async (input, init) => {
        const url = new URL(String(input));
        const method = (init?.method ?? "GET").toUpperCase();
        if (method === "GET" && url.pathname === "/repos/owner/repo")
          return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
        if (method === "GET" && url.pathname.includes("/releases/tags/"))
          return new Response("Not Found", { status: 404 });
        if (method === "POST" && url.pathname.endsWith("/releases"))
          return new Response(
            JSON.stringify({ id: 1, tag_name: "v0.26.1", html_url: "https://github.com/owner/repo/releases/tag/v0.26.1" }),
            { status: 201 },
          );
        if (method === "GET" && url.pathname.endsWith("/comments"))
          return new Response(JSON.stringify([]), { status: 200 });
        if (method === "POST" && url.pathname.endsWith("/comments"))
          return new Response(JSON.stringify({ id: 9 }), { status: 201 });
        return new Response(JSON.stringify([]), { status: 200 });
      },
    });

    await dispatch.runPrAutomation();
    await startedPromise;
    expect(hostCalls).toContain("release");
    expect(items.get(mergedPr.id)?.status).toBe("waiting");

    unblockRelease();
    await dispatch.waitForReleaseIdle();
    expect(items.get(mergedPr.id)).toMatchObject({
      status: "done",
      releasedMergeSha: "merge_sha_49",
    });
  });
});
