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
  it("accepts open non-draft non-marketplace PRs, merged PRs awaiting release, and open CI runs", () => {
    expect(isPrAutomationCandidate(makePr())).toBe(true);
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
    expect(isPrAutomationCandidate(makeCi())).toBe(true);
  });

  it("rejects draft PRs, marketplace PRs, resolved PRs, unmerged closed PRs, and closed CI runs", () => {
    expect(isPrAutomationCandidate(makePr({ isDraft: true }))).toBe(false);
    expect(
      isPrAutomationCandidate(makePr({ sourceRepo: "get-bb/marketplace" })),
    ).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "done" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "muted" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ status: "rejected" }))).toBe(false);
    expect(isPrAutomationCandidate(makePr({ closed: true }))).toBe(false);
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

  describe("main_fix", () => {
    it("dispatches main_fix for failing CI when autoFixMainFailures is enabled", () => {
      const ci = makeCi();
      expect(
        decideNextPrAction({
          item: ci,
          ignored: false,
          active: false,
          config: makeConfig({ autoFixMainFailures: true }),
        }),
      ).toEqual({ kind: "main_fix", headSha: ci.headSha });
    });

    it("skips CI when autoFixMainFailures is disabled or SHA already fixed", () => {
      const ci = makeCi();
      expect(
        decideNextPrAction({
          item: ci,
          ignored: false,
          active: false,
          config: makeConfig({ autoFixMainFailures: false }),
        }),
      ).toEqual({ kind: "skip" });
      expect(
        decideNextPrAction({
          item: makeCi({ lastFixSha: ci.headSha }),
          ignored: false,
          active: false,
          config: makeConfig({ autoFixMainFailures: true }),
        }),
      ).toEqual({ kind: "skip" });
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
        riskReasons: ["diffTooLarge"],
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
        riskReasons: ["diffTooLarge"],
      });
    });

    it("returns refix when checks are failing", () => {
      const item = makePr({
        takeoverPending: true,
        status: "waiting",
        prChecksState: "failing",
        riskReasons: ["diffTooLarge"],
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
        expect(result.riskReasons).toContain("diffTooLarge");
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

  describe("failure_feedback", () => {
    it("dispatches failure_feedback when checks fail and takeover is disabled", () => {
      const item = makePr({ prChecksState: "failing" });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({
            autoFeedbackOnFailure: true,
            maintainerTakeover: false,
          }),
        }),
      ).toEqual({
        kind: "failure_feedback",
        headSha: "abcdef1234567890",
      });
    });
  });

  describe("review and rereview", () => {
    it("dispatches initial review on green checks", () => {
      const item = makePr({ prChecksState: "passing" });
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
        expect(result.riskHint.lane).toBe("green_lane");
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
  });

  describe("maintainer_takeover", () => {
    it("takes over when checks are failing and takeover is enabled", () => {
      const item = makePr({ prChecksState: "failing" });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({
            autoFeedbackOnFailure: true,
            maintainerTakeover: true,
          }),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "checksFailing",
        fromFailure: true,
        rereviewPatch: {},
        takeoverRounds: 0,
      });
    });

    it("takes over on reviewRoundLimit when takeover is enabled", () => {
      const item = makePr({ reviewRounds: 3, prChecksState: "passing" });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({
            maintainerTakeover: true,
            maxReviewRounds: 3,
          }),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "reviewRoundLimit",
        fromFailure: false,
        rereviewPatch: {},
        takeoverRounds: 0,
      });
    });

    it("resumes a parked clean review blocked by policy", () => {
      const item = makePr({
        status: "awaiting_decision",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "approve_auto",
        prChangedLines: 500,
        riskReasons: ["diffTooLarge"],
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "cleanReviewBlockedByPolicy",
        fromFailure: false,
        rereviewPatch: {},
        takeoverRounds: 0,
      });
    });

    it("resumes a parked request_changes review with blockingFindings", () => {
      const item = makePr({
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "maintainer_takeover",
        headSha: "abcdef1234567890",
        reason: "blockingFindings",
        fromFailure: false,
        rereviewPatch: {},
        takeoverRounds: 0,
      });
    });
  });

  describe("takeover veto", () => {
    it("vetoes takeover for protected paths and falls back to failure_feedback or review", () => {
      const failingProtected = makePr({
        prChecksState: "failing",
        prFiles: [".github/workflows/ci.yml"],
      });
      expect(
        decideNextPrAction({
          item: failingProtected,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({
        kind: "failure_feedback",
        headSha: "abcdef1234567890",
      });

      const parkedProtected = makePr({
        status: "waiting",
        lastReviewedSha: "abcdef1234567890",
        reviewVerdict: "request_changes",
        prFiles: ["package.json"],
      });
      expect(
        decideNextPrAction({
          item: parkedProtected,
          ignored: false,
          active: false,
          config: makeConfig({ maintainerTakeover: true }),
        }),
      ).toEqual({ kind: "skip" });
    });

    it("vetoes takeover for untrusted authors when allowUntrustedGreenLane is false", () => {
      const externalFailing = makePr({
        author: "external-user",
        prChecksState: "failing",
      });
      expect(
        decideNextPrAction({
          item: externalFailing,
          ignored: false,
          active: false,
          config: makeConfig({
            maintainerTakeover: true,
            allowUntrustedGreenLane: false,
          }),
        }),
      ).toEqual({
        kind: "failure_feedback",
        headSha: "abcdef1234567890",
      });
    });
  });

  describe("round limit parking", () => {
    it("parks on review round limit when takeover is disabled or vetoed", () => {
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
        kind: "park_review_round_limit",
        headSha: "abcdef1234567890",
        rereviewPatch: {},
      });
    });

    it("parks on takeover round limit when takeoverRounds >= maxTakeoverRounds", () => {
      const item = makePr({
        prChecksState: "failing",
        takeoverRounds: 3,
      });
      expect(
        decideNextPrAction({
          item,
          ignored: false,
          active: false,
          config: makeConfig({
            maintainerTakeover: true,
            maxTakeoverRounds: 3,
          }),
        }),
      ).toEqual({
        kind: "park_takeover_round_limit",
        headSha: "abcdef1234567890",
        rereviewPatch: {},
        takeoverRounds: 3,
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
  });
});
