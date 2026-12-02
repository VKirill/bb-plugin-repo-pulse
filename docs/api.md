---
title: Plugin API and commands
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: medium
tags: [api, rpc, cli]
sources: [server.ts, host.ts, app.tsx, core.ts]
---
# Plugin API and commands

TL;DR: Repo Pulse exposes typed BB RPC methods to its app, a BB CLI command group, an agent read tool, and host RPC methods; GitHub requests are outbound calls made by the server (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`, `src/contracts/host.ts`).

## Purpose

Reference the plugin's callable operations and outbound GitHub route families.

## How it works

The server builds `rpcContract` from Zod input/output schemas, then supplies handlers when registering that contract with BB (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). The app calls methods through BB's `useRpc`; CLI and agent tools are separate surfaces registered by the same plugin (`app.tsx`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`). Contract validation rejects inputs that do not match each method schema before handler results are returned in the declared output shape (`src/contracts/rpc.ts`).

The methods branch by responsibility: `list`, `refresh`, and `config` are reads or refreshes; `save_config`, `scan`, `bind_section`, and `create_section` update configuration or placement; `run`, `batch`, `track`, and `decide` start or continue work; `mark` accepts only its four declared display states (`src/contracts/rpc.ts`). `run` supplies false defaults for both `dryRun` and `automatic`; `track` requires `owner/repo` syntax and a positive integer; `decide` limits note text to 10,000 characters and allows only implement/reject (`src/contracts/rpc.ts`). Runtime handlers serialize mutations, and handler failures propagate to the caller; `batch` instead returns per-repository errors in its declared result (`src/modules/dispatch/server/handlers/rpc-handlers.ts`, `src/modules/dispatch/server/services/dispatch-service.ts`).

## Business rules

The plugin API uses BB's host/plugin trust boundary; this code declares no HTTP server routes (`src/modules/dispatch/server/handlers/rpc-handlers.ts`). GitHub calls use a fixed API origin and optional bearer token; see [Activity and attention](features/activity.md) for request handling (`src/modules/activity/server/repositories/github-client.ts`).

## Public API

### BB RPC methods

