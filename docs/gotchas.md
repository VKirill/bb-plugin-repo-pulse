---
title: Gotchas
type: gotchas
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [gotchas, integration, failure-modes]
sources:
  - host.ts
  - server.ts
  - src/contracts/agent-contract.ts
  - src/modules/activity/server/services/pending-pr-checks.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
  - src/modules/dispatch/server/services/github-actions-executor.ts
  - src/modules/dispatch/server/services/pr-orchestrator.ts
  - src/modules/dispatch/server/services/release-service.ts
  - src/modules/dispatch/server/repositories/budget-repository.ts
  - src/modules/placement/host/checkout-handlers.ts
  - src/modules/placement/host/release-handlers.ts
  - src/modules/placement/models/route.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
---
# Gotchas

TL;DR: Launch and release depend on exact checkout and section identity, code squash merge enforces 5 live guards pinned to `headSha`, daily model budget pauses only LLM launches, and scripted worktree releases surface per-repo failures for «Повторить выпуск».

## Critical

### A checkout path alone does not authorize a launch or release

**Problem:** Launch and host `release` revalidate the path as the canonical Git root and compare the GitHub origin to the requested repository (`src/modules/placement/host/checkout-handlers.ts`, `src/modules/placement/host/release-handlers.ts`).

**Risk:** A parent directory, nested worktree path, or checkout with a mismatched origin fails as `checkoutInvalid`.

**Workaround:** Configure the repository's actual Git root and matching GitHub remote.

### Agent launch requires an exact project section

**Problem:** Automatic matching requires same host and normalized exact path; no parent-folder fallback exists (`src/modules/placement/models/route.ts`).

**Risk:** Dispatch stops with `sectionMissing` or `bindingInvalid` when the checkout is not represented by a folder.

**Workaround:** Register the checkout folder or bind the repository to a valid folder on the same host (`src/modules/dispatch/server/services/dispatch-service.ts`).

### Protected-path approval is pinned to one `headSha`

**Problem:** External PRs touching `protectedPaths` (or built-in sensitive filenames like `.env*`, `*secret*`, `*credential*`, `*.pem`, `*.key`) require owner approval via `approve_protected_merge` (`src/modules/policy/models/risk-policy.ts`, `src/modules/dispatch/server/services/github-actions-executor.ts`).

**Risk:** Any new commit pushed to the PR automatically clears `ownerApprovedMergeSha` (`mergeItem` in `src/modules/activity/models/item.ts`) and blocks merge with `headShaMismatch` until the new head is reviewed and re-approved.

**Workaround:** Wait for the new commit's review to finish, then click **Approve merge** («Разрешить слияние») again if needed.

## High

### Owner decisions must target an idle analysis thread

**Problem:** Decision continuation requires an item in `awaiting_decision`, an open item, an existing thread, and a non-active thread (`src/modules/dispatch/server/services/dispatch-service.ts`).

**Risk:** Concurrent thread work or decisions for another item fail with `repoBusy` or `decisionRequired`.

**Workaround:** Wait for analysis to finish and decide the selected item in its linked thread. Recognized owner messages are defined in `src/modules/review/models/pr-prompts.ts`.

### Failed placement stops a spawned thread

**Problem:** If Project Folders cannot place a newly spawned thread, the server stops it and returns `placementFailed` (`src/modules/dispatch/server/services/dispatch-service.ts`).

**Risk:** The thread id is not saved on the item, even though spawn occurred.

**Workaround:** Restore Project Folders access and retry launch.

### Daily model budget fuse pauses LLM launches only

**Problem:** When `model-budget:v1` reaches `dailyModelRunsLimit` (default 20/day in the configured schedule timezone), new automated LLM review/fixer launches pause (`src/modules/dispatch/server/repositories/budget-repository.ts`).

**Risk:** Queued PR reviews wait until midnight rollover unless the owner extends the limit.

**Workaround:** Click **Continue today** («Продолжить сегодня», RPC `resume_daily_budget`) to add +20 runs for today. Polling, non-LLM screening, code squash merges, and scripted releases continue even while paused.

### Scripted release failures stay stamped until retried

**Problem:** When host `release`, GitHub Release creation, or `update_hub` fails (for example, pre-tag 3-OS `test-bench` failure or hub lock timeout), `release-service.ts` stamps `releaseFailedStep` and `releaseFailedError` on the unreleased merged PRs and does not auto-loop (`src/modules/dispatch/server/services/release-service.ts`).

**Risk:** Automatic polling skips re-running a failed release until the owner intervenes.

**Workaround:** Fix the underlying issue and click **Retry release** («Повторить выпуск») in the repository banner or run `bb repo-pulse retry-release <owner/repo>`.

