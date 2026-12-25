import type { Item } from "../../activity/index";
import type { Config } from "../../settings/index";
import {
  evaluatePrRisk,
  hasTakeoverVetoReason,
  maintainerTakeoverReason,
  pendingTakeoverAction,
  resumableTakeoverReason,
  reviewRoundLimitReached,
  shouldFixMainFailure,
  shouldRereviewOwnerEscalation,
  shouldRunPostMergeRelease,
  shouldRunReview,
  shouldSendFailureFeedback,
  type PendingTakeoverAction,
  type PrRiskEvaluation,
  type TakeoverReason,
} from "./risk-policy";

export type DecideNextPrActionInput = {
  item: Item;
  ignored: boolean;
  active: boolean;
  config: Config;
};

export type PrNextAction =
  | { kind: "skip" }
  | { kind: "main_fix"; headSha: string }
  | {
      kind: "pending_takeover";
      action: Exclude<PendingTakeoverAction, "wait">;
      headSha: string;
      riskReasons: string[];
    }
  | { kind: "post_merge_release"; mergeCommitSha: string }
  | {
      kind: "park_review_round_limit";
      headSha?: string;
      rereviewPatch: Partial<Item>;
    }
  | {
      kind: "park_takeover_round_limit";
      headSha: string;
      rereviewPatch: Partial<Item>;
      takeoverRounds: number;
    }
  | {
      kind: "maintainer_takeover";
      headSha: string;
      reason: TakeoverReason;
      fromFailure: boolean;
      rereviewPatch: Partial<Item>;
      takeoverRounds: number;
    }
  | { kind: "failure_feedback"; headSha: string }
  | {
      kind: "review";
      headSha: string;
      rereview: boolean;
      rereviewPatch: Partial<Item>;
      riskHint: PrRiskEvaluation;
    };

export function isPrAutomationCandidate(item: Item): boolean {
  return (
    (item.kind === "pr" &&
      item.sourceRepo !== "get-bb/marketplace" &&
      !item.isDraft &&
      !["muted", "done", "rejected"].includes(item.status) &&
      (!item.closed || (!!item.mergedAt && !!item.mergeCommitSha))) ||
    (item.kind === "ci" && !item.closed)
  );
}

export function decideNextPrAction(
  input: DecideNextPrActionInput,
): PrNextAction {
  const { item, ignored, active, config } = input;
  if (!config.prAutomation.enabled || ignored) return { kind: "skip" };

  if (item.kind === "ci") {
    if (
      shouldFixMainFailure(
        {
          kind: item.kind,
          headSha: item.headSha,
          lastFixSha: item.lastFixSha,
          status: item.status,
          closed: item.closed,
          ignored,
        },
        config.prAutomation,
      )
    ) {
      return { kind: "main_fix", headSha: item.headSha! };
    }
    return { kind: "skip" };
  }

  if (item.kind !== "pr") return { kind: "skip" };

  if (
    item.takeoverPending &&
    !active &&
    !item.closed &&
    !ignored &&
    !item.decision &&
    item.status !== "awaiting_decision"
  ) {
    const action = pendingTakeoverAction(item);
    if (action === "wait") return { kind: "skip" };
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

  const failure = shouldSendFailureFeedback(
    {
      headSha: item.headSha,
      lastFeedbackSha: item.lastFeedbackSha,
      prChecksState: item.prChecksState,
      closed: item.closed,
      ignored,
      active,
      awaitingDecision: item.status === "awaiting_decision",
    },
    config.prAutomation,
  );
  const firstReview =
    !failure &&
    shouldRunReview(
      {
        headSha: item.headSha,
        lastReviewedSha: item.lastReviewedSha,
        prChecksState: item.prChecksState,
        closed: item.closed,
        ignored,
        active,
        awaitingDecision: item.status === "awaiting_decision",
      },
      config.prAutomation,
    );
  // A needs_owner verdict caused only by something Repo Pulse resolves
  // itself (fork workflow runs awaiting approval) gets one re-review.
  const rereview =
    !failure &&
    !firstReview &&
    shouldRereviewOwnerEscalation(
      {
        headSha: item.headSha,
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
    );
  const review = firstReview || rereview;
  const rereviewPatch: Partial<Item> = rereview
    ? { escalationRereviewSha: item.headSha! }
    : {};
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
    policy: config.prAutomation,
  });
  const resumeReasons = [
    ...new Set([
      ...policyRisk.reasons,
      ...(item.riskReasons ?? []).filter(
        (reason) =>
          reason === "takeoverBlocked" || reason === "headShaChanged",
      ),
    ]),
  ];
  const resume =
    failure || review
      ? undefined
      : resumableTakeoverReason(
          {
            headSha: item.headSha,
            lastReviewedSha: item.lastReviewedSha,
            lastTakeoverSha: item.lastTakeoverSha,
            reviewVerdict: item.reviewVerdict,
            riskReasons: resumeReasons,
            status: item.status,
            decision: item.decision,
            closed: item.closed,
            ignored,
            active,
          },
          config.prAutomation,
        );
  if (!failure && !review && !resume) return { kind: "skip" };

  const takeover = hasTakeoverVetoReason(policyRisk.reasons)
    ? undefined
    : (resume ??
      maintainerTakeoverReason(
        {
          riskReasons: policyRisk.reasons,
          reviewRounds: item.reviewRounds,
          checksFailing: failure,
        },
        config.prAutomation,
      ));

  if (
    !takeover &&
    review &&
    reviewRoundLimitReached(item.reviewRounds, config.prAutomation)
  ) {
    return {
      kind: "park_review_round_limit",
      headSha: item.headSha,
      rereviewPatch,
    };
  }

  if (takeover) {
    const takeoverRounds = item.takeoverRounds ?? 0;
    if (takeoverRounds >= config.prAutomation.maxTakeoverRounds) {
      return {
        kind: "park_takeover_round_limit",
        headSha: item.headSha!,
        rereviewPatch,
        takeoverRounds,
      };
    }
    return {
      kind: "maintainer_takeover",
      headSha: item.headSha!,
      reason: takeover,
      fromFailure: failure,
      rereviewPatch,
      takeoverRounds,
    };
  }

  if (failure) {
    return {
      kind: "failure_feedback",
      headSha: item.headSha!,
    };
  }

  return {
    kind: "review",
    headSha: item.headSha!,
    rereview,
    rereviewPatch,
    riskHint: policyRisk,
  };
}
