---
title: Settings and interface
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [settings, interface, localization]
sources: [app.tsx, i18n.ts, messages.ts, core.ts, server.ts, repository-sections.tsx, schedule.ts]
  - package.json
---
# Settings and interface

TL;DR: The BB app renders a live item snapshot, filters active/all/bot items, exposes repository and schedule settings, and resolves English or Russian strings through a shared dictionary (`app.tsx:328-360`, `i18n.ts:5-24`).

## Purpose

Give BB users a place to inspect attention items, configure polling and agent options, and launch or decide linked work (`app.tsx:328-360`, `app.tsx:374-392`).

## How it works

1. `usePulse` loads the list RPC and subscribes to `changed` realtime events (`app.tsx:49-59`).
2. `Page` reads config and route data, then derives the visible list from the active/all/bots filter (`app.tsx:328-360`).
3. Settings changes are sent through `save_config`; checkout discovery uses `scan` and section placement uses route RPCs (`app.tsx:94-153`, `app.tsx:119-129`, `repository-sections.tsx:17-35`).
4. UI actions call run, batch, refresh, mark, and decide RPCs; errors are converted to localized text (`app.tsx:342-352`, `app.tsx:374-392`, `app.tsx:559-648`).
5. Locale resolution checks document language, explicit preference, Russifier state, Pokecut language, then visible BB labels; English is the fallback (`i18n.ts:5-24`).

### Settings form

`Settings` initializes editable config, checkout JSON, included/excluded repository text, and a busy flag from its `initial` prop (`app.tsx:94-115`). Saving first fetches the latest config so current bindings survive, then sends the form values through `save_config`; the project id falls back to BB context, repository text is split on whitespace, and checkout text is parsed as JSON (`app.tsx:116-127`). Scan mode performs that save first, calls `scan`, replaces the displayed checkout map, then updates local config and calls `onSaved` (`app.tsx:128-135`). Errors show localized toasts; the `finally` branch clears busy state (`app.tsx:136-140`).

The form branches on schedule mode: daily/twice show a time, twice adds a second time, off hides timezone, and frequent shows the interval field (`app.tsx:170-252`). It also edits repository lists, checkout mapping, automatic and marketplace switches, and the prompt contract (`app.tsx:254-298`). Invalid JSON, schema validation, or RPC errors enter the toast path and do not call `onSaved` (`app.tsx:116-140`).

### Host chrome localization

`mountChromeLocalization` builds exact English/Russian pairs for plugin title and description; on the plugin settings URL it adds token-related labels (`i18n.ts:95-118`). A scheduled microtask resolves the current dictionary, walks text nodes outside Repo Pulse content and excluded elements, and translates exact matching text and selected attributes (`i18n.ts:103-151`). A `MutationObserver` watches body changes and a locale observer triggers resynchronization; the returned cleanup marks the callback disposed and disconnects both observers (`i18n.ts:154-168`). The translator leaves unmatched text unchanged (`i18n.ts:119-124`); it does not translate other plugins or GitHub content (`i18n.ts:95`).

| Mode | Input | Result |
|---|---|---|
| Active filter | default filter | Actionable items and active workflow items (`app.tsx:332-359`) |
| All filter | user selection | Every snapshot item (`app.tsx:354-360`) |
| Bots filter | user selection | Non-CI items classified by bot flag/author (`app.tsx:354-360`) |
| English | no Russian locale signal | English dictionary (`i18n.ts:12-24`) |
| Russian | language, preference, Pokecut marker, or Russifier label signal | Russian dictionary (`i18n.ts:12-23`) |
| RPC failure | rejected app call | Localized error shown in app (`app.tsx:342-352`, `i18n.ts:76-95`) |

## Business rules

- UI filters do not mutate the stored item collection (`app.tsx:354-360`).
- `strings()` selects the Russian dictionary only when locale resolution returns `ru`, otherwise it returns English; the EN and RU dictionaries are imported by the locale module (`i18n.ts:1-3`, `i18n.ts:47-48`, `messages.ts:1-60`, `messages.ts:147-206`).
- The settings schema restricts permission modes, schedule values, repository patterns, and prompt size (`core.ts:5-32`, `schedule.ts:4-20`).

## Public API

| Import or operation | Source | Purpose |
|---|---|---|
| `useStrings`, `strings`, `errorText`, `detectLocale` | `i18n.ts:25-95` | Resolve locale and user messages |
| `Page`, `Settings`, `Notifications`, `Count` | `app.tsx:61-153`, `app.tsx:328-387` | Main UI surfaces |
| `RepositorySection`, `useRoutes` | `repository-sections.tsx:17-96` | Show and edit repository placement |

## Gotchas

BB manifest name and description are not localized by the SDK; the plugin localizes its own navigation and plugin-list labels through a content script (`package.json:9-17`, `i18n.ts:96-155`).
