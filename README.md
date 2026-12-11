# Repo Pulse

Repo Pulse is a BB plugin that monitors GitHub issues, pull requests, reviews, checks, and marketplace pull requests across configured repositories. It groups actionable activity by repository, tracks linked BB agent threads, supports scheduled or manual checks, and can run an automated pull-request lifecycle under explicit owner-controlled policy.

## What it does

- **Polls GitHub safely** with ETag caching, per-resource rate-limit tracking, bounded job-log downloads, and credentials from the plugin secret setting or `bb env-catalog` (`GH_TOKEN`).
- **Places PR work in native `<plugin> -> PR` groups.** For a repository section, Repo Pulse reuses or creates the configured PR child group through the `project-folders` plugin (`group_create`) and places PR root threads there (`thread_place`). Child and grandchild subthreads are placed recursively when BB emits `thread.created`, using stored parent lineage.
- **Automates the PR lifecycle with AI Factory skills.** Failing PR checks trigger bounded, redacted failure-log excerpts and a constrained agent stage that posts at most one concise English feedback comment per PR `headSha`; the default required three-OS set is Ubuntu, Windows, and macOS. Passing checks (or repos with zero CI checks when `reviewWhenNoChecks` is enabled) trigger an AI Factory review (`/aif-review` plus `/aif-security-checklist`). All automated and Stage-2 prompts wire the repository's AI Factory skill cycle (`/aif-fix` or `/aif-plan` → `/aif-implement` → `/aif-verify` → `/aif-commit`), strip the shipped Stage-1 analysis-only preamble while preserving custom contracts, and pair standalone `REPO_PULSE_VERDICT:` / `REPO_PULSE_RESULT:` markers cleanly before trailing fenced `aif-gate-result` JSON blocks. Re-reviews are incremental and converge: only blocking defects introduced by the PR may request changes, and after `maxReviewRounds` (default 3) the owner decides instead of another round.
- **Finishes PRs as the maintainer.** With `maintainerTakeover` (default on), review findings and failing checks are fixed by a maintainer agent in an isolated temporary worktree on top of the author's commits instead of being sent back; it verifies on three systems with fork-safe `test-bench` resolution, merges the verified head and releases. Only scope/product/security decisions (`needs_owner`) and blocked takeovers wait for the owner.
- **Repairs a broken default branch.** With `autoFixMainFailures`, a failing default-branch run of an active plugin dispatches one agent that fixes the root cause on a separate `repo-pulse/fix-main-*` branch and opens a PR, which then flows through the normal review, merge and release pipeline.
- **Merges only verified Green-Lane PRs.** A deterministic risk policy separates Green Lane from Yellow Lane. Green-Lane approval verifies the PR `headSha` has not changed since review start, checks tracked tree cleanliness (`git status --porcelain --untracked-files=no`), continues the same thread into fork-safe `test-bench --json` three-OS verification (distinguishing infrastructure blockers from PR code defects), and merges with `gh pr merge --squash --auto --match-head-commit <headSha>`; any risky, external, protected-path, oversized, draft, failing, no-CI (`none`), head-changed (`headShaChanged`), or uncertain PR stops in Yellow Lane as `awaiting_decision` for the owner.
- **Ships a reusable 3-OS GitHub Actions workflow.** Public BB plugin repositories can call `VKirill/bb-plugin-repo-pulse/.github/workflows/plugin-ci.yml@main` from a 6-line `.github/workflows/ci.yml` to run `typecheck`, `npm test`, and pinned `bb plugin build .` across Ubuntu, Windows, and macOS.
- **Keeps the owner in control.** Manual analysis remains available for issues and PRs; implementation or rejection continues only after an explicit owner decision, and automatic prompts treat GitHub content as untrusted data.

The implementation follows the Structured Modules (Technical Layer) architecture under `src/`, with thin BB runtime entries and backward-compatible root re-export shims.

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
