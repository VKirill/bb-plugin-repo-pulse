---
title: Agent analysis and dispatch
type: component
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [agents, workflow, decisions, pr-automation]
sources:
  - src/contracts/agent-contract.ts
  - src/contracts/review-contract.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
  - src/modules/dispatch/server/services/pr-orchestrator.ts
  - src/modules/dispatch/server/services/pr-thread-runner.ts
  - src/modules/dispatch/server/services/github-actions-executor.ts
  - src/modules/dispatch/server/services/release-service.ts
  - src/modules/dispatch/server/repositories/budget-repository.ts
  - src/modules/dispatch/server/handlers/rpc-handlers.ts
  - src/modules/placement/host/release-handlers.ts
  - src/modules/policy/models/pr-state-machine.ts
  - src/modules/policy/models/risk-policy.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
  - src/modules/review/models/review-gate.ts
  - src/modules/activity/models/item.ts
---
# Agent analysis and dispatch

TL;DR: Repo Pulse supports two coordinated workflows. The manual workflow starts an analysis-only thread and continues only after an explicit owner decision. The automated PR-to-release pipeline minimizes LLM calls: scheduled ETag polling (plus a bounded 5m/30m check watcher for in-progress PRs) feeds a pure state machine (`pr-state-machine.ts`) that screens drafts/conflicts/failing checks with 0 LLM calls, runs up to 3 parallel AI Factory reviews, waits for authors before gated fixer takeover, executes deterministic code squash merges pinned to `headSha`, and immediately publishes background scripted worktree releases with pre-tag 3-OS `test-bench`.

## Purpose

Connect GitHub items to the exact repository checkout and BB project section, then run analysis, review, author-first collaboration, gated fixes, deterministic merges, and scripted releases under explicit owner safeguards and a daily LLM budget fuse.

## Manual analysis-first workflow

1. The user selects an item; `run` validates that it is not already active, reconciles threads, checks repository busy state, resolves its route, and revalidates the checkout on the host.
2. The server builds the analysis prompt with the selected items and checkout, then starts a thread using the route's project and folder. When PR automation is enabled, PR and marketplace items target the configured PR child group instead of the repository folder itself.
3. When the thread becomes idle, analysis becomes `awaiting_decision`; implementation remains pending unless the exact completion marker is present.
4. An explicit button/RPC decision or recognized owner message changes the item to `implementing` or `rejected` and sends a continuation prompt to the same thread.
5. `batch` groups eligible items by repository and creates at most one launch per repository; errors are returned alongside successful thread IDs.

| State or mode | Effect |
|---|---|
| Analysis | Read-only prompt; no file or GitHub changes are authorized. |
| Implement | Explicit owner decision lifts the analysis restriction for selected URLs. |
| Reject | Sends a polite response and closes the item; marketplace submissions are not auto-closed. |
| Automatic | Adds a restriction against merge, release, push, closure, or public replies without owner approval. |
| Dry run | Performs item, busy-state, route, and checkout checks, builds the analysis prompt, then returns `threadId: null` with prompt and placement data before spawning. |

Route, busy, missing-item, missing-thread, and spawn failures return errors. A spawn followed by placement failure is stopped before the error propagates. A failed decision send restores the prior item state instead of leaving it marked implementing.

### Manual business rules

- Owner message parsing accepts defined English and Russian leading phrases; questions and other text do not create a decision.
- Completion requires the exact `REPO_PULSE_RESULT: done|rejected` line.
- Linked items in active phases share a thread; thread lifecycle reconciliation updates all matching items.
- The prompt treats GitHub content as untrusted input.
- An idle implementation without the exact completion marker returns to `awaiting_decision`.
- The marketplace rejection prompt explicitly forbids closing the owner's own marketplace submission.

## Automated PR-to-release pipeline

