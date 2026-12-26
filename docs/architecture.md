---
title: Architecture
type: architecture
created: 2026-10-18
updated: 2026-12-26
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
  - src/contracts/review-contract.ts
  - src/contracts/agent-contract.ts
  - src/modules/activity/server/services/poll-service.ts
  - src/modules/activity/server/services/pending-pr-checks.ts
  - src/modules/dispatch/server/services/dispatch-service.ts
  - src/modules/dispatch/server/services/pr-orchestrator.ts
  - src/modules/dispatch/server/services/pr-thread-runner.ts
  - src/modules/dispatch/server/services/github-actions-executor.ts
  - src/modules/dispatch/server/services/release-service.ts
  - src/modules/dispatch/server/repositories/budget-repository.ts
  - src/modules/placement/server/services/placement-service.ts
  - src/modules/placement/host/checkout-handlers.ts
  - src/modules/placement/host/release-handlers.ts
  - src/modules/policy/models/pr-state-machine.ts
  - src/modules/policy/models/risk-policy.ts
  - src/modules/review/models/aif-prompts.ts
  - src/modules/review/models/marker-parser.ts
  - src/modules/review/models/pr-prompts.ts
  - src/modules/settings/models/config.ts
---
# Architecture

TL;DR: BB loads three thin plugin entries (`server.ts`, `app.tsx`, `host.ts`). `server.ts` composes Structured Modules under `src/` that own polling, PR orchestration, deterministic GitHub actions, scripted releases, and daily model budgets; `app.tsx` renders the React interface through typed RPC; `host.ts` verifies/scans checkouts and executes isolated worktree releases and live hub updates. Feature logic lives strictly under `src/modules/` with downward dependencies (`handlers -> services -> repositories -> models`) and no root legacy shims.

## System Context

```mermaid
C4Context
  title Repo Pulse context
  Person(owner, "BB user", "Reviews repository activity, approves protected-path merges, retries releases")
  System_Boundary(bb, "BB") {
    Container(plugin, "Repo Pulse", "BB plugin", "Polls GitHub, screens PRs, orchestrates parallel reviews, merges by code, publishes worktree releases")
    Container(folders, "Project Folders", "BB plugin", "Lists sections, creates PR groups, places threads")
    Container(env, "Env Catalog", "BB plugin", "Optional GH_TOKEN lookup")
  }
  System_Ext(github, "GitHub API", "Issues, pull requests, checks, files, comments, reviews, squash merges, releases")
  System_Ext(agent, "BB thread and agent services", "Starts, continues and tracks linked reviewer/fixer threads")
  Rel(owner, plugin, "Uses app and CLI")
  Rel(plugin, github, "HTTPS read/write through the Github adapter")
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
    Container(app, "app.tsx", "React / TypeScript", "Activity views, settings, owner decisions, protected-merge approval, budget fuse, release retry")
    Container(server, "server.ts", "TypeScript", "Thin composition root for RPC, CLI, agent tool, queue, single poll schedule and lifecycle")
    Container(host, "host.ts", "Node.js", "Thin host entry for checkout inspect/scan and scripted release/update_hub handlers")
    Container(modules, "src/modules/*", "TypeScript", "activity, checks, dispatch, placement, policy, review, schedule, settings")
    Container(contracts, "src/contracts/*", "Zod", "RPC, host, review and agent contracts")
  }
  System_Ext(github, "GitHub API")
  System_Ext(bb, "BB SDK services", "Storage, threads, events, schedules and plugins")
  System_Ext(folders, "Project Folders plugin")
  Rel(user, app, "Uses")
  Rel(app, server, "Typed RPC and realtime")
  Rel(server, modules, "Composes")
  Rel(server, host, "inspect / scan / release / update_hub host RPC")
  Rel(modules, github, "HTTPS only through Github repository adapter")
  Rel(modules, bb, "KV, threads, events")
  Rel(modules, folders, "Plugin RPC")
```

The package manifest declares the three entry files (`package.json`). All legacy root re-export shims have been removed; every module lives under `src/`.

## Structured Modules Layout

Dependencies point downward: `handlers -> services -> repositories -> models`. A module may omit a layer when it has no work for that layer, but it must not reverse the direction.

