---
title: Architecture
type: architecture
created: 2026-10-18
updated: 2026-12-04
status: active
confidence: high
tags: [architecture, bb-plugin, runtime, structured-modules]
sources:
  - package.json
  - server.ts
  - app.tsx
  - host.ts
  - src/contracts/rpc.ts
  - src/contracts/host.ts
  - src/contracts/agent-contract.ts
  - src/modules/activity/server/services/poll-service.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
  - src/modules/placement/server/services/placement-service.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
  - src/modules/settings/models/config.ts
---
# Architecture

TL;DR: BB loads three thin plugin entries. `server.ts` composes Structured Modules that own state and integrations, `app.tsx` renders the React interface through typed RPC, and `host.ts` verifies or scans local Git checkouts. Feature logic lives under `src/modules/` with downward dependencies (`handlers -> services -> repositories -> models`).

## System Context

```mermaid
C4Context
  title Repo Pulse context
  Person(owner, "BB user", "Reviews repository activity and approves uncertain agent work")
  System_Boundary(bb, "BB") {
    Container(plugin, "Repo Pulse", "BB plugin", "Polls GitHub, places PR threads, and coordinates linked agents")
    Container(folders, "Project Folders", "BB plugin", "Lists sections, creates PR groups, places threads")
    Container(env, "Env Catalog", "BB plugin", "Optional GH_TOKEN lookup")
  }
  System_Ext(github, "GitHub API", "Issues, pull requests, checks, files, comments and rate limits")
  System_Ext(agent, "BB thread and agent services", "Starts, continues and tracks linked work")
  Rel(owner, plugin, "Uses app and CLI")
  Rel(plugin, github, "HTTPS through the Github adapter")
  Rel(plugin, folders, "sections_list / create / group_create / thread_place RPC")
  Rel(plugin, env, "env_get_value RPC")
  Rel(plugin, agent, "Thread SDK, events and agent tools")
```

## Runtimes and Containers

```mermaid
C4Container
  title Repo Pulse containers
  Person(user, "BB user")
  Container_Boundary(plugin, "Repo Pulse plugin") {
    Container(app, "app.tsx", "React / TypeScript", "Activity views, settings, owner decisions, PR pills")
    Container(server, "server.ts", "TypeScript", "Thin composition root for RPC, CLI, agent tool, queue, schedule and lifecycle")
    Container(host, "host.ts", "Node.js", "Thin host entry for checkout inspect/scan handlers")
    Container(modules, "src/modules/*", "TypeScript", "activity, checks, dispatch, placement, policy, review, schedule, settings")
    Container(contracts, "src/contracts/*", "Zod", "RPC, host and agent contracts")
  }
  System_Ext(github, "GitHub API")
  System_Ext(bb, "BB SDK services", "Storage, threads, events, schedules and plugins")
  System_Ext(folders, "Project Folders plugin")
  Rel(user, app, "Uses")
  Rel(app, server, "Typed RPC and realtime")
  Rel(server, modules, "Composes")
  Rel(server, host, "inspect / scan host RPC")
  Rel(modules, github, "HTTPS only through Github repository adapter")
  Rel(modules, bb, "KV, threads, events")
  Rel(modules, folders, "Plugin RPC")
```

The package manifest declares the three entry files (`package.json`). Root files such as `core.ts`, `checks.ts`, `workflow.ts`, `schedule.ts`, `sections.ts`, `agent-contract.ts`, `i18n.ts`, `messages.ts`, and `repository-sections.tsx` are backward-compatible re-export shims; new logic belongs in `src/`.

## Structured Modules Layout

Dependencies point downward: `handlers -> services -> repositories -> models`. A module may omit a layer when it has no work for that layer, but it must not reverse the direction.