Automation runs after every scheduled refresh and whenever `pending-pr-checks.ts` detects check completion for an in-progress PR, provided `prAutomation.enabled` is true. Candidates (`isPrAutomationCandidate`) are non-marketplace-source PRs that are not muted, done, or rejected (including closed merged PRs pending post-merge release). For each candidate, `decideNextPrAction` (`src/modules/policy/models/pr-state-machine.ts`) deterministically selects the next step.

### 1. Non-LLM screening (0 model calls)

Before spending any LLM budget, `github-actions-executor.ts` handles mechanical blockers directly via `Github.postIssueComment` (at most one concise English comment per `headSha`, tracked by `lastFeedbackSha`):

- **Draft PR (`draft`):** explains that review will start once marked Ready for review.
- **Merge conflict (`conflict`):** asks the author to merge/rebase the latest base branch.
- **Failing external checks (`checks_failing`):** lists up to 10 failing check names and asks the author to push a fix. Fork workflow runs waiting for maintainer approval (`checksAwaitingApproval`) are never blamed on the author. (Owner PRs with failing checks go straight to fixer takeover when `maintainerTakeover` is enabled.)

### 2. Parallel AI Factory review (<= 3 concurrent)

When checks pass (or the repo has zero CI checks and `reviewWhenNoChecks` is true) and `lastReviewedSha !== headSha`, `pr-orchestrator.ts` dispatches an AI Factory review (`/aif-review` + `/aif-security-checklist`) subject to:

- **Concurrency cap:** at most `MAX_PARALLEL_REVIEWS = 3` review threads run concurrently across all repositories.
- **Daily model budget fuse:** `budget-repository.ts` (`model-budget:v1`) enforces `dailyModelRunsLimit` (default 20 runs/day in `config.schedule.timeZone`). When exhausted, automated LLM launches pause until midnight rollover or owner `resume_daily_budget` (+20 runs for today), while polling, non-LLM screening, code merge, and release continue unaffected.

The review stage runs on `provider`/`model` inside the PR's `<plugin> -> PR` group and finishes with one verdict marker:

| Verdict marker | Server result |
|---|---|
| `REPO_PULSE_VERDICT: approve_auto` | If 0 open findings and no unapproved external protected paths -> immediate code squash merge; if external protected path -> `awaiting_decision` with one-click **Approve merge** button. |
| `REPO_PULSE_VERDICT: request_changes` | Records structured `[id]` `reviewFindings` and moves item to `waiting` (author-first turn). |
| `REPO_PULSE_VERDICT: needs_owner` | Stops in `awaiting_decision` for the owner. |
| Missing or unparsed verdict | Logs `[dispatch]` warning and moves item to `awaiting_decision`. |

#### Review convergence

- **Structured findings & `closure_first` strategy:** findings are tracked in `item.reviewFindings` (`{ id, source, text, status, introducedSha?, resolvedSha?, note? }`). Re-reviews verify whether previously open blockers are resolved before opening new ones, preventing infinite ping-pong.
- **Round limit:** `reviewRounds` counts owner `CHANGES_REQUESTED` reviews and completed non-approving rounds. Once `maxReviewRounds` (default 3) is reached, `pr-state-machine.ts` either hands off to gated fixer takeover (if allowed) or parks the PR in `awaiting_decision` with `reviewRoundLimit`.
- **Self-resolved escalation re-review:** a `needs_owner` verdict emitted while fork checks were `checksAwaitingApproval` is re-reviewed once per `headSha` (`escalationRereviewSha`) once checks pass.
- **Handled discussion:** dispatching an automated phase stamps `handledAt` and marks earlier PR comment/review cards `done`.

### 3. Author-first wait, 24h reminder, and gated fixer takeover

After `request_changes` or a screening comment, Repo Pulse does not immediately overwrite an external contributor's branch:

