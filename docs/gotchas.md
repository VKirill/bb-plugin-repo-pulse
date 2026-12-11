---
title: Gotchas
type: gotchas
created: 2026-10-18
updated: 2026-12-04
status: active
confidence: high
tags: [gotchas, integration, failure-modes]
sources:
  - host.ts
  - sections.ts
  - server.ts
  - src/contracts/agent-contract.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
---
# Gotchas

TL;DR: Launch depends on exact checkout and section identity, owner decisions are stateful thread events, and polling/rate-limit state persists in BB KV (`src/modules/placement/models/route.ts`, `src/modules/review/models/pr-prompts.ts`, `src/modules/activity/server/services/poll-service.ts`).

## Critical

### A checkout path alone does not authorize a launch

**Problem:** Launch revalidates the path as the Git root and compares the GitHub origin to the requested repository (`src/modules/placement/host/checkout-handlers.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

**Risk:** A parent directory, nested worktree path, or checkout with a mismatched origin fails as `checkoutInvalid`.

**Workaround:** Configure the repository's actual Git root and matching GitHub remote.

### Agent launch requires an exact project section

**Problem:** Automatic matching requires same host and normalized exact path; no parent-folder fallback exists (`src/modules/placement/models/route.ts`).

**Risk:** Dispatch stops with `sectionMissing` or `bindingInvalid` when the checkout is not represented by a folder.

**Workaround:** Register the checkout folder or bind the repository to a valid folder on the same host (`src/modules/dispatch/server/services/dispatch-service.ts`).

## High

### Owner decisions must target an idle analysis thread

**Problem:** Decision continuation requires an item in `awaiting_decision`, an open item, an existing thread, and a non-active thread (`src/modules/dispatch/server/services/dispatch-service.ts`).

**Risk:** Concurrent thread work or decisions for another item fail with `repoBusy` or `decisionRequired`.

**Workaround:** Wait for analysis to finish and decide the selected item in its linked thread. Recognized owner messages are defined in `src/modules/review/models/pr-prompts.ts`.

### Failed placement stops a spawned thread

**Problem:** If Project Folders cannot place a newly spawned thread, the server stops it and returns `placementFailed` (`src/modules/dispatch/server/services/dispatch-service.ts`).

**Risk:** The thread id is not saved on the item, even though spawn occurred.

**Workaround:** Restore Project Folders access and retry launch.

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

**Risk:** Running `spawn-worker` or `bring-back` during `maintainer_takeover`, `main_fix`, or `issue_autopilot` mutates the shared repository checkout instead of the isolated PR worktree.

**Workaround:** Edit directly inside the isolated `/tmp` worktree. Read-only `bb plugin run aif-chat spawn-checker --role review|verify` is safe when the brief explicitly pins the absolute worktree path, target `headSha`, and canonical `${checkout}` context paths.

### Untracked local AI Factory / BB files vs clean-checkout checks

**Problem:** Local checkouts frequently contain untracked `.ai-factory.json`, `.bb/`, or `.claude/` files. Literal `git status` reports the tree as dirty even when no tracked file changed.

**Risk:** Merge and release preconditions fail falsely if they check untracked files.

**Workaround:** Verify tracked cleanliness with `git status --porcelain --untracked-files=no` (`cleanTrackedTreeRule`).

### Fork PR verification and infrastructure failures in `test-bench`

**Problem:** External fork PR branches do not exist on the upstream repository URL, and a fork's stale default branch can carry unrelated long paths on Windows.

**Risk:** Running `test-bench` against the base repository URL fails to resolve the fork ref, and blaming the contributor for clone/transport/`Filename too long` failures posts misleading defect feedback.

**Workaround:** Resolve `isCrossRepository`, `headRepositoryOwner`, `headRefName`, and `headRefOid` via `gh pr view`, run `test-bench` against the resolved head repository URL and pinned commit/ref, retry once on transient errors, and classify transport/clone/path-limit failures as infrastructure blockers rather than PR code defects.

## Medium

### Checkout scan is shallow and bounded

**Problem:** Scan checks immediate child directories only and rejects roots with over 1000 entries (`src/modules/placement/host/checkout-handlers.ts`).

**Risk:** Nested checkouts are not discovered automatically.

**Workaround:** Configure a scan root with direct checkout children or set checkout paths explicitly.

### Schedule polling uses a minute tick and a computed zoned instant

**Problem:** SDK cron has no timezone setting; the plugin checks its own scheduled instant inside the minute callback (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

**Risk:** The callback is not itself the configured local schedule and a reload does not imply an immediate poll (`src/modules/schedule/models/schedule.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`).

**Workaround:** Use the displayed next check and the manual refresh action for an immediate poll.

### CLI fallback help is incomplete

**Problem:** The registered CLI includes `track` and `decide`, while fallback help lists only list, refresh, and run (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

**Risk:** Help output omits valid commands.

**Workaround:** Use command usage strings in the CLI registration or [API](api.md).
