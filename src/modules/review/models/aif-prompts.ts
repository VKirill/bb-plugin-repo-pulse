export type AifStage =
  | "analysis"
  | "decision_implement"
  | "review"
  | "takeover"
  | "main_fix"
  | "issue_autopilot"
  | "green_lane_merge"
  | "post_merge_release"
  | "failure_feedback";

const skillPath = (checkout: string, skill: string) =>
  `${checkout}/.claude/skills/${skill}/SKILL.md`;

export function repoPulseSkillFallbackPath(
  checkout: string,
  skillFallbackPath?: string,
  repo?: string,
  checkouts?: Record<string, string>,
): string {
  if (skillFallbackPath?.trim()) return skillFallbackPath.trim();
  if (checkouts) {
    for (const [entryRepo, entryPath] of Object.entries(checkouts)) {
      if (
        entryRepo.toLowerCase().endsWith("/bb-plugin-repo-pulse") &&
        entryPath.trim()
      ) {
        return `${entryPath.replace(/\/+$/, "")}/skills/repo-pulse/SKILL.md`;
      }
    }
  }
  const normalizedCheckout = checkout.replace(/\/+$/, "");
  const isRepoPulse =
    repo?.toLowerCase().endsWith("/bb-plugin-repo-pulse") ||
    normalizedCheckout.toLowerCase().endsWith("/bb-plugin-repo-pulse");
  return isRepoPulse
    ? `${normalizedCheckout}/skills/repo-pulse/SKILL.md`
    : "skills/repo-pulse/SKILL.md";
}

export function aifContextPaths(checkout: string): string {
  return [
    `AI FACTORY CONTEXT: when ${checkout}/.ai-factory/ or ${checkout}/.claude/skills/ exist, read ${checkout}/.ai-factory/config.yaml, ${checkout}/.ai-factory/DESCRIPTION.md, ${checkout}/.ai-factory/ARCHITECTURE.md (Structured Modules rules), ${checkout}/.ai-factory/RULES.md, ${checkout}/.ai-factory/rules/base.md, and ${checkout}/.ai-factory/skill-context/global-skill-context.md by absolute path from ${checkout}.`,
    `Also read the stage-specific ${checkout}/.ai-factory/skill-context/aif-*/SKILL.md files that apply. Temporary git worktrees do not contain untracked .ai-factory/ or .claude/skills/ directories, so use these absolute ${checkout} paths instead of looking for copies inside the worktree.`,
    `Never commit .ai-factory/, .ai-factory.json, .claude/, or .bb/.`,
  ].join("\n");
}

const regressionFixCycle = (
  checkout: string,
  structuredChange: "larger" | "small",
) =>
  `Follow ${skillPath(checkout, "aif-fix")} regression-first: reproduce each blocking defect or check failure with a failing test, apply the minimal root-cause fix, and re-run it. ${
    structuredChange === "larger"
      ? `When a larger structured change is required, follow ${skillPath(checkout, "aif-plan")} and then ${skillPath(checkout, "aif-implement")}.`
      : `For small safe improvements, follow ${skillPath(checkout, "aif-plan")} and then ${skillPath(checkout, "aif-implement")}.`
  } Apply the applicable ${checkout}/.ai-factory/skill-context/aif-*/SKILL.md context.`;

const isolatedWorktreeRule = (checkout: string) =>
  `Keep all file edits inside the temporary git worktree and never mutate ${checkout}: do NOT run bb plugin run aif-chat spawn-worker or bring-back, because they copy or write ${checkout}; this isolated worktree rule overrides /aif-implement's "no own worktrees" rule for this stage.`;

const verificationCycle = (checkout: string, reviewOwnCommits: boolean) =>
  `Before pushing or merging, run ${skillPath(checkout, "aif-verify")} and ${skillPath(checkout, "aif-security-checklist")}${reviewOwnCommits ? `, plus ${skillPath(checkout, "aif-review")} on your own maintainer commits` : ""}. Read-only bb plugin run aif-chat spawn-checker --role verify${reviewOwnCommits ? " or --role review" : ""} is allowed only when the brief passes the absolute temporary worktree path, the target headSha, and the ${checkout} context paths; otherwise run the checks directly. Never call aif_chat_status.`;