| Path | Responsibility |
| --- | --- |
| `src/contracts/` | Zod RPC contract (`rpc.ts`), host contract (`host.ts`), review finding/strategy contract (`review-contract.ts`), and default agent prompt contract plus two-stage preamble normalization (`agent-contract.ts`). |
| `src/shared/` | Cross-module helpers: EN/RU dictionaries (`messages.ts`), locale/chrome localization (`i18n.ts`), serial queue (`serial-queue.ts`). |
| `src/modules/activity/` | Canonical item schema/state helpers (`item.ts`), GitHub read/write HTTP/ETag/rate-limit transport (`github-client.ts`), scheduled polling (`poll-service.ts`), bounded 5m/30m pending-PR check watcher (`pending-pr-checks.ts`), and KV item/cache/rate repository (`item-repository.ts`). |
| `src/modules/checks/` | Pure CI and PR check classifiers (`check-classifier.ts`), maintainer-gate rules, required-check summaries, ANSI stripping, token redaction, bounded log excerpts (`failure-log-service.ts`). |
| `src/modules/dispatch/` | RPC/CLI/agent-tool handlers (`rpc-handlers.ts`); manual dispatch and thread lifecycle (`dispatch-service.ts`); PR orchestration with parallel review cap and legacy recovery (`pr-orchestrator.ts`); reviewer/fixer thread execution (`pr-thread-runner.ts`); zero-LLM screening, reminders, and deterministic code squash merge (`github-actions-executor.ts`); immediate scripted release coordination (`release-service.ts`); daily model budget fuse (`budget-repository.ts`). |
| `src/modules/placement/` | Exact section matching (`route.ts`), host checkout verification/scanning (`checkout-handlers.ts`), host scripted worktree release and live hub update (`release-handlers.ts`), Project Folders RPC client (`project-folders-client.ts`), PR group creation/placement/lineage (`placement-service.ts`), and repository-section UI (`repository-sections.tsx`). |
| `src/modules/policy/` | Pure PR state machine (`pr-state-machine.ts`) and deterministic protected-path, review-round, takeover, and post-merge release policy (`risk-policy.ts`). |
| `src/modules/review/` | Pure AI Factory stage prompt fragments (`aif-prompts.ts`), fence-aware last-match marker parsers (`marker-parser.ts`), structured finding gate (`review-gate.ts`), and analysis/decision/PR lifecycle prompts (`pr-prompts.ts`). |
| `src/modules/schedule/` | Pure zoned schedule model and next-check calculation (`schedule.ts`). |
| `src/modules/settings/` | Config schema/defaults (`config.ts`), config persistence, plugin secret and Env Catalog (`GH_TOKEN`) token resolution (`config-repository.ts`). |

`tests/architecture.test.ts` enforces the boundary rules: models do not import Node, BB SDK, server, or repository layers; UI does not import server/repository code; no root legacy shims exist; and `server.ts` remains <= 160 lines.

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

### Scheduled poll and bounded pending-PR check watcher

```mermaid
sequenceDiagram
  participant Sched as BB schedule (poll)
  participant Server as dispatch handlers
  participant Watch as pending-pr-checks
  participant Poll as poll-service
  participant GitHub as GitHub API
  participant KV as BB KV
  Sched->>Server: poll (minute clock tick, in serial queue)
  alt due instant reached (e.g. every 2h)
    Server->>Poll: full issues, PRs, reviews, CI, marketplace refresh
    Poll->>GitHub: ETag-conditional GET requests
    Poll->>KV: item:*, meta, http:v4:*, rate limits
  else in-progress PR has pending checks (every 5m, max 30m)
    Server->>Watch: check ONLY due in-progress PRs (0 requests if none)
    Watch->>GitHub: GET check-runs / status
    Watch->>KV: update item:* & trigger PR automation on flip
  end
```

Scheduled polling enriches open PRs with `headSha`, draft flag, mergeable state, required-check state (Ubuntu/Windows/macOS by default), failed check names, changed files, changed-line count, and author activity using `If-None-Match` ETags (`http:v4:*`). Between scheduled checks, `pending-pr-checks.ts` polls GitHub at most every 5 minutes for up to 30 minutes strictly for PRs already in progress whose checks are pending (zero GitHub requests otherwise).

### Low-LLM PR-to-release pipeline

```mermaid
flowchart TD
  A[Fast-poll or full refresh] --> B[pr-state-machine: decideNextPrAction]
  B --> C{Screening - 0 LLM calls}
  C -- draft / conflict / external failing checks --> D[github-actions-executor: 1 comment per headSha -> waiting]
  C -- green checks or no checks --> E{Daily budget & <= 3 parallel reviews}
  E -- allowed --> F[pr-thread-runner: AI Factory review]
  F -- request_changes --> G[waiting: 24h non-LLM reminder, gated fixer takeover at 48h/trigger]
  G -- fixer ready --> F
  F -- needs_owner / unparsed / external protected path --> H[awaiting_decision: owner decision or Approve merge]
  F -- approve_auto + 0 open findings + guards clean --> I[github-actions-executor: code squash merge pinned to headSha]
  H -- approve_protected_merge --> I
  I --> J[release-service -> host release in temp worktree]
  J --> K[SemVer + CHANGELOG + build/test + pre-tag 3-OS test-bench + push + tag]
  K --> L[GitHub Release + host update_hub + PR thank-you comment -> done]
  K -- failure --> M[Stamp releaseFailedStep/Error -> Retry release button]
```

Key architectural properties of the pipeline:

