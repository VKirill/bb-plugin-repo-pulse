---
title: Settings and interface
type: component
created: 2026-10-18
updated: 2026-12-02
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

TL;DR: The BB app renders a live item snapshot, filters active/all/bot items, exposes repository, schedule, and PR automation settings, shows PR group readiness, and resolves English or Russian strings through a shared dictionary.

## Purpose

Give BB users a place to inspect attention items, configure polling and agent options, control the automated PR lifecycle, and launch or decide linked work.

## How it works

1. `usePulse` loads the list RPC and subscribes to `changed` realtime events.
2. `Page` reads config and route data, then derives the visible list from the active/all/bots filter.
3. Settings changes are sent through `save_config`; checkout discovery uses `scan` and section placement uses route RPCs.
4. UI actions call run, batch, refresh, mark, and decide RPCs; errors are converted to localized text.
5. Locale resolution checks document language, explicit preference, Russifier state, Pokecut language, then visible BB labels; English is the fallback.

## Settings form

`Settings` initializes editable config, checkout JSON, included/excluded repository text, trusted-author text, protected-path text, and a busy flag from its `initial` prop. Saving first fetches the latest config so current bindings survive, then sends the form values through `save_config`; the project id falls back to BB context, repository text is split on whitespace, checkout text is parsed as JSON, trusted authors are split on whitespace, and protected paths are split by line.

Scan mode performs the same save first, calls `scan`, replaces the displayed checkout map, then updates local config and calls `onSaved`. Invalid JSON, schema validation, or RPC errors enter the toast path and do not call `onSaved`.

The form branches on schedule mode: daily/twice show a time, twice adds a second time, off hides timezone, and frequent shows the interval field. It also edits repository lists, checkout mapping, automatic and marketplace switches, the prompt contract, and PR automation.

## PR automation settings

The `prAutomation` object is validated by `prAutomationSchema`. The UI exposes these controls in the “PR automation” / «Автоматизация запросов на слияние» section:

| Field | Default | UI control | Effect |
| --- | --- | --- | --- |
| `enabled` | `true` | Switch | Enables PR metadata enrichment, PR-group dispatch, failure feedback, review, and merge automation. When off, automation gates fail closed. |
| `prGroupName` | `PR` | Text input, 1-120 chars | Name of the child group inside each repository section. Lookup is trimmed and case-insensitive but must match exactly after normalization. |
| `autoReviewOnGreen` | `true` | Switch | Allows a passing PR head to enter the AI Factory review stage once per `headSha`. |
| `autoFeedbackOnFailure` | `true` | Switch | Allows a failing PR head to enter the bounded failure-feedback stage once per `headSha`. |
| `autoMergeGreenLane` | `true` | Switch | Allows a fully clean Green-Lane evaluation to continue to the merge stage. When off, even approved PRs become Yellow Lane. |
| `runTestBenchBeforeMerge` | `true` | Switch | Requires the Green-Lane merge prompt to run `test-bench <repository-url> <headSha> --json` across Linux, macOS, and Windows before merging. |
| `trustedAuthors` | `[]` | One GitHub login per line/whitespace | Additional authors trusted for Green Lane. The configured owner is always trusted; comparisons are case-insensitive. |
| `autoFixMainFailures` | `true` | Switch | When the latest default-branch run of an active plugin fails, dispatch one agent per failing commit that fixes the root cause on a `repo-pulse/fix-main-<sha7>` branch and opens a separate PR (never pushes to the default branch). |
| `maintainerTakeover` | `true` | Switch | Instead of sending review findings or failing checks back to the author, or stopping a clean external/large PR for the owner, a maintainer agent finishes the PR itself: fixes blockers on top of the author's commits, verifies on three systems, merges the verified head and releases. `needs_owner` (scope/product/security decisions) still goes to the owner. |
| `autoIssues` | `true` | Switch | Issue autopilot: new issues and their comments go to an agent pre-authorized to close already-fixed ones, answer questions, or fix bugs through a verified `Fixes #N` PR, merge, release and close. Product/scope/security decisions stay with the owner as `awaiting_decision`. |
| `maxReviewRounds` | `3` | Number input, 1-20 | Automated review rounds per PR; the last round cannot request changes publicly, and after the limit a new commit waits for the owner (`reviewRoundLimit`). |
| `maxAutoMergeChangedLines` | `300` | Number input, 1-10000 | Maximum added plus deleted lines eligible for auto-merge. Empty diffs and larger diffs are Yellow Lane. |
| `protectedPaths` | `.github/workflows/`, `package.json`, `package-lock.json`, `.npmrc`, `.env` | One path per line | Exact files or directory prefixes that require owner approval. Built-in sensitive names (`.env*`, `secret`, `credential`, `.pem`, `.key`) are protected even when not listed. |

