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

TL;DR: Repo Pulse computes the next due instant from a zoned schedule and uses BB's durable minute tick to call GitHub only after that instant (`schedule.ts:24-47`, `server.ts:1102-1112`).

## Purpose

Represent daily, twice-daily, disabled, and interval-based polling and decide whether startup needs a catch-up poll (`schedule.ts:4-20`, `schedule.ts:50-53`).

## How it works

1. `scheduleSchema` validates mode, local clock strings, and IANA timezone (`schedule.ts:3-20`).
2. `nextCheck` returns no time for `off`, interval addition for `frequent`, or scans UTC minute instants for the configured local time(s) (`schedule.ts:24-47`).
3. Saving config recalculates the next instant (`server.ts:1018-1028`).
4. A BB cron minute tick compares the current instant with `scheduledAt` and refreshes only when due (`server.ts:1102-1112`).
5. Startup refreshes only when a project is configured, mode is not off, and last check is absent or older than one day (`server.ts:1114-1125`).

| Mode | Inputs | Next run |
|---|---|---|
| `daily` | `time`, `timeZone` | Next matching local time |
| `twice` | `time`, `secondTime`, `timeZone` | Next of two matching local times |
| `off` | none | `null`; startup poll disabled |
| `frequent` | `intervalMinutes` | Current instant plus interval; schema accepts 5–1440 minutes (`schedule.ts:24-31`, `core.ts:27-29`) |

Invalid timezone or time fails schema validation; if no matching instant is found in the three-day scan, `nextCheck` throws `invalidSettings` (`schedule.ts:3-19`, `schedule.ts:42-47`).

## Business rules

- Daily defaults are 09:00 Europe/Madrid; the second time defaults to 14:00 (`schedule.ts:4-20`).
- Local matching handles daylight-saving clock transitions by examining UTC instants (`schedule.ts:23-46`).
- Startup is due when last check is unparsable or more than 24 hours old (`schedule.ts:50-53`).

## Public API

| Import | Source | Purpose |
|---|---|---|
| `scheduleSchema`, `nextCheck`, `startupDue` | `schedule.ts:4-53` | Validate and calculate schedule behavior |

## Gotchas

The SDK cron is server-local; the plugin applies its own timezone due-time check and does not use cron as the schedule itself (`server.ts:1102-1112`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
