import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { mergeItem, type Item } from "../src/modules/activity/index";
import type { Section } from "../src/modules/placement/index";
import {
  evaluatePrRisk,
  maintainerTakeoverReason,
  resumableTakeoverReason,
  reviewRoundLimitReached,
} from "../src/modules/policy/index";
import { buildAuthorHandoffComment } from "../src/modules/dispatch/server/services/github-actions-executor";
import { prReviewPrompt } from "../src/modules/review/index";
import { configSchema } from "../src/modules/settings/index";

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

type Fixture = {
  author: string;
  headSha: string;
  open: boolean;
  files?: Array<{ filename: string; additions: number; deletions: number }>;
  checks: Array<{ name: string; status: string; conclusion: string | null }>;
  prRuns: Array<{ id: number; conclusion: string | null; status: string }>;
  reviews: Array<{
    id: number;
    user: { login: string; type: string };
    state: string;
    submitted_at: string;
    html_url: string;
  }>;
  comments: Array<{
    id: number;
    user: { login: string; type: string };
    body?: string;
    created_at: string;
    updated_at: string;
    html_url: string;
  }>;
  postedComments?: string[];
  patchCalls?: Array<{ path: string; body: Record<string, unknown> }>;
  mergeCalls?: Array<{ sha: string; merge_method: string }>;
  mergeStatus?: number;
  mergeCommitSha?: string;
  merged?: boolean;
  dismissedReviews?: number[];
  createdReviews?: Array<{ commit_id: string; event: string }>;
  issues: Array<Record<string, unknown>>;
  mainRuns: Array<{
    id: number;
    name: string;
    conclusion: string;
    status: string;
    head_sha: string;
    updated_at: string;
    html_url: string;
  }>;
};

const fixture = (overrides: Partial<Fixture> = {}): Fixture => ({
  author: "external-contributor",
  headSha: "sha_a",
  open: true,
  checks: [
    { name: "test (ubuntu)", status: "completed", conclusion: "success" },
    { name: "test (windows)", status: "completed", conclusion: "success" },
    { name: "test (macos)", status: "completed", conclusion: "success" },
  ],
  prRuns: [],
  reviews: [],
  comments: [],
  issues: [],
  mainRuns: [],
  ...overrides,
});

function installFetch(f: Fixture) {
  const json = (data: unknown, status = 200) =>
    new Response(JSON.stringify(data), {
      status,
      headers: { "x-ratelimit-remaining": "4990" },
    });
  globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const path = url.pathname;
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "PUT" && path === "/repos/owner/repo/pulls/7/merge") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      f.mergeCalls ??= [];
      f.mergeCalls.push({
        sha: String(parsed?.sha ?? ""),
        merge_method: String(parsed?.merge_method ?? ""),
      });
      if (f.mergeStatus && f.mergeStatus !== 200) {
        return json({ message: "merge conflict or blocked" }, f.mergeStatus);
      }
      f.merged = true;
      f.open = false;
      const sha = f.mergeCommitSha ?? `merged_${parsed?.sha ?? f.headSha}`;
      f.mergeCommitSha = sha;
      return json({ merged: true, sha, message: "Pull Request successfully merged" });
    }
    if (method === "POST" && path === "/repos/owner/repo/pulls/7/reviews") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      f.createdReviews ??= [];
      f.createdReviews.push({
        commit_id: String(parsed?.commit_id ?? ""),
        event: String(parsed?.event ?? ""),
      });
      return json({ id: 800 + f.createdReviews.length });
    }
    const dismissMatch =
      method === "PUT"
        ? path.match(/^\/repos\/owner\/repo\/pulls\/7\/reviews\/(\d+)\/dismissals$/)
        : null;
    if (dismissMatch) {
      f.dismissedReviews ??= [];
      f.dismissedReviews.push(Number(dismissMatch[1]));
      return json({ id: Number(dismissMatch[1]), state: "DISMISSED" });
    }
    if (method === "POST" && path === "/repos/owner/repo/releases") {
      return json({
        id: 700,
        tag_name: "v1.0.1",
        html_url: "https://github.com/owner/repo/releases/tag/v1.0.1",
      });
    }
    if (
      method === "PATCH" &&
      (path === "/repos/owner/repo/issues/7" ||
        path === "/repos/owner/repo/pulls/7")
    ) {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      f.patchCalls ??= [];
      f.patchCalls.push({ path, body: parsed });
      if (parsed?.state === "closed") f.open = false;
      return json({
        id: 101,
        number: 7,
        state: parsed?.state ?? "open",
        html_url: "https://github.com/owner/repo/pull/7",
      });
    }
    if (method === "POST" && path === "/repos/owner/repo/issues/7/comments") {
      const parsed = init?.body ? JSON.parse(String(init.body)) : {};
      if (typeof parsed?.body === "string") {
        f.postedComments ??= [];
        f.postedComments.push(parsed.body);
      }
      return json({
        id: 900 + (f.postedComments?.length ?? 1),
        html_url: "https://github.com/owner/repo/pull/7#issuecomment-901",
      });
    }
    const user = { login: f.author, type: "User" };
    const pr = {
      id: 101,
      number: 7,
      title: "Contribution",
      state: "open",
      user,
      html_url: "https://github.com/owner/repo/pull/7",
      updated_at: "2026-10-16T00:00:00Z",
      pull_request: {},
    };
    if (path === "/repos/owner/repo")
      return json({ default_branch: "main", archived: false });
    if (path === "/repos/owner/repo/issues")
      return json([...(f.open ? [pr] : []), ...f.issues]);
    if (path === "/repos/owner/repo/pulls/7")
      return json({
        ...pr,
        state: f.merged ? "closed" : "open",
        draft: false,
        merged: f.merged ?? false,
        merge_commit_sha: f.mergeCommitSha ?? null,
        head: { sha: f.headSha, repo: { full_name: "fork/repo" } },
      });
    if (path === `/repos/owner/repo/commits/${f.headSha}/check-runs`)
      return json({ check_runs: f.checks });
    if (path === `/repos/owner/repo/commits/${f.headSha}/status`)
      return json({
        state: f.checks.length ? "success" : "pending",
        total_count: 0,
      });
    if (path === "/repos/owner/repo/pulls/7/files")
      return json(
        f.files ?? [{ filename: "src/a.ts", additions: 5, deletions: 1 }],
      );
    if (path === "/repos/owner/repo/pulls/7/reviews") return json(f.reviews);
    if (path === "/repos/owner/repo/issues/7/comments") return json(f.comments);
    if (path === "/repos/owner/repo/actions/runs") {
      if (url.searchParams.get("head_sha"))
        return json({ total_count: f.prRuns.length, workflow_runs: f.prRuns });
      return json({ workflow_runs: f.mainRuns.slice(0, 1) });
    }
    return json([]);
  };
}

async function setupHost(
  options: {
    activePlugin?: boolean;
    takeover?: boolean;
    allowUntrustedGreenLane?: boolean;
    autoIssues?: boolean;
    autoFixMainFailures?: boolean;
    fixer?: boolean;
  } = {},
) {
  const rows = sections.map((section) => ({ ...section }));
  let spawned = 0;
  const statuses = new Map<string, string>();
  const providers = new Map<string, string>();
  const outputs = new Map<string, string>();
  const h = createFakePluginHost({
    settings: { githubToken: "test-only" },
    pluginId: "repo-pulse",
    experimental_callHostRpc: async (call: any) => {
      if (call.method === "scan") return { "owner/repo": "/work/repo" };
      if (call.method === "release")
        return {
          status: "released",
          version: "1.0.1",
          tagName: "v1.0.1",
          releaseSha: "rel_sha_101",
          bump: "patch",
          changelogBody: "## 1.0.1 — 2026-10-16\n\n- Contribution (#7 by @owner)",
          releasedMergeShas: (call.input?.prs ?? []).map(
            (p: any) => p.mergeCommitSha,
          ),
          releasedPrNumbers: (call.input?.prs ?? []).map((p: any) => p.number),
        };
      if (call.method === "update_hub")
        return {
          status: "running",
          pluginId: "repo",
          version: call.input?.expectedVersion,
        };
      return { path: call.input.path };
    },
    sdk: {
      plugins: {
        list: async () => ({
          plugins: options.activePlugin
            ? [
                {
                  id: "repo",
                  name: "Repo",
                  enabled: true,
                  source: "git:https://github.com/owner/repo.git@v1.0.0",
                },
              ]
            : [],
        }),
        callRpc: async (args: any) => {
          if (args.method === "sections_list") return { sections: rows };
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
            rows.push(created);
            return created;
          }
          if (args.method === "thread_place") return { ok: true };
          throw new Error(`unexpected RPC ${args.method}`);
        },
      },
      threads: {
        spawn: async (input: any) => {
          const id = `thr_${++spawned}`;
          statuses.set(id, "active");
          if (input?.providerId) providers.set(id, input.providerId);
          return { id } as any;
        },
        get: async (input: any) =>
          makeThreadResponse({
            id: input.threadId,
            status: statuses.get(input.threadId) ?? "idle",
            ...(providers.has(input.threadId)
              ? { providerId: providers.get(input.threadId) }
              : {}),
          }),
        output: async (input: any) => ({
          output: outputs.get(input.threadId) ?? "",
        }) as any,
        send: async (input: any) => {
          statuses.set(input.threadId, "active");
          return {} as any;
        },
        stop: async () => ({}) as any,
      },
    },
  } as any);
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
      ...(options.fixer
        ? { fixerProvider: "devin", fixerModel: "swe-2-1-medium" }
        : {}),
      prAutomation: {
        maintainerTakeover: options.takeover ?? false,
        allowUntrustedGreenLane:
          options.allowUntrustedGreenLane ?? (options.takeover ?? false),
        autoIssues: options.autoIssues ?? false,
        ...(options.autoFixMainFailures !== undefined
          ? { autoFixMainFailures: options.autoFixMainFailures }
          : {}),
      },
    }),
  );
  const idle = async (threadId: string, text: string) => {
    statuses.set(threadId, "idle");
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: threadId, status: "idle" }),
      lastAssistantText: text,
    });
  };
  const active = async (threadId: string) => {
    statuses.set(threadId, "active");
    await h.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: threadId,
        status: "active",
        ...(providers.has(threadId) ? { providerId: providers.get(threadId) } : {}),
      }),
    });
  };
  return { h, idle, active, outputs, statuses, providers };
}

const calls = (h: FakePluginHost, path: string) =>
  h.harness.inspection.sdk.callsTo(path).map(([args]) => args as any);
const prompts = (h: FakePluginHost) => [
  ...calls(h, "threads.spawn").map((args) => String(args.prompt)),
  ...calls(h, "threads.send").map((args) => String(args.input[0].text)),
];
const items = async (h: FakePluginHost) =>
  ((await h.harness.behavior.callRpc("list", null)) as any).items as Item[];
const pr = async (h: FakePluginHost) =>
  (await items(h)).find((entry) => entry.kind === "pr" && entry.number === 7)!;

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

let original: typeof fetch;
let host: FakePluginHost | undefined;
afterEach(async () => {
  vi.restoreAllMocks();
  if (original) globalThis.fetch = original;
  if (host) await host.harness.lifecycle.dispose();
  host = undefined;
});
const begin = () => {
  original = globalThis.fetch;
};