| Method | Input | Caller | Purpose and authorization |
|---|---|---|---|
| `list` | `null` | App, CLI-backed server | Return snapshot; BB plugin RPC access (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `refresh` | `null` | App, CLI | Poll GitHub now (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `config` | `null` | App settings | Read config (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `save_config` | `Config` | App settings | Validate and persist config (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `scan` | `null` | App settings | Discover checkout paths on configured host (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `routes` | `null` | App and repository-section UI | Return folder list and repository routes (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bind_section` | `{repo, folderId}` | Repository-section UI | Set or clear manual route (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `create_section` | `{repo}` | Repository-section UI | Create a folder for the checkout via Project Folders (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `run` | `{id, dryRun?, automatic?}` | App / CLI | Start analysis thread or dry-run launch (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `batch` | `null` | App | Dispatch eligible items grouped by repository (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `track` | `{repo, number}` | CLI / RPC caller | Add explicit issue or PR (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `decide` | `{id, decision, note?}` | App / CLI | Continue same thread (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `mark` | `{id, status}` | App | Mark item new, done, muted, or waiting (`src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`) |

BB mediates authorization for plugin RPC; this contract defines no per-method user/role checks (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

### CLI commands

| Command | Caller | Purpose / authorization |
|---|---|---|
| `bb repo-pulse list [--json]` | BB CLI user | Print current snapshot (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse refresh` | BB CLI user | Poll immediately (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse track <owner/repo> <number>` | BB CLI user | Explicitly track issue/PR (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse decide <item-id> <implement|reject> [owner note]` | BB CLI user | Continue an analysis (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |
| `bb repo-pulse run <item-id> [--dry-run]` | BB CLI user | Launch analysis (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) |

### Host RPC

| Method | Input | Caller | Purpose / authorization |
|---|---|---|---|
| `inspect` | `{path, repo}` | Plugin server on selected host | Verify canonical Git root and GitHub origin (`src/contracts/host.ts`, `src/modules/placement/host/checkout-handlers.ts`) |
| `scan` | `{root}` | Plugin server on selected host | Scan immediate child checkouts (`src/contracts/host.ts`, `src/modules/placement/host/checkout-handlers.ts`) |

The host contract requires nonempty path/repository strings for `inspect`, and a nonempty root for `scan`; output is a canonical path or repository-to-path map (`src/contracts/host.ts`). The host entry wires both methods to handlers (`src/contracts/host.ts`). `inspect` resolves the target, checks directory and Git-root identity, then compares the origin's GitHub repository; any failure is normalized to `checkoutInvalid` (`src/modules/placement/host/checkout-handlers.ts`). `scan` canonicalizes the root, rejects more than 1,000 entries, skips hidden/non-directory children, and checks each remaining directory's origin; per-child Git failures are ignored, while root resolution or enumeration errors reject the call (`src/modules/placement/host/checkout-handlers.ts`).

### Outbound GitHub route groups

The server issues outbound `GET` requests through `Github.get` / `pages`; these are not public Repo Pulse HTTP routes. The poller or explicit `track` operation is the caller. Requests use the configured GitHub token as a bearer credential when present; otherwise they are anonymous (`src/modules/activity/server/repositories/github-client.ts`, `src/modules/activity/server/services/poll-service.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`).

| Method and path | Caller | Purpose | Auth |
|---|---|---|---|
| `GET /search/issues?q=repo:get-bb/marketplace...` | Poller | Find owner's open marketplace PRs (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/issues?state=open` | Poller | Collect open issues and PR records (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}` | Poller | Load PR metadata (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/files` | Poller | Read changed files for PR classification (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{sourceRepo}/contents/{path}?ref={sha}` | Marketplace poller | Resolve changed marketplace entry to source plugin (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/check-runs` | Marketplace poller | Read PR check results (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/status` | Marketplace poller | Read combined commit status (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/check-runs/{id}/annotations` | Marketplace poller | Verify gate-only failure evidence (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/actions/jobs/{jobId}` | Marketplace poller | Read failed job steps (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/issues/{number}/comments` | Poller | Read issue discussion (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/reviews` | Poller | Read PR reviews (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/comments` | Poller | Read PR review comments (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/issues/{number}` | Explicit tracker | Add or refresh one issue/PR (`src/modules/dispatch/server/handlers/rpc-handlers.ts`) | Optional bearer token |
| `GET /users/{owner}/repos?type=owner&sort=full_name` | Poller | Discover owned repositories when list is empty (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}` | Poller | Read archived state and default branch (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |
| `GET /repos/{repo}/actions/runs?branch={defaultBranch}&per_page=1` | Poller | Read latest default-branch workflow result (`src/modules/activity/server/services/poll-service.ts`) | Optional bearer token |

Pagination requests use the same resource family and authentication behavior (`src/modules/activity/server/repositories/github-client.ts`, `src/modules/activity/server/services/poll-service.ts`).

### GitHub transport behavior

`Github` receives an optional token, cache adapter, fetch implementation, shared anonymous budget, abort signal, and resource limit map; its `authenticated` flag reflects token presence, and `remaining` exposes core quota only (`src/modules/activity/server/repositories/github-client.ts`). Each request validates a single-slash relative path, resets an expired anonymous budget, blocks anonymous calls at 45 requests per hour, classifies the resource, and rejects an exhausted resource before fetch (`src/modules/activity/server/repositories/github-client.ts`). Fetch uses the fixed API origin, bearer auth only when configured, optional ETag, a 20-second timeout combined with the lifecycle signal, and redirect mode selected for log downloads (`src/modules/activity/server/repositories/github-client.ts`).

After the response, resource headers select the quota bucket; invalid or missing numeric headers preserve prior values. A 403/429 response becomes a rate-limit error only when that resource reports zero remaining (`src/modules/activity/server/repositories/github-client.ts`). `get` reads cache first, sends its ETag, returns cached data on 304, throws for other non-OK responses, compacts JSON to collector fields, and writes the compact result plus response ETag (`src/modules/activity/server/repositories/github-client.ts`). `jobLog` validates repository and numeric job id, accepts redirects only to HTTPS GitHub-owned download hosts, sends no GitHub token to the signed URL, rejects absent/error responses or logs above 2 MiB, and cancels the reader in `finally` (`src/modules/activity/models/item.ts`). `pages` fetches up to ten pages of 100 entries, returns when a page is short, and otherwise throws `paginationLimit`; non-array payloads throw `Unexpected GitHub response` (`src/modules/activity/models/item.ts`).
## Gotchas

The CLI help fallback omits `track` and `decide` even though both commands are registered (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](architecture.md)
- [Gotchas](gotchas.md)
- [Repo Pulse Overview](overview.md)
