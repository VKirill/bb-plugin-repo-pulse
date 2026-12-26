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
  createReviewFindingId,
  describeProtectedPathsRisk,
  evaluateReviewGate,
  isHollowRecommendationReason,
  isQualityOwnerSummary,
  parseOwnerSummary,
  parseStructuredReviewOutput,
  parseTranslatedRejectReply,
  prReviewPrompt,
} from "../src/modules/review/index";
import { configSchema } from "../src/modules/settings/index";

describe("AI Factory structured review contract & closure-first gate", () => {
  it("computes deterministic 12-hex finding IDs normalized for case and whitespace", () => {
    const a = createReviewFindingId("code", "src/a.ts:10  —  Missing  null check");
    const b = createReviewFindingId("code", "SRC/A.TS:10 — missing null check");
    const c = createReviewFindingId("security", "src/a.ts:10 — Missing null check");
    expect(a).toMatch(/^[0-9a-f]{12}$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it("parses structured sections while ignoring fenced code blocks and aif-gate-result", () => {
    const text = [
      "```markdown",
      "## Blocking Findings",
      "- [code] Example inside code fence must be ignored",
      "```",
      "",
      "## Blocking Findings",
      "- [code] src/a.ts:12 — Unhandled rejected promise crashes worker.",
      "- [security] src/b.ts:44 — Path traversal in file loader.",
      "",
      "## Advisories",
      "- Consider renaming helper.",
      "",
      "REPO_PULSE_VERDICT: request_changes",
      "```aif-gate-result",
      '{"gate":"review","status":"fail","blocking":true}',
      "```",
    ].join("\n");

    const parsed = parseStructuredReviewOutput(text);
    expect(parsed.mode).toBe("structured");
    expect(parsed.blockingFindings).toHaveLength(2);
    expect(parsed.blockingFindings[0]?.source).toBe("code");
    expect(parsed.blockingFindings[1]?.source).toBe("security");
    expect(parsed.advisories).toEqual(["Consider renaming helper."]);
  });

  it("blocks false approval when structured blockers remain open", () => {
    const gate = evaluateReviewGate({
      text: [
        "## Blocking Findings",
        "- [code] src/x.ts:5 — Off-by-one error drops last record.",
        "REPO_PULSE_VERDICT: approve_auto",
      ].join("\n"),
      verdict: "approve_auto",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });

    expect(gate.parserMode).toBe("structured");
    expect(gate.verdict).toBe("request_changes");
    expect(gate.openCount).toBe(1);
    expect(gate.findings[0]?.introducedSha).toBe("sha_1");
  });

  it("enforces closure_first on round 2: downgrades unrelated [code] nitpicks and approves once prior blockers are closed", () => {
    const round1 = evaluateReviewGate({
      text: [
        "## Blocking Findings",
        "- [code] src/a.ts:12 — Null pointer when input is empty.",
        "- [security] src/b.ts:8 — Missing path sanitization.",
      ].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });
    expect(round1.openCount).toBe(2);
    const [f1, f2] = round1.findings;

    const round2 = evaluateReviewGate({
      text: [
        "## Previous Findings",
        `- [${f1.id}] resolved | Added guard and unit test in src/a.ts:12.`,
        `- [${f2.id}] resolved | Validated path segment in src/b.ts:8.`,
        "",
        "## Blocking Findings",
        "- [code] Consider extracting a smaller helper function.",
        "",
        "## Advisories",
        "- Nice test coverage.",
      ].join("\n"),
      verdict: "approve_auto",
      strategy: "closure_first",
      round: 2,
      maxRounds: 3,
      headSha: "sha_2",
      previousFindings: round1.findings,
    });

    expect(round2.effectiveRoundMode).toBe("closure_first");
    expect(round2.verdict).toBe("approve_auto");
    expect(round2.openCount).toBe(0);
    expect(round2.resolvedCount).toBe(2);
    expect(round2.downgradedToAdvisories).toBe(1);
    expect(round2.findings.every((f) => f.status === "resolved" && f.resolvedSha === "sha_2")).toBe(true);
  });

  it("blocks closure_first approval when the new commit introduces a [regression] or [security] defect", () => {
    const round1 = evaluateReviewGate({
      text: "## Blocking Findings\n- [code] src/a.ts:12 — Missing guard.",
      verdict: "request_changes",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });
    const [f1] = round1.findings;

    const round2 = evaluateReviewGate({
      text: [
        "## Previous Findings",
        `- [${f1.id}] resolved | Guard added.`,
        "",
        "## Blocking Findings",
        "- [regression] src/a.ts:20 — New guard throws on valid zero value.",
      ].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 2,
      maxRounds: 3,
      headSha: "sha_2",
      previousFindings: round1.findings,
    });

    expect(round2.verdict).toBe("request_changes");
    expect(round2.openCount).toBe(1);
    expect(round2.resolvedCount).toBe(1);
    expect(round2.newBlockingCount).toBe(1);
  });

  it("fails closed to needs_owner when a previous open finding [id] is omitted", () => {
    const round1 = evaluateReviewGate({
      text: [
        "## Blocking Findings",
        "- [code] src/a.ts:12 — Defect one.",
        "- [code] src/b.ts:22 — Defect two.",
      ].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });
    const [f1] = round1.findings;

    const round2 = evaluateReviewGate({
      text: [
        "## Previous Findings",
        `- [${f1.id}] resolved | Fixed defect one.`,
        "",
        "## Blocking Findings",
        "- none",
      ].join("\n"),
      verdict: "approve_auto",
      strategy: "closure_first",
      round: 2,
      maxRounds: 3,
      headSha: "sha_2",
      previousFindings: round1.findings,
    });

    expect(round2.verdict).toBe("needs_owner");
    expect(round2.reason).toBe("unverifiedPreviousFindings");
    expect(round2.openCount).toBe(1);
  });

  it("always applies single built-in rule (round 1 = search, round 2+ = closure_first) regardless of legacy strategy", () => {
    const round1 = evaluateReviewGate({
      text: "## Blocking Findings\n- [code] src/a.ts:1 — First bug.",
      verdict: "request_changes",
      strategy: "search_then_close",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });
    expect(round1.effectiveRoundMode).toBe("search");
    const [f1] = round1.findings;

    const round2 = evaluateReviewGate({
      text: [
        "## Previous Findings",
        `- [${f1.id}] resolved | Fixed first bug.`,
        "## Blocking Findings",
        "- [code] src/b.ts:2 — Unrelated code nitpick on round 2.",
      ].join("\n"),
      verdict: "approve_auto",
      strategy: "full_re_review",
      round: 2,
      maxRounds: 3,
      headSha: "sha_2",
      previousFindings: round1.findings,
    });
    expect(round2.effectiveRoundMode).toBe("closure_first");
    expect(round2.verdict).toBe("approve_auto");
    expect(round2.openCount).toBe(0);
    expect(round2.downgradedToAdvisories).toBe(1);

    const round2WithoutStrategy = evaluateReviewGate({
      text: [
        "## Previous Findings",
        `- [${f1.id}] resolved | Fixed first bug.`,
        "## Blocking Findings",
        "- [regression] src/b.ts:2 — Regression introduced in round 2.",
      ].join("\n"),
      verdict: "request_changes",
      round: 2,
      maxRounds: 3,
      headSha: "sha_3",
      previousFindings: round1.findings,
    });
    expect(round2WithoutStrategy.effectiveRoundMode).toBe("closure_first");
    expect(round2WithoutStrategy.verdict).toBe("request_changes");
    expect(round2WithoutStrategy.openCount).toBe(1);
  });

  it("never synthesizes approve_auto when openCount is 0 and verdict is request_changes", () => {
    const nonFinal = evaluateReviewGate({
      text: ["## Blocking Findings", "- none"].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });

    expect(nonFinal.parserMode).toBe("structured");
    expect(nonFinal.openCount).toBe(0);
    expect(nonFinal.verdict).toBe("request_changes");
    expect(nonFinal.reason).toBeUndefined();

    const finalRound = evaluateReviewGate({
      text: ["## Blocking Findings", "- none"].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 3,
      maxRounds: 3,
      headSha: "sha_3",
      maintainerTakeover: false,
    });

    expect(finalRound.parserMode).toBe("structured");
    expect(finalRound.openCount).toBe(0);
    expect(finalRound.verdict).toBe("request_changes");
    expect(finalRound.reason).toBeUndefined();

    const finalRoundTakeover = evaluateReviewGate({
      text: ["## Blocking Findings", "- none"].join("\n"),
      verdict: "request_changes",
      strategy: "closure_first",
      round: 3,
      maxRounds: 3,
      headSha: "sha_3",
      maintainerTakeover: true,
    });

    expect(finalRoundTakeover.parserMode).toBe("structured");
    expect(finalRoundTakeover.openCount).toBe(0);
    expect(finalRoundTakeover.verdict).toBe("request_changes");
    expect(finalRoundTakeover.reason).toBeUndefined();
  });

  it("fails closed to undefined when openCount is 0 and verdict is missing", () => {
    const gate = evaluateReviewGate({
      text: ["## Blocking Findings", "- none"].join("\n"),
      verdict: undefined,
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });

    expect(gate.parserMode).toBe("structured");
    expect(gate.openCount).toBe(0);
    expect(gate.verdict).toBeUndefined();
  });

  it("approves when openCount is 0 and explicit approve_auto verdict is present", () => {
    const gate = evaluateReviewGate({
      text: ["## Blocking Findings", "- none"].join("\n"),
      verdict: "approve_auto",
      strategy: "closure_first",
      round: 1,
      maxRounds: 3,
      headSha: "sha_1",
    });

    expect(gate.parserMode).toBe("structured");
    expect(gate.openCount).toBe(0);
    expect(gate.verdict).toBe("approve_auto");
  });

  it("preserves reviewFindings across headSha updates in mergeItem", () => {
    const prev: Item = {
      id: "owner/repo:pr:1",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "contributor",
      title: "Fix",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-11T10:00:00Z",
      fingerprint: "fp1",
      status: "waiting",
      closed: false,
      headSha: "sha_1",
      lastReviewedSha: "sha_1",
      reviewVerdict: "request_changes",
      reviewStrategy: "closure_first",
      reviewFindings: [
        {
          id: "abc123def456",
          source: "code",
          text: "Missing guard",
          status: "open",
          introducedSha: "sha_1",
        },
      ],
    };
    const merged = mergeItem(prev, {
      ...prev,
      updated: "2026-12-11T10:05:00Z",
      fingerprint: "fp2",
      headSha: "sha_2",
      status: "new",
      reviewVerdict: undefined,
      reviewFindings: undefined,
    });

    expect(merged.headSha).toBe("sha_2");
    expect(merged.reviewVerdict).toBeUndefined();
    expect(merged.reviewFindings).toHaveLength(1);
    expect(merged.reviewFindings?.[0]?.id).toBe("abc123def456");
  });

  it("injects open finding IDs into prReviewPrompt", () => {
    const config = configSchema.parse({});
    const item: Item = {
      id: "owner/repo:pr:1",
      repo: "owner/repo",
      kind: "pr",
      number: 7,
      author: "contributor",
      title: "Feature",
      url: "https://github.com/owner/repo/pull/7",
      updated: "2026-12-11T10:00:00Z",
      fingerprint: "fp",
      status: "new",
      closed: false,
      headSha: "sha_2",
    };
    const reviewPrompt = prReviewPrompt({
      config,
      item,
      checkout: "/work/repo",
      headSha: "sha_2",
      previousReviewedSha: "sha_1",
      round: 2,
      maxRounds: 3,
      changedFiles: ["src/a.ts"],
      changedLines: 10,
      riskLaneHint: "green_lane",
      riskReasons: [],
      maintainerTakeover: false,
      reviewStrategy: "closure_first",
      openFindings: [
        {
          id: "abc123def456",
          source: "code",
          text: "Missing guard",
          status: "open",
          introducedSha: "sha_1",
        },
      ],
    });
    expect(reviewPrompt).toContain("## Previous Findings");
    expect(reviewPrompt).toContain("[abc123def456] [code] Missing guard");
    expect(reviewPrompt).toContain("closure_first");
  });
});

describe("owner summary, legacy backfill, reject translation, and protected-path risk", () => {
  const FORBIDDEN_RU_RE = /\bPR\b|\bCI\b|\bcheckout\b|ревью|блокер|коммит/iu;

  it("parses valid fenced owner-summary JSON, redacts secrets/paths/threads, sanitizes Russian jargon, and drops Cyrillic rejectReplyEn", () => {
    const text = [
      "Анализ завершён.",
      "```owner-summary",
      JSON.stringify({
        whatChangesRu:
          "PR #52 добавляет переименование групп в /Users/alice/repo (thr_abc123) с проверкой CI и без коммитов.",
        whatChangesEn: "Adds group renaming in the sidebar.",
        whyAskRu: "На ревью возник вопрос про блокер и checkout.",
        whyAskEn: "Needs product scope decision.",
        recommendation: "reject",
        recommendationReasonRu:
          "Лучше оставить отдельным плагином (токен ghp_secret123456).",
        recommendationReasonEn: "Better kept as a separate plugin.",
        rejectReasonRu: "Этот PR лучше вынести отдельным плагином.",
        rejectReplyEn:
          "Thanks @Karatt! We prefer to keep this feature as a separate plugin.",
      }),
      "```",
      "REPO_PULSE_VERDICT: needs_owner",
    ].join("\n");

    const parsed = parseOwnerSummary(text, "sha_52");
    expect(parsed).toBeDefined();
    expect(parsed?.forSha).toBe("sha_52");
    expect(parsed?.recommendation).toBe("reject");
    expect(parsed?.whatChangesRu).not.toContain("/Users/alice/repo");
    expect(parsed?.whatChangesRu).not.toContain("thr_abc123");
    expect(parsed?.whatChangesRu).toContain("[redacted-path]");
    expect(parsed?.whatChangesRu).toContain("[redacted]");
    expect(parsed?.recommendationReasonRu).not.toContain("ghp_secret123456");
    expect(parsed?.whatChangesRu).not.toMatch(FORBIDDEN_RU_RE);
    expect(parsed?.whyAskRu).not.toMatch(FORBIDDEN_RU_RE);
    expect(parsed?.recommendationReasonRu).not.toMatch(FORBIDDEN_RU_RE);
    expect(parsed?.rejectReasonRu).not.toMatch(FORBIDDEN_RU_RE);
    expect(parsed?.rejectReplyEn).toBe(
      "Thanks @Karatt! We prefer to keep this feature as a separate plugin.",
    );

    // Rejects Cyrillic or empty rejectReplyEn / empty rejectReasonRu (fail-closed quality gate)
    const withCyrillicReply = [
      "```owner-summary",
      JSON.stringify({
        whatChangesRu: "Добавляет отдельную кнопку в боковую панель.",
        whyAskRu: "Кнопка может дублировать встроенное действие редактора.",
        recommendation: "reject",
        recommendationReasonRu:
          "Эта функция уже есть в отдельном плагине и не относится к папкам.",
        rejectReplyEn: "Спасибо, но мы отклоняем это предложение.",
      }),
      "```",
    ].join("\n");
    expect(parseOwnerSummary(withCyrillicReply, "sha_cyr")).toBeUndefined();

    // Malformed / missing -> undefined
    expect(parseOwnerSummary("no fenced block here", "sha_1")).toBeUndefined();
    expect(
      parseOwnerSummary("```owner-summary\n{not json\n```", "sha_1"),
    ).toBeUndefined();
    expect(
      parseOwnerSummary(
        '```owner-summary\n{"recommendation":"maybe"}\n```',
        "sha_1",
      ),
    ).toBeUndefined();
    expect(parseOwnerSummary(undefined, "sha_1")).toBeUndefined();
  });

  it("rejects hollow, PR-number-only, or 'do not accept automatically' summaries in parseOwnerSummary and isQualityOwnerSummary", () => {
    const mkBlock = (overrides: Record<string, unknown>) =>
      "```owner-summary\n" +
      JSON.stringify({
        whatChangesRu: "Убирает кнопку «Новый чат в окне» из бокового списка.",
        whyAskRu:
          "В режиме «Чаты» пропадёт открытие диалога не покидая текущий разговор.",
        recommendation: "reject",
        recommendationReasonRu:
          "В режиме «Чаты» пропадёт возможность открыть диалог из списка, не покидая текущий разговор; можно оставить кнопку только в режиме «Чаты».",
        rejectReasonRu:
          "В режиме «Чаты» пропадёт возможность открыть диалог из списка. Готовы принять, если кнопка останется в режиме «Чаты».",
        rejectReplyEn:
          "Thanks @Karatt! In Chats view this removes opening a dialog without leaving the current thread. Would you consider keeping the button only in Chats mode?",
        ...overrides,
      }) +
      "\n```";

    expect(parseOwnerSummary(mkBlock({}), "sha_ok")).toBeDefined();

    // Hollow / PR number / "не принимать автоматически" must be rejected as not ready
    for (const badReason of [
      "",
      "   ",
      "#53",
      "Предложение № 53",
      "Рекомендую не принимать предложение № 53 автоматически.",
      "Не принимать автоматически.",
      "Do not merge PR #53 automatically.",
      "Отклонить.",
    ]) {
      expect(
        parseOwnerSummary(
          mkBlock({ recommendationReasonRu: badReason }),
          "sha_bad",
        ),
      ).toBeUndefined();
      expect(isHollowRecommendationReason(badReason)).toBe(true);
    }

    // Empty or hollow rejectReasonRu / rejectReplyEn also fail quality gate
    expect(
      parseOwnerSummary(mkBlock({ rejectReasonRu: "" }), "sha_empty_ru"),
    ).toBeUndefined();
    expect(
      parseOwnerSummary(mkBlock({ rejectReplyEn: "" }), "sha_empty_en"),
    ).toBeUndefined();
    expect(
      parseOwnerSummary(
        mkBlock({
          rejectReasonRu:
            "Рекомендую не принимать предложение № 53 автоматически.",
        }),
        "sha_bad_rej",
      ),
    ).toBeUndefined();
    expect(
      parseOwnerSummary(
        mkBlock({
          rejectReplyEn: "Do not accept PR #53 automatically.",
        }),
        "sha_bad_en",
      ),
    ).toBeUndefined();

    // Stored hollow summary fails isQualityOwnerSummary directly
    expect(
      isQualityOwnerSummary({
        forSha: "sha_53",
        whatChangesRu: "Убирает кнопку.",
        whyAskRu: "Нужно решить, стоит ли убирать.",
        recommendation: "reject",
        recommendationReasonRu:
          "Рекомендую не принимать предложение № 53 автоматически.",
      }),
    ).toBe(false);
  });

  it("validates translated English reject replies fail-closed and redacts sensitive tokens", () => {
    const valid = [
      "Here is the translation:",
      "```reject-reply-en",
      "Thank you @Karatt! We prefer to keep renaming in a separate plugin, so we are closing this proposal.",
      "```",
    ].join("\n");
    expect(parseTranslatedRejectReply(valid)).toBe(
      "Thank you @Karatt! We prefer to keep renaming in a separate plugin, so we are closing this proposal.",
    );

    // Redacts internal paths and thread IDs
    const withLeaks = [
      "```reject-reply-en",
      "Thanks! See /Users/vechkasov/secret and thr_xyz999 for details.",
      "```",
    ].join("\n");
    const redacted = parseTranslatedRejectReply(withLeaks);
    expect(redacted).toContain("[redacted-path]");
    expect(redacted).toContain("[redacted]");
    expect(redacted).not.toContain("/Users/vechkasov");
    expect(redacted).not.toContain("thr_xyz999");

    // Rejects Cyrillic, provider errors, NOT_FOUND 404, and < 10 chars
    expect(
      parseTranslatedRejectReply(
        "```reject-reply-en\nСпасибо, но отклоняем.\n```",
      ),
    ).toBeUndefined();
    expect(
      parseTranslatedRejectReply("⚠ Provider overloaded, retry later"),
    ).toBeUndefined();
    expect(
      parseTranslatedRejectReply("NOT_FOUND (code 404): model missing"),
    ).toBeUndefined();
    expect(
      parseTranslatedRejectReply("```reject-reply-en\nToo short\n```"),
    ).toBeUndefined();
    expect(parseTranslatedRejectReply("")).toBeUndefined();
    expect(parseTranslatedRejectReply(undefined)).toBeUndefined();
  });

  it("describes protected paths risk in plain RU (zero forbidden words) and EN", () => {
    const ruDesc = describeProtectedPathsRisk(
      [".github/workflows/ci.yml", "package.json", ".env.production"],
      "ru",
    );
    expect(ruDesc).toContain("автоматические проверки");
    expect(ruDesc).toContain("список библиотек");
    expect(ruDesc).toContain("ключи доступа");
    expect(ruDesc).not.toMatch(FORBIDDEN_RU_RE);

    const enDesc = describeProtectedPathsRisk(
      [".github/workflows/ci.yml", "package.json", ".env"],
      "en",
    );
    expect(enDesc).toContain("automated checks and plugin publishing");
    expect(enDesc).toContain("plugin dependencies and startup commands");
    expect(enDesc).toContain("access keys and environment settings");
  });
});

describe("End-to-end PR author-fix -> closure_first -> auto-merge flow", () => {
  const originalFetch = globalThis.fetch;
  let host: FakePluginHost | undefined;

  afterEach(async () => {
    globalThis.fetch = originalFetch;
    await host?.harness.lifecycle.dispose();
    host = undefined;
  });

  it("tracks round-1 blockers, verifies closure on round 2, and auto-merges clean external PR", async () => {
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
    let headSha = "sha_round1";
    const json = (data: unknown) =>
      new Response(JSON.stringify(data), {
        status: 200,
        headers: { "x-ratelimit-remaining": "4990" },
      });

    let merged = false;
    let mergeCalls = 0;
    globalThis.fetch = async (input, init) => {
      const path = new URL(String(input)).pathname;
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "PUT" && path === "/repos/owner/repo/pulls/7/merge") {
        mergeCalls++;
        merged = true;
        return json({ merged: true, sha: "sha_merged_round2" });
      }
      if (method === "POST" && path === "/repos/owner/repo/pulls/7/reviews") {
        return json({ id: 801 });
      }
      const pr = {
        id: 101,
        number: 7,
        title: "External contribution",
        state: "open",
        user: { login: "external-contributor", type: "User" },
        html_url: "https://github.com/owner/repo/pull/7",
        updated_at:
          headSha === "sha_round1"
            ? "2026-12-11T10:00:00Z"
            : "2026-12-11T10:15:00Z",
        pull_request: {},
      };
      if (method === "POST" && path === "/repos/owner/repo/releases") {
        return json({
          id: 701,
          tag_name: "v1.0.1",
          html_url: "https://github.com/owner/repo/releases/tag/v1.0.1",
        });
      }
      if (path === "/repos/owner/repo")
        return json({ default_branch: "main", archived: false });
      if (path === "/repos/owner/repo/issues") return json([pr]);
      if (path === "/repos/owner/repo/pulls/7")
        return json({
          ...pr,
          state: merged ? "closed" : "open",
          draft: false,
          merged,
          merge_commit_sha: merged ? "sha_merged_round2" : null,
          head: { sha: headSha, repo: { full_name: "fork/repo" } },
        });
      if (path === `/repos/owner/repo/commits/${headSha}/check-runs`)
        return json({
          check_runs: [
            { name: "test (ubuntu)", status: "completed", conclusion: "success" },
            { name: "test (windows)", status: "completed", conclusion: "success" },
            { name: "test (macos)", status: "completed", conclusion: "success" },
          ],
        });
      if (path === `/repos/owner/repo/commits/${headSha}/status`)
        return json({ state: "success", total_count: 0 });
      if (path === "/repos/owner/repo/pulls/7/files")
        return json([{ filename: "src/feature.ts", additions: 15, deletions: 2 }]);
      if (path === "/repos/owner/repo/pulls/7/reviews") return json([]);
      if (method === "POST" && path === "/repos/owner/repo/issues/7/comments")
        return json({ id: 901 });
      if (path === "/repos/owner/repo/issues/7/comments") return json([]);
      if (path === "/repos/owner/repo/actions/runs")
        return json({ total_count: 0, workflow_runs: [] });
      return json([]);
    };

    const statuses = new Map<string, string>();
    const prompts: string[] = [];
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
            releaseSha: "rel_sha_r2",
            bump: "patch",
            changelogBody:
              "## 1.0.1 — 2026-12-11\n\n- External contribution (#7 by @external-contributor)",
            releasedMergeShas: (call.input?.prs ?? []).map(
              (p: any) => p.mergeCommitSha,
            ),
            releasedPrNumbers: (call.input?.prs ?? []).map(
              (p: any) => p.number,
            ),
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
          list: async () => ({ plugins: [] }),
          callRpc: async (args: any) => {
            if (args.method === "sections_list") return { sections };
            if (args.method === "group_create") {
              const grp: Section = {
                id: "grp_pr",
                projectId: args.input.projectId,
                parentId: args.input.folderId,
                name: args.input.name,
                path: "",
                hostId: args.input.hostId,
                kind: "group",
              };
              sections.push(grp);
              return grp;
            }
            if (args.method === "thread_place") return { ok: true };
            throw Error(`unexpected rpc ${args.method}`);
          },
        },
        threads: {
          spawn: vi.fn(async (args: any) => {
            prompts.push(args.prompt);
            statuses.set("thr_pr_1", "active");
            return makeThreadResponse({ id: "thr_pr_1", status: "active" });
          }),
          send: vi.fn(async (args: any) => {
            prompts.push(args.input[0]?.text ?? "");
            statuses.set(args.threadId, "active");
            return makeThreadResponse({ id: args.threadId, status: "active" });
          }),
          get: vi.fn(async ({ threadId }: { threadId: string }) =>
            makeThreadResponse({
              id: threadId,
              status: statuses.get(threadId) ?? "idle",
            }),
          ),
          stop: vi.fn(async () => ({})),
          output: vi.fn(async () => ({ output: "" })),
        },
      },
    } as any);
    host = h;
    await plugin(h.bb);
    await h.harness.behavior.callRpc(
      "save_config",
      configSchema.parse({
        owner: "owner",
        repositories: ["owner/repo"],
        projectId: "project",
        hostId: "host",
        scanRoot: "/work",
        checkouts: { "owner/repo": "/work/repo" },
        marketplace: false,
        prAutomation: {
          enabled: true,
          autoReviewOnGreen: true,
          autoMergeGreenLane: true,
          allowUntrustedGreenLane: true,
          maintainerTakeover: false,
          reviewStrategy: "closure_first",
          maxReviewRounds: 3,
          autoIssues: false,
          autoFixMainFailures: false,
        },
      }),
    );

    // 1. Poll detects PR at sha_round1 and dispatches Round 1 AI Factory review.
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("## Blocking Findings");

    // 2. Round 1 finds two blocking defects and comments on GitHub.
    statuses.set("thr_pr_1", "idle");
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_pr_1", status: "idle" }),
      lastAssistantText: [
        "## Blocking Findings",
        "- [code] src/feature.ts:14 — Missing null check for empty input.",
        "- [security] src/feature.ts:30 — Unescaped user string passed to command.",
        "",
        "## Advisories",
        "- Consider adding JSDoc.",
        "",
        "REPO_PULSE_VERDICT: request_changes",
      ].join("\n"),
    });

    const afterRound1 = (await h.harness.behavior.callRpc("list", null)) as {
      items: Item[];
    };
    const prAfter1 = afterRound1.items.find((i) => i.kind === "pr")!;
    expect(prAfter1.status).toBe("waiting");
    expect(prAfter1.reviewVerdict).toBe("request_changes");
    expect(prAfter1.reviewFindings).toHaveLength(2);
    expect(prAfter1.reviewFindings!.every((f) => f.status === "open")).toBe(true);
    const [id1, id2] = prAfter1.reviewFindings!.map((f) => f.id);

    // 3. Contributor pushes sha_round2 closing both findings.
    headSha = "sha_round2";
    await h.harness.behavior.callRpc("refresh", null);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain(`[${id1}]`);
    expect(prompts[1]).toContain(`[${id2}]`);
    expect(prompts[1]).toContain("closure_first");

    // 4. Round 2 confirms both findings resolved (plus a non-regression [code] nitpick that closure_first downgrades).
    statuses.set("thr_pr_1", "idle");
    await h.harness.behavior.emitThreadEvent("thread.idle", {
      thread: makeThreadResponse({ id: "thr_pr_1", status: "idle" }),
      lastAssistantText: [
        "## Previous Findings",
        `- [${id1}] resolved | Guard added in src/feature.ts:14 with unit test.`,
        `- [${id2}] resolved | Switched to execFile with argv array.`,
        "",
        "## Blocking Findings",
        "- [code] Minor naming suggestion.",
        "",
        "REPO_PULSE_VERDICT: approve_auto",
      ].join("\n"),
    });

    // Server approves under closure_first with explicit approve_auto, merges via code squash merge, and runs the scripted non-LLM release runner in background (0 extra LLM prompts!).
    expect(mergeCalls).toBe(1);
    expect(prompts).toHaveLength(2);

    await vi.waitFor(async () => {
      const finalSnap = (await h.harness.behavior.callRpc("list", null)) as {
        items: Item[];
      };
      const prFinal = finalSnap.items.find((i) => i.kind === "pr")!;
      expect(prFinal.status).toBe("done");
      expect(prFinal.releasedMergeSha).toBe("sha_merged_round2");
      expect(prFinal.reviewFindings).toHaveLength(2);
      expect(prFinal.reviewFindings!.every((f) => f.status === "resolved")).toBe(true);
    });
  });
});
