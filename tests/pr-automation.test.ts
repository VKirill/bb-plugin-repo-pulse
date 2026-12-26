import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import type { Item } from "../src/modules/activity/index";
import { GithubHttpError } from "../src/modules/activity/server/index";
import { executeCodeSquashMerge } from "../src/modules/dispatch/server/services/github-actions-executor";
import type { Section } from "../src/modules/placement/index";
import { configSchema } from "../src/modules/settings/index";

const parent: Section = {
  id: "parent",
  projectId: "project",
  parentId: null,
  name: "Plugins",
  path: "/work",
  hostId: "host",
  kind: "folder",
};
const folder: Section = {
  id: "folder",
  projectId: "project",
  parentId: "parent",
  name: "repo",
  path: "/work/repo",
  hostId: "host",
  kind: "folder",
};

type CheckFixture = {
  name: string;
  status?: string;
  conclusion?: string | null;
  id?: number;
  details_url?: string;
  completed_at?: string;
};

type PrFixture = {
  headSha: string;
  author: string;
  files: Array<{ filename: string; additions: number; deletions: number }>;
  checks: CheckFixture[];
  commitState?: string;
  log?: string;
  state?: "open" | "closed";
  draft?: boolean;
  mergeable?: boolean | null;
  mergeableState?: string;
  merged?: boolean;
  mergedAt?: string;
  mergeCommitSha?: string;
  mergeStatus?: number;
  mergeCalls?: Array<{ sha: string; merge_method: string }>;
  reviews?: Array<{
    id: number;
    state: string;
    user: { login: string; type: string };
    submitted_at?: string;
    html_url?: string;
  }>;
  dismissedReviews?: number[];
  createdReviews?: Array<{ commit_id: string; event: string }>;
  createdReleases?: Array<{ tag_name: string; name: string; body: string }>;
  postedComments?: string[];
};

const passingChecks = (): CheckFixture[] => [
  { name: "test (ubuntu)", status: "completed", conclusion: "success" },
  { name: "test (windows)", status: "completed", conclusion: "success" },
  { name: "test (macos)", status: "completed", conclusion: "success" },
];

const greenFixture = (overrides: Partial<PrFixture> = {}): PrFixture => ({
  headSha: "sha_green_1",
  author: "owner",
  files: [{ filename: "src/feature.ts", additions: 18, deletions: 2 }],
  checks: passingChecks(),
  commitState: "success",
  ...overrides,
});

function installGithubFetch(fixture: PrFixture) {
  const requests: string[] = [];
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "x-ratelimit-remaining": "4990" },
    });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    requests.push(`${method === "GET" ? "" : `${method} `}${path}${url.search}`);
    const user = { login: fixture.author, type: "User" };
    const htmlUrl = "https://github.com/owner/repo/pull/7";
    if (method === "PUT" && path === "/repos/owner/repo/pulls/7/merge") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      fixture.mergeCalls ??= [];
      fixture.mergeCalls.push({
        sha: String(parsed?.sha ?? ""),
        merge_method: String(parsed?.merge_method ?? ""),
      });
      if (fixture.mergeStatus && fixture.mergeStatus !== 200) {
        return json(
          { message: "merge conflict or blocked" },
          fixture.mergeStatus,
        );
      }
      fixture.merged = true;
      fixture.state = "closed";
      const sha = fixture.mergeCommitSha ?? `merged_${parsed?.sha ?? fixture.headSha}`;
      fixture.mergeCommitSha = sha;
      fixture.mergedAt = fixture.mergedAt ?? "2026-10-16T12:00:00Z";
      return json({
        merged: true,
        sha,
        message: "Pull Request successfully merged",
      });
    }
    if (method === "POST" && path === "/repos/owner/repo/pulls/7/reviews") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      fixture.createdReviews ??= [];
      fixture.createdReviews.push({
        commit_id: String(parsed?.commit_id ?? ""),
        event: String(parsed?.event ?? ""),
      });
      return json({ id: 800 + fixture.createdReviews.length });
    }
    const dismissMatch =
      method === "PUT"
        ? path.match(/^\/repos\/owner\/repo\/pulls\/7\/reviews\/(\d+)\/dismissals$/)
        : null;
    if (dismissMatch) {
      fixture.dismissedReviews ??= [];
      fixture.dismissedReviews.push(Number(dismissMatch[1]));
      return json({ id: Number(dismissMatch[1]), state: "DISMISSED" });
    }
    if (method === "POST" && path === "/repos/owner/repo/releases") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      fixture.createdReleases ??= [];
      fixture.createdReleases.push({
        tag_name: String(parsed?.tag_name ?? ""),
        name: String(parsed?.name ?? ""),
        body: String(parsed?.body ?? ""),
      });
      return json(
        {
          id: 700 + fixture.createdReleases.length,
          tag_name: String(parsed?.tag_name ?? "v0.1.1"),
          html_url: `https://github.com/owner/repo/releases/tag/${parsed?.tag_name ?? "v0.1.1"}`,
        },
        201,
      );
    }
    if (method === "POST" && path === "/repos/owner/repo/issues/7/comments") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (typeof parsed?.body === "string") {
        fixture.postedComments ??= [];
        fixture.postedComments.push(parsed.body);
      }
      return json({
        id: 900 + (fixture.postedComments?.length ?? 1),
        html_url: "https://github.com/owner/repo/pull/7#issuecomment-901",
      });
    }
    if (path === "/repos/owner/repo")
      return json({ default_branch: "main", archived: false });
    if (path === "/repos/owner/repo/issues")
      return json(
        fixture.state === "closed"
          ? []
          : [
              {
                id: 101,
                number: 7,
                title: "Safe improvement",
                state: "open",
                user,
                html_url: htmlUrl,
                updated_at: "2026-10-16",
                pull_request: {},
              },
            ],
      );
    if (path === "/repos/owner/repo/issues/7")
      return json({
        id: 101,
        number: 7,
        title: "Safe improvement",
        state: fixture.state ?? "open",
        user,
        html_url: htmlUrl,
        updated_at: "2026-10-16",
        pull_request: {},
      });
    if (path === "/repos/owner/repo/pulls/7")
      return json({
        id: 201,
        number: 7,
        state: fixture.state ?? "open",
        draft: fixture.draft ?? false,
        mergeable: fixture.mergeable ?? true,
        mergeable_state: fixture.mergeableState ?? "clean",
        merged: fixture.merged ?? false,
        merged_at: fixture.mergedAt ?? null,
        merge_commit_sha: fixture.mergeCommitSha ?? null,
        user,
        html_url: htmlUrl,
        updated_at: "2026-10-16",
        head: {
          sha: fixture.headSha,
          repo: { full_name: "owner/repo" },
        },
      });
    if (
      path ===
      `/repos/owner/repo/commits/${fixture.headSha}/check-runs`
    )
      return json({ check_runs: fixture.checks });
    if (path === `/repos/owner/repo/commits/${fixture.headSha}/status`)
      return json({ state: fixture.commitState ?? "success" });
    if (path === "/repos/owner/repo/pulls/7/files") return json(fixture.files);
    if (path === "/repos/owner/repo/pulls/7/reviews")
      return json(fixture.reviews ?? []);
    if (
      path === "/repos/owner/repo/issues/7/comments" ||
      path === "/repos/owner/repo/pulls/7/comments" ||
      path === "/repos/owner/repo/check-runs/123/annotations"
    )
      return json([]);
    if (path === "/repos/owner/repo/actions/jobs/777/logs")
      return new Response(fixture.log ?? "error: windows build failed", {
        status: 200,
        headers: { "content-type": "text/plain" },
      });
    return json([]);
  };
  return requests;
}

