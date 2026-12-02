---
title: Poll schedule
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [schedule, polling, timezone]
sources: [schedule.ts, server.ts, core.ts]
---
# Poll schedule

TL;DR: Repo Pulse computes the next due instant from a zoned schedule and uses BB's durable minute tick to call GitHub only after that instant (`src/modules/schedule/models/schedule.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts`).

## Purpose

Represent daily, twice-daily, disabled, and interval-based polling and decide whether startup needs a catch-up poll (`src/modules/schedule/models/schedule.ts`).

## How it works

1. `scheduleSchema` validates mode, local clock strings, and IANA timezone (`src/modules/schedule/models/schedule.ts`).
2. `nextCheck` returns no time for `off`, interval addition for `frequent`, or scans UTC minute instants for the configured local time(s) (`src/modules/schedule/models/schedule.ts`).
3. Saving config recalculates the next instant (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).
4. A BB cron minute tick compares the current instant with `scheduledAt` and refreshes only when due (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).
5. Startup refreshes only when a project is configured, mode is not off, and last check is absent or older than one day (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

| Mode | Inputs | Next run |
|---|---|---|
| `daily` | `time`, `timeZone` | Next matching local time |
| `twice` | `time`, `secondTime`, `timeZone` | Next of two matching local times |
| `off` | none | `null`; startup poll disabled |
| `frequent` | `intervalMinutes` | Current instant plus interval; schema accepts 5–1440 minutes (`src/modules/schedule/models/schedule.ts`, `src/modules/settings/models/config.ts`) |

Invalid timezone or time fails schema validation; if no matching instant is found in the three-day scan, `nextCheck` throws `invalidSettings` (`src/modules/schedule/models/schedule.ts`).

## Business rules

- Daily defaults are 09:00 Europe/Madrid; the second time defaults to 14:00 (`src/modules/schedule/models/schedule.ts`).
- Local matching handles daylight-saving clock transitions by examining UTC instants (`src/modules/schedule/models/schedule.ts`).
- Startup is due when last check is unparsable or more than 24 hours old (`src/modules/schedule/models/schedule.ts`).

## Public API

| Import | Source | Purpose |
|---|---|---|
| `scheduleSchema`, `nextCheck`, `startupDue` | `src/modules/schedule/models/schedule.ts` | Validate and calculate schedule behavior |

## Gotchas

The SDK cron is server-local; the plugin applies its own timezone due-time check and does not use cron as the schedule itself (`src/modules/dispatch/server/handlers/rpc-handlers.ts`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
