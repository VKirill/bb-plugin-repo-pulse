import { isPrConflicted, type Item } from "../../activity/index";
import type { Config } from "../../settings/index";
import {
  evaluatePrRisk,
  hasExternalProtectedPaths,
  isOwnerAuthor,
  pendingTakeoverAction,
  reviewRoundLimitReached,
  shouldRereviewOwnerEscalation,
  shouldRunPostMergeRelease,
  shouldRunReview,
  type PendingTakeoverAction,
  type PrRiskEvaluation,
  type TakeoverReason,
} from "./risk-policy";

export type ScreeningReason = "draft" | "conflict" | "checks_failing";

export type DecideNextPrActionInput = {
  item: Item;
  ignored: boolean;
  active: boolean;
  config: Config;
  nowMs?: number;
};

export type PrNextAction =
  | { kind: "skip"; reason?: string }
  | {
      kind: "screen_comment";
      reason: ScreeningReason;
      headSha: string;
    }
  | { kind: "recheck_mergeable"; headSha: string }
  | {
      kind: "author_reminder";
      headSha: string;
      waitingSince: string;
      hoursWaiting: number;
    }
  | {
      kind: "pending_takeover";
      action: Exclude<PendingTakeoverAction, "wait">;
      headSha: string;
      riskReasons: string[];
    }
  | { kind: "post_merge_release"; mergeCommitSha: string }
  | { kind: "handoff_author"; headSha: string; reason: "takeoverRoundLimit" | "reviewRoundLimit"; rereviewPatch: Partial<Item> }
  | {
      kind: "maintainer_takeover";
      headSha: string;
      reason: TakeoverReason;
      fromFailure: boolean;
      rereviewPatch: Partial<Item>;
      takeoverRounds: number;
      finalizing: boolean;
    }
  | {
      kind: "review";
      headSha: string;
      rereview: boolean;
      rereviewPatch: Partial<Item>;
      riskHint: PrRiskEvaluation;
    };

export function isPrAutomationCandidate(item: Item): boolean {
  return (
    item.kind === "pr" &&
    item.sourceRepo !== "get-bb/marketplace" &&
    !["muted", "done", "rejected"].includes(item.status) &&
    (!item.closed || (!!item.mergedAt && !!item.mergeCommitSha))
  );
}