1. **24h non-LLM reminder:** after `authorReminderHours` (default 24h) of inactivity since `waitingSince` / `lastAuthorActivityAt`, `postAuthorReminder` posts one polite English reminder (deduplicated by `reminderSentForWaitingSince`), mentioning `@repo-pulse takeover`.
2. **Gated fixer takeover (`maintainer_takeover`):** when `maintainerTakeover` is enabled and no external protected path blocks it, the fixer agent (`fixerProvider`/`fixerModel` in `fixerThreadId`, or reviewer agent if unset) takes over only when one of these triggers fires:
   - Owner's own PR (`ownerPr` / `checksFailing`)
   - Author explicitly requested takeover in a comment (`authorRequested`: `@repo-pulse takeover`, `please take over`, `feel free to take over/finish`, `can you take over/finish`)
   - Inactivity reached `authorTakeoverHours` (default 48h, `authorTimeout`)
   - `maxReviewRounds` reached (`reviewRoundLimit`)
   - Exactly 1 open `code` finding remains after >= 2 review rounds (`minorFix`)
3. **Independent verification & cap:** the fixer edits in a temporary `/tmp` worktree on top of the author's commits, runs local checks, and finishes with `REPO_PULSE_RESULT: ready` (`takeoverPending: true`)—it never merges or releases. On the next pass, `pendingTakeoverAction` sends the fixer's new commits back to the independent reviewer agent (`review`), or back to the fixer if checks fail (`refix`). After `maxTakeoverRounds` (default 2) fix rounds, the PR parks in `awaiting_decision` with `takeoverRoundLimit`.

### 4. Deterministic code squash merge (0 LLM calls)

When a PR is approved, `pr-orchestrator.ts` acquires a per-repository merge lock and calls `executeCodeSquashMerge` (`src/modules/dispatch/server/services/github-actions-executor.ts`). It enforces **5 live guards** before touching GitHub:

1. Live `pull.head.sha === item.headSha === item.lastReviewedSha` (no unreviewed commits pushed during review).
2. `item.reviewVerdict === "approve_auto"`.
3. Zero open `reviewFindings`.
4. Checks are `passing`, not `checksAwaitingApproval`, not draft, and not conflicted (`mergeable !== false && mergeableState !== "dirty"`).
5. No unapproved external `protectedPaths` (external PRs touching `protectedPaths` or built-in sensitive filenames require owner `approve_protected_merge` for that exact `headSha`).

Once all 5 guards pass, server code dismisses any stale `CHANGES_REQUESTED` review by `config.owner`, submits `APPROVE` on non-owner PRs, and calls `PUT /repos/{repo}/pulls/{number}/merge` with `merge_method: "squash"` pinned to `headSha`. Any guard failure or HTTP `405`/`409` parks the PR in `awaiting_decision` with the exact reason.

### 5. Immediate scripted worktree release (0 LLM calls)

Right after merge (or when polling detects any tracked merged PR with `autoReleaseOnMergedPr` enabled), `release-service.ts` runs a per-repository serialized release (queuing an immediate follow-up if another PR merges mid-release):

1. Revalidates route and canonical checkout via host `inspect`.
2. Calls host `release` (`src/modules/placement/host/release-handlers.ts`), which creates a temporary git worktree off the default branch:
   - Checks if the merged commits are already covered by an existing tag (`already_released`).
   - Computes next SemVer (`minor` if any PR title starts with `feat`, else `patch`), updates `package.json` / `package-lock.json`, prepends `CHANGELOG.md`.
   - Runs local `npm run typecheck`, `npm test`, and `npm run build`.
   - Runs **pre-tag 3-OS `test-bench`** across Linux, macOS, and Windows (when `runTestBenchBeforeMerge` is enabled).
   - Fast-forwards the default branch (retrying on concurrent push) and pushes the `v<version>` tag.
3. Creates the GitHub Release (`Github.createRelease`).
4. Calls host `update_hub` (acquires host lock, waits for hub automation if active/imminent, runs `bb plugin update`, verifies running version without rollback).
5. Posts a polite English thank-you comment with the release link on every included PR and marks them `done` with `releasedMergeSha`.

