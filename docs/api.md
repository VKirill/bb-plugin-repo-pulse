---
title: Plugin API and commands
type: component
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [api, rpc, cli]
sources:
  - server.ts
  - host.ts
  - app.tsx
  - src/contracts/rpc.ts
  - src/contracts/host.ts
  - src/modules/dispatch/server/handlers/rpc-handlers.ts
  - src/modules/activity/server/repositories/github-client.ts
  - src/modules/activity/server/services/pending-pr-checks.ts
  - src/modules/placement/host/checkout-handlers.ts
  - src/modules/placement/host/release-handlers.ts
---
# Plugin API and commands

TL;DR: Repo Pulse exposes typed BB RPC methods to its app, a BB CLI command group, an agent read tool, a single background schedule (`poll`), and host RPC methods (`inspect`, `scan`, `release`, `update_hub`); GitHub requests (both read and write) are outbound calls made by the server (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`, `src/contracts/host.ts`).

## Purpose

Reference the plugin's callable operations, background schedules, host handlers, and outbound GitHub API endpoints.

## How it works

The server builds `rpcContract` from Zod input/output schemas and registers handlers in `registerDispatchHandlers` (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). The app calls methods through BB's `useRpc`; CLI commands and the `repo_pulse_list` agent tool are registered alongside the RPC contract. Runtime handlers serialize mutations through the shared serial queue, except `config` (direct read) and `retry_release` / background releases (serialized per repository outside the serial queue).

## Business rules

The plugin API uses BB's host/plugin trust boundary; this code declares no HTTP server routes. Outbound GitHub read calls use an optional bearer token; outbound GitHub write calls (`POST`/`PUT`) strictly require a configured token (`GH_TOKEN` in Env Catalog or the plugin secret setting) and fail closed with `githubTokenRequired` otherwise (`src/modules/activity/server/repositories/github-client.ts`).

## Public API

### BB RPC methods

| Method | Input | Output | Purpose |
|---|---|---|---|
| `list` | `null` | `snapshotSchema` (includes `modelBudget?`) | Return current snapshot and daily model budget status (`src/contracts/rpc.ts`) |
| `refresh` | `null` | `snapshotSchema` | Run a full GitHub poll now (`src/contracts/rpc.ts`) |
| `config` | `null` | `configSchema` | Read current plugin config (`src/contracts/rpc.ts`) |
| `save_config` | `configSchema` | `configSchema` | Validate and persist plugin config (`src/contracts/rpc.ts`) |
| `scan` | `null` | `Record<repo, path>` | Discover checkout paths on the configured host (`src/contracts/rpc.ts`) |
| `routes` | `null` | `{ sections, routes }` | Return Project Folders list and repository routes (`src/contracts/rpc.ts`) |
| `bind_section` | `{ repo, folderId }` | `routeSchema` | Set or clear a manual repository-to-folder binding (`src/contracts/rpc.ts`) |
| `create_section` | `{ repo }` | `routeSchema` | Create a repository section via Project Folders (`src/contracts/rpc.ts`) |
| `run` | `{ id, dryRun?, automatic? }` | `{ threadId, prompt, checkoutPath, projectId, folderId }` | Start analysis thread or dry-run launch (`src/contracts/rpc.ts`) |
| `batch` | `null` | `{ threads, errors }` | Dispatch eligible items grouped by repository (`src/contracts/rpc.ts`) |
| `track` | `{ repo, number }` | `itemSchema` | Explicitly track an owned issue or PR (`src/contracts/rpc.ts`) |
| `decide` | `{ id, decision, note? }` | `{ threadId }` | Continue an analysis thread with `implement` or `reject` (note max 10,000 chars) (`src/contracts/rpc.ts`) |
| `mark` | `{ id, status }` | `boolean` | Mark item `new`, `done`, `muted`, or `waiting` (`src/contracts/rpc.ts`) |
| `approve_protected_merge` | `{ id, headSha }` | `itemSchema` | Owner one-click approval for an external PR touching `protectedPaths` pinned to `headSha`; triggers immediate code squash merge + release (`src/contracts/rpc.ts`) |
| `resume_daily_budget` | `null` | `modelBudgetSchema` | Extend today's daily model run limit by `DEFAULT_RESUME_STEP` (20) and resume queued automated PR work (`src/contracts/rpc.ts`) |
| `retry_release` | `{ repo }` | `{ status, version?, step?, error? }` | Clear stamped release failure on unreleased merged PRs for `repo` and immediately retry the scripted worktree release (`released \| already_released \| nothing_to_release \| failed`) (`src/contracts/rpc.ts`) |

BB mediates authorization for plugin RPC; this contract defines no per-method user/role checks (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

### CLI commands

| Command | Purpose |
|---|---|
| `bb repo-pulse list [--json]` | Print current snapshot (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse refresh` | Poll GitHub immediately (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse track <owner/repo> <number>` | Explicitly track an issue or PR (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse decide <item-id> <implement\|reject> [owner note]` | Continue a linked analysis thread (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse run <item-id> [--dry-run]` | Launch analysis for an item (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse retry-release <owner/repo>` | Retry a failed or pending release for a repository (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |

### Agent tool

| Tool | Parameters | Purpose |
|---|---|---|
| `repo_pulse_list` | `{ limit?: 1..50 (default 20) }` | Read-only list of up to 50 items needing attention; no model calls (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |

### Background schedules & services

| Name | Schedule / Trigger | Queue behavior | Purpose |
|---|---|---|---|
| `poll` | `* * * * *` (checks zoned due instant) | Inside serial queue | Full GitHub refresh (issues, PRs, reviews, CI, marketplace) when due (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `poll` (between scheduled checks) | Every 5m (max 30m per PR) | Serial queue (no-op with 0 GitHub requests when idle) | Bounded pending-check watcher ONLY for PRs already in progress with pending checks (`src/modules/activity/server/services/pending-pr-checks.ts`) |
| `startup` | Plugin startup service | Inside serial queue | Runs a full refresh on startup when `schedule.mode !== "off"` and `startupDue` is true (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |

### Host RPC

| Method | Input | Output | Purpose |
|---|---|---|---|
| `inspect` | `{ path, repo }` | `{ path }` | Verify canonical Git root and matching GitHub origin (`src/contracts/host.ts`, `src/modules/placement/host/checkout-handlers.ts`) |
| `scan` | `{ root }` | `Record<repo, path>` | Scan immediate child checkouts (max 1,000 entries) (`src/contracts/host.ts`, `src/modules/placement/host/checkout-handlers.ts`) |
| `release` | `{ checkoutPath, repo, defaultBranch?, prs[], runTestBench? }` | Discriminated union: `released` \| `already_released` \| `failed` (`step`: `worktree` \| `semver` \| `build_test` \| `commit_push` \| `test_bench` \| `fast_forward` \| `tag_push`) | Run scripted release in a temporary git worktree: SemVer bump, `CHANGELOG.md`, local build/test, pre-tag 3-OS `test-bench`, fast-forward push, and tag push (`src/contracts/host.ts`, `src/modules/placement/host/release-handlers.ts`) |
| `update_hub` | `{ repo, expectedVersion, bump, projectId? }` | Discriminated union: `running` \| `not_installed` \| `failed` (`step`: `lock` \| `automation_wait` \| `plugin_list` \| `plugin_update` \| `verify`) | Acquire host lock, wait for hub automation window if active/imminent, run `bb plugin update`, and verify the running version without rollback (`src/contracts/host.ts`, `src/modules/placement/host/release-handlers.ts`) |

`inspect` resolves the target, verifies Git-root identity and matching GitHub origin, and normalizes failures to `checkoutInvalid`. `scan` canonicalizes the root, rejects more than 1,000 entries, skips hidden/non-directory children, and ignores per-child Git failures.

### Outbound GitHub API endpoints

The server issues outbound requests exclusively through `Github` (`src/modules/activity/server/repositories/github-client.ts`).

#### Read endpoints (`GET`)

| Path | Caller | Purpose | Auth |
|---|---|---|---|
| `GET /repos/{repo}/commits/{sha}/check-runs` | Scheduled poll & bounded pending-PR watcher | Check status for open PRs and in-progress pending PRs (`src/modules/activity/server/services/pending-pr-checks.ts`) | Optional bearer token |
| `GET /search/issues?q=repo:get-bb/marketplace...` | Full poller | Find owner's open marketplace PRs (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/issues?state=open` | Full poller | Collect open issues and PR records (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}` | Poller / Fast poller / Merge executor | Load PR metadata (`head.sha`, `draft`, `mergeable`, `merged`, `merge_commit_sha`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/files` | Poller / Fast poller | Read changed files and line counts (`pullFiles`) | Optional bearer token |
| `GET /repos/{sourceRepo}/contents/{path}?ref={sha}` | Marketplace poller | Resolve changed marketplace entry to source plugin | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/check-runs` | Poller / Fast poller | Read PR check-runs (`checkRuns`, up to 10 pages) | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/status` | Poller / Fast poller | Read combined commit status (`commitStatus`) | Optional bearer token |
| `GET /repos/{repo}/actions/runs?head_sha={sha}&per_page=20` | Poller / Fast poller | Detect fork workflow runs awaiting approval (`action_required`) | Optional bearer token |
| `GET /repos/{repo}/check-runs/{id}/annotations` | Poller / Failure log service | Read check annotations for gate or failure evidence | Optional bearer token |
| `GET /repos/{repo}/actions/jobs/{jobId}` & `/logs` | Poller / Failure log service | Read failed job steps and bounded 2 MiB log (`jobLog`) | Optional bearer token (stripped on log redirect) |
| `GET /repos/{repo}/issues/{number}/comments` | Poller (`get` / `getRaw`) | Read issue/PR discussion and detect `@repo-pulse takeover` triggers | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/reviews` | Poller / Fast poller / Merge executor | Read PR reviews and owner `CHANGES_REQUESTED` history | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/comments` | Poller | Read PR review comments | Optional bearer token |
| `GET /repos/{repo}/issues/{number}` | Explicit tracker / Fast poller | Add or refresh one issue/PR | Optional bearer token |
| `GET /users/{owner}/repos?type=owner&sort=full_name` | Poller | Discover owned repositories when `repositories` is empty | Optional bearer token |
| `GET /repos/{repo}` | Poller / Release service | Read archived state and `default_branch` | Optional bearer token |
| `GET /repos/{repo}/actions/runs?branch={defaultBranch}&per_page=1` | Poller | Read latest default-branch workflow result | Optional bearer token |
| `GET /repos/{repo}/releases?per_page=10`, `/commits/{tag}`, `/compare/{sha}...{tagSha}` | `isCommitReleased` | Check whether a merged commit is already covered by a published release tag | Optional bearer token |

#### Write endpoints (`POST` / `PUT`)

All write endpoints require a configured GitHub token (`githubTokenRequired` if missing) and never use the ETag cache (`src/modules/activity/server/repositories/github-client.ts`).

| Method and path | Adapter method | Caller | Purpose |
|---|---|---|---|
| `POST /repos/{repo}/issues/{number}/comments` | `postIssueComment` | `github-actions-executor.ts`, `release-service.ts` | Post non-LLM screening comments, 24h author reminders, and post-release thank-you comments |
| `POST /repos/{repo}/pulls/{number}/reviews` | `createPullReview` | `github-actions-executor.ts` | Submit `APPROVE` review on non-owner PRs before squash merge |
| `PUT /repos/{repo}/pulls/{number}/reviews/{reviewId}/dismissals` | `dismissPullReview` | `github-actions-executor.ts` | Dismiss stale `CHANGES_REQUESTED` reviews by `config.owner` before merge |
| `PUT /repos/{repo}/pulls/{number}/merge` | `mergePullSquash` | `github-actions-executor.ts` | Deterministic squash merge (`merge_method: "squash"`) pinned to exact `sha` |
| `POST /repos/{repo}/releases` | `createRelease` | `release-service.ts` | Publish non-draft GitHub Release for the pushed version tag |

### GitHub transport behavior

`Github` validates single-slash relative paths against `https://api.github.com`, resets expired anonymous budgets, blocks anonymous calls at 45 requests/hour, classifies `core` / `search` / `graphql` buckets, and rejects exhausted buckets before fetching. `getConditional` / `get` send `If-None-Match`, return cached compact data on `304`, and persist only allowlisted fields (`COMPACT_FIELDS`) into `http:v4:*`. `getRaw` performs uncached in-memory GETs (used to inspect comment bodies for author takeover phrases without persisting them). `jobLog` strips the GitHub token on 302 redirects to GitHub-owned HTTPS download hosts and caps downloads at 2 MiB.

## Gotchas

The CLI help fallback omits `track` and `decide` even though both commands are registered (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

## Referenced by

- [Architecture](architecture.md)
- [Gotchas](gotchas.md)
- [Repo Pulse Overview](overview.md)
