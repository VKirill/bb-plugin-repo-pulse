# Changelog

## 0.12.3 — 2026-12-26

- Guard all continued (`continued=true`) PR phases (`review`, `maintainer_takeover`/fix, finalizing round, etc.) against reading stale pre-turn assistant output during BB's async turn-start delay: `dispatchPrPhase` snapshots the SHA-256 fingerprint of the prior output and marks `turnStarted: false` in `pr-run:*`, `reconcile` and non-terminal `thread.idle` ignore matching pre-turn output until the new turn starts (`thread.active` or observed active status), terminal thread events strip stale pre-turn output, and identical text emitted after `thread.active` is still accepted.
- Add one-shot startup recovery (`owner-accept-stale-recovery:v1`) for PRs parked back in `awaiting_decision` by the pre-fix stale-output race right after owner Accept (restoring `ownerScopeApproved` and re-attaching an active review thread or consuming an already-finished valid code review without duplicating runs).
- Update `skills/repo-pulse/SKILL.md` plugin-fit rules: replacing a separate plugin with a built-in feature and shipping an off-by-default non-breaking option count in favor of accepting; ask the owner only for interference, user-facing removal, unconsented spend, or clearly unrelated scope; recommend reject only with concrete user harm.

## 0.12.2 — 2026-12-26

- Use configured `config.permission` instead of hardcoded `"auto"` in hidden model prompts (`backfillLegacyOwnerSummaries` and `translateRejectReason`) so providers like `pi` that require `"full"` permission mode succeed, and advance backfill key to `owner-summary-backfill:v3` so cards skipped on `0.12.1` rebuild once on startup.

## 0.12.1 — 2026-12-26

- Replace regex-based `parseLegacyOwnerSummary` with one short hidden model call (`owner-summary-backfill:v2`) using both the existing reviewer thread output and PR description to generate full `ownerSummary` (including `rejectReplyEn`); clear bad/incomplete summaries on failure so the UI honestly shows «Описание ещё не готово» and «Отклонить» requires entering a reason (`rejectReasonRequired`), and re-check live item state before every write so concurrent owner decisions are never overwritten.
- Add a strict quality gate (`isQualityOwnerSummary` + `parseOwnerSummary`) for all owner summaries (new and backfilled), rejecting empty/hollow reasons, PR-number-only advice, or `"не принимать автоматически"` boilerplate, and update `skills/repo-pulse/SKILL.md` to require main user-facing action, concrete choice/consequence, and naming any middle-ground option in both advice and `rejectReplyEn`.

## 0.12.0 — 2026-12-26