### Maintainer gate classification needs corroborating evidence

**Problem:** `maintainerGateOnly` rejects unrelated failure annotations/log errors and requires matching step/check evidence (`src/modules/checks/models/check-classifier.ts`).

**Risk:** Missing logs or extra validation failures remain actionable rather than entering maintainer-wait state.

**Workaround:** Inspect the check's jobs, annotations, and bounded log result before changing classification.

### `aif-gate-result` ordering and fenced marker stripping

**Problem:** AI Factory gate skills require the fenced `aif-gate-result` JSON block to appear last with nothing after the closing fence, while Repo Pulse parses `REPO_PULSE_VERDICT:` and `REPO_PULSE_RESULT:` markers outside fenced code blocks (`src/modules/review/models/marker-parser.ts`).

**Risk:** Putting the Repo Pulse marker inside a code fence, after the gate fence, or omitting it leaves the outcome unparsed; the server logs a `[dispatch]` warning and moves the item to `awaiting_decision`.

**Workaround:** Always place the standalone `REPO_PULSE_VERDICT:` / `REPO_PULSE_RESULT:` line immediately before the final fenced `aif-gate-result` JSON block (or as the final line when no gate ran).

### `aif-chat` delegation inside temporary `/tmp` worktrees

**Problem:** `bb plugin run aif-chat spawn-worker` and `bring-back` copy from and write back to the thread's configured checkout, not an ad-hoc `/tmp` worktree (`src/modules/review/models/aif-prompts.ts`).

**Risk:** Running `spawn-worker` or `bring-back` during `maintainer_takeover` or `issue_autopilot` mutates the shared repository checkout instead of the isolated PR worktree.

**Workaround:** Edit directly inside the isolated `/tmp` worktree. Read-only `bb plugin run aif-chat spawn-checker --role review|verify` is safe when the brief explicitly pins the absolute worktree path, target `headSha`, and canonical `${checkout}` context paths.

### Untracked local AI Factory / BB files vs clean-checkout checks

**Problem:** Local checkouts frequently contain untracked `.ai-factory.json`, `.bb/`, or `.claude/` files. Literal `git status` reports the tree as dirty even when no tracked file changed.

**Risk:** Cleanliness checks fail falsely if they inspect untracked files.

**Workaround:** Verify tracked cleanliness with `git status --porcelain --untracked-files=no` (`cleanTrackedTreeRule`). Scripted releases run inside a fresh temporary git worktree so the shared checkout is never mutated.

### Fork PR verification and infrastructure failures in `test-bench`

**Problem:** External fork PR branches do not exist on the upstream repository URL, and a fork's stale default branch can carry unrelated long paths on Windows.

**Risk:** Running `test-bench` against the base repository URL fails to resolve the fork ref, and blaming the contributor for clone/transport/`Filename too long` failures posts misleading defect feedback.

**Workaround:** Resolve `isCrossRepository`, `headRepositoryOwner`, `headRefName`, and `headRefOid` via `gh pr view`, run `test-bench` against the resolved head repository URL and pinned commit/ref, retry once on transient errors, and classify transport/clone/path-limit failures as infrastructure blockers rather than PR code defects.

## Medium

### Checkout scan is shallow and bounded

**Problem:** Scan checks immediate child directories only and rejects roots with over 1,000 entries (`src/modules/placement/host/checkout-handlers.ts`).

**Risk:** Nested checkouts are not discovered automatically.

**Workaround:** Configure a scan root with direct checkout children or set checkout paths explicitly.

### Scheduled `poll` vs bounded pending-PR check watcher

**Problem:** Full `poll` uses a minute clock tick against a computed zoned due instant (e.g. every `intervalMinutes = 120`) inside the serial queue, while `pending-pr-checks.ts` only polls GitHub between scheduled checks for PRs already in progress whose checks are pending (every 5 minutes, max 30 minutes) (`src/modules/dispatch/server/handlers/rpc-handlers.ts`, `src/modules/activity/server/services/pending-pr-checks.ts`).

**Risk:** A reload does not imply an immediate full poll (though `startup` immediately resumes pending releases without hitting GitHub for repo listing), and brand-new untouched PRs wait for the next scheduled check.

**Workaround:** Use the displayed next check and the manual refresh action for an immediate full poll.

### CLI fallback help is incomplete

**Problem:** The registered CLI includes `track` and `decide`, while fallback help lists only `list`, `refresh`, `run`, and `retry-release` (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

**Risk:** Help output omits valid commands.

**Workaround:** Use command usage strings in the CLI registration or [API](api.md).