describe("PR review convergence", () => {
  it("re-reviews only against the previous SHA, then hands the PR to the owner at the round limit", async () => {
    begin();
    const f = fixture();
    installFetch(f);
    const { h, idle } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("Round: 1/3 (search)");
    expect(prompts(h)[0]).toContain("Evaluate plugin fit first");
    await idle("thr_1", "Нужны правки\nREPO_PULSE_VERDICT: request_changes");
    expect(await pr(h)).toMatchObject({ status: "waiting", reviewRounds: 1 });

    f.headSha = "sha_b";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("Round: 2/3 (closure_first)");
    expect(prompts(h)[1]).toContain("Re-review sha_a..sha_b");
    expect(prompts(h)[1]).toContain("block only on real [regression]/[security]");
    await idle("thr_1", "Ещё правки\nREPO_PULSE_VERDICT: request_changes");

    f.headSha = "sha_c";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(3);
    expect(prompts(h)[2]).toContain("Round: 3/3 (closure_first)");
    expect(prompts(h)[2]).toContain("REPO_PULSE_VERDICT: approve_auto | request_changes | needs_owner");
    await idle("thr_1", "## Blocking Findings\n- [regression] src/a.ts:1 — still broken\nREPO_PULSE_VERDICT: request_changes");
    expect(await pr(h)).toMatchObject({
      status: "waiting",
      reviewRounds: 3,
    });

    f.headSha = "sha_d";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(3);
    const current = await pr(h);
    expect(current.status).toBe("waiting");
    expect(current.roundLimitHandoffSha).toBe("sha_d");
    expect(f.postedComments).toHaveLength(1);
    expect(f.postedComments?.[0]).toContain("@external-contributor");
    expect(f.postedComments?.[0]).toContain("still broken");

    // Same headSha: zero further model runs and zero duplicate comments.
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(3);
    expect(f.postedComments).toHaveLength(1);
  });

  it("seeds the round count from change requests the owner already posted and hands off to author instead of awaiting_decision", async () => {
    begin();
    const ownerReview = (id: number) => ({
      id,
      user: { login: "owner", type: "User" },
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-10-15T00:00:00Z",
      html_url: `https://github.com/owner/repo/pull/7#pullrequestreview-${id}`,
    });
    const f = fixture({ reviews: [ownerReview(1), ownerReview(2), ownerReview(3)] });
    installFetch(f);
    const { h } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
    expect(await pr(h)).toMatchObject({
      status: "waiting",
      reviewRounds: 3,
      roundLimitHandoffSha: "sha_a",
    });
    expect(f.postedComments).toHaveLength(1);

    // Author pushes a new commit -> resets round counters (even though old GitHub reviews remain) and restarts normal review.
    f.headSha = "sha_fresh";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("Round: 1/3");
    expect(await pr(h)).toMatchObject({
      status: "analysis",
      reviewRounds: 0,
      takeoverRounds: 0,
      roundResetBaseline: 3,
    });
  });

  it("recognizes workflow runs waiting for maintainer approval", async () => {
    begin();
    installFetch(
      fixture({
        checks: [],
        prRuns: [{ id: 9, status: "completed", conclusion: "action_required" }],
      }),
    );
    const { h } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("Checks awaiting approval are handled automatically");
    expect(prompts(h)[0]).toContain("checksAwaitingApproval");
    expect(await pr(h)).toMatchObject({
      prChecksState: "none",
      checksAwaitingApproval: true,
    });
  });

  it("never tells the reviewer that the owner must approve workflow runs", () => {
    const config = configSchema.parse({ owner: "owner" });
    const prompt = prReviewPrompt({
      config,
      item: {
        id: "owner/repo:pr:1",
        repo: "owner/repo",
        kind: "pr",
        number: 7,
        author: "external-contributor",
        title: "Contribution",
        url: "https://github.com/owner/repo/pull/7",
        updated: "2026-10-16T00:00:00Z",
        fingerprint: "f",
        status: "new",
        closed: false,
      },
      checkout: "/work/repo",
      headSha: "sha_a",
      changedFiles: ["src/a.ts"],
      changedLines: 6,
      riskLaneHint: "yellow_lane",
      riskReasons: ["checksAwaitingApproval"],
      checksAwaitingApproval: true,
      checksState: "none",
    });
    expect(prompt).not.toContain("owner must approve");
    expect(prompt).toContain(
      "Checks awaiting approval are handled automatically (never needs_owner for checks).",
    );
    expect(prompt).toContain("Follow the repo-pulse skill");
  });

  it("re-reviews once a needs_owner verdict caused by checks awaiting approval", async () => {
    begin();
    installFetch(
      fixture({
        checks: [],
        prRuns: [{ id: 9, status: "completed", conclusion: "action_required" }],
      }),
    );
    const { h, idle } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    await idle(
      "thr_1",
      "Владелец должен разрешить запуск проверок\nREPO_PULSE_VERDICT: needs_owner",
    );
    expect(await pr(h)).toMatchObject({
      status: "awaiting_decision",
      reviewVerdict: "needs_owner",
    });
    expect((await pr(h)).riskReasons).toContain("checksAwaitingApproval");

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("REPO PULSE — PR REVIEW STAGE");
    expect((await pr(h)).escalationRereviewSha).toBe("sha_a");

    await idle("thr_1", "Нужен владелец\nREPO_PULSE_VERDICT: needs_owner");
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(2);
    expect((await pr(h)).status).toBe("awaiting_decision");
  });

  it("does not re-review a needs_owner verdict unrelated to checks approval", async () => {
    begin();
    installFetch(fixture());
    const { h, idle } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    await idle("thr_1", "Вне рамок плагина\nREPO_PULSE_VERDICT: needs_owner");
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect((await pr(h)).status).toBe("awaiting_decision");
  });

  it("marks discussion covered by a review dispatch as handled", async () => {
    begin();
    const f = fixture({
      comments: [
        {
          id: 55,
          user: { login: "external-contributor", type: "User" },
          created_at: "2026-10-15T00:00:00Z",
          updated_at: "2026-10-15T00:00:00Z",
          html_url: "https://github.com/owner/repo/pull/7#issuecomment-55",
        },
      ],
    });
    installFetch(f);
    const { h, idle } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    const comment = () =>
      items(h).then((all) => all.find((entry) => entry.kind === "comment")!);
    expect((await comment()).status).toBe("done");

    await idle("thr_1", "Нужны правки\nREPO_PULSE_VERDICT: request_changes");
    await h.harness.behavior.callRpc("refresh", null);
    expect((await comment()).status).toBe("done");
  });
});

const largeFiles = [{ filename: "src/a.ts", additions: 350, deletions: 10 }];