export function aifStageGuidance(stage: AifStage, checkout: string): string {
  switch (stage) {
    case "review":
      return `Execute ${skillPath(checkout, "aif-review")} and ${skillPath(checkout, "aif-security-checklist")}, and apply ${checkout}/.ai-factory/skill-context/aif-review/SKILL.md. Delegated read-only review via bb plugin run aif-chat spawn-checker --role review is permitted when configured; if it returns delegated: false or fails, execute the review directly. The delegation brief must pass the PR URL, the exact headSha, and the ${checkout} skill/context paths. Map gates strictly: approve_auto is permitted ONLY when both /aif-review and /aif-security-checklist gates have blocking: false and no status: "fail". Never call aif_chat_status.`;
    case "takeover":
      return `${regressionFixCycle(checkout, "larger")} Use it for review blockers and CI failures. ${isolatedWorktreeRule(checkout)} ${verificationCycle(checkout, true)} Format commits according to ${skillPath(checkout, "aif-commit")} while preserving the author's commits and attribution.`;
    case "main_fix":
    case "issue_autopilot":
      return `${regressionFixCycle(checkout, "small")} ${isolatedWorktreeRule(checkout)} ${verificationCycle(checkout, false)} Format commits according to ${skillPath(checkout, "aif-commit")}.`;
    case "analysis":
      return `Perform read-only analysis guided by ${skillPath(checkout, "aif-review")}, ${skillPath(checkout, "aif-security-checklist")}, and ${checkout}/.ai-factory/skill-context/aif-review/SKILL.md. Make no file, Git, or GitHub writes. Never call aif_chat_status.`;
    case "decision_implement":
      return `Follow ${skillPath(checkout, "aif-fix")}, or ${skillPath(checkout, "aif-plan")} -> ${skillPath(checkout, "aif-implement")} -> ${skillPath(checkout, "aif-verify")} -> ${skillPath(checkout, "aif-commit")}, applying the applicable ${checkout}/.ai-factory/skill-context/aif-*/SKILL.md context. Keep ${checkout} safe when using a worktree: never run bb plugin run aif-chat spawn-worker or bring-back against ${checkout} while editing in a /tmp worktree. Never emit aif_chat_status.`;
    case "green_lane_merge":
    case "post_merge_release":
      return `Respect ${checkout}/.ai-factory/ARCHITECTURE.md, ${checkout}/.ai-factory/rules/base.md, and the applicable ${checkout}/.ai-factory/skill-context/aif-*/SKILL.md context. Apply ${skillPath(checkout, "aif-security-checklist")} release hygiene. Never call aif_chat_status.`;
    case "failure_feedback":
      return `Perform a read-only failure diagnosis. Inspect logs, check output, and repository context without file, Git, or GitHub writes beyond the authorized feedback comment. Never call aif_chat_status.`;
  }
}

export function aifGateMarkerRule(
  markerInstruction: string,
  allowGateFence = true,
): string {
  if (!allowGateFence)
    return `${markerInstruction} Place the exact standalone REPO_PULSE_VERDICT: / REPO_PULSE_RESULT: line as the final standalone line of the final assistant message.`;
  return `${markerInstruction} Place the exact standalone REPO_PULSE_VERDICT: / REPO_PULSE_RESULT: line in the final assistant message. If an AI Factory gate skill (/aif-review, /aif-security-checklist, /aif-verify) produced a fenced aif-gate-result JSON block, place the standalone REPO_PULSE_* marker line immediately before that final aif-gate-result fenced JSON block, with nothing after the gate fence, in the same final message; if no gate block was produced, make the REPO_PULSE_* line the final line. Never emit aif_chat_status preview directives.`;
}

const defectFailureKinds =
  "PR code/build/test/bundle/startup failures (npm run typecheck, npm test, bb plugin build, load built bundles, clean BB: status running)";
const infrastructureFailureKinds =
  "infrastructure/transport/clone/checkout/Filename too long failures";

export function forkSafeTestBenchGuidance(input: {
  repo: string;
  number?: number;
  stage:
    | "takeover"
    | "green_lane_merge"
    | "maintainer_merge"
    | "issue_autopilot"
    | "release";
  ref?: string;
}): string {
  const repositoryUrl = `https://github.com/${input.repo}.git`;
  if (input.stage === "issue_autopilot")
    return `Run test-bench ${repositoryUrl} <pr-head-sha> --json before deleting the temporary PR branch and require all three OSes to pass. Apply the same infrastructure-versus-defect distinction: fix only ${defectFailureKinds}; report ${infrastructureFailureKinds} as infrastructure blockers rather than PR defects.`;
  if (input.stage === "release")
    return `Run test-bench ${repositoryUrl} ${input.ref ?? "<ref>"} --json (for example vX.Y.Z) against the base repository after pushing the SemVer tag.`;

  const number = input.number ?? "<number>";
  const stageRule =
    input.stage === "green_lane_merge"
      ? `In green_lane_merge, post author feedback_sent ONLY for ${defectFailureKinds}. For ${infrastructureFailureKinds}, stop as an owner blocker and omit REPO_PULSE_RESULT:.`
      : input.stage === "maintainer_merge"
        ? `In the maintainer merge stage, do not fix code: emit REPO_PULSE_RESULT: needs_fix ONLY for ${defectFailureKinds}. For ${infrastructureFailureKinds}, stop as an infrastructure blocker and omit REPO_PULSE_RESULT:.`
        : `In takeover, never treat ${infrastructureFailureKinds} as PR defects. Fix only real ${defectFailureKinds}; otherwise stop and report the infrastructure blocker without emitting REPO_PULSE_RESULT:.`;

  return [
    `First inspect gh pr view ${number} --repo ${input.repo} --json isCrossRepository,headRepositoryOwner,headRepository,headRefName,headRefOid.`,
    `Pass the actual repository URL that holds the verified <final-head-sha> to test-bench <head-repo-url> <final-head-sha> --json: use ${repositoryUrl} for same-repository PRs, or https://github.com/<headRepositoryOwner>/<headRepository>.git / the pushed branch ref when isCrossRepository is true. test-bench isolates the clean BB installation in a single-branch local mirror so unrelated fork branches cannot break checkout.`,
    `Retry a target at most once, and only on transient infrastructure/network errors.`,
    `Explicitly distinguish ${defectFailureKinds} from ${infrastructureFailureKinds}.`,
    stageRule,
  ].join("\n");
}

export const cleanTrackedTreeRule =
  "A clean tree means git status --porcelain --untracked-files=no is empty, so local untracked .ai-factory.json, .bb/, and .claude/ files in the checkout do not falsely fail the clean-tree check.";
