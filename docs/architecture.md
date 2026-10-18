---
title: Architecture
type: architecture
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [architecture, bb-plugin, runtime]
sources:
  - package.json
  - server.ts
  - app.tsx
  - host.ts
  - core.ts
  - sections.ts
  - workflow.ts
  - schedule.ts
  - i18n.ts
---
# Architecture

TL;DR: BB loads three plugin entries: a server that owns state and integrations, a React app that calls server RPC, and a host entry that inspects and scans local Git checkouts (`package.json:9-17`).

## System Context

```mermaid
C4Context
  title Repo Pulse context
  Person(owner, "BB user", "Reviews repository activity and decides whether to continue agent work")
  System_Boundary(bb, "BB") {
    Container(plugin, "Repo Pulse", "BB plugin", "Polls GitHub and coordinates linked threads")
  }
  System_Ext(github, "GitHub API", "Issues, pull requests, checks, comments and rate limits")
  System_Ext(folders, "Project Folders", "Lists and creates project sections")
  System_Ext(env, "Env Catalog", "Optional GH_TOKEN lookup")
  System_Ext(agent, "BB thread and agent services", "Starts and tracks linked work")
  Rel(owner, plugin, "Uses app and CLI")
  Rel(plugin, github, "HTTPS requests")
  Rel(plugin, folders, "sections_list RPC")
  Rel(plugin, env, "env_get_value RPC")
  Rel(plugin, agent, "Thread SDK and agent tools")
```

## Containers

```mermaid
C4Container
  title Repo Pulse containers
  Person(user, "BB user")
  Container_Boundary(plugin, "Repo Pulse plugin") {
    Container(app, "Plugin app", "React / TypeScript", "Views, filters and settings")
    Container(server, "Plugin server", "TypeScript", "RPC, polling, state, schedule and thread coordination")
    Container(host, "Host entry", "Node.js", "Validates and scans local Git checkouts")
  }
  System_Ext(github, "GitHub API")
  System_Ext(bb, "BB SDK services", "Storage, threads, events, schedules and plugins")
  System_Ext(folders, "Project Folders plugin")
  Rel(user, app, "Uses")
  Rel(app, server, "RPC and realtime")
  Rel(server, host, "inspect / scan RPC")
  Rel(server, github, "HTTPS")
  Rel(server, bb, "SDK calls")
  Rel(server, folders, "Plugin RPC")
```

The package manifest declares the three entry files (`package.json:9-17`). The app obtains typed RPC and realtime events from the BB app SDK (`app.tsx:1-11`, `app.tsx:49-59`). The server registers the RPC contract and consumes host and plugin RPC clients (`server.ts:60-120`, `server.ts:175-176`).

## Building Blocks

- Server and GitHub polling: [Activity and attention](features/activity.md); startup and due-time polling: [Schedule](features/schedule.md).
- Agent analysis and owner decisions: [Agent dispatch](features/agent-dispatch.md).
- Checkout and section matching: [Repository placement](features/repository-placement.md).
- Browser-facing UI: the app entry reads snapshots and reacts to `changed` realtime events (`app.tsx:49-59`).
- Host filesystem access: validates the Git root and GitHub origin; scans immediate child directories (`host.ts:22-46`, `host.ts:48-69`).

## Key Flows

```mermaid
sequenceDiagram
  participant App as BB app
  participant Server as Plugin server
  participant GitHub as GitHub API
  App->>Server: refresh RPC
  Server->>Server: reconcile threads and load token/cache
  Server->>GitHub: poll configured repositories
  GitHub-->>Server: issues, PRs, comments and checks
  Server->>Server: merge and persist items
  Server-->>App: snapshot and changed event
```

The RPC handler serializes refresh, and refresh reconciles threads before collecting GitHub data (`server.ts:610-622`, `server.ts:1016-1017`). Item updates persist under `item:<id>` (`server.ts:259-262`).

```mermaid
sequenceDiagram
  participant User as BB user
  participant App as Plugin app
  participant Server as Plugin server
  participant Thread as BB thread service
  User->>App: Run item
  App->>Server: run RPC
  Server->>Thread: start linked thread with analysis prompt
  Thread-->>Server: thread id
  User->>Server: explicit decision
  Server->>Thread: continue same thread
```

Run and decide RPCs call the server launch/decision handlers (`server.ts:1035-1040`); prompt stages are defined in [Agent dispatch](features/agent-dispatch.md).

## Invariants

- GitHub API paths must be relative paths beginning with one slash; requests use the fixed `https://api.github.com` origin (`core.ts:204-210`, `core.ts:229-240`).
- Checkout inspection accepts only a canonical Git root whose origin matches the requested GitHub repository (`host.ts:25-46`).
- One serialized server queue guards RPC mutations and lifecycle work (`server.ts:1009-1056`, `server.ts:1085-1100`).
- Automatic mode adds a prompt guard prohibiting public actions without owner approval (`core.ts:161-168`).

## Cross-cutting concerns

GitHub credentials are read from the plugin secret setting, with Env Catalog as fallback; the token is used server-side (`server.ts:122-128`, `server.ts:263-276`). Rate budgets, ETags, rate limits, and metadata are stored in BB KV (`server.ts:623-653`, `server.ts:945-960`). The app localizes user-facing strings through the shared EN/RU dictionaries (`i18n.ts:5-24`, `app.tsx:21-22`). For API operations see [API](api.md); for stored state see [Data model](data-model.md).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Repo Pulse Overview](overview.md)
