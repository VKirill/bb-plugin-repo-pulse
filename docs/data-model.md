---
title: Data model
type: data-model
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [data-model, storage, lifecycle]
sources:
  - src/modules/activity/models/item.ts
  - src/modules/activity/server/repositories/item-repository.ts
  - src/modules/dispatch/server/repositories/budget-repository.ts
  - src/modules/dispatch/server/services/pr-orchestrator.ts
  - src/modules/dispatch/server/services/pr-thread-runner.ts
  - src/modules/placement/models/route.ts
  - src/modules/placement/server/services/placement-service.ts
  - src/modules/schedule/models/schedule.ts
  - src/modules/settings/models/config.ts
  - src/contracts/review-contract.ts
---
# Data model

TL;DR: Repo Pulse persists configuration, activity items, polling metadata, rate budgets/limits, `http:v4:*` compact ETag cache entries, archived repositories, PR thread lineage/run/retry records, the `model-budget:v1` daily fuse, and `legacy-takeover-recovery:v1` migration state in BB KV storage.

## Schema overview

```mermaid
erDiagram
  CONFIG ||--o{ ITEM : configures
  CONFIG ||--o{ ROUTE_BINDING : contains
  CONFIG ||--|| SCHEDULE : contains
  ITEM ||--o| THREAD : links
  ITEM ||--o| PR_RUN : tracks-active-phase
  META ||--o{ RATE_LIMIT : summarizes
  HTTP_CACHE }o..o{ ITEM : supports-polling
  MODEL_BUDGET ||--o{ PR_RUN : gates-llm-launches
```

These are logical records in BB KV, not SQL tables. Item, config, review finding, schedule, and route binding structures are declared in Zod schemas (`src/modules/settings/models/config.ts`, `src/modules/activity/models/item.ts`, `src/contracts/review-contract.ts`, `src/modules/schedule/models/schedule.ts`, `src/modules/placement/models/route.ts`).

## Records

### Config (`config`)

Purpose: plugin settings, agent selection, repository routing, and PR pipeline configuration (`src/modules/settings/models/config.ts`).

| Field | Meaning |
|---|---|
| `owner` | GitHub account queried for owned plugins; default `VKirill`. |
| `repositories` | GitHub `owner/repo` strings; maximum 100. Empty = discover owned repos. |
| `excludedRepositories` | Repositories excluded from monitoring; defaults include `VKirill/bb-plugin-agency`. |
| `projectId`, `hostId`, `scanRoot` | BB project, host, and directory used for checkout discovery. |
| `checkouts` | Map from `owner/repo` to local checkout path. |
| `bindings` | Manual repository-to-folder binding records (`src/modules/placement/models/route.ts`). |
| `parentFolderId` | Preferred parent folder id for newly created project sections. |
| `provider`, `model`, `reasoning`, `permission` | BB agent spawn options for the reviewer agent (analysis, PR review); permission is `full`, `auto`, or `accept-edits`. |
| `fixerProvider`, `fixerModel`, `fixerReasoning` | Optional separate agent for code-changing phases (`maintainer_takeover`, issue autopilot). Empty `fixerProvider` = use the reviewer agent. The fixer runs in its own PR thread (`fixerThreadId`), placed in the same PR group. |
| `intervalMinutes` | Frequent mode interval, integer 5–1440 minutes. |
| `schedule` | Daily/twice/off/frequent mode, local times, IANA timezone (`src/modules/schedule/models/schedule.ts`). |
| `automatic` | Enables automatic analysis launches after refresh. |
| `marketplace` | Enables marketplace polling. |
| `prompt` | Agent contract template with `{{...}}` interpolation keys (max 50,000 chars). |
| `prAutomation.enabled` | Master switch for PR enrichment, bounded pending-PR checks, screening, review, code merge, and scripted release (default `true`). |
| `prAutomation.prGroupName` | Child group name inside each repository section (default `PR`, 1–120 chars). |
| `prAutomation.autoReviewOnGreen` | Run AI Factory review when checks pass (default `true`). |
| `prAutomation.reviewWhenNoChecks` | Also run AI Factory review when a repo has zero CI checks (default `true`). |
| `prAutomation.autoFeedbackOnFailure` | Post non-LLM screening comment on failing external PR checks (default `true`). |
| `prAutomation.autoReleaseAfterMerge` | Trigger immediate release after Repo Pulse merges a PR (default `true`). |
| `prAutomation.autoReleaseOnMergedPr` | Trigger immediate release for any tracked merged PR (default `true`). |
| `prAutomation.runTestBenchBeforeMerge` | Run pre-tag 3-OS `test-bench` during scripted worktree release (default `true`). |
| `prAutomation.maintainerTakeover` | Allow gated fixer takeover when author requests it, times out, or hits round limits (default `true`). |
| `prAutomation.autoIssues` | Enable issue autopilot for new issues and issue comments (default `true`). |
| `prAutomation.reviewStrategy` | Re-review convergence strategy: `closure_first` (default), `search_then_close`, or `full_re_review`. |
| `prAutomation.maxReviewRounds` | Max automated review rounds per PR before takeover or owner decision (1–20, default `3`). |
| `prAutomation.maxTakeoverRounds` | Max fixer takeover rounds per PR before parking with `takeoverRoundLimit` (1–10, default `2`). |
| `prAutomation.authorReminderHours` | Hours of inactivity before posting one non-LLM author reminder (1–336, default `24`). |
| `prAutomation.authorTakeoverHours` | Hours of inactivity before fixer takeover engages (1–720, default `48`). |
| `prAutomation.dailyModelRunsLimit` | Daily automated LLM run limit emergency fuse (1–500, default `20`). |
| `prAutomation.trustedAuthors` | Additional GitHub logins exempt from external protected-path approval (max 100, default `[]`; `owner` is always trusted). |
| `prAutomation.protectedPaths` | Files/directory prefixes requiring owner approval on external PRs (default: `.github/workflows/`, `package.json`, `package-lock.json`, `.npmrc`, `.env`). Built-in sensitive names (`.env*`, `secret`, `credential`, `.pem`, `.key`) are always protected. |
| `prAutomation.requiredChecks` | Required check substrings for check summarization (default `["ubuntu", "windows", "macos"]`). |