The schema also contains `requiredChecks`, defaulting to `ubuntu`, `windows`, and `macos`; it drives required-check summarization but currently has no separate settings control.

## PR group readiness indicator

Each repository row uses the `routes` RPC. When the repository route is ready, `RepositorySection` displays a localized pill next to the section label:

- Existing group: English `PR group: {name}`; Russian `Группа для запросов на слияние: {name}`.
- Missing group: English `PR group will be created: {name}`; Russian `Группа для запросов на слияние будет создана: {name}`.

The indicator uses `prGroupId` when the server supplies it, otherwise it looks for a same-parent group with the configured name. It is a readiness/placement hint; creation remains lazy and happens when a PR thread needs the group.

## PR status pills

Open PR rows can show three independent pill families in addition to kind and workflow status. All pills are localized in English and Russian.

| Pill family | Values | English label | Russian label |
| --- | --- | --- | --- |
| PR checks | `passing` | Checks passing | Проверки зелёные |
| PR checks | `failing` | Checks failing | Проверки красные |
| PR checks | `pending` | Checks pending | Проверки идут |
| Risk lane | `green_lane` | Green lane | Зелёный коридор |
| Risk lane | `yellow_lane` | Owner approval | Нужно одобрение |
| Review verdict | `approve_auto` | Review: approved | Ревью: одобрено |
| Review verdict | `request_changes` | Review: changes requested | Ревью: нужны правки |
| Review verdict | `needs_owner` | Review: needs owner | Ревью: нужен владелец |

The check pill reflects the latest summarized head-check state. The lane and verdict pills appear only after the automated review stage has recorded them for the current head; item merging preserves them only while the head SHA is unchanged.

## Host chrome localization

`mountChromeLocalization` builds exact English/Russian pairs for the plugin title and description; on the plugin settings URL it adds token-related labels. A scheduled microtask resolves the current dictionary, walks text nodes outside Repo Pulse content and excluded elements, and translates exact matching text and selected attributes. A `MutationObserver` watches body changes and a locale observer triggers resynchronization; the returned cleanup marks the callback disposed and disconnects both observers. The translator leaves unmatched text unchanged and does not translate other plugins or GitHub content.

| Mode | Input | Result |
|---|---|---|
| Active filter | default filter | Actionable items and active workflow items |
| All filter | user selection | Every snapshot item |
| Bots filter | user selection | Non-CI items classified by bot flag/author |
| English | no Russian locale signal | English dictionary |
| Russian | language, preference, Pokecut marker, or Russifier label signal | Russian dictionary |
| RPC failure | rejected app call | Localized error shown in app |

## Business rules

- UI filters do not mutate the stored item collection.
- `strings()` selects the Russian dictionary only when locale resolution returns `ru`, otherwise it returns English.
- The settings schema restricts permission modes, schedule values, repository patterns, prompt size, PR automation bounds, trusted-author count, and protected-path count.
- GitHub token input remains a BB plugin secret setting; documentation and UI text reference only the Env Catalog secret name `GH_TOKEN` for the fallback.

## Public API

| Import or operation | Source | Purpose |
|---|---|---|
| `useStrings`, `strings`, `errorText`, `detectLocale` | `src/shared/i18n.ts` | Resolve locale and user messages |
| `en`, `ru` dictionaries | `src/shared/messages.ts` | English/Russian labels, including PR automation and pills |
| `Page`, `Settings`, `Notifications`, `Count` | `app.tsx` | Main UI surfaces |
| `RepositorySection`, `useRoutes` | `src/modules/placement/ui/repository-sections.tsx` | Show and edit repository placement plus PR group readiness |
| `prAutomationSchema`, `configSchema` | `src/modules/settings/models/config.ts` | Validate settings and defaults |

## Gotchas

BB manifest name and description are not localized by the SDK; the plugin localizes its own navigation and plugin-list labels through a content script. The PR group readiness pill does not create the group by itself, and changing the group name affects future lookups rather than renaming existing groups.

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