| Path | Responsibility |
| --- | --- |
| `src/contracts/` | Zod RPC contract, host contract, and default agent prompt contract plus pure two-stage preamble normalization (`stripTwoStagePreamble`) shared across runtimes. |
| `src/shared/` | Cross-module helpers: EN/RU dictionaries, locale/chrome localization, serial queue. |
| `src/modules/activity/` | Canonical item schema/state helpers, GitHub polling/enrichment, `Github` transport, item/cache/rate-limit KV repository. |
| `src/modules/checks/` | Pure CI and PR check classifiers, maintainer-gate rules, required-check summaries, ANSI stripping, token redaction, bounded log excerpts, failed-check evidence collection. |
| `src/modules/dispatch/` | RPC/CLI/agent-tool handlers, thread lifecycle handling, manual analysis dispatch, owner decisions, PR automation phases, and structured `[dispatch]` logging. |
| `src/modules/placement/` | Exact section matching, host checkout handlers, Project Folders RPC client, PR group creation/placement/lineage, repository-section UI. |
| `src/modules/policy/` | Deterministic Green-Lane/Yellow-Lane risk evaluation plus review/failure-feedback automation gates. |
| `src/modules/review/` | Pure AI Factory stage prompt fragments (`aif-prompts.ts`), fence-aware last-match marker parsers (`marker-parser.ts`), analysis/decision and PR lifecycle prompts (`pr-prompts.ts`). |
| `src/modules/schedule/` | Pure zoned schedule model and next-check calculation. |
| `src/modules/settings/` | Config schema/defaults, config persistence, plugin secret and Env Catalog token resolution. |

`tests/architecture.test.ts` enforces the boundary rules: models do not import Node, BB SDK, server, or repository layers; UI does not import server/repository code; `src/` modules do not import root shims; and `server.ts` remains a small composition root.

## Project Folders Integration

The `placement` module owns all Project Folders RPC calls:

| RPC method | Use |
| --- | --- |
| `sections_list` | Load folder/group sections and resolve exact repository routes. |
| `create` | Create a missing repository folder section from the repository-section UI. |
| `group_create` | Create the configured PR child group (default `PR`) inside a ready repository section. |
| `thread_place` | Place PR root threads and recursively discovered subthreads into the PR group. |

A group is reused when a same-parent, same-name (trimmed, case-insensitive) group already exists. Successful PR root placement stores lineage under `pr-thread:<threadId>` with `projectId`, repository section `folderId`, `prGroupId`, and `repo`. When BB emits `thread.created`, the server checks the parent thread lineage; a matching child is placed in the same PR group and receives its own lineage record, so grandchildren follow recursively. Root-thread placement failure stops the newly spawned thread.

## Key Flows

### Poll and enrich

```mermaid
sequenceDiagram
  participant App as BB app
  participant Server as server.ts / dispatch handlers
  participant Poll as activity poll service
  participant GitHub as GitHub API
  participant KV as BB KV
  App->>Server: refresh RPC
  Server->>Poll: run inside serial queue
  Poll->>Poll: reconcile threads and rescan checkouts
  Poll->>GitHub: issues, PRs, checks, files, marketplace data
  GitHub-->>Poll: compact API data
  Poll->>KV: item:*, meta, http:v3:*, rate limits
  Poll-->>Server: poll metadata
  Server-->>App: snapshot and changed event
```

Polling enriches open PRs when automation is enabled: head SHA, draft flag, required-check state (Ubuntu/Windows/macOS by default), failed check names, changed files, and changed-line count. The item fingerprint includes the head SHA and check state so a new head can re-enter the automation gates.

### Manual analysis-first dispatch

```mermaid
sequenceDiagram
  participant User as BB user
  participant App as Plugin app
  participant Dispatch as dispatch service
  participant Host as host entry
  participant Thread as BB thread service
  User->>App: Run item
  App->>Dispatch: run RPC
  Dispatch->>Host: inspect exact checkout/origin
  Dispatch->>Thread: start analysis-only thread
  Dispatch->>Dispatch: place thread and persist item state
  User->>Dispatch: explicit implement/reject decision
  Dispatch->>Thread: continue same thread
```

Manual dispatch remains analysis-first. Implementation or rejection is sent only after an explicit owner decision for an open `awaiting_decision` item with an idle thread.

### Automated PR lifecycle