export function decideNextPrAction(
  input: DecideNextPrActionInput,
): PrNextAction {
  const { item, ignored, active, config } = input;
  if (!config.prAutomation.enabled || ignored) return { kind: "skip" };

  if (item.kind === "ci") {
    return { kind: "skip", reason: "mainFixRemoved" };
  }

  if (item.kind !== "pr") return { kind: "skip" };

  const postMergeRelease = shouldRunPostMergeRelease(
    {
      closed: item.closed,
      ignored,
      active,
      mergedAt: item.mergedAt,
      mergeCommitSha: item.mergeCommitSha,
      releasedMergeSha: item.releasedMergeSha,
      status: item.status,
    },
    config.prAutomation,
  );
  if (postMergeRelease) {
    return {
      kind: "post_merge_release",
      mergeCommitSha: item.mergeCommitSha!,
    };
  }

  if (item.closed) return { kind: "skip" };

  if (
    item.takeoverPending &&
    !active &&
    !item.closed &&
    !ignored &&
    !item.decision &&
    item.status !== "awaiting_decision" &&
    !item.isDraft
  ) {
    const action = pendingTakeoverAction(item);
    if (action === "wait") return { kind: "skip" };
    if (action === "refix" && (item.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds)
      return { kind: "handoff_author", headSha: item.headSha!, reason: "takeoverRoundLimit", rereviewPatch: {} };
    const liveRisk = evaluatePrRisk({
      author: item.author,
      owner: config.owner,
      changedFiles: item.prFiles ?? [],
      changedLines: item.prChangedLines ?? 0,
      checksState: item.prChecksState ?? "pending",
      checksAwaitingApproval: item.checksAwaitingApproval,
      reviewVerdict: "approve_auto",
      isDraft: item.isDraft,
      isMarketplace: false,
      ownerApprovedMergeSha: item.ownerApprovedMergeSha,
      headSha: item.headSha,
      policy: config.prAutomation,
    });
    const riskReasons = [
      ...new Set([...(item.riskReasons ?? []), ...liveRisk.reasons]),
    ];
    return {
      kind: "pending_takeover",
      action,
      headSha: item.headSha!,
      riskReasons,
    };
  }

  if (active || item.decision || !item.headSha) return { kind: "skip" };

  const headSha = item.headSha;
  const isOwner = isOwnerAuthor(item.author, config.owner);
  const externalProtected = hasExternalProtectedPaths(item, config);
  const conflicted = isPrConflicted(item);
  const mergeableUnknown = !conflicted && (item.mergeable === null || item.mergeableState === "unknown");
  const takeoverAllowed =
    config.prAutomation.maintainerTakeover &&
    !externalProtected &&
    !item.isDraft;
  const takeoverRounds = item.takeoverRounds ?? 0;
  const handedOff = item.roundLimitHandoffSha === headSha;
  if (handedOff && (!takeoverAllowed || takeoverRounds > config.prAutomation.maxTakeoverRounds)) return { kind: "skip", reason: "roundLimitHandoff" };

  const tryTakeover = (
    reason: TakeoverReason,
    fromFailure: boolean,
    rereviewPatch: Partial<Item> = {},
  ): PrNextAction =>
    takeoverRounds > config.prAutomation.maxTakeoverRounds
      ? { kind: "handoff_author", headSha, reason: "takeoverRoundLimit", rereviewPatch }
      : mergeableUnknown
        ? { kind: "recheck_mergeable", headSha }
        : { kind: "maintainer_takeover", headSha, reason, fromFailure, rereviewPatch, takeoverRounds, finalizing: takeoverRounds === config.prAutomation.maxTakeoverRounds };

  const policyRisk = evaluatePrRisk({
    author: item.author,
    owner: config.owner,
    changedFiles: item.prFiles ?? [],
    changedLines: item.prChangedLines ?? 0,
    checksState: item.prChecksState ?? "pending",
    checksAwaitingApproval: item.checksAwaitingApproval,
    reviewVerdict: "approve_auto",
    isDraft: item.isDraft,
    isMarketplace: false,
    ownerApprovedMergeSha: item.ownerApprovedMergeSha,
    headSha,
    policy: config.prAutomation,
  });

  // Self-resolved escalation re-review (e.g. fork workflow runs awaiting approval).
  if (
    !item.isDraft &&
    !conflicted &&
    shouldRereviewOwnerEscalation(
      {
        headSha,
        lastReviewedSha: item.lastReviewedSha,
        escalationRereviewSha: item.escalationRereviewSha,
        reviewVerdict: item.reviewVerdict,
        riskReasons: item.riskReasons,
        prChecksState: item.prChecksState,
        status: item.status,
        decision: item.decision,
        closed: item.closed,
        ignored,
        active,
      },
      config.prAutomation,
    )
  ) {
    if (mergeableUnknown) return { kind: "recheck_mergeable", headSha };
    return {
      kind: "review",
      headSha,
      rereview: true,
      rereviewPatch: { escalationRereviewSha: headSha },
      riskHint: policyRisk,
    };
  }

  if (item.status === "awaiting_decision") return { kind: "skip" };

  // Step 1 — Non-LLM Screening (0 LLM calls).
  if (item.isDraft) {
    if (item.lastFeedbackSha !== headSha) {
      return { kind: "screen_comment", reason: "draft", headSha };
    }
    return { kind: "skip", reason: "draft" };
  }

  const failingChecks = item.prChecksState === "failing";
  if (failingChecks && item.checksAwaitingApproval) {
    // Never blame a fork author when checks are waiting for maintainer approval.
    return { kind: "skip", reason: "checksAwaitingApproval" };
  }

  if (conflicted) {
    if (!handedOff && item.lastFeedbackSha !== headSha) {
      return { kind: "screen_comment", reason: "conflict", headSha };
    }
    if (item.status !== "waiting") {
      return { kind: "skip", reason: "conflict" };
    }
  } else if (!handedOff && failingChecks) {
    if (isOwner && takeoverAllowed) {
      if (
        item.lastTakeoverSha === headSha ||
        (item.riskReasons ?? []).includes("takeoverBlocked")
      ) {
        return { kind: "skip", reason: "alreadyTakenOver" };
      }
      return tryTakeover("checksFailing", true);
    }
    if (item.lastFeedbackSha !== headSha) {
      if (config.prAutomation.autoFeedbackOnFailure) {
        return { kind: "screen_comment", reason: "checks_failing", headSha };
      }
      return { kind: "skip", reason: "checksFailing" };
    }
    if (item.status !== "waiting") {
      return { kind: "skip", reason: "checksFailing" };
    }
  }

  // Step 2–3 — Model Review (every new commit + green checks).
  if (
    !handedOff &&
    !conflicted &&
    !failingChecks &&
    shouldRunReview(
      {
        headSha,
        lastReviewedSha: item.lastReviewedSha,
        prChecksState: item.prChecksState,
        closed: item.closed,
        ignored,
        active,
        awaitingDecision: false,
      },
      config.prAutomation,
    )
  ) {
    if (mergeableUnknown) return { kind: "recheck_mergeable", headSha };
    if (reviewRoundLimitReached(item.reviewRounds, config.prAutomation)) {
      return takeoverAllowed
        ? tryTakeover("reviewRoundLimit", false)
        : { kind: "handoff_author", headSha, reason: "reviewRoundLimit", rereviewPatch: {} };
    }
    return {
      kind: "review",
      headSha,
      rereview: false,
      rereviewPatch: {},
      riskHint: policyRisk,
    };
  }

  // Step 4 — Author-First Wait, 24h Reminder, and Gated Fixer Takeover.
  const waitingAfterReview =
    item.status === "waiting" &&
    item.lastReviewedSha === headSha &&
    item.reviewVerdict === "request_changes";
  const waitingAfterScreening =
    item.status === "waiting" &&
    item.lastFeedbackSha === headSha &&
    (conflicted || (failingChecks && !item.checksAwaitingApproval));

  if (waitingAfterReview || waitingAfterScreening || (handedOff && item.status === "waiting")) {
    if (takeoverRounds > config.prAutomation.maxTakeoverRounds)
      return { kind: "handoff_author", headSha, reason: "takeoverRoundLimit", rereviewPatch: {} };
    if (!takeoverAllowed && reviewRoundLimitReached(item.reviewRounds, config.prAutomation))
      return { kind: "handoff_author", headSha, reason: "reviewRoundLimit", rereviewPatch: {} };
    if (
      (!handedOff && item.lastTakeoverSha === headSha) ||
      (item.riskReasons ?? []).includes("takeoverBlocked")
    ) {
      return { kind: "skip", reason: "alreadyTakenOver" };
    }

    if (isOwner && !handedOff) {
      if (takeoverAllowed) {
        return tryTakeover("ownerPr", failingChecks);
      }
      return { kind: "skip", reason: "waitingForAuthor" };
    }

    if (externalProtected) {
      return { kind: "skip", reason: "protectedPaths" };
    }

    const waitingAnchor = item.waitingSince ?? item.lastAuthorActivityAt;
    const now = input.nowMs ?? Date.now();
    const anchorMs = waitingAnchor ? Date.parse(waitingAnchor) : NaN;
    const elapsedHours = Number.isFinite(anchorMs)
      ? Math.max(0, (now - anchorMs) / 3_600_000)
      : 0;

    if (takeoverAllowed) {
      const openFindings = (item.reviewFindings ?? []).filter(
        (finding) => finding.status === "open",
      );
      let triggerReason: TakeoverReason | undefined;
      if (item.authorRequestedTakeover === true) {
        triggerReason = "authorRequested";
      } else if (!handedOff && reviewRoundLimitReached(item.reviewRounds, config.prAutomation)) {
        triggerReason = "reviewRoundLimit";
      } else if (
        waitingAnchor &&
        elapsedHours >= config.prAutomation.authorTakeoverHours
      ) {
        triggerReason = "authorTimeout";
      } else if (
        !handedOff &&
        item.reviewVerdict === "request_changes" &&
        openFindings.length === 1 &&
        openFindings[0].source === "code" &&
        (item.reviewRounds ?? 0) >= 2
      ) {
        triggerReason = "minorFix";
      } else if (!handedOff && takeoverRounds >= config.prAutomation.maxTakeoverRounds) {
        triggerReason = "blockingFindings";
      }

      if (triggerReason) {
        return tryTakeover(triggerReason, failingChecks);
      }

      if (
        waitingAnchor &&
        elapsedHours >= config.prAutomation.authorReminderHours &&
        item.reminderSentForWaitingSince !== waitingAnchor
      ) {
        return {
          kind: "author_reminder",
          headSha,
          waitingSince: waitingAnchor,
          hoursWaiting: Math.floor(elapsedHours),
        };
      }
    }

    return { kind: "skip", reason: "waitingForAuthor" };
  }

  return { kind: "skip" };
}
