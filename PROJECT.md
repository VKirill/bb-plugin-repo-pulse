---
title: Repo Pulse — Agent Project Facts
updated: 2026-10-18
sources:
  - package.json
  - host.ts
  - server.ts
  - core.ts
  - workflow.ts
  - schedule.ts
  - docs/architecture.md
  - docs/gotchas.md
---
# Repo Pulse — Agent Project Facts

## Identity

- BB plugin: `bb-plugin-repo-pulse`; manifest entries: `server.ts`, `app.tsx`, `host.ts` (`package.json:2-17`).
- Purpose: monitor GitHub activity and link items to BB agent threads (`package.json:9-17`).
- Product architecture: [docs/architecture.md](docs/architecture.md).

## Entry points

- Server plugin and RPC: `server.ts:60-120`, `server.ts:121-180`.
- App page and interactions: `app.tsx:328-360`.
- Host entry validates and scans Git checkouts on the selected machine (`host.ts:22-46`).
- CLI commands: `server.ts:1131-1200`.
- Feature behavior: [docs/features/activity.md](docs/features/activity.md), [docs/features/agent-dispatch.md](docs/features/agent-dispatch.md), [docs/features/schedule.md](docs/features/schedule.md).

## Critical invariants

- API destination is fixed to `https://api.github.com`; validate endpoint paths in `core.ts:204-240`.
- Git checkout path must be the Git root with matching GitHub remote (`host.ts:25-46`).
- Agent launch requires a ready section route and is serialized against same-repository active work (`server.ts:421-458`).
- Analysis is read-only; continuation requires owner decision (`workflow.ts:27-46`).
- Rate limits are tracked separately by API resource (`core.ts:171-180`, `core.ts:217-227`).

## Conventions

- TypeScript ESM; Zod schemas validate plugin inputs and persisted records (`package.json:2-8`, `core.ts:5-67`).
- User-facing strings live in EN/RU dictionaries (`messages.ts:1-60`, `messages.ts:147-206`).
- UI uses BB plugin SDK app hooks; server state changes go through RPC (`app.tsx:1-11`, `app.tsx:49-59`).

## Common gotchas

- Scan sees direct children only; see [docs/gotchas.md](docs/gotchas.md).
- No exact matching folder means dispatch failure; see [repository placement](docs/features/repository-placement.md).
- Idle implementation without completion marker remains awaiting decision (`core.ts:118-134`).

## Useful commands

- `npm ci`
- `npm run typecheck`
- `npm test`
- `npm run build`

Scripts: `package.json:64-68`. Setup details: [docs/deployment.md](docs/deployment.md).

## Where to look next

- [API](docs/api.md)
- [Data model](docs/data-model.md)
- [Decisions](docs/decisions.md)