> **Removed active concepts (retained in schema for backward-compatible KV deserialization only):** `prAutomation.autoMergeGreenLane`, `prAutomation.allowUntrustedGreenLane`, `prAutomation.maxAutoMergeChangedLines` (former 300-line cap), and `prAutomation.autoFixMainFailures` (`main_fix` default-branch auto-fix) are no longer exposed in the UI or used as green/yellow lane tiers or line-count gates.

### Item (`item:<id>`)

Purpose: durable GitHub activity and PR-to-release pipeline state (`src/modules/activity/models/item.ts`).

| Field group | Fields and meaning |
|---|---|
| Identity | `id`, `repo`, `sourceRepo?`, `kind` (`issue \| pr \| comment \| review \| ci \| marketplace`), `number`, `author`, `title`, `url`, `updated`, `fingerprint`, `closed`. |
| Flags & manual workflow | `manual?`, `decision?` (`implement \| reject`), `reason?` (`checksFailed \| maintainerLabel`), `bot?`, `ignored?`, `status` (`new \| running \| analysis \| awaiting_decision \| implementing \| rejected \| waiting \| done \| muted \| marketplace_waiting \| maintainer_waiting`), `seen?`. |
| Threads & placement | `threadId?` (reviewer/main thread), `fixerThreadId?` (separate fixer thread), `prGroupId?`. |
| PR head & checks | `headSha?`, `isDraft?`, `prChecksState?` (`pending \| passing \| failing \| none`), `checksAwaitingApproval?`, `failedCheckNames?`, `prFiles?`, `prChangedLines?`, `mergeable?` (`boolean \| null`), `mergeableState?`. |
| Screening, review & findings | `lastFeedbackSha?`, `lastReviewedSha?`, `reviewRounds?`, `handledAt?`, `escalationRereviewSha?`, `reviewVerdict?` (`approve_auto \| request_changes \| needs_owner`), `reviewStrategy?`, `reviewFindings?` (structured `{ id, source, text, status, introducedSha?, resolvedSha?, note? }[]`). |
| Author-first wait & takeover | `waitingSince?`, `lastAuthorActivityAt?`, `reminderSentForWaitingSince?`, `authorRequestedTakeover?`, `lastTakeoverSha?`, `takeoverPending?`, `takeoverRounds?`. |
| Protected merge & release | `ownerApprovedMergeSha?` (cleared automatically on new `headSha`), `mergedAt?`, `mergeCommitSha?`, `releasedMergeSha?`, `releaseFailedStep?`, `releaseFailedError?`. |
| Legacy / diagnostic | `riskLane?` (`green_lane \| yellow_lane`, legacy persisted field—no longer rendered as a UI pill), `riskReasons?` (machine-readable block reasons such as `protectedPath:<file>`, `takeoverRoundLimit`, `headShaChanged`), `lastFixSha?` (legacy). |

