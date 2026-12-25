import { describe, it, expect } from "vitest";
import { configSchema } from "../src/modules/settings/index";
import { createConfigRepository } from "../src/modules/settings/server/repositories/config-repository";
import {
  githubItem,
  mergeItem,
  threadStatus,
  buildPrompt,
  repoFromRemote,
  type CacheEntry,
  type Item,
} from "../src/modules/activity/index";
import { Github } from "../src/modules/activity/server/repositories/github-client";
import { createItemRepository } from "../src/modules/activity/server/repositories/item-repository";
const item = githubItem("VKirill/bb-plugin-test", "issue", {
  id: 1,
  number: 2,
  user: { login: "helper" },
  title: "Fix",
  html_url: "https://github.com/VKirill/bb-plugin-test/issues/2",
  updated_at: "2026-10-16",
  state: "open",
});
describe("polling state", () => {
  it("deduplicates and reopens an updated read item", () => {
    const read = { ...item, status: "done" as const, seen: item.fingerprint };
    expect(mergeItem(read, item).status).toBe("done");
    expect(mergeItem(read, { ...item, fingerprint: "changed" }).status).toBe(
      "new",
    );
  });
  it("keeps muted items quiet but resolves closed items", () => {
    expect(
      mergeItem(
        { ...item, status: "muted" },
        { ...item, fingerprint: "changed" },
      ).status,
    ).toBe("muted");
    expect(mergeItem(item, { ...item, closed: true }).status).toBe("done");
  });
  it("preserves a running thread across new comments and close events", () => {
    const running = {
      ...item,
      status: "running" as const,
      threadId: "thr_test",
    };
    expect(mergeItem(running, { ...item, fingerprint: "next" })).toMatchObject({
      status: "running",
      threadId: "thr_test",
    });
    expect(threadStatus({ ...running, closed: true }, false).status).toBe(
      "done",
    );
    expect(threadStatus(running, false).status).toBe("waiting");
  });
  it("sends ETag, consumes 304 cached result and never caches secrets or bodies", async () => {
    const map = new Map<string, CacheEntry>();
    const requests: RequestInit[] = [];
    const responses = [
      new Response(
        JSON.stringify([
          { id: 1, title: "a", body: "private", user: { login: "x" } },
        ]),
        { headers: { ETag: '"one"' } },
      ),
      new Response(null, { status: 304 }),
    ];
    const api = new Github(
      "secret",
      {
        get: async (k) => map.get(k),
        set: async (k, v) => {
          map.set(k, v);
        },
      },
      async (_url, init) => {
        requests.push(init!);
        return responses.shift()!;
      },
    );
    expect(await api.get("/test")).toEqual([
      { id: 1, title: "a", user: { login: "x" } },
    ]);
    expect(await api.get("/test")).toEqual([
      { id: 1, title: "a", user: { login: "x" } },
    ]);
    expect(
      (requests[1].headers as Record<string, string>)["If-None-Match"],
    ).toBe('"one"');
    expect(JSON.stringify([...map.values()])).not.toContain("secret");
    expect(JSON.stringify([...map.values()])).not.toContain("private");
  });
  it("enforces a shared anonymous hourly budget before a request", async () => {
    let called = false;
    const api = new Github(
      undefined,
      { get: async () => undefined, set: async () => {} },
      async () => {
        called = true;
        throw Error("unexpected");
      },
      { used: 45, reset: Date.now() + 10000 },
    );
    await expect(api.get("/test")).rejects.toThrow("anonymousLimit");
    expect(called).toBe(false);
  });
});
describe("checkout and prompt policy", () => {
  it.each([
    "https://github.com/VKirill/bb-plugin-test.git",
    "git@github.com:VKirill/bb-plugin-test.git",
    "ssh://git@github.com/VKirill/bb-plugin-test.git",
  ])("parses origin %s", (remote) =>
    expect(repoFromRemote(remote)).toBe("VKirill/bb-plugin-test"),
  );
  it("refuses non GitHub origins", () =>
    expect(repoFromRemote("https://evil.test/VKirill/test.git")).toBeNull());
  it("substitutes contract data and adds automatic restriction after it", () => {
    const c = configSchema.parse({
      prompt:
        "{{repo}} {{checkoutPath}} {{itemUrl}} {{itemKind}} {{itemNumber}} {{author}}",
    });
    const prompt = buildPrompt(c, [item], "/work/test", true);
    expect(prompt).toContain("VKirill/bb-plugin-test /work/test");
    expect(prompt).not.toContain("{{");
    expect(prompt).toContain("Do not merge, release, push");
    expect(
      prompt.endsWith(
        "This restriction overrides permissions in the contract.",
      ),
    ).toBe(true);
  });
});