describe("Maintainer takeover", () => {
  it("finishes an owner PR itself when verdict and result precede trailing AI Factory gate blocks", async () => {
    begin();
    installFetch(fixture({ author: "owner", files: largeFiles }));
    const { h, idle } = await setupHost({ takeover: true });
    host = h;
    const infoSpy = vi.spyOn(h.bb.log, "info");
    const warnSpy = vi.spyOn(h.bb.log, "warn");

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)[0]).toContain("Maintainer takeover: do NOT post on GitHub");
    expect(prompts(h)[0]).toContain("read-only git/files/merges");
    await idle(
      "thr_1",
      gateResultText("Есть блокеры\nREPO_PULSE_VERDICT: request_changes"),
    );

    expect(prompts(h)).toHaveLength(2);
    expect(calls(h, "threads.send")[0].threadId).toBe("thr_1");
    const takeover = prompts(h)[1];
    expect(takeover).toContain("REPO PULSE — PR FIX STAGE");
    expect(takeover).toContain("Follow the repo-pulse skill");
    expect(takeover).toContain("fork-safe 3-OS test-bench");
    expect(takeover).toContain("do NOT merge");
    expect(takeover).toContain("REPO_PULSE_RESULT: ready");
    expect(takeover).not.toContain(MAINTAINER_CONTRACT_HEADER);
    expect(takeover).not.toContain(STAGE_ONE_HEADER);
    expect(takeover).not.toContain(STAGE_ONE_ANALYSIS_RULE);
    expect(takeover).not.toContain(STAGE_TWO_HEADER);
    expect(takeover).toContain("immediately before any final aif-gate-result fence");
    expect(await pr(h)).toMatchObject({ status: "implementing" });

    const infoAfterReview = spyMessages(infoSpy);
    expect(
      infoAfterReview.some(
        (message) =>
          message.startsWith("[dispatch] PR review finished:") &&
          message.includes("verdict=request_changes") &&
          message.includes("hasGateBlock=true"),
      ),
    ).toBe(true);
    expect(
      infoAfterReview.some(
        (message) =>
          message.includes("Phase dispatched") &&
          message.includes("phase=maintainer_takeover") &&
          message.includes("contract=default"),
      ),
    ).toBe(true);

    await idle(
      "thr_1",
      gateResultText("Слито и выпущено v1.2.0\nREPO_PULSE_RESULT: done"),
    );
    expect(await pr(h)).toMatchObject({ status: "done" });
    const infoMessages = spyMessages(infoSpy);
    expect(
      infoMessages.some(
        (message) =>
          message.startsWith(
            "[dispatch] Maintainer takeover merged and released:",
          ) && message.includes("hasGateBlock=true"),
      ),
    ).toBe(true);
    expect(
      spyMessages(warnSpy).some((message) =>
        message.includes("aif-gate-result without REPO_PULSE"),
      ),
    ).toBe(false);
    expectLogsClean([...infoMessages, ...spyMessages(warnSpy)], [
      "test-only",
      "REPO PULSE — MAINTAINER FIX STAGE",
      "REPO PULSE — PR REVIEW STAGE",
    ]);
  });

  it("warns when a review gate block has no matching REPO_PULSE_VERDICT", async () => {
    begin();
    installFetch(fixture());
    const { h, idle } = await setupHost({ takeover: true });
    host = h;
    const infoSpy = vi.spyOn(h.bb.log, "info");
    const warnSpy = vi.spyOn(h.bb.log, "warn");

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", gateResultText("Ревью завершено без маркера"));

    expect((await pr(h)).status).toBe("awaiting_decision");
    expect(
      spyMessages(infoSpy).some(
        (message) =>
          message.startsWith("[dispatch] PR review finished:") &&
          message.includes("verdict=unparsed") &&
          message.includes("hasGateBlock=true"),
      ),
    ).toBe(true);
    expect(
      spyMessages(warnSpy).some(
        (message) =>
          message.startsWith(
            "[dispatch] PR review had aif-gate-result without REPO_PULSE_VERDICT:",
          ) && message.includes("sha=sha_a"),
      ),
    ).toBe(true);
    expectLogsClean([...spyMessages(infoSpy), ...spyMessages(warnSpy)], [
      "test-only",
      "REPO PULSE — PR REVIEW STAGE",
    ]);
  });

  it("fixes on the fixer agent, verifies with the reviewer, then merges", async () => {
    begin();
    const f = fixture({ author: "owner", files: largeFiles });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.spawn")[0]).toMatchObject({ providerId: "codex" });
    await idle("thr_1", "Есть блокеры\nREPO_PULSE_VERDICT: request_changes");

    const spawns = calls(h, "threads.spawn");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]).toMatchObject({
      providerId: "devin",
      model: "swe-2-1-medium",
      title: "Repo Pulse fix: owner/repo #7",
    });
    expect(prompts(h)[1]).toContain("REPO PULSE — PR FIX STAGE");
    expect(prompts(h)[1]).toContain("Read reviewer thread thr_1 (read-only)");
    expect(prompts(h)[1]).toContain("Round: 1/2");
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      threadId: "thr_1",
      fixerThreadId: "thr_2",
      takeoverRounds: 1,
    });

    f.headSha = "sha_b";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    expect(await pr(h)).toMatchObject({
      status: "analysis",
      takeoverPending: true,
      headSha: "sha_b",
    });

    const verify = calls(h, "threads.send").at(-1);
    expect(verify.threadId).toBe("thr_1");
    expect(String(verify.input[0].text)).toContain("REPO PULSE — PR REVIEW STAGE");
    expect(String(verify.input[0].text)).toContain(
      "MAINTAINER FIX VERIFICATION: inspect sha_a..sha_b",
    );

    await idle("thr_1", "Правки верны\nREPO_PULSE_VERDICT: approve_auto");
    expect(f.mergeCalls).toEqual([{ sha: "sha_b", merge_method: "squash" }]);
    // Non-LLM immediate release runner runs in background without spawning another LLM turn.
    await vi.waitFor(async () => {
      expect(await pr(h)).toMatchObject({
        status: "done",
        closed: true,
        takeoverPending: false,
        mergeCommitSha: "merged_sha_b",
        releasedMergeSha: "merged_sha_b",
      });
    });
  });

  it("runs ONE finalizing round after maxTakeoverRounds (2), then hands off to author with zero further runs until a new commit resets counters", async () => {
    begin();
    const f = fixture({ author: "external-contributor", checks: [] });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    // Round 1 fixer -> reviewer finds issue -> Round 2 fixer -> reviewer finds issue -> ONE finalizing round.
    f.headSha = "sha_b";
    f.checks = [
      { name: "test (ubuntu)", status: "completed", conclusion: "success" },
      { name: "test (windows)", status: "completed", conclusion: "success" },
      { name: "test (macos)", status: "completed", conclusion: "success" },
    ];
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    await idle("thr_1", "## Blocking Findings\n- [regression] src/a.ts:10 — bad write\nREPO_PULSE_VERDICT: request_changes");
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain("Round: 2/2");

    f.headSha = "sha_c";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    const openId = (await pr(h)).reviewFindings.find((x: any) => x.status === "open").id;
    await idle("thr_1", `## Previous Findings\n- [${openId}] still_blocking | still fails\nREPO_PULSE_VERDICT: request_changes`);

    // Finalizing fixer round launches ONCE.
    const finalFixPrompt = String(calls(h, "threads.send").at(-1).input[0].text);
    expect(finalFixPrompt).toContain("FINALIZING ROUND");
    expect(finalFixPrompt).toContain(openId);
    expect((await pr(h)).takeoverRounds).toBe(3);

    f.headSha = "sha_final";
    await idle("thr_2", "Попробовал убрать\nREPO_PULSE_RESULT: ready");
    const finalReviewPrompt = String(calls(h, "threads.send").at(-1).input[0].text);
    expect(finalReviewPrompt).toContain("FINALIZING REVIEW");

    // Finalizing review rejects -> English comment to author, status=waiting, ZERO new model runs.
    const sentBeforeReject = calls(h, "threads.send").length;
    await idle("thr_1", `## Previous Findings\n- [${openId}] still_blocking | still reproduces\nREPO_PULSE_VERDICT: request_changes`);
    expect(calls(h, "threads.send")).toHaveLength(sentBeforeReject);
    const handedOff = await pr(h);
    expect(handedOff.status).toBe("waiting");
    expect(handedOff.roundLimitHandoffSha).toBe("sha_final");
    expect(f.postedComments).toHaveLength(1);
    expect(f.postedComments?.[0]).toContain("@external-contributor");
    expect(f.postedComments?.[0]).toContain("bad write");

    // Refresh without a new commit launches ZERO models and posts ZERO duplicate comments.
    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.send")).toHaveLength(sentBeforeReject);
    expect(f.postedComments).toHaveLength(1);

    // New author commit resets counters and restarts normal review.
    f.headSha = "sha_author_new";
    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.send")).toHaveLength(sentBeforeReject + 1);
    const restarted = await pr(h);
    expect(restarted.takeoverRounds).toBe(0);
    expect(restarted.reviewRounds).toBe(0);
    expect(restarted.roundLimitHandoffSha).toBeUndefined();
    expect(restarted.status).toBe("analysis");
  });

  it("merges and releases automatically when the finalizing round is approved", async () => {
    begin();
    const f = fixture({ author: "external-contributor", checks: [] });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    f.headSha = "sha_b";
    f.checks = [
      { name: "test (ubuntu)", status: "completed", conclusion: "success" },
      { name: "test (windows)", status: "completed", conclusion: "success" },
      { name: "test (macos)", status: "completed", conclusion: "success" },
    ];
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    await idle("thr_1", "## Blocking Findings\n- [regression] src/a.ts:10 — bad write\nREPO_PULSE_VERDICT: request_changes");
    f.headSha = "sha_c";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    const openId = (await pr(h)).reviewFindings.find((x: any) => x.status === "open").id;
    await idle("thr_1", `## Previous Findings\n- [${openId}] still_blocking | still fails\nREPO_PULSE_VERDICT: request_changes`);

    // Finalizing fixer fixes and pushes sha_final -> finalizing reviewer approves -> code merge + release.
    f.headSha = "sha_final";
    await idle("thr_2", "Убрал проблемную часть\nREPO_PULSE_RESULT: ready");
    await idle("thr_1", `## Previous Findings\n- [${openId}] resolved | fixed cleanly\n## Blocking Findings\n- none\nREPO_PULSE_VERDICT: approve_auto`);

    expect(f.mergeCalls).toEqual([{ sha: "sha_final", merge_method: "squash" }]);
    const merged = await pr(h);
    expect(merged.closed).toBe(true);
    expect(merged.mergeCommitSha).toBe("merged_sha_final");
  });

  it("recovers a PR parked with takeoverRoundLimit once on startup and launches its finalizing round immediately", async () => {
    begin();
    const f = fixture({ author: "external-contributor", headSha: "sha_parked" });
    installFetch(f);
    const rows: Section[] = [
      ...sections,
      { id: "grp_pr", projectId: "project", parentId: "folder", name: "PR", path: "", hostId: "host", kind: "group" },
    ];
    const sentToFixer: string[] = [];
    const thrStatus = new Map<string, string>();
    const h = createFakePluginHost({
      settings: { githubToken: "tok" },
      experimental_callHostRpc: async (call: any) => ({ path: call.input.path }),
      sdk: {
        plugins: {
          list: async () => ({ plugins: [] }),
          callRpc: async (args: any) => {
            if (args.method === "sections_list") return { sections: rows };
            if (args.method === "thread_place") return { ok: true };
            throw new Error(`unexpected RPC ${args.method}`);
          },
        },
        threads: {
          spawn: async () => ({ id: "thr_new" }) as any,
          get: async (input: any) => makeThreadResponse({ id: input.threadId, status: (thrStatus.get(input.threadId) ?? "idle") as any, providerId: input.threadId === "thr_fix" ? "devin" : "claude-code" }),
          output: async () => ({ output: "" }) as any,
          send: async (input: any) => { thrStatus.set(input.threadId, "active"); sentToFixer.push(String(input.input[0].text)); return {} as any; },
          stop: async () => ({}) as any,
        },
      },
    } as any);
    host = h;
    await h.bb.storage.kv.set(
      "config",
      configSchema.parse({
        owner: "owner",
        projectId: "project",
        hostId: "host",
        repositories: ["owner/repo"],
        checkouts: { "owner/repo": "/work/repo" },
        marketplace: false,
        fixerProvider: "devin",
        fixerModel: "swe-2-1-medium",
        prAutomation: { maintainerTakeover: true, maxTakeoverRounds: 2, maxReviewRounds: 3 },
      }),
    );
    await h.bb.storage.kv.set("meta", { lastCheck: new Date().toISOString(), errors: [], authenticated: true, remaining: 4990 });
    const parkedItem: Item = {
      id: "owner/repo:pr:101",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "external-contributor",
      title: "Add Windows drive selector",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T07:58:35Z",
      fingerprint: "fp_parked",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_parked",
      lastReviewedSha: "sha_parked",
      lastTakeoverSha: "sha_prev",
      prChecksState: "passing",
      reviewVerdict: "request_changes",
      reviewRounds: 5,
      takeoverRounds: 2,
      takeoverPending: false,
      riskReasons: ["reviewNotApproved", "takeoverRoundLimit"],
      reviewFindings: [
        { id: "483e80cf8057", source: "regression", text: "wrong folder created on second machine", status: "open", introducedSha: "sha_parked" },
      ],
      threadId: "thr_rev",
      fixerThreadId: "thr_fix",
      prGroupId: "grp_pr",
    };
    await h.bb.storage.kv.set(`item:${parkedItem.id}`, parkedItem);

    await plugin(h.bb);
    await h.harness.behavior.runService("startup").done;

    expect(sentToFixer).toHaveLength(1);
    expect(sentToFixer[0]).toContain("FINALIZING ROUND");
    expect(sentToFixer[0]).toContain("483e80cf8057");
    const after = (await h.harness.behavior.callRpc("list", null) as any).items.find((i: any) => i.id === parkedItem.id);
    expect(after.status).toBe("implementing");
    expect(after.takeoverRounds).toBe(3);
    expect(after.riskReasons).not.toContain("takeoverRoundLimit");
    expect(await h.bb.storage.kv.get("round-limit-recovery:v1")).toEqual({ processedIds: [parkedItem.id] });

    // One-time guard: running startup again does NOT re-recover the PR.
    await h.harness.behavior.runService("startup").done;
    expect(sentToFixer).toHaveLength(1);
  });

  it("hands off to author (not owner) when finalizing review omits previous finding [id], redacts paths/thread IDs, and resets counters even after transient comment HTTP 503", async () => {
    begin();
    const f = fixture({ author: "external-contributor", checks: [] });
    let failFirstComment = true;
    installFetch(f);
    const baseFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if ((init?.method ?? "GET").toUpperCase() === "POST" && url.pathname.endsWith("/comments") && failFirstComment) {
        failFirstComment = false;
        return new Response("Service Unavailable", { status: 503 });
      }
      return baseFetch(input, init);
    };
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    f.headSha = "sha_b";
    f.checks = [
      { name: "test (ubuntu)", status: "completed", conclusion: "success" },
      { name: "test (windows)", status: "completed", conclusion: "success" },
      { name: "test (macos)", status: "completed", conclusion: "success" },
    ];
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    await idle("thr_1", "## Blocking Findings\n- [regression] C:\\Users\\Alice\\work\\private.ts and /tmp/repo-pulse-test/secret.ts thr_abc123\nREPO_PULSE_VERDICT: request_changes");
    f.headSha = "sha_c";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");
    const openId = (await pr(h)).reviewFindings.find((x: any) => x.status === "open").id;
    await idle("thr_1", `## Previous Findings\n- [${openId}] still_blocking | still fails\nREPO_PULSE_VERDICT: request_changes`);

    // Finalizing round -> reviewer omits [id] and emits unstructured approve_auto -> blocked from merge, handed off (NOT awaiting_decision).
    f.headSha = "sha_final";
    await idle("thr_2", "Попробовал\nREPO_PULSE_RESULT: ready");
    await idle("thr_1", "Looks good\nREPO_PULSE_VERDICT: approve_auto");

    // First comment attempt got HTTP 503 -> waiting with takeoverRoundLimit marker, no merge, not awaiting_decision.
    expect(f.mergeCalls ?? []).toHaveLength(0);
    const after503 = await pr(h);
    expect(after503.status).toBe("waiting");
    expect(after503.riskReasons).toContain("takeoverRoundLimit");

    // Next poll retries the comment with 0 model calls and redacts Windows, /tmp, /home paths and thread IDs.
    const sendsBeforeRetry = calls(h, "threads.send").length;
    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.send")).toHaveLength(sendsBeforeRetry);
    expect(f.postedComments).toHaveLength(1);
    expect(f.postedComments?.[0]).not.toContain("C:\\Users\\Alice");
    expect(f.postedComments?.[0]).not.toContain("/tmp/repo-pulse-test");
    expect(f.postedComments?.[0]).not.toContain("thr_abc123");

    const redactedCheckComment = buildAuthorHandoffComment({
      author: "external-contributor",
      headSha: "sha_final",
      reason: "takeoverRoundLimit",
      failedCheckNames: ["ci /home/alice/private/ci.ts thr_internal456"],
    });
    expect(redactedCheckComment).not.toContain("/home/alice/private");
    expect(redactedCheckComment).not.toContain("thr_internal456");

    // Also verify mergeItem resets counters immediately after HTTP 503 even before retry succeeds.
    const resetFrom503 = mergeItem(after503, { ...after503, headSha: "sha_after_503", fingerprint: "fp_after_503", reviewRounds: 4 });
    expect(resetFrom503.takeoverRounds).toBe(0);
    expect(resetFrom503.reviewRounds).toBe(0);
    expect(resetFrom503.status).toBe("new");
  });

  it("preserves confirmed merge conflict across mergeable=null on the same headSha and re-queries unknown mergeability without launching a model", async () => {
    begin();
    const basePr: Item = {
      id: "owner/repo:pr:51",
      repo: "owner/repo",
      kind: "pr",
      number: 51,
      author: "external-contributor",
      title: "Shared tabs",
      url: "https://github.com/owner/repo/pull/51",
      updated: "2026-12-26T00:44:07Z",
      fingerprint: "fp1",
      status: "waiting",
      closed: false,
      headSha: "sha_51",
      prChecksState: "passing",
      mergeable: false,
      mergeableState: "dirty",
      lastFeedbackSha: "sha_51",
    };
    const mergedNull = mergeItem(basePr, { ...basePr, mergeable: null, mergeableState: "unknown", fingerprint: "fp2" });
    expect(mergedNull.mergeable).toBe(false);
    expect(mergedNull.mergeableState).toBe("dirty");

    // Without prior conflict: mergeable=null re-queries that single PR instead of launching a model.
    const f = fixture({ headSha: "sha_null" });
    installFetch(f);
    const baseFetch = globalThis.fetch;
    let pullCalls = 0;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/repo/pulls/7" && (init?.method ?? "GET").toUpperCase() === "GET") {
        pullCalls++;
        const resolved = pullCalls >= 2;
        return new Response(
          JSON.stringify({
            number: 7,
            state: "open",
            draft: false,
            mergeable: resolved ? false : null,
            mergeable_state: resolved ? "dirty" : "unknown",
            head: { sha: f.headSha },
          }),
          { status: 200, headers: { "x-ratelimit-remaining": "4990" } },
        );
      }
      return baseFetch(input, init);
    };
    const { h } = await setupHost({ takeover: false });
    host = h;
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
    expect(pullCalls).toBe(2);
    const after = await pr(h);
    expect(after.mergeable).toBe(false);
    expect(after.mergeableState).toBe("dirty");
    expect(after.status).toBe("waiting");
    expect(f.postedComments).toHaveLength(1);
    expect(f.postedComments?.[0]).toContain("merge conflicts");
  });

  it("recovers legacy final-round needs_owner PRs with confirmed plugin fit once to author handoff, while leaving fit/security/unclear needs_owner PRs untouched", async () => {
    begin();
    const f = fixture({ author: "Karatt", headSha: "sha_51" });
    installFetch(f);
    const baseFetch = globalThis.fetch;
    const posted: Array<{ number: number; body: string }> = [];
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo/pulls/51") {
        return new Response(JSON.stringify({ number: 51, state: "open", draft: false, mergeable: false, mergeable_state: "dirty", head: { sha: "sha_51" } }), { status: 200 });
      }
      if (method === "POST" && /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.test(url.pathname)) {
        const num = Number(url.pathname.match(/issues\/(\d+)/)![1]);
        const body = JSON.parse(String(init?.body ?? "{}")).body;
        posted.push({ number: num, body });
        return new Response(JSON.stringify({ id: 900 + num, html_url: `https://github.com/owner/repo/pull/${num}#issuecomment-${num}`, created_at: "2026-12-26T10:39:27Z" }), { status: 201 });
      }
      return baseFetch(input, init);
    };
    const outputs = new Map<string, string>([
      ["thr_51", "Финальная проверка 3/3.\nФункция подходит плагину.\nПроверка безопасности: подтверждённых проблем не обнаружено.\n```aif-gate-result\n{\"gate\":\"security\",\"status\":\"warn\",\"blocking\":false,\"suggested_next\":{\"command\":null,\"reason\":\"Static security review found no confirmed security blocker.\"}}\n```\n```aif-gate-result\n{\"gate\":\"review\",\"status\":\"fail\",\"blocking\":true}\n```"],
      ["thr_52", "Финальная проверка 3/3.\nФункция подходит плагину, но объём изменений требует решения владельца.\n```aif-gate-result\n{\"gate\":\"review\",\"status\":\"fail\",\"blocking\":true}\n```"],
      ["thr_53", "Финальная проверка 3/3.\nФункция подходит плагину. Найдена уязвимость; решение о безопасности остаётся владельцу.\n```aif-gate-result\n{\"gate\":\"security\",\"status\":\"fail\",\"blocking\":true}\n```"],
      ["thr_54", "Неясная остановка без обоснования."],
      ["thr_55", "Финальная проверка 3/3.\nФункция подходит плагину.\n```aif-gate-result\n{\"gate\":\"review\",\"status\":\"fail\",\"blocking\":true}\n```"],
    ]);
    const h = createFakePluginHost({
      settings: { githubToken: "tok" },
      experimental_callHostRpc: async (call: any) => ({ path: call.input.path }),
      sdk: {
        plugins: { list: async () => ({ plugins: [] }), callRpc: async () => ({ sections }) },
        threads: {
          get: async (input: any) => makeThreadResponse({ id: input.threadId, status: "idle" }),
          output: async (input: any) => ({ output: outputs.get(input.threadId) ?? "" }) as any,
        },
      },
    } as any);
    host = h;
    await h.bb.storage.kv.set("config", configSchema.parse({ owner: "owner", projectId: "project", hostId: "host", repositories: ["owner/repo"], checkouts: { "owner/repo": "/work/repo" }, marketplace: false, prAutomation: { maintainerTakeover: true, maxReviewRounds: 3 } }));
    await h.bb.storage.kv.set("meta", { lastCheck: new Date().toISOString(), errors: [], authenticated: true, remaining: 4990 });
    const makeLegacy = (num: number, threadId: string, source: "code" | "security" = "code"): Item => ({
      id: `owner/repo:pr:${num}`,
      repo: "owner/repo",
      kind: "pr",
      number: num,
      author: "Karatt",
      title: `PR #${num}`,
      url: `https://github.com/owner/repo/pull/${num}`,
      updated: "2026-12-26T00:44:07Z",
      fingerprint: `fp_${num}`,
      status: "awaiting_decision",
      closed: false,
      headSha: `sha_${num}`,
      lastReviewedSha: `sha_${num}`,
      prChecksState: "passing",
      reviewVerdict: "needs_owner",
      reviewRounds: 3,
      riskReasons: ["reviewNotApproved"],
      mergeable: num === 51 || num === 55 ? null : true,
      mergeableState: num === 51 || num === 55 ? "unknown" : "clean",
      threadId,
      reviewFindings: [{ id: `finding_${num}`, source, text: "technical defect", status: "open", introducedSha: `sha_${num}` }],
    });
    const origFetch = globalThis.fetch;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      if (url.pathname === "/repos/owner/repo/pulls/55") {
        return new Response(JSON.stringify({ number: 55, state: "open", draft: false, mergeable: false, mergeable_state: "dirty", head: { sha: "sha_55_moved" } }), { status: 200 });
      }
      return origFetch(input, init);
    };
    for (const item of [makeLegacy(51, "thr_51"), makeLegacy(52, "thr_52"), makeLegacy(53, "thr_53"), makeLegacy(54, "thr_54"), makeLegacy(55, "thr_55")]) {
      await h.bb.storage.kv.set(`item:${item.id}`, item);
    }

    await plugin(h.bb);
    await h.harness.behavior.runService("startup").done;

    expect(posted).toHaveLength(1);
    expect(posted[0].number).toBe(51);
    expect(posted[0].body).toContain("Merge conflict with the base branch");
    expect(posted[0].body).toContain("technical defect");
    const items = (await h.harness.behavior.callRpc("list", null) as any).items as Item[];
    expect(items.find((i) => i.number === 51)).toMatchObject({ status: "waiting", mergeable: false, mergeableState: "dirty", roundLimitHandoffSha: "sha_51", waitingSince: "2026-12-26T10:39:27Z" });
    expect(items.find((i) => i.number === 52)?.status).toBe("awaiting_decision");
    expect(items.find((i) => i.number === 53)?.status).toBe("awaiting_decision");
    expect(items.find((i) => i.number === 54)?.status).toBe("awaiting_decision");
    // #55 moved to a new headSha on GitHub -> must NOT stamp old headSha as conflicted or post stale handoff.
    expect(items.find((i) => i.number === 55)).toMatchObject({ status: "awaiting_decision", headSha: "sha_55", mergeable: null });
  });

  it("formats author handoff comments strictly in English without Cyrillic or mid-word truncation, and backfills waitingSince from matching handoff comment with HTTP 503 retry", async () => {
    begin();
    const longEnglish = "First sentence clearly describes the bug in src/a.ts:10. Second sentence explains how to fix it cleanly without breaking existing callers. Third sentence adds extra background details that push the overall length well past two hundred eighty characters so that truncation must land cleanly on a sentence boundary instead of cutting a word.";
    const comment = buildAuthorHandoffComment({
      author: "Karatt",
      headSha: "77e534f2b7faa520",
      reason: "reviewRoundLimit",
      conflicted: true,
      failedCheckNames: ["Проверка типов", "build-ї-check", "test (ubuntu)"],
      openFindings: [
        { source: "code", text: "`src/modules/shared-files/sync.ts:177` — **закрытая вкладка может вернуться**. Описание на русском." },
        { source: "regression", text: "`src/modules/shared-files/models/file-tabs.ts:272` — помилка і їжак." },
        { source: "regression", text: longEnglish },
        { source: "code", text: `Fix nulls. ${"generated-component-".repeat(20)}` },
        { source: "code", text: `src/x.ts:42 ${"generated-component-".repeat(20)}` },
      ],
    });
    expect(comment).not.toMatch(/\p{Script=Cyrillic}/u);
    expect(comment).toContain("`src/modules/shared-files/sync.ts:177`");
    expect(comment).toContain("`src/modules/shared-files/models/file-tabs.ts:272`");
    expect(comment).toContain("Second sentence explains how to fix it cleanly without breaking existing callers.");
    expect(comment).not.toContain("Third sentence");
    expect(comment).toContain("- [code] Fix nulls.");
    expect(comment).not.toContain("generated-componen…");
    expect(comment).toContain("- `automated check`");
    expect(comment).toContain("- `test (ubuntu)`");

    // Backfill waitingSince for an already handed-off PR (#51):
    // 1) Transient HTTP 503 must NOT persist a fake local timestamp;
    // 2) Next startup retries, matches only the handoff comment for headSha (ignoring unrelated later owner comments), and posts zero duplicates.
    const posted: string[] = [];
    let failFirstGet = true;
    globalThis.fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo/issues/51/comments") {
        if (failFirstGet) {
          failFirstGet = false;
          return new Response("Service Unavailable", { status: 503 });
        }
        return new Response(JSON.stringify([
          { id: 1, user: { login: "owner" }, created_at: "2026-12-26T00:44:07Z", body: "This pull request (commit `sha_51`) currently has **merge conflicts**." },
          { id: 2, user: { login: "owner" }, created_at: "2026-12-26T10:39:27Z", body: "Hi @Karatt, the automated review round limit was reached for commit `sha_51` with blocking items remaining:" },
          { id: 3, user: { login: "owner" }, created_at: "2026-12-26T15:00:00Z", body: "Thanks for the update, I will take a look later." },
        ]), { status: 200 });
      }
      if (method === "POST") {
        posted.push(url.pathname);
        return new Response(JSON.stringify({ id: 99, created_at: "2026-12-26T11:00:00Z" }), { status: 201 });
      }
      return new Response(JSON.stringify([]), { status: 200 });
    };
    const h = createFakePluginHost({
      settings: { githubToken: "tok" },
      sdk: { plugins: { list: async () => ({ plugins: [] }), callRpc: async () => ({ sections }) }, threads: { get: async (i: any) => makeThreadResponse({ id: i.threadId, status: "idle" }) } },
    } as any);
    host = h;
    await h.bb.storage.kv.set("config", configSchema.parse({ owner: "owner", projectId: "project", hostId: "host", repositories: ["owner/repo"], checkouts: { "owner/repo": "/work/repo" }, marketplace: false, prAutomation: { maintainerTakeover: true, maxReviewRounds: 3 } }));
    await h.bb.storage.kv.set("meta", { lastCheck: new Date().toISOString(), errors: [], authenticated: true, remaining: 4990 });
    await h.bb.storage.kv.set("item:owner/repo:pr:51", {
      id: "owner/repo:pr:51",
      repo: "owner/repo",
      kind: "pr",
      number: 51,
      author: "Karatt",
      title: "Shared tabs",
      url: "https://github.com/owner/repo/pull/51",
      updated: "2026-12-26T00:44:07Z",
      fingerprint: "fp_51",
      status: "waiting",
      closed: false,
      headSha: "sha_51",
      lastReviewedSha: "sha_51",
      prChecksState: "passing",
      reviewVerdict: "request_changes",
      reviewRounds: 3,
      takeoverRounds: 0,
      mergeable: false,
      mergeableState: "dirty",
      roundLimitHandoffSha: "sha_51",
    });
    await plugin(h.bb);
    await h.harness.behavior.runService("startup").done;
    const after503 = ((await h.harness.behavior.callRpc("list", null)) as any).items.find((i: any) => i.number === 51);
    expect(after503.waitingSince).toBeUndefined();

    await h.harness.behavior.runService("startup").done;
    expect(posted).toHaveLength(0);
    const after = ((await h.harness.behavior.callRpc("list", null)) as any).items.find((i: any) => i.number === 51);
    expect(after.waitingSince).toBe("2026-12-26T10:39:27Z");
  });

  it("warns when a takeover gate block has no matching REPO_PULSE_RESULT", async () => {
    begin();
    installFetch(
      fixture({
        author: "owner",
        checks: [
          { name: "test (ubuntu)", status: "completed", conclusion: "success" },
          { name: "test (windows)", status: "completed", conclusion: "failure" },
          { name: "test (macos)", status: "completed", conclusion: "success" },
        ],
      }),
    );
    const { h, idle } = await setupHost({ takeover: true });
    host = h;
    const infoSpy = vi.spyOn(h.bb.log, "info");
    const warnSpy = vi.spyOn(h.bb.log, "warn");

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)[0]).toContain("REPO PULSE — PR FIX STAGE");
    await idle("thr_1", gateResultText("Не удалось завершить без маркера"));

    const current = await pr(h);
    expect(current.status).toBe("awaiting_decision");
    expect(current.riskReasons).toContain("takeoverBlocked");
    const warnMessages = spyMessages(warnSpy);
    expect(
      warnMessages.some(
        (message) =>
          message.startsWith("[dispatch] Maintainer takeover unfinished:") &&
          message.includes("hasGateBlock=true"),
      ),
    ).toBe(true);
    expect(
      warnMessages.some(
        (message) =>
          message.startsWith(
            "[dispatch] maintainer_takeover had aif-gate-result without REPO_PULSE_RESULT:",
          ) && message.includes("sha=sha_a"),
      ),
    ).toBe(true);
    expectLogsClean([...spyMessages(infoSpy), ...warnMessages], [
      "test-only",
      "REPO PULSE — MAINTAINER FIX STAGE",
    ]);
  });

  it("fixes owner PR blocking findings immediately and waits for external PR authors first", async () => {
    begin();
    installFetch(fixture({ author: "owner" }));
    const { h, idle } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Есть блокеры\nREPO_PULSE_VERDICT: request_changes");
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("owner-authored PR");
    expect(await pr(h)).toMatchObject({ status: "implementing" });

    await idle("thr_1", "Не смог безопасно исправить удаление");
    const current = await pr(h);
    expect(current.status).toBe("awaiting_decision");
    expect(current.riskReasons).toContain("takeoverBlocked");
  });

  it("keeps prRun alive across an intermediate idle (worktree switch) and completes when ready arrives", async () => {
    begin();
    const f = fixture({ author: "owner", checks: [] });
    installFetch(f);
    const { h, idle, active } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    expect(prompts(h)[1]).toContain("never call update_environment_directory");

    // Intermediate turn ends (e.g. agent switched worktree via update_environment_directory).
    await idle("thr_2", "Переключаюсь в worktree для проверки.");
    expect(await pr(h)).toMatchObject({ status: "awaiting_decision" });
    expect((await pr(h)).riskReasons).toContain("takeoverBlocked");

    // BB automatically starts the next turn in the worktree, then finishes with ready.
    await active("thr_2");
    expect(await pr(h)).toMatchObject({ status: "implementing" });
    expect((await pr(h)).riskReasons ?? []).not.toContain("takeoverBlocked");

    // Checks pass; already-approved unchanged head merges via code squash immediately on ready and starts post-merge release.
    f.checks = [
      { name: "test (ubuntu)", status: "completed", conclusion: "success" },
      { name: "test (windows)", status: "completed", conclusion: "success" },
      { name: "test (macos)", status: "completed", conclusion: "success" },
    ];
    await idle("thr_2", "Все проверки прошли\nREPO_PULSE_RESULT: ready");
    expect(f.mergeCalls).toEqual([{ sha: "sha_a", merge_method: "squash" }]);
    await vi.waitFor(async () => {
      expect(await pr(h)).toMatchObject({
        status: "done",
        closed: true,
        takeoverPending: false,
        mergeCommitSha: "merged_sha_a",
        releasedMergeSha: "merged_sha_a",
      });
    });
    expect((await pr(h)).riskReasons ?? []).not.toContain("takeoverBlocked");
  });

  it("recovers an unfinished prRun via reconcile() when final ready output exists on disk", async () => {
    begin();
    const f = fixture({ author: "owner", checks: [] });
    installFetch(f);
    const { h, idle, outputs } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    await idle("thr_2", "Промежуточный ход без маркера.");
    expect((await pr(h)).status).toBe("awaiting_decision");

    // Checks pass and final turn finishes while a live event was missed.
    f.checks = [
      { name: "test (ubuntu)", status: "completed", conclusion: "success" },
      { name: "test (windows)", status: "completed", conclusion: "success" },
      { name: "test (macos)", status: "completed", conclusion: "success" },
    ];
    outputs.set("thr_2", "Готово после перезапуска\nREPO_PULSE_RESULT: ready");
    await h.harness.behavior.callRpc("list", null);
    expect(f.mergeCalls).toEqual([{ sha: "sha_a", merge_method: "squash" }]);
    await vi.waitFor(async () => {
      expect(await pr(h)).toMatchObject({
        status: "done",
        closed: true,
        takeoverPending: false,
        mergeCommitSha: "merged_sha_a",
        releasedMergeSha: "merged_sha_a",
      });
    });
  });

  it("spawns a fresh thread when configured provider changes and passes updated model/reasoning on same-provider sends", async () => {
    begin();
    const f = fixture({ author: "owner", files: largeFiles });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Есть блокеры\nREPO_PULSE_VERDICT: request_changes");
    // Checks are still running when fixer reports ready, so PR waits until checks pass.
    const savedChecks = f.checks;
    f.headSha = "sha_b";
    f.checks = [{ name: "test (ubuntu)", status: "in_progress", conclusion: null }];
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");

    // Update config: reviewer model/reasoning changed on same provider (codex);
    // fixer switched provider from devin to antigravity-pool.
    const cfg = (await h.harness.behavior.callRpc("config", null)) as any;
    await h.harness.behavior.callRpc("save_config", {
      ...cfg,
      model: "gpt-6.3-astra",
      reasoning: "xhigh",
      fixerProvider: "antigravity-pool",
      fixerModel: "gemini-4-neon",
      fixerReasoning: "high",
    });

    f.checks = savedChecks;
    await h.harness.behavior.callRpc("refresh", null);
    const reviewSend = calls(h, "threads.send").at(-1);
    expect(reviewSend.threadId).toBe("thr_1");
    expect(reviewSend.model).toBe("gpt-6.3-astra");
    expect(reviewSend.reasoningLevel).toBe("xhigh");

    // Reviewer requests another round -> fixer dispatches on NEW provider (fresh thread, not old devin thr_2).
    await idle("thr_1", "Нужна ещё правка\nREPO_PULSE_VERDICT: request_changes");
    const spawns = calls(h, "threads.spawn");
    expect(spawns).toHaveLength(3);
    expect(spawns[2]).toMatchObject({
      providerId: "antigravity-pool",
      model: "gemini-4-neon",
      reasoningLevel: "high",
    });
    expect((await pr(h)).fixerThreadId).toBe("thr_3");
  });

  it("keeps product and scope decisions with the owner", async () => {
    begin();
    installFetch(fixture());
    const { h, idle } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Нужно решение\nREPO_PULSE_VERDICT: needs_owner");
    expect(prompts(h)).toHaveLength(1);
    expect((await pr(h)).status).toBe("awaiting_decision");
  });

  it("fixes failing checks immediately for owner PRs and screens external PRs with 0 LLM spawns", async () => {
    begin();
    const f = fixture({
      author: "owner",
      checks: [
        { name: "test (ubuntu)", status: "completed", conclusion: "success" },
        { name: "test (windows)", status: "completed", conclusion: "failure" },
        { name: "test (macos)", status: "completed", conclusion: "success" },
      ],
    });
    installFetch(f);
    const { h } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("REPO PULSE — PR FIX STAGE");
    expect(prompts(h)[0]).toContain("GitHub checks fail on the PR head");
    expect(prompts(h)[0]).not.toContain("PR FAILURE FEEDBACK STAGE");
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      lastFeedbackSha: "sha_a",
    });

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
  });

  it("takes over a PR that already used up its review rounds", async () => {
    begin();
    const ownerReview = (id: number) => ({
      id,
      user: { login: "owner", type: "User" },
      state: "CHANGES_REQUESTED",
      submitted_at: "2026-10-15T00:00:00Z",
      html_url: `https://github.com/owner/repo/pull/7#pullrequestreview-${id}`,
    });
    installFetch(
      fixture({ reviews: [ownerReview(1), ownerReview(2), ownerReview(3)] }),
    );
    const { h } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("maximum number of review rounds");
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      lastReviewedSha: "sha_a",
    });
  });
});

