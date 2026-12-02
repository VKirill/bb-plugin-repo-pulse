---
title: Repository checkout and section placement
type: component
created: 2026-10-18
updated: 2026-12-02
status: active
confidence: high
tags: [checkouts, project-folders, routing, pr-groups]
sources:
  - host.ts
  - src/modules/placement/host/checkout-handlers.ts
  - src/modules/placement/models/route.ts
  - src/modules/placement/server/repositories/project-folders-client.ts
  - src/modules/placement/server/services/placement-service.ts
  - src/modules/placement/ui/repository-sections.tsx
  - src/modules/dispatch/server/services/dispatch-service.ts
---
# Repository checkout and section placement

TL;DR: Repo Pulse maps GitHub repositories to exact local checkout paths and BB Project Folders sections, then uses that route to place linked agent threads. PR and marketplace work can additionally use a native `<plugin> -> PR` child group; root threads, child subthreads, and grandchildren are placed there through lineage tracking.

## Purpose

Validate local checkout identity, resolve its exact BB project folder before dispatch, and keep all PR automation threads together in the repository's configured PR group.

## Checkout and repository-section routing

1. The host `scan` reads immediate child directories under the configured root and asks Git for each origin URL.
2. `inspect` resolves the path, checks it is the Git top-level directory, and compares the origin repository identity.
3. Server scan merges discovered checkouts with configured checkout overrides.
4. The server loads sections from Project Folders and resolves a section by normalized exact path and exact host.
5. Manual binding is validated against an existing folder and same host, then stored in config.

| Route state | Condition | Dispatch |
|---|---|---|
| `ready` | Checkout and matching folder resolved | Use folder/project id |
| `configureCheckout` | Checkout path or host id missing | Block dispatch |
| `sectionMissing` | No exact automatic folder match | Block until section exists or binding is chosen |
| `bindingInvalid` | Saved folder binding no longer resolves | Block until binding repaired |

Inspection fails as `checkoutInvalid`; oversized scan roots fail, while non-Git or non-GitHub children are skipped. Missing Project Folders RPC fails with `foldersUnavailable`.

### Moved checkout self-healing and offline-host tolerance

- Every check rescans the scan root; a freshly found path replaces the saved path of the same repository, so a moved checkout heals itself. Paths set by hand outside the scanned folder stay.
- With known checkouts, an offline host does not fail the whole check; polling continues with the saved checkout map.

## `<plugin> -> PR` groups

The repository section represents the plugin checkout in Project Folders. When PR automation is enabled and a PR or marketplace item is dispatched, Repo Pulse targets a child group inside that section instead of mixing PR threads directly into the section. The default group name is `PR`; `prAutomation.prGroupName` can change it.

`ensurePrGroup` uses the `project-folders` integration as follows:

1. `sections_list` supplies the current folder/group rows.
2. `findPrGroup` reuses an existing group only when it has kind `group`, the repository section as its exact parent, and the configured name after trim/case-insensitive comparison.
3. If no such group exists, `group_create` creates it with the route's `projectId`, repository section `folderId`, `hostId`, and configured name.
4. `thread_place` moves the spawned or continued PR thread into that group.

The route snapshot exposes `prGroupId`, and the repository-section UI shows either that the PR group exists or that it will be created automatically. Group creation is lazy: it happens when a PR thread or automation phase needs it, not for every configured repository at startup.

## Thread placement and recursive lineage

For a PR-group thread, successful `thread_place` stores a lineage record in BB KV:

```text
pr-thread:<threadId> -> {
  projectId,
  folderId,   # repository section id
  prGroupId,  # PR child group id
  repo
}
```

The server listens to BB `thread.created`. When the new thread has a `parentThreadId` whose lineage record exists, Repo Pulse places the child into the same `prGroupId` and writes the child's own `pr-thread:<threadId>` record. Because the child now carries the same lineage, grandchildren are placed recursively as well. Threads without a tracked parent are ignored.

Root-thread placement is strict: if `thread_place` fails for a newly spawned analysis or automation thread, Repo Pulse stops that thread and reports `placementFailed`. Subthread placement is best-effort: a failure is logged and does not stop the child thread, because the child was created by the agent rather than by the plugin's launch path.

## Business rules

- Manual checkout binding takes precedence over auto-discovered checkout.
- Automatic matching requires folder kind, exact host, and normalized exact path; it prefers the configured project, then the shallower canonical path.
- A manual folder must match id, project, host, and folder kind.
- The host scan examines direct child directories, skips dot directories, and caps root entries at 1000.
- PR groups are matched only below the exact repository folder; similarly named groups below other parents are ignored.
- A valid checkout without an exact registered project folder still blocks agent launch.

## Public API

| Operation | Source | Purpose |
|---|---|---|
| Host `inspect`, `scan` | `src/contracts/host.ts`, `src/modules/placement/host/checkout-handlers.ts` | Checkout validation and discovery |
| `resolveRoute`, `sectionLabel`, `findPrGroup` | `src/modules/placement/models/route.ts` | Match path to section and locate PR group |
| `sections_list`, `create`, `group_create`, `thread_place` client | `src/modules/placement/server/repositories/project-folders-client.ts` | Project Folders integration |
| `ensurePrGroup`, `placeAndTrackThread`, `placeSubthreadIfTracked` | `src/modules/placement/server/services/placement-service.ts` | PR group and lineage lifecycle |
| `routes`, `bind_section`, `create_section` RPC | `src/contracts/rpc.ts`, `src/modules/dispatch/server/handlers/rpc-handlers.ts` | Read or change repository placement |

## Gotchas

- Checkout scanning does not recurse into nested directories.
- Changing `prAutomation.prGroupName` makes future lookups use the new name; an old group with a different name is not renamed or adopted.
- PR lineage is keyed by BB thread id. If KV lineage is removed, future unrelated-looking subthreads are not adopted, even if their parent is already inside the PR group visually.
- A host that is offline can preserve polling with known checkouts, but launch still needs a successful host `inspect` before dispatch.

<!-- lane-pilot:backlinks -->
## Referenced by

- [Architecture](../architecture.md)
