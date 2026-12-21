# AGENTS.md — Repo Pulse (`bb-plugin-repo-pulse`)

> Structural map for AI agents. Keep it factual; update it when the project structure changes. Details live in [`.ai-factory/DESCRIPTION.md`](.ai-factory/DESCRIPTION.md).

## Project Overview

BB plugin that polls GitHub issues, pull requests, reviews, checks, and marketplace PRs, then dispatches and continues linked BB agent threads per repository. It places PR work in native `<plugin> -> PR` Project Folders groups, tracks recursive PR subthreads, and can run an owner-controlled automated PR lifecycle: failure feedback, AI Factory review, Green-Lane verification/merge, or Yellow-Lane owner approval.

## Tech Stack

- **Programming language:** TypeScript 5.7 (strict, ESM)
- **Framework:** BB Plugin SDK (`@get-bb/plugin-sdk` 0.6.49; engines `bb >=0.46`, `bbPluginSdk >=0.6.49`), React 19, Radix UI
- **Architecture:** Structured Modules (Technical Layer) under `src/`; thin BB runtime entries; root compatibility re-export shims
- **Storage:** BB KV storage (items, PR thread lineage, PR automation runs, ETags, rate-limit budgets, schedule state); no database, no ORM
- **Validation:** Zod 4 (`src/contracts/rpc.ts`, `src/contracts/host.ts`, `configSchema`)
- **External API:** GitHub REST via the single `Github` adapter in `src/modules/activity/server/repositories/github-client.ts`
- **Tests:** Vitest 5 (`tests/`, `jsdom` + React Testing Library, `createFakePluginHost`), including `tests/architecture.test.ts` boundary checks

## Project Structure

```tree
bb-plugin-repo-pulse/
├── server.ts               # Thin BB server composition root: wiring, RPC/CLI/tool registration, queue, schedule
├── app.tsx                 # BB app composition root: activity, filters, decisions, settings, PR pills
├── host.ts                 # Thin BB host entry: hostContract -> checkout inspect/scan handlers
├── core.ts                 # Backward-compatible re-export shim
├── checks.ts               # Backward-compatible re-export shim
├── workflow.ts             # Backward-compatible re-export shim
├── schedule.ts             # Backward-compatible re-export shim
├── sections.ts             # Backward-compatible re-export shim
├── agent-contract.ts       # Backward-compatible re-export shim
├── i18n.ts, messages.ts    # Backward-compatible re-export shims
├── repository-sections.tsx # Backward-compatible re-export shim
├── src/
│   ├── contracts/          # Zod RPC/host contracts and default agent prompt contract
│   ├── shared/             # EN/RU messages, localization, serial queue
│   └── modules/
│       ├── activity/       # Item model, GitHub transport, polling, KV item/cache/rate repositories
│       ├── checks/         # Check classifiers, maintainer gate, redacted bounded failure excerpts
│       ├── dispatch/       # RPC/CLI/agent-tool handlers; manual dispatch and PR automation services
│       ├── placement/      # Route matching, checkout host handlers, Project Folders client/service, section UI
│       ├── policy/         # Green/Yellow lane risk policy and automation dedupe gates
│       ├── review/         # Analysis/decision/PR prompts, verdict and result parsers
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
| `server.ts` | Thin composition root: creates repositories/services, registers typed RPC (`rpcContract`), `bb repo-pulse` CLI, `repo_pulse_list` agent tool, serialized polling/dispatch queue, minute-tick schedule loop, thread events, KV-backed state |
| `app.tsx` | Activity views, filters, owner decision actions, settings, PR automation controls, repository-section and PR-group readiness UI |
| `host.ts` | Thin host entry wiring `hostContract` to Git checkout verification (`inspect`) and bounded shallow directory scanning (`scan`) |
| `src/modules/dispatch/server/` | RPC/CLI/agent-tool handlers plus manual dispatch, owner-decision, and automated PR lifecycle services |
| `src/modules/placement/` | Exact route matching, Project Folders integration, PR group placement/lineage, host checkout handlers, section UI |
| `src/modules/activity/` | Item schema/state transitions, GitHub polling/enrichment, single `Github` HTTP/ETag/rate-limit transport |
| `src/modules/policy/` and `src/modules/review/` | Deterministic Green/Yellow risk policy and constrained analysis/review/feedback/merge prompts |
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

- **Architecture boundaries:** dependencies flow `handlers -> services -> repositories -> models`; `src/` modules never import root shims; models stay free of Node/BB SDK/server I/O; `tests/architecture.test.ts` enforces the boundaries and keeps `server.ts` small.
- **Exact checkout & section identity:** launch revalidates canonical Git root + matching GitHub origin (`src/modules/placement/host/checkout-handlers.ts`) and requires an exact same-host Project Folders section match (`src/modules/placement/models/route.ts`, no parent fallback). If root-thread placement fails, the spawned thread is stopped immediately.
- **PR group & lineage:** PR/marketplace threads use the configured PR child group (default `PR`) inside the repository section. `group_create` is reused/created through Project Folders, `thread_place` moves the root thread, and `pr-thread:<threadId>` lineage plus `thread.created` recursively places child/grandchild subthreads in the same group.
- **Automated PR lifecycle:** failing PR checks dispatch bounded redacted log excerpts for one English feedback comment per `headSha`; passing checks dispatch AI Factory review. Only a clean `approve_auto` on the unchanged reviewed `headSha` plus deterministic Green-Lane policy may continue to `test-bench --json` and `gh pr merge --squash --auto --match-head-commit <headSha>`; a commit pushed during review (`headShaChanged`) or any risky/uncertain path becomes Yellow Lane / `awaiting_decision`.
- **Reviewer vs fixer:** reviews run on `provider`/`model`; code-changing phases run on optional `fixerProvider`/`fixerModel` in a separate thread (`fixerThreadId`). Maintainer takeover only fixes (`ready`), the reviewer verifies the fixer's commits, and only then `maintainer_merge` merges the approved head; max `maxTakeoverRounds` fix rounds.
- **Stateful owner decisions:** `decide` requires an open item in `awaiting_decision` with an idle linked thread; automatic mode keeps the prompt guard prohibiting public actions without owner approval.
- **GitHub transport safety:** `Github` accepts only single-slash relative paths against `https://api.github.com`, strips the token on log-download redirects, caps job logs at 2 MiB, and tracks per-resource rate limits/ETags in BB KV.
- **Maintainer-gate & scanning bounds:** `maintainerGateOnly` (`src/modules/checks/models/check-classifier.ts`) requires corroborating job/annotation/log evidence; host `scan` inspects immediate children only and rejects roots with more than 1,000 entries.
- **Schedule & credentials:** poll timing uses a minute tick against a computed zoned instant (`src/modules/schedule/models/schedule.ts`); GitHub tokens come from plugin secret settings with `bb env-catalog` (`GH_TOKEN`) fallback.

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
- New code follows `.ai-factory/ARCHITECTURE.md`; do not add business logic to root compatibility shims.
- Never put tokens in code or docs; reference `bb env-catalog` secret names (`GH_TOKEN`) only.
