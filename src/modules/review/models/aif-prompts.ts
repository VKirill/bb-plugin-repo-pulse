export type AifStage =
  | "analysis"
  | "decision_implement"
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

export function aifStageGuidance(stage: AifStage, checkout: string): string {
  switch (stage) {
    case "analysis":
      return `Perform read-only analysis guided by ${skillPath(checkout, "aif-review")}, ${skillPath(checkout, "aif-security-checklist")}, and ${checkout}/.ai-factory/skill-context/aif-review/SKILL.md. Make no file, Git, or GitHub writes. Never call aif_chat_status.`;
    case "decision_implement":
      return `Follow ${skillPath(checkout, "aif-fix")}, or ${skillPath(checkout, "aif-plan")} -> ${skillPath(checkout, "aif-implement")} -> ${skillPath(checkout, "aif-verify")} -> ${skillPath(checkout, "aif-commit")}, applying the applicable ${checkout}/.ai-factory/skill-context/aif-*/SKILL.md context. Keep ${checkout} safe when using a worktree: never run bb plugin run aif-chat spawn-worker or bring-back against ${checkout} while editing in a /tmp worktree. Never emit aif_chat_status.`;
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

export function forkSafeTestBenchGuidance(input: {
  repo: string;
  stage: "release";
  ref?: string;
}): string {
  const repositoryUrl = `https://github.com/${input.repo}.git`;
  return `Run test-bench ${repositoryUrl} ${input.ref ?? "<ref>"} --json (for example vX.Y.Z) against the base repository after pushing the SemVer tag.`;
}

export const cleanTrackedTreeRule =
  "A clean tree means git status --porcelain --untracked-files=no is empty, so local untracked .ai-factory.json, .bb/, and .claude/ files in the checkout do not falsely fail the clean-tree check.";
