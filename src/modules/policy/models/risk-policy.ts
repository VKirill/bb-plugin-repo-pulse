import { z } from "zod";
import type { PrAutomation } from "../../settings/index";

export const riskLaneSchema = z.enum(["green_lane", "yellow_lane"]);
export type RiskLane = z.infer<typeof riskLaneSchema>;

export const reviewVerdictSchema = z.enum([
  "approve_auto",
  "request_changes",
  "needs_owner",
]);
export type ReviewVerdict = z.infer<typeof reviewVerdictSchema>;

export type PrRiskInput = {
  author: string;
  owner: string;
  changedFiles: string[];
  changedLines: number;
  checksState: "pending" | "passing" | "failing" | "none";
  checksAwaitingApproval?: boolean;
  missingRequiredChecks?: string[];
  reviewVerdict?: ReviewVerdict;
  isDraft?: boolean;
  isMarketplace?: boolean;
  ownerApprovedMergeSha?: string;
  headSha?: string;
  policy: PrAutomation;
};

export type PrRiskEvaluation = {
  eligibleForAutoMerge: boolean;
  reasons: string[];
};

const normalizePath = (value: string) => {
  let normalized = value.replace(/\\/g, "/");
  while (normalized.startsWith("./")) normalized = normalized.slice(2);
  while (normalized.startsWith("/")) normalized = normalized.slice(1);
  return normalized;
};

const hasSensitiveFileName = (filePath: string) => {
  const fileName = normalizePath(filePath).split("/").pop()?.toLowerCase() ?? "";
  return (
    fileName === ".env" ||
    fileName.startsWith(".env.") ||
    fileName.includes("secret") ||
    fileName.includes("credential") ||
    fileName.endsWith(".pem") ||
    fileName.endsWith(".key")
  );
};

export function isProtectedPath(
  filePath: string,
  protectedPaths: string[],
): boolean {
  if (hasSensitiveFileName(filePath)) return true;
  const normalizedFile = normalizePath(filePath);
  return protectedPaths.some((entry) => {
    const normalizedEntry = normalizePath(entry);
    if (!normalizedEntry) return false;
    if (normalizedEntry.endsWith("/"))
      return normalizedFile.startsWith(normalizedEntry);
    return normalizedFile === normalizedEntry;
  });
}

export function isOwnerAuthor(author: string, owner: string): boolean {
  const normalizedAuthor = author.trim().toLowerCase();
  const normalizedOwner = owner.trim().toLowerCase();
  return !!normalizedAuthor && normalizedAuthor === normalizedOwner;
}

export function isTrustedAuthor(
  author: string,
  owner: string,
  trustedAuthors: string[],
): boolean {
  const normalizedAuthor = author.trim().toLowerCase();
  if (!normalizedAuthor) return false;
  return [owner, ...trustedAuthors].some(
    (trusted) => trusted.trim().toLowerCase() === normalizedAuthor,
  );
}

/**
 * True when an external author (not owner and not in trustedAuthors) modifies
 * any protected path. Review and author feedback still proceed normally; only
 * fixer takeover and automatic merge are stopped (unless owner approved the head
 * SHA for merge).
 */
export function hasExternalProtectedPaths(
  item: { author: string; prFiles?: string[] },
  config: {
    owner: string;
    prAutomation: Pick<PrAutomation, "trustedAuthors" | "protectedPaths">;
  },
): boolean {
  if (
    isTrustedAuthor(
      item.author,
      config.owner,
      config.prAutomation.trustedAuthors,
    )
  ) {
    return false;
  }
  return (item.prFiles ?? []).some((file) =>
    isProtectedPath(file, config.prAutomation.protectedPaths),
  );
}

export function evaluatePrRisk(input: PrRiskInput): PrRiskEvaluation {
  const { policy } = input;
  const reasons: string[] = [];
  if (!policy.enabled) reasons.push("prAutomationDisabled");
  if (!policy.autoMergeGreenLane) reasons.push("autoMergeDisabled");
  if (input.isMarketplace) reasons.push("marketplacePr");
  if (input.isDraft) reasons.push("draftPr");
  const trusted = isTrustedAuthor(
    input.author,
    input.owner,
    policy.trustedAuthors,
  );
  const ownerApproved =
    !!input.ownerApprovedMergeSha &&
    !!input.headSha &&
    input.ownerApprovedMergeSha === input.headSha;
  if (!trusted && !ownerApproved) {
    for (const file of input.changedFiles) {
      if (isProtectedPath(file, policy.protectedPaths)) {
        reasons.push(`protectedPath:${file}`);
      }
    }
  }
  if (
    input.checksState !== "passing" ||
    (input.missingRequiredChecks?.length ?? 0) > 0
  )
    reasons.push("checksNotPassing");
  if (input.checksAwaitingApproval) reasons.push("checksAwaitingApproval");
  if (input.reviewVerdict !== "approve_auto") reasons.push("reviewNotApproved");
  return {
    eligibleForAutoMerge: reasons.length === 0,
    reasons,
  };
}

