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

TL;DR: Repo Pulse persists configuration, activity items, polling metadata, rate budgets, rate limits, HTTP cache entries, and archived repository ids in BB key-value storage (`server.ts:129-169`, `server.ts:259-262`, `server.ts:623-653`, `server.ts:944-960`).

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

These are logical records in BB KV, not SQL tables. Item, config, schedule, and route binding structures are declared in Zod schemas (`core.ts:5-67`, `schedule.ts:4-21`, `sections.ts:2-33`).

## Records

### Config (`config`)

Purpose: plugin settings and repository routing. Startup reads it; settings, scan, binding, and save-config operations write it. Polling, route resolution, scheduling, and thread launch read it (`server.ts:129-133`, `server.ts:315-324`, `server.ts:355-376`, `server.ts:1018-1028`).

| Field | Meaning |
|---|---|
| `owner` | GitHub account queried for owned plugins; default `VKirill` (`core.ts:5-9`). |
| `repositories` | GitHub `owner/repo` strings; maximum 100 (`core.ts:10-13`). |
| `excludedRepositories` | Repositories excluded from monitoring; defaults include `VKirill/bb-plugin-agency` (`core.ts:14-16`). |
| `projectId`, `hostId`, `scanRoot` | BB project, host, and directory used for checkout discovery (`core.ts:17-20`). |
| `checkouts` | Map from `owner/repo` to local checkout path (`core.ts:19-21`). |
| `bindings` | Manual repository-to-folder binding records (`core.ts:20-22`, `sections.ts:12-18`). |
| `parentFolderId` | Preferred parent folder id for newly created project sections (`core.ts:21-22`, `server.ts:389-402`). |
| `provider`, `model`, `reasoning`, `permission` | BB agent spawn options; permission is `full`, `auto`, or `accept-edits` (`core.ts:23-26`, `server.ts:479-500`). |
| `intervalMinutes` | Frequent mode interval, integer 5–1440 minutes (`core.ts:27-28`). |
| `schedule` | Daily/twice/off/frequent mode, local times, IANA timezone (`schedule.ts:4-20`). |
| `automatic` | Enables automatic analysis launches after refresh (`core.ts:29`, `server.ts:961-964`). |
| `marketplace` | Enables marketplace polling (`core.ts:30`, `server.ts:933-940`). |
| `prompt` | Agent contract with recognized interpolation keys (`core.ts:31`, `core.ts:145-168`). |

### Item (`item:<id>`)

Purpose: durable GitHub activity and workflow state. Startup and polling read records; `put`, mark, launch, and thread lifecycle handlers write them. The app snapshot, attention counter, batch dispatcher, and linked-thread reconciliation read them (`server.ts:134-150`, `server.ts:246-262`, `server.ts:278-313`).

| Field | Meaning |
|---|---|
| `id` | Stable item key used as suffix in KV. |
| `repo`, `sourceRepo` | Target repository and optional source repository, including marketplace origin (`core.ts:34-37`). |
| `manual`, `decision`, `reason`, `bot`, `ignored` | Explicit tracking, owner decision (`implement`/`reject`), classification, bot and display/exclusion flags (`core.ts:38-43`). |
| `kind` | `issue`, `pr`, `comment`, `review`, `ci`, or `marketplace` (`core.ts:43-44`). |
| `number`, `author`, `title`, `url`, `updated` | GitHub source identity and display/update data (`core.ts:44-49`). |
| `fingerprint` | Change detector used to reopen changed items and track seen state (`core.ts:49`, `core.ts:68-99`). |
| `status` | Lifecycle: new, running, analysis, awaiting_decision, implementing, rejected, waiting, done, muted, marketplace_waiting, maintainer_waiting (`core.ts:50-62`). |
| `closed` | Source closure flag; closed records map to done/rejected (`core.ts:63`, `core.ts:77-80`). |
| `threadId` | BB thread associated with this work (`core.ts:64`, `server.ts:516-525`). |
| `seen` | Fingerprint last acknowledged by user or launch (`core.ts:65`, `server.ts:1046-1053`). |

Lifecycle transitions occur through `mergeItem` and `threadStatus` (`core.ts:68-136`):

| From | To | Function | When |
|---|---|---|---|
| absent | incoming state | `mergeItem` (`core.ts:68-69`) | First observation |
| open, changed fingerprint | `new` | `mergeItem` (`core.ts:70-97`) | New source activity unless a protected active/decision state applies |
| active thread | `awaiting_decision` | `threadStatus` (`core.ts:118-129`) | Analysis thread ends without closure |
| awaiting decision | implementing | `decideUnlocked` (`server.ts:545-584`) | Owner selects implement or reject |
| any item | done/rejected | `mergeItem` / `threadStatus` (`core.ts:77-80`, `core.ts:115-123`) | GitHub source closes |
| idle item | waiting/marketplace_waiting/maintainer_waiting | `threadStatus` (`core.ts:128-134`) | Thread stops or marketplace classification applies |
| any eligible item | muted | `mark` RPC (`server.ts:1041-1055`) | User mutes item |

Invariants: closed items resolve according to decision; muted and active phases resist ordinary incoming status replacement; `threadId`, decision, and seen state survive merges (`core.ts:68-99`, `core.ts:100-136`). The UI marks items as seen by fingerprint and cannot manually mark an active phase (`server.ts:1041-1053`).

### Route binding

Purpose: pin a repository to a BB project folder and checkout. Settings writes bindings inside `config`; route resolution and agent launch read them. Each binding contains nonempty project, folder, host, and checkout identifiers (`sections.ts:12-18`, `server.ts:355-376`, `sections.ts:50-103`).

### Poll metadata (`meta`)

Purpose: polling summary. Startup and snapshot read it; refresh writes it. Fields are last-check time, errors, authentication flag, core remaining count, and per-resource rate limits (`server.ts:152-169`, `server.ts:248-257`, `server.ts:948-960`). `lastCheck` is an ISO timestamp; errors are capped to 100 entries (`server.ts:948-960`).

### Anonymous budget (`anonymous-budget`)

Purpose: shared anonymous GitHub request count and reset instant. Refresh and explicit tracking read and write it (`server.ts:623-625`, `server.ts:944-946`, `server.ts:975-1006`). Request count resets after its one-hour window (`core.ts:211-227`).

### Per-token rate limits (`rate-limits:<sha256(token-or-anonymous)>`)

Purpose: preserve core, search, and GraphQL remaining/limit/reset values separately for each credential identity. Refresh and tracking read and write these records (`server.ts:627-634`, `server.ts:945-946`, `server.ts:975-1006`). Each resource record has nullable numeric `remaining`, `limit`, and reset epoch (`core.ts:171-180`).

### HTTP cache (`http:v3:<sha256(request-key)>`)

Purpose: ETag plus cached response data for GitHub requests. The `Github` transport reads and writes entries as it polls or tracks an item (`server.ts:635-653`, `core.ts:182-240`). Cache keys are hashes of request keys; response bodies used for comments are not persisted as arbitrary conversation records (`core.ts:170`, `server.ts:638-646`).

### Archived repositories (`archived-repos`)

Purpose: retain repositories identified as archived so they can be excluded from watching. Startup and watch filtering read the list; polling writes it (`server.ts:190-192`, `server.ts:230-245`, `server.ts:944-945`). Value is a string array of repository identifiers.

## Retention and cleanup

The code shown loads and updates KV records but defines no scheduled deletion or retention cleanup for items, cache entries, rate records, or archived repo keys (`server.ts:129-169`, `server.ts:623-653`, `server.ts:944-960`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](architecture.md)
- [Repo Pulse Overview](overview.md)
