---
title: Repo Pulse Overview
type: overview
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [repo-pulse, overview, bb-plugin]
sources:
  - package.json
  - server.ts
  - app.tsx
  - host.ts
  - src/contracts/rpc.ts
  - src/contracts/host.ts
  - src/modules/activity/server/services/pending-pr-checks.ts
  - src/modules/dispatch/server/services/pr-orchestrator.ts
  - src/modules/dispatch/server/services/release-service.ts
---
# Repo Pulse Overview

TL;DR: Repo Pulse is a BB plugin that monitors GitHub activity across configured plugin repositories, runs a low-LLM PR-to-release pipeline (scheduled ETag polling + bounded 5m/30m pending-check watcher for in-progress PRs, zero-LLM screening, up to 3 parallel AI Factory reviews, deterministic code squash merge, and immediate background scripted worktree release with pre-tag 3-OS `test-bench`), and supports manual analysis-first agent dispatch (`package.json`, `src/contracts/rpc.ts`, `src/contracts/host.ts`).

## What it is

The plugin registers three thin BB entry points in `package.json`: `server.ts`, `app.tsx`, and `host.ts`, backed by Structured Modules under `src/modules/` (no root legacy shims).

- **Server (`server.ts` + `src/modules/`):** runs scheduled GitHub polling (e.g. every 2h) and a bounded 5m/30m pending-check watcher for in-progress PRs only, stores state in BB KV, enforces a daily LLM budget fuse (`dailyModelRunsLimit = 20`), orchestrates parallel PR reviews and gated fixer takeovers, executes deterministic 5-guard code squash merges, coordinates immediate background scripted releases, and exposes typed RPC, CLI (`bb repo-pulse`), and the `repo_pulse_list` agent tool.
- **App (`app.tsx`):** renders the live snapshot, filters, daily budget pill/resume banner, per-repository release failure banner with **Retry release** («Повторить выпуск»), protected-path **Approve merge** button, owner decision controls, settings, and repository-section / PR-group readiness UI.
- **Host (`host.ts`):** validates canonical Git checkouts (`inspect`), scans immediate checkout directories (`scan`), executes isolated temporary-worktree releases with pre-tag 3-OS `test-bench` (`release`), and updates the live BB hub plugin (`update_hub`).

## Stack

- TypeScript `5.7.0` (strict ESM), BB Plugin SDK `0.6.49`, BB engine `>=0.46` (`package.json`).
- React `19.3.1`, Radix UI, and Zod `4.6.5` (`package.json`).
- Vitest `5.0.5` (`jsdom` + React Testing Library) and `tsx` (`package.json`).

## Quick start

```sh
npm install
npm run typecheck
npm test
npm run build
```

Configure GitHub access (plugin secret setting or `GH_TOKEN` in `bb env-catalog`), repository checkouts, and a BB project. See [Deployment](deployment.md) for the setup path.

## Where to look next

- [Architecture](architecture.md) explains the server, app, host, Structured Modules, PR-to-release pipeline, and KV state.
- [Feature pages](features/) describe activity polling, scheduling, agent dispatch, repository placement, and settings/interface.
- [API](api.md) lists BB RPC, CLI, agent tool, schedules, host RPC, and outbound GitHub read/write endpoints.
- [Data model](data-model.md) describes BB KV records, schemas, and invariants.
- [Gotchas](gotchas.md) covers checkout/section matching, protected-path merge approval, daily budget pause, and release retries.
