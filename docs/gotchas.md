---
title: Gotchas
type: gotchas
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [gotchas, integration, failure-modes]
sources: [host.ts, sections.ts, server.ts, core.ts, checks.ts, schedule.ts, workflow.ts]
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
