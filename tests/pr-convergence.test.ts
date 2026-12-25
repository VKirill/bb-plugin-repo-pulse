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
  shouldFixMainFailure,
} from "../src/modules/policy/index";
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
    created_at: string;
    updated_at: string;
    html_url: string;
  }>;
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
  const json = (data: unknown) =>
    new Response(JSON.stringify(data), {
      status: 200,
      headers: { "x-ratelimit-remaining": "4990" },
    });
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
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
        draft: false,
        merged: false,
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
    experimental_callHostRpc: async (call: any) =>
      call.method === "scan"
        ? { "owner/repo": "/work/repo" }
        : { path: call.input.path },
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
  return { h, idle, active, outputs };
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
    expect(prompts(h)[0]).toContain("REVIEW ROUND 1 OF 3");
    expect(prompts(h)[0]).toContain("SEVERITY POLICY");
    await idle("thr_1", "Нужны правки\nREPO_PULSE_VERDICT: request_changes");
    expect(await pr(h)).toMatchObject({ status: "waiting", reviewRounds: 1 });

    f.headSha = "sha_b";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("RE-REVIEW ROUND 2 OF 3");
    expect(prompts(h)[1]).toContain("git diff sha_a..sha_b");
    expect(prompts(h)[1]).toContain("do not move the goalposts");
    await idle("thr_1", "Ещё правки\nREPO_PULSE_VERDICT: request_changes");

    f.headSha = "sha_c";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(3);
    expect(prompts(h)[2]).toContain("FINAL AUTOMATED ROUND");
    expect(prompts(h)[2]).not.toContain("REPO_PULSE_VERDICT: request_changes when");
    await idle("thr_1", "Остались блокеры\nREPO_PULSE_VERDICT: needs_owner");
    expect(await pr(h)).toMatchObject({
      status: "awaiting_decision",
      reviewRounds: 3,
    });

    f.headSha = "sha_d";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(3);
    const current = await pr(h);
    expect(current.status).toBe("awaiting_decision");
    expect(current.riskReasons).toContain("reviewRoundLimit");
  });

  it("seeds the round count from change requests the owner already posted", async () => {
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
    const { h } = await setupHost();
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(0);
    expect(await pr(h)).toMatchObject({
      status: "awaiting_decision",
      reviewRounds: 3,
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
    expect(prompts(h)[0]).toContain("waiting for maintainer approval");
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
      "never choose needs_owner because checks are awaiting approval",
    );
    expect(prompt).toContain("ESCALATION POLICY");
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
  it("finishes a clean large external PR itself when verdict and result precede trailing AI Factory gate blocks", async () => {
    begin();
    installFetch(fixture({ files: largeFiles }));
    const { h, idle } = await setupHost({ takeover: true });
    host = h;
    const infoSpy = vi.spyOn(h.bb.log, "info");
    const warnSpy = vi.spyOn(h.bb.log, "warn");

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)[0]).toContain("MAINTAINER TAKEOVER IS ENABLED");
    expect(prompts(h)[0]).toContain("No external writes are permitted");
    await idle(
      "thr_1",
      gateResultText("Чисто\nREPO_PULSE_VERDICT: approve_auto"),
    );

    expect(prompts(h)).toHaveLength(2);
    expect(calls(h, "threads.send")[0].threadId).toBe("thr_1");
    const takeover = prompts(h)[1];
    expect(takeover).toContain("REPO PULSE — MAINTAINER FIX STAGE");
    expect(takeover).toContain("test-bench https://github.com/owner/repo.git");
    expect(takeover).toContain(
      "First inspect gh pr view 7 --repo owner/repo --json isCrossRepository,headRepositoryOwner,headRepository,headRefName,headRefOid",
    );
    expect(takeover).toContain(
      "Pass the actual repository URL that holds the verified <final-head-sha>",
    );
    expect(takeover).toContain("single-branch local mirror");
    expect(takeover).toContain(
      "infrastructure/transport/clone/checkout/Filename too long failures",
    );
    expect(takeover).toContain("never ship changes from an external author to .github/workflows/");
    expect(takeover).toContain("Do not merge, approve, dismiss reviews, tag or release");
    expect(takeover).toContain("REPO_PULSE_RESULT: ready");
    expect(takeover).toContain("OWNER AUTHORIZATION:");
    expect(takeover).toContain("MARKETPLACE IS OFF-LIMITS");
    expect(takeover).toContain("never open a replacement PR for a same-repository branch");
    expect(takeover).not.toContain("sync get-bb/marketplace");
    expect(takeover).toContain("do them yourself instead of asking the owner");
    expect(takeover).toContain(MAINTAINER_CONTRACT_HEADER);
    expect(takeover).not.toContain(STAGE_ONE_HEADER);
    expect(takeover).not.toContain(STAGE_ONE_ANALYSIS_RULE);
    expect(takeover).not.toContain(STAGE_TWO_HEADER);
    expect(takeover).toContain(GATE_ORDERING_RULE);
    expect(takeover).toContain("with nothing after the gate fence");
    expect(await pr(h)).toMatchObject({ status: "implementing" });

    const infoAfterReview = spyMessages(infoSpy);
    expect(
      infoAfterReview.some(
        (message) =>
          message.startsWith("[dispatch] PR review finished:") &&
          message.includes("verdict=approve_auto") &&
          message.includes("lane=yellow_lane") &&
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
    const f = fixture({ files: largeFiles });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(calls(h, "threads.spawn")[0]).toMatchObject({ providerId: "codex" });
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");

    const spawns = calls(h, "threads.spawn");
    expect(spawns).toHaveLength(2);
    expect(spawns[1]).toMatchObject({
      providerId: "devin",
      model: "swe-2-1-medium",
      title: "Repo Pulse fix: owner/repo #7",
    });
    expect(prompts(h)[1]).toContain("REPO PULSE — MAINTAINER FIX STAGE");
    expect(prompts(h)[1]).toContain("bb thread output thr_1");
    expect(prompts(h)[1]).toContain("maintainer round 1 of 3");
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
      "MAINTAINER FIX VERIFICATION: the commits after sha_a",
    );

    await idle("thr_1", "Правки верны\nREPO_PULSE_VERDICT: approve_auto");
    const merge = calls(h, "threads.send").at(-1);
    expect(merge.threadId).toBe("thr_2");
    const mergePrompt = String(merge.input[0].text);
    expect(mergePrompt).toContain("REPO PULSE — MAINTAINER MERGE STAGE");
    expect(mergePrompt).toContain("--match-head-commit sha_b");
    expect(mergePrompt).toContain("never approve fork runs that would execute on self-hosted runners");

    await idle("thr_2", "Слито и выпущено\nREPO_PULSE_RESULT: done");
    expect(await pr(h)).toMatchObject({ status: "done", takeoverPending: false });
  });

  it("sends reviewer findings and merge-stage defects back to the fixer, then stops at the round limit", async () => {
    begin();
    const f = fixture({ files: largeFiles });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    // Unchanged head the reviewer already approved: merge right away on ready.
    await idle("thr_2", "Ничего не нужно\nREPO_PULSE_RESULT: ready");
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain(
      "REPO PULSE — MAINTAINER MERGE STAGE",
    );
    await idle("thr_2", "Тест падает на Windows\nREPO_PULSE_RESULT: needs_fix");
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain(
      "maintainer round 2 of 3",
    );
    f.headSha = "sha_b";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");

    await idle("thr_1", "Новая ошибка\nREPO_PULSE_VERDICT: request_changes");
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain(
      "maintainer round 3 of 3",
    );
    f.headSha = "sha_c";
    await idle("thr_2", "Исправил\nREPO_PULSE_RESULT: ready");

    const sent = calls(h, "threads.send").length;
    await idle("thr_1", "Опять ошибка\nREPO_PULSE_VERDICT: request_changes");
    expect(calls(h, "threads.send")).toHaveLength(sent);
    const current = await pr(h);
    expect(current.status).toBe("awaiting_decision");
    expect(current.riskReasons).toContain("takeoverRoundLimit");
  });

  it("warns when a takeover gate block has no matching REPO_PULSE_RESULT", async () => {
    begin();
    installFetch(
      fixture({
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
    expect(prompts(h)[0]).toContain("REPO PULSE — MAINTAINER FIX STAGE");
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

  it("fixes blocking findings itself and never sends them back to the author", async () => {
    begin();
    installFetch(fixture());
    const { h, idle } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Есть блокеры\nREPO_PULSE_VERDICT: request_changes");
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("the review found blocking defects");
    expect(await pr(h)).toMatchObject({ status: "implementing" });

    await idle("thr_1", "Не смог безопасно исправить удаление");
    const current = await pr(h);
    expect(current.status).toBe("awaiting_decision");
    expect(current.riskReasons).toContain("takeoverBlocked");
  });

  it("keeps prRun alive across an intermediate idle (worktree switch) and completes when ready arrives", async () => {
    begin();
    const f = fixture({ files: largeFiles });
    installFetch(f);
    const { h, idle, active } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    expect(prompts(h)[1]).toContain("do not call update_environment_directory");

    // Intermediate turn ends (e.g. agent switched worktree via update_environment_directory).
    await idle("thr_2", "Переключаюсь в worktree для проверки.");
    expect(await pr(h)).toMatchObject({ status: "awaiting_decision" });
    expect((await pr(h)).riskReasons).toContain("takeoverBlocked");

    // BB automatically starts the next turn in the worktree, then finishes with ready.
    await active("thr_2");
    expect(await pr(h)).toMatchObject({ status: "implementing" });
    expect((await pr(h)).riskReasons ?? []).not.toContain("takeoverBlocked");

    // Already-approved unchanged head merges immediately on ready.
    await idle("thr_2", "Все проверки прошли\nREPO_PULSE_RESULT: ready");
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      takeoverPending: true,
    });
    expect((await pr(h)).riskReasons ?? []).not.toContain("takeoverBlocked");
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain(
      "REPO PULSE — MAINTAINER MERGE STAGE",
    );
  });

  it("recovers an unfinished prRun via reconcile() when final ready output exists on disk", async () => {
    begin();
    const f = fixture({ files: largeFiles });
    installFetch(f);
    const { h, idle, outputs } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
    await idle("thr_2", "Промежуточный ход без маркера.");
    expect((await pr(h)).status).toBe("awaiting_decision");

    // Simulate final turn finishing while a live event was missed.
    outputs.set("thr_2", "Готово после перезапуска\nREPO_PULSE_RESULT: ready");
    await h.harness.behavior.callRpc("list", null);
    expect(await pr(h)).toMatchObject({
      status: "implementing",
      takeoverPending: true,
    });
    expect(String(calls(h, "threads.send").at(-1).input[0].text)).toContain(
      "REPO PULSE — MAINTAINER MERGE STAGE",
    );
  });

  it("spawns a fresh thread when configured provider changes and passes updated model/reasoning on same-provider sends", async () => {
    begin();
    const f = fixture({ files: largeFiles });
    installFetch(f);
    const { h, idle } = await setupHost({ takeover: true, fixer: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    await idle("thr_1", "Чисто\nREPO_PULSE_VERDICT: approve_auto");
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

    // Reviewer approves -> merge dispatches on NEW provider (fresh thread, not old devin thr_2).
    await idle("thr_1", "Правки верны\nREPO_PULSE_VERDICT: approve_auto");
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

  it("fixes failing checks itself instead of asking the author", async () => {
    begin();
    installFetch(
      fixture({
        checks: [
          { name: "test (ubuntu)", status: "completed", conclusion: "success" },
          { name: "test (windows)", status: "completed", conclusion: "failure" },
          { name: "test (macos)", status: "completed", conclusion: "success" },
        ],
      }),
    );
    const { h } = await setupHost({ takeover: true });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("REPO PULSE — MAINTAINER FIX STAGE");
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

  it("resumes a PR parked for the author before takeover existed, once per head SHA", async () => {
    begin();
    installFetch(
      fixture({
        comments: [
          {
            id: 9,
            user: { login: "external-contributor", type: "User" },
            created_at: "2026-10-17T00:00:00Z",
            updated_at: "2026-10-17T00:00:00Z",
            html_url: "https://github.com/owner/repo/pull/7#issuecomment-9",
          },
        ],
      }),
    );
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
          allowUntrustedGreenLane: true,
        },
      }),
    );
    await h.harness.behavior.callRpc("refresh", null);
    const after = prompts(h);
    expect(after).toHaveLength(before + 1);
    expect(after.at(-1)).toContain("REPO PULSE — MAINTAINER FIX STAGE");
    expect(after.at(-1)).toContain("merge the current base branch into the PR head");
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
    expect(autopilotPrompt).toContain("REPO PULSE — ISSUE AUTOPILOT STAGE");
    expect(autopilotPrompt).toContain("Fixes #<number>");
    expect(autopilotPrompt).not.toContain("AUTOMATIC MODE: Only investigate");
    expect(autopilotPrompt).toContain("this message IS the owner's explicit stage 2 decision");
    expect(autopilotPrompt).toContain("reuse an existing open PR for the same issue");
    expect(autopilotPrompt).toContain(
      "test-bench https://github.com/owner/repo.git <pr-head-sha> --json",
    );
    expect(autopilotPrompt).toContain("infrastructure-versus-defect distinction");
    expect(autopilotPrompt).toContain(
      "infrastructure/transport/clone/checkout/Filename too long failures",
    );
    expect(autopilotPrompt).toContain(MAINTAINER_CONTRACT_HEADER);
    expect(autopilotPrompt).not.toContain(STAGE_ONE_HEADER);
    expect(autopilotPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
    expect(autopilotPrompt).not.toContain(STAGE_TWO_HEADER);
    expect(autopilotPrompt).toContain(GATE_ORDERING_RULE);
    expect(autopilotPrompt).toContain("with nothing after the gate fence");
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

  it("keeps only the latest failing run and fixes it once through a separate PR when opted in", async () => {
    begin();
    const f = fixture({ open: false, mainRuns: [run(1, "main_a")] });
    installFetch(f);
    const { h, idle } = await setupHost({
      activePlugin: true,
      autoFixMainFailures: true,
    });
    host = h;

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);
    expect(prompts(h)[0]).toContain("REPO PULSE — MAIN BRANCH FIX STAGE");
    expect(prompts(h)[0]).toContain("repo-pulse/fix-main-main_a");
    expect(prompts(h)[0]).toContain("never push to the default branch");
    expect(prompts(h)[0]).toContain(MAINTAINER_CONTRACT_HEADER);
    expect(prompts(h)[0]).not.toContain(STAGE_ONE_HEADER);
    expect(prompts(h)[0]).not.toContain(STAGE_ONE_ANALYSIS_RULE);
    expect(prompts(h)[0]).not.toContain(STAGE_TWO_HEADER);
    expect(prompts(h)[0]).toContain(GATE_ORDERING_RULE);
    expect(calls(h, "threads.spawn")[0].title).toBe(
      "Repo Pulse CI fix: owner/repo main_a",
    );
    await idle("thr_1", "Открыл PR #8\nREPO_PULSE_RESULT: done");
    const ci = (all: Item[]) => all.filter((entry) => entry.kind === "ci");
    expect(ci(await items(h))[0]).toMatchObject({
      status: "waiting",
      lastFixSha: "main_a",
    });

    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts(h)).toHaveLength(1);

    f.mainRuns = [run(2, "main_b")];
    await h.harness.behavior.callRpc("refresh", null);
    const open = ci(await items(h)).filter((entry) => !entry.closed);
    expect(open.map((entry) => entry.number)).toEqual([2]);
    expect(prompts(h)).toHaveLength(2);
    expect(prompts(h)[1]).toContain("repo-pulse/fix-main-main_b");

    await idle("thr_1", "Открыл PR #9\nREPO_PULSE_RESULT: done");
    f.mainRuns = [run(3, "main_c", "success")];
    await h.harness.behavior.callRpc("refresh", null);
    expect(ci(await items(h)).every((entry) => entry.closed)).toBe(true);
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
    expect(
      shouldFixMainFailure(
        { kind: "ci", headSha: "s", status: "new" },
        policy,
      ),
    ).toBe(false);
    expect(
      shouldFixMainFailure(
        { kind: "ci", headSha: "s", lastFixSha: "s", status: "new" },
        { ...policy, autoFixMainFailures: true },
      ),
    ).toBe(false);
    expect(
      shouldFixMainFailure(
        { kind: "ci", headSha: "s", status: "new" },
        { ...policy, autoFixMainFailures: true },
      ),
    ).toBe(true);
  });

  it("vetoes takeover for drafts, marketplace, disabled merging, moved heads, untrusted authors and protected paths", () => {
    const policy = configSchema.parse({}).prAutomation;
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: ["diffTooLarge"] },
        policy,
      ),
    ).toBe("cleanReviewBlockedByPolicy");
    for (const veto of [
      "draftPr",
      "marketplacePr",
      "autoMergeDisabled",
      "headShaChanged",
      "untrustedAuthor",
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
    expect(prompt).toContain("REVIEW ROUND 1 OF 3");
    expect(prompt).not.toContain("git diff sha_1..");
  });
});
