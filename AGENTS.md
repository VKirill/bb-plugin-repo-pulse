# AGENTS.md — Repo Pulse (`bb-plugin-repo-pulse`)

> Structural map for AI agents. Keep it factual; update it when the project structure changes. Details live in [`.ai-factory/DESCRIPTION.md`](.ai-factory/DESCRIPTION.md).

## Project Overview

BB plugin that monitors GitHub issues, pull requests, reviews, checks, and marketplace PRs, then runs a low-LLM PR-to-release pipeline and dispatches linked BB agent threads per repository. It places PR work in native `<plugin> -> PR` Project Folders groups, tracks recursive PR subthreads, polls GitHub on a single configured schedule (e.g. every 2 hours) with a bounded 5-minute/30-minute check watcher only for in-progress PRs, runs non-LLM screening, dispatches up to 3 parallel AI Factory reviews, executes deterministic code-driven squash merges, and immediately publishes scripted worktree releases with pre-tag 3-OS `test-bench` verification.

## Tech Stack

- **Programming language:** TypeScript 5.7 (strict, ESM)
- **Framework:** BB Plugin SDK (`@get-bb/plugin-sdk` 0.6.49; engines `bb >=0.46`, `bbPluginSdk >=0.6.49`), React 19, Radix UI
- **Architecture:** Structured Modules (Technical Layer) under `src/`; thin BB runtime entries (`server.ts`, `app.tsx`, `host.ts`) with no root legacy shims
- **Storage:** BB KV storage (`config`, `item:*`, `meta`, `http:v4:*`, `rate-limits:*`, `anonymous-budget`, `gate-result:v1:*`, `archived-repos`, `pr-thread:*`, `pr-run:*`, `pr-retry:*`, `model-budget:v1`, `legacy-takeover-recovery:v1`); no database, no ORM
- **Validation:** Zod 4 (`src/contracts/rpc.ts`, `src/contracts/host.ts`, `src/contracts/review-contract.ts`, `configSchema`)
- **External API:** GitHub REST (read + write) via the single `Github` adapter in `src/modules/activity/server/repositories/github-client.ts`
- **Tests:** Vitest 5 (`tests/`, `jsdom` + React Testing Library, `createFakePluginHost`), including `tests/architecture.test.ts` boundary checks

## Project Structure

```tree
bb-plugin-repo-pulse/
├── server.ts               # Thin BB server composition root: wiring, RPC/CLI/tool registration, queue, schedule
├── app.tsx                 # BB app composition root: activity, filters, decisions, settings, budget & release UI
├── host.ts                 # Thin BB host entry: hostContract -> checkout & release handlers
├── src/
│   ├── contracts/          # Zod RPC/host/review contracts and default agent prompt contract
│   ├── shared/             # EN/RU messages, localization, serial queue
│   └── modules/
│       ├── activity/       # Item model, GitHub read/write transport, scheduled poll & bounded 5m/30m pending-PR watcher, KV item/cache/rate repository
│       ├── checks/         # Check classifiers, maintainer gate, redacted bounded failure excerpts
│       ├── dispatch/       # RPC/CLI/agent-tool handlers; dispatch, pr-orchestrator, pr-thread-runner, github-actions-executor, release-service, budget-repository
│       ├── placement/      # Route matching, host checkout & release/hub-update handlers, Project Folders client/service, section UI
│       ├── policy/         # Pure PR state machine (pr-state-machine.ts) and risk/protected-path/takeover policy (risk-policy.ts)
│       ├── review/         # AI Factory prompts, fence-aware marker parser, review gate, analysis/decision/PR prompts
│       ├── schedule/       # Zoned schedule model
│       └── settings/       # Config schema/repository, token resolution
├── components/ui/, hooks/, lib/   # Shared Radix/Tailwind UI kit
├── tests/                  # Vitest suites, including architecture boundaries
├── skills/repo-pulse/      # Agent skill shipped with the plugin
├── docs/                   # Plugin documentation
└── .ai-factory/            # AI Factory context (description, architecture, rules, config)
```

## Key Entry Points

