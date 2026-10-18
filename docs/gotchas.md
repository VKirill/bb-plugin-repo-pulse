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

TL;DR: Launch depends on exact checkout and section identity, owner decisions are stateful thread events, and polling/rate-limit state persists in BB KV (`sections.ts:50-103`, `workflow.ts:6-25`, `server.ts:623-653`).

## Critical

### A checkout path alone does not authorize a launch

**Problem:** Launch revalidates the path as the Git root and compares the GitHub origin to the requested repository (`host.ts:25-46`, `server.ts:459-464`).

**Risk:** A parent directory, nested worktree path, or checkout with a mismatched origin fails as `checkoutInvalid`.

**Workaround:** Configure the repository's actual Git root and matching GitHub remote.

### Agent launch requires an exact project section

**Problem:** Automatic matching requires same host and normalized exact path; no parent-folder fallback exists (`sections.ts:72-103`).

**Risk:** Dispatch stops with `sectionMissing` or `bindingInvalid` when the checkout is not represented by a folder.

**Workaround:** Register the checkout folder or bind the repository to a valid folder on the same host (`server.ts:355-376`, `server.ts:378-419`).

## High

### Owner decisions must target an idle analysis thread

**Problem:** Decision continuation requires an item in `awaiting_decision`, an open item, an existing thread, and a non-active thread (`server.ts:539-558`).

**Risk:** Concurrent thread work or decisions for another item fail with `repoBusy` or `decisionRequired`.

**Workaround:** Wait for analysis to finish and decide the selected item in its linked thread. Recognized owner messages are defined in `workflow.ts:6-19`.

### Failed placement stops a spawned thread

**Problem:** If Project Folders cannot place a newly spawned thread, the server stops it and returns `placementFailed` (`server.ts:479-515`).

**Risk:** The thread id is not saved on the item, even though spawn occurred.

**Workaround:** Restore Project Folders access and retry launch.

### Maintainer gate classification needs corroborating evidence

**Problem:** `maintainerGateOnly` rejects unrelated failure annotations/log errors and requires matching step/check evidence (`checks.ts:15-57`).

**Risk:** Missing logs or extra validation failures remain actionable rather than entering maintainer-wait state.

**Workaround:** Inspect the check's jobs, annotations, and bounded log result before changing classification.

## Medium

### Checkout scan is shallow and bounded

**Problem:** Scan checks immediate child directories only and rejects roots with over 1000 entries (`host.ts:48-56`).

**Risk:** Nested checkouts are not discovered automatically.

**Workaround:** Configure a scan root with direct checkout children or set checkout paths explicitly.

### Schedule polling uses a minute tick and a computed zoned instant

**Problem:** SDK cron has no timezone setting; the plugin checks its own scheduled instant inside the minute callback (`server.ts:1102-1112`).

**Risk:** The callback is not itself the configured local schedule and a reload does not imply an immediate poll (`schedule.ts:24-47`, `server.ts:1114-1125`).

**Workaround:** Use the displayed next check and the manual refresh action for an immediate poll.

### CLI fallback help is incomplete

**Problem:** The registered CLI includes `track` and `decide`, while fallback help lists only list, refresh, and run (`server.ts:1131-1159`, `server.ts:1186-1191`).

**Risk:** Help output omits valid commands.

**Workaround:** Use command usage strings in the CLI registration or [API](api.md).