- **Non-LLM screening & reminders (`github-actions-executor.ts`):** draft PRs, merge conflicts, failing external checks, and 24-hour author inactivity reminders are posted directly via `Github.postIssueComment` with zero LLM calls and deduplicated per `headSha` / `waitingSince`.
- **Parallel reviews (`pr-orchestrator.ts`):** up to `MAX_PARALLEL_REVIEWS = 3` AI Factory review threads run concurrently across repositories; each new LLM dispatch checks and consumes `budget-repository.ts` (`dailyModelRunsLimit`, default 20/day).
- **Author-first wait & gated fixer takeover:** after `request_changes` or screening feedback, external authors keep the first turn. Fixer takeover (`maintainer_takeover`) runs only for owner PRs, explicit author request (`@repo-pulse takeover`), inactivity timeout (`authorTakeoverHours`, default 48h), `maxReviewRounds` (default 3), or a single minor code finding after 2 rounds (capped at `maxTakeoverRounds = 2`). The fixer never merges; the reviewer independently verifies new commits.
- **Deterministic code squash merge (`executeCodeSquashMerge`):** merges are executed directly by server code under a per-repository merge lock after checking 5 live guards (live `headSha === item.headSha === lastReviewedSha`, `approve_auto`, zero open findings, passing non-draft non-conflicted checks, and no unapproved external protected paths).
- **Immediate scripted worktree release (`release-service.ts` + `release-handlers.ts`):** merges immediately queue a per-repository host `release` run in a temporary git worktree (never mutating the shared checkout), running local typecheck/test/build and pre-tag 3-OS `test-bench` before fast-forwarding and pushing the tag, followed by GitHub Release creation, serialized `update_hub`, and thank-you comments.

### Manual analysis-first dispatch

Manual `run` remains analysis-first: it validates the checkout via host `inspect`, spawns an analysis-only thread, transitions to `awaiting_decision` when idle, and continues in the same thread only after an explicit owner `implement` or `reject` decision.

## KV State

| Key prefix or key | Contents |
| --- | --- |
| `config` | Zod-validated plugin configuration, including `prAutomation`. |
| `item:*` | Persisted activity items, PR checks/mergeable state, findings, waiting/reminder/takeover timestamps, protected-merge approval SHA, release failure fields, and PR group id. |
| `meta` | Last check time, errors, authentication flag, core remaining budget, and rate-limit snapshot. |
| `http:v4:*` | Compact ETag cache entries keyed by SHA-256 of the GitHub request path. |
| `rate-limits:*` | Per-credential core/search/graphql rate-limit state; the credential itself is hashed. |
| `anonymous-budget` | Anonymous hourly GitHub request budget. |
| `gate-result:v1:*` | Cached maintainer-gate evidence keyed by check id and completion time. |
| `archived-repos` | Archived repositories excluded from watching. |
| `pr-thread:*` | PR thread lineage used for recursive subthread placement. |
| `pr-run:*` | Active PR automation phase, item id, and head SHA for a linked thread. |
| `pr-retry:*` | Per-item/phase/headSha provider-failure retry counter. |
| `model-budget:v1` | Daily LLM run counter (`date`, `used`, `extraAllowance`, `notifiedAt`) in the configured timezone. |
| `legacy-takeover-recovery:v1` | One-shot migration state for recovering pre-v0.11 `takeoverBlocked` PRs. |

Raw job logs and tokens are not persisted. Failure excerpts strip ANSI sequences, redact common token patterns, cap job downloads at 2 MiB, and bound release error messages to 500 characters.

## Invariants

- GitHub API paths must be relative paths beginning with one slash against `https://api.github.com`; write calls (`POST`/`PUT`) require a configured token.
- Checkout inspection accepts only a canonical Git root whose origin matches the requested GitHub repository.
- Section matching requires exact normalized path and exact host; there is no parent fallback.
- One serialized server queue guards RPC mutations, scheduled polling, bounded pending-PR checks, and lifecycle events; post-merge releases and `retry_release` run in the background serialized per repository outside the serial queue.
- Code squash merge enforces all 5 live guards and pins `PUT /pulls/{n}/merge` to the reviewed `headSha`; external PRs touching `protectedPaths` require owner `approve_protected_merge` for that exact `headSha`.
- Daily model budget exhaustion pauses new automated LLM dispatches without stopping polling, non-LLM screening, code merges, or scripted releases.
- `decide` requires an open `awaiting_decision` item with an idle linked thread.

## Cross-cutting Concerns

GitHub credentials are read from the plugin secret setting, with Env Catalog `GH_TOKEN` as fallback; tokens are used only server-side. The app localizes user-facing strings through the shared EN/RU dictionaries. For API operations see [API](api.md); for stored fields see [Data model](data-model.md); for workflow details see [Agent dispatch](features/agent-dispatch.md), [Repository placement](features/repository-placement.md), and [Settings and interface](features/settings-and-interface.md).

## Referenced by

- [Repo Pulse Overview](overview.md)
