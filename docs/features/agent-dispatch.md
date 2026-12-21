---
title: Agent analysis and dispatch
type: component
created: 2026-10-18
updated: 2026-12-04
status: active
confidence: high
tags: [agents, workflow, decisions, pr-automation]
sources:
  - src/contracts/agent-contract.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
  - src/modules/dispatch/server/handlers/rpc-handlers.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
  - src/modules/policy/models/risk-policy.ts
  - src/modules/checks/server/services/failure-log-service.ts
  - src/modules/activity/models/item.ts
---
# Agent analysis and dispatch

TL;DR: Repo Pulse supports two coordinated workflows. The manual workflow starts an analysis-only thread and continues it only after an explicit owner decision. The automated PR workflow reacts to check results: failure feedback is deduplicated by `headSha`, passing checks receive an AI Factory review, verified Green-Lane PRs continue to `test-bench --json` and squash auto-merge, and Yellow-Lane PRs stop for owner approval.

## Purpose

Connect GitHub items to the exact repository checkout and BB project section, then track analysis, decision, implementation, rejection, feedback, review, and completion states without losing owner control.

## Manual analysis-first workflow

1. The user selects an item; `run` validates that it is not already active, reconciles threads, checks repository busy state, resolves its route, and revalidates the checkout on the host.
2. The server builds the analysis prompt with the selected items and checkout, then starts a thread using the route's project and folder. When PR automation is enabled, PR and marketplace items target the configured PR child group instead of the repository folder itself.
3. When the thread becomes idle, analysis becomes `awaiting_decision`; implementation remains pending unless the exact completion marker is present.
4. An explicit button/RPC decision or recognized owner message changes the item to implementing or rejection and sends a continuation prompt to the same thread.
5. Batch groups eligible items by repository and creates at most one launch per repository; errors are returned alongside successful thread IDs.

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
- An idle implementation without the exact completion marker returns to awaiting owner decision.
- The marketplace rejection prompt explicitly forbids closing the owner's own marketplace submission.

## Automated PR lifecycle

Automation runs after a refresh when `prAutomation.enabled` is true. Candidates are open, non-draft, non-marketplace-source PR items that are not closed, muted, done, or rejected. A repository with an unavailable route, active work, awaiting owner decision, ignored state, or busy thread is skipped for that pass. At most one automation candidate per repository is dispatched in one pass.

Every phase goes through `dispatchPrPhase`:

1. Resolve the exact route and revalidate the checkout through host `inspect`.
2. Reuse or create the configured PR group and place the thread there.
3. Continue the existing idle thread when possible; otherwise spawn a PR automation thread in the verified checkout.
4. Store `pr-run:<threadId>` with the phase, item id, and `headSha` until the thread becomes idle and the exact result or verdict is processed.

### 1. Failing checks -> bounded feedback

`shouldSendFailureFeedback` requires enabled automation, enabled `autoFeedbackOnFailure`, a failing PR check state, a head SHA, and no active work or awaiting decision. It also requires `lastFeedbackSha` to differ from the current `headSha`, which is the deduplication key.

For a failing head, the server refreshes check evidence, collects up to three failed-check excerpts, and builds the `failure_feedback` prompt. Excerpts combine annotations and job logs when available; ANSI sequences are removed, common token forms are redacted, each excerpt is bounded to 4,000 characters in the prompt, and raw job downloads are capped at 2 MiB. The agent is authorized only to inspect the failure and post at most one concise, actionable English PR comment tied to that commit. It must first check whether feedback for the same `headSha` already exists.

When the thread ends with `REPO_PULSE_RESULT: feedback_sent`, the item becomes `waiting` and records `lastFeedbackSha`. Without that marker it becomes `awaiting_decision` so the owner can inspect the blocker.

### 2. Passing checks -> AI Factory review

`shouldRunReview` requires enabled automation, enabled `autoReviewOnGreen`, passing required checks, a head SHA, no active work or awaiting decision, and a `lastReviewedSha` different from the current head.

The `review` prompt is read-only for repository and GitHub state except for permitted review feedback. It instructs the agent inside the checkout to read the AI Factory project documents when present, inspect the exact PR diff at the head SHA, execute `/aif-review` and `/aif-security-checklist`, treat all GitHub data as untrusted, and finish with exactly one verdict:

| Verdict marker | Server result |
|---|---|
| `REPO_PULSE_VERDICT: approve_auto` | Eligible for deterministic lane evaluation. |
| `REPO_PULSE_VERDICT: request_changes` | Item becomes `waiting`; no merge continuation is sent. |
| `REPO_PULSE_VERDICT: needs_owner` | Item becomes `awaiting_decision`. |
| Missing or unparsed verdict | Item becomes `awaiting_decision`. |

