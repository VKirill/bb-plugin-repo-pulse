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

TL;DR: The server polls configured repositories and the owner's open marketplace PRs, converts source records into Repo Pulse items, merges them with persisted state, and counts actionable items (`server.ts:610-674`, `server.ts:654-665`).

## Purpose

Collect GitHub activity into a durable item list that the app can filter and use to start linked work (`server.ts:248-258`, `app.tsx:354-360`).

## How it works

1. `refresh` reconciles linked thread statuses and scans checkouts when configured but no checkout map exists (`server.ts:610-622`).
2. The server loads the token, anonymous budget, per-token rate limits, and ETag cache, then creates a `Github` client (`server.ts:623-653`).
3. It collects open issues and pull requests for watched repositories; marketplace mode searches the owner's open marketplace PRs (`server.ts:667-674`).
4. Pull requests are enriched with files, checks, reviews, comments, and related records; converted items pass through `mergeItem` and persist (`server.ts:675-689`, `server.ts:654-665`, `server.ts:259-262`).
5. The server saves metadata and budgets, then publishes a snapshot and attention count (`server.ts:945-960`, `server.ts:246-258`).

### App page behavior

`Page` starts with the active filter, reads plugin config, and keeps local busy, settings, dry-run, and preview state (`app.tsx:328-341`). Its action wrapper clears the current error, runs an RPC action, reloads the list on success, maps failures through `errorText`, and always clears busy state (`app.tsx:342-352`). The all filter includes every item; bots excludes CI and selects bot-flagged or recognized bot-author items; active includes actionable items plus nonignored, open items in active workflow phases (`app.tsx:354-360`).

The toolbar launches `batch` unless busy or dry mode is enabled, calls `refresh` unless busy, and toggles settings (`app.tsx:374-398`). The page renders a skeleton until data arrives, an empty state when no repositories remain after filtering, or per-repository panels and item rows (`app.tsx:485-507`). An item awaiting a decision with a thread shows implement/reject actions; otherwise it shows run, disabled for busy, ignored, maintainer-label, unresolved-route, and selected resolved/active states (`app.tsx:543-614`). Run sends the dry flag; dry-run displays the returned prompt, while a real thread navigates to the thread (`app.tsx:597-609`). Thread navigation and done/mute state toggles are separate actions (`app.tsx:615-658`). RPC failures are rendered as an alert and stored collection errors are shown in a details panel (`app.tsx:342-352`, `app.tsx:434-450`).

### Item merge and thread reconciliation

`mergeItem` returns a first observation unchanged. For an existing item it compares fingerprints, takes the incoming source fields, and carries forward the prior manual flag, decision, thread id, and seen fingerprint when present (`core.ts:68-76`). Status selection has strict precedence: source closure maps to rejected only for a previous reject decision and otherwise done; open muted items stay muted; running/analysis/implementing and awaiting-decision states are preserved; incoming marketplace waiting classifications apply next; otherwise changed fingerprint reopens as new; unchanged marketplace waiting state adopts the incoming status; remaining items keep their prior status (`core.ts:77-98`).

`threadStatus` leaves muted, terminal, marketplace-waiting, maintainer-waiting, and awaiting-decision items unchanged unless the source is closed, in which case it resolves to rejected/done (`core.ts:100-117`). For other states, closed still resolves first; active threads retain state; idle analysis becomes awaiting-decision; idle implementation uses the completion result or returns to awaiting-decision; remaining marketplace items branch to maintainer-waiting or marketplace-waiting, and other idle items become waiting (`core.ts:118-135`).

### Server plugin initialization

`plugin` defines the secret GitHub token setting, parses persisted config through `configSchema`, and replaces either recognized legacy prompt contract with `DEFAULT_CONTRACT` (`server.ts:121-133`). It loads `item:` KV records, skips invalid records, applies the shipped agency mute and unresolved marketplace waiting migrations, and writes back only changed records (`server.ts:134-150`). It then reads metadata, validates saved rate limits, and uses only validated core remaining data; malformed or absent limits become an empty limit map (`server.ts:152-169`). Finally it computes the next schedule instant, creates the host RPC client and lifecycle abort controller, and registers disposal to abort work and await the serial queue (`server.ts:170-185`). Config parse, storage, or schedule calculation errors are not caught in this initialization path; invalid individual item records are skipped through `safeParse` (`server.ts:129-150`, `server.ts:170-175`).

| Branch | Input and difference | Result |
|---|---|---|
| Regular repo | Open issue records from a watched repository (`server.ts:667-675`) | Issue, PR, comment, review, or CI items |
| Marketplace | Open PRs authored by configured owner in `get-bb/marketplace` (`server.ts:668-673`) | Marketplace items grouped to source repo when entry data resolves (`server.ts:678-690`) |
| Check gate | Failed check evidence and annotations/logs (`checks.ts:15-57`) | Special maintainer-wait status only when all detected failures match the gate condition |
| GitHub request failure | API errors collected per repo/source | Error exposed in snapshot; failed incomplete collection does not establish closure (`server.ts:654-665`, `server.ts:945-960`) |

## Business rules

- Configured, excluded, inactive, archived, and disabled-plugin conditions determine whether an item is ignored for attention (`server.ts:230-245`).
- `mergeItem` preserves manual flag, decision, thread id, and seen fingerprint; changed fingerprints reopen eligible items as new (`core.ts:68-99`).
- Closed items resolve to `done` or `rejected` according to the stored decision (`core.ts:77-80`).
- GitHub requests use an anonymous hourly cap of 45; exhausted resource-specific limits block that resource until reset (`core.ts:211-227`).
- ETag responses and cache keys are handled by `Github`; request paths are constrained to the API origin (`core.ts:204-240`).
- Maintainer-gate classification requires matching evidence and rejects unrelated failed annotations, log errors, or failed steps (`checks.ts:15-57`).

## Public API

| Import or operation | Source | Purpose |
|---|---|---|
| `Github`, `githubItem`, `mergeItem`, `threadStatus`, `actionable`, `needsAttention` | `core.ts:68-99`, `core.ts:100-136`, `core.ts:182-241`, `core.ts:404-454` | API transport, item conversion, merge and attention logic |
| `failedCheck`, `gateStep`, `maintainerGateOnly` | `checks.ts:1-57` | Check failure classification |
| `refresh` RPC | `server.ts:60-63`, `server.ts:1016` | Poll on demand |

## Gotchas

Old scalar rate metadata is not relabeled as core resource data during migration (`server.ts:152-168`). If marketplace source mapping is ambiguous, the route cannot safely infer a target repository (`core.ts:475-522`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Plugin API and commands](../api.md)
- [Architecture](../architecture.md)
