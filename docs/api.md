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

TL;DR: Repo Pulse exposes typed BB RPC methods to its app, a BB CLI command group, an agent read tool, and host RPC methods; GitHub requests are outbound calls made by the server (`server.ts:60-120`, `server.ts:1131-1208`, `host.ts:11-20`).

## Purpose

Reference the plugin's callable operations and outbound GitHub route families.

## How it works

The server builds `rpcContract` from Zod input/output schemas, then supplies handlers when registering that contract with BB (`server.ts:60-120`, `server.ts:1009-1056`). The app calls methods through BB's `useRpc`; CLI and agent tools are separate surfaces registered by the same plugin (`app.tsx:49-59`, `server.ts:1131-1208`). Contract validation rejects inputs that do not match each method schema before handler results are returned in the declared output shape (`server.ts:60-120`).

The methods branch by responsibility: `list`, `refresh`, and `config` are reads or refreshes; `save_config`, `scan`, `bind_section`, and `create_section` update configuration or placement; `run`, `batch`, `track`, and `decide` start or continue work; `mark` accepts only its four declared display states (`server.ts:61-119`). `run` supplies false defaults for both `dryRun` and `automatic`; `track` requires `owner/repo` syntax and a positive integer; `decide` limits note text to 10,000 characters and allows only implement/reject (`server.ts:44-47`, `server.ts:81-111`). Runtime handlers serialize mutations, and handler failures propagate to the caller; `batch` instead returns per-repository errors in its declared result (`server.ts:1009-1056`, `server.ts:585-609`).

## Business rules

The plugin API uses BB's host/plugin trust boundary; this code declares no HTTP server routes (`server.ts:1009-1010`). GitHub calls use a fixed API origin and optional bearer token; see [Activity and attention](features/activity.md) for request handling (`core.ts:204-240`).

## Public API

### BB RPC methods

| Method | Input | Caller | Purpose and authorization |
|---|---|---|---|
| `list` | `null` | App, CLI-backed server | Return snapshot; BB plugin RPC access (`server.ts:60-63`, `server.ts:1010-1015`) |
| `refresh` | `null` | App, CLI | Poll GitHub now (`server.ts:61-63`, `server.ts:1016`) |
| `config` | `null` | App settings | Read config (`server.ts:63-64`, `server.ts:1017`) |
| `save_config` | `Config` | App settings | Validate and persist config (`server.ts:63-64`, `server.ts:1018-1029`) |
| `scan` | `null` | App settings | Discover checkout paths on configured host (`server.ts:65`, `server.ts:1030`) |
| `routes` | `null` | App and repository-section UI | Return folder list and repository routes (`server.ts:66-72`, `server.ts:1031`) |
| `bind_section` | `{repo, folderId}` | Repository-section UI | Set or clear manual route (`server.ts:73-76`, `server.ts:1032-1034`) |
| `create_section` | `{repo}` | Repository-section UI | Create a folder for the checkout via Project Folders (`server.ts:77-80`, `server.ts:1034`) |
| `run` | `{id, dryRun?, automatic?}` | App / CLI | Start analysis thread or dry-run launch (`server.ts:44-47`, `server.ts:81-90`, `server.ts:1035-1036`) |
| `batch` | `null` | App | Dispatch eligible items grouped by repository (`server.ts:91-97`, `server.ts:1037`) |
| `track` | `{repo, number}` | CLI / RPC caller | Add explicit issue or PR (`server.ts:98-104`, `server.ts:1038`) |
| `decide` | `{id, decision, note?}` | App / CLI | Continue same thread (`server.ts:105-112`, `server.ts:1039-1040`) |
| `mark` | `{id, status}` | App | Mark item new, done, muted, or waiting (`server.ts:113-119`, `server.ts:1041-1056`) |

BB mediates authorization for plugin RPC; this contract defines no per-method user/role checks (`server.ts:1009-1056`).

### CLI commands

| Command | Caller | Purpose / authorization |
|---|---|---|
| `bb repo-pulse list [--json]` | BB CLI user | Print current snapshot (`server.ts:1131-1139`, `server.ts:1164-1167`) |
| `bb repo-pulse refresh` | BB CLI user | Poll immediately (`server.ts:1140-1144`, `server.ts:1168-1170`) |
| `bb repo-pulse track <owner/repo> <number>` | BB CLI user | Explicitly track issue/PR (`server.ts:1145-1149`, `server.ts:1171-1173`) |
| `bb repo-pulse decide <item-id> <implement|reject> [owner note]` | BB CLI user | Continue an analysis (`server.ts:1150-1154`, `server.ts:1174-1179`) |
| `bb repo-pulse run <item-id> [--dry-run]` | BB CLI user | Launch analysis (`server.ts:1155-1159`, `server.ts:1181-1185`) |

### Host RPC

| Method | Input | Caller | Purpose / authorization |
|---|---|---|---|
| `inspect` | `{path, repo}` | Plugin server on selected host | Verify canonical Git root and GitHub origin (`host.ts:11-15`, `host.ts:25-46`) |
| `scan` | `{root}` | Plugin server on selected host | Scan immediate child checkouts (`host.ts:16-19`, `host.ts:48-69`) |