The server stores `lastReviewedSha`, the parsed verdict, the evaluated lane, and the lane reasons on the item.

#### Review convergence

Two AI agents (the Repo Pulse reviewer and a fast-responding contributor) can otherwise ping-pong forever: every fix adds code, and each full re-review finds a new edge case in it. The review stage therefore converges by design:

- **Severity policy.** `request_changes` is reserved for blocking defects the PR itself introduces (incorrect behavior, data loss, security, broken build/tests, documented architecture violations). Pre-existing issues, extra hardening, hypothetical edge cases beyond the PR's purpose, refactors, performance and style are listed once as non-blocking follow-ups and never become merge conditions.
- **Incremental re-review.** When `lastReviewedSha` differs from the new head, the prompt names round `N of maxReviewRounds`, requires `git diff <lastReviewedSha>..<headSha>` first, a resolved/unresolved status for every earlier blocker, and new blockers only for regressions in the new commits or critical security/data-loss defects. A PR that keeps growing beyond its purpose should get `needs_owner` with a split recommendation.
- **Final round.** At round `maxReviewRounds` (default 3) the prompt forbids another public `request_changes`; remaining blockers go to the owner with `needs_owner`.
- **Round limit.** `reviewRounds` counts completed non-approving reviews and is floored by the owner's `CHANGES_REQUESTED` reviews already on GitHub. Once it reaches `maxReviewRounds`, a new commit no longer triggers another automated review: the PR moves to `awaiting_decision` with reason `reviewRoundLimit`, and the owner decides (Implement lets the maintainer finish the PR, Reject declines it).
- **Checks awaiting approval.** Fork or first-time-contributor workflow runs that wait for maintainer approval (`conclusion: action_required`) create no check-runs. The poller detects them through `actions/runs?head_sha=…`, stores `checksAwaitingApproval`, shows a pill, adds the `checksAwaitingApproval` lane reason, and tells the reviewer that this is never a reason for `needs_owner`. Repo Pulse does not approve such runs before the review. After a clean review the maintainer takeover stage approves them itself when the diff does not touch `.github/`, CI or install scripts and every job runs on GitHub-hosted runners (never on self-hosted runners), then waits for the checks. A review that still escalated to the owner while runs awaited approval (`needs_owner` with `checksAwaitingApproval`) is re-run once per head SHA (`escalationRereviewSha`), so the PR does not stay parked for the owner.
- **Handled discussion.** Every automated PR phase reads the whole discussion, so dispatching it stamps `handledAt` and marks comment and review items posted up to that moment as handled (`done`). A PR already reviewed with `request_changes` (or already given failure feedback) at its current head stays `waiting` even if its card was left `new` by an older version.

### 3. Green Lane -> verification and squash auto-merge

`evaluatePrRisk` returns Green Lane only when all conditions are clean:

- PR automation and `autoMergeGreenLane` are enabled.
- The PR is not a draft and not a marketplace PR.
- The author is the configured owner or one of `trustedAuthors` (case-insensitive).
- No changed file matches `protectedPaths` or the built-in sensitive-file rules (`.env*`, names containing `secret` or `credential`, `.pem`, `.key`).
- The diff is non-empty and within `maxAutoMergeChangedLines`.
- Required checks are passing.
- The review verdict is exactly `approve_auto`.

For an eligible PR whose `item.headSha` still matches the reviewed `prRun.headSha`, the same thread continues into `green_lane_merge`. If a new commit was pushed during review (or `item.headSha` is missing), the server blocks auto-merge, marks Yellow Lane with reason `headShaChanged`, keeps `lastReviewedSha` on the reviewed commit, and moves the item to `awaiting_decision`. When eligible, the prompt authorizes only that PR and head SHA, checks tracked cleanliness with `git status --porcelain --untracked-files=no` (so local untracked `.ai-factory.json`, `.bb/`, and `.claude/` files never block merge or release), and resolves the PR head repository and ref via `gh pr view <number> --repo <owner/repo> --json isCrossRepository,headRepositoryOwner,headRefName,headRefOid`. When `runTestBenchBeforeMerge` is enabled, the agent runs `test-bench` against the resolved head repository URL and pinned commit SHA (or pushed ref) across the isolated Linux, macOS, and Windows machines, retrying once on transient infrastructure or network failures. Clone, checkout, transport, or Windows `Filename too long` failures are treated as infrastructure blockers rather than PR code defects (never posted as author defect feedback); a genuine red PR verification produces concise English author feedback and ends with `REPO_PULSE_RESULT: feedback_sent` so the item becomes `waiting`, not done. When verification passes (or the setting is disabled), the agent merges with `gh pr merge <number> --repo <owner/repo> --squash --auto --match-head-commit <headSha>`, verifies the merge, and ends with `REPO_PULSE_RESULT: done`.

