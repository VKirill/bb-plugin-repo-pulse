# Repo Pulse

Repo Pulse is a BB plugin that monitors GitHub issues, pull requests, reviews, checks, and marketplace pull requests across configured repositories. It groups actionable activity by repository, tracks linked BB agent threads, and runs a simple, low-LLM PR-to-release pipeline under explicit owner safeguards.

## What it does

- **Scheduled GitHub polling with ETag caching.** Polls GitHub on a single configured schedule (e.g. every 2 hours via `intervalMinutes` or daily/twice-daily) using conditional `If-None-Match` (`304 Not Modified`) requests. Between scheduled checks, only PRs already in progress with pending GitHub checks are polled (every 5 minutes, up to 30 minutes; zero GitHub requests otherwise). GitHub credentials come from the plugin secret setting or `bb env-catalog` (`GH_TOKEN`), with per-resource rate-limit tracking and bounded job-log downloads.
- **Places PR work in native `<plugin> -> PR` groups.** For each repository section, Repo Pulse reuses or creates the configured PR child group through the `project-folders` plugin (`group_create`) and places PR root threads there (`thread_place`). Child and grandchild subthreads are placed recursively when BB emits `thread.created`, using stored parent lineage.
- **Screens PRs with zero LLM calls.** Draft PRs, merge conflicts, and failing external checks receive at most one concise, deterministic English GitHub comment per `headSha` directly from server code—no model thread is spawned until the PR is ready for review.
- **Runs up to 3 parallel AI Factory reviews.** Passing PRs (or repos with zero CI checks when `reviewWhenNoChecks` is enabled) run `/aif-review` and `/aif-security-checklist` with up to 3 reviews in parallel across repositories. Re-reviews converge with tracked `[id]` findings (`closure_first`) and cap at `maxReviewRounds` (default 3). An emergency daily model-run fuse (`dailyModelRunsLimit`, default 20/day) prevents runaway spend and can be extended for the day from the UI.
- **Waits for the author first, then hands off to a gated fixer.** After requested changes or screening feedback, Repo Pulse gives the author time to respond, posts one non-LLM reminder after `authorReminderHours` (default 24h), and dispatches the fixer agent (`maintainerTakeover`, max `maxTakeoverRounds = 2`) on owner PRs, explicit author request (`@repo-pulse takeover`), timeout (`authorTakeoverHours`, default 48h), review round limit, or a single minor code finding after 2 rounds. The reviewer independently verifies fixer commits before merge.
- **Merges deterministically in server code.** Once a PR has `approve_auto` on the unchanged `headSha`, zero open findings, passing non-draft non-conflicted checks, and no unapproved external protected paths, Repo Pulse dismisses stale owner reviews, approves non-owner PRs, and squash-merges pinned to `headSha` directly via the GitHub API—no merge LLM agent, no lane tiers, and no arbitrary line-count cap. External PRs touching `protectedPaths` pause for one-click owner approval (`Approve merge`) on that exact commit.
- **Publishes an immediate scripted worktree release.** Right after merge, a host-side release script runs in an isolated temporary git worktree: bumps SemVer (`patch` or `minor` for `feat`), prepends `CHANGELOG.md`, runs local typecheck/test/build, runs **pre-tag 3-OS `test-bench`** across Linux, macOS, and Windows (when `runTestBenchBeforeMerge` is enabled), fast-forwards the default branch, pushes the tag, creates the GitHub Release, updates the live BB hub plugin, and posts a thank-you comment on every included PR. Any release failure surfaces a per-repository **Retry release** («Повторить выпуск») button and `bb repo-pulse retry-release <owner/repo>` CLI command.
- **Ships a reusable 3-OS GitHub Actions workflow.** Public BB plugin repositories can call `VKirill/bb-plugin-repo-pulse/.github/workflows/plugin-ci.yml@main` from a 6-line `.github/workflows/ci.yml` to run `typecheck`, `npm test`, and pinned `bb plugin build .` across Ubuntu, Windows, and macOS.
- **Keeps the owner in control.** Manual analysis-first dispatch remains available for issues and PRs, issue autopilot handles safe issue triage/fixes, and all prompts treat GitHub content as untrusted data.

The implementation follows the Structured Modules (Technical Layer) architecture under `src/` with thin BB runtime entries (`server.ts`, `app.tsx`, `host.ts`) and no root legacy shims.

## Quick start

```sh
npm install
npm run typecheck
npm test
npm run build
```

Install it through BB's plugin manager and configure GitHub access, repository checkouts, and a project. See [Deployment](docs/deployment.md) for the setup path and [Overview](docs/overview.md) for the product map.

## Documentation

- [Architecture](docs/architecture.md)
- [Features](docs/features/)
- [API](docs/api.md)
- [Data model](docs/data-model.md)
- [Gotchas](docs/gotchas.md)