The host contract requires nonempty path/repository strings for `inspect`, and a nonempty root for `scan`; output is a canonical path or repository-to-path map (`host.ts:11-20`). The host entry wires both methods to handlers (`host.ts:22-24`). `inspect` resolves the target, checks directory and Git-root identity, then compares the origin's GitHub repository; any failure is normalized to `checkoutInvalid` (`host.ts:25-46`). `scan` canonicalizes the root, rejects more than 1,000 entries, skips hidden/non-directory children, and checks each remaining directory's origin; per-child Git failures are ignored, while root resolution or enumeration errors reject the call (`host.ts:48-69`).

### Outbound GitHub route groups

The server issues outbound `GET` requests through `Github.get` / `pages`; these are not public Repo Pulse HTTP routes. The poller or explicit `track` operation is the caller. Requests use the configured GitHub token as a bearer credential when present; otherwise they are anonymous (`core.ts:182-240`, `server.ts:623-653`, `server.ts:975-1006`).

| Method and path | Caller | Purpose | Auth |
|---|---|---|---|
| `GET /search/issues?q=repo:get-bb/marketplace...` | Poller | Find owner's open marketplace PRs (`server.ts:668-673`) | Optional bearer token |
| `GET /repos/{repo}/issues?state=open` | Poller | Collect open issues and PR records (`server.ts:667-675`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}` | Poller | Load PR metadata (`server.ts:678-680`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/files` | Poller | Read changed files for PR classification (`server.ts:680-686`) | Optional bearer token |
| `GET /repos/{sourceRepo}/contents/{path}?ref={sha}` | Marketplace poller | Resolve changed marketplace entry to source plugin (`server.ts:685-690`) | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/check-runs` | Marketplace poller | Read PR check results (`server.ts:717-725`) | Optional bearer token |
| `GET /repos/{repo}/commits/{sha}/status` | Marketplace poller | Read combined commit status (`server.ts:727-729`) | Optional bearer token |
| `GET /repos/{repo}/check-runs/{id}/annotations` | Marketplace poller | Verify gate-only failure evidence (`server.ts:739-748`) | Optional bearer token |
| `GET /repos/{repo}/actions/jobs/{jobId}` | Marketplace poller | Read failed job steps (`server.ts:749-761`) | Optional bearer token |
| `GET /repos/{repo}/issues/{number}/comments` | Poller | Read issue discussion (`server.ts:833-838`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/reviews` | Poller | Read PR reviews (`server.ts:838-842`) | Optional bearer token |
| `GET /repos/{repo}/pulls/{number}/comments` | Poller | Read PR review comments (`server.ts:838-842`) | Optional bearer token |
| `GET /repos/{repo}/issues/{number}` | Explicit tracker | Add or refresh one issue/PR (`server.ts:975-1003`) | Optional bearer token |
| `GET /users/{owner}/repos?type=owner&sort=full_name` | Poller | Discover owned repositories when list is empty (`server.ts:887-908`) | Optional bearer token |
| `GET /repos/{repo}` | Poller | Read archived state and default branch (`server.ts:869-876`, `server.ts:910-920`) | Optional bearer token |
| `GET /repos/{repo}/actions/runs?branch={defaultBranch}&per_page=1` | Poller | Read latest default-branch workflow result (`server.ts:875-880`) | Optional bearer token |

Pagination requests use the same resource family and authentication behavior (`core.ts:260-300`, `server.ts:667-690`).

### GitHub transport behavior

`Github` receives an optional token, cache adapter, fetch implementation, shared anonymous budget, abort signal, and resource limit map; its `authenticated` flag reflects token presence, and `remaining` exposes core quota only (`core.ts:182-203`). Each request validates a single-slash relative path, resets an expired anonymous budget, blocks anonymous calls at 45 requests per hour, classifies the resource, and rejects an exhausted resource before fetch (`core.ts:204-228`). Fetch uses the fixed API origin, bearer auth only when configured, optional ETag, a 20-second timeout combined with the lifecycle signal, and redirect mode selected for log downloads (`core.ts:229-241`).

After the response, resource headers select the quota bucket; invalid or missing numeric headers preserve prior values. A 403/429 response becomes a rate-limit error only when that resource reports zero remaining (`core.ts:242-273`). `get` reads cache first, sends its ETag, returns cached data on 304, throws for other non-OK responses, compacts JSON to collector fields, and writes the compact result plus response ETag (`core.ts:275-343`). `jobLog` validates repository and numeric job id, accepts redirects only to HTTPS GitHub-owned download hosts, sends no GitHub token to the signed URL, rejects absent/error responses or logs above 2 MiB, and cancels the reader in `finally` (`core.ts:344-389`). `pages` fetches up to ten pages of 100 entries, returns when a page is short, and otherwise throws `paginationLimit`; non-array payloads throw `Unexpected GitHub response` (`core.ts:391-402`).
## Gotchas

The CLI help fallback omits `track` and `decide` even though both commands are registered (`server.ts:1186-1191`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](architecture.md)
- [Gotchas](gotchas.md)
- [Repo Pulse Overview](overview.md)