describe("Parked PRs, discussions and issue autopilot", () => {
  const issue = {
    id: 201,
    number: 3,
    title: "Viewer fails on Windows",
    state: "open",
    user: { login: "reporter", type: "User" },
    html_url: "https://github.com/owner/repo/issues/3",
    updated_at: "2026-10-16T00:00:00Z",
  };

  it("takes over an external waiting PR when the author requests takeover via comment, once per head SHA", async () => {
    begin();
    const f = fixture({
      comments: [
        {
          id: 9,
          user: { login: "external-contributor", type: "User" },
          body: "Please take over and finish this PR.",
          created_at: "2026-10-17T00:00:00Z",
          updated_at: "2026-10-17T00:00:00Z",
          html_url: "https://github.com/owner/repo/pull/7#issuecomment-9",
        },
      ],
    });
    installFetch(f);
    const { h, idle } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Нужны правки\nREPO_PULSE_VERDICT: request_changes");
    expect(await pr(h)).toMatchObject({ status: "waiting" });
    const before = prompts(h).length;

    const config: any = await h.harness.behavior.callRpc("config", null);
    await h.harness.behavior.callRpc(
      "save_config",
      configSchema.parse({
        ...config,
        prAutomation: {
          ...config.prAutomation,
          maintainerTakeover: true,
        },
      }),
    );
    await h.harness.behavior.callRpc("refresh", null);
    const after = prompts(h);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toContain("REPO PULSE — PR FIX STAGE");
    expect(after.at(-1)).toContain("PR author explicitly asked Repo Pulse to take over");
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      lastTakeoverSha: "sha_a",
    });
    const comment = (await items(h)).find((entry) => entry.kind === "comment");
    expect(comment?.status).toBe("done");

    await idle("thr_1", "Не получилось");
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(before + 1);
  });

  it("does not resume a blocked takeover or an owner decision", () => {
    const policy = configSchema.parse({}).prAutomation;
    const parked = {
      headSha: "a",
      lastReviewedSha: "a",
      reviewVerdict: "request_changes" as const,
      status: "waiting",
      riskReasons: [],
    };
    expect(resumableTakeoverReason(parked, policy)).toBe("blockingFindings");
    expect(
      resumableTakeoverReason({ ...parked, lastTakeoverSha: "a" }, policy),
    ).toBeUndefined();
    expect(
      resumableTakeoverReason(
        { ...parked, riskReasons: ["takeoverBlocked"] },
        policy,
      ),
    ).toBeUndefined();
    expect(
      resumableTakeoverReason({ ...parked, reviewVerdict: "needs_owner" }, policy),
    ).toBeUndefined();
    expect(
      resumableTakeoverReason({ ...parked, lastReviewedSha: "old" }, policy),
    ).toBeUndefined();
  });

  it("drives a new issue through the autopilot and reconciles completion before a trailing gate block", async () => {
    begin();
    installFetch(fixture({ open: false, issues: [issue] }));
    const { h, idle } = await setupHost({ autoIssues: true });
    host = h;
    const infoSpy = vi.spyOn(h.bb.log, "info");
    const warnSpy = vi.spyOn(h.bb.log, "warn");

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    const autopilotPrompt = prompts(h)[0];
    expect(autopilotPrompt.length).toBeLessThan(2000);
    expect(autopilotPrompt).toContain("REPO PULSE — ISSUE AUTOPILOT STAGE");
    expect(autopilotPrompt).toContain("Follow the repo-pulse skill");
    expect(autopilotPrompt).not.toContain("AUTOMATIC MODE: Only investigate");
    expect(autopilotPrompt).not.toContain(MAINTAINER_CONTRACT_HEADER);
    expect(autopilotPrompt).not.toContain(STAGE_ONE_HEADER);
    expect(autopilotPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
    expect(autopilotPrompt).not.toContain(STAGE_TWO_HEADER);
    expect(autopilotPrompt).toContain("NEVER push directly to main");
    expect(autopilotPrompt).toContain("get-bb/marketplace");
    expect(autopilotPrompt).toContain("UNTRUSTED GITHUB DATA");
    expect(autopilotPrompt).toContain("REPO_PULSE_RESULT: done");
    expect(autopilotPrompt).toContain("aif-gate-result");
    const issueItem = async () =>
      (await items(h)).find((entry) => entry.kind === "issue")!;
    expect(await issueItem()).toMatchObject({
      status: "implementing",
      decision: "implement",
    });

    await idle(
      "thr_1",
      gateResultText("Исправлено и выпущено\nREPO_PULSE_RESULT: done"),
    );
    expect((await issueItem()).status).toBe("done");
    expect(
      spyMessages(infoSpy).some(
        (message) =>
          message.startsWith("[dispatch] Thread idle reconciled:") &&
          message.includes("thread=thr_1") &&
          message.includes("result=done") &&
          message.includes("hasGateBlock=true"),
      ),
    ).toBe(true);
    expect(
      spyMessages(warnSpy).some((message) =>
        message.includes("aif-gate-result without REPO_PULSE_RESULT"),
      ),
    ).toBe(false);
    expectLogsClean([...spyMessages(infoSpy), ...spyMessages(warnSpy)], [
      "test-only",
      "REPO PULSE — ISSUE AUTOPILOT STAGE",
    ]);
  });

  it("leaves owner-level issues waiting for a decision", async () => {
    begin();
    installFetch(fixture({ open: false, issues: [issue] }));
    const { h, idle } = await setupHost({ autoIssues: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Нужно продуктовое решение владельца");
    expect(
      (await items(h)).find((entry) => entry.kind === "issue")!.status,
    ).toBe("awaiting_decision");
  });

  it("does not touch issues when the autopilot is off", async () => {
    begin();
    installFetch(fixture({ open: false, issues: [issue] }));
    const { h } = await setupHost({ autoIssues: false });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
  });
});

describe("Maintainer contract", () => {
  it("replaces marketplace PR steps with listing-file maintenance", async () => {
    const contract = await import("../src/contracts/agent-contract");
    expect(contract.DEFAULT_CONTRACT).not.toBe(contract.TWO_STAGE_CONTRACT_V1);
    expect(contract.DEFAULT_CONTRACT).toContain("PLUGIN_OVERVIEW.md");
    expect(contract.DEFAULT_CONTRACT).toContain("Запросы в get-bb/marketplace и копию VKirill/marketplace не трогай");
    expect(contract.DEFAULT_CONTRACT).not.toContain("submit-a-plugin");
    expect(contract.DEFAULT_CONTRACT).not.toContain("Если пункт относится к нашему PR в get-bb/marketplace");
    expect(contract.DEFAULT_CONTRACT.startsWith("## Двухэтапная работа Repo Pulse")).toBe(true);
  });
});

describe("Default-branch failures", () => {
  const run = (id: number, sha: string, conclusion = "failure") => ({
    id,
    name: "CI",
    conclusion,
    status: "completed",
    head_sha: sha,
    updated_at: `2026-10-16T0${id % 10}:00:00Z`,
    html_url: `https://github.com/owner/repo/actions/runs/${id}`,
  });

  it("does not dispatch a fix PR by default when autoFixMainFailures is off", async () => {
    begin();
    const f = fixture({ open: false, mainRuns: [run(1, "main_default_off")] });
    installFetch(f);
    const { h } = await setupHost({ activePlugin: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
    expect(calls(h, "threads.spawn")).toHaveLength(0);
  });

  it("never dispatches main_fix even when legacy autoFixMainFailures is set to true", async () => {
    begin();
    const f = fixture({ open: false, mainRuns: [run(1, "main_a")] });
    installFetch(f);
    const { h } = await setupHost({
      activePlugin: true,
      autoFixMainFailures: true,
    });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
    expect(calls(h, "threads.spawn")).toHaveLength(0);
  });
});

describe("Convergence helpers", () => {
  const base: Item = {
    id: "owner/repo:pr:1",
    repo: "owner/repo",
    kind: "pr",
    number: 1,
    author: "someone",
    title: "PR",
    url: "https://github.com/owner/repo/pull/1",
    updated: "2026-10-16",
    fingerprint: "a",
    status: "new",
    closed: false,
    headSha: "sha_1",
    prChecksState: "none",
    lastReviewedSha: "sha_1",
    reviewVerdict: "request_changes",
    threadId: "thr_1",
  };

  it("moves a stale new PR that was already reviewed at its head to waiting", () => {
    expect(
      mergeItem(base, { ...base, fingerprint: "b", status: "new" }).status,
    ).toBe("waiting");
    expect(
      mergeItem(base, {
        ...base,
        fingerprint: "b",
        headSha: "sha_2",
        status: "new",
      }).status,
    ).toBe("new");
  });

  it("keeps the larger of the stored and GitHub-derived round counts", () => {
    expect(
      mergeItem(
        { ...base, reviewRounds: 4 },
        { ...base, reviewRounds: 2, fingerprint: "b" },
      ).reviewRounds,
    ).toBe(4);
    expect(
      mergeItem(
        { ...base, reviewRounds: 1 },
        { ...base, reviewRounds: 3, fingerprint: "b" },
      ).reviewRounds,
    ).toBe(3);
  });

  it("flags awaiting-approval checks and the round limit in policy", () => {
    const policy = configSchema.parse({}).prAutomation;
    expect(
      evaluatePrRisk({
        author: "owner",
        owner: "owner",
        changedFiles: ["src/a.ts"],
        changedLines: 2,
        checksState: "none",
        checksAwaitingApproval: true,
        reviewVerdict: "approve_auto",
        policy,
      }).reasons,
    ).toContain("checksAwaitingApproval");
    expect(reviewRoundLimitReached(2, policy)).toBe(false);
    expect(reviewRoundLimitReached(3, policy)).toBe(true);
    expect(policy.autoFixMainFailures).toBe(false);
    expect(policy.maxTakeoverRounds).toBe(2);
    expect(policy.authorReminderHours).toBe(24);
    expect(policy.authorTakeoverHours).toBe(48);
    expect(policy.dailyModelRunsLimit).toBe(20);
  });

  it("vetoes takeover for drafts, marketplace, disabled merging, moved heads and protected paths", () => {
    const policy = configSchema.parse({}).prAutomation;
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: ["checksNotPassing"] },
        policy,
      ),
    ).toBe("cleanReviewBlockedByPolicy");
    for (const veto of [
      "draftPr",
      "marketplacePr",
      "autoMergeDisabled",
      "headShaChanged",
      "protectedPath:.github/workflows/ci.yml",
    ])
      expect(
        maintainerTakeoverReason(
          { verdict: "request_changes", riskReasons: [veto] },
          policy,
        ),
      ).toBeUndefined();
    expect(
      maintainerTakeoverReason(
        { verdict: "needs_owner", riskReasons: [], reviewRounds: 9 },
        policy,
      ),
    ).toBeUndefined();
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: [] },
        { ...policy, maintainerTakeover: false },
      ),
    ).toBeUndefined();
  });

  it("renders a first-round review without an incremental diff", () => {
    const prompt = prReviewPrompt({
      config: configSchema.parse({}),
      item: base,
      checkout: "/work/repo",
      headSha: "sha_1",
      changedFiles: [],
      changedLines: 0,
      riskLaneHint: "yellow_lane",
      riskReasons: [],
      previousReviewedSha: "sha_1",
    });
    expect(prompt).toContain("Round: 1/3 (search)");
    expect(prompt).not.toContain("Re-review sha_1..");
  });
});