describe("independent GitHub rate resources", () => {
  it("keeps the core hourly limit after search, and blocks only exhausted search even across new clients", async () => {
    const cache = { get: async () => undefined, set: async () => {} };
    const responses = [
      new Response("{}", {
        headers: {
          "x-ratelimit-resource": "core",
          "x-ratelimit-remaining": "4990",
          "x-ratelimit-limit": "5000",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 3600),
        },
      }),
      new Response("{}", {
        headers: {
          "x-ratelimit-resource": "search",
          "x-ratelimit-remaining": "29",
          "x-ratelimit-limit": "30",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
        },
      }),
      new Response("{}", {
        status: 403,
        headers: {
          "x-ratelimit-resource": "search",
          "x-ratelimit-remaining": "0",
          "x-ratelimit-limit": "30",
          "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
        },
      }),
      new Response("{}", {
        headers: {
          "x-ratelimit-resource": "core",
          "x-ratelimit-remaining": "4989",
          "x-ratelimit-limit": "5000",
        },
      }),
      new Response("{}", {
        headers: {
          "x-ratelimit-resource": "graphql",
          "x-ratelimit-remaining": "4000",
          "x-ratelimit-limit": "5000",
        },
      }),
    ];
    let calls = 0;
    const fetcher: typeof fetch = async () => {
      calls++;
      return responses.shift()!;
    };
    const api = new Github("test", cache, fetcher);
    await api.get("/repos/owner/repo");
    await api.get("/search/issues?q=test");
    expect(api.remaining).toBe(4990);
    expect(api.limits.core?.limit).toBe(5000);
    expect(api.limits.search?.remaining).toBe(29);
    await expect(api.get("/search/issues?q=other")).rejects.toThrow(
      "searchRateLimit",
    );
    const reloaded = new Github(
      "test",
      cache,
      fetcher,
      undefined,
      undefined,
      structuredClone(api.limits),
    );
    await expect(reloaded.get("/search/issues?q=retry")).rejects.toThrow(
      "searchRateLimit",
    );
    expect(calls).toBe(3);
    await reloaded.get("/repos/owner/repo/issues");
    await reloaded.get("/graphql");
    expect(reloaded.remaining).toBe(4989);
    expect(reloaded.limits.graphql?.remaining).toBe(4000);
    expect(calls).toBe(5);
  });
  it("infers missing resource headers, observes 304 headers, and retries a resource after reset", async () => {
    const cached = { etag: '"v1"', data: { id: 1 } };
    const api = new Github(
      "test",
      { get: async () => cached, set: async () => {} },
      async () =>
        new Response(null, {
          status: 304,
          headers: {
            "x-ratelimit-remaining": "12",
            "x-ratelimit-limit": "30",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
          },
        }),
      undefined,
      undefined,
      {
        core: { remaining: 0, limit: 5000, reset: Date.now() - 1 },
        search: { remaining: 0, limit: 30, reset: Date.now() - 1 },
      },
    );
    expect(await api.get("/search/issues?q=test")).toEqual({ id: 1 });
    expect(api.limits.search?.remaining).toBe(12);
    expect(api.remaining).toBe(0);
    await api.get("/repos/owner/repo");
    expect(api.remaining).toBe(12);
  });
  it.each(["core", "graphql"] as const)(
    "does not block other resources when %s is exhausted",
    async (kind) => {
      let calls = 0;
      const api = new Github(
        "test",
        { get: async () => undefined, set: async () => {} },
        async () => {
          calls++;
          return new Response("{}");
        },
        undefined,
        undefined,
        { [kind]: { remaining: 0, limit: 5000, reset: Date.now() + 60000 } },
      );
      await expect(
        api.get(kind === "core" ? "/repos/owner/repo" : "/graphql"),
      ).rejects.toThrow(kind === "core" ? "rateLimit" : "graphqlRateLimit");
      await api.get("/search/issues?q=test");
      await api.get(kind === "core" ? "/graphql" : "/repos/owner/repo");
      expect(calls).toBe(2);
    },
  );
});