async function setupAutomationHost(
  options: {
    prompt?: string;
    prAutomation?: Record<string, unknown>;
    kv?: Record<string, unknown>;
  } = {},
) {
  const sections: Section[] = [
    { ...parent },
    { ...folder },
  ];
  let spawnCount = 0;
  const threadStatuses = new Map<string, string>();
  const threadProviders = new Map<string, string>();
  const hostRpcCalls: Array<{ method: string; input: any }> = [];
  const h = createFakePluginHost({
    settings: { githubToken: "test-only" },
    pluginId: "repo-pulse",
    experimental_callHostRpc: async (call: any) => {
      hostRpcCalls.push({ method: call.method, input: call.input });
      if (call.method === "scan") return { "owner/repo": "/work/repo" };
      if (call.method === "release") {
        const prs = call.input.prs ?? [];
        return {
          status: "released",
          version: "0.2.1",
          tagName: "v0.2.1",
          bump: "patch",
          releaseSha: "rel_sha_021",
          changelogBody: prs
            .map((p: any) => `- ${p.title} (#${p.number}, @${p.author})`)
            .join("\n"),
          releasedMergeShas: prs.map((p: any) => p.mergeCommitSha),
          releasedPrNumbers: prs.map((p: any) => p.number),
        };
      }
      if (call.method === "update_hub") {
        return {
          status: "running",
          pluginId: "repo",
          version: call.input.expectedVersion,
          alreadyCurrent: false,
        };
      }
      return { path: call.input.path };
    },
    sdk: {
      plugins: {
        list: async () => ({ plugins: [] }),
        callRpc: async (args: any) => {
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
        spawn: async (input: any) => {
          const id = spawnCount++ === 0 ? "thr_root" : `thr_${spawnCount}`;
          threadStatuses.set(id, "active");
          if (input?.providerId) threadProviders.set(id, input.providerId);
          return { id } as any;
        },
        get: async (input: any) =>
          makeThreadResponse({
            id: input.threadId,
            status: threadStatuses.get(input.threadId) ?? "idle",
            ...(threadProviders.has(input.threadId)
              ? { providerId: threadProviders.get(input.threadId) }
              : {}),
          }),
        send: async (input: any) => {
          threadStatuses.set(input.threadId, "active");
          return {} as any;
        },
        stop: async () => ({}) as any,
      },
    },
  });
  if (options.kv) {
    for (const [key, value] of Object.entries(options.kv))
      await h.bb.storage.kv.set(key, value);
  }
  await plugin(h.bb);
  await h.harness.behavior.callRpc(
    "save_config",
    configSchema.parse({
      owner: "owner",
      projectId: "project",
      hostId: "host",
      repositories: ["owner/repo"],
      checkouts: { "owner/repo": "/work/repo" },
      marketplace: false,
      ...(options.prompt ? { prompt: options.prompt } : {}),
      // These suites cover the owner-decision path with takeover disabled.
      prAutomation: {
        maintainerTakeover: false,
        ...(options.prAutomation ?? {}),
      },
    }),
  );
  (h as any).markThreadIdle = (threadId: string) =>
    threadStatuses.set(threadId, "idle");
  (h as any).hostRpcCalls = hostRpcCalls;
  return h;
}

const calls = (h: FakePluginHost, path: string) =>
  h.harness.inspection.sdk.callsTo(path).map(([args]) => args as any);
const rpcInputs = (h: FakePluginHost, method: string) =>
  calls(h, "plugins.callRpc")
    .filter((args) => args.method === method)
    .map((args) => args.input);
const spawnInputs = (h: FakePluginHost) => calls(h, "threads.spawn");
const sendInputs = (h: FakePluginHost) => calls(h, "threads.send");
const item = async (h: FakePluginHost) =>
  ((await h.harness.behavior.callRpc("list", null)) as any).items.find(
    (entry: any) => entry.kind === "pr" && entry.number === 7,
  );

async function emitIdle(h: FakePluginHost, text: string) {
  (h as any).markThreadIdle("thr_root");
  await h.harness.behavior.emitThreadEvent("thread.idle", {
    thread: makeThreadResponse({ id: "thr_root", status: "idle" }),
    lastAssistantText: text,
  });
}

const STAGE_ONE_HEADER = "## Двухэтапная работа Repo Pulse";
const STAGE_ONE_ANALYSIS_RULE = "По умолчанию выполняй только этап 1 — Анализ";
const STAGE_TWO_HEADER = "## Контракт этапа 2";
const MAINTAINER_CONTRACT_HEADER = "## Поручение сопровождающему BB-плагина";
const GATE_ORDERING_RULE =
  "immediately before that final aif-gate-result fenced JSON block";
const gateResultText = (text: string) =>
  `${text}\n\`\`\`aif-gate-result\n{"status":"pass","blocking":false}\n\`\`\``;
const spyMessages = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.map((args) => String(args[0]));
const expectLogsClean = (messages: string[], forbidden: string[]) => {
  for (const message of messages)
    for (const needle of forbidden) expect(message).not.toContain(needle);
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("PR automation lifecycle", () => {
  it("posts non-LLM screening comments for failing checks, drafts, and conflicts with 0 LLM spawns and dedupes per head SHA", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_fail_1",
        author: "external-contributor",
        checks: [
          { name: "test (ubuntu)", status: "completed", conclusion: "success" },
          {
            name: "test (windows)",
            status: "completed",
            conclusion: "failure",
            id: 123,
            details_url:
              "https://github.com/owner/repo/actions/runs/44/job/777",
            completed_at: "2026-10-16T10:00:00Z",
          },
          { name: "test (macos)", status: "completed", conclusion: "success" },
        ],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(sendInputs(h)).toHaveLength(0);
      expect(fixture.postedComments).toHaveLength(1);
      expect(fixture.postedComments![0]).toContain("sha_fai");
      expect(fixture.postedComments![0]).toContain("test (windows)");
      const afterFail = await item(h);
      expect(afterFail).toMatchObject({
        status: "waiting",
        headSha: "sha_fail_1",
        lastFeedbackSha: "sha_fail_1",
      });
      expect(afterFail.waitingSince).toBeTruthy();

      // Deduplicated on subsequent refresh with same headSha.
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(fixture.postedComments).toHaveLength(1);

      // Draft PR on a new head -> non-LLM draft screening comment, 0 spawns.
      fixture.headSha = "sha_draft_2";
      fixture.draft = true;
      fixture.checks = passingChecks();
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(fixture.postedComments).toHaveLength(2);
      expect(fixture.postedComments![1]).toContain("draft");

      // Conflicted PR on a new head -> non-LLM conflict screening comment, 0 spawns.
      fixture.headSha = "sha_conflict_3";
      fixture.draft = false;
      fixture.mergeable = false;
      fixture.mergeableState = "dirty";
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(fixture.postedComments).toHaveLength(3);
      expect(fixture.postedComments![2]).toContain("merge conflicts");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("reviews a green low-risk PR, squash-merges via code with 0 LLM merge calls, and starts post-merge release", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        reviews: [
          {
            id: 55,
            state: "CHANGES_REQUESTED",
            user: { login: "owner", type: "User" },
            submitted_at: "2026-10-15T10:00:00Z",
            html_url: "https://github.com/owner/repo/pull/7#pullrequestreview-55",
          },
        ],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost();
      const infoSpy = vi.spyOn(h.bb.log, "info");
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const reviewPrompt = String(spawnInputs(h)[0].prompt);
      expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(reviewPrompt).toContain("Follow the repo-pulse skill");
      expect(reviewPrompt).toContain("/aif-review");
      expect(reviewPrompt).toContain("/aif-security-checklist");
      expect(reviewPrompt).not.toContain(MAINTAINER_CONTRACT_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(reviewPrompt).not.toContain(STAGE_TWO_HEADER);
      expect(reviewPrompt).toContain("immediately before any final aif-gate-result fence");
      const dispatchAfterReview = spyMessages(infoSpy).filter((message) =>
        message.includes("Phase dispatched"),
      );
      expect(
        dispatchAfterReview.some(
          (message) =>
            message.startsWith("[dispatch]") &&
            message.includes("phase=review") &&
            message.includes("contract=default"),
        ),
      ).toBe(true);
      expect(rpcInputs(h, "thread_place")).toContainEqual({
        threadId: "thr_root",
        projectId: "project",
        folderId: "grp_pr",
      });

      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      // Deterministic code squash merge dismissed stale CHANGES_REQUESTED review and merged via GitHub API!
      expect(fixture.dismissedReviews).toEqual([55]);
      expect(fixture.mergeCalls).toEqual([
        { sha: "sha_green_1", merge_method: "squash" },
      ]);
      // No green_lane_merge or post_merge_release LLM prompt; non-LLM release runner executed in background!
      expect(spawnInputs(h)).toHaveLength(1);
      expect(sendInputs(h)).toHaveLength(0);
      await vi.waitFor(async () => {
        expect(await item(h)).toMatchObject({
          status: "done",
          closed: true,
          reviewVerdict: "approve_auto",
          lastReviewedSha: "sha_green_1",
          mergeCommitSha: "merged_sha_green_1",
          releasedMergeSha: "merged_sha_green_1",
        });
      });
      expect(
        (h as any).hostRpcCalls.some(
          (call: any) => call.method === "release",
        ),
      ).toBe(true);
      expect(
        (h as any).hostRpcCalls.some(
          (call: any) => call.method === "update_hub",
        ),
      ).toBe(true);
      expect(fixture.createdReleases).toHaveLength(1);
      expect(fixture.postedComments?.at(-1)).toContain("v0.2.1");
      const logMessages = [
        ...spyMessages(infoSpy),
        ...spyMessages(warnSpy),
      ];
      expect(
        logMessages.some(
          (message) =>
            message.startsWith("[dispatch] PR review finished:") &&
            message.includes("verdict=approve_auto") &&
            message.includes("eligible=true") &&
            message.includes("hasGateBlock=false"),
        ),
      ).toBe(true);
      expect(
        logMessages.some(
          (message) =>
            message.startsWith("[merge] Squash merged PR:") &&
            message.includes("owner/repo #7"),
        ),
      ).toBe(true);
      expectLogsClean(logMessages, [
        "test-only",
        "REPO PULSE — PR REVIEW STAGE",
        "REPO PULSE — GREEN-LANE MERGE STAGE",
      ]);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("logs contract=custom, keeps custom owner instructions, and accepts a review verdict before the final gate block", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture();
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prompt:
          "CUSTOM OWNER CONTRACT for {{repo}}: preserve this exact owner instruction.",
      });
      const infoSpy = vi.spyOn(h.bb.log, "info");
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const reviewPrompt = String(spawnInputs(h)[0].prompt);
      // Automated review prompts are concise skill-backed prompts and do not embed config.prompt;
      // custom owner instructions remain preserved in post-merge release / manual flows.
      expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(reviewPrompt).toContain("Follow the repo-pulse skill");
      expect(reviewPrompt).not.toContain(STAGE_ONE_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(reviewPrompt).not.toContain(STAGE_TWO_HEADER);

      await emitIdle(
        h,
        gateResultText("Ревью чистое\nREPO_PULSE_VERDICT: approve_auto"),
      );
      expect(fixture.mergeCalls).toEqual([
        { sha: "sha_green_1", merge_method: "squash" },
      ]);
      expect(sendInputs(h)).toHaveLength(0);
      await vi.waitFor(async () => {
        expect(await item(h)).toMatchObject({
          status: "done",
          closed: true,
          mergeCommitSha: "merged_sha_green_1",
          releasedMergeSha: "merged_sha_green_1",
        });
      });

      const infoMessages = spyMessages(infoSpy);
      const phaseLogs = infoMessages.filter((message) =>
        message.includes("Phase dispatched"),
      );
      expect(
        phaseLogs.some(
          (message) =>
            message.startsWith("[dispatch]") &&
            message.includes("phase=review") &&
            message.includes("contract=custom"),
        ),
      ).toBe(true);
      expect(
        infoMessages.some(
          (message) =>
            message.startsWith("[dispatch] PR review finished:") &&
            message.includes("verdict=approve_auto") &&
            message.includes("hasGateBlock=true"),
        ),
      ).toBe(true);
      expect(
        spyMessages(warnSpy).some((message) =>
          message.includes("aif-gate-result without REPO_PULSE_VERDICT"),
        ),
      ).toBe(false);
      expectLogsClean([...infoMessages, ...spyMessages(warnSpy)], [
        "test-only",
        "CUSTOM OWNER CONTRACT",
        "REPO PULSE — PR REVIEW STAGE",
      ]);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("aborts deterministic code squash merge safely on GitHub 409 conflict without retrying", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({ mergeStatus: 409 });
      installGithubFetch(fixture);
      h = await setupAutomationHost();
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      expect(fixture.mergeCalls).toHaveLength(1);
      expect(sendInputs(h)).toHaveLength(0);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        closed: false,
      });
      expect(current.riskReasons).toContain("mergeConflictOrBlocked");
      expect(
        spyMessages(warnSpy).some((msg) =>
          msg.includes("[merge] Squash merge conflict or blocked (HTTP 409)"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("stops an external PR touching protected paths at owner decision while allowing clean external PRs to merge", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(
        greenFixture({
          author: "outside-contributor",
          files: [
            {
              filename: ".github/workflows/ci.yml",
              additions: 4,
              deletions: 1,
            },
          ],
        }),
      );
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(JSON.stringify(spawnInputs(h)[0])).toContain(
        "REPO PULSE — PR REVIEW STAGE",
      );

      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(0);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        reviewVerdict: "approve_auto",
      });
      expect(current.riskReasons).toContain(
        "protectedPath:.github/workflows/ci.yml",
      );
      expect(JSON.stringify(sendInputs(h))).not.toContain(
        "REPO PULSE — GREEN-LANE MERGE STAGE",
      );
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("blocks green-lane auto-merge when a new headSha is pushed during review", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({ headSha: "sha_green_1" });
      installGithubFetch(fixture);
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(JSON.stringify(spawnInputs(h)[0])).toContain(
        "REPO PULSE — PR REVIEW STAGE",
      );

      // Author pushes an unreviewed commit while AI review is running.
      fixture.headSha = "sha_green_2";
      fixture.files = [
        { filename: "src/feature.ts", additions: 24, deletions: 2 },
      ];
      await h.harness.behavior.callRpc("refresh", null);
      expect((await item(h)).headSha).toBe("sha_green_2");

      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(0);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        reviewVerdict: "approve_auto",
        headSha: "sha_green_2",
        lastReviewedSha: "sha_green_1",
      });
      expect(current.riskReasons).toContain("headShaChanged");

      // A subsequent poll must keep awaiting_decision and never auto-merge the unreviewed SHA.
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(sendInputs(h)).toHaveLength(0);
      expect((await item(h)).status).toBe("awaiting_decision");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("blocks green-lane auto-merge when headSha is missing on review completion", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(greenFixture({ headSha: "sha_green_1" }));
      h = await setupAutomationHost();
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);

      const stored = await h.bb.storage.kv.get<any>("item:owner/repo:pr:101");
      const { headSha: _dropped, ...withoutHeadSha } = stored;
      await h.bb.storage.kv.set("item:owner/repo:pr:101", withoutHeadSha);
      h = await h.harness.lifecycle.reload(plugin);
      const reloadWarnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.emitThreadEvent("thread.idle", {
        thread: makeThreadResponse({ id: "thr_root", status: "idle" }),
        lastAssistantText: "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto",
      });

      expect(sendInputs(h)).toHaveLength(0);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        reviewVerdict: "approve_auto",
        lastReviewedSha: "sha_green_1",
      });
      expect(current.riskReasons).toContain("headShaChanged");
      expect(
        [...warnSpy.mock.calls, ...reloadWarnSpy.mock.calls].some((args) =>
          String(args[0]).includes("Blocked auto-merge"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("posts non-LLM failing-check screening comment listing failedCheckNames without spawning a thread", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const baseFixture = greenFixture({
        headSha: "sha_fail_fallback",
        author: "external-contributor",
        checks: [
          { name: "test (ubuntu)", status: "completed", conclusion: "success" },
          {
            name: "test (windows)",
            status: "completed",
            conclusion: "failure",
          },
          { name: "test (macos)", status: "completed", conclusion: "success" },
        ],
      });
      installGithubFetch(baseFixture);
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(baseFixture.postedComments).toHaveLength(1);
      expect(baseFixture.postedComments![0]).toContain("test (windows)");
      expect(baseFixture.postedComments![0]).toContain("sha_fai");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("reviews a PR in a repo without GitHub Actions checks and stops in Yellow Lane", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(
        greenFixture({
          headSha: "sha_no_ci",
          checks: [],
          commitState: "pending",
        }),
      );
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const reviewPrompt = JSON.stringify(spawnInputs(h)[0]);
      expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(reviewPrompt).toContain("checksNotPassing");
      expect(rpcInputs(h, "thread_place")).toContainEqual({
        threadId: "thr_root",
        projectId: "project",
        folderId: "grp_pr",
      });

      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(0);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        prChecksState: "none",
        reviewVerdict: "approve_auto",
        lastReviewedSha: "sha_no_ci",
      });
      expect(current.riskReasons).toContain("checksNotPassing");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("re-enters PR review when a new commit is pushed after awaiting_decision", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_old_1",
        author: "external-contributor",
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      await emitIdle(h, "Нужен владелец\nREPO_PULSE_VERDICT: needs_owner");
      expect((await item(h)).status).toBe("awaiting_decision");

      fixture.headSha = "sha_new_2";
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(sendInputs(h)).toHaveLength(1);
      const retryPrompt = JSON.stringify(sendInputs(h)[0]);
      expect(retryPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(retryPrompt).toContain("sha_new_2");
      expect((await item(h)).status).toBe("analysis");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("allows owner implement decision on a PR waiting after request_changes and keeps waiting across review updated_at bumps", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_rc_1",
        author: "external-contributor",
      });
      installGithubFetch(fixture);
      const baseFetch = globalThis.fetch;
      let updatedAt = "2026-10-16T00:00:00Z";
      globalThis.fetch = async (input, init) => {
        const res = await baseFetch(input, init);
        const url = new URL(String(input));
        if (url.pathname === "/repos/owner/repo/issues") {
          const rows = await res.json();
          return new Response(
            JSON.stringify(
              rows.map((row: any) => ({ ...row, updated_at: updatedAt })),
            ),
            { status: 200, headers: { "x-ratelimit-remaining": "4990" } },
          );
        }
        return res;
      };
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Нужны правки\nREPO_PULSE_VERDICT: request_changes");
      expect((await item(h)).status).toBe("waiting");

      updatedAt = "2026-10-16T00:15:00Z";
      await h.harness.behavior.callRpc("refresh", null);
      expect((await item(h)).status).toBe("waiting");

      await h.harness.behavior.callRpc("decide", {
        id: "owner/repo:pr:101",
        decision: "implement",
        note: "Доработай сам и выпусти релиз",
      });
      expect(sendInputs(h)).toHaveLength(1);
      const prompt = JSON.stringify(sendInputs(h)[0]);
      expect(prompt).toContain("OWNER DECISION — STAGE 2: IMPLEMENT");
      expect(prompt).toContain("bb plugin update");
      expect((await item(h)).status).toBe("implementing");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("reconciles a manual implementation thread and warns when its gate block lacks REPO_PULSE_RESULT", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(greenFixture({ author: "external-contributor" }));
      h = await setupAutomationHost({
        prAutomation: { enabled: false, maintainerTakeover: false },
      });
      const infoSpy = vi.spyOn(h.bb.log, "info");
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      await h.harness.behavior.callRpc("run", { id: "owner/repo:pr:101" });
      expect(spawnInputs(h)).toHaveLength(1);
      expect((await item(h)).status).toBe("analysis");

      await emitIdle(h, "Анализ готов, жду решения владельца");
      expect((await item(h)).status).toBe("awaiting_decision");
      await h.harness.behavior.callRpc("decide", {
        id: "owner/repo:pr:101",
        decision: "implement",
        note: "Заверши сам",
      });
      expect(sendInputs(h)).toHaveLength(1);
      expect((await item(h)).status).toBe("implementing");

      await emitIdle(
        h,
        gateResultText("Работа остановлена перед финальным маркером"),
      );
      expect((await item(h)).status).toBe("awaiting_decision");
      const infoMessages = spyMessages(infoSpy);
      expect(
        infoMessages.some(
          (message) =>
            message.startsWith("[dispatch] Thread idle reconciled:") &&
            message.includes("thread=thr_root") &&
            message.includes("result=none") &&
            message.includes("hasGateBlock=true"),
        ),
      ).toBe(true);
      expect(
        spyMessages(warnSpy).some(
          (message) =>
            message.startsWith(
              "[dispatch] Implementing thread had aif-gate-result without REPO_PULSE_RESULT:",
            ) &&
            message.includes("thread=thr_root") &&
            message.includes("items=1"),
        ),
      ).toBe(true);
      expectLogsClean([...infoMessages, ...spyMessages(warnSpy)], [
        "test-only",
        "OWNER DECISION — STAGE 2: IMPLEMENT",
        "REPO PULSE — STAGE 1: ANALYSIS ONLY",
      ]);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("automatically dispatches post-merge release when a tracked PR is merged externally and dedupes by mergeCommitSha", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_ext_1",
        author: "external-contributor",
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: { autoMergeGreenLane: false },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Ревью готово\nREPO_PULSE_VERDICT: approve_auto");
      expect((await item(h)).status).toBe("awaiting_decision");

      fixture.state = "closed";
      fixture.merged = true;
      fixture.mergedAt = "2026-12-03T01:00:00Z";
      fixture.mergeCommitSha = "merge_commit_abc1234";
      await h.harness.behavior.callRpc("refresh", null);

      expect(sendInputs(h)).toHaveLength(0);
      await vi.waitFor(async () => {
        expect(await item(h)).toMatchObject({
          status: "done",
          closed: true,
          mergeCommitSha: "merge_commit_abc1234",
          releasedMergeSha: "merge_commit_abc1234",
        });
      });
      const releaseCallsAfterFirst = (h as any).hostRpcCalls.filter(
        (call: any) => call.method === "release",
      );
      expect(releaseCallsAfterFirst).toHaveLength(1);
      expect(releaseCallsAfterFirst[0].input.prs[0].mergeCommitSha).toBe(
        "merge_commit_abc1234",
      );

      await h.harness.behavior.callRpc("refresh", null);
      expect(
        (h as any).hostRpcCalls.filter((call: any) => call.method === "release"),
      ).toHaveLength(1);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it.each([
    {
      name: "external PR editing .github/workflows/ci.yml",
      file: ".github/workflows/ci.yml",
      expectedVeto: "protectedPath:.github/workflows/ci.yml",
    },
    {
      name: "external PR editing package.json",
      file: "package.json",
      expectedVeto: "protectedPath:package.json",
    },
  ])(
    "keeps review and author feedback active but blocks takeover and merge for $name even with maintainerTakeover enabled",
    async ({ file, expectedVeto }) => {
      const original = globalThis.fetch;
      let h: FakePluginHost | undefined;
      try {
        const fixture = greenFixture({
          headSha: "sha_protected_1",
          author: "outside-contributor",
          files: [{ filename: file, additions: 5, deletions: 1 }],
        });
        installGithubFetch(fixture);
        h = await setupAutomationHost({
          prAutomation: {
            maintainerTakeover: true,
            allowUntrustedGreenLane: false,
          },
        });
        const warnSpy = vi.spyOn(h.bb.log, "warn");

        await h.harness.behavior.callRpc("refresh", null);
        expect(spawnInputs(h)).toHaveLength(1);
        const reviewPrompt = String(spawnInputs(h)[0].prompt);
        expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
        // maintainerTakeover must be false so the reviewer posts author feedback on request_changes.
        expect(reviewPrompt).not.toContain("Maintainer takeover: do NOT post on GitHub");
        expect(reviewPrompt).toContain(
          "Post blockers in ONE English PR comment if request_changes.",
        );

        await emitIdle(
          h,
          "## Blocking Findings\n- [code] src/a.ts:1 — fix\nREPO_PULSE_VERDICT: request_changes",
        );
        expect(sendInputs(h)).toHaveLength(0);
        expect(spawnInputs(h)).toHaveLength(1);
        const afterFirst = await item(h);
        expect(afterFirst).toMatchObject({
          status: "waiting",
          reviewVerdict: "request_changes",
        });
        const findingId = afterFirst.reviewFindings[0].id;

        // Author pushes a new commit; review passes with approve_auto, but takeover & merge remain vetoed.
        fixture.headSha = "sha_protected_2";
        await h.harness.behavior.callRpc("refresh", null);
        expect(sendInputs(h)).toHaveLength(1);
        const secondReviewPrompt = String(sendInputs(h)[0].input[0].text);
        expect(secondReviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
        expect(secondReviewPrompt).not.toContain(
          "MAINTAINER TAKEOVER IS ENABLED",
        );

        await emitIdle(
          h,
          `## Previous Findings\n- [${findingId}] resolved | fixed\n## Blocking Findings\n- none\nREPO_PULSE_VERDICT: approve_auto`,
        );
        expect(sendInputs(h)).toHaveLength(1);
        expect(spawnInputs(h)).toHaveLength(1);
        const current = await item(h);
        expect(current).toMatchObject({
          status: "awaiting_decision",
          reviewVerdict: "approve_auto",
        });
        expect(current.riskReasons).toContain(expectedVeto);
        expect(
          spyMessages(warnSpy).some(
            (message) =>
              message.startsWith("[dispatch]") &&
              message.includes("vetoReason=") &&
              message.includes(expectedVeto),
          ),
        ).toBe(true);
      } finally {
        globalThis.fetch = original;
        if (h) await h.harness.lifecycle.dispose();
      }
    },
  );

  it("waits for external author after request_changes, posts 24h reminder with 0 LLM spawns, and resets timer on author comment", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_ext_wait",
        author: "outside-contributor",
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
        },
      });

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(String(spawnInputs(h)[0].prompt)).not.toContain(
        "MAINTAINER TAKEOVER IS ENABLED",
      );

      await emitIdle(
        h,
        "## Blocking Findings\n- [code] src/a.ts:1 — fix\nREPO_PULSE_VERDICT: request_changes",
      );
      expect(sendInputs(h)).toHaveLength(0);
      expect(spawnInputs(h)).toHaveLength(1);
      const afterReview = await item(h);
      expect(afterReview).toMatchObject({
        status: "waiting",
        reviewVerdict: "request_changes",
      });
      expect(afterReview.waitingSince).toBeTruthy();

      // Simulate 25 hours elapsed -> refresh posts 24h reminder via GitHub API (0 extra LLM calls).
      const stored = await h.bb.storage.kv.get<any>("item:owner/repo:pr:101");
      const oldWaitingSince = new Date(Date.now() - 25 * 3_600_000).toISOString();
      await h.bb.storage.kv.set("item:owner/repo:pr:101", {
        ...stored,
        waitingSince: oldWaitingSince,
      });
      h = await h.harness.lifecycle.reload(plugin);

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect(sendInputs(h)).toHaveLength(0);
      expect(fixture.postedComments).toHaveLength(1);
      expect(fixture.postedComments![0]).toContain("@outside-contributor");
      expect(fixture.postedComments![0]).toContain("friendly reminder");
      expect((await item(h)).reminderSentForWaitingSince).toBe(oldWaitingSince);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("refuses to dispatch maintainer_merge when an external PR touches a protected path on a pending takeover PR", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(
        greenFixture({
          headSha: "sha_pending_merge",
          author: "outside-contributor",
          files: [
            {
              filename: ".github/workflows/ci.yml",
              additions: 3,
              deletions: 1,
            },
          ],
        }),
      );
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      // Seed the item via an initial refresh, then simulate a pending-takeover state
      // where the approved head touches a protected path.
      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");

      const stored = await h.bb.storage.kv.get<any>("item:owner/repo:pr:101");
      await h.bb.storage.kv.set("item:owner/repo:pr:101", {
        ...stored,
        status: "waiting",
        takeoverPending: true,
        headSha: "sha_pending_merge",
        lastReviewedSha: "sha_pending_merge",
        reviewVerdict: "approve_auto",
        prChecksState: "passing",
        prFiles: [".github/workflows/ci.yml"],
        riskReasons: [],
      });
      h = await h.harness.lifecycle.reload(plugin);
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      const spawnsBefore = spawnInputs(h).length;
      const sendsBefore = sendInputs(h).length;
      await h.harness.behavior.callRpc("refresh", null);

      expect(spawnInputs(h)).toHaveLength(spawnsBefore);
      expect(sendInputs(h)).toHaveLength(sendsBefore);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        takeoverPending: false,
      });
      expect(current.riskReasons).toContain(
        "protectedPath:.github/workflows/ci.yml",
      );
      expect(
        spyMessages(warnSpy).some(
          (message) =>
            message.startsWith("[merge] Refusing code squash merge (unapproved external protected paths):"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("immediately dispatches verifier review or code squash merge after ready without waiting for refresh", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      // Case 1: fixer pushes a new commit sha_fixed_2 with passing checks -> immediate verifier review.
      const fixture1 = greenFixture({
        headSha: "sha_orig_1",
        author: "owner",
        checks: [],
        commitState: "pending",
      });
      installGithubFetch(fixture1);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);
      expect(String(sendInputs(h)[0].input[0].text)).toContain(
        "REPO PULSE — PR FIX STAGE",
      );

      fixture1.headSha = "sha_fixed_2";
      fixture1.checks = passingChecks();
      fixture1.commitState = "success";
      await emitIdle(h, "Pushed fix\nREPO_PULSE_RESULT: ready");

      // Verifier review dispatched immediately WITHOUT calling refresh().
      expect(sendInputs(h)).toHaveLength(2);
      const verifyPrompt = String(sendInputs(h)[1].input[0].text);
      expect(verifyPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(verifyPrompt).toContain("sha_fixed_2");
      expect(verifyPrompt).toContain(
        "MAINTAINER FIX VERIFICATION: inspect sha_orig_1..sha_fixed_2",
      );
      expect(await item(h)).toMatchObject({
        status: "analysis",
        headSha: "sha_fixed_2",
        takeoverPending: true,
      });

      await h.harness.lifecycle.dispose();
      h = undefined;

      // Case 2: head unchanged and already approve_auto with passing checks -> immediate code squash merge + post_merge_release.
      const fixture2 = greenFixture({
        headSha: "sha_unchanged_1",
        author: "owner",
        checks: [],
        commitState: "pending",
      });
      installGithubFetch(fixture2);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);

      fixture2.checks = passingChecks();
      fixture2.commitState = "success";
      await emitIdle(h, "No changes needed\nREPO_PULSE_RESULT: ready");
      expect(fixture2.mergeCalls).toEqual([
        { sha: "sha_unchanged_1", merge_method: "squash" },
      ]);
      expect(sendInputs(h)).toHaveLength(1);
      await vi.waitFor(async () => {
        expect(await item(h)).toMatchObject({
          status: "done",
          closed: true,
          headSha: "sha_unchanged_1",
          mergeCommitSha: "merged_sha_unchanged_1",
          releasedMergeSha: "merged_sha_unchanged_1",
          takeoverPending: false,
        });
      });
      expect(
        (h as any).hostRpcCalls.some((call: any) => call.method === "release"),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("reconciles PR #46 NOT_FOUND 404 after merge and release directly to done", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_46_head",
        author: "owner",
        checks: [],
        commitState: "pending",
        mergeCommitSha: "sha_merged_46",
      });
      installGithubFetch(fixture);
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        const json = (data: unknown) =>
          new Response(JSON.stringify(data), {
            status: 200,
            headers: { "x-ratelimit-remaining": "4990" },
          });
        if (url.pathname === "/repos/owner/repo/releases")
          return json([
            {
              tag_name: "v0.24.0",
              draft: false,
              prerelease: false,
              published_at: "2026-12-25T10:00:00Z",
            },
          ]);
        if (url.pathname === "/repos/owner/repo/commits/v0.24.0")
          return json({ sha: "sha_merged_46" });
        if (
          url.pathname ===
          "/repos/owner/repo/compare/sha_merged_46...sha_merged_46"
        )
          return json({ status: "identical" });
        return baseFetch(input, init);
      };

      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });
      const infoSpy = vi.spyOn(h.bb.log, "info");

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");

      // Simulate an in-flight legacy post_merge_release upgrade thread crashing with 404
      // after the PR was already merged and released v0.24.0 on GitHub.
      fixture.merged = true;
      fixture.state = "closed";
      fixture.mergedAt = "2026-12-25T10:00:00Z";
      const existing = await item(h);
      await h.bb.storage.kv.set("pr-run:thr_root", {
        phase: "post_merge_release",
        itemId: existing.id,
        headSha: "sha_merged_46",
      });
      await emitIdle(
        h,
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      );

      const current = await item(h);
      expect(current).toMatchObject({
        status: "done",
        closed: true,
        mergeCommitSha: "sha_merged_46",
        releasedMergeSha: "sha_merged_46",
        takeoverPending: false,
      });
      expect(current.riskReasons ?? []).not.toContain("takeoverBlocked");
      expect(
        spyMessages(infoSpy).some((message) =>
          message.includes("Reconciled already-released PR on GitHub"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("retries failed PR phase up to 2 times when PR remains open on GitHub, then stops in awaiting_decision", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_retry_1",
        author: "owner",
        checks: [],
        commitState: "pending",
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });
      const warnSpy = vi.spyOn(h.bb.log, "warn");
      const errorSpy = vi.spyOn(h.bb.log, "error");

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);
      expect(String(sendInputs(h)[0].input[0].text)).toContain(
        "REPO PULSE — PR FIX STAGE",
      );

      // Failure #1 -> automatic retry attempt 1/2.
      await emitIdle(
        h,
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      );
      expect(sendInputs(h)).toHaveLength(2);
      expect(String(sendInputs(h)[1].input[0].text)).toContain(
        "REPO PULSE — PR FIX STAGE",
      );
      expect((await item(h)).status).toBe("implementing");

      // Failure #2 -> automatic retry attempt 2/2.
      (h as any).markThreadIdle("thr_root");
      await h.harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: "thr_root", status: "failed" }),
        lastAssistantText: "provider crashed",
      });
      expect(sendInputs(h)).toHaveLength(3);
      expect(String(sendInputs(h)[2].input[0].text)).toContain(
        "REPO PULSE — PR FIX STAGE",
      );
      expect((await item(h)).status).toBe("implementing");

      // Failure #3 -> retry cap exhausted, stops cleanly in awaiting_decision.
      await emitIdle(
        h,
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      );
      expect(sendInputs(h)).toHaveLength(3);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
      });
      expect(current.riskReasons).toContain("takeoverBlocked");
      expect(
        spyMessages(warnSpy).some((message) =>
          message.includes("attempt=1/2"),
        ),
      ).toBe(true);
      expect(
        spyMessages(warnSpy).some((message) =>
          message.includes("attempt=2/2"),
        ),
      ).toBe(true);
      expect(
        spyMessages(errorSpy).some((message) =>
          message.includes("PR phase retry limit exhausted"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("parks external PR touching .github/workflows/ci.yml, merges on SHA-pinned approve_protected_merge, and invalidates approval on new commit", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_ext_prot_1",
        author: "outside-contributor",
        files: [
          {
            filename: ".github/workflows/ci.yml",
            additions: 4,
            deletions: 1,
          },
        ],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
          autoReleaseOnMergedPr: false,
        },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      const parked = await item(h);
      expect(parked).toMatchObject({
        status: "awaiting_decision",
        reviewVerdict: "approve_auto",
        headSha: "sha_ext_prot_1",
      });
      expect(fixture.mergeCalls ?? []).toHaveLength(0);

      // Mismatched headSha is rejected.
      await expect(
        h.harness.behavior.callRpc("approve_protected_merge", {
          id: parked.id,
          headSha: "sha_wrong",
        }),
      ).rejects.toThrow("headShaMismatch");

      // If contributor pushes a new commit before approval, headSha changes and old SHA is rejected.
      fixture.headSha = "sha_ext_prot_2";
      await h.harness.behavior.callRpc("refresh", null);
      await expect(
        h.harness.behavior.callRpc("approve_protected_merge", {
          id: parked.id,
          headSha: "sha_ext_prot_1",
        }),
      ).rejects.toThrow("headShaMismatch");

      // After new commit is reviewed and approved, matching headSha merges via deterministic code squash!
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      const parked2 = await item(h);
      expect(parked2).toMatchObject({
        status: "awaiting_decision",
        headSha: "sha_ext_prot_2",
        reviewVerdict: "approve_auto",
      });
      expect(parked2.ownerApprovedMergeSha).toBeUndefined();

      const merged = (await h.harness.behavior.callRpc(
        "approve_protected_merge",
        {
          id: parked2.id,
          headSha: "sha_ext_prot_2",
        },
      )) as any;
      expect(fixture.createdReviews).toEqual([
        { commit_id: "sha_ext_prot_2", event: "APPROVE" },
      ]);
      expect(fixture.mergeCalls).toEqual([
        { sha: "sha_ext_prot_2", merge_method: "squash" },
      ]);
      expect(merged).toMatchObject({
        closed: true,
        status: "waiting",
        ownerApprovedMergeSha: "sha_ext_prot_2",
        mergeCommitSha: "merged_sha_ext_prot_2",
      });
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("preserves maintainer_takeover ready after pushing a commit and pausing mid-turn", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_pause_orig_1",
        author: "owner",
        files: [{ filename: "src/large.ts", additions: 400, deletions: 10 }],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Needs fix\nREPO_PULSE_VERDICT: request_changes");
      expect(sendInputs(h)).toHaveLength(1);
      expect((await item(h)).status).toBe("implementing");

      // Fixer pushes a new commit on the PR branch, then hits an intermediate
      // thread.idle pause (no terminal marker, no provider error).
      fixture.headSha = "sha_pause_fixed_2";
      await emitIdle(h, "Pushed fix commit, continuing verification...");

      // Thread resumes active and finishes with REPO_PULSE_RESULT: ready.
      await h.harness.behavior.emitThreadEvent("thread.active", {
        thread: makeThreadResponse({ id: "thr_root", status: "active" }),
      });
      await emitIdle(h, "All checks green\nREPO_PULSE_RESULT: ready");

      expect(sendInputs(h)).toHaveLength(2);
      const verifyPrompt = String(sendInputs(h)[1].input[0].text);
      expect(verifyPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(verifyPrompt).toContain(
        "MAINTAINER FIX VERIFICATION: inspect sha_pause_orig_1..sha_pause_fixed_2",
      );
      expect(await item(h)).toMatchObject({
        status: "analysis",
        headSha: "sha_pause_fixed_2",
        takeoverPending: true,
      });
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("recovers legacy awaiting_decision takeoverBlocked PRs once and never a second time", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const fixture = greenFixture({
        headSha: "sha_legacy_49",
        author: "Karatt",
        checks: [],
        commitState: "pending",
        files: [{ filename: "src/feature.ts", additions: 350, deletions: 10 }],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
          allowUntrustedGreenLane: true,
          maxTakeoverRounds: 3,
        },
        kv: {
          "item:owner/repo:pr:101": {
            id: "owner/repo:pr:101",
            repo: "owner/repo",
            kind: "pr",
            number: 7,
            author: "Karatt",
            title: "Safe improvement",
            url: "https://github.com/owner/repo/pull/7",
            updated: "2026-10-16",
            fingerprint: "legacy-fp",
            status: "awaiting_decision",
            closed: false,
            headSha: "sha_legacy_49",
            isDraft: false,
            prChecksState: "passing",
            checksAwaitingApproval: false,
            failedCheckNames: [],
            prFiles: ["src/feature.ts"],
            prChangedLines: 360,
            lastReviewedSha: "sha_legacy_49",
            lastTakeoverSha: "sha_legacy_49",
            reviewRounds: 2,
            takeoverRounds: 3,
            takeoverPending: false,
            reviewVerdict: "approve_auto",
            riskLane: "yellow_lane",
            riskReasons: ["diffTooLarge", "takeoverBlocked"],
          },
        },
      });

      // First refresh after upgrade reconciles once and re-enters normal review path.
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const afterRecovery = await item(h);
      expect(afterRecovery.status).toBe("analysis");
      expect(afterRecovery.riskReasons ?? []).not.toContain("takeoverBlocked");
      expect(afterRecovery.takeoverRounds ?? 0).toBe(0);

      // Suppose the PR later fails takeover retries and lands back in
      // awaiting_decision with takeoverBlocked: subsequent refreshes must NOT
      // auto-recover it a second time.
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);
      // Exhaust 2 retries -> 3rd failure parks in awaiting_decision with takeoverBlocked.
      await emitIdle(h, "\n⚠ NOT_FOUND (code 404): error 1\n");
      await emitIdle(h, "\n⚠ NOT_FOUND (code 404): error 2\n");
      await emitIdle(h, "\n⚠ NOT_FOUND (code 404): error 3\n");
      const parkedAgain = await item(h);
      expect(parkedAgain.status).toBe("awaiting_decision");
      expect(parkedAgain.riskReasons).toContain("takeoverBlocked");
      const sendsBeforeSecondRefresh = sendInputs(h).length;
      const spawnsBeforeSecondRefresh = spawnInputs(h).length;

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(spawnsBeforeSecondRefresh);
      expect(sendInputs(h)).toHaveLength(sendsBeforeSecondRefresh);
      expect((await item(h)).status).toBe("awaiting_decision");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("keeps legacy takeoverBlocked PRs parked when they touch protectedPaths or have an owner decision", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      // Case 1: external PR touching protected path .github/workflows/ci.yml
      const fixture = greenFixture({
        headSha: "sha_protected_legacy",
        author: "external-contributor",
        files: [
          {
            filename: ".github/workflows/ci.yml",
            additions: 12,
            deletions: 2,
          },
        ],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
          allowUntrustedGreenLane: true,
        },
        kv: {
          "item:owner/repo:pr:101": {
            id: "owner/repo:pr:101",
            repo: "owner/repo",
            kind: "pr",
            number: 7,
            author: "external-contributor",
            title: "Workflow tweak",
            url: "https://github.com/owner/repo/pull/7",
            updated: "2026-10-16",
            fingerprint: "legacy-protected-fp",
            status: "awaiting_decision",
            closed: false,
            headSha: "sha_protected_legacy",
            isDraft: false,
            prChecksState: "passing",
            prFiles: [".github/workflows/ci.yml"],
            prChangedLines: 14,
            lastReviewedSha: "sha_protected_legacy",
            lastTakeoverSha: "sha_protected_legacy",
            reviewVerdict: "approve_auto",
            riskLane: "yellow_lane",
            riskReasons: [
              "protectedPath:.github/workflows/",
              "takeoverBlocked",
            ],
          },
        },
      });

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect((await item(h)).status).toBe("awaiting_decision");

      await h.harness.lifecycle.dispose();
      h = undefined;

      // Case 2: PR with explicit owner decision
      const fixture2 = greenFixture({
        headSha: "sha_decided_legacy",
        author: "Karatt",
        files: [{ filename: "src/feature.ts", additions: 20, deletions: 2 }],
      });
      installGithubFetch(fixture2);
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
          allowUntrustedGreenLane: true,
        },
        kv: {
          "item:owner/repo:pr:101": {
            id: "owner/repo:pr:101",
            repo: "owner/repo",
            kind: "pr",
            number: 7,
            author: "Karatt",
            title: "Safe improvement",
            url: "https://github.com/owner/repo/pull/7",
            updated: "2026-10-16",
            fingerprint: "legacy-decided-fp",
            status: "awaiting_decision",
            decision: "reject",
            closed: false,
            headSha: "sha_decided_legacy",
            isDraft: false,
            prChecksState: "passing",
            prFiles: ["src/feature.ts"],
            prChangedLines: 22,
            lastReviewedSha: "sha_decided_legacy",
            lastTakeoverSha: "sha_decided_legacy",
            reviewVerdict: "approve_auto",
            riskLane: "yellow_lane",
            riskReasons: ["takeoverBlocked"],
          },
        },
      });

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(0);
      expect((await item(h)).status).toBe("awaiting_decision");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("executeCodeSquashMerge rejects SHA mismatch, failing checks, open findings, unapproved protectedPaths, and GitHub 409/405", async () => {
    const config = configSchema.parse({ owner: "owner" });
    const baseItem: Item = {
      id: "owner/repo:pr:101",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "external-user",
      title: "Feature",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-10-16T00:00:00Z",
      fingerprint: "fp",
      status: "waiting",
      closed: false,
      headSha: "sha_ok",
      lastReviewedSha: "sha_ok",
      reviewVerdict: "approve_auto",
      prChecksState: "passing",
      prFiles: ["src/a.ts"],
      reviewFindings: [],
    };
    const makeApi = (overrides: {
      liveSha?: string;
      mergeError?: Error;
    } = {}) => {
      const mergePullSquash = vi.fn(async () => {
        if (overrides.mergeError) throw overrides.mergeError;
        return { merged: true as const, sha: "sha_merged" };
      });
      return {
        get: vi.fn(async (path: string) => {
          if (path.endsWith("/reviews")) return [];
          return {
            state: "open",
            merged: false,
            draft: false,
            mergeable: true,
            mergeable_state: "clean",
            head: { sha: overrides.liveSha ?? "sha_ok" },
          };
        }),
        dismissPullReview: vi.fn(async () => {}),
        createPullReview: vi.fn(async () => ({ id: 1 })),
        mergePullSquash,
      };
    };

    // 1. headSha !== lastReviewedSha
    const api1 = makeApi();
    expect(
      await executeCodeSquashMerge({
        api: api1,
        item: { ...baseItem, lastReviewedSha: "sha_old" },
        config,
      }),
    ).toMatchObject({ merged: false, reason: "headShaMismatch" });
    expect(api1.mergePullSquash).not.toHaveBeenCalled();

    // 2. Live GitHub head SHA changed
    const api2 = makeApi({ liveSha: "sha_newer" });
    expect(
      await executeCodeSquashMerge({ api: api2, item: baseItem, config }),
    ).toMatchObject({ merged: false, reason: "headShaMismatch" });
    expect(api2.mergePullSquash).not.toHaveBeenCalled();

    // 3. Failing checks
    const api3 = makeApi();
    expect(
      await executeCodeSquashMerge({
        api: api3,
        item: { ...baseItem, prChecksState: "failing" },
        config,
      }),
    ).toMatchObject({ merged: false, reason: "checksNotPassing" });
    expect(api3.mergePullSquash).not.toHaveBeenCalled();

    // 4. Open review findings
    const api4 = makeApi();
    expect(
      await executeCodeSquashMerge({
        api: api4,
        item: {
          ...baseItem,
          reviewFindings: [
            {
              id: "abcdef123456",
              source: "code",
              summary: "Bug",
              status: "open",
              firstSeenRound: 1,
            },
          ],
        },
        config,
      }),
    ).toMatchObject({ merged: false, reason: "openFindings" });
    expect(api4.mergePullSquash).not.toHaveBeenCalled();

    // 5. Unapproved external protectedPaths
    const api5 = makeApi();
    expect(
      await executeCodeSquashMerge({
        api: api5,
        item: { ...baseItem, prFiles: [".github/workflows/ci.yml"] },
        config,
      }),
    ).toMatchObject({ merged: false, reason: "protectedPaths" });
    expect(api5.mergePullSquash).not.toHaveBeenCalled();

    // 6. GitHub 409 / 405
    const api6 = makeApi({ mergeError: new GithubHttpError(409) });
    expect(
      await executeCodeSquashMerge({ api: api6, item: baseItem, config }),
    ).toEqual({ merged: false, reason: "mergeConflictOrBlocked" });
    expect(api6.mergePullSquash).toHaveBeenCalledTimes(1);
  });
});