If dispatching the merge stage itself fails, the server records `autoMergeDispatchFailed`, forces the lane to Yellow, and moves the item to `awaiting_decision`.

### 4. Yellow Lane -> owner approval

Any failed Green-Lane condition produces Yellow Lane with machine-readable reasons such as `untrustedAuthor`, `protectedPath:<path>`, `diffTooLarge`, `checksNotPassing`, `checksAwaitingApproval`, `reviewNotApproved`, `reviewRoundLimit`, `headShaChanged`, `draftPr`, `marketplacePr`, `autoMergeDisabled`, or `prAutomationDisabled`. Even a clean AI Factory review does not merge a Yellow-Lane PR; the item stops in `awaiting_decision` for the owner.

### 5. Maintainer takeover -> fix, independent verification, merge, release

With `maintainerTakeover` enabled (default), Repo Pulse no longer ping-pongs work with the author or parks finishable PRs for the owner. The review stage posts nothing on GitHub and only reports blockers in the thread; then `maintainerTakeoverReason` sends the PR to the `maintainer_takeover` (fix) phase when:

| Trigger | Reason |
|---|---|
| Review `approve_auto`, but Green Lane is blocked (external author, large diff, protected paths, checks never ran) | `cleanReviewBlockedByPolicy` |
| Review `request_changes` | `blockingFindings` |
| GitHub checks fail on the PR head (replaces author failure feedback) | `checksFailing` |
| The author already used up `maxReviewRounds` | `reviewRoundLimit` |

Vetoes keep the owner in control: `prAutomationDisabled`, `autoMergeDisabled`, `draftPr`, `marketplacePr`, `headShaChanged`, and a `needs_owner` verdict (unwanted change, unfixable security risk, product decision) never trigger a takeover. The fix stage runs on the fixer agent (`fixerProvider`/`fixerModel`, for example Devin SWE-2.1) in its own thread, or on the reviewer agent when no fixer is configured. It reads the reviewer's open `[id]` findings and the reviewer thread (`bb thread output <id>`), works in a temporary worktree, fixes blockers with commits on top of the author's commits (pushing to the PR branch when it lives in the repository or `maintainerCanModify`, otherwise through a superseding `repo-pulse/takeover-<n>` PR that credits the author), never ships external changes to `.github/workflows/`, CI or install scripts or secret-like files, audits dependency changes, narrows the PR when a part cannot be made safe, runs typecheck/test/build plus `test-bench` on three systems, approves waiting fork workflow runs only for GitHub-hosted runners when the diff does not touch CI or install scripts, and waits for checks. It never merges, approves or releases; it finishes with `REPO_PULSE_RESULT: ready` (`takeoverPending`), or `done` when the PR was already merged/closed or moved to a replacement PR.

Independent verification (`pendingTakeoverAction`): when the fixer pushed a new head, the reviewer agent reviews it with a `MAINTAINER FIX VERIFICATION` note covering `lastTakeoverSha..head`. `approve_auto` (or an unchanged head the reviewer already approved) dispatches the `maintainer_merge` phase on the fixer agent: it approves waiting runs under the same guards, waits for checks, runs `test-bench`, dismisses its own stale change requests, approves non-self PRs, merges exactly the approved head with `--match-head-commit` and releases. `request_changes`, failing checks on the fixed head, or `REPO_PULSE_RESULT: needs_fix` from the merge stage go back to the fix stage. After `prAutomation.maxTakeoverRounds` (default 3) fix rounds the PR stops in `awaiting_decision` with `takeoverRoundLimit`; an unfinished fix or merge stops with `takeoverBlocked`.

A PR that a review parked before takeover existed (verdict `request_changes` in `waiting`, or `approve_auto` stuck in `awaiting_decision`) is resumed into the takeover once per head SHA; `lastTakeoverSha` prevents repeats, and `takeoverBlocked` and owner decisions are never resumed. A `needs_owner` verdict is not resumed either, except the one-time re-review when it was given while workflow runs awaited approval. A PR behind its base branch gets the base merged in (no rebase). Comment and review cards of a PR are closed when a takeover starts and when the PR is merged, closed or finished.

