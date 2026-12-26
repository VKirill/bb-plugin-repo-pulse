---
title: Settings and interface
type: component
created: 2026-10-18
updated: 2026-12-26
status: active
confidence: high
tags: [settings, interface, localization, pr-automation]
sources:
  - app.tsx
  - src/shared/i18n.ts
  - src/shared/messages.ts
  - src/modules/settings/models/config.ts
  - src/modules/placement/ui/repository-sections.tsx
  - src/modules/schedule/models/schedule.ts
  - package.json
---
# Settings and interface

TL;DR: The BB app renders a live item snapshot, filters active/all/bot items, shows the daily model budget pill and resume banner, surfaces per-repository release failure banners with «Повторить выпуск», offers one-click protected-path merge approval, exposes PR-to-release settings, shows PR group readiness, and resolves English or Russian strings through a shared dictionary.

## Purpose

Give BB users a place to inspect attention items, monitor the daily LLM budget fuse, approve protected-path merges, retry failed releases, configure polling and agent options, and launch or decide linked work.

## How it works

1. `usePulse` loads the `list` RPC (including `modelBudget`) and subscribes to `changed` realtime events.
2. `Page` reads config and route data, then derives the visible list from the active/all/bots filter.
3. Settings changes are sent through `save_config`; checkout discovery uses `scan` and section placement uses `routes`, `bind_section`, and `create_section`.
4. UI actions call `run`, `batch`, `refresh`, `mark`, `decide`, `approve_protected_merge`, `resume_daily_budget`, and `retry_release` RPCs; errors are converted to localized text.
5. Locale resolution checks document language, explicit preference, Russifier state, Pokecut language, then visible BB labels; English is the fallback.

## Top-level status & action banners

- **Daily model budget pill & pause banner:** the header displays `Daily model runs: {used}/{limit}` («Запуски моделей сегодня: {used}/{limit}»). When `modelBudget.paused` is true, a warning banner appears with the **Continue today** («Продолжить сегодня») button calling `resume_daily_budget` (+20 runs for today).
- **Per-repository release failure banner:** when unreleased merged PRs in a repository have `releaseFailedStep`, the repository header shows the redacted failure (`Release failed ({step}): {error}` / «Сбой выпуска ({step}): {error}») alongside the **Retry release** («Повторить выпуск») button calling `retry_release`.
- **Protected-path merge approval button:** on an open `awaiting_decision` PR with `reviewVerdict === "approve_auto"` and a `protectedPath:*` reason, the row shows **Approve merge** («Разрешить слияние»), calling `approve_protected_merge` pinned to the current `headSha`.

## Settings form

`Settings` initializes editable config, checkout JSON, included/excluded repository text, trusted-author text, protected-path text, and a busy flag from its `initial` prop. Saving first fetches the latest config so current bindings survive, then sends the form values through `save_config`; the project id falls back to BB context, repository text is split on whitespace, checkout text is parsed as JSON, trusted authors are split on whitespace, and protected paths are split by line.

Scan mode performs the same save first, calls `scan`, replaces the displayed checkout map, then updates local config and calls `onSaved`. Invalid JSON, schema validation, or RPC errors enter the toast path and do not call `onSaved`.

The form branches on schedule mode: daily/twice show a time, twice adds a second time, off hides timezone, and frequent shows the interval field. It also configures reviewer (`provider`/`model`/`reasoning`) and optional fixer (`fixerProvider`/`fixerModel`/`fixerReasoning`) agents, repository lists, checkout mapping, automatic and marketplace switches, the prompt contract, and PR automation.

## PR automation settings

The `prAutomation` object is validated by `prAutomationSchema`. The UI exposes these controls in the “PR automation” / «Автоматизация запросов на слияние» section:

| Field | Default | UI control | Effect |
| --- | --- | --- | --- |
| `enabled` | `true` | Switch | Master switch for PR enrichment, bounded pending-PR checks, non-LLM screening, review, code merge, and scripted release. |
| `autoReviewOnGreen` | `true` | Switch | Runs AI Factory review when checks pass (up to 3 parallel reviews). |
| `reviewWhenNoChecks` | `true` | Switch | Also runs AI Factory review when a repository has zero CI checks. |
| `autoFeedbackOnFailure` | `true` | Switch | Posts one non-LLM English screening comment per `headSha` when external checks fail. |
| `autoReleaseAfterMerge` | `true` | Switch | Immediately triggers scripted worktree release after Repo Pulse merges a PR. |
| `autoReleaseOnMergedPr` | `true` | Switch | Immediately triggers scripted worktree release when any tracked PR is merged. |
| `runTestBenchBeforeMerge` | `true` | Switch | Runs pre-tag 3-OS `test-bench` (Linux, macOS, Windows) during scripted worktree release. |
| `maintainerTakeover` | `true` | Switch | Allows gated fixer takeover (owner PRs, `@repo-pulse takeover`, timeout, round limit, or single minor code finding). |
| `autoIssues` | `true` | Switch | Issue autopilot: answers/closes already-fixed issues or fixes bugs via a verified `Fixes #N` PR. |
| `prGroupName` | `PR` | Text input, 1–120 chars | Name of the child group inside each repository section (trimmed, case-insensitive match). |
| `dailyModelRunsLimit` | `20` | Number input, 1–500 | Daily emergency fuse for automated LLM runs; pauses new LLM launches until midnight or «Продолжить сегодня». |
| `authorReminderHours` | `24` | Number input, 1–336 | Hours of inactivity before posting one non-LLM author reminder comment. |
| `authorTakeoverHours` | `48` | Number input, 1–720 | Hours of inactivity before gated fixer takeover engages. |
| `maxReviewRounds` | `3` | Number input, 1–20 | Maximum automated review rounds per PR before takeover or owner decision. |
| `maxTakeoverRounds` | `2` | Number input, 1–10 | Maximum fixer takeover rounds per PR before parking with `takeoverRoundLimit`. |
| `trustedAuthors` | `[]` | One GitHub login per line/whitespace | Additional authors exempt from external protected-path merge approval (`owner` is always trusted). |
| `protectedPaths` | `.github/workflows/`, `package.json`, `package-lock.json`, `.npmrc`, `.env` | One path per line | Exact files or directory prefixes requiring owner approval on external PRs. Built-in sensitive names (`.env*`, `secret`, `credential`, `.pem`, `.key`) are always protected. |

The schema also defines `requiredChecks` (default `["ubuntu", "windows", "macos"]`) and `reviewStrategy` (default `closure_first`), which have no separate UI controls yet. Legacy fields (`autoMergeGreenLane`, `allowUntrustedGreenLane`, `maxAutoMergeChangedLines`, `autoFixMainFailures`) remain in the schema only for backward compatibility and are not rendered in the UI.

## PR group readiness indicator

Each repository row uses the `routes` RPC. When the repository route is ready, `RepositorySection` displays a localized pill next to the section label:

- Existing group: English `PR group: {name}`; Russian `Группа для запросов на слияние: {name}`.
- Missing group: English `PR group will be created: {name}`; Russian `Группа для запросов на слияние будет создана: {name}`.

## PR status pills

Open PR rows can show independent localized pill families in addition to kind and workflow status:

| Pill family | Values | English label | Russian label |
| --- | --- | --- | --- |
| PR checks | `passing` | Checks passing | Проверки зелёные |
| PR checks | `failing` | Checks failing | Проверки красные |
| PR checks | `pending` | Checks pending | Проверки идут |
| PR checks | `none` | No CI checks | Без проверок CI |
| PR checks | `checksAwaitingApproval` | Checks await approval | Проверки ждут одобрения |
| Review verdict | `approve_auto` | Review: approved | Ревью: одобрено |
| Review verdict | `request_changes` | Review: changes requested | Ревью: нужны правки |
| Review verdict | `needs_owner` | Review: needs owner | Ревью: нужен владелец |
| Review findings | Open > 0 | `{count} open blockers` | `Открыто блокеров: {count}` |
| Review findings | Open = 0 (count > 0) | `All {count} blockers closed` | `Все блокеры закрыты ({count})` |

Legacy Green-Lane / Yellow-Lane pills are no longer rendered; external protected-path holds are represented directly by the `awaiting_decision` status and the **Approve merge** button.

## Host chrome localization

`mountChromeLocalization` builds exact English/Russian pairs for the plugin title and description; on the plugin settings URL it adds token-related labels. A scheduled microtask resolves the current dictionary, walks text nodes outside Repo Pulse content and excluded elements, and translates exact matching text and selected attributes. A `MutationObserver` watches body changes and a locale observer triggers resynchronization; the returned cleanup marks the callback disposed and disconnects both observers.

## Business rules

- UI filters (`active`, `all`, `bots`) do not mutate the stored item collection.
- `strings()` selects the Russian dictionary only when locale resolution returns `ru`, otherwise it returns English.
- GitHub token input remains a BB plugin secret setting; documentation and UI text reference only the Env Catalog secret name `GH_TOKEN` for the fallback.

## Public API

| Import or operation | Source | Purpose |
|---|---|---|
| `useStrings`, `strings`, `errorText`, `detectLocale` | `src/shared/i18n.ts` | Resolve locale and user messages |
| `en`, `ru` dictionaries | `src/shared/messages.ts` | English/Russian labels, including budget fuse, protected merge, release retry, and pills |
| `Page`, `Settings`, `Notifications`, `Count` | `app.tsx` | Main UI surfaces |
| `RepositorySection`, `useRoutes` | `src/modules/placement/ui/repository-sections.tsx` | Show and edit repository placement plus PR group readiness |
| `prAutomationSchema`, `configSchema` | `src/modules/settings/models/config.ts` | Validate settings and defaults |

## Gotchas

BB manifest name and description are not localized by the SDK; the plugin localizes its own navigation and plugin-list labels through a content script. The PR group readiness pill does not create the group by itself, and changing the group name affects future lookups rather than renaming existing groups.

## Referenced by

- [Architecture](../architecture.md)