| File | Purpose |
| --- | --- |
| `server.ts` | Thin composition root: creates repositories/services, registers typed RPC (`rpcContract`), `bb repo-pulse` CLI, `repo_pulse_list` agent tool, serialized polling/dispatch queue, single `poll` schedule, startup release resume, thread events, KV-backed state |
| `app.tsx` | Activity views, filters, owner decisions, protected-path merge approval, daily model budget pill/resume banner, release failure banner with «Повторить выпуск», settings, repository-section and PR-group readiness UI |
| `host.ts` | Thin host entry wiring `hostContract` to checkout handlers (`inspect`, `scan`) and scripted release handlers (`release`, `update_hub`) |
| `src/modules/activity/server/services/pending-pr-checks.ts` | Bounded 5-minute (max 30-minute) check watcher for PRs already in progress with pending GitHub checks (zero requests otherwise) |
| `src/modules/policy/models/pr-state-machine.ts` | Pure state machine (`decideNextPrAction`) selecting screening, review, author reminder, gated fixer takeover, or post-merge release |
| `src/modules/dispatch/server/services/pr-orchestrator.ts` | Orchestrates PR lifecycle across repos, enforces `MAX_PARALLEL_REVIEWS = 3`, serializes per-repo code merges, and runs one-shot `legacy-takeover-recovery:v1` |
| `src/modules/dispatch/server/services/pr-thread-runner.ts` | Spawns/continues reviewer and fixer threads, tracks `pr-run:*` / `pr-retry:*`, parses verdicts/findings, and bridges to code merge or release |
| `src/modules/dispatch/server/services/github-actions-executor.ts` | Zero-LLM GitHub actions: screening comments (draft/conflict/failing checks), 24h author reminders, and deterministic 5-guard `executeCodeSquashMerge` |
| `src/modules/dispatch/server/services/release-service.ts` | Per-repo serialized immediate release coordinator: calls host `release`, creates GitHub Release, calls host `update_hub`, posts thank-you comment, stamps failure for «Повторить выпуск» |
| `src/modules/dispatch/server/repositories/budget-repository.ts` | Daily LLM run counter and emergency fuse (`model-budget:v1`, default `dailyModelRunsLimit = 20`, timezone-aware midnight reset, owner resume) |
| `src/modules/placement/host/release-handlers.ts` | Host-side scripted worktree release (semver bump, changelog, build/test, pre-tag 3-OS `test-bench`, fast-forward push, tag push) and serialized live hub update (`update_hub`) |
| `package.json` | Scripts, engines, and the `bb` manifest (`server`, `app`, `host`) |

## Commands

```sh
npm run typecheck    # tsc --noEmit
npm test             # vitest run
npm run build        # bb plugin build
test-bench .         # 3-OS clean-slate verification (Linux, macOS, Windows) of the pushed commit
```

Production installs on the live BB hub come **only from GitHub** (`bb plugin install git:https://github.com/VKirill/bb-plugin-repo-pulse.git@<tag>`); never leave a local `path:` install there.

## Plugin-Specific Invariants & Gotchas

- **Architecture boundaries:** dependencies flow `handlers -> services -> repositories -> models`; no root legacy shims exist; models stay free of Node/BB SDK/server I/O; `tests/architecture.test.ts` enforces the boundaries and keeps `server.ts` <= 160 lines.
- **Exact checkout & section identity:** launch revalidates canonical Git root + matching GitHub origin (`src/modules/placement/host/checkout-handlers.ts`) and requires an exact same-host Project Folders section match (`src/modules/placement/models/route.ts`, no parent fallback). If root-thread placement fails, the spawned thread is stopped immediately.
- **PR group & lineage:** PR/marketplace threads use the configured PR child group (default `PR`) inside the repository section. `group_create` is reused/created through Project Folders, `thread_place` moves the root thread, and `pr-thread:<threadId>` lineage plus `thread.created` recursively places child/grandchild subthreads in the same group.
- **Low-LLM PR-to-release pipeline:**
  - **Scheduled polling + bounded pending-PR check watcher:** `poll` runs on the configured schedule (`intervalMinutes`, e.g. 2h) using ETag conditional requests; between scheduled polls, `pending-pr-checks.ts` checks ONLY PRs already in progress whose GitHub checks are pending (every 5 minutes, max 30 minutes; zero GitHub requests otherwise). Local transitions (agent done -> next step, merge -> release, startup pending release resume) run immediately.
  - **Non-LLM screening (0 model calls):** draft PRs, merge conflicts, and failing external PR checks receive one deterministic English comment per `headSha` via `github-actions-executor.ts` without spawning an LLM thread.
  - **Parallel AI Factory reviews (<= 3):** up to `MAX_PARALLEL_REVIEWS = 3` concurrent PR reviews run across repositories; re-reviews use `closure_first` convergence with tracked `[id]` findings.
  - **Author-first wait & gated takeover:** after `request_changes` or screening comments, Repo Pulse waits for the author, sends one non-LLM reminder at `authorReminderHours` (default 24h), and triggers fixer takeover only on owner PRs, explicit `@repo-pulse takeover` / request phrases, `authorTakeoverHours` (default 48h), `maxReviewRounds` (default 3), or a single minor code finding after 2 rounds (max `maxTakeoverRounds = 2`).
  - **Deterministic code squash merge:** `executeCodeSquashMerge` verifies 5 live guards (exact `headSha === lastReviewedSha`, `approve_auto`, zero open findings, passing non-draft non-conflicted checks, and no unapproved external protected paths) before dismissing stale owner reviews, approving non-owner PRs, and squash-merging pinned to `headSha`. External PRs touching `protectedPaths` require one-click owner approval (`approve_protected_merge`) for that exact `headSha`.
  - **Immediate scripted worktree release:** after merge, `release-service.ts` invokes host `release` (`release-handlers.ts`) in an isolated temporary worktree: semver bump, `CHANGELOG.md` prepend, local typecheck/test/build, **pre-tag 3-OS `test-bench`** (when `runTestBenchBeforeMerge` is enabled), fast-forward push, and tag push; then creates the GitHub Release, runs host `update_hub`, and posts a thank-you comment. Failures stamp `releaseFailedStep`/`releaseFailedError` and expose «Повторить выпуск» (`retry_release` / `bb repo-pulse retry-release <owner/repo>`).