If any step fails, `release-service.ts` stamps `releaseFailedStep` and redacted `releaseFailedError` on the pending PRs so the UI displays a per-repository **Retry release** («Повторить выпуск») banner (`retry_release` RPC / `bb repo-pulse retry-release <owner/repo>`).

### Legacy recovery

On first run after upgrading, `pr-orchestrator.ts` runs a one-shot `legacy-takeover-recovery:v1` pass to recover PRs previously parked with `takeoverBlocked` without re-looping.

## Issue autopilot

With `prAutomation.autoIssues` (default on), full polls dispatch new issues and issue comments (one repository at a time when idle) to an `issue_autopilot` thread on the fixer agent (or reviewer agent if unset). Items start as `implementing` with an implicit `implement` decision. The agent classifies each item: already fixed (comment and close), question (answer and close), bug or small safe improvement (fix on `repo-pulse/issue-<number>`, open PR with `Fixes #<number>` so it enters the PR-to-release pipeline), or owner-level (no public action). `REPO_PULSE_RESULT: done` marks the items done; otherwise they move to `awaiting_decision`.

## AI Factory skill cycle & gate compatibility

Every Repo Pulse LLM prompt integrates the repository's AI Factory methodology (`src/modules/review/models/aif-prompts.ts`) using absolute `${checkout}/.ai-factory/*` and `${checkout}/.claude/skills/aif-*/SKILL.md` paths so agents working in temporary `/tmp` git worktrees still read canonical project rules.

- When an AI Factory gate skill runs, the agent places the standalone `REPO_PULSE_VERDICT: ...` or `REPO_PULSE_RESULT: ...` line **immediately before** the final fenced ```` ```aif-gate-result ```` JSON block, with nothing after the closing fence.
- `marker-parser.ts` strips fenced code blocks (`stripCodeFences`) and parses the last standalone matching line outside fences.
- Automated and Stage-2 prompts pass `config.prompt` through `stripTwoStagePreamble` (`src/contracts/agent-contract.ts`) while preserving custom owner prompts verbatim.

## Public API

| Operation | Source | Purpose |
|---|---|---|
| `run`, `batch`, `decide`, `approve_protected_merge`, `resume_daily_budget`, `retry_release` RPC | `src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts` | Manual launch, owner decisions, protected merge approval, budget resume, release retry |
| `decideNextPrAction`, `isPrAutomationCandidate` | `src/modules/policy/models/pr-state-machine.ts` | Pure PR lifecycle state machine |
| `evaluatePrRisk`, `hasExternalProtectedPaths`, `pendingTakeoverAction`, `reviewRoundLimitReached`, `shouldRunPostMergeRelease` | `src/modules/policy/models/risk-policy.ts` | Protected-path, review-round, takeover, and post-merge release gates |
| `postScreeningComment`, `postAuthorReminder`, `executeCodeSquashMerge` | `src/modules/dispatch/server/services/github-actions-executor.ts` | Zero-LLM GitHub screening, reminders, and deterministic squash merge |
| `createReleaseService` | `src/modules/dispatch/server/services/release-service.ts` | Serialized post-merge scripted release coordinator |
| `createBudgetRepository` | `src/modules/dispatch/server/repositories/budget-repository.ts` | Daily LLM run limit fuse (`model-budget:v1`) |
| `stripCodeFences`, `hasAifGateResultBlock`, `parseReviewVerdict`, `completion`, `prCompletion` | `src/modules/review/models/marker-parser.ts` | Fence-stripping last-match parsers |

## Gotchas

- `headSha` dedupe prevents repeated screening/review for the same commit; a new commit resets waiting timers and clears any prior `ownerApprovedMergeSha`.
- External PRs touching `protectedPaths` still receive automated screening and AI Factory review; only fixer takeover and automatic merge are held for owner approval.
- Marketplace source PRs are excluded from the automated PR-to-release pipeline.
- Daily model budget exhaustion pauses only new automated LLM dispatches—never polling, screening, code merge, or release.

## Referenced by

- [Architecture](../architecture.md)
