---
title: Architectural decisions
type: decisions
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [decisions, adr, workflow]
sources: [workflow.ts, core.ts, schedule.ts, server.ts]
---
# Architectural decisions

TL;DR: The code and repository history record an analysis-first owner approval workflow and zoned scheduling with resource-specific rate limits (`src/modules/review/models/pr-prompts.ts`, `src/modules/schedule/models/schedule.ts`, `src/modules/activity/server/repositories/github-client.ts`).

## 001. Require owner approval after analysis

**Context:** Earlier workflow allowed full autonomous completion; the repository history records a later change to analysis-first work with owner decisions in the same thread (`c78981d`).

**Decision:** Stage 1 is read-only analysis. Stage 2 requires an explicit owner decision in the same linked thread (`src/modules/review/models/pr-prompts.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

**Status:** Active.

**Consequences:** Analysis prompts prohibit file and public changes; continuation is restricted to selected URLs and owner decision; idle analysis moves to awaiting-decision status (`src/modules/review/models/pr-prompts.ts`, `src/modules/activity/models/item.ts`).

**Sources:** `c78981d`; `src/modules/review/models/pr-prompts.ts`; `src/modules/dispatch/server/services/dispatch-service.ts`.

## 002. Compute polling against a named timezone

**Context:** Scheduling needs local clock semantics while BB's cron callback is server-local (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

**Decision:** Store schedule mode, local times, and IANA timezone; compute next due UTC instant by matching formatted local clock time (`src/modules/schedule/models/schedule.ts`).

**Status:** Active.

**Consequences:** The minute callback checks the due instant before calling GitHub; `off` yields no due instant and frequent mode uses the configured interval (`src/modules/dispatch/server/handlers/rpc-handlers.ts`, `src/modules/schedule/models/schedule.ts`).

**Sources:** `8653fa8`; `src/modules/schedule/models/schedule.ts`; `src/modules/dispatch/server/handlers/rpc-handlers.ts`.

## 003. Keep API quotas separated by resource

**Context:** GitHub exposes separate resource limits; the history describes separating API quotas (`8653fa8`).

**Decision:** Track `core`, `search`, and `graphql` limits independently and block only the exhausted request resource until reset (`src/modules/activity/server/repositories/github-client.ts`).

**Status:** Active.

**Consequences:** The displayed `remaining` field represents core remaining requests; saved legacy scalar metadata is not relabeled as core (`src/modules/activity/server/repositories/github-client.ts`, `src/modules/activity/server/repositories/item-repository.ts`).

**Sources:** `8653fa8`; `src/modules/activity/models/item.ts`; `src/modules/activity/server/repositories/github-client.ts`; `src/modules/activity/server/repositories/item-repository.ts`.