```mermaid
flowchart TD
  A[Refresh finishes] --> B{Open non-draft PR with route?}
  B -- no --> Z[No automation]
  B -- yes --> C{Checks state}
  C -- failing --> D[Collect bounded redacted excerpts]
  D --> E[failure_feedback stage]
  E --> F[One English feedback comment per headSha]
  C -- passing --> G[review stage: /aif-review + /aif-security-checklist]
  G --> H{Verdict + risk policy}
  H -- request_changes --> I[waiting]
  H -- needs_owner/unparsed/yellow/headShaChanged --> J[awaiting_decision]
  H -- approve_auto + green + same headSha --> K[green_lane_merge stage]
  K --> L[test-bench --json on 3 OS]
  L -- failure --> F
  L -- pass or disabled --> M[gh pr merge --squash --auto --match-head-commit]
```

The server does not merge or post directly. It dispatches constrained agent prompts wired to the repository's AI Factory skill cycle (with the shipped Stage-1 analysis-only preamble stripped for automated stages, absolute checkout context paths for `/tmp` worktrees, tracked-only cleanliness checks, and fork-safe `test-bench` guidance), records `pr-run:<threadId>` while a phase is active, parses fence-stripped last-match result/verdict markers (compatible with trailing fenced `aif-gate-result` JSON blocks) when the thread becomes idle, logs `[dispatch]` checkpoints, and updates item state. `lastFeedbackSha` prevents duplicate feedback for the same head SHA; `lastReviewedSha` prevents repeated review of the same head SHA.

## KV State

| Key prefix or key | Contents |
| --- | --- |
| `config` | Zod-validated plugin configuration, including `prAutomation`. |
| `item:*` | Persisted activity items, including thread id, `headSha`, check state, changed files/lines, feedback/review SHAs, lane, verdict, reasons, and PR group id. |
| `meta` | Last check time, errors, authentication flag, core remaining budget, and rate-limit snapshot. |
| `http:v3:*` | Compact ETag cache entries keyed by a SHA-256 hash of the GitHub request path. |
| `rate-limits:*` | Per-credential core/search/graphql rate-limit state; the credential itself is hashed. |
| `anonymous-budget` | Anonymous hourly GitHub request budget. |
| `gate-result:v1:*` | Cached maintainer-gate evidence keyed by check id and completion time. |
| `archived-repos` | Archived repositories excluded from watching. |
| `pr-thread:*` | PR thread lineage used for recursive subthread placement. |
| `pr-run:*` | Active PR automation phase, item id, and head SHA for a linked thread. |

Raw job logs and tokens are not persisted. Failure excerpts are generated on demand, stripped of ANSI sequences, redacted for common token forms, bounded to 4,000 characters per check excerpt in the prompt, and job downloads are capped at 2 MiB.

## Invariants

- GitHub API paths must be relative paths beginning with one slash; requests use the fixed `https://api.github.com` origin.
- Checkout inspection accepts only a canonical Git root whose origin matches the requested GitHub repository.
- Section matching requires exact normalized path and exact host; there is no parent fallback.
- One serialized server queue guards RPC mutations, polling, lifecycle events, and automation dispatch.
- Automatic mode adds a prompt guard prohibiting public actions without owner approval.
- Green-Lane auto-merge requires enabled automation and auto-merge settings, non-draft non-marketplace PR, trusted author, no protected or sensitive paths, non-empty diff within the changed-line limit, passing required checks, and an exact `approve_auto` review verdict. Anything else is Yellow Lane.
- `decide` requires an open `awaiting_decision` item with an idle linked thread.

## Cross-cutting Concerns

GitHub credentials are read from the plugin secret setting, with Env Catalog `GH_TOKEN` as fallback; tokens are used only server-side. The app localizes user-facing strings through the shared EN/RU dictionaries. For API operations see [API](api.md); for stored item fields see [Data model](data-model.md); for workflow details see [Agent dispatch](features/agent-dispatch.md), [Repository placement](features/repository-placement.md), and [Settings and interface](features/settings-and-interface.md).

## Referenced by

- [Repo Pulse Overview](overview.md)