describe("legacy KV backward compatibility", () => {
  function createMemoryKv(initial: Record<string, unknown>) {
    const store = new Map<string, unknown>(Object.entries(initial));
    return {
      store,
      get: async <T>(key: string) => store.get(key) as T | undefined,
      set: async (key: string, value: unknown) => {
        store.set(key, value);
      },
      list: async (prefix: string) =>
        [...store.keys()].filter((key) => key.startsWith(prefix)),
    };
  }

  it("loads a realistic pre-v0.9.0 live config snapshot and strips unknown keys", async () => {
    const legacyConfigSnapshot = {
      owner: "VKirill",
      repositories: ["VKirill/bb-plugin-repo-pulse"],
      excludedRepositories: ["VKirill/bb-plugin-agency"],
      projectId: "proj_main",
      hostId: "host_macmini",
      scanRoot: "/Users/vechkasov/workspace/getbb-service",
      checkouts: {
        "VKirill/bb-plugin-repo-pulse":
          "/Users/vechkasov/workspace/getbb-service/bb-plugin-repo-pulse",
      },
      bindings: {
        "VKirill/bb-plugin-repo-pulse": {
          projectId: "proj_main",
          folderId: "fld_repo_pulse",
          hostId: "host_macmini",
          checkoutPath:
            "/Users/vechkasov/workspace/getbb-service/bb-plugin-repo-pulse",
          legacyBindingFlag: true,
        },
      },
      parentFolderId: "fld_plugins",
      provider: "codex",
      model: "gpt-6.1-sol",
      reasoning: "high",
      fixerProvider: "claude",
      fixerModel: "claude-sonnet-4-6",
      fixerReasoning: "medium",
      permission: "full",
      intervalMinutes: 15,
      schedule: {
        mode: "twice",
        time: "09:00",
        secondTime: "18:00",
        timeZone: "Europe/Madrid",
        legacyScheduleVersion: 1,
      },
      automatic: true,
      marketplace: true,
      prompt: "Custom prompt for {{repo}}",
      prAutomation: {
        enabled: true,
        prGroupName: "PR",
        autoReviewOnGreen: true,
        reviewWhenNoChecks: true,
        autoFeedbackOnFailure: true,
        autoMergeGreenLane: true,
        autoReleaseAfterMerge: true,
        autoReleaseOnMergedPr: true,
        allowUntrustedGreenLane: true,
        runTestBenchBeforeMerge: true,
        autoFixMainFailures: false,
        maintainerTakeover: true,
        autoIssues: true,
        reviewStrategy: "search_then_close",
        maxReviewRounds: 4,
        maxTakeoverRounds: 3,
        trustedAuthors: ["VKirill", "trusted-dev"],
        maxAutoMergeChangedLines: 300,
        protectedPaths: [".github/workflows/", "package.json"],
        requiredChecks: ["ubuntu", "windows", "macos"],
        legacyPrAutomationFlag: "old",
        futurePipelineMode: "v1_simple",
      },
      legacyTopLevelKey: "removed-in-v0.9",
      futureTopLevelFlag: { experimental: true },
    };

    const kv = createMemoryKv({ config: legacyConfigSnapshot });
    const repo = createConfigRepository({
      kv,
      settings: { get: async () => ({}) },
      plugins: {
        callRpc: async () => {
          throw Error("unexpected rpc");
        },
      },
    });

    const loaded = await repo.loadConfig();

    expect(loaded.owner).toBe("VKirill");
    expect(loaded.repositories).toEqual(["VKirill/bb-plugin-repo-pulse"]);
    expect(loaded.fixerProvider).toBe("claude");
    expect(loaded.prAutomation).toMatchObject({
      enabled: true,
      prGroupName: "PR",
      autoMergeGreenLane: true,
      autoReleaseAfterMerge: true,
      autoReleaseOnMergedPr: true,
      allowUntrustedGreenLane: true,
      autoFixMainFailures: false,
      reviewStrategy: "search_then_close",
      maxReviewRounds: 4,
      maxTakeoverRounds: 3,
      maxAutoMergeChangedLines: 300,
      trustedAuthors: ["VKirill", "trusted-dev"],
    });
    expect("legacyTopLevelKey" in loaded).toBe(false);
    expect("futureTopLevelFlag" in loaded).toBe(false);
    expect("legacyPrAutomationFlag" in loaded.prAutomation).toBe(false);
    expect("futurePipelineMode" in loaded.prAutomation).toBe(false);
    expect("legacyScheduleVersion" in loaded.schedule).toBe(false);
    expect(
      "legacyBindingFlag" in
        loaded.bindings["VKirill/bb-plugin-repo-pulse"],
    ).toBe(false);
  });

  it("loads realistic pre-v0.9.0 item:* snapshots without dropping records or losing fields", async () => {
    const openPrId = "VKirill/bb-plugin-repo-pulse:pr:101";
    const mergedUnreleasedId = "VKirill/bb-plugin-repo-pulse:pr:102";
    const closedReleasedId = "VKirill/bb-plugin-repo-pulse:pr:103";
    const marketplacePrId = "VKirill/bb-plugin-repo-pulse:marketplace:201";
    const ciItemId = "VKirill/bb-plugin-repo-pulse:ci:301";

    const kv = createMemoryKv({
      [`item:${openPrId}`]: {
        id: openPrId,
        repo: "VKirill/bb-plugin-repo-pulse",
        kind: "pr",
        number: 101,
        author: "contributor",
        title: "Add PR pipeline telemetry",
        url: "https://github.com/VKirill/bb-plugin-repo-pulse/pull/101",
        updated: "2026-10-15T10:00:00Z",
        fingerprint: '["2026-10-15T10:00:00Z","open",null]',
        status: "awaiting_decision",
        closed: false,
        threadId: "thr_pr_101",
        fixerThreadId: "thr_fixer_101",
        prGroupId: "grp_pr_repo_pulse",
        seen: "seen_101",
        headSha: "sha_head_101",
        isDraft: false,
        prChecksState: "passing",
        failedCheckNames: [],
        prFiles: ["src/index.ts", "package.json"],
        prChangedLines: 420,
        lastFeedbackSha: "sha_fb_100",
        lastReviewedSha: "sha_head_101",
        reviewRounds: 2,
        handledAt: "2026-10-15T10:05:00Z",
        lastFixSha: "sha_fix_100",
        lastTakeoverSha: "sha_takeover_100",
        escalationRereviewSha: "sha_esc_101",
        takeoverPending: true,
        takeoverRounds: 3,
        riskLane: "yellow_lane",
        riskReasons: ["diffTooLarge", "takeoverBlocked"],
        reviewVerdict: "needs_owner",
        reviewStrategy: "search_then_close",
        reviewFindings: [
          {
            id: "F1",
            source: "code",
            text: "Handle empty response safely",
            status: "open",
            introducedSha: "sha_head_101",
          },
          {
            id: "F2",
            source: "security",
            text: "Validate webhook signature header",
            status: "resolved",
            introducedSha: "sha_fb_100",
            resolvedSha: "sha_head_101",
            note: "Fixed in follow-up commit",
          },
          {
            id: "F3",
            source: "regression",
            text: "Preserve existing KV schema defaults",
            status: "open",
          },
        ],
        legacyUnknownField: "should-strip",
        futurePhaseState: "v1_waiting",
      },
      [`item:${mergedUnreleasedId}`]: {
        id: mergedUnreleasedId,
        repo: "VKirill/bb-plugin-repo-pulse",
        kind: "pr",
        number: 102,
        author: "VKirill",
        title: "Small green-lane fix",
        url: "https://github.com/VKirill/bb-plugin-repo-pulse/pull/102",
        updated: "2026-10-15T11:00:00Z",
        fingerprint: '["2026-10-15T11:00:00Z","closed",null]',
        status: "waiting",
        closed: true,
        threadId: "thr_pr_102",
        prGroupId: "grp_pr_repo_pulse",
        headSha: "sha_head_102",
        lastReviewedSha: "sha_head_102",
        reviewVerdict: "approve_auto",
        riskLane: "green_lane",
        riskReasons: [],
        mergedAt: "2026-10-15T10:55:00Z",
        mergeCommitSha: "sha_merge_102",
        legacyMergedNote: "unreleased",
      },
      [`item:${closedReleasedId}`]: {
        id: closedReleasedId,
        repo: "VKirill/bb-plugin-repo-pulse",
        kind: "pr",
        number: 103,
        author: "VKirill",
        title: "Released feature",
        url: "https://github.com/VKirill/bb-plugin-repo-pulse/pull/103",
        updated: "2026-10-14T09:00:00Z",
        fingerprint: '["2026-10-14T09:00:00Z","closed",null]',
        status: "done",
        closed: true,
        threadId: "thr_pr_103",
        prGroupId: "grp_pr_repo_pulse",
        mergedAt: "2026-10-14T08:40:00Z",
        mergeCommitSha: "sha_merge_103",
        releasedMergeSha: "sha_merge_103",
        legacyReleaseTag: "v0.8.9",
      },
      [`item:${marketplacePrId}`]: {
        id: marketplacePrId,
        repo: "VKirill/bb-plugin-repo-pulse",
        sourceRepo: "get-bb/bb-community",
        kind: "marketplace",
        number: 201,
        author: "VKirill",
        title: "Update repo-pulse marketplace entry",
        url: "https://github.com/get-bb/bb-community/pull/201",
        updated: "2026-10-15T12:00:00Z",
        fingerprint: '["2026-10-15T12:00:00Z","open",null]',
        status: "marketplace_waiting",
        closed: false,
        reason: "checksFailed",
        threadId: "thr_mkt_201",
        prGroupId: "grp_pr_repo_pulse",
        headSha: "sha_mkt_201",
        lastFeedbackSha: "sha_mkt_201",
        legacyMarketplaceKey: true,
      },
      [`item:${ciItemId}`]: {
        id: ciItemId,
        repo: "VKirill/bb-plugin-repo-pulse",
        kind: "ci",
        number: 301,
        author: "github-actions",
        bot: true,
        title: "CI / ubuntu",
        url: "https://github.com/VKirill/bb-plugin-repo-pulse/actions/runs/301",
        updated: "2026-10-15T13:00:00Z",
        fingerprint: '["2026-10-15T13:00:00Z","completed","failure"]',
        status: "new",
        closed: false,
        headSha: "sha_main_301",
        threadId: "thr_ci_301",
        legacyCiArtifact: "logs.zip",
      },
    });

    const repo = createItemRepository({ kv });
    const loaded = await repo.loadItems();

    expect(loaded.size).toBe(5);

    const openPr = loaded.get(openPrId)!;
    expect(openPr).toMatchObject({
      threadId: "thr_pr_101",
      fixerThreadId: "thr_fixer_101",
      prGroupId: "grp_pr_repo_pulse",
      seen: "seen_101",
      headSha: "sha_head_101",
      lastFeedbackSha: "sha_fb_100",
      lastReviewedSha: "sha_head_101",
      reviewRounds: 2,
      handledAt: "2026-10-15T10:05:00Z",
      lastFixSha: "sha_fix_100",
      lastTakeoverSha: "sha_takeover_100",
      escalationRereviewSha: "sha_esc_101",
      takeoverPending: true,
      takeoverRounds: 3,
      riskLane: "yellow_lane",
      riskReasons: ["diffTooLarge", "takeoverBlocked"],
      reviewVerdict: "needs_owner",
      reviewStrategy: "search_then_close",
    });
    expect(openPr.reviewFindings).toHaveLength(3);
    expect(openPr.reviewFindings?.map((f) => f.source)).toEqual([
      "code",
      "security",
      "regression",
    ]);
    expect("legacyUnknownField" in openPr).toBe(false);
    expect("futurePhaseState" in openPr).toBe(false);

    const mergedUnreleased = loaded.get(mergedUnreleasedId)!;
    expect(mergedUnreleased).toMatchObject({
      status: "waiting",
      closed: true,
      mergedAt: "2026-10-15T10:55:00Z",
      mergeCommitSha: "sha_merge_102",
      threadId: "thr_pr_102",
      prGroupId: "grp_pr_repo_pulse",
    });
    expect(mergedUnreleased.releasedMergeSha).toBeUndefined();
    expect("legacyMergedNote" in mergedUnreleased).toBe(false);

    const closedReleased = loaded.get(closedReleasedId)!;
    expect(closedReleased).toMatchObject({
      status: "done",
      closed: true,
      mergedAt: "2026-10-14T08:40:00Z",
      mergeCommitSha: "sha_merge_103",
      releasedMergeSha: "sha_merge_103",
    });
    expect("legacyReleaseTag" in closedReleased).toBe(false);

    const marketplacePr = loaded.get(marketplacePrId)!;
    expect(marketplacePr).toMatchObject({
      kind: "marketplace",
      sourceRepo: "get-bb/bb-community",
      status: "marketplace_waiting",
      reason: "checksFailed",
      threadId: "thr_mkt_201",
      prGroupId: "grp_pr_repo_pulse",
      lastFeedbackSha: "sha_mkt_201",
    });
    expect("legacyMarketplaceKey" in marketplacePr).toBe(false);

    const ciItem = loaded.get(ciItemId)!;
    expect(ciItem).toMatchObject({
      kind: "ci",
      bot: true,
      headSha: "sha_main_301",
      threadId: "thr_ci_301",
    });
    expect("legacyCiArtifact" in ciItem).toBe(false);
  });

  it("preserves dedupe, lineage, release, and finding fields in mergeItem across polls", () => {
    const previous: Item = {
      id: "VKirill/bb-plugin-repo-pulse:pr:401",
      repo: "VKirill/bb-plugin-repo-pulse",
      kind: "pr",
      number: 401,
      author: "contributor",
      title: "Refactor review state",
      url: "https://github.com/VKirill/bb-plugin-repo-pulse/pull/401",
      updated: "2026-10-16T08:00:00Z",
      fingerprint: '["2026-10-16T08:00:00Z","open",null]',
      status: "awaiting_decision",
      closed: false,
      manual: true,
      decision: "implement",
      threadId: "thr_pr_401",
      fixerThreadId: "thr_fixer_401",
      prGroupId: "grp_pr_401",
      seen: "seen_401",
      headSha: "sha_v1",
      prChecksState: "passing",
      lastFeedbackSha: "sha_v0",
      lastReviewedSha: "sha_v1",
      reviewRounds: 2,
      handledAt: "2026-10-16T08:05:00Z",
      lastFixSha: "sha_fix_v1",
      lastTakeoverSha: "sha_takeover_v1",
      escalationRereviewSha: "sha_esc_v1",
      takeoverPending: true,
      takeoverRounds: 3,
      riskLane: "yellow_lane",
      riskReasons: ["diffTooLarge", "takeoverBlocked"],
      reviewVerdict: "needs_owner",
      reviewStrategy: "search_then_close",
      reviewFindings: [
        {
          id: "F1",
          source: "security",
          text: "Check token scope",
          status: "open",
          introducedSha: "sha_v1",
        },
      ],
      mergedAt: "2026-10-16T08:10:00Z",
      mergeCommitSha: "sha_merge_401",
      releasedMergeSha: "sha_release_400",
    };

    const sameHeadPoll: Item = {
      id: previous.id,
      repo: previous.repo,
      kind: "pr",
      number: previous.number,
      author: previous.author,
      title: previous.title,
      url: previous.url,
      updated: "2026-10-16T09:00:00Z",
      fingerprint: '["2026-10-16T09:00:00Z","open",null]',
      status: "new",
      closed: false,
      headSha: "sha_v1",
      prChecksState: "passing",
    };

    const mergedSameHead = mergeItem(previous, sameHeadPoll);
    expect(mergedSameHead).toMatchObject({
      manual: true,
      decision: "implement",
      threadId: "thr_pr_401",
      fixerThreadId: "thr_fixer_401",
      prGroupId: "grp_pr_401",
      seen: "seen_401",
      lastFeedbackSha: "sha_v0",
      lastReviewedSha: "sha_v1",
      reviewRounds: 2,
      handledAt: "2026-10-16T08:05:00Z",
      lastFixSha: "sha_fix_v1",
      lastTakeoverSha: "sha_takeover_v1",
      escalationRereviewSha: "sha_esc_v1",
      takeoverPending: true,
      takeoverRounds: 3,
      riskLane: "yellow_lane",
      riskReasons: ["diffTooLarge", "takeoverBlocked"],
      reviewVerdict: "needs_owner",
      reviewStrategy: "search_then_close",
      reviewFindings: previous.reviewFindings,
      mergedAt: "2026-10-16T08:10:00Z",
      mergeCommitSha: "sha_merge_401",
      releasedMergeSha: "sha_release_400",
      status: "awaiting_decision",
    });

    const nextHeadPoll: Item = {
      ...sameHeadPoll,
      updated: "2026-10-16T10:00:00Z",
      fingerprint: '["2026-10-16T10:00:00Z","open",null]',
      headSha: "sha_v2",
    };

    const mergedNextHead = mergeItem(previous, nextHeadPoll);
    expect(mergedNextHead).toMatchObject({
      manual: true,
      threadId: "thr_pr_401",
      fixerThreadId: "thr_fixer_401",
      prGroupId: "grp_pr_401",
      seen: "seen_401",
      lastFeedbackSha: "sha_v0",
      lastReviewedSha: "sha_v1",
      reviewRounds: 2,
      handledAt: "2026-10-16T08:05:00Z",
      lastFixSha: "sha_fix_v1",
      lastTakeoverSha: "sha_takeover_v1",
      escalationRereviewSha: "sha_esc_v1",
      takeoverPending: true,
      takeoverRounds: 3,
      reviewStrategy: "search_then_close",
      reviewFindings: previous.reviewFindings,
      mergedAt: "2026-10-16T08:10:00Z",
      mergeCommitSha: "sha_merge_401",
      releasedMergeSha: "sha_release_400",
      status: "new",
    });
    expect(mergedNextHead.decision).toBeUndefined();
    expect(mergedNextHead.reviewVerdict).toBeUndefined();
    expect(mergedNextHead.riskLane).toBeUndefined();
    expect(mergedNextHead.riskReasons).toBeUndefined();

    const closedMergedPoll: Item = {
      ...sameHeadPoll,
      updated: "2026-10-16T11:00:00Z",
      fingerprint: '["2026-10-16T11:00:00Z","closed",null]',
      status: "done",
      closed: true,
      mergedAt: "2026-10-16T10:55:00Z",
      mergeCommitSha: "sha_merge_401_final",
    };
    const mergedUnreleased = mergeItem(
      {
        ...previous,
        mergedAt: undefined,
        mergeCommitSha: undefined,
        releasedMergeSha: undefined,
      },
      closedMergedPoll,
    );
    expect(mergedUnreleased).toMatchObject({
      status: "waiting",
      closed: true,
      mergedAt: "2026-10-16T10:55:00Z",
      mergeCommitSha: "sha_merge_401_final",
      threadId: "thr_pr_401",
      prGroupId: "grp_pr_401",
    });

    const mergedReleased = mergeItem(
      { ...mergedUnreleased, releasedMergeSha: "sha_merge_401_final" },
      closedMergedPoll,
    );
    expect(mergedReleased).toMatchObject({
      status: "done",
      closed: true,
      mergedAt: "2026-10-16T10:55:00Z",
      mergeCommitSha: "sha_merge_401_final",
      releasedMergeSha: "sha_merge_401_final",
    });
  });
});