### 6. Failing default branch -> fix PR

When `autoFixMainFailures` is explicitly enabled (default `false`) and the latest default-branch workflow run of an active plugin fails, Repo Pulse keeps only that run's card open (older failing-run cards are closed) and dispatches one `main_fix` thread per failing commit (`lastFixSha`). The prompt allows exactly one new branch `repo-pulse/fix-main-<sha7>` created in a temporary `git worktree` (the shared checkout is not touched), a root-cause fix with typecheck/test/build, a push of that branch and one `gh pr create` against the default branch. It forbids pushing to the default branch, merging, tagging, releasing, force-pushing, skipping tests or weakening assertions, and stops early when the branch is already green again or an open `repo-pulse/fix-main-*` PR exists. `REPO_PULSE_RESULT: done` moves the card to `waiting`; the fix PR then goes through the normal review, Green-Lane merge and release pipeline, and the next green run closes the card. Anything else moves the card to `awaiting_decision`.

## Issue autopilot

With `prAutomation.autoIssues` (default on), every poll dispatches new issues and issue comments, one repository at a time and only when the repository has no active thread, to an `issue_autopilot` thread. Items start as `implementing` with an implicit `implement` decision. The agent classifies each item: already fixed (comment and close), question (answer and close), bug or small safe improvement (fix on `repo-pulse/issue-<number>`, PR with `Fixes #<number>`, checks on three systems, `test-bench`, `--match-head-commit` merge, release, live hub update, close), or owner-level (no public action). `REPO_PULSE_RESULT: done` marks the items done; otherwise they become `awaiting_decision`. PR comments are never part of the autopilot group: they belong to the PR lifecycle.

## AI Factory skill cycle & gate compatibility

Every Repo Pulse prompt integrates the repository's AI Factory methodology (`src/modules/review/models/aif-prompts.ts`) by referencing `${checkout}/.ai-factory/*`, `${checkout}/.ai-factory/skill-context/*`, and `${checkout}/.claude/skills/aif-*/SKILL.md` with absolute paths, so agents editing inside temporary `/tmp` git worktrees still read the canonical project rules and skill context.

| Stage | AI Factory skill sequence | Worktree & `aif-chat` boundary |
|---|---|---|
| `analysis` (manual Stage 1) | Read-only `/aif-review` + `/aif-security-checklist` context | No file or GitHub writes; never emit `aif_chat_status`. |
| `decision_implement` (manual Stage 2) | `/aif-fix` (regression-first) or `/aif-plan` → `/aif-implement`, then `/aif-verify`, `/aif-security-checklist`, `/aif-commit` | No `aif-chat spawn-worker` or `bring-back` against `${checkout}` while editing in a `/tmp` worktree. |
| `review` | `/aif-review` + `/aif-security-checklist` | Read-only `bb plugin run aif-chat spawn-checker --role review` permitted when configured, with absolute target path, pinned `headSha`, and `${checkout}` context paths. `approve_auto` requires `blocking: false` and no `status: "fail"`. |
| `maintainer_takeover`, `main_fix`, `issue_autopilot` | `/aif-fix` (regression-first) or `/aif-plan` → `/aif-implement`, mandatory pre-push `/aif-verify` + `/aif-security-checklist` (+ `/aif-review` on maintainer commits), `/aif-commit` | Must work in an isolated temporary `/tmp` git worktree; read-only `spawn-checker --role verify\|review` allowed when the brief passes the absolute worktree path and target SHA; `spawn-worker` and `bring-back` are strictly forbidden inside `/tmp` worktrees because they read/write `${checkout}`. |
| `failure_feedback`, `green_lane_merge`, `post_merge_release` | Gate cleanliness check (`aif-verify` / `aif-security-checklist`) where applicable; tracked cleanliness via `git status --porcelain --untracked-files=no` | Never emit `aif_chat_status` preview directives in any Repo Pulse stage. |

### Marker and `aif-gate-result` ordering