Invariants enforced by `mergeItem` and `threadStatus` (`src/modules/activity/models/item.ts`):
- Pushing a new `headSha` resets `waitingSince`, `reminderSentForWaitingSince`, and `ownerApprovedMergeSha` so owner protected-merge approval never carries over to an unreviewed commit.
- A closed, merged PR with `releasedMergeSha !== mergeCommitSha` stays in `waiting` (instead of `done`) until `release-service.ts` releases it or marks it `already_released`.
- `threadId`, `fixerThreadId`, `prGroupId`, `reviewFindings`, `lastReviewedSha`, `lastFeedbackSha`, `decision` (while head is unchanged), and `seen` survive poll merges.

### Route binding

Purpose: pin a repository to a BB project folder and checkout inside `config.bindings`. Each binding contains nonempty `projectId`, `folderId`, `hostId`, and `checkoutPath` (`src/modules/placement/models/route.ts`).

### Poll metadata (`meta`)

Purpose: full-polling summary (`lastCheck`, `errors` capped to 100 entries, `authenticated`, `remaining` core budget, and `limits` per resource).

### Anonymous budget (`anonymous-budget`)

Purpose: shared anonymous GitHub request count (`used`, `reset`) capped at 45 requests per hour (`src/modules/activity/server/repositories/github-client.ts`).

### Per-token rate limits (`rate-limits:<sha256(token-or-anonymous)>`)

Purpose: preserve `core`, `search`, and `graphql` remaining/limit/reset values separately for each credential identity (`src/modules/activity/server/repositories/item-repository.ts`).

### HTTP cache (`http:v4:<sha256(request-key)>`)

Purpose: ETag plus compacted response payload (`COMPACT_FIELDS` only—including `mergeable`, `mergeable_state`, `merged`, `merge_commit_sha`, `tag_name`, etc.; never comment/issue bodies or tokens) for conditional `If-None-Match` requests (`src/modules/activity/server/repositories/item-repository.ts`, `src/modules/activity/server/repositories/github-client.ts`).

### Daily model budget (`model-budget:v1`)

Purpose: emergency fuse tracking automated LLM launches per local calendar day in `config.schedule.timeZone` (`src/modules/dispatch/server/repositories/budget-repository.ts`).

| Field | Meaning |
|---|---|
| `date` | `YYYY-MM-DD` in the configured schedule timezone; automatically resets to `used: 0, extraAllowance: 0` on date rollover. |
| `used` | Count of automated LLM runs consumed today. |
| `extraAllowance` | Additional runs granted today by `resume_daily_budget` (+20 per click). |
| `notifiedAt?` | ISO timestamp recording that the budget-reached notification was already emitted for today. |

### Legacy takeover recovery (`legacy-takeover-recovery:v1`)

Purpose: one-shot migration ledger (`initializedAt`, `pendingIds`, `processedIds`) used by `pr-orchestrator.ts` to cleanly recover PRs left in `takeoverBlocked` by pre-`v0.11.0` releases without looping.

### PR thread lineage & run tracking

| Key | Purpose |
|---|---|
| `pr-thread:<threadId>` | Lineage `{ projectId, folderId, prGroupId, repo }` for recursive child/grandchild subthread placement (`src/modules/placement/server/services/placement-service.ts`). |
| `pr-run:<threadId>` | Active PR automation phase (`review`, `maintainer_takeover`, plus legacy phase values for in-flight deserialization), `itemId`, `headSha`, and optional `unfinished` flag (`src/modules/dispatch/server/services/pr-thread-runner.ts`). |
| `pr-retry:<itemId>:<phase>:<headSha>` | Provider-failure retry counter (max 2 retries) for transient model/provider errors (`src/modules/dispatch/server/services/pr-thread-runner.ts`). |
| `gate-result:v1:<checkId>:<completedAt>` | Cached maintainer-gate classification evidence (`src/modules/activity/server/repositories/item-repository.ts`). |
| `archived-repos` | String array of archived repositories excluded from watching. |

## Retention and cleanup

Repo Pulse loads and updates KV records in place and defines no scheduled retention purge for old items, `http:v4:*` cache entries, or rate records. `model-budget:v1` resets automatically on local date change.

## Referenced by

- [Architecture](architecture.md)
- [Repo Pulse Overview](overview.md)
