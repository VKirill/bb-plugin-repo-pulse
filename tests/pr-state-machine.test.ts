import { describe, expect, it } from "vitest";
import type { Item } from "../src/modules/activity/index";
import {
  decideNextPrAction,
  isPrAutomationCandidate,
} from "../src/modules/policy/index";
import {
  configSchema,
  prAutomationSchema,
  type Config,
  type PrAutomation,
} from "../src/modules/settings/index";

const makeConfig = (
  prOverrides: Partial<PrAutomation> = {},
  configOverrides: Partial<Config> = {},
): Config => ({
  ...configSchema.parse({}),
  owner: "owner",
  ...configOverrides,
  prAutomation: {
    ...prAutomationSchema.parse({}),
    enabled: true,
    ...prOverrides,
  },
});

const makePr = (overrides: Partial<Item> = {}): Item => ({
  id: "owner/repo:pr:1",
  repo: "owner/repo",
  kind: "pr",
  number: 1,
  author: "owner",
  title: "Fix bug",
  url: "https://github.com/owner/repo/pull/1",
  updated: "2026-01-01T00:00:00Z",
  fingerprint: "fp1",
  status: "new",
  closed: false,
  headSha: "abcdef1234567890",
  prChecksState: "passing",
  prFiles: ["src/app.ts"],
  prChangedLines: 20,
  ...overrides,
});

const makeCi = (overrides: Partial<Item> = {}): Item => ({
  id: "owner/repo:ci:42",
  repo: "owner/repo",
  kind: "ci",
  number: 42,
  author: "github-actions",
  title: "CI failed on main",
  url: "https://github.com/owner/repo/actions/runs/42",
  updated: "2026-01-01T00:00:00Z",
  fingerprint: "fp-ci",
  status: "new",
  closed: false,
  headSha: "11111112222222",
  ...overrides,
});

describe("isPrAutomationCandidate", () => {
  it("accepts open PRs (including drafts for non-LLM screening) and merged PRs awaiting release", () => {
    expect(isPrAutomationCandidate(makePr())).toBe(true);
    expect(isPrAutomationCandidate(makePr({ isDraft: true }))).toBe(true);
    expect(
      isPrAutomationCandidate(
        makePr({
          closed: true,
          status: "waiting",
          mergedAt: "2026-01-02T00:00:00Z",
          mergeCommitSha: "deadbeef",
        }),
      ),
    ).toBe(true);
  });

  it("rejects marketplace PRs, resolved PRs, unmerged closed PRs, CI runs, and issues", () => {
    expect(
      isPrAutomationCandidate(makePr({ sourceRepo: "get-bb/marketplace" })),
    ).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "done" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "muted" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "rejected" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ closed: true }))).toBe(false);
    expect(isPrAutomationCandidate(makeCi())).toBe(false);
    expect(isPrAutomationCandidate(makeCi({ closed: true }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ kind: "issue" }))).toBe(false);
  });
});