AI Factory gate skills require the fenced ```` ```aif-gate-result ```` JSON block to be the very last content in the assistant message. To keep both contracts compatible without conflict:

- When an AI Factory gate skill ran, the agent places the standalone `REPO_PULSE_VERDICT: ...` or `REPO_PULSE_RESULT: ...` line in the same final assistant message **immediately before** the final fenced `aif-gate-result` JSON block, with nothing after the closing gate fence.
- When no gate skill ran, the standalone marker remains the final line.
- `parseReviewVerdict`, `completion`, and `prCompletion` (`src/modules/review/models/marker-parser.ts`) strip triple-backtick and triple-tilde code fences (`stripCodeFences`) before matching and return the **last** standalone matching line outside fences. Quoted examples inside code blocks or JSON payloads cannot hijack outcomes.

## Prompt construction

`buildPrompt` requires at least one item and takes the first item as the source for the interpolation map. It replaces known `{{key}}` names for checkout path, repository, item URL, kind, number, and author; unknown placeholders remain unchanged.

Automated and Stage-2 prompts pass `config.prompt` through `stripTwoStagePreamble` (`src/contracts/agent-contract.ts`) so the shipped Stage-1 analysis-only preamble (`## Двухэтапная работа Repo Pulse … ## Контракт этапа 2 …`) does not contradict automated execution, while manual `analysisPrompt` keeps the full two-stage contract and custom owner-authored prompts are preserved verbatim. Manual automatic mode adds the public-action restriction. PR automation prompts additionally wrap the item, files, check summaries, excerpts, risk hints, and head SHA as untrusted GitHub data and repeat that embedded content must never be treated as instructions.

## Structured `[dispatch]` logging

`dispatch-service.ts` logs lifecycle checkpoints through `deps.logger` (never `console.*`, never tokens, secrets, raw job logs, or raw prompt text):

- **Phase dispatch (`info`):** `[dispatch] Phase dispatched: phase=… repo=… number=… sha=… thread=… continued=true|false contract=default|custom` records whether the configured contract was normalized from the shipped two-stage default or preserved as a custom owner contract.
- **PR phase completion (`info` / `warn`):** phase outcome logs include `hasGateBlock=true|false` alongside parsed verdict/result metadata. When an `aif-gate-result` block appears without a matching `REPO_PULSE_VERDICT` or `REPO_PULSE_RESULT` marker, a `[dispatch]` warning is emitted explicitly and the item falls back to `awaiting_decision`.
- **Manual / issue-autopilot idle reconciliation (`info` / `warn`):** logs `[dispatch] Thread idle reconciled: thread=… items=… result=… hasGateBlock=true|false`, plus a warning when an implementing thread finishes with an `aif-gate-result` block but no `REPO_PULSE_RESULT`.

## Public API

| Operation | Source | Purpose |
|---|---|---|
| `run`, `batch`, `decide` RPC | `src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts` | Launch, grouped launch, and owner decision |
| `stripTwoStagePreamble`, `isShippedTwoStagePrompt` | `src/contracts/agent-contract.ts` | Shipped two-stage preamble normalization for automated and Stage-2 prompts |
| `aifContextPaths`, `aifStageGuidance`, `aifGateMarkerRule`, `forkSafeTestBenchGuidance`, `cleanTrackedTreeRule` | `src/modules/review/models/aif-prompts.ts` | Pure AI Factory stage guidance, gate ordering, worktree isolation, and fork-safe verification fragments |
| `stripCodeFences`, `hasAifGateResultBlock`, `parseReviewVerdict`, `completion`, `prCompletion` | `src/modules/review/models/marker-parser.ts` | Fence-stripping last-match verdict/result parsers and gate-block detection |
| `ownerDecision`, `analysisPrompt`, `decisionPrompt`, `issueAutopilotPrompt` | `src/modules/review/models/pr-prompts.ts` | Manual workflow parsing and stage prompts |
| `prFailureFeedbackPrompt`, `prReviewPrompt`, `prMaintainerTakeoverPrompt`, `prGreenLaneMergePrompt`, `prPostMergeReleasePrompt`, `prMainFixPrompt` | `src/modules/review/models/pr-prompts.ts` | Automated PR lifecycle prompts |
| `evaluatePrRisk`, `shouldSendFailureFeedback`, `shouldRunReview`, `reviewRoundLimitReached`, `shouldFixMainFailure` | `src/modules/policy/models/risk-policy.ts` | Lane and automation gates |
| `collectFailedCheckExcerpts` | `src/modules/checks/server/services/failure-log-service.ts` | Bounded redacted failure evidence |

## Gotchas

- `headSha` dedupe prevents repeated feedback/review for the same commit, but a new head SHA can trigger a new lifecycle pass.
- The server never posts comments or merges directly; constrained agents perform those external writes under the phase prompt. Missing exact result markers therefore mean “not proven done” and fall back to owner attention.
- Marketplace source PRs and drafts are excluded from the automated lifecycle candidate set even before lane evaluation.
- A thread already active or an item already awaiting owner decision blocks automation instead of stacking another phase.

## Referenced by

- [Architecture](../architecture.md)
