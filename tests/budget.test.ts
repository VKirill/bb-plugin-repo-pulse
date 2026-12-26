import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import {
  createBudgetRepository,
  localDateInTimeZone,
  MODEL_BUDGET_KEY,
} from "../src/modules/dispatch/server/repositories/budget-repository";
import type { Section } from "../src/modules/placement/index";
import { configSchema } from "../src/modules/settings/index";

function createMemoryKv() {
  const store = new Map<string, unknown>();
  return {
    store,
    get: async <T>(key: string) => store.get(key) as T | undefined,
    set: async (key: string, value: unknown) => {
      store.set(key, value);
    },
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe("Daily model-run budget repository", () => {
  it("tracks usage per timezone day and rolls over on the next local day", async () => {
    const kv = createMemoryKv();
    // 2026-10-16T21:30:00Z is 2026-10-17 in Europe/Moscow (UTC+3), still 2026-10-16 in UTC.
    let nowMs = Date.parse("2026-10-16T21:30:00Z");
    const repo = createBudgetRepository({ kv, now: () => nowMs });

    expect(localDateInTimeZone("UTC", nowMs)).toBe("2026-10-16");
    expect(localDateInTimeZone("Europe/Moscow", nowMs)).toBe("2026-10-17");

    let status = await repo.getStatus(20, "Europe/Moscow");
    expect(status).toEqual({
      date: "2026-10-17",
      used: 0,
      limit: 20,
      effectiveLimit: 20,
      remaining: 20,
      paused: false,
      extraAllowance: 0,
      notified: false,
    });

    for (let i = 0; i < 20; i++) {
      status = await repo.consume(20, "Europe/Moscow");
    }
    expect(status).toMatchObject({
      date: "2026-10-17",
      used: 20,
      limit: 20,
      effectiveLimit: 20,
      remaining: 0,
      paused: true,
      notified: false,
    });

    await repo.markNotified("Europe/Moscow");
    expect((await repo.getStatus(20, "Europe/Moscow")).notified).toBe(true);

    // Advance 24 hours to next Moscow day -> resets automatically.
    nowMs = Date.parse("2026-10-17T21:30:00Z");
    const rolled = await repo.getStatus(20, "Europe/Moscow");
    expect(rolled).toEqual({
      date: "2026-10-18",
      used: 0,
      limit: 20,
      effectiveLimit: 20,
      remaining: 20,
      paused: false,
      extraAllowance: 0,
      notified: false,
    });
  });

  it("resumeToday adds extra allowance and clears notifiedAt", async () => {
    const kv = createMemoryKv();
    const nowMs = Date.parse("2026-10-16T12:00:00Z");
    const repo = createBudgetRepository({ kv, now: () => nowMs });

    for (let i = 0; i < 20; i++) await repo.consume(20, "UTC");
    await repo.markNotified("UTC");
    expect((await repo.getStatus(20, "UTC")).paused).toBe(true);

    const resumed = await repo.resumeToday(20, 20, "UTC");
    expect(resumed).toEqual({
      date: "2026-10-16",
      used: 20,
      limit: 20,
      effectiveLimit: 40,
      remaining: 20,
      paused: false,
      extraAllowance: 20,
      notified: false,
    });
  });
});

describe("Daily model-run emergency fuse end-to-end", () => {
  it("pauses automated PR dispatches at limit 20, notifies owner once, and resumes queued PRs via resume_daily_budget", async () => {
    const originalFetch = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const json = (data: unknown) =>
        new Response(JSON.stringify(data), {
          status: 200,
          headers: { "x-ratelimit-remaining": "4990" },
        });
      globalThis.fetch = async (input) => {
        const url = new URL(String(input));
        const path = url.pathname;
        const user = { login: "owner", type: "User" };
        if (path === "/repos/owner/repo")
          return json({ default_branch: "main", archived: false });
        if (path === "/repos/owner/repo/issues")
          return json([
            {
              id: 101,
              number: 7,
              title: "Queued PR",
              state: "open",
              user,
              html_url: "https://github.com/owner/repo/pull/7",
              updated_at: "2026-10-16T10:00:00Z",
              pull_request: {},
            },
          ]);
        if (path === "/repos/owner/repo/pulls/7")
          return json({
            id: 201,
            number: 7,
            state: "open",
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            merged: false,
            user,
            html_url: "https://github.com/owner/repo/pull/7",
            updated_at: "2026-10-16T10:00:00Z",
            head: { sha: "sha_queued_1", repo: { full_name: "owner/repo" } },
          });
        if (path === "/repos/owner/repo/commits/sha_queued_1/check-runs")
          return json({
            check_runs: [
              { name: "test (ubuntu)", status: "completed", conclusion: "success" },
              { name: "test (windows)", status: "completed", conclusion: "success" },
              { name: "test (macos)", status: "completed", conclusion: "success" },
            ],
          });
        if (path === "/repos/owner/repo/commits/sha_queued_1/status")
          return json({ state: "success" });
        if (path === "/repos/owner/repo/pulls/7/files")
          return json([{ filename: "src/a.ts", additions: 5, deletions: 1 }]);
        return json([]);
      };

      const sections: Section[] = [
        {
          id: "parent",
          projectId: "project",
          parentId: null,
          name: "Plugins",
          path: "/work",
          hostId: "host",
          kind: "folder",
        },
        {
          id: "folder",
          projectId: "project",
          parentId: "parent",
          name: "repo",
          path: "/work/repo",
          hostId: "host",
          kind: "folder",
        },
      ];
      const pushCalls: unknown[] = [];
      let spawnCount = 0;

      h = createFakePluginHost({
        settings: { githubToken: "test-only" },
        pluginId: "repo-pulse",
        experimental_callHostRpc: async (call: any) =>
          call.method === "scan"
            ? { "owner/repo": "/work/repo" }
            : { path: call.input.path },
        sdk: {
          plugins: {
            list: async () => ({ plugins: [] }),
            callRpc: async (args: any) => {
              if (args.pluginId === "push-notifications") {
                pushCalls.push(args.input);
                return { ok: true };
              }
              if (args.method === "sections_list") return { sections };
              if (args.method === "group_create") {
                const created: Section = {
                  id: "grp_pr",
                  projectId: args.input.projectId,
                  parentId: args.input.folderId,
                  name: args.input.name,
                  path: "",
                  hostId: args.input.hostId,
                  kind: "group",
                };
                sections.push(created);
                return created;
              }
              if (args.method === "thread_place") return { ok: true };
              throw new Error(`unexpected RPC ${args.method}`);
            },
          },
          threads: {
            spawn: async () => ({ id: `thr_${++spawnCount}` }) as any,
            get: async (input: any) =>
              makeThreadResponse({ id: input.threadId, status: "active" }),
            send: async () => ({}) as any,
            stop: async () => ({}) as any,
          },
        },
      });

      const todayUtc = localDateInTimeZone("UTC");
      await h.bb.storage.kv.set(MODEL_BUDGET_KEY, {
        date: todayUtc,
        used: 20,
        extraAllowance: 0,
      });

      await plugin(h.bb);
      const warnSpy = vi.spyOn(h.bb.log, "warn");
      const publishSpy = vi.spyOn(h.bb.realtime, "publish");

      await h.harness.behavior.callRpc(
        "save_config",
        configSchema.parse({
          owner: "owner",
          projectId: "project",
          hostId: "host",
          repositories: ["owner/repo"],
          checkouts: { "owner/repo": "/work/repo" },
          marketplace: false,
          schedule: { timeZone: "UTC" },
          prAutomation: { dailyModelRunsLimit: 20 },
        }),
      );

      // Refresh #1: fuse trips at 20/20 -> 0 spawns, PR stays queued (not awaiting_decision), owner notified once.
      const snap1 = (await h.harness.behavior.callRpc("refresh", null)) as any;
      expect(spawnCount).toBe(0);
      expect(snap1.modelBudget).toEqual({
        date: todayUtc,
        used: 20,
        limit: 20,
        effectiveLimit: 20,
        paused: true,
      });
      const pr1 = snap1.items.find((i: any) => i.kind === "pr");
      expect(pr1.status).toBe("new");
      expect(pr1.status).not.toBe("awaiting_decision");
      expect(pushCalls).toHaveLength(1);
      expect(
        publishSpy.mock.calls.filter(([event]) => event === "budget-reached"),
      ).toHaveLength(1);
      expect(
        warnSpy.mock.calls.some(([msg]) =>
          String(msg).includes("[budget] Daily model run limit reached"),
        ),
      ).toBe(true);

      // Refresh #2: still paused, notification does NOT fire a second time today.
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnCount).toBe(0);
      expect(pushCalls).toHaveLength(1);
      expect(
        publishSpy.mock.calls.filter(([event]) => event === "budget-reached"),
      ).toHaveLength(1);

      // Owner clicks «Продолжить сегодня» -> resume_daily_budget adds +20 and immediately dispatches queued PR!
      const resumed = (await h.harness.behavior.callRpc(
        "resume_daily_budget",
        null,
      )) as any;
      expect(spawnCount).toBe(1);
      expect(resumed).toEqual({
        date: todayUtc,
        used: 21,
        limit: 20,
        effectiveLimit: 40,
        paused: false,
      });
      const snap2 = (await h.harness.behavior.callRpc("list", null)) as any;
      expect(snap2.items.find((i: any) => i.kind === "pr").status).toBe(
        "analysis",
      );
      expect(snap2.modelBudget).toEqual(resumed);
    } finally {
      globalThis.fetch = originalFetch;
      if (h) await h.harness.lifecycle.dispose();
    }
  });
});