describe("decideNextPrAction", () => {
  it("skips when automation is disabled, item is ignored, or kind is unsupported", () => {
    const item = makePr();
    expect(
      decideNextPrAction({
        item,
        ignored: false,
        active: false,
        config: makeConfig({ enabled: false }),
      }),
    ).toEqual({ kind: "skip" });
    expect(
      decideNextPrAction({
        item,
        ignored: true,
        active: false,
        config: makeConfig(),
      }),
    ).toEqual({ kind: "skip" });
    expect(
      decideNextPrAction({
        item: makePr({ kind: "issue" }),
        ignored: false,
        active: false,
        config: makeConfig(),
      }),
    ).toEqual({ kind: "skip" });
  });

  describe("main_fix removed", () => {
    it("always skips CI items with reason mainFixRemoved", () => {
      const ci = makeCi();
      expect(
        decideNextPrAction({
          item: ci,
          ignored: false,
          active: false,
          config: makeConfig({ autoFixMainFailures: true }),
        }),
      ).toEqual({ kind: "skip", reason: "mainFixRemoved" });
      expect(
        decideNextPrAction({
          item: ci,
          ignored: false,
          active: false,
          config: makeConfig({ autoFixMainFailures: false }),
        }),
      ).toEqual({ kind: "skip", reason: "mainFixRemoved" });
    });
  });

  describe("non-LLM screening (Step 1)", () => {
    it("posts draft screening comment once per headSha and never starts review", () => {
      const draft = makePr({ isDraft: true, author: "external-dev" });
      expect(
        decideNextPrAction({
          item: draft,
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "draft",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: makePr({
            isDraft: true,
            author: "external-dev",
            lastFeedbackSha: "abcdef1234567890",
            status: "waiting",
          }),
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({ kind: "skip", reason: "draft" });
    });

    it("posts conflict screening comment once per headSha for mergeable=false or mergeableState=dirty", () => {
      expect(
        decideNextPrAction({
          item: makePr({ author: "external-dev", mergeable: false }),
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "conflict",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: makePr({ author: "external-dev", mergeableState: "dirty" }),
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "conflict",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: makePr({
            author: "external-dev",
            mergeable: false,
            lastFeedbackSha: "abcdef1234567890",
            status: "waiting",
            waitingSince: "2026-01-01T00:00:00Z",
          }),
          ignored: false,
          active: false,
          config: makeConfig(),
          nowMs: Date.parse("2026-01-01T02:00:00Z"),
        }),
      ).toEqual({ kind: "skip", reason: "waitingForAuthor" });
    });

    it("posts checks_failing screening comment for external PRs and never blames fork PRs awaiting approval", () => {
      expect(
        decideNextPrAction({
          item: makePr({ author: "external-dev", prChecksState: "failing" }),
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "checks_failing",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: makePr({
            author: "external-dev",
            prChecksState: "failing",
            checksAwaitingApproval: true,
          }),
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({ kind: "skip", reason: "checksAwaitingApproval" });
    });

    it("triggers immediate fixer takeover for owner PRs with failing checks when takeover is enabled, else screening comment", () => {
      expect(
        decideNextPrAction({
          item: makePr({ author: "owner", prChecksState: "failing" }),
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "checksFailing",
        fromFailure: true,
        rereviewPatch: {},
        takeoverRounds: 0,
        finalizing: false,
      });

      expect(
        decideNextPrAction({
          item: makePr({ author: "owner", prChecksState: "failing" }),
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: false }),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "checks_failing",
        headSha: "abcdef1234567890",
      });
    });
  });

  describe("pending_takeover", () => {
    it("returns merge when head matches lastReviewedSha with approve_auto and passing checks", () => {
      const item = makePr({
        takeoverPending: true,
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "approve_auto",
        prChecksState: "passing",
      });
      const result = decideNextPrAction({
        item,
        ignored: false,
        active: false,
        config: makeConfig({ maintainerTakeover: true }),
      });
      expect(result).toEqual({
        kind: "pending_takeover",
        action: "merge",
        headSha: "abcdef1234567890",
        riskReasons: [],
      });
    });

    it("returns refix when checks are failing", () => {
      const item = makePr({
        takeoverPending: true,
        status: "waiting",
        prChecksState: "failing",
      });
      const result = decideNextPrAction({
        item,
        ignored: false,
        active: false,
        config: makeConfig({ maintainerTakeover: true }),
      });
      expect(result.kind).toBe("pending_takeover");
      if (result.kind === "pending_takeover") {
        expect(result.action).toBe("refix");
        expect(result.headSha).toBe("abcdef1234567890");
        expect(result.riskReasons).toContain("checksNotPassing");
      }
    });

    it("returns review when a new head has passing checks and is not yet reviewed", () => {
      const item = makePr({
        takeoverPending: true,
        status: "waiting",
        headSha: "newsha123",
        lastReviewedSha: "oldsha123",
        prChecksState: "passing",
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "pending_takeover",
        action: "review",
        headSha: "newsha123",
        riskReasons: [],
      });
    });

    it("returns skip when pendingTakeoverAction is wait", () => {
      const item = makePr({
        takeoverPending: true,
        status: "waiting",
        prChecksState: "pending",
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({ kind: "skip" });
    });
  });

  describe("post_merge_release", () => {
    it("dispatches post_merge_release for merged PR not yet released", () => {
      const item = makePr({
        closed: true,
        status: "waiting",
        mergedAt: "2026-01-02T00:00:00Z",
        mergeCommitSha: "merge123456",
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({ autoReleaseOnMergedPr: true }),
        }),
      ).toEqual({
        kind: "post_merge_release",
        mergeCommitSha: "merge123456",
      });
    });
  });

  describe("review and rereview (Steps 2-3)", () => {
    it("dispatches initial review on green checks (including large PRs and external protected-path PRs)", () => {
      const item = makePr({
        author: "external-dev",
        prChecksState: "passing",
        prChangedLines: 1200,
        prFiles: [".github/workflows/ci.yml"],
      });
      const result = decideNextPrAction({
        item,
        ignored: false,
        active: false,
        config: makeConfig({ autoReviewOnGreen: true }),
      });
      expect(result.kind).toBe("review");
      if (result.kind === "review") {
        expect(result.headSha).toBe("abcdef1234567890");
        expect(result.rereview).toBe(false);
        expect(result.rereviewPatch).toEqual({});
        expect(result.riskHint.eligibleForAutoMerge).toBe(false);
        expect(result.riskHint.reasons).toContain(
          "protectedPath:.github/workflows/ci.yml",
        );
      }
    });

    it("dispatches rereview with escalationRereviewSha for self-resolved owner escalation", () => {
      const item = makePr({
        status: "awaiting_decision",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "needs_owner",
        riskReasons: ["checksAwaitingApproval"],
        prChecksState: "passing",
      });
      const result = decideNextPrAction({
        item,
        ignored: false,
        active: false,
        config: makeConfig({ autoReviewOnGreen: true }),
      });
      expect(result.kind).toBe("review");
      if (result.kind === "review") {
        expect(result.rereview).toBe(true);
        expect(result.rereviewPatch).toEqual({
          escalationRereviewSha: "abcdef1234567890",
        });
      }
    });

    it("dispatches review after owner scope approval resets status/reviewRounds/lastReviewedSha, and still screens conflicts/failing checks/drafts", () => {
      const scopeApproved = makePr({
        author: "external-dev",
        status: "new",
        reviewRounds: 0,
        lastReviewedSha: undefined,
        reviewVerdict: undefined,
        ownerScopeApproved: true,
        ownerScopeApprovedSummary: "Добавляет переименование групп",
        ownerScopeApprovedSha: "abcdef1234567890",
        prChecksState: "passing",
      });

      const reviewAction = decideNextPrAction({
        item: scopeApproved,
        ignored: false,
        active: false,
        config: makeConfig({ autoReviewOnGreen: true }),
      });
      expect(reviewAction.kind).toBe("review");
      if (reviewAction.kind === "review") {
        expect(reviewAction.headSha).toBe("abcdef1234567890");
        expect(reviewAction.rereview).toBe(false);
      }

      // Owner scope approval must NEVER bypass screening for conflicts, failing checks, or drafts
      expect(
        decideNextPrAction({
          item: { ...scopeApproved, mergeable: false, mergeableState: "dirty" },
          ignored: false,
          active: false,
          config: makeConfig({ autoReviewOnGreen: true }),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "conflict",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: { ...scopeApproved, prChecksState: "failing" },
          ignored: false,
          active: false,
          config: makeConfig({ autoReviewOnGreen: true }),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "checks_failing",
        headSha: "abcdef1234567890",
      });

      expect(
        decideNextPrAction({
          item: { ...scopeApproved, isDraft: true },
          ignored: false,
          active: false,
          config: makeConfig({ autoReviewOnGreen: true }),
        }),
      ).toEqual({
        kind: "screen_comment",
        reason: "draft",
        headSha: "abcdef1234567890",
      });
    });
  });

  describe("author-first wait, 24h reminder, and gated fixer takeover (Step 4)", () => {
    const t0 = "2026-01-01T00:00:00Z";
    const hoursAfter = (hours: number) => Date.parse(t0) + hours * 3_600_000;

    it("waits before 24h, sends 24h reminder once, then triggers authorTimeout takeover at 48h", () => {
      const base = makePr({
        author: "external-dev",
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
        reviewRounds: 1,
        waitingSince: t0,
      });

      // Before 24h -> wait
      expect(
        decideNextPrAction({
          item: base,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(12),
        }),
      ).toEqual({ kind: "skip", reason: "waitingForAuthor" });

      // At 24h -> author_reminder
      expect(
        decideNextPrAction({
          item: base,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(24),
        }),
      ).toEqual({
        kind: "author_reminder",
        headSha: "abcdef1234567890",
        waitingSince: t0,
        hoursWaiting: 24,
      });

      // Reminder already sent for this waitingSince -> wait until 48h
      expect(
        decideNextPrAction({
          item: { ...base, reminderSentForWaitingSince: t0 },
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(36),
        }),
      ).toEqual({ kind: "skip", reason: "waitingForAuthor" });

      // At 48h -> authorTimeout takeover
      expect(
        decideNextPrAction({
          item: { ...base, reminderSentForWaitingSince: t0 },
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(48),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "authorTimeout",
        fromFailure: false,
        rereviewPatch: {},
        takeoverRounds: 0,
        finalizing: false,
      });
    });

    it("triggers immediate takeover on authorRequestedTakeover, reviewRoundLimit, minorFix, and ownerPr", () => {
      const waitingExternal = makePr({
        author: "external-dev",
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
        reviewRounds: 1,
        waitingSince: t0,
      });

      expect(
        decideNextPrAction({
          item: { ...waitingExternal, authorRequestedTakeover: true },
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(1),
        }),
      ).toMatchObject({
        kind: "maintainer_takeover",
        reason: "authorRequested",
      });

      expect(
        decideNextPrAction({
          item: { ...waitingExternal, reviewRounds: 3 },
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true, maxReviewRounds: 3 }),
          nowMs: hoursAfter(1),
        }),
      ).toMatchObject({
        kind: "maintainer_takeover",
        reason: "reviewRoundLimit",
      });

      expect(
        decideNextPrAction({
          item: {
            ...waitingExternal,
            reviewRounds: 2,
            reviewFindings: [
              {
                id: "111122223333",
                source: "code",
                text: "Small bug",
                status: "open",
                introducedSha: "abcdef1234567890",
              },
            ],
          },
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(1),
        }),
      ).toMatchObject({
        kind: "maintainer_takeover",
        reason: "minorFix",
      });

      expect(
        decideNextPrAction({
          item: makePr({
            author: "owner",
            status: "waiting",
            lastReviewedSha: "abcdef1234567890",
            reviewVerdict: "request_changes",
            waitingSince: t0,
          }),
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(0),
        }),
      ).toMatchObject({
        kind: "maintainer_takeover",
        reason: "ownerPr",
      });
    });

    it("never triggers takeover for external PRs touching protected paths", () => {
      const protectedExternal = makePr({
        author: "external-dev",
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
        prFiles: ["package.json"],
        waitingSince: t0,
        authorRequestedTakeover: true,
      });
      expect(
        decideNextPrAction({
          item: protectedExternal,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
          nowMs: hoursAfter(72),
        }),
      ).toEqual({ kind: "skip", reason: "protectedPaths" });
    });

    it("runs ONE finalizing round at maxTakeoverRounds=2, hands off to author afterwards, and skips until new commit", () => {
      const defaultConfig = makeConfig({ maintainerTakeover: true });
      expect(defaultConfig.prAutomation.maxTakeoverRounds).toBe(2);
      const atLimit = makePr({
        author: "owner",
        prChecksState: "failing",
        takeoverRounds: 2,
      });
      expect(
        decideNextPrAction({
          item: atLimit,
          ignored: false,
          active: false,
          config: defaultConfig,
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "checksFailing",
        fromFailure: true,
        rereviewPatch: {},
        takeoverRounds: 2,
        finalizing: true,
      });

      const afterFinal = makePr({
        author: "owner",
        prChecksState: "failing",
        takeoverRounds: 3,
      });
      expect(
        decideNextPrAction({
          item: afterFinal,
          ignored: false,
          active: false,
          config: defaultConfig,
        }),
      ).toEqual({
        kind: "handoff_author",
        headSha: "abcdef1234567890",
        reason: "takeoverRoundLimit",
        rereviewPatch: {},
      });

      const handedOff = makePr({
        author: "owner",
        prChecksState: "failing",
        takeoverRounds: 3,
        roundLimitHandoffSha: "abcdef1234567890",
        status: "waiting",
      });
      expect(
        decideNextPrAction({
          item: handedOff,
          ignored: false,
          active: false,
          config: defaultConfig,
        }),
      ).toEqual({
        kind: "skip",
        reason: "roundLimitHandoff",
      });

      const failedFinalPending = makePr({
        takeoverPending: true,
        status: "waiting",
        prChecksState: "failing",
        takeoverRounds: 3,
      });
      expect(
        decideNextPrAction({
          item: failedFinalPending,
          ignored: false,
          active: false,
          config: defaultConfig,
        }),
      ).toEqual({
        kind: "handoff_author",
        headSha: "abcdef1234567890",
        reason: "takeoverRoundLimit",
        rereviewPatch: {},
      });
    });

    it("hands off to author on review round limit when takeover is disabled (never awaiting_decision)", () => {
      const item = makePr({ reviewRounds: 3, prChecksState: "passing" });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({
            maintainerTakeover: false,
            maxReviewRounds: 3,
          }),
        }),
      ).toEqual({
        kind: "handoff_author",
        headSha: "abcdef1234567890",
        reason: "reviewRoundLimit",
        rereviewPatch: {},
      });
    });
  });

  describe("skip", () => {
    it("skips when active, checks pending, or already reviewed", () => {
      expect(
        decideNextPrAction({
          item: makePr(),
          ignored: false,
          active: true,
          config: makeConfig(),
        }),
      ).toEqual({ kind: "skip" });

      expect(
        decideNextPrAction({
          item: makePr({ prChecksState: "pending" }),
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({ kind: "skip" });

      expect(
        decideNextPrAction({
          item: makePr({
            lastReviewedSha: "abcdef1234567890",
            status: "waiting",
          }),
          ignored: false,
          active: false,
          config: makeConfig(),
        }),
      ).toEqual({ kind: "skip" });
    });

    it("returns recheck_mergeable instead of launching any model when mergeable is null/unknown", () => {
      const cfg = makeConfig({ maintainerTakeover: true });
      for (const item of [
        makePr({ mergeable: null, mergeableState: "unknown" }),
        makePr({ author: "owner", prChecksState: "failing", mergeable: null, mergeableState: "unknown" }),
        makePr({ author: "external-dev", status: "waiting", lastReviewedSha: "abcdef1234567890", reviewVerdict: "request_changes", reviewRounds: 3, mergeable: null, mergeableState: "unknown" }),
        makePr({ status: "awaiting_decision", lastReviewedSha: "abcdef1234567890", reviewVerdict: "needs_owner", riskReasons: ["checksAwaitingApproval"], mergeable: null, mergeableState: "unknown" }),
      ]) {
        expect(decideNextPrAction({ item, ignored: false, active: false, config: cfg })).toEqual({ kind: "recheck_mergeable", headSha: "abcdef1234567890" });
      }
    });

    it("counts 24h reminder and 48h takeover after reviewRoundLimit handoff, and stops permanently after exhausted takeover rounds or protected paths", () => {
      const cfg = makeConfig({ maintainerTakeover: true });
      const t0 = "2026-12-26T10:39:27Z";
      const at = (h: number) => Date.parse(t0) + h * 3_600_000;
      const handedOff = makePr({
        author: "external-dev",
        status: "waiting",
        mergeable: false,
        mergeableState: "dirty",
        lastReviewedSha: "abcdef1234567890",
        lastFeedbackSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
        reviewRounds: 3,
        takeoverRounds: 0,
        roundLimitHandoffSha: "abcdef1234567890",
        waitingSince: t0,
      });

      expect(decideNextPrAction({ item: handedOff, ignored: false, active: false, config: cfg, nowMs: at(1) })).toEqual({ kind: "skip", reason: "waitingForAuthor" });
      expect(decideNextPrAction({ item: handedOff, ignored: false, active: false, config: cfg, nowMs: at(24) })).toEqual({ kind: "author_reminder", headSha: "abcdef1234567890", waitingSince: t0, hoursWaiting: 24 });
      expect(decideNextPrAction({ item: { ...handedOff, reminderSentForWaitingSince: t0 }, ignored: false, active: false, config: cfg, nowMs: at(48) })).toMatchObject({ kind: "maintainer_takeover", reason: "authorTimeout", takeoverRounds: 0, finalizing: false });

      // Even if a prior takeover already touched this headSha with unexhausted rounds, reviewRoundLimit handoff still counts 24h -> 48h takeover.
      const priorTakeover = { ...handedOff, takeoverRounds: 1, lastTakeoverSha: "abcdef1234567890" };
      expect(decideNextPrAction({ item: priorTakeover, ignored: false, active: false, config: cfg, nowMs: at(24) })).toEqual({ kind: "author_reminder", headSha: "abcdef1234567890", waitingSince: t0, hoursWaiting: 24 });
      expect(decideNextPrAction({ item: { ...priorTakeover, reminderSentForWaitingSince: t0 }, ignored: false, active: false, config: cfg, nowMs: at(48) })).toMatchObject({ kind: "maintainer_takeover", reason: "authorTimeout", takeoverRounds: 1, finalizing: false });
      // Non-handed-off PR with lastTakeoverSha === headSha keeps alreadyTakenOver guard.
      expect(decideNextPrAction({ item: { ...priorTakeover, roundLimitHandoffSha: undefined }, ignored: false, active: false, config: cfg, nowMs: at(48) })).toEqual({ kind: "skip", reason: "alreadyTakenOver" });

      // After exhausted takeover rounds (3 > 2) or protected paths -> permanent stop until new commit.
      expect(decideNextPrAction({ item: { ...handedOff, takeoverRounds: 3 }, ignored: false, active: false, config: cfg, nowMs: at(72) })).toEqual({ kind: "skip", reason: "roundLimitHandoff" });
      expect(decideNextPrAction({ item: { ...handedOff, prFiles: [".github/workflows/ci.yml"] }, ignored: false, active: false, config: cfg, nowMs: at(72) })).toEqual({ kind: "skip", reason: "roundLimitHandoff" });
    });
  });
});