- **Daily model budget fuse:** `budget-repository.ts` (`model-budget:v1`) caps automated LLM launches at `dailyModelRunsLimit` (default 20/day in the configured schedule timezone). Reaching the limit pauses new automated LLM dispatches while keeping polling, non-LLM screening, code merge, and release running; the owner can extend today's limit via `resume_daily_budget`.
- **Reviewer vs fixer:** reviews run on `provider`/`model`; fixer takeover and issue autopilot run on optional `fixerProvider`/`fixerModel` in a separate thread (`fixerThreadId`). The fixer only fixes (`ready`), the reviewer independently verifies the new head, and code squash merge merges the approved head.
- **Stateful owner decisions:** `decide` requires an open item in `awaiting_decision` with an idle linked thread; automatic mode keeps the prompt guard prohibiting public actions without owner approval.
- **GitHub transport safety:** `Github` accepts only single-slash relative paths against `https://api.github.com`, requires a token for write operations (`POST`/`PUT`), strips the token on log-download redirects, caps job logs at 2 MiB, and tracks per-resource rate limits and `http:v4:*` compact ETags in BB KV.
- **Maintainer-gate & scanning bounds:** `maintainerGateOnly` (`src/modules/checks/models/check-classifier.ts`) requires corroborating job/annotation/log evidence; host `scan` inspects immediate children only and rejects roots with more than 1,000 entries.
- **Schedule & credentials:** full poll timing uses a minute tick against a computed zoned instant (`src/modules/schedule/models/schedule.ts`); GitHub tokens come from plugin secret settings with `bb env-catalog` (`GH_TOKEN`) fallback.

## Documentation

| Document | Path | Description |
| --- | --- | --- |
| README | [README.md](README.md) | Landing page |
| Changelog | [CHANGELOG.md](CHANGELOG.md) | Release history |
| Docs index | [docs/index.md](docs/index.md) | Entry to all plugin docs |
| Overview / Architecture | [docs/overview.md](docs/overview.md), [docs/architecture.md](docs/architecture.md) | What the plugin does and how runtimes/modules interact |
| API / Data model | [docs/api.md](docs/api.md), [docs/data-model.md](docs/data-model.md) | RPC, host contract, stored state |
| Features | [docs/features/](docs/features/) | Activity, agent dispatch, repository placement, schedule, settings |
| Gotchas / Deployment / Decisions | [docs/gotchas.md](docs/gotchas.md), [docs/deployment.md](docs/deployment.md), [docs/decisions.md](docs/decisions.md) | Pitfalls, release flow, recorded decisions |

## AI Context Files

| File | Purpose |
| --- | --- |
| AGENTS.md | This structural map for AI agents |
| [.ai-factory/DESCRIPTION.md](.ai-factory/DESCRIPTION.md) | Project specification and tech stack |
| [.ai-factory/ARCHITECTURE.md](.ai-factory/ARCHITECTURE.md) | Implemented Structured Modules (Technical Layer) architecture and boundary rules |
| [.ai-factory/rules/base.md](.ai-factory/rules/base.md) | Detected coding conventions |
| [.ai-factory/config.yaml](.ai-factory/config.yaml) | AI Factory settings (UI `ru`, artifacts `en`, base branch `main`) |
| CLAUDE.md | Imports this file (`@AGENTS.md`) plus the GitNexus block |

## Agent Rules

- Run shell commands one logical step at a time; do not chain unrelated commands with `&&`.
  - Wrong: `git checkout main && git pull`
  - Right: first `git checkout main`, then `git pull origin main`
- Check `git status` before editing; parallel agents may share this repo. Preserve others' changes.
- New code follows `.ai-factory/ARCHITECTURE.md`; all modules live under `src/` with thin runtime entries (`server.ts`, `app.tsx`, `host.ts`).
- Never put tokens in code or docs; reference `bb env-catalog` secret names (`GH_TOKEN`) only.
