import { afterEach, describe, expect, it } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { Item } from "../src/modules/activity/index";
import {
  createFastPollService,
  createItemRepository,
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

describe("fast-poll service", () => {
  it("uses 1 ETag request per repo and skips PR detail fetches on 304 Not Modified", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const items = new Map<string, Item>();
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
    });

    const requests: Array<{ path: string; ifNoneMatch?: string | null }> = [];
    let pollListCalls = 0;

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const path = url.pathname + url.search;
      const headers = new Headers(init?.headers);
      requests.push({ path, ifNoneMatch: headers.get("if-none-match") });

      if (url.pathname === "/repos/owner/repo/pulls") {
        pollListCalls++;
        if (pollListCalls === 2) return new Response(null, { status: 304 });
        return new Response(
          JSON.stringify([
            {
              id: 10,
              number: 10,
              title: "PR #10",
              state: "open",
              draft: false,
              user: { login: "owner" },
              html_url: "https://github.com/owner/repo/pull/10",
              updated_at: "2026-10-16T08:00:00Z",
              head: { sha: "sha_10" },
            },
          ]),
          { status: 200, headers: { ETag: '"pulls-etag-1"' } },
        );
      }
      if (url.pathname === "/repos/owner/repo/pulls/10")
        return new Response(
          JSON.stringify({
            id: 10,
            number: 10,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            head: { sha: "sha_10" },
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/pulls/10/files")
        return new Response(
          JSON.stringify([{ filename: "src/a.ts", additions: 5, deletions: 1 }]),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_10/check-runs")
        return new Response(
          JSON.stringify({
            check_runs: [
              { name: "test (ubuntu)", status: "completed", conclusion: "success" },
              { name: "test (windows)", status: "completed", conclusion: "success" },
              { name: "test (macos)", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_10/status")
        return new Response(JSON.stringify({ state: "success" }), { status: 200 });
      if (url.pathname === "/repos/owner/repo/pulls/10/reviews")
        return new Response(JSON.stringify([]), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const logs: string[] = [];
    const fastPoller = createFastPollService({
      items,
      archivedRepos: new Set(),
      repository,
      getConfig: () => config,
      resolveGithubToken: async () => "tok",
      commitUpdate: async (fn) => fn(),
      fetcher,
      logger: { info: (m) => logs.push(m) },
    });

    const first = await fastPoller.fastPoll();
    expect(first.repos).toBe(1);
    expect(first.cacheHits304).toBe(0);
    expect(first.changedPrs).toBe(1);
    expect(items.get("owner/repo:pr:10")?.headSha).toBe("sha_10");

    requests.length = 0;
    const second = await fastPoller.fastPoll();
    expect(second.repos).toBe(1);
    expect(second.cacheHits304).toBe(1);
    expect(second.changedPrs).toBe(0);
    expect(requests).toHaveLength(1);
    expect(requests[0].ifNoneMatch).toBe('"pulls-etag-1"');
    expect(logs.some((l) => l.includes("[fast-poll]") && l.includes("cacheHits304=1"))).toBe(true);
  });

  it("fetches details ONLY for changed PRs on 200 response, leaving unchanged PRs untouched", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const unchanged = makePrItem({
      number: 1,
      headSha: "sha_1",
      updated: "2026-10-16T08:00:00Z",
      prChecksState: "passing",
    });
    const toChange = makePrItem({
      number: 2,
      headSha: "sha_2_old",
      updated: "2026-10-16T08:00:00Z",
      prChecksState: "passing",
    });
    const items = new Map<string, Item>([
      [unchanged.id, unchanged],
      [toChange.id, toChange],
    ]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
    });

    const requestedPaths: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      requestedPaths.push(url.pathname);
      if (url.pathname === "/repos/owner/repo/pulls")
        return new Response(
          JSON.stringify([
            {
              id: 1,
              number: 1,
              title: "PR #1",
              state: "open",
              draft: false,
              user: { login: "owner" },
              html_url: "https://github.com/owner/repo/pull/1",
              updated_at: "2026-10-16T08:00:00Z",
              head: { sha: "sha_1" },
            },
            {
              id: 2,
              number: 2,
              title: "PR #2",
              state: "open",
              draft: false,
              user: { login: "owner" },
              html_url: "https://github.com/owner/repo/pull/2",
              updated_at: "2026-10-16T09:00:00Z",
              head: { sha: "sha_2_new" },
            },
          ]),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/pulls/2")
        return new Response(
          JSON.stringify({
            id: 2,
            number: 2,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            head: { sha: "sha_2_new" },
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/pulls/2/files")
        return new Response(
          JSON.stringify([{ filename: "src/b.ts", additions: 3, deletions: 0 }]),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_2_new/check-runs")
        return new Response(
          JSON.stringify({
            check_runs: [
              { name: "test (ubuntu)", status: "completed", conclusion: "success" },
              { name: "test (windows)", status: "completed", conclusion: "success" },
              { name: "test (macos)", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_2_new/status")
        return new Response(JSON.stringify({ state: "success" }), { status: 200 });
      if (url.pathname === "/repos/owner/repo/pulls/2/reviews")
        return new Response(JSON.stringify([]), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const fastPoller = createFastPollService({
      items,
      archivedRepos: new Set(),
      repository,
      getConfig: () => config,
      resolveGithubToken: async () => "tok",
      commitUpdate: async (fn) => fn(),
      fetcher,
    });

    const result = await fastPoller.fastPoll();
    expect(result.changedPrs).toBe(1);
    expect(items.get(toChange.id)?.headSha).toBe("sha_2_new");
    expect(requestedPaths.some((p) => p.includes("/pulls/1"))).toBe(false);
    expect(requestedPaths.some((p) => p.includes("/pulls/2"))).toBe(true);
  });

  it("polls pending checks even on 304 and triggers review when checks flip pending -> passing", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const pendingPr = makePrItem({
      number: 5,
      headSha: "sha_5",
      prChecksState: "pending",
      status: "new",
    });
    const items = new Map<string, Item>([[pendingPr.id, pendingPr]]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
    });

    // Seed ETag cache for the PR list so fastPoll gets 304 immediately
    await repository.setCache(
      "/repos/owner/repo/pulls?state=open&sort=updated&direction=desc&per_page=30",
      { etag: '"etag-5"', data: [] },
    );

    let onChangesCalled = 0;
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/repo/pulls")
        return new Response(null, { status: 304 });
      if (url.pathname === "/repos/owner/repo/commits/sha_5/check-runs")
        return new Response(
          JSON.stringify({
            check_runs: [
              { name: "test (ubuntu)", status: "completed", conclusion: "success" },
              { name: "test (windows)", status: "completed", conclusion: "success" },
              { name: "test (macos)", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_5/status")
        return new Response(JSON.stringify({ state: "success" }), { status: 200 });
      return new Response("not found", { status: 404 });
    };

    const fastPoller = createFastPollService({
      items,
      archivedRepos: new Set(),
      repository,
      getConfig: () => config,
      resolveGithubToken: async () => "tok",
      commitUpdate: async (fn) => fn(),
      onChanges: async () => {
        onChangesCalled++;
      },
      fetcher,
    });

    const result = await fastPoller.fastPoll();
    expect(result.cacheHits304).toBe(1);
    expect(result.pendingChecksChecked).toBe(1);
    expect(items.get(pendingPr.id)?.prChecksState).toBe("passing");
    expect(onChangesCalled).toBe(1);
  });

  it("does NOT wait for an in-flight slow full poll", async () => {
    let releaseFullPoll!: () => void;
    const fullPollBlocked = new Promise<void>((resolve) => {
      releaseFullPoll = resolve;
    });
    let fullPollStarted!: () => void;
    const fullPollIsRunning = new Promise<void>((resolve) => {
      fullPollStarted = resolve;
    });

    let spawnedCount = 0;
    const h = createFakePluginHost({
      pluginId: "repo-pulse",
      experimental_callHostRpc: async (call: any) =>
        call.method === "scan"
          ? { "owner/repo": "/work/repo" }
          : { path: call.input.path },
      sdk: {
        plugins: {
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
        },
        threads: {
          spawn: async () => {
            spawnedCount++;
            return { id: `thr_fast_${spawnedCount}` } as any;
          },
          get: async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({ id: threadId, status: "active" }),
        },
      },
    });

    await plugin(h.bb);
    await h.harness.behavior.callRpc(
      "save_config",
      configSchema.parse({
        owner: "owner",
        repositories: ["owner/repo"],
        projectId: "project",
        hostId: "host",
        checkouts: { "owner/repo": "/work/repo" },
      }),
    );

    // Seed a pending PR so fast-poll can flip it to passing and trigger review
    const pendingPr = makePrItem({
      number: 9,
      headSha: "sha_9",
      prChecksState: "pending",
      status: "new",
    });
    await h.bb.storage.kv.set("item:" + pendingPr.id, pendingPr);
    const reloaded = await h.harness.lifecycle.reload(plugin);

    globalThis.fetch = async (input) => {
      const url = new URL(String(input));
      // Full poll calls /repos/owner/repo first — block it on deferred promise!
      if (url.pathname === "/repos/owner/repo") {
        fullPollStarted();
        await fullPollBlocked;
        return new Response(
          JSON.stringify({ default_branch: "main", archived: false }),
          { status: 200 },
        );
      }
      if (url.pathname === "/repos/owner/repo/issues")
        return new Response(JSON.stringify([]), { status: 200 });
      if (url.pathname === "/repos/owner/repo/pulls")
        return new Response(
          JSON.stringify([
            {
              id: 9,
              number: 9,
              title: "PR #9",
              state: "open",
              draft: false,
              user: { login: "owner" },
              html_url: "https://github.com/owner/repo/pull/9",
              updated_at: "2026-10-16T08:00:00Z",
              head: { sha: "sha_9" },
            },
          ]),
          { status: 200, headers: { ETag: '"fast-9"' } },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_9/check-runs")
        return new Response(
          JSON.stringify({
            check_runs: [
              { name: "test (ubuntu)", status: "completed", conclusion: "success" },
              { name: "test (windows)", status: "completed", conclusion: "success" },
              { name: "test (macos)", status: "completed", conclusion: "success" },
            ],
          }),
          { status: 200 },
        );
      if (url.pathname === "/repos/owner/repo/commits/sha_9/status")
        return new Response(JSON.stringify({ state: "success" }), { status: 200 });
      return new Response(JSON.stringify([]), { status: 200 });
    };

    // Start slow full poll (do NOT await)
    const slowRefreshPromise = reloaded.harness.behavior.callRpc(
      "refresh",
      null,
    );
    await fullPollIsRunning;

    // Trigger fast-poll schedule while full poll is still blocked!
    const fastSchedule = reloaded.harness.registrations.schedules.find(
      (s) => s.name === "fast-poll",
    );
    expect(fastSchedule).toBeDefined();
    let fastFinished = false;
    await reloaded.harness.behavior.runSchedule("fast-poll");
    fastFinished = true;

    // Fast-poll completed AND dispatched review while slowRefreshPromise is STILL pending!
    expect(fastFinished).toBe(true);
    expect(spawnedCount).toBe(1);

    // Now unblock full poll and clean up
    releaseFullPoll();
    await slowRefreshPromise;
    await reloaded.harness.lifecycle.dispose();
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

    // PRs #2, #3, #4 dispatched concurrently; #5 deferred due to 3-review cap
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

    // Free one review slot (PR #2 completes and is resolved)
    const pr2ThreadId = items.get(pr2.id)!.threadId!;
    threadStatuses.set(pr2ThreadId, "idle");
    items.set(pr2.id, {
      ...items.get(pr2.id)!,
      status: "done",
      closed: true,
      lastReviewedSha: "sha_2",
      reviewVerdict: "approve_auto",
    });

    // Now PR #5 dispatches into the freed slot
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

    // runPrAutomation returns immediately while release is still blocked in background!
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

  it("fast-poll picks up persisted pending releases, 24h reminders, and 48h takeovers on 304 after restart", async () => {
    const runWithItem = async (item: Item) => {
      const { kv } = makeKv();
      const repository = createItemRepository({ kv });
      const items = new Map<string, Item>([[item.id, item]]);
      const config = configSchema.parse({
        owner: "owner",
        repositories: ["owner/repo"],
        projectId: "project",
      });
      await repository.setCache(
        "/repos/owner/repo/pulls?state=open&sort=updated&direction=desc&per_page=30",
        { etag: '"e1"', data: [] },
      );
      let onChangesCalls = 0;
      const fastPoller = createFastPollService({
        items,
        archivedRepos: new Set(),
        repository,
        getConfig: () => config,
        resolveGithubToken: async () => "tok",
        commitUpdate: async (fn) => fn(),
        onChanges: async () => {
          onChangesCalls++;
        },
        fetcher: async () => new Response(null, { status: 304 }),
      });
      await fastPoller.fastPoll();
      return onChangesCalls;
    };

    const pendingRelease = makePrItem({
      number: 49,
      closed: true,
      status: "waiting",
      mergedAt: "2026-10-16T10:00:00Z",
      mergeCommitSha: "merge_sha_49",
    });
    expect(await runWithItem(pendingRelease)).toBe(1);

    const failedRelease = {
      ...pendingRelease,
      releaseFailedStep: "test_bench",
      releaseFailedError: "failed",
    };
    expect(await runWithItem(failedRelease)).toBe(0);

    const due24h = makePrItem({
      number: 50,
      status: "waiting",
      lastReviewedSha: "sha_50",
      reviewVerdict: "request_changes",
      waitingSince: new Date(Date.now() - 25 * 3_600_000).toISOString(),
    });
    expect(await runWithItem(due24h)).toBe(1);

    const due48h = makePrItem({
      number: 51,
      status: "waiting",
      lastReviewedSha: "sha_51",
      reviewVerdict: "request_changes",
      waitingSince: new Date(Date.now() - 49 * 3_600_000).toISOString(),
      reminderSentForWaitingSince: new Date(Date.now() - 49 * 3_600_000).toISOString(),
    });
    expect(await runWithItem(due48h)).toBe(1);
  });

  it("ignores third-party checkouts outside config.owner when config.repositories is empty", async () => {
    const { kv } = makeKv();
    const repository = createItemRepository({ kv });
    const items = new Map<string, Item>();
    const config = configSchema.parse({
      owner: "VKirill",
      repositories: [],
      checkouts: {
        "VKirill/bb-plugin-project-folders": "/tmp/project-folders",
        "vercel-labs/agent-desktop": "/tmp/agent-desktop",
        "browser-use/jev-ultrafast": "/tmp/jev-ultrafast",
      },
      projectId: "project",
    });

    const requestedRepos: string[] = [];
    const fetcher: typeof fetch = async (input) => {
      const url = new URL(String(input));
      requestedRepos.push(url.pathname);
      if (url.pathname === "/repos/VKirill/bb-plugin-project-folders/pulls") {
        return new Response(JSON.stringify([]), {
          status: 200,
          headers: { ETag: '"pf-etag"' },
        });
      }
      return new Response("unexpected third-party fetch", { status: 500 });
    };

    const fastPoller = createFastPollService({
      items,
      archivedRepos: new Set(),
      repository,
      getConfig: () => config,
      resolveGithubToken: async () => "tok",
      commitUpdate: async (fn) => fn(),
      fetcher,
    });

    const res = await fastPoller.fastPoll();
    expect(res.repos).toBe(1);
    expect(requestedRepos).toEqual([
      "/repos/VKirill/bb-plugin-project-folders/pulls",
    ]);
  });
});
