---
title: Repository checkout and section placement
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [checkouts, project-folders, routing]
sources: [host.ts, sections.ts, server.ts, repository-sections.tsx]
---
# Repository checkout and section placement

TL;DR: Repo Pulse maps GitHub repositories to local checkout paths and BB project folders, then uses that route to place linked agent threads (`host.ts:22-46`, `sections.ts:50-103`, `server.ts:500-558`).

## Purpose

Validate local checkout identity and resolve its exact BB project folder before dispatch.

## How it works

1. The host `scan` reads immediate child directories under the configured root and asks Git for each origin URL (`host.ts:48-69`).
2. `inspect` resolves the path, checks it is the Git top-level directory, and compares origin repository identity (`host.ts:25-46`).
3. Server scan merges discovered checkouts with configured checkout overrides (`server.ts:315-324`).
4. Server loads folders from Project Folders and resolves a section by normalized exact path and host (`server.ts:326-353`, `sections.ts:50-103`).
5. Manual binding is validated against an existing folder and same host, then stored in config (`server.ts:355-376`).

| Route state | Condition | Dispatch |
|---|---|---|
| `ready` | Checkout and matching folder resolved | Use folder/project id |
| `configureCheckout` | Checkout path or host id missing | Block dispatch |
| `sectionMissing` | No exact automatic folder match | Block until section exists or binding is chosen |
| `bindingInvalid` | Saved folder binding no longer resolves | Block until binding repaired |

Inspection fails as `checkoutInvalid`; oversized scan roots fail, while non-Git or non-GitHub children are skipped (`host.ts:25-46`, `host.ts:48-69`). Missing Project Folders RPC fails with `foldersUnavailable` (`server.ts:326-338`).

## Business rules

- Manual checkout binding takes precedence over auto-discovered checkout (`sections.ts:60-63`).
- Automatic matching requires folder kind, exact host, and normalized exact path; it prefers configured project, then shallower canonical path (`sections.ts:72-93`).
- A manual folder must match id, project, host, and folder kind (`sections.ts:79-86`).
- The host scan examines direct child directories, skips dot directories, and caps root entries at 1000 (`host.ts:48-56`).

## Public API

| Operation | Source | Purpose |
|---|---|---|
| Host `inspect`, `scan` | `host.ts:11-20` | Checkout validation and discovery |
| `resolveRoute`, `sectionLabel` | `sections.ts:37-103` | Match path to section and build label |
| `routes`, `bind_section`, `create_section` RPC | `server.ts:60-80`, `server.ts:1030-1034` | Read or change repository placement |

## Gotchas

Checkout scanning does not recurse into nested directories (`host.ts:48-69`). A valid checkout without an exact registered project folder still blocks agent launch (`sections.ts:72-103`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