export function shouldSendFailureFeedback(
  state: {
    headSha?: string;
    lastFeedbackSha?: string;
    prChecksState?: "pending" | "passing" | "failing" | "none";
    checksAwaitingApproval?: boolean;
    closed?: boolean;
    ignored?: boolean;
    active?: boolean;
    awaitingDecision?: boolean;
  },
  policy: PrAutomation,
): boolean {
  return (
    policy.enabled &&
    policy.autoFeedbackOnFailure &&
    !state.closed &&
    !state.ignored &&
    !state.active &&
    !state.awaitingDecision &&
    !state.checksAwaitingApproval &&
    state.prChecksState === "failing" &&
    !!state.headSha &&
    state.lastFeedbackSha !== state.headSha
  );
}

export function shouldRunReview(
  state: {
    headSha?: string;
    lastReviewedSha?: string;
    prChecksState?: "pending" | "passing" | "failing" | "none";
    closed?: boolean;
    ignored?: boolean;
    active?: boolean;
    awaitingDecision?: boolean;
  },
  policy: PrAutomation,
): boolean {
  const checksReady =
    state.prChecksState === "passing" ||
    (policy.reviewWhenNoChecks && state.prChecksState === "none");
  return (
    policy.enabled &&
    policy.autoReviewOnGreen &&
    !state.closed &&
    !state.ignored &&
    !state.active &&
    !state.awaitingDecision &&
    checksReady &&
    !!state.headSha &&
    state.lastReviewedSha !== state.headSha
  );
}

// Risk reasons Repo Pulse resolves on its own (the maintainer stage approves
// fork workflow runs, waits for checks and runs test-bench). A review that
// escalated to the owner while one of these was present is re-run once per
// head SHA instead of leaving the PR parked for the owner.
const selfResolvedEscalationReasons = new Set(["checksAwaitingApproval"]);

export function shouldRereviewOwnerEscalation(
  state: {
    headSha?: string;
    lastReviewedSha?: string;
    escalationRereviewSha?: string;
    reviewVerdict?: ReviewVerdict;
    riskReasons?: string[];
    prChecksState?: "pending" | "passing" | "failing" | "none";
    status?: string;
    decision?: string;
    closed?: boolean;
    ignored?: boolean;
    active?: boolean;
  },
  policy: PrAutomation,
): boolean {
  const checksReady =
    state.prChecksState === "passing" ||
    (policy.reviewWhenNoChecks && state.prChecksState === "none");
  return (
    policy.enabled &&
    policy.autoReviewOnGreen &&
    !state.closed &&
    !state.ignored &&
    !state.active &&
    !state.decision &&
    state.status === "awaiting_decision" &&
    state.reviewVerdict === "needs_owner" &&
    checksReady &&
    !!state.headSha &&
    state.lastReviewedSha === state.headSha &&
    state.escalationRereviewSha !== state.headSha &&
    (state.riskReasons ?? []).some((reason) =>
      selfResolvedEscalationReasons.has(reason),
    )
  );
}

export type PendingTakeoverAction = "merge" | "review" | "refix" | "wait";

/**
 * Next step for a PR whose maintainer fix stage reported `ready`: merge an
 * unchanged head the reviewer already approved, send failing checks back to
 * the fixer, otherwise let the independent reviewer verify the head first.
 */
export function pendingTakeoverAction(state: {
  headSha?: string;
  lastReviewedSha?: string;
  reviewVerdict?: ReviewVerdict;
  prChecksState?: "pending" | "passing" | "failing" | "none";
}): PendingTakeoverAction {
  if (!state.headSha) return "wait";
  if (state.prChecksState === "failing") return "refix";
  if (
    state.headSha === state.lastReviewedSha &&
    state.reviewVerdict === "approve_auto"
  )
    return state.prChecksState === "passing" ? "merge" : "wait";
  if (state.prChecksState === "passing" || state.prChecksState === "none")
    return "review";
  return "wait";
}

