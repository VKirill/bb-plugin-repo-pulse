import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
  type FakePluginHost,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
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
  merged?: boolean;
  mergedAt?: string;
  mergeCommitSha?: string;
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
  globalThis.fetch = async (input) => {
    const url = new URL(String(input));
    const path = url.pathname;
    requests.push(path + url.search);
    const user = { login: fixture.author, type: "User" };
    const htmlUrl = "https://github.com/owner/repo/pull/7";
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
        draft: false,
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
    if (
      path === "/repos/owner/repo/issues/7/comments" ||
      path === "/repos/owner/repo/pulls/7/reviews" ||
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
  const h = createFakePluginHost({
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
  it("fetches bounded failing-check logs, sends feedback, and dedupes the same head SHA", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      const requests = installGithubFetch(
        greenFixture({
          headSha: "sha_fail_1",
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
          log: `install ok\nerror: windows assertion failed\n${"x".repeat(5000)}\nBearer abcdef1234567890`,
        }),
      );
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const prompt = JSON.stringify(spawnInputs(h)[0]);
      expect(prompt).toContain("REPO PULSE — PR FAILURE FEEDBACK STAGE");
      expect(prompt).toContain(MAINTAINER_CONTRACT_HEADER);
      expect(prompt).not.toContain(STAGE_ONE_HEADER);
      expect(prompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(prompt).not.toContain(STAGE_TWO_HEADER);
      expect(prompt).toContain("test (windows)");
      expect(prompt).toContain("windows assertion failed");
      expect(prompt).toContain("[redacted-token]");
      expect(prompt).not.toContain("abcdef1234567890");
      const promptText = spawnInputs(h)[0].prompt as string;
      const longestExcerptRun = Math.max(
        0,
        ...(promptText.match(/x+/g) ?? []).map((run) => run.length),
      );
      expect(longestExcerptRun).toBeLessThan(4000);
      expect(rpcInputs(h, "group_create")).toEqual([
        {
          projectId: "project",
          folderId: "folder",
          hostId: "host",
          name: "PR",
        },
      ]);
      expect(rpcInputs(h, "thread_place")).toContainEqual({
        threadId: "thr_root",
        projectId: "project",
        folderId: "grp_pr",
      });
      expect(
        requests.some((path) =>
          path.startsWith("/repos/owner/repo/check-runs/123/annotations"),
        ),
      ).toBe(true);
      expect(requests).toContain("/repos/owner/repo/actions/jobs/777/logs");
      expect(await item(h)).toMatchObject({
        status: "implementing",
        headSha: "sha_fail_1",
        prGroupId: "grp_pr",
      });

      await emitIdle(h, "Feedback posted\nREPO_PULSE_RESULT: feedback_sent");
      expect(await item(h)).toMatchObject({
        status: "waiting",
        lastFeedbackSha: "sha_fail_1",
      });

      const spawns = spawnInputs(h).length;
      const sends = sendInputs(h).length;
      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(spawns);
      expect(sendInputs(h)).toHaveLength(sends);
      expect(await item(h)).toMatchObject({
        status: "waiting",
        lastFeedbackSha: "sha_fail_1",
      });
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("reviews a green low-risk PR and continues the same thread into green-lane merge", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(greenFixture());
      h = await setupAutomationHost();
      const infoSpy = vi.spyOn(h.bb.log, "info");
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const reviewPrompt = String(spawnInputs(h)[0].prompt);
      expect(reviewPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(reviewPrompt).toContain("/aif-review");
      expect(reviewPrompt).toContain("/aif-security-checklist");
      expect(reviewPrompt).toContain(MAINTAINER_CONTRACT_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(reviewPrompt).not.toContain(STAGE_TWO_HEADER);
      expect(reviewPrompt).toContain(GATE_ORDERING_RULE);
      expect(reviewPrompt).toContain("with nothing after the gate fence");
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
      expect(spawnInputs(h)).toHaveLength(1);
      expect(sendInputs(h)).toHaveLength(1);
      const mergePrompt = String(sendInputs(h)[0].input[0].text);
      expect(mergePrompt).toContain("REPO PULSE — GREEN-LANE MERGE STAGE");
      expect(mergePrompt).toContain(
        "test-bench https://github.com/owner/repo.git sha_green_1 --json",
      );
      expect(mergePrompt).toContain(
        "First inspect gh pr view 7 --repo owner/repo --json isCrossRepository,headRepositoryOwner,headRepository,headRefName,headRefOid",
      );
      expect(mergePrompt).toContain(
        "Pass the actual repository URL that holds the verified <final-head-sha>",
      );
      expect(mergePrompt).toContain("single-branch local mirror");
      expect(mergePrompt).toContain(
        "post author feedback_sent ONLY for PR code/build/test/bundle/startup failures",
      );
      expect(mergePrompt).toContain(
        "infrastructure/transport/clone/checkout/Filename too long failures",
      );
      expect(mergePrompt).toContain(
        "gh pr merge 7 --repo owner/repo --squash --auto --match-head-commit sha_green_1",
      );
      expect(mergePrompt).toContain(MAINTAINER_CONTRACT_HEADER);
      expect(mergePrompt).not.toContain(STAGE_ONE_HEADER);
      expect(mergePrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(mergePrompt).not.toContain(STAGE_TWO_HEADER);
      expect(mergePrompt).toContain(GATE_ORDERING_RULE);
      expect(sendInputs(h)[0].threadId).toBe("thr_root");

      await emitIdle(h, "Слито\nREPO_PULSE_RESULT: done");
      expect(await item(h)).toMatchObject({
        status: "done",
        riskLane: "green_lane",
        reviewVerdict: "approve_auto",
        lastReviewedSha: "sha_green_1",
      });
      const logMessages = [
        ...spyMessages(infoSpy),
        ...spyMessages(warnSpy),
      ];
      expect(
        logMessages.some(
          (message) =>
            message.startsWith("[dispatch] PR review finished:") &&
            message.includes("verdict=approve_auto") &&
            message.includes("lane=green_lane") &&
            message.includes("hasGateBlock=false"),
        ),
      ).toBe(true);
      expect(
        logMessages.some(
          (message) =>
            message.startsWith("[dispatch] Green-lane merge finished:") &&
            message.includes("hasGateBlock=false"),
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
      installGithubFetch(greenFixture());
      h = await setupAutomationHost({
        prompt:
          "CUSTOM OWNER CONTRACT for {{repo}}: preserve this exact owner instruction.",
      });
      const infoSpy = vi.spyOn(h.bb.log, "info");
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const reviewPrompt = String(spawnInputs(h)[0].prompt);
      expect(reviewPrompt).toContain(
        "CUSTOM OWNER CONTRACT for owner/repo: preserve this exact owner instruction.",
      );
      expect(reviewPrompt).not.toContain(STAGE_ONE_HEADER);
      expect(reviewPrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(reviewPrompt).not.toContain(STAGE_TWO_HEADER);

      await emitIdle(
        h,
        gateResultText("Ревью чистое\nREPO_PULSE_VERDICT: approve_auto"),
      );
      expect(sendInputs(h)).toHaveLength(1);
      const mergePrompt = String(sendInputs(h)[0].input[0].text);
      expect(mergePrompt).toContain(
        "CUSTOM OWNER CONTRACT for owner/repo: preserve this exact owner instruction.",
      );
      expect(mergePrompt).not.toContain(STAGE_ONE_HEADER);
      expect(mergePrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(mergePrompt).not.toContain(STAGE_TWO_HEADER);

      const infoMessages = spyMessages(infoSpy);
      const phaseLogs = infoMessages.filter((message) =>
        message.includes("Phase dispatched"),
      );
      for (const phase of ["review", "green_lane_merge"])
        expect(
          phaseLogs.some(
            (message) =>
              message.startsWith("[dispatch]") &&
              message.includes(`phase=${phase}`) &&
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

  it("reports a green-lane test-bench failure back instead of marking the PR done", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(greenFixture());
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Ревью чистое\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);

      await emitIdle(
        h,
        "test-bench failed; feedback posted\nREPO_PULSE_RESULT: feedback_sent",
      );
      const current = await item(h);
      expect(current).toMatchObject({
        status: "waiting",
        lastFeedbackSha: "sha_green_1",
      });
      expect(current.status).not.toBe("done");
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it.each([
    {
      name: "protected path",
      fixture: greenFixture({
        files: [
          {
            filename: ".github/workflows/ci.yml",
            additions: 4,
            deletions: 1,
          },
        ],
      }),
      reason: "protectedPath:.github/workflows/ci.yml",
    },
    {
      name: "external author",
      fixture: greenFixture({ author: "outside-contributor" }),
      reason: "untrustedAuthor",
    },
  ])(
    "stops a yellow-lane PR at owner decision for $name",
    async ({ fixture, reason }) => {
      const original = globalThis.fetch;
      let h: FakePluginHost | undefined;
      try {
        installGithubFetch(fixture);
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
          riskLane: "yellow_lane",
          reviewVerdict: "approve_auto",
        });
        expect(current.riskReasons).toContain(reason);
        expect(JSON.stringify(sendInputs(h))).not.toContain(
          "REPO PULSE — GREEN-LANE MERGE STAGE",
        );
      } finally {
        globalThis.fetch = original;
        if (h) await h.harness.lifecycle.dispose();
      }
    },
  );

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
        riskLane: "yellow_lane",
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
        riskLane: "yellow_lane",
        reviewVerdict: "approve_auto",
        lastReviewedSha: "sha_green_1",
      });
      expect(current.riskReasons).toContain("headShaChanged");
      expect(
        [...warnSpy.mock.calls, ...reloadWarnSpy.mock.calls].some((args) =>
          String(args[0]).includes("Blocked green-lane merge"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("logs a warning and falls back to failedCheckNames when check-runs fetch fails during feedback dispatch", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      let checkRunsCalls = 0;
      const baseFixture = greenFixture({
        headSha: "sha_fail_fallback",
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
      const baseFetch = globalThis.fetch;
      globalThis.fetch = async (input, init) => {
        const url = new URL(String(input));
        if (
          url.pathname ===
            "/repos/owner/repo/commits/sha_fail_fallback/check-runs" &&
          ++checkRunsCalls >= 2
        )
          return new Response("server error", { status: 500 });
        return baseFetch(input, init);
      };
      h = await setupAutomationHost();
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      const prompt = JSON.stringify(spawnInputs(h)[0]);
      expect(prompt).toContain("REPO PULSE — PR FAILURE FEEDBACK STAGE");
      expect(prompt).toContain(MAINTAINER_CONTRACT_HEADER);
      expect(prompt).not.toContain(STAGE_ONE_HEADER);
      expect(prompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(prompt).not.toContain(STAGE_TWO_HEADER);
      expect(prompt).toContain("test (windows)");
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0]).includes("Failed to fetch check-runs"),
        ),
      ).toBe(true);
      expect(
        warnSpy.mock.calls.some((args) =>
          String(args[0]).includes("Failed to collect failed check excerpt"),
        ),
      ).toBe(true);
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
        riskLane: "yellow_lane",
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
      h = await setupAutomationHost();

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Ревью готово\nREPO_PULSE_VERDICT: approve_auto");
      expect((await item(h)).status).toBe("awaiting_decision");

      fixture.state = "closed";
      fixture.merged = true;
      fixture.mergedAt = "2026-12-03T01:00:00Z";
      fixture.mergeCommitSha = "merge_commit_abc1234";
      await h.harness.behavior.callRpc("refresh", null);

      expect(sendInputs(h)).toHaveLength(1);
      const releasePrompt = String(sendInputs(h)[0].input[0].text);
      expect(releasePrompt).toContain("REPO PULSE — POST-MERGE RELEASE STAGE");
      expect(releasePrompt).toContain("merge_commit_abc1234");
      expect(releasePrompt).toContain("chore(release): vX.Y.Z");
      expect(releasePrompt).toContain("bb plugin update");
      expect(releasePrompt).toContain(
        "Run test-bench https://github.com/owner/repo.git vX.Y.Z --json",
      );
      expect(releasePrompt).toContain(MAINTAINER_CONTRACT_HEADER);
      expect(releasePrompt).not.toContain(STAGE_ONE_HEADER);
      expect(releasePrompt).not.toContain(STAGE_ONE_ANALYSIS_RULE);
      expect(releasePrompt).not.toContain(STAGE_TWO_HEADER);
      expect(releasePrompt).toContain(GATE_ORDERING_RULE);
      expect(releasePrompt).toContain("with nothing after the gate fence");
      expect((await item(h)).status).toBe("implementing");

      await emitIdle(h, "Выпущен релиз v0.2.2\nREPO_PULSE_RESULT: done");
      expect(await item(h)).toMatchObject({
        status: "done",
        closed: true,
        mergeCommitSha: "merge_commit_abc1234",
        releasedMergeSha: "merge_commit_abc1234",
      });

      await h.harness.behavior.callRpc("refresh", null);
      expect(sendInputs(h)).toHaveLength(1);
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
        expect(reviewPrompt).not.toContain("MAINTAINER TAKEOVER IS ENABLED");
        expect(reviewPrompt).toContain(
          "If the verdict is request_changes, also post ONE polite, actionable English GitHub review/comment",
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
        expect(current.riskReasons).toContain("untrustedAuthor");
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

  it("never enters maintainer_takeover or maintainer_merge for untrustedAuthor when allowUntrustedGreenLane is false", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(
        greenFixture({
          headSha: "sha_ext_untrusted",
          author: "outside-contributor",
        }),
      );
      h = await setupAutomationHost({
        prAutomation: {
          maintainerTakeover: true,
          allowUntrustedGreenLane: false,
        },
      });
      const warnSpy = vi.spyOn(h.bb.log, "warn");

      await h.harness.behavior.callRpc("refresh", null);
      expect(spawnInputs(h)).toHaveLength(1);
      expect(String(spawnInputs(h)[0].prompt)).not.toContain(
        "MAINTAINER TAKEOVER IS ENABLED",
      );

      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(0);
      expect(spawnInputs(h)).toHaveLength(1);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        reviewVerdict: "approve_auto",
      });
      expect(current.riskReasons).toContain("untrustedAuthor");
      expect(
        spyMessages(warnSpy).some(
          (message) =>
            message.startsWith("[dispatch]") &&
            message.includes("vetoReason=untrustedAuthor"),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("refuses to dispatch maintainer_merge when a protected path is present on a pending takeover PR", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      installGithubFetch(
        greenFixture({
          headSha: "sha_pending_merge",
          author: "owner",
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
            message.startsWith("[dispatch] Maintainer merge vetoed:") &&
            message.includes(
              "vetoReason=protectedPath:.github/workflows/ci.yml",
            ),
        ),
      ).toBe(true);
    } finally {
      globalThis.fetch = original;
      if (h) await h.harness.lifecycle.dispose();
    }
  });

  it("immediately dispatches verifier review or maintainer_merge after ready without waiting for refresh", async () => {
    const original = globalThis.fetch;
    let h: FakePluginHost | undefined;
    try {
      // Case 1: fixer pushes a new commit sha_fixed_2 with passing checks -> immediate verifier review.
      const fixture1 = greenFixture({
        headSha: "sha_orig_1",
        author: "owner",
        files: [{ filename: "src/large.ts", additions: 400, deletions: 10 }],
      });
      installGithubFetch(fixture1);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);
      expect(String(sendInputs(h)[0].input[0].text)).toContain(
        "REPO PULSE — MAINTAINER FIX STAGE",
      );

      fixture1.headSha = "sha_fixed_2";
      await emitIdle(h, "Pushed fix\nREPO_PULSE_RESULT: ready");

      // Verifier review dispatched immediately WITHOUT calling refresh().
      expect(sendInputs(h)).toHaveLength(2);
      const verifyPrompt = String(sendInputs(h)[1].input[0].text);
      expect(verifyPrompt).toContain("REPO PULSE — PR REVIEW STAGE");
      expect(verifyPrompt).toContain("sha_fixed_2");
      expect(verifyPrompt).toContain(
        "MAINTAINER FIX VERIFICATION: the commits after sha_orig_1",
      );
      expect(await item(h)).toMatchObject({
        status: "analysis",
        headSha: "sha_fixed_2",
        takeoverPending: true,
      });

      await h.harness.lifecycle.dispose();
      h = undefined;

      // Case 2: head unchanged and already approve_auto with passing checks -> immediate maintainer_merge.
      const fixture2 = greenFixture({
        headSha: "sha_unchanged_1",
        author: "owner",
        files: [{ filename: "src/large.ts", additions: 400, deletions: 10 }],
      });
      installGithubFetch(fixture2);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      expect(sendInputs(h)).toHaveLength(1);

      await emitIdle(h, "No changes needed\nREPO_PULSE_RESULT: ready");
      expect(sendInputs(h)).toHaveLength(2);
      const mergePrompt = String(sendInputs(h)[1].input[0].text);
      expect(mergePrompt).toContain("REPO PULSE — MAINTAINER MERGE STAGE");
      expect(mergePrompt).toContain("--match-head-commit sha_unchanged_1");
      expect(await item(h)).toMatchObject({
        status: "implementing",
        headSha: "sha_unchanged_1",
        takeoverPending: true,
      });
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
        files: [{ filename: "src/large.ts", additions: 400, deletions: 10 }],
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
      await emitIdle(h, "No changes needed\nREPO_PULSE_RESULT: ready");
      expect(String(sendInputs(h).at(-1).input[0].text)).toContain(
        "REPO PULSE — MAINTAINER MERGE STAGE",
      );

      // PR was merged and released v0.24.0 on GitHub, then the provider crashed with 404.
      fixture.state = "closed";
      fixture.merged = true;
      fixture.mergedAt = "2026-12-25T10:00:00Z";
      fixture.mergeCommitSha = "sha_merged_46";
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
        files: [{ filename: "src/large.ts", additions: 400, deletions: 10 }],
      });
      installGithubFetch(fixture);
      h = await setupAutomationHost({
        prAutomation: { maintainerTakeover: true },
      });
      const warnSpy = vi.spyOn(h.bb.log, "warn");
      const errorSpy = vi.spyOn(h.bb.log, "error");

      await h.harness.behavior.callRpc("refresh", null);
      await emitIdle(h, "Clean review\nREPO_PULSE_VERDICT: approve_auto");
      await emitIdle(h, "Ready\nREPO_PULSE_RESULT: ready");
      expect(sendInputs(h)).toHaveLength(2);
      expect(String(sendInputs(h)[1].input[0].text)).toContain(
        "REPO PULSE — MAINTAINER MERGE STAGE",
      );

      // Failure #1 -> automatic retry attempt 1/2.
      await emitIdle(
        h,
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      );
      expect(sendInputs(h)).toHaveLength(3);
      expect(String(sendInputs(h)[2].input[0].text)).toContain(
        "REPO PULSE — MAINTAINER MERGE STAGE",
      );
      expect((await item(h)).status).toBe("implementing");

      // Failure #2 -> automatic retry attempt 2/2.
      (h as any).markThreadIdle("thr_root");
      await h.harness.behavior.emitThreadEvent("thread.failed", {
        thread: makeThreadResponse({ id: "thr_root", status: "failed" }),
        lastAssistantText: "provider crashed",
      });
      expect(sendInputs(h)).toHaveLength(4);
      expect(String(sendInputs(h)[3].input[0].text)).toContain(
        "REPO PULSE — MAINTAINER MERGE STAGE",
      );
      expect((await item(h)).status).toBe("implementing");

      // Failure #3 -> retry cap exhausted, stops cleanly in awaiting_decision.
      await emitIdle(
        h,
        "\n⚠ NOT_FOUND (code 404): Requested entity was not found.\n",
      );
      expect(sendInputs(h)).toHaveLength(4);
      const current = await item(h);
      expect(current).toMatchObject({
        status: "awaiting_decision",
        riskLane: "yellow_lane",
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
        "MAINTAINER FIX VERIFICATION: the commits after sha_pause_orig_1",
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
});