- **Simple owner home screen (RU + EN, desktop & 420 px):** Show only items awaiting an explicit owner decision (`needsOwnerDecision`, excluding CI check errors and active automated PRs), with friendly plugin names, plain-language user impact, reason for asking (including plain-language protected-file risk), system recommendation, at most 2 primary buttons («Принять» / «Отклонить»), honest «Описание ещё не готово» fallback, calm empty state with automated counter, live post-action status strip persisted across reloads (`ownerActedAt`, `releasedVersion`, `releasedAt`), and collapsed «Подробнее» technical tools.
- **Russian Reject dialog + fail-closed conditional translation:** Owners review and edit the rejection reason in Russian. Unchanged reasons send the reviewer's prepared English reply with 0 model calls and close the PR deterministically via `PATCH /repos/{repo}/issues/{number}`; edited Russian reasons run one short hidden translation call and abort without commenting or closing on translation failure (`rejectTranslateFailed`).
- **Safe scope-bound Accept & chat decision alignment:** Clicking «Принять» (or replying in a linked PR review thread via `message.dispatch`) binds to the visible `headSha`, routes external protected paths through SHA-pinned `approveProtectedMerge`, and routes scope `needs_owner` PRs back into an independent Round 1 `search` code review (preserving `ownerScopeApproved` across ordinary code fixes while re-asking the owner if the proposal's essence or product scope noticeably changes; never sending `decisionPrompt` to the reviewer even when background automation is toggled off).
- **One-time zero-model backfill & simplified Settings:** Populate plain-language cards once without model calls for pre-upgrade `awaiting_decision` PRs, keep only 2–3 plain controls at the top of Settings (folding specialist controls into a closed «Для специалиста» section without mutating saved values or custom `intervalMinutes`), and restore explicit `/aif-fix` (regression test first) guidance in `skills/repo-pulse/SKILL.md` and `prMaintainerTakeoverPrompt` (regular & finalizing rounds).

## 0.11.8 — 2026-12-26

- Replace the unsupported `"Activity"` icon name (which fell back to BB's default `Zap` lightning bolt) with a dedicated monochrome SVG heartbeat-and-nodes icon (`./assets/icon.svg`, registered via `bb.branding.icon` and `bb.branding.experimental_icons.pulse` for `navPanel`).

## 0.11.7 — 2026-12-26

- Start the normal 24h author-reminder and 48h `maintainer_takeover` countdown (2 rounds + 1 finalizing round) after a `reviewRoundLimit` author handoff instead of stalling permanently; reserve permanent stops until a new author commit strictly for exhausted takeover rounds (`takeoverRounds > maxTakeoverRounds`) or disallowed takeover (e.g. external protected paths). Backfill `waitingSince` on startup from the matching owner handoff comment's `created_at` without posting a duplicate comment (retrying cleanly on transient GitHub errors) and use the returned GitHub comment `created_at` for new handoffs.
- Require writing `## Blocking Findings` in concise English in `skills/repo-pulse/SKILL.md` and `prReviewPrompt` (keeping the owner summary in Russian), truncate public handoff comments cleanly at sentence or whole-word boundaries without mid-word cuts, and replace any Cyrillic finding or check name (`\p{Script=Cyrillic}`) with file:line references and a clean English fallback.

## 0.11.6 — 2026-12-26

- Strip fenced `aif-gate-result` JSON blocks before running prose security/fit keyword checks in `isLegacyFinalRoundNeedsOwner` so non-blocking security gate notes (e.g. `"no confirmed security blocker"`) do not falsely block one-time recovery of legacy final-round `needs_owner` PRs.

## 0.11.5 — 2026-12-26

- Preserve confirmed PR merge conflicts (`mergeable: false` / `mergeableState: "dirty"`) on the same `headSha` when GitHub transiently returns `mergeable: null` / `"unknown"`, and re-query only that single PR via `recheck_mergeable` instead of launching any model when mergeability is unknown (aborting cleanly if the PR moved to a newer `headSha`).
- Extend one-time startup recovery (`round-limit-recovery:v1`) to also recover legacy 0.11.3 PRs parked in `awaiting_decision` with `needs_owner` strictly due to hitting the final review round (confirmed plugin fit, no security/scope/owner-decision issues, open technical blockers or conflict), handing them off once to the author in `waiting` while leaving genuine owner/security/unclear escalations untouched.

## 0.11.4 — 2026-12-26

- After `maxTakeoverRounds`, Repo Pulse now runs ONE finalizing round instead of parking in `awaiting_decision`: the fixer receives only open blocking findings (fix directly, or remove the offending part if a fix is large/risky without touching anything else), and the finalizing reviewer checks only closure of those `[id]` findings plus reproduced data-loss/security/core-flow defects in new lines.
- Approved finalizing rounds proceed directly to deterministic 5-guard code squash merge and immediate release; rejected finalizing rounds and `reviewRoundLimit` (when fixer takeover is unavailable) post ONE sanitized English handoff comment to the author with remaining blockers, set status `waiting` with zero further model runs on that `headSha`, and reset round counters (`reviewRounds`, `takeoverRounds`, with GitHub baseline tracking) when the author pushes a new commit.
- Reserved `awaiting_decision` / `needs_owner` strictly for external protected paths, plugin-fit questions, unfixable security threats, or missing access — never round limits.
- Added one-time startup recovery (`round-limit-recovery:v1`) so PRs already parked with `takeoverRoundLimit` or `reviewRoundLimit` automatically transition to the new rule immediately on startup.

## 0.11.3 — 2026-12-26

- Removed unused `prMainFixPrompt`, `prGreenLaneMergePrompt`, `prMaintainerMergePrompt`, and their exclusive `aif-prompts.ts` branches while keeping legacy KV read compatibility (`pr-run` phases, `riskLane`, legacy settings).
- Shrunk `issueAutopilotPrompt` (~20,964 → ~1,150 chars) to concise facts + `skills/repo-pulse/SKILL.md` reference while moving standing issue autopilot rules and all security/worktree/owner-decision prohibitions once into `SKILL.md`.
- Replaced the 1-minute full-repo `fast-poll` schedule with a single scheduled `poll` (e.g. every `intervalMinutes = 120`, preserving real `nextCheck` across reloads) plus a KV-persisted 5-minute/30-minute bounded pending-check watcher strictly for in-progress PRs (zero GitHub requests otherwise), scoped automation triggers per changed PR, and immediate startup resume of pending releases.
- Fixed narrow-viewport (420 px) PR badge wrapping, added the «Конфликт с основной веткой» / `"Merge conflict with base branch"` badge for conflicted PRs, and aligned the EN/RU mode caption between analysis-first and automated PR pipeline modes.

## 0.11.2 — 2026-12-26

- Keep temporary release worktrees on detached `HEAD` (pushing `HEAD:refs/heads/repo-pulse/release-vX.Y.Z` without `git checkout -B`) so a stale worktree left behind by a killed previous run never blocks retry with `'repo-pulse/release-...' is already used by worktree`.

## 0.11.1 — 2026-12-26

- Run post-merge releases and `retry-release` in the background outside `queue.run` and `fastCommitQueue`, sharing a single per-repository mutation lock with `mergePrByCode` without being blocked by another PR's fixer agent (`maintainer_takeover`).
- Skip stamping `releaseFailedStep` when `lifecycle.signal` is aborted by plugin reload/self-update so interrupted releases resume automatically.
- Make post-tag retry (`already_released`) idempotent against live GitHub and hub state: verify tags exist on `origin` (cleaning up unpushed local tags), create missing GitHub Releases, treat already-running hub versions `>= expectedVersion` as `alreadyCurrent`, post missing release thank-you comments, and mark only released PRs `done` (excluding failed PRs from automatic batches).
- Reuse an existing untagged `chore(release)` commit at `main` HEAD by running pre-tag 3-OS `test-bench` and tagging that SHA without bumping the version a second time.
- Teach 1-minute `fast-poll` to pick up persisted pending releases, 24h reminders, and 48h takeovers even on `304 Not Modified` responses and after restarts.
- Pass explicit host RPC `timeoutMs` (25m for `release`, 5m for `update_hub`) so long 3-OS `test-bench` and hub updates are not killed at the 30-second SDK default.
- Select `minor` SemVer bumps when either the PR title or any paginated PR commit starts with `feat`, and bound the `skills/repo-pulse/SKILL.md` `fix` stage to one internal check and one closure pass without expanding PR scope.

## 0.11.0 — 2026-12-26

- Replaced legacy LLM `post_merge_release` dispatch with a deterministic scripted immediate post-merge release runner (`host.ts`, `src/modules/placement/host/release-handlers.ts`, `src/modules/dispatch/server/services/release-service.ts`) while keeping `post_merge_release` in `prRunSchema` for in-flight upgrade thread reconciliation.
- Isolated every release in a temporary git worktree under `os.tmpdir()` (read-only `git fetch` on the shared checkout): SemVer/CHANGELOG bump crediting every `@author` and `#number`, local typecheck/test/build, temporary branch push, pre-tag 3-OS `test-bench` on the exact release SHA, `origin/<defaultBranch>` advance re-verification (up to 2 retries), fast-forward and annotated tag push only after all 3 OSes pass, and guaranteed `finally` cleanup.
- Added GitHub Release creation (`Github.createRelease`), lock- and `auto_tazi6qlubjo`-coordinated hub updates (`update_hub` host RPC using `~/.bb/locks/plugin-update-<id>.lock` + `bb automation show` coordination + silent rollback detection + `running` version check), and polite PR thank-you comments.
- Added serialized per-repository release queueing so any PR merged during an active release immediately enters the follow-up release.
- Added «Повторить выпуск» (`retry_release` RPC, `bb repo-pulse retry-release <owner/repo>` CLI, and repository header banner/button in `app.tsx`) for failed releases with EN/RU localization.
- Updated `AGENTS.md`, `README.md`, `docs/*`, `.ai-factory/DESCRIPTION.md`, and `.ai-factory/ARCHITECTURE.md` to reflect the rebuilt `v0.11.0` architecture.

## 0.10.1 — 2026-12-26

- Restricted `fast-poll` checkout auto-discovery strictly to repositories owned by `config.owner` when `config.repositories` is empty (preventing third-party reference checkouts from ever being polled).
- Added bounded concurrency (6 parallel requests) to `fast-poll` repository checks so 30+ owned repositories complete in seconds instead of blocking the 1-minute schedule.

## 0.10.0 — 2026-12-26

- Added lightweight 1-minute GitHub fast-poll (`fast-poll-service.ts`, independent `"fast-poll"` schedule running outside the ~60s full poll): 1 ETag-conditional request per repo (`304 Not Modified` skips detail fetches), selective detail refreshes only for changed PRs, and separate pending-check/mergeability tracking.
- Enabled parallel read-only PR reviews (up to 3 concurrent across PRs, each pinned to its own `headSha`, unblocked by `awaiting_decision` PRs or worktree-isolated fixer threads) while keeping merge and release serialized per repository.
- Bumped HTTP compact cache to `http:v4:`, whitelisted `mergeable`/`mergeable_state`, and added authenticated uncached write methods (`postIssueComment`, `createPullReview`, `dismissPullReview`, `mergePullSquash`, `createRelease`) on `Github`.
- Replaced legacy Green/Yellow lanes, 300-line diff limit, `main_fix`, and multi-strategy review selector with a single low-LLM PR lifecycle: non-LLM screening comments for drafts/conflicts/failing checks (never blaming fork `action_required`), plugin-fit-first review, 24h author reminder, 48h/3-review/author-request/minor-fix gated fixer takeover (max 2 rounds, immediate for owner PRs), and deterministic code squash merge (`PUT /pulls/{n}/merge` with exact SHA pin, removing legacy LLM merge phases).
- Added SHA-pinned owner approval (`approve_protected_merge` RPC + UI button) for external PRs touching `protectedPaths`, invalidated automatically on any new commit.
- Added KV-backed daily model budget emergency fuse (`model-budget:v1`, default `dailyModelRunsLimit=20`) with once-daily owner notification, UI warning banner, and «Продолжить сегодня» (`resume_daily_budget`) override.
- Consolidated standing automated PR rules into `skills/repo-pulse/SKILL.md` with checkout-resolved absolute fallback path (verified empirically on fresh `pi` and `antigravity-pool` threads) and shrunk automated `review` and `fix` prompts to 6–7 concise lines (<2 KB, ~95% reduction).

## 0.9.0 — 2026-12-26

- Structural refactoring release (zero runtime behavior change):
  - Migrated all 10 test suites to direct `src/` imports, removed the 9 legacy root compatibility shims (`core.ts`, `checks.ts`, `workflow.ts`, `schedule.ts`, `sections.ts`, `agent-contract.ts`, `i18n.ts`, `messages.ts`, `repository-sections.tsx`), and enforced their absence in `tests/architecture.test.ts`.
  - Added legacy KV backward-compatibility fixture tests covering pre-`0.9.0` `config` and `item:*` snapshots (including `maxTakeoverRounds: 3`, `reviewStrategy`, `riskLane`, `takeoverBlocked`, and `reviewFindings`).
  - Extracted pure deterministic `decideNextPrAction` / `isPrAutomationCandidate` into `src/modules/policy/models/pr-state-machine.ts` (22 unit tests) and split `dispatch-service.ts` (3,375 → 784 lines) into `pr-orchestrator.ts` (756 lines), `pr-thread-runner.ts` (1,841 lines), and thin `dispatch-service.ts` (784 lines).

## 0.8.3 — 2026-12-26

- Preserve `pr-run` across non-terminal intermediate `thread.idle` pauses during `maintainer_takeover` (even after pushing a new commit): `handleUnfinishedPrPhase` now verifies a terminal event or provider error before running GitHub reconciliation, and `reconcilePrWithGithub` never aborts `maintainer_takeover` on an expected head SHA move — preventing lost `REPO_PULSE_RESULT: ready` transitions.
- Add a one-time KV-guarded recovery (`legacy-takeover-recovery:v1`) for open PRs already stuck in `awaiting_decision` with `takeoverBlocked` from earlier versions: reconciles each once against GitHub and re-enters the normal path when there is no owner decision and no protected-path/untrusted policy veto, without unlocking future failures.

## 0.8.2 — 2026-12-25

- Require an explicit `approve_auto` verdict alongside `openCount === 0` in `evaluateReviewGate`: `request_changes` and missing/unparsed verdicts never synthesize automatic approval.
- Veto `maintainer_takeover` and `maintainer_merge` for external PRs touching `protectedPaths` (such as `.github/workflows/` or `package.json`) and for `untrustedAuthor` when `allowUntrustedGreenLane` is disabled, while allowing review and author feedback to continue normally; also gate `pendingTakeoverAction` merge strictly on `prChecksState === "passing"` and re-verify policy vetoes before dispatching merge.
- Advance immediately after `maintainer_takeover` emits `REPO_PULSE_RESULT: ready` by fetching live single-PR metadata/checks from GitHub instead of waiting up to `intervalMinutes` for the next scheduled poll.
- Reconcile live GitHub PR and published Release state (`Github.isCommitReleased` via tag commit compare) on any failed or unfinished automated PR turn before parking in `awaiting_decision` — resolving already-merged and released PRs directly to `done` (preventing post-release 404 stalls like PR #46 / `v0.24.0`), guarding closed-PR polling when metadata fetch fails, and applying a bounded 2-retry limit for transient provider failures.

## 0.8.1 — 2026-12-25

- Keep `pr-run` state alive across intermediate `thread.idle` events (such as `update_environment_directory` worktree switches) so fixer/merge/review threads that resume on a follow-up turn complete normally instead of dropping `REPO_PULSE_RESULT: ready` / `done`; `reconcile()` also recovers deferred runs once a terminal marker appears.
- Honor updated agent configuration on already-started PRs: `dispatchPrPhase` now spawns a fresh thread when `provider` / `fixerProvider` changes instead of continuing an old provider's thread, and passes the current `model` and `reasoningLevel` on same-provider `threads.send` continuations.
- Instruct maintainer takeover and main-branch fix prompts not to call `update_environment_directory` for temporary worktrees (run commands in the worktree via `git -C` or a subshell instead).

## 0.8.0 — 2026-12-22

- Split the reviewer and the fixer: new optional settings `fixerProvider`, `fixerModel` and `fixerReasoning` run every code-changing phase (maintainer fix, maintainer merge, Green-Lane merge, post-merge release, main-branch fix, issue autopilot) on a separate agent in its own PR thread (`fixerThreadId`), while reviews and failure diagnosis stay on the main agent. Empty `fixerProvider` keeps the previous single-agent behavior.
- Independent verification before merge: the maintainer takeover now only fixes and verifies (`REPO_PULSE_RESULT: ready`); the reviewer then checks the maintainer commits (`MAINTAINER FIX VERIFICATION`), and only an approved head goes to the new `maintainer_merge` stage, which merges exactly that commit and releases. Rejected fixes, failing checks and merge-stage defects (`REPO_PULSE_RESULT: needs_fix`) go back to the fixer, up to `prAutomation.maxTakeoverRounds` (default 3).
- A PR that owns both a reviewer and a fixer thread is reconciled as finished only when neither thread runs.

## 0.7.2 — 2026-12-21

- Stop fork PRs from parking for the owner because GitHub Actions runs await approval: the review prompt no longer tells the reviewer that the owner must approve the run, and a new escalation policy says lane reasons (`checksAwaitingApproval`, `checksNotPassing`, `diffTooLarge`, `untrustedAuthor`, protected paths) are never by themselves a reason for `needs_owner`.
- Re-run the review once per head SHA when a `needs_owner` verdict was produced while runs awaited approval (`escalationRereviewSha`), so PRs already stuck in `awaiting_decision` continue to takeover and merge automatically.
- Maintainer takeover approves waiting fork workflow runs itself only when the diff does not touch `.github/`, CI or install scripts and every job runs on GitHub-hosted runners; it never approves runs on self-hosted runners.

## 0.7.1 — 2026-12-12

- Change `prAutomation.autoFixMainFailures` default from `true` to `false` (opt-in) so Repo Pulse never opens `repo-pulse/fix-main-*` pull requests automatically on failing default-branch CI runs unless explicitly enabled in settings.

## 0.7.0 — 2026-12-11

- Embed the AI Factory structured PR review contract and deterministic closure gate (`src/contracts/review-contract.ts`, `src/modules/review/models/review-gate.ts`): Round 1 assigns deterministic 12-hex finding IDs (`[id]`) to `## Blocking Findings` (`[code]` / `[security]`) and persists `reviewFindings` on the PR item across follow-up `headSha` commits; Round 2+ injects the open `[id]` list into the review prompt, requires `## Previous Findings` verification (`resolved | still_blocking`), fails closed (`unverifiedPreviousFindings`) if any prior `[id]` is omitted, and enforces the configured `prAutomation.reviewStrategy` (`closure_first` default, `search_then_close`, or `full_re_review`) so unrelated `[code]` nitpicks cannot move the goalposts once all prior blockers are closed and no `[regression]` / `[security]` defects were introduced.
- Add `prAutomation.reviewStrategy` to settings UI (`app.tsx`), EN/RU dictionaries (`src/shared/messages.ts`), and PR activity cards (pills showing open blocker counts or all blockers closed).
- Upgrade `prGreenLaneMergePrompt` to dismiss stale own `CHANGES_REQUESTED` reviews and approve non-self PRs before `gh pr merge --squash --auto --match-head-commit <headSha>` so author-fixed PRs auto-merge smoothly once all blockers close.
- Wire full AI Factory skill cycle (`src/modules/review/models/aif-prompts.ts`), fence-aware last-match marker parsing compatible with trailing `aif-gate-result` JSON blocks (`src/modules/review/models/marker-parser.ts`), shipped two-stage preamble stripping for automated stages, tracked-only clean-tree checks, and fork-safe `test-bench` guidance across all prompts.

## 0.6.4 — 2026-12-03

- Release stages now keep README files, `bb.description` and `PLUGIN_OVERVIEW.md` consistent with the merged change before bumping the version: the marketplace crawler builds the store listing from these files, so this replaces marketplace PRs. Pre-authorized stages finish small follow-ups (docs, listing text, CHANGELOG, tests) themselves instead of asking the owner.
- Update the default maintainer contract: point 4 now asks to keep the listing files current instead of opening marketplace PRs through `submit-a-plugin`, and point 5 forbids touching `get-bb/marketplace` PRs and the marketplace fork and asks agents to finish small follow-ups without asking. A saved contract equal to the previous default is migrated automatically.

## 0.6.3 — 2026-12-03

- Keep agents away from the plugin marketplace: release stages no longer sync `get-bb/marketplace`, the owner-decision stage no longer updates it, and every pre-authorized stage forbids opening, updating, commenting on or closing marketplace PRs or pushing to the marketplace fork, overriding the standing contract. Agents only mention a needed marketplace update in their summary.
- Stop takeovers from chaining replacement PRs on the owner's own PRs: `maintainerCanModify` is always false for same-repository branches, so takeovers opened `repo-pulse/takeover-<n>` PRs one after another. A PR whose head branch lives in the repository itself now gets the fixes pushed to its own branch.

## 0.6.2 — 2026-12-03

- Fix takeovers stopping on PRs opened by the automation itself: the takeover merge step required `gh pr review --approve`, which GitHub rejects for the PR author, and agents treated that as a blocker even though no review is required. Approval is now requested only for PRs from other authors; self-authored PRs get a summary comment and are merged.
- Issue autopilot reuses an existing open PR for the same issue instead of opening a duplicate, and every release stage closes open PRs fully superseded by the merged one.

## 0.6.1 — 2026-12-03

- Fix the issue autopilot and other pre-authorized stages stopping after analysis: the owner's standing contract (`prompt`) defaults to "stage 1 analysis only, wait for an explicit owner decision", and agents obeyed it over the stage instructions. Issue autopilot, maintainer takeover, Green-Lane merge, post-merge release and main-branch fix prompts now state that the message is the owner's explicit stage 2 decision for their scope and lift that default, while each stage's own limits still apply.

## 0.6.0 — 2026-12-03

- Add `prAutomation.autoIssues` (default `true`), the issue autopilot: after each poll, new issues and their comments are dispatched once per repository to an `issue_autopilot` thread pre-authorized to finish them. The agent closes already-fixed issues and answers usage questions; for bugs and small safe improvements it fixes the root cause on a `repo-pulse/issue-<number>` PR with `Fixes #<number>`, waits for checks on three systems and `test-bench`, merges the verified head, releases, updates the live hub and closes the issue. Product, scope, breaking or security decisions stay open and become `awaiting_decision` without public replies.
- Resume PRs that a review parked for the author before takeover existed (or while it was off): a reviewed `request_changes` PR in `waiting`, or a clean review stuck in `awaiting_decision`, now enters `maintainer_takeover` once per head SHA (`lastTakeoverSha`). Blocked takeovers, owner decisions and `needs_owner` verdicts are not resumed.
- Every release stage (takeover, Green-Lane merge, post-merge release) now also closes the open issues the PR resolves, with a thank-you comment linking the PR and release, even when the release already existed.
- The takeover agent merges the current base branch into a PR that is behind or conflicts with it instead of stopping.
- Close comment and review cards of a PR once the PR is merged, closed or finished, and when a takeover starts.
- Rename the `waiting` status label to "Waiting for a reply" / «Ждёт ответа»: it means the other side has to answer, not the owner.

## 0.5.0 — 2026-12-03

- Add `prAutomation.maintainerTakeover` (default `true`): Repo Pulse now drives PRs to the end itself. A clean review that Green Lane cannot merge (external author, large diff, protected paths, checks never ran), blocking review findings, failing PR checks and PRs past `maxReviewRounds` continue in the same thread as a `maintainer_takeover` phase that fixes blockers on top of the author's commits, verifies with typecheck/test/build and `test-bench` on three systems, approves safe waiting workflow runs, dismisses stale change requests, merges the verified head with `--match-head-commit` and releases.
- With takeover enabled, the review stage posts nothing on GitHub and failing checks no longer trigger author feedback; `needs_owner` verdicts, drafts, marketplace PRs, disabled auto-merge and moved heads still stop for the owner, and an unfinished takeover stops as `awaiting_decision` with `takeoverBlocked`.
- External changes to `.github/workflows/`, CI or install scripts and secret-like files are never merged by a takeover; dependency changes require an audit.

## 0.4.0 — 2026-12-03

- Make automated PR review converge instead of ping-ponging with fast-responding contributors: a severity policy limits `request_changes` to blocking defects introduced by the PR (everything else becomes non-blocking follow-ups), re-reviews start from `git diff <lastReviewedSha>..<headSha>` and verify earlier blockers instead of moving the goalposts, the final round cannot request changes publicly, and after `prAutomation.maxReviewRounds` (default 3, floored by the owner's existing `CHANGES_REQUESTED` reviews) a new commit moves the PR to `awaiting_decision` with reason `reviewRoundLimit`.
- Recognize fork / first-time-contributor workflow runs waiting for maintainer approval (`action_required`): store `checksAwaitingApproval`, show a localized pill, add the `checksAwaitingApproval` lane reason, and stop the reviewer from asking the author for check results. Repo Pulse never approves such runs itself.
- Add `prAutomation.autoFixMainFailures` (default `true`): a failing latest default-branch run of an active plugin dispatches one `main_fix` agent per failing commit that fixes the root cause in a temporary worktree on `repo-pulse/fix-main-<sha7>` and opens a separate PR; it never pushes to the default branch, merges or releases.
- Keep only the latest failing default-branch run open per repository, mark PR comments and reviews covered by an automated PR phase as handled, and move PR cards already reviewed with `request_changes` (or already given failure feedback) at their current head to `waiting`.
- Persist workflow-run `head_sha` in the GitHub response cache.

## 0.3.1 — 2026-12-03

- Preserve `waiting` status for reviewed PRs when GitHub updates `updated_at` (for example after the review comment is posted) without changing `headSha` or `prChecksState`, and allow owner `Implement` / `Reject` actions on reviewed `request_changes` PRs even if already marked `new` or `waiting`.
- Update reusable `.github/workflows/plugin-ci.yml` to preserve LF line endings on Windows (`core.autocrlf=false`) and install the pinned `bb` CLI before `npm test` for plugins whose test scripts invoke `bb plugin build`.

## 0.3.0 — 2026-12-03

- Add autonomous post-merge release pipeline (`autoReleaseAfterMerge` and `autoReleaseOnMergedPr`, both enabled by default): Green-Lane merges and any tracked PR merged on GitHub now verify the merged commit, check `git tag --contains <mergeCommitSha>` for idempotency, bump SemVer + `CHANGELOG.md`, run checks, tag and create a GitHub Release thanking `@author`, run `test-bench`, update the live BB hub in-place via `bb plugin update`, sync `get-bb/marketplace`, and thank the contributor on the PR.
- Fix PR re-entry after `awaiting_decision`: pushing a new commit (`headSha`) on an open PR now resets `awaiting_decision` back to `new` so checks and AI Factory review automatically rerun in the same `<plugin> -> PR` thread.
- Allow owner `Implement` / `Reject` decisions directly on PRs waiting after `request_changes`, both in the UI and by replying in the linked PR thread.
- Add optional `allowUntrustedGreenLane` toggle (default `false`) in PR automation settings so owners can opt into Green-Lane auto-merge for clean, small external PRs that pass 3-OS CI, AI Factory review, zero protected paths, and `test-bench`.
- Run `npm run test:artifacts --if-present` after `bb plugin build .` in reusable `.github/workflows/plugin-ci.yml`.

## 0.2.1 — 2026-12-03

- Add reusable 3-OS GitHub Actions workflow `.github/workflows/plugin-ci.yml` (and caller `.github/workflows/ci.yml`) inside `bb-plugin-repo-pulse` so BB plugins can run Ubuntu/Windows/macOS `typecheck`, `test`, and pinned `bb plugin build .` with a 6-line caller.
- Distinguish repos with zero configured CI checks (`prChecksState: "none"`) from pending checks, add `prAutomation.reviewWhenNoChecks` (default `true`) with localized EN/RU UI controls and pill, and run AI Factory review in `<plugin> -> PR` while keeping no-CI PRs strictly in Yellow Lane (`awaiting_decision`, never auto-merged).

## 0.2.0 — 2026-12-03

- Refactor the plugin to the Structured Modules (Technical Layer) architecture: `src/contracts/`, `src/shared/`, and `src/modules/{settings,placement,checks,policy,review,activity,dispatch,schedule}/` now carry the implementation; `server.ts`, `host.ts`, and `app.tsx` are thin BB runtime entries, while legacy root files remain backward-compatible re-export shims.
- Add native `<plugin> -> PR` child groups for repository sections through `project-folders` `group_create`, place PR root threads there with `thread_place`, and recursively place child and grandchild subthreads from `thread.created` lineage tracking.
- Add the automated PR lifecycle: failing checks produce bounded redacted log excerpts and one English feedback comment per `headSha`; passing checks trigger AI Factory `/aif-review` and `/aif-security-checklist`; deterministic Green-Lane PRs pin the reviewed commit (`headShaChanged` stops auto-merge in Yellow Lane) and run `test-bench --json` before `gh pr merge --squash --auto --match-head-commit <headSha>`, while Yellow-Lane PRs stop for owner approval.
- Add PR automation settings, the PR group readiness indicator, and localized English/Russian PR check, lane, and review-verdict pills.
- Moved checkouts heal themselves: every check rescans the checkout folder and the fresh path replaces the saved one, so routes match project sections again after a folder moves (for example to another disk behind a symlink). Paths set by hand outside the scanned folder stay. A host that is offline no longer fails the check when checkouts are already known.

## 0.1.9 — 2026-10-17

- Track GitHub core, search and GraphQL rate limits independently, including resource-specific blocking and persistence. Show the main hourly core budget; surface search only when exhausted.
- Default to daily 09:00 Europe/Madrid with configurable time/zone, twice-daily, off and explicit frequent options. Use the native SDK schedule, show the next check, and avoid startup/reload polling unless the last check is older than a day.
- Add mixed-resource, persistence, reset/304, schedule/DST, reload and localized UI regression coverage.

## 0.1.8 — 2026-10-16

- Add a practical README walkthrough from an incoming issue through analysis, an owner decision in the same thread, validation, release and closure; include clarification, decline and blocker behavior. Thanks @VKirill for #1.
- Documentation-only release; plugin behavior and dependencies are unchanged.

## 0.1.4 — 2026-10-16

- Translate the host-rendered empty GitHub secret placeholder on Repo Pulse’s own settings page.

## 0.1.3 — 2026-10-16

- Disable bulk dispatch while read-only report mode is selected; verify the actual Russian page in the SDK UI harness.
- Localize native secret labels only on Repo Pulse’s own settings page.
- Live verification: report agent filed under Plugins / Agency, ran in the repository root, returned a read-only CI report and was stopped.

## 0.1.2 — 2026-10-16

- Follow BB’s Russian interface when the Russifier leaves html lang as English; localize the entire page, header, settings, notifications and own plugin labels. Add dictionary coverage and JSX checks.
- Match each repository to its Projects & Sections folder; show and edit section bindings, create missing sections, validate checkout roots and GitHub origins, and file each spawned thread into the selected section.
- Add read-only report launches and stop the agent if section placement fails.
- Distribute from public GitHub semver tags for managed hub updates.

## 0.1.1 — 2026-10-16

- Abort in-flight GitHub polling when the background service stops; an interrupted poll never starts automatic agents.

## 0.1.0 — 2026-10-16

- Initial release: GitHub PRs, issues, comments, reviews, default-branch CI failures and owner marketplace submissions.
- ETag polling, persistent item state, checkout discovery on an explicit BB host, grouped agent dispatch, lifecycle tracking and automatic report/branch mode (off by default).
- English and Russian native BB interface, Pokecut surfaces, header attention count, Sonner notifications, CLI, read-only agent tool and safe launch preview.
- No core changes; sidebar count replaced by the native panel header because the SDK accessory is not mounted by BB.
