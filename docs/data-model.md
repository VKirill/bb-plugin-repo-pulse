---
title: Data model
type: data-model
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [data-model, storage, lifecycle]
sources: [core.ts, schedule.ts, sections.ts, server.ts]
---
# Data model

TL;DR: Repo Pulse persists configuration, activity items, polling metadata, rate budgets, rate limits, HTTP cache entries, and archived repository ids in BB key-value storage (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`, `src/modules/activity/server/services/poll-service.ts`).

## Schema overview

```mermaid
erDiagram
  CONFIG ||--o{ ITEM : configures
  CONFIG ||--o{ ROUTE_BINDING : contains
  CONFIG ||--|| SCHEDULE : contains
  ITEM ||--o| THREAD : links
  META ||--o{ RATE_LIMIT : summarizes
  HTTP_CACHE }o..o{ ITEM : supports-polling
```

These are logical records in BB KV, not SQL tables. Item, config, schedule, and route binding structures are declared in Zod schemas (`src/modules/settings/models/config.ts`, `src/modules/schedule/models/schedule.ts`, `src/modules/placement/models/route.ts`).

## Records

### Config (`config`)

Purpose: plugin settings and repository routing. Startup reads it; settings, scan, binding, and save-config operations write it. Polling, route resolution, scheduling, and thread launch read it (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`).

| Field | Meaning |
|---|---|
| `owner` | GitHub account queried for owned plugins; default `VKirill` (`src/modules/settings/models/config.ts`). |
| `repositories` | GitHub `owner/repo` strings; maximum 100 (`src/modules/settings/models/config.ts`). |
| `excludedRepositories` | Repositories excluded from monitoring; defaults include `VKirill/bb-plugin-agency` (`src/modules/settings/models/config.ts`). |
| `projectId`, `hostId`, `scanRoot` | BB project, host, and directory used for checkout discovery (`src/modules/settings/models/config.ts`). |
| `checkouts` | Map from `owner/repo` to local checkout path (`src/modules/settings/models/config.ts`). |
| `bindings` | Manual repository-to-folder binding records (`src/modules/settings/models/config.ts`, `src/modules/placement/models/route.ts`). |
| `parentFolderId` | Preferred parent folder id for newly created project sections (`src/modules/settings/models/config.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`). |
| `provider`, `model`, `reasoning`, `permission` | BB agent spawn options for the reviewer agent (analysis, PR review, failure diagnosis); permission is `full`, `auto`, or `accept-edits` (`src/modules/settings/models/config.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`). |
| `fixerProvider`, `fixerModel`, `fixerReasoning` | Optional separate agent for code-changing phases (`maintainer_takeover`, `maintainer_merge`, `green_lane_merge`, `post_merge_release`, `main_fix`, issue autopilot). Empty `fixerProvider` = use the reviewer agent. The fixer runs in its own PR thread (`fixerThreadId`), placed in the same PR group. |
| `prAutomation.maxTakeoverRounds` | Maximum maintainer fix rounds per PR (default 3); afterwards the PR waits for the owner with `takeoverRoundLimit`. |
| `intervalMinutes` | Frequent mode interval, integer 5–1440 minutes (`src/modules/settings/models/config.ts`). |
| `schedule` | Daily/twice/off/frequent mode, local times, IANA timezone (`src/modules/schedule/models/schedule.ts`). |
| `automatic` | Enables automatic analysis launches after refresh (`src/modules/settings/models/config.ts`, `src/modules/activity/server/services/poll-service.ts`). |
| `marketplace` | Enables marketplace polling (`src/modules/settings/models/config.ts`, `src/modules/activity/server/services/poll-service.ts`). |
| `prompt` | Agent contract with recognized interpolation keys (`src/modules/settings/models/config.ts`, `src/modules/activity/models/item.ts`). |

### Item (`item:<id>`)

Purpose: durable GitHub activity and workflow state. Startup and polling read records; `put`, mark, launch, and thread lifecycle handlers write them. The app snapshot, attention counter, batch dispatcher, and linked-thread reconciliation read them (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

| Field | Meaning |
|---|---|
| `id` | Stable item key used as suffix in KV. |
| `repo`, `sourceRepo` | Target repository and optional source repository, including marketplace origin (`src/modules/activity/models/item.ts`). |
| `manual`, `decision`, `reason`, `bot`, `ignored` | Explicit tracking, owner decision (`implement`/`reject`), classification, bot and display/exclusion flags (`src/modules/activity/models/item.ts`). |
| `kind` | `issue`, `pr`, `comment`, `review`, `ci`, or `marketplace` (`src/modules/activity/models/item.ts`). |
| `number`, `author`, `title`, `url`, `updated` | GitHub source identity and display/update data (`src/modules/activity/models/item.ts`). |
| `fingerprint` | Change detector used to reopen changed items and track seen state (`src/modules/activity/models/item.ts`). |
| `status` | Lifecycle: new, running, analysis, awaiting_decision, implementing, rejected, waiting, done, muted, marketplace_waiting, maintainer_waiting (`src/modules/activity/models/item.ts`). |
| `closed` | Source closure flag; closed records map to done/rejected (`src/modules/activity/models/item.ts`). |
| `threadId` | BB thread associated with this work (`src/modules/activity/models/item.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`). |
| `seen` | Fingerprint last acknowledged by user or launch (`src/modules/activity/models/item.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). |

Lifecycle transitions occur through `mergeItem` and `threadStatus` (`src/modules/activity/models/item.ts`):

| From | To | Function | When |
|---|---|---|---|
| absent | incoming state | `mergeItem` (`src/modules/activity/models/item.ts`) | First observation |
| open, changed fingerprint | `new` | `mergeItem` (`src/modules/activity/models/item.ts`) | New source activity unless a protected active/decision state applies |
| active thread | `awaiting_decision` | `threadStatus` (`src/modules/activity/models/item.ts`) | Analysis thread ends without closure |
| awaiting decision | implementing | `decideUnlocked` (`src/modules/dispatch/server/services/dispatch-service.ts`) | Owner selects implement or reject |
| any item | done/rejected | `mergeItem` / `threadStatus` (`src/modules/activity/models/item.ts`) | GitHub source closes |
| idle item | waiting/marketplace_waiting/maintainer_waiting | `threadStatus` (`src/modules/activity/models/item.ts`) | Thread stops or marketplace classification applies |
| any eligible item | muted | `mark` RPC (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) | User mutes item |

Invariants: closed items resolve according to decision; muted and active phases resist ordinary incoming status replacement; `threadId`, decision, and seen state survive merges (`src/modules/activity/models/item.ts`). The UI marks items as seen by fingerprint and cannot manually mark an active phase (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

### Route binding

Purpose: pin a repository to a BB project folder and checkout. Settings writes bindings inside `config`; route resolution and agent launch read them. Each binding contains nonempty project, folder, host, and checkout identifiers (`src/modules/placement/models/route.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

### Poll metadata (`meta`)

Purpose: polling summary. Startup and snapshot read it; refresh writes it. Fields are last-check time, errors, authentication flag, core remaining count, and per-resource rate limits (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`, `src/modules/activity/server/services/poll-service.ts`). `lastCheck` is an ISO timestamp; errors are capped to 100 entries (`src/modules/activity/server/services/poll-service.ts`).

### Anonymous budget (`anonymous-budget`)

Purpose: shared anonymous GitHub request count and reset instant. Refresh and explicit tracking read and write it (`src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). Request count resets after its one-hour window (`src/modules/activity/server/repositories/github-client.ts`).

### Per-token rate limits (`rate-limits:<sha256(token-or-anonymous)>`)

Purpose: preserve core, search, and GraphQL remaining/limit/reset values separately for each credential identity. Refresh and tracking read and write these records (`src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). Each resource record has nullable numeric `remaining`, `limit`, and reset epoch (`src/modules/activity/models/item.ts`).

### HTTP cache (`http:v3:<sha256(request-key)>`)

Purpose: ETag plus cached response data for GitHub requests. The `Github` transport reads and writes entries as it polls or tracks an item (`src/modules/activity/server/services/poll-service.ts`, `src/modules/activity/server/repositories/github-client.ts`). Cache keys are hashes of request keys; response bodies used for comments are not persisted as arbitrary conversation records (`src/modules/activity/models/item.ts`, `src/modules/activity/server/services/poll-service.ts`).

### Archived repositories (`archived-repos`)

Purpose: retain repositories identified as archived so they can be excluded from watching. Startup and watch filtering read the list; polling writes it (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`, `src/modules/activity/server/services/poll-service.ts`). Value is a string array of repository identifiers.

## Retention and cleanup

The code shown loads and updates KV records but defines no scheduled deletion or retention cleanup for items, cache entries, rate records, or archived repo keys (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/activity/server/services/poll-service.ts`).

## Referenced by

- [Architecture](architecture.md)
- [Repo Pulse Overview](overview.md)