describe("owner simple home screen decisions & legacy backfill", () => {
  it("PR Accept on scope needs_owner resets reviewRounds, saves ownerScopeApproved, runs Round 1 search review, and clears approval on later scope drift", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_scope_1" });
    installFetch(f);
    const { h, idle } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    // Poll triggers Round 1 review
    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.spawn")).toHaveLength(1);

    // Reviewer asks owner about plugin fit with owner-summary
    await idle(
      "thr_1",
      [
        "Нужно решить, стоит ли добавлять эту функцию.",
        "```owner-summary",
        JSON.stringify({
          whatChangesRu: "Добавляет переименование групп в списке проектов.",
          whyAskRu: "Функция может дублировать отдельный плагин.",
          recommendation: "reject",
          recommendationReasonRu: "Лучше оставить это отдельным плагином.",
          rejectReasonRu: "Лучше оставить отдельным плагином.",
          rejectReplyEn: "Thanks @Karatt! Better kept as a separate plugin.",
        }),
        "```",
        "REPO_PULSE_VERDICT: needs_owner",
      ].join("\n"),
    );

    const parked = await pr(h);
    expect(parked.status).toBe("awaiting_decision");
    expect(parked.ownerSummary?.whatChangesRu).toBe(
      "Добавляет переименование групп в списке проектов.",
    );
    expect(parked.reviewRounds).toBe(1);

    // Owner clicks "Принять" (decide implement)
    const acceptResult = (await h.harness.behavior.callRpc("decide", {
      id: parked.id,
      decision: "implement",
      note: "",
    })) as any;
    expect(acceptResult).toMatchObject({
      action: "review_started",
      status: "analysis",
    });

    const afterAccept = await pr(h);
    expect(afterAccept.ownerScopeApproved).toBe(true);
    expect(afterAccept.ownerScopeApprovedSummary).toBe(
      "Добавляет переименование групп в списке проектов.",
    );
    expect(afterAccept.ownerScopeApprovedSha).toBe("sha_scope_1");
    expect(afterAccept.ownerActedAt).toBeTruthy();
    expect(afterAccept.reviewRounds).toBe(0);
    expect(afterAccept.ownerSummary).toBeUndefined();

    // Must trigger Round 1 search review (NOT decisionPrompt) and pass ownerScopeApproved
    const allPrompts = prompts(h);
    const reviewPrompt = allPrompts[allPrompts.length - 1];
    expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
    expect(reviewPrompt).toContain("Round: 1/3 (search)");
    expect(reviewPrompt).toContain("Owner approved plugin fit");
    expect(reviewPrompt).toContain(
      "Добавляет переименование групп в списке проектов.",
    );
    expect(reviewPrompt).not.toContain("OWNER DECISION — STAGE 2");

    // Reviewer finds blocking defects — owner scope approval must NOT bypass open blockers
    await idle(
      "thr_1",
      [
        "## Blocking Findings",
        "- [code] src/a.ts:10 — Missing validation for empty name.",
        "REPO_PULSE_VERDICT: request_changes",
      ].join("\n"),
    );
    const blocked = await pr(h);
    expect(blocked.status).toBe("waiting");
    expect(blocked.reviewVerdict).toBe("request_changes");
    expect(f.mergeCalls ?? []).toHaveLength(0);

    // Author pushes new commit with expanded scope; reviewer detects scope drift and returns needs_owner
    f.headSha = "sha_scope_2";
    await h.harness.behavior.callRpc("refresh", null);
    await idle(
      "thr_1",
      [
        "Автор расширил задачу: добавил ещё и удаление проектов.",
        "```owner-summary",
        JSON.stringify({
          whatChangesRu: "Теперь добавляет ещё и удаление проектов.",
          whyAskRu: "Суть предложения заметно расширилась.",
          recommendation: "reject",
          recommendationReasonRu: "Слишком рискованно объединять две задачи.",
        }),
        "```",
        "REPO_PULSE_VERDICT: needs_owner",
      ].join("\n"),
    );

    const drifted = await pr(h);
    expect(drifted.status).toBe("awaiting_decision");
    expect(drifted.ownerScopeApproved).toBeUndefined();
    expect(drifted.ownerScopeApprovedSummary).toBeUndefined();
    expect(drifted.ownerSummary?.whatChangesRu).toBe(
      "Теперь добавляет ещё и удаление проектов.",
    );
  });

  it("PR Accept on external protected paths with approve_auto delegates to SHA-pinned merge and rejects on SHA mismatch", async () => {
    original = globalThis.fetch;
    const f = fixture({
      author: "external-dev",
      headSha: "sha_prot_1",
      files: [{ filename: ".github/workflows/ci.yml", additions: 5, deletions: 1 }],
    });
    installFetch(f);
    const { h, idle } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "## Blocking Findings\n- none\nREPO_PULSE_VERDICT: approve_auto");

    const parked = await pr(h);
    expect(parked.status).toBe("awaiting_decision");
    expect(parked.reviewVerdict).toBe("approve_auto");
    expect(parked.riskReasons).toContain("protectedPath:.github/workflows/ci.yml");

    // SHA mismatch via direct approve_protected_merge is rejected
    await expect(
      h.harness.behavior.callRpc("approve_protected_merge", {
        id: parked.id,
        headSha: "sha_wrong",
      }),
    ).rejects.toThrow("headShaMismatch");
    expect(f.mergeCalls ?? []).toHaveLength(0);

    // Owner Accept delegates to SHA-pinned merge on exact headSha
    const res = (await h.harness.behavior.callRpc("decide", {
      id: parked.id,
      decision: "implement",
      note: "",
    })) as any;
    expect(res).toMatchObject({ action: "merge_started" });
    expect(f.mergeCalls).toEqual([
      { sha: "sha_prot_1", merge_method: "squash" },
    ]);
  });

  it("PR Reject with unchanged Russian reason posts prepared rejectReplyEn and closes PR with 0 model calls, even without threadId", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_rej_1" });
    installFetch(f);
    const { h } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    const parkedItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Add renaming",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_rej_1",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_rej_1",
      // threadId intentionally omitted
      ownerSummary: {
        forSha: "sha_rej_1",
        whatChangesRu: "Добавляет переименование групп.",
        whyAskRu: "Может дублировать отдельный плагин.",
        recommendation: "reject",
        recommendationReasonRu: "Лучше оставить отдельным плагином.",
        rejectReasonRu: "Лучше оставить переименование отдельным плагином.",
        rejectReplyEn:
          "Thanks @Karatt! We prefer to keep renaming as a separate plugin.",
      },
    };
    await h.bb.storage.kv.set("item:" + parkedItem.id, parkedItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;

    const result = (await reloaded.harness.behavior.callRpc("decide", {
      id: parkedItem.id,
      decision: "reject",
      note: "Лучше оставить переименование отдельным плагином.",
    })) as any;

    expect(result).toMatchObject({
      threadId: null,
      status: "rejected",
      action: "rejected",
    });
    expect(calls(reloaded, "threads.spawn")).toHaveLength(0);
    expect(f.postedComments).toEqual([
      "Thanks @Karatt! We prefer to keep renaming as a separate plugin.",
    ]);
    expect(f.patchCalls).toEqual([
      { path: "/repos/owner/repo/issues/7", body: { state: "closed" } },
    ]);

    const updated = await pr(reloaded);
    expect(updated.status).toBe("rejected");
    expect(updated.closed).toBe(true);
    expect(updated.ownerActedAt).toBeTruthy();
  });

  it("PR Reject with edited Russian reason spawns 1 hidden translation thread, posts English reply, and closes PR", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_rej_2" });
    installFetch(f);
    const { h, outputs, statuses } = await setupHost({
      activePlugin: true,
      takeover: false,
    });
    host = h;

    h.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "idle");
      outputs.set(
        threadId,
        "```reject-reply-en\nThank you @Karatt! We will handle renaming in a separate plugin instead.\n```",
      );
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    h.harness.sdk.stub("threads.archive", async () => ({}) as any);

    const parkedItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Add renaming",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_rej_2",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_rej_2",
      ownerSummary: {
        forSha: "sha_rej_2",
        whatChangesRu: "Добавляет переименование групп.",
        whyAskRu: "Может дублировать отдельный плагин.",
        recommendation: "reject",
        recommendationReasonRu: "Лучше оставить отдельным плагином.",
        rejectReasonRu: "Старая причина.",
        rejectReplyEn: "Old English reply.",
      },
    };
    await h.bb.storage.kv.set("item:" + parkedItem.id, parkedItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;
    reloaded.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "idle");
      outputs.set(
        threadId,
        "```reject-reply-en\nThank you @Karatt! We will handle renaming in a separate plugin instead.\n```",
      );
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    reloaded.harness.sdk.stub("threads.archive", async () => ({}) as any);

    const result = (await reloaded.harness.behavior.callRpc("decide", {
      id: parkedItem.id,
      decision: "reject",
      note: "Спасибо, но мы сделаем переименование в отдельном плагине.",
    })) as any;

    expect(result).toMatchObject({ status: "rejected", action: "rejected" });
    const spawns = calls(reloaded, "threads.spawn");
    expect(spawns).toHaveLength(1);
    expect(spawns[0].visibility).toBe("hidden");
    expect(f.postedComments).toEqual([
      "Thank you @Karatt! We will handle renaming in a separate plugin instead.",
    ]);
    expect(f.patchCalls).toEqual([
      { path: "/repos/owner/repo/issues/7", body: { state: "closed" } },
    ]);
  });

  it("PR Reject fails closed when translation fails or returns Cyrillic/provider warning, making 0 GitHub writes", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_rej_fail" });
    installFetch(f);
    const { h, outputs, statuses } = await setupHost({
      activePlugin: true,
      takeover: false,
    });
    host = h;

    const parkedItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Add renaming",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_rej_fail",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_rej_fail",
    };
    await h.bb.storage.kv.set("item:" + parkedItem.id, parkedItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;
    reloaded.harness.sdk.stub("threads.archive", async () => ({}) as any);

    // Case 1: Translation returns Cyrillic text
    reloaded.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "idle");
      outputs.set(threadId, "```reject-reply-en\nСпасибо, но отклоняем.\n```");
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    await expect(
      reloaded.harness.behavior.callRpc("decide", {
        id: parkedItem.id,
        decision: "reject",
        note: "Отклоняем по новой причине.",
      }),
    ).rejects.toThrow("rejectTranslateFailed");

    // Case 2: Translation returns provider warning
    reloaded.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "idle");
      outputs.set(threadId, "⚠ Model quota exceeded");
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    await expect(
      reloaded.harness.behavior.callRpc("decide", {
        id: parkedItem.id,
        decision: "reject",
        note: "Другая причина отказа.",
      }),
    ).rejects.toThrow("rejectTranslateFailed");

    // Case 3: Translation thread fails
    reloaded.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "failed");
      return makeThreadResponse({ id: threadId, status: "failed" });
    });
    await expect(
      reloaded.harness.behavior.callRpc("decide", {
        id: parkedItem.id,
        decision: "reject",
        note: "Третья причина отказа.",
      }),
    ).rejects.toThrow("rejectTranslateFailed");

    // Zero GitHub writes and item stays open in awaiting_decision
    expect(f.postedComments ?? []).toHaveLength(0);
    expect(f.patchCalls ?? []).toHaveLength(0);
    const stillOpen = await pr(reloaded);
    expect(stillOpen.status).toBe("awaiting_decision");
    expect(stillOpen.closed).toBe(false);
  });

  it("builds missing or hollow PR ownerSummary once via one short hidden model call (using reviewer output + PR body) and clears bad summaries on failure", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_legacy_53" });
    installFetch(f);
    const { h, outputs, statuses } = await setupHost({
      activePlugin: true,
      takeover: false,
    });
    host = h;

    const legacyItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Remove the sidebar button for a new chat in a dialog",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_legacy_53",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_legacy_53",
      threadId: "thr_legacy_53",
      ownerSummary: {
        forSha: "sha_legacy_53",
        whatChangesRu: "Убирает кнопку «Новый чат в окне».",
        whyAskRu: "Нужно решить, стоит ли добавлять эту возможность.",
        recommendation: "reject",
        recommendationReasonRu:
          "Рекомендую не принимать предложение № 53 автоматически.",
      },
    };
    outputs.set(
      "thr_legacy_53",
      "В режиме «Чаты» исчезнет возможность открыть диалог из списка, не покидая текущий разговор. В режиме «Дерево» она сохранится. REPO_PULSE_VERDICT: needs_owner",
    );

    await h.bb.storage.kv.set("item:" + legacyItem.id, legacyItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;
    reloaded.harness.sdk.stub("threads.archive", async () => ({}) as any);
    reloaded.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "idle");
      outputs.set(
        threadId,
        "```owner-summary\n" +
          JSON.stringify({
            whatChangesRu:
              "Убирает из бокового списка кнопку «Новый чат в окне».",
            whatChangesEn:
              "Removes the 'New chat in a dialog' button from the sidebar.",
            whyAskRu:
              "Нужно выбрать: убрать кнопку полностью или оставить её только в режиме «Чаты», где она нужна для открытия диалога не покидая текущий разговор.",
            recommendation: "reject",
            recommendationReasonRu:
              "В режиме «Чаты» пропадёт возможность открыть диалог из списка, не покидая текущий разговор; разумный вариант — оставить кнопку только в режиме «Чаты».",
            rejectReasonRu:
              "В режиме «Чаты» эта кнопка позволяет открыть диалог, не покидая текущий разговор. Готовы принять вариант, где кнопка скрывается только в режиме «Дерево».",
            rejectReplyEn:
              "Thank you @Karatt! In Chats view this button lets users open a dialog without leaving the current conversation, whereas Tree view already has another way. Would you consider keeping the button in Chats view and hiding it only in Tree view?",
          }) +
          "\n```",
      );
      return makeThreadResponse({ id: threadId, status: "idle" });
    });

    await reloaded.harness.behavior.callRpc("list", null);
    await vi.waitFor(async () => {
      const updated = await pr(reloaded);
      expect(updated.ownerSummary?.rejectReplyEn).toContain("Chats view");
    });

    const backfilled = await pr(reloaded);
    expect(backfilled.status).toBe("awaiting_decision");
    expect(backfilled.decision).toBeUndefined();
    expect(backfilled.ownerSummary?.whatChangesRu).toContain("Убирает");
    expect(backfilled.ownerSummary?.recommendationReasonRu).toContain("Чаты");
    expect(calls(reloaded, "threads.spawn")).toHaveLength(1);
    expect(calls(reloaded, "threads.spawn")[0]).toMatchObject({
      visibility: "hidden",
      reasoningLevel: "low",
      permissionMode: "full",
    });
    expect(String(calls(reloaded, "threads.spawn")[0].prompt)).toContain(
      "В режиме «Чаты» исчезнет возможность",
    );
    expect(f.postedComments ?? []).toHaveLength(0);
    expect(f.patchCalls ?? []).toHaveLength(0);

    // Subsequent list() must NOT spawn another model call
    await reloaded.harness.behavior.callRpc("list", null);
    await new Promise((r) => setTimeout(r, 20));
    expect(calls(reloaded, "threads.spawn")).toHaveLength(1);

    // When summary backfill fails or returns hollow text, item clears bad summary and Reject requires a reason
    const badItem: Item = {
      ...legacyItem,
      headSha: "sha_fail_53",
      ownerSummary: {
        forSha: "sha_fail_53",
        whatChangesRu: "Убирает кнопку.",
        whyAskRu: "Нужно решить.",
        recommendation: "reject",
        recommendationReasonRu:
          "Рекомендую не принимать предложение № 53 автоматически.",
      },
    };
    await reloaded.bb.storage.kv.set("item:" + badItem.id, badItem);
    const reloaded2 = await reloaded.harness.lifecycle.reload(plugin);
    host = reloaded2;
    reloaded2.harness.sdk.stub("threads.archive", async () => ({}) as any);
    reloaded2.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      statuses.set(threadId, "failed");
      return makeThreadResponse({ id: threadId, status: "failed" });
    });
    await reloaded2.harness.behavior.callRpc("list", null);
    await vi.waitFor(async () => {
      expect((await pr(reloaded2)).ownerSummary).toBeUndefined();
    });
    await expect(
      reloaded2.harness.behavior.callRpc("decide", {
        id: badItem.id,
        decision: "reject",
        note: "",
      }),
    ).rejects.toThrow("rejectReasonRequired");
    expect(f.postedComments ?? []).toHaveLength(0);
    expect(f.patchCalls ?? []).toHaveLength(0);

    // Backfill must NOT overwrite a second card that was decided while the first card ran
    const itemA: Item = {
      ...badItem,
      id: "owner/repo:pr:5",
      number: 5,
      headSha: "sha_race_a",
      threadId: "thr_race_a",
      updated: "2026-12-26T12:00:00Z",
    };
    const itemB: Item = {
      ...badItem,
      id: "owner/repo:pr:7",
      number: 7,
      headSha: "sha_race_b",
      threadId: "thr_race_b",
      updated: "2026-12-26T11:00:00Z",
    };
    outputs.set("thr_race_a", "Reviewer analysis A. REPO_PULSE_VERDICT: needs_owner");
    outputs.set("thr_race_b", "Reviewer analysis B. REPO_PULSE_VERDICT: needs_owner");
    await reloaded2.bb.storage.kv.set("item:" + itemA.id, itemA);
    await reloaded2.bb.storage.kv.set("item:" + itemB.id, itemB);
    const reloaded3 = await reloaded2.harness.lifecycle.reload(plugin);
    host = reloaded3;
    reloaded3.harness.sdk.stub("threads.archive", async () => ({}) as any);
    let waited = 0;
    reloaded3.harness.sdk.stub("threads.wait", async ({ threadId }: any) => {
      waited += 1;
      const callNum = waited;
      statuses.set(threadId, "idle");
      if (callNum === 1) {
        // While itemA is being summarized, owner rejects itemB
        await reloaded3.harness.behavior.callRpc("decide", {
          id: itemB.id,
          decision: "reject",
          note: "Отклоняем: функция не подходит этому плагину.",
        });
        outputs.set(
          threadId,
          "```owner-summary\n{\"whatChangesRu\":\"Меняет кнопку в панели.\",\"whyAskRu\":\"Нужно выбрать, оставлять ли кнопку.\",\"recommendation\":\"reject\",\"recommendationReasonRu\":\"В режиме Чаты пропадёт быстрое открытие диалога.\"}\n```",
        );
      } else {
        outputs.set(threadId, "Thanks @Karatt, closing this proposal for now.");
      }
      return makeThreadResponse({ id: threadId, status: "idle" });
    });
    await reloaded3.harness.behavior.callRpc("list", null);
    await vi.waitFor(async () => {
      const snap = (await reloaded3.harness.behavior.callRpc("list", null)) as any;
      const b = snap.items.find((i: Item) => i.id === itemB.id);
      const a = snap.items.find((i: Item) => i.id === itemA.id);
      expect(b.status).toBe("rejected");
      expect(b.closed).toBe(true);
      expect(b.decision).toBe("reject");
      // itemA backfill lacked rejectReplyEn -> cleared instead of saving incomplete summary
      expect(a.ownerSummary).toBeUndefined();
    });
  });

  it("rejects stale-card decide when headSha changed before protected merge or scope accept (V1)", async () => {
    original = globalThis.fetch;
    const f = fixture({
      author: "external",
      headSha: "sha_new_unseen",
      files: [".github/workflows/ci.yml"],
    });
    installFetch(f);
    const { h } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    const parkedItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "external",
      title: "Protected workflow change",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_v1",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_new_unseen",
      lastReviewedSha: "sha_new_unseen",
      reviewVerdict: "approve_auto",
      prChecksState: "passing",
      prFiles: [".github/workflows/ci.yml"],
      riskReasons: ["protectedPath:.github/workflows/ci.yml"],
      reviewFindings: [],
    };
    await h.bb.storage.kv.set("item:" + parkedItem.id, parkedItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;

    await expect(
      reloaded.harness.behavior.callRpc("decide", {
        id: parkedItem.id,
        decision: "implement",
        note: "",
        headSha: "sha_seen_earlier",
      }),
    ).rejects.toThrow("headShaMismatch");
    expect(f.mergeCalls ?? []).toHaveLength(0);
    expect((await pr(reloaded)).status).toBe("awaiting_decision");
  });

  it("keeps safe independent PR review pipeline on Accept even when automatic work is toggled off (V2)", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_v2_off" });
    installFetch(f);
    const { h } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    const cfg = (await h.harness.behavior.callRpc("config", null)) as any;
    await h.harness.behavior.callRpc("save_config", {
      ...cfg,
      prAutomation: { ...cfg.prAutomation, enabled: false },
    });

    const parkedItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Name new chats",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_v2_off",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_v2_off",
      lastReviewedSha: "sha_v2_off",
      reviewVerdict: "needs_owner",
      reviewRounds: 1,
      prChecksState: "passing",
      threadId: "thr_reviewer_v2",
    };
    await h.bb.storage.kv.set("item:" + parkedItem.id, parkedItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;

    const res = (await reloaded.harness.behavior.callRpc("decide", {
      id: parkedItem.id,
      decision: "implement",
      note: "",
      headSha: "sha_v2_off",
    })) as any;

    expect(res.action).toBe("review_started");
    const saved = await pr(reloaded);
    expect(saved.ownerScopeApproved).toBe(true);
    expect(saved.status).toBe("analysis");
    const sent = calls(reloaded, "threads.send");
    const spawned = calls(reloaded, "threads.spawn");
    const promptText =
      sent[0]?.input?.[0]?.text ?? spawned[0]?.prompt ?? "";
    expect(promptText).not.toContain("OWNER DECISION — STAGE 2");
    expect(promptText).toContain("REPO PULSE — PR REVIEW STAGE");
  });

  it("routes chat message.dispatch owner decisions through the shared safe PR accept/reject flow (V3)", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_v3_chat" });
    installFetch(f);
    const { h } = await setupHost({ activePlugin: true, takeover: false });
    host = h;

    // 1. Scope accept via chat ("внедряй") -> runs independent review and rejects raw pass-through
    const scopeItem: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Chat accept PR",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T00:00:00Z",
      fingerprint: "fp_v3_accept",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_v3_chat",
      lastReviewedSha: "sha_v3_chat",
      reviewVerdict: "needs_owner",
      reviewRounds: 1,
      prChecksState: "passing",
      threadId: "thr_chat_v3",
    };
    await h.bb.storage.kv.set("item:" + scopeItem.id, scopeItem);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;

    const acceptHookRes = await reloaded.harness.registrations.hooks[
      "message.dispatch"
    ]!({
      thread: { id: "thr_chat_v3" },
      initiator: "user",
      senderThreadId: null,
      input: { text: "внедряй" },
    } as any);
    expect(acceptHookRes.action).toBe("reject");
    const afterAccept = await pr(reloaded);
    expect(afterAccept.ownerScopeApproved).toBe(true);
    expect(afterAccept.reviewVerdict).toBeUndefined();
    expect(afterAccept.reviewRounds).toBe(0);
    expect(afterAccept.status).toBe("analysis");

    // 2. Reject via chat ("не надо") -> posts prepared English comment & PATCH closes PR
    const rejectItem: Item = {
      ...scopeItem,
      status: "awaiting_decision",
      closed: false,
      ownerScopeApproved: undefined,
      ownerSummary: {
        forSha: "sha_v3_chat",
        whatChangesRu: "Добавляет переименование.",
        whyAskRu: "Стоит ли добавлять?",
        recommendation: "reject",
        recommendationReasonRu: "Уже есть отдельный плагин.",
        rejectReasonRu: "Уже есть отдельный плагин.",
        rejectReplyEn:
          "Thanks @Karatt, this is already covered by a separate plugin so we are closing this PR.",
      },
    };
    await reloaded.bb.storage.kv.set("item:" + rejectItem.id, rejectItem);
    const reloaded2 = await reloaded.harness.lifecycle.reload(plugin);
    host = reloaded2;

    const rejectHookRes = await reloaded2.harness.registrations.hooks[
      "message.dispatch"
    ]!({
      thread: { id: "thr_chat_v3" },
      initiator: "user",
      senderThreadId: null,
      input: { text: "не надо" },
    } as any);
    expect(rejectHookRes.action).toBe("reject");
    expect(f.postedComments).toHaveLength(1);
    expect(f.patchCalls).toHaveLength(1);
    const afterReject = await pr(reloaded2);
    expect(afterReject.status).toBe("rejected");
    expect(afterReject.closed).toBe(true);
  });

  it("ignores stale pre-turn output on continued review/fix/finalizing phases during turn-start delay, but accepts identical text after thread.active", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "sha_stale_52" });
    installFetch(f);
    const { h, outputs, statuses, providers } = await setupHost({
      activePlugin: true,
      takeover: true,
      fixer: true,
    });
    host = h;

    // 1. Continued review after owner Accept (#52 bug): thread stays idle with old needs_owner output
    const oldReviewText =
      "Рекомендую оставить отдельным плагином.\nREPO_PULSE_VERDICT: needs_owner";
    outputs.set("thr_review_52", oldReviewText);
    statuses.set("thr_review_52", "idle");
    providers.set("thr_review_52", "codex");
    const item52: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Name new chats from their conversation",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T12:51:40Z",
      fingerprint: "fp_52_stale",
      status: "awaiting_decision",
      closed: false,
      headSha: "sha_stale_52",
      lastReviewedSha: "sha_stale_52",
      reviewVerdict: "needs_owner",
      reviewRounds: 1,
      prChecksState: "passing",
      threadId: "thr_review_52",
    };
    await h.bb.storage.kv.set("item:" + item52.id, item52);
    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;

    // Override threads.send so the thread stays "idle" (delayed turn start!) with old output intact
    reloaded.harness.sdk.stub("threads.send", async () => ({}) as any);

    const res = await reloaded.harness.behavior.callRpc("decide", {
      id: item52.id,
      decision: "implement",
      note: "",
      headSha: "sha_stale_52",
    });
    expect(res.action).toBe("review_started");
    expect(res.threadId).toBe("thr_review_52");

    // Immediate list() (triggers reconcile while thread is STILL idle with old output!)
    const snapDuringDelay = (await reloaded.harness.behavior.callRpc(
      "list",
      null,
    )) as any;
    const duringDelay = snapDuringDelay.items.find(
      (i: Item) => i.id === item52.id,
    );
    expect(duringDelay.status).toBe("analysis");
    expect(duringDelay.ownerScopeApproved).toBe(true);
    expect(duringDelay.reviewVerdict).toBeUndefined();
    expect(await reloaded.bb.storage.kv.get("pr-run:thr_review_52")).toBeTruthy();

    // Stray thread.idle carrying the same pre-turn text before thread.active is also ignored
    await reloaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_review_52",
        status: "idle",
        providerId: "codex",
      }),
      lastAssistantText: oldReviewText,
    });
    const afterStrayIdle = await pr(reloaded);
    expect(afterStrayIdle.status).toBe("analysis");
    expect(afterStrayIdle.ownerScopeApproved).toBe(true);

    // Once thread.active arrives, the new turn has started; even identical output text is now accepted
    statuses.set("thr_review_52", "active");
    await reloaded.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_review_52",
        status: "active",
        providerId: "codex",
      }),
    });
    statuses.set("thr_review_52", "idle");
    const newReviewText = [
      "## Blocking Findings",
      "- [code] src/chat.ts:12 — Handle empty title response.",
      "REPO_PULSE_VERDICT: request_changes",
    ].join("\n");
    outputs.set("thr_review_52", newReviewText);
    await reloaded.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_review_52",
        status: "idle",
        providerId: "codex",
      }),
      lastAssistantText: newReviewText,
    });
    const afterRealReview = await pr(reloaded);
    expect(afterRealReview.status).toBe("waiting");
    expect(afterRealReview.reviewVerdict).toBe("request_changes");

    // 2. Continued fix (maintainer_takeover / finalizing round) with identical REPO_PULSE_RESULT: ready
    const readyText = "Исправления отправлены.\nREPO_PULSE_RESULT: ready";
    outputs.set("thr_fixer_52", readyText);
    statuses.set("thr_fixer_52", "idle");
    providers.set("thr_fixer_52", "devin");
    const fixerItem: Item = {
      ...afterRealReview,
      fixerThreadId: "thr_fixer_52",
      authorRequestedTakeover: true,
      takeoverRounds: 2, // triggers finalizing round (3rd takeover round)
      status: "waiting",
      reviewVerdict: "request_changes",
      waitingSince: "2026-12-24T00:00:00Z",
    };
    await reloaded.bb.storage.kv.set("item:" + fixerItem.id, fixerItem);
    const reloaded2 = await reloaded.harness.lifecycle.reload(plugin);
    host = reloaded2;
    reloaded2.harness.sdk.stub("threads.send", async () => ({}) as any);

    await reloaded2.harness.behavior.callRpc("refresh", null);
    // Before thread.active: list()/reconcile sees idle fixer with OLD "ready" text -> must ignore!
    const snapFixDelay = (await reloaded2.harness.behavior.callRpc(
      "list",
      null,
    )) as any;
    const fixDelayItem = snapFixDelay.items.find(
      (i: Item) => i.id === fixerItem.id,
    );
    expect(fixDelayItem.status).toBe("implementing");
    expect(fixDelayItem.takeoverPending).toBe(false);
    expect(await reloaded2.bb.storage.kv.get("pr-run:thr_fixer_52")).toBeTruthy();

    // After thread.active: identical "ready" text IS accepted!
    statuses.set("thr_fixer_52", "active");
    await reloaded2.harness.behavior.emitThreadEvent("thread.active", {
      thread: makeThreadResponse({
        id: "thr_fixer_52",
        status: "active",
        providerId: "devin",
      }),
    });
    statuses.set("thr_fixer_52", "idle");
    await reloaded2.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({
        id: "thr_fixer_52",
        status: "idle",
        providerId: "devin",
      }),
      lastAssistantText: readyText,
    });
    const afterFixReady = await pr(reloaded2);
    expect(afterFixReady.takeoverPending).toBe(true);
    expect(afterFixReady.status).not.toBe("implementing");

    // 3. Terminal thread.failed before turn starts must NOT parse stale pre-turn verdict
    outputs.set("thr_fail_52", oldReviewText);
    statuses.set("thr_fail_52", "idle");
    providers.set("thr_fail_52", "codex");
    const failItem: Item = {
      ...item52,
      id: "owner/repo:pr:7",
      threadId: "thr_fail_52",
      fixerThreadId: undefined,
      ownerScopeApproved: undefined,
      reviewVerdict: "needs_owner",
      status: "awaiting_decision",
    };
    await reloaded2.bb.storage.kv.set("item:" + failItem.id, failItem);
    const reloaded3 = await reloaded2.harness.lifecycle.reload(plugin);
    host = reloaded3;
    let sendCount = 0;
    reloaded3.harness.sdk.stub("threads.send", async () => {
      sendCount += 1;
      return {} as any;
    });
    await reloaded3.harness.behavior.callRpc("decide", {
      id: failItem.id,
      decision: "implement",
      note: "",
      headSha: "sha_stale_52",
    });
    expect(sendCount).toBe(1);
    await reloaded3.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thr_fail_52",
        status: "failed",
        providerId: "codex",
      }),
      lastAssistantText: oldReviewText,
    });
    // Must retry instead of treating old needs_owner as the failed turn's verdict
    expect(sendCount).toBe(2);
    const afterFailRetry = await pr(reloaded3);
    expect(afterFailRetry.status).toBe("analysis");
    expect(afterFailRetry.ownerScopeApproved).toBe(true);

    // 4. V1: When pre-turn threads.output throws and no fallback hash exists in memory, fail closed until thread.active
    outputs.set("thr_snap_err", oldReviewText);
    statuses.set("thr_snap_err", "idle");
    providers.set("thr_snap_err", "codex");
    const snapErrItem: Item = {
      ...item52,
      id: "owner/repo:pr:7",
      threadId: "thr_snap_err",
      fixerThreadId: undefined,
      ownerScopeApproved: undefined,
      reviewVerdict: "needs_owner",
      status: "awaiting_decision",
    };
    await reloaded3.bb.storage.kv.set("item:" + snapErrItem.id, snapErrItem);
    const reloaded4 = await reloaded3.harness.lifecycle.reload(plugin);
    host = reloaded4;
    let outputReads = 0;
    reloaded4.harness.sdk.stub("threads.output", async () => {
      outputReads += 1;
      if (outputReads === 1) throw new Error("transient output error");
      return { output: oldReviewText } as any;
    });
    let snapSendCount = 0;
    reloaded4.harness.sdk.stub("threads.send", async () => {
      snapSendCount += 1;
      return {} as any;
    });
    await reloaded4.harness.behavior.callRpc("decide", {
      id: snapErrItem.id,
      decision: "implement",
      note: "",
      headSha: "sha_stale_52",
    });
    expect(snapSendCount).toBe(1);
    // reconcile() reads stale oldReviewText while thread is still idle -> must NOT accept it!
    await reloaded4.harness.behavior.callRpc("list", null);
    const afterSnapReconcile = await pr(reloaded4);
    expect(afterSnapReconcile.status).toBe("analysis");
    expect(afterSnapReconcile.ownerScopeApproved).toBe(true);
    expect(await reloaded4.bb.storage.kv.get("pr-run:thr_snap_err")).toBeTruthy();
    // thread.failed carrying oldReviewText before thread.active -> strips stale text & retries!
    await reloaded4.harness.behavior.emitThreadEvent("thread.failed", {
      thread: makeThreadResponse({
        id: "thr_snap_err",
        status: "failed",
        providerId: "codex",
      }),
      lastAssistantText: oldReviewText,
    });
    expect(snapSendCount).toBe(2);
    expect((await pr(reloaded4)).ownerScopeApproved).toBe(true);
  });

  it("recovers a post-accept PR hit by stale output without re-asking owner or duplicating an active/finished code review, leaving #53 untouched", async () => {
    original = globalThis.fetch;
    const f = fixture({ author: "Karatt", headSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905" });
    installFetch(f);
    const { h, outputs, statuses } = await setupHost({
      activePlugin: true,
      takeover: true,
    });
    host = h;

    // Case A: #52 hit stale-output bug while thr_52 is STILL active; #53 has no ownerActedAt
    statuses.set("thr_52_active", "active");
    statuses.set("thr_53_untouched", "idle");
    const stuck52: Item = {
      id: "owner/repo:pr:7",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "Karatt",
      title: "Name new chats from their conversation",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-26T12:51:40Z",
      fingerprint: "fp_52_stuck",
      status: "awaiting_decision",
      closed: false,
      headSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
      lastReviewedSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
      reviewVerdict: "needs_owner",
      reviewRounds: 1,
      prChecksState: "passing",
      threadId: "thr_52_active",
      ownerActedAt: "2026-12-26T18:33:22.361Z",
      handledAt: "2026-12-26T18:33:22.692Z",
      riskReasons: ["reviewNotApproved"],
    };
    const untouched53: Item = {
      ...stuck52,
      id: "owner/repo:pr:53",
      number: 53,
      title: "Remove the sidebar button",
      url: "https://github.com/owner/repo/pull/53",
      headSha: "6f948cf6451324d66adce74bc12fa61ecc5a76ca",
      lastReviewedSha: "6f948cf6451324d66adce74bc12fa61ecc5a76ca",
      threadId: "thr_53_untouched",
      ownerActedAt: undefined,
      handledAt: "2026-12-26T15:00:00.000Z",
    };
    await h.bb.storage.kv.set("item:" + stuck52.id, stuck52);
    await h.bb.storage.kv.set("item:" + untouched53.id, untouched53);

    const reloaded = await h.harness.lifecycle.reload(plugin);
    host = reloaded;
    await reloaded.harness.behavior.runService("startup").done;

    const snap = (await reloaded.harness.behavior.callRpc("list", null)) as any;
    const rec52 = snap.items.find((i: Item) => i.id === stuck52.id);
    const rec53 = snap.items.find((i: Item) => i.id === untouched53.id);
    expect(rec52.status).toBe("analysis");
    expect(rec52.ownerScopeApproved).toBe(true);
    expect(rec52.ownerScopeApprovedSha).toBe(stuck52.headSha);
    expect(rec52.reviewVerdict).toBeUndefined();
    expect(await reloaded.bb.storage.kv.get("pr-run:thr_52_active")).toMatchObject({
      phase: "review",
      itemId: stuck52.id,
      headSha: stuck52.headSha,
      turnStarted: true,
    });
    expect(calls(reloaded, "threads.send")).toHaveLength(0);
    expect(calls(reloaded, "threads.spawn")).toHaveLength(0);
    // #53 untouched
    expect(rec53.status).toBe("awaiting_decision");
    expect(rec53.ownerScopeApproved).toBeUndefined();

    // Case B: thread already finished with valid code review verdict -> consumes it without launching a second review
    statuses.set("thr_52_done", "idle");
    outputs.set(
      "thr_52_done",
      "## Blocking Findings\n- [code] src/chat.ts:10 — Missing null check.\nREPO_PULSE_VERDICT: request_changes",
    );
    const stuck52Done: Item = {
      ...stuck52,
      threadId: "thr_52_done",
      ownerActedAt: "2026-12-26T18:34:00.000Z",
      handledAt: "2026-12-26T18:34:00.400Z",
    };
    await reloaded.bb.storage.kv.set("item:" + stuck52Done.id, stuck52Done);
    const reloaded2 = await reloaded.harness.lifecycle.reload(plugin);
    host = reloaded2;
    await reloaded2.harness.behavior.runService("startup").done;
    const afterDone = await pr(reloaded2);
    expect(afterDone.ownerScopeApproved).toBe(true);
    expect(afterDone.reviewVerdict).toBe("request_changes");
    expect(afterDone.status).toBe("waiting");
    expect(calls(reloaded2, "threads.send")).toHaveLength(0);
    expect(calls(reloaded2, "threads.spawn")).toHaveLength(0);
    // Idempotent on second startup
    await reloaded2.harness.behavior.runService("startup").done;
    expect(calls(reloaded2, "threads.send")).toHaveLength(0);

    // Case C (V2): Never bind an active thread or finished output from OLD_SHA when headSha moved to NEW_SHA
    statuses.set("thr_52_moved", "active");
    const movedItem: Item = {
      ...stuck52,
      id: "owner/repo:pr:7",
      headSha: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      lastReviewedSha: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      threadId: "thr_52_moved",
      ownerActedAt: "2026-12-26T18:35:00.000Z",
      handledAt: "2026-12-26T18:35:00.200Z",
    };
    await reloaded2.bb.storage.kv.set("item:" + movedItem.id, movedItem);
    const reloaded3 = await reloaded2.harness.lifecycle.reload(plugin);
    host = reloaded3;
    await reloaded3.harness.behavior.runService("startup").done;
    const afterMoved = await pr(reloaded3);
    expect(afterMoved.status).toBe("awaiting_decision");
    expect(afterMoved.ownerScopeApproved).toBeUndefined();
    expect(await reloaded3.bb.storage.kv.get("pr-run:thr_52_moved")).toBeUndefined();

    // Case D (V2): Idle thread whose output cites a different SHA (even alongside current headSha) is NOT consumed
    statuses.set("thr_52_wrong_sha_out", "idle");
    outputs.set(
      "thr_52_wrong_sha_out",
      "Reviewed commit aaaaaaa; current head 3d26306.\n## Blocking Findings\n- [code] src/x.ts:1 — bug.\nREPO_PULSE_VERDICT: request_changes",
    );
    const wrongOutItem: Item = {
      ...stuck52,
      id: "owner/repo:pr:7",
      headSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
      lastReviewedSha: "3d26306c4619fc5663b0340fb6b8681ff0b4e905",
      threadId: "thr_52_wrong_sha_out",
      ownerActedAt: "2026-12-26T18:36:00.000Z",
      handledAt: "2026-12-26T18:36:00.200Z",
    };
    await reloaded3.bb.storage.kv.set("item:" + wrongOutItem.id, wrongOutItem);
    const reloaded4 = await reloaded3.harness.lifecycle.reload(plugin);
    host = reloaded4;
    await reloaded4.harness.behavior.runService("startup").done;
    const afterWrongOut = await pr(reloaded4);
    expect(afterWrongOut.ownerScopeApproved).toBe(true);
    // Did NOT adopt OLD_SHA request_changes verdict as current headSha's review
    expect(afterWrongOut.reviewVerdict).toBeUndefined();
    expect(afterWrongOut.status).toBe("analysis");
  });
});
