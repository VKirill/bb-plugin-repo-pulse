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

TL;DR: The code and repository history record an analysis-first owner approval workflow and zoned scheduling with resource-specific rate limits (`workflow.ts:27-46`, `schedule.ts:24-47`, `core.ts:217-227`).

## 001. Require owner approval after analysis

**Context:** Earlier workflow allowed full autonomous completion; the repository history records a later change to analysis-first work with owner decisions in the same thread (`c78981d`).

**Decision:** Stage 1 is read-only analysis. Stage 2 requires an explicit owner decision in the same linked thread (`workflow.ts:27-46`, `server.ts:539-584`).

**Status:** Active.

**Consequences:** Analysis prompts prohibit file and public changes; continuation is restricted to selected URLs and owner decision; idle analysis moves to awaiting-decision status (`workflow.ts:27-46`, `core.ts:118-134`).

**Sources:** `c78981d`; `workflow.ts:27-46`; `server.ts:539-584`.

## 002. Compute polling against a named timezone

**Context:** Scheduling needs local clock semantics while BB's cron callback is server-local (`server.ts:1102-1112`).

**Decision:** Store schedule mode, local times, and IANA timezone; compute next due UTC instant by matching formatted local clock time (`schedule.ts:4-20`, `schedule.ts:24-47`).

**Status:** Active.

**Consequences:** The minute callback checks the due instant before calling GitHub; `off` yields no due instant and frequent mode uses the configured interval (`server.ts:1102-1125`, `schedule.ts:24-31`).

**Sources:** `8653fa8`; `schedule.ts:4-47`; `server.ts:1102-1125`.

## 003. Keep API quotas separated by resource

**Context:** GitHub exposes separate resource limits; the history describes separating API quotas (`8653fa8`).

**Decision:** Track `core`, `search`, and `graphql` limits independently and block only the exhausted request resource until reset (`core.ts:217-227`, `core.ts:242-250`).

**Status:** Active.

**Consequences:** The displayed `remaining` field represents core remaining requests; saved legacy scalar metadata is not relabeled as core (`core.ts:182-185`, `server.ts:159-168`).

**Sources:** `8653fa8`; `core.ts:171-180`; `core.ts:217-250`; `server.ts:159-168`.
