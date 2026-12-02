---
title: Activity collection and attention
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [github, polling, attention]
sources: [server.ts, core.ts, checks.ts, app.tsx]
---
# Activity collection and attention

TL;DR: The server polls configured repositories and the owner's open marketplace PRs, converts source records into Repo Pulse items, merges them with persisted state, and counts actionable items (`src/modules/dispatch/server/services/dispatch-service.ts`, `src/modules/activity/server/services/poll-service.ts`).

## Purpose

Collect GitHub activity into a durable item list that the app can filter and use to start linked work (`src/modules/dispatch/server/services/dispatch-service.ts`, `app.tsx`).

## How it works

1. `refresh` reconciles linked thread statuses and scans checkouts when configured but no checkout map exists (`src/modules/dispatch/server/services/dispatch-service.ts`).
2. The server loads the token, anonymous budget, per-token rate limits, and ETag cache, then creates a `Github` client (`src/modules/activity/server/services/poll-service.ts`).
3. It collects open issues and pull requests for watched repositories; marketplace mode searches the owner's open marketplace PRs (`src/modules/activity/server/services/poll-service.ts`).
4. Pull requests are enriched with files, checks, reviews, comments, and related records; converted items pass through `mergeItem` and persist (`src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).
5. The server saves metadata and budgets, then publishes a snapshot and attention count (`src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

### App page behavior

`Page` starts with the active filter, reads plugin config, and keeps local busy, settings, dry-run, and preview state (`app.tsx`). Its action wrapper clears the current error, runs an RPC action, reloads the list on success, maps failures through `errorText`, and always clears busy state (`app.tsx`). The all filter includes every item; bots excludes CI and selects bot-flagged or recognized bot-author items; active includes actionable items plus nonignored, open items in active workflow phases (`app.tsx`).

The toolbar launches `batch` unless busy or dry mode is enabled, calls `refresh` unless busy, and toggles settings (`app.tsx`). The page renders a skeleton until data arrives, an empty state when no repositories remain after filtering, or per-repository panels and item rows (`app.tsx`). An item awaiting a decision with a thread shows implement/reject actions; otherwise it shows run, disabled for busy, ignored, maintainer-label, unresolved-route, and selected resolved/active states (`app.tsx`). Run sends the dry flag; dry-run displays the returned prompt, while a real thread navigates to the thread (`app.tsx`). Thread navigation and done/mute state toggles are separate actions (`app.tsx`). RPC failures are rendered as an alert and stored collection errors are shown in a details panel (`app.tsx`).

### Item merge and thread reconciliation

`mergeItem` returns a first observation unchanged. For an existing item it compares fingerprints, takes the incoming source fields, and carries forward the prior manual flag, decision, thread id, and seen fingerprint when present (`src/modules/activity/models/item.ts`). Status selection has strict precedence: source closure maps to rejected only for a previous reject decision and otherwise done; open muted items stay muted; running/analysis/implementing and awaiting-decision states are preserved; incoming marketplace waiting classifications apply next; otherwise changed fingerprint reopens as new; unchanged marketplace waiting state adopts the incoming status; remaining items keep their prior status (`src/modules/activity/models/item.ts`).

`threadStatus` leaves muted, terminal, marketplace-waiting, maintainer-waiting, and awaiting-decision items unchanged unless the source is closed, in which case it resolves to rejected/done (`src/modules/activity/models/item.ts`). For other states, closed still resolves first; active threads retain state; idle analysis becomes awaiting-decision; idle implementation uses the completion result or returns to awaiting-decision; remaining marketplace items branch to maintainer-waiting or marketplace-waiting, and other idle items become waiting (`src/modules/activity/models/item.ts`).

### Server plugin initialization

`plugin` defines the secret GitHub token setting, parses persisted config through `configSchema`, and replaces either recognized legacy prompt contract with `DEFAULT_CONTRACT` (`src/contracts/rpc.ts`). It loads `item:` KV records, skips invalid records, applies the shipped agency mute and unresolved marketplace waiting migrations, and writes back only changed records (`src/modules/activity/server/repositories/item-repository.ts`). It then reads metadata, validates saved rate limits, and uses only validated core remaining data; malformed or absent limits become an empty limit map (`src/modules/activity/server/repositories/item-repository.ts`). Finally it computes the next schedule instant, creates the host RPC client and lifecycle abort controller, and registers disposal to abort work and await the serial queue (`src/modules/activity/server/repositories/item-repository.ts`). Config parse, storage, or schedule calculation errors are not caught in this initialization path; invalid individual item records are skipped through `safeParse` (`src/modules/activity/server/repositories/item-repository.ts`).

| Branch | Input and difference | Result |
|---|---|---|
| Regular repo | Open issue records from a watched repository (`src/modules/activity/server/services/poll-service.ts`) | Issue, PR, comment, review, or CI items |
| Marketplace | Open PRs authored by configured owner in `get-bb/marketplace` (`src/modules/activity/server/services/poll-service.ts`) | Marketplace items grouped to source repo when entry data resolves (`src/modules/activity/server/services/poll-service.ts`) |
| Check gate | Failed check evidence and annotations/logs (`src/modules/checks/models/check-classifier.ts`) | Special maintainer-wait status only when all detected failures match the gate condition |
| GitHub request failure | API errors collected per repo/source | Error exposed in snapshot; failed incomplete collection does not establish closure (`src/modules/activity/server/services/poll-service.ts`) |

## Business rules

- Configured, excluded, inactive, archived, and disabled-plugin conditions determine whether an item is ignored for attention (`src/modules/dispatch/server/services/dispatch-service.ts`).
- `mergeItem` preserves manual flag, decision, thread id, and seen fingerprint; changed fingerprints reopen eligible items as new (`src/modules/activity/models/item.ts`).
- Closed items resolve to `done` or `rejected` according to the stored decision (`src/modules/activity/models/item.ts`).
- GitHub requests use an anonymous hourly cap of 45; exhausted resource-specific limits block that resource until reset (`src/modules/activity/server/repositories/github-client.ts`).
- ETag responses and cache keys are handled by `Github`; request paths are constrained to the API origin (`src/modules/activity/server/repositories/github-client.ts`).
- Maintainer-gate classification requires matching evidence and rejects unrelated failed annotations, log errors, or failed steps (`src/modules/checks/models/check-classifier.ts`).

## Public API

| Import or operation | Source | Purpose |
|---|---|---|
| `Github`, `githubItem`, `mergeItem`, `threadStatus`, `actionable`, `needsAttention` | `src/modules/activity/models/item.ts`, `src/modules/activity/models/item.ts`, `src/modules/activity/server/repositories/github-client.ts`, `src/modules/activity/models/item.ts` | API transport, item conversion, merge and attention logic |
| `failedCheck`, `gateStep`, `maintainerGateOnly` | `src/modules/checks/models/check-classifier.ts` | Check failure classification |
| `refresh` RPC | `src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts` | Poll on demand |

## Gotchas

Old scalar rate metadata is not relabeled as core resource data during migration (`src/modules/activity/server/repositories/item-repository.ts`). If marketplace source mapping is ambiguous, the route cannot safely infer a target repository (`src/modules/activity/models/item.ts`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Plugin API and commands](../api.md)
- [Architecture](../architecture.md)
