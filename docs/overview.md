---
title: Repo Pulse Overview
type: overview
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [repo-pulse, overview, bb-plugin]
sources:
  - package.json
  - server.ts
  - core.ts
  - app.tsx
  - host.ts
  - schedule.ts
  - workflow.ts
---
# Repo Pulse Overview

TL;DR: Repo Pulse is a BB plugin that polls GitHub activity for configured repositories, presents actionable items in a BB interface, and starts linked agent threads for analysis and owner-approved follow-up (`package.json:9-17`, `src/contracts/rpc.ts`).

## What it is

The plugin has server, app, and host entries registered in its package manifest (`package.json:9-17`). The server owns GitHub polling, persistent state, scheduling, RPC handlers, and thread lifecycle events (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). The app displays the snapshot, settings, repository sections, and actions (`app.tsx`).

Repo Pulse collects open repository issues and related activity, pull requests and checks, and the owner's marketplace pull requests. The server merges collected items with stored items before publishing a snapshot (`src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

## Stack

- TypeScript ESM plugin, BB SDK `0.6.49`, BB engine `>=0.46` (`package.json:2-8`).
- React `19.3.1` and Zod `4.6.5` (`package.json:19-24`, `package.json:49-50`).
- Vitest `5.0.5`, TypeScript `5.7.0`, and `tsx` for development commands (`package.json:53-68`).

## Quick start

```sh
npm install
npm run typecheck
npm test
npm run build
```

The commands map to the package scripts (`package.json:64-68`). Configure the plugin in BB after building; the setup path is in [Deployment](deployment.md).

## Where to look next

- [Architecture](architecture.md) explains the server, app, host, and external calls.
- [Feature pages](features/) describe polling, scheduling, dispatch, and repository placement.
- [API](api.md) lists RPC and CLI operations.
- [Data model](data-model.md) describes the BB KV records and their writers.
