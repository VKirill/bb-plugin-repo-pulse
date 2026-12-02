---
title: Deployment and local setup
type: deployment
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [deployment, setup, build]
sources: [package.json, tsconfig.json, vitest.config.ts, server.ts, core.ts]
---
# Deployment and local setup

TL;DR: Install Node dependencies, run the package's typecheck and test scripts, then build with the BB plugin CLI (`package.json:64-68`).

## Prerequisites

- Node.js and npm for the package scripts (`package-lock.json`).
- BB version `>=0.46` and BB Plugin SDK `>=0.6.49` (`package.json:5-8`).
- BB CLI available on PATH for `bb plugin build` (`package.json:67`).

## Deploy procedure

1. From the project root, install the lockfile dependencies: `npm ci`.
2. Run `npm run typecheck` to invoke `tsc --noEmit` (`package.json:64-68`).
3. Run `npm test` to invoke `vitest run` (`package.json:64-68`).
4. Run `npm run build` to invoke `bb plugin build` (`package.json:64-68`).
5. Install the built plugin through the BB plugin manager; the package manifest identifies its `server.ts`, `app.tsx`, and `host.ts` entries (`package.json:9-17`).
6. In plugin settings, configure GitHub token, project, host, scan root, repository checkouts, and schedule (`src/contracts/rpc.ts`, `src/modules/settings/models/config.ts`).

## Verify

Run `npm run typecheck`, `npm test`, and `npm run build` and require exit code 0. The test command runs the Vitest suite (`package.json:64-68`).

## Rollback

Use BB's plugin manager to restore the previous installed plugin version. The repository does not define a deployment rollback script (`package.json:64-68`).

## Troubleshooting

- If `bb plugin build` is unavailable, install or configure BB CLI; the build script delegates to that command (`package.json:67`).
- If typecheck fails, inspect `tsconfig.json`; the script performs no emit (`package.json:66`).
- If tests fail, run `npm test`; Vitest config is in `vitest.config.ts`.
- If the plugin cannot access GitHub, configure the secret `githubToken` or an Env Catalog `GH_TOKEN` value (`src/contracts/rpc.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Repo Pulse Overview](overview.md)