export function reviewRoundLimitReached(
  reviewRounds: number | undefined,
  policy: PrAutomation,
): boolean {
  return (reviewRounds ?? 0) >= policy.maxReviewRounds;
}

// Reasons that must never be overridden by a maintainer takeover: the owner
// disabled automation/merging, the PR is a draft or a marketplace entry, the
// reviewed commit is no longer the PR head, or an external PR touches a
// protected path.
const takeoverVetoReasons = new Set([
  "prAutomationDisabled",
  "autoMergeDisabled",
  "draftPr",
  "marketplacePr",
  "headShaChanged",
]);

export function hasTakeoverVetoReason(riskReasons: string[]): boolean {
  return riskReasons.some(
    (reason) =>
      takeoverVetoReasons.has(reason) || reason.startsWith("protectedPath:"),
  );
}

export type TakeoverReason =
  | "ownerPr"
  | "authorRequested"
  | "authorTimeout"
  | "reviewRoundLimit"
  | "minorFix"
  | "checksFailing"
  | "cleanReviewBlockedByPolicy"
  | "blockingFindings";

/**
 * Decide whether Repo Pulse stops sending work back to the author or the owner
 * and lets a maintainer agent finish, verify, merge and release the PR itself.
 * `needs_owner` (product/scope/security decisions) and unparsed verdicts stay
 * with the owner.
 */
export function maintainerTakeoverReason(
  input: {
    verdict?: ReviewVerdict;
    riskReasons: string[];
    reviewRounds?: number;
    checksFailing?: boolean;
  },
  policy: PrAutomation,
): TakeoverReason | undefined {
  if (!policy.enabled || !policy.maintainerTakeover) return undefined;
  if (hasTakeoverVetoReason(input.riskReasons)) return undefined;
  if (input.checksFailing) return "checksFailing";
  if (input.verdict === "approve_auto") return "cleanReviewBlockedByPolicy";
  if (input.verdict === "request_changes") return "blockingFindings";
  // Called before a review (no verdict yet) when the author keeps pushing.
  if (
    input.verdict === undefined &&
    reviewRoundLimitReached(input.reviewRounds, policy)
  )
    return "reviewRoundLimit";
  return undefined;
}

/**
 * A PR reviewed before takeover existed (or while it was off) keeps waiting
 * for an author who may never return. Resume it once per head SHA.
 */
export function resumableTakeoverReason(
  state: {
    headSha?: string;
    lastReviewedSha?: string;
    lastTakeoverSha?: string;
    reviewVerdict?: ReviewVerdict;
    riskReasons?: string[];
    status?: string;
    decision?: string;
    closed?: boolean;
    ignored?: boolean;
    active?: boolean;
  },
  policy: PrAutomation,
): TakeoverReason | undefined {
  if (
    state.closed ||
    state.ignored ||
    state.active ||
    state.decision ||
    !state.headSha ||
    state.lastReviewedSha !== state.headSha ||
    state.lastTakeoverSha === state.headSha ||
    (state.riskReasons ?? []).includes("takeoverBlocked")
  )
    return undefined;
  const parked =
    (state.reviewVerdict === "request_changes" && state.status === "waiting") ||
    (state.reviewVerdict === "approve_auto" &&
      state.status === "awaiting_decision");
  if (!parked) return undefined;
  return maintainerTakeoverReason(
    { verdict: state.reviewVerdict, riskReasons: state.riskReasons ?? [] },
    policy,
  );
}

export function shouldRunPostMergeRelease(
  state: {
    closed?: boolean;
    ignored?: boolean;
    active?: boolean;
    mergedAt?: string;
    mergeCommitSha?: string;
    releasedMergeSha?: string;
    status?: string;
  },
  policy: PrAutomation,
): boolean {
  return (
    policy.enabled &&
    policy.autoReleaseOnMergedPr &&
    !!state.closed &&
    !state.ignored &&
    !state.active &&
    state.status !== "done" &&
    state.status !== "muted" &&
    state.status !== "rejected" &&
    state.status !== "awaiting_decision" &&
    !!state.mergedAt &&
    !!state.mergeCommitSha &&
    state.releasedMergeSha !== state.mergeCommitSha
  );
}
