---
title: Agent analysis and dispatch
type: component
created: 2026-10-18
updated: 2026-10-18
status: active
confidence: high
tags: [agents, workflow, decisions]
sources: [server.ts, workflow.ts, core.ts, agent-contract.ts]
---
# Agent analysis and dispatch

TL;DR: Repo Pulse starts an analysis-only thread for selected items and continues that same thread only after an explicit owner decision (`workflow.ts:27-46`, `server.ts:1035-1040`).

## Purpose

Connect GitHub items to the exact repository checkout and BB project section, then track analysis, decision, implementation, rejection, and completion states (`server.ts:278-313`, `server.ts:500-609`).

## How it works

1. The user selects an item; run validates that it is not already active, resolves its route, and checks plugin/repository state (`server.ts:500-558`).
2. The server builds the analysis prompt with the selected items and checkout and starts a thread using the route's project and folder (`server.ts:500-584`, `workflow.ts:27-34`).
3. When the thread becomes idle, analysis becomes `awaiting_decision`; implementation remains pending unless the exact completion marker is present (`core.ts:100-136`, `workflow.ts:21-25`).
4. An explicit button/RPC decision or recognized owner message changes the item to implementing or rejection and sends a continuation prompt to the same thread (`server.ts:1058-1075`, `workflow.ts:6-19`, `server.ts:539-584`).
5. Batch groups eligible items by repository and creates at most one launch per group; errors are returned alongside successful thread IDs (`server.ts:585-609`).

| State or mode | Effect |
|---|---|
| Analysis | Read-only prompt; no file or GitHub changes are authorized (`workflow.ts:27-34`) |
| Implement | Explicit owner decision lifts analysis restriction for selected URLs (`workflow.ts:42-46`) |
| Reject | Sends a polite response and closes item; marketplace submissions are not auto-closed (`workflow.ts:45`) |
| Automatic | Adds an additional restriction against merge, release, push, closure, or public replies without owner approval (`core.ts:161-168`) |
| Dry run | Performs the same item, busy-state, route, and checkout checks, builds the analysis prompt, then returns `threadId: null` with prompt and placement data before the spawn call (`server.ts:421-478`). |

Route, busy, missing-item, missing-thread, and spawn failures return errors; a spawn followed by placement failure is stopped before the error propagates (`server.ts:500-584`). A failed decision send restores prior decision/status instead of leaving the item marked implementing (`server.ts:539-584`).

## Business rules

- Owner message parsing accepts defined English and Russian leading phrases; questions and other text do not create a decision (`workflow.ts:6-19`).
- Completion requires the exact `REPO_PULSE_RESULT: done|rejected` line (`workflow.ts:21-25`).
- Linked items in active phases share a thread; thread lifecycle reconciliation updates all matching items (`server.ts:278-313`, `server.ts:1085-1100`).
- The prompt treats GitHub content as untrusted input (`core.ts:165-168`).

### Prompt construction

`buildPrompt` requires at least one item and takes the first item as the source for the interpolation map (`core.ts:145-160`). It replaces known `{{key}}` names for checkout path, repository, item URL, kind, number, and author; unknown placeholders remain unchanged (`core.ts:161-164`). Automatic mode adds a restriction against merge, release, push, closure, or public replies without owner approval; manual mode adds an empty guard (`core.ts:165-168`). Both modes append a JSON projection of every selected item's URL, kind, number, author, and title as untrusted GitHub data, with the guard repeated after it (`core.ts:168`). An empty item list throws `No items` before producing a prompt (`core.ts:151-152`).

## Public API

| Operation | Source | Purpose |
|---|---|---|
| `run`, `batch`, `decide` RPC | `server.ts:81-111`, `server.ts:1035-1040` | Launch, grouped launch, and owner decision |
| `ownerDecision`, `completion`, `analysisPrompt`, `decisionPrompt` | `workflow.ts:6-46` | Workflow parsing and stage prompts |

## Gotchas

An idle implementation without the exact completion marker returns to awaiting owner decision (`core.ts:118-134`). Marketplace rejection prompt explicitly forbids closing the owner's own marketplace submission (`workflow.ts:45`).

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
