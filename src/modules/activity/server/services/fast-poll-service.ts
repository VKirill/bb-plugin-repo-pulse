import { summarizePrChecks } from "../../../checks/index";
import { decideNextPrAction } from "../../../policy/index";
import { activePhase } from "../../../review/index";
import type { Config } from "../../../settings/index";
import { githubItem, mergeItem, type Item } from "../../models/item";
import { Github } from "../repositories/github-client";
import type { ItemRepository } from "../repositories/item-repository";
import type { PollLogger } from "./poll-service";

export type FastPollResult = {
  skipped?: boolean;
  repos: number;
  cacheHits304: number;
  changedPrs: number;
  pendingChecksChecked: number;
  durationMs: number;
};

export type FastPollServiceDependencies = {
  items: Map<string, Item>;
  archivedRepos: ReadonlySet<string>;
  repository: ItemRepository;
  getConfig: () => Config;
  resolveGithubToken: () => Promise<string | undefined>;
  isWatching?: (repo: string) => boolean;
  commitUpdate: (fn: () => Promise<void>) => Promise<void>;
  onChanges?: () => Promise<void>;
  fetcher?: typeof fetch;
  lifecycleSignal?: AbortSignal;
  logger?: PollLogger;
};

const FAST_POLL_CONCURRENCY = 6;

const errorMessage = (error: unknown, fallback = "fastPollFailed") =>
  error instanceof Error ? error.message : fallback;

export function createFastPollService(deps: FastPollServiceDependencies) {
  let inFlight = false;

  async function fastPoll(
    serviceSignal?: AbortSignal,
  ): Promise<FastPollResult> {
    if (inFlight) {
      return {
        skipped: true,
        repos: 0,
        cacheHits304: 0,
        changedPrs: 0,
        pendingChecksChecked: 0,
        durationMs: 0,
      };
    }

    const started = Date.now();
    inFlight = true;
    try {
      const config = deps.getConfig();
      if (!config.prAutomation.enabled) {
        return {
          skipped: true,
          repos: 0,
          cacheHits304: 0,
          changedPrs: 0,
          pendingChecksChecked: 0,
          durationMs: Date.now() - started,
        };
      }

      const pollSignal = AbortSignal.any([
        ...(deps.lifecycleSignal ? [deps.lifecycleSignal] : []),
        ...(serviceSignal ? [serviceSignal] : []),
      ]);
      pollSignal.throwIfAborted();

      const ownerPrefix = `${config.owner.trim().toLowerCase()}/`;
      const candidateRepos =
        config.repositories.length > 0
          ? config.repositories
          : Object.keys(config.checkouts).filter((repo) =>
              repo.toLowerCase().startsWith(ownerPrefix),
            );
      const seenRepos = new Set<string>();
      const watchedRepos: string[] = [];
      for (const repo of candidateRepos) {
        const key = repo.toLowerCase();
        if (seenRepos.has(key)) continue;
        seenRepos.add(key);
        const excluded = config.excludedRepositories.some(
          (entry) => entry.toLowerCase() === key,
        );
        if (excluded || deps.archivedRepos.has(key)) continue;
        if (deps.isWatching && !deps.isWatching(repo)) continue;
        watchedRepos.push(repo);
      }

      if (watchedRepos.length === 0) {
        const durationMs = Date.now() - started;
        deps.logger?.info?.(
          `[fast-poll] Fast poll finished: repos=0, cacheHits304=0, changedPrs=0, pendingChecksChecked=0, durationMs=${durationMs}`,
        );
        return {
          repos: 0,
          cacheHits304: 0,
          changedPrs: 0,
          pendingChecksChecked: 0,
          durationMs,
        };
      }

      const budget = await deps.repository.loadAnonymousBudget();
      const credential = await deps.resolveGithubToken();
      const storedLimits = await deps.repository.loadRateLimits(credential);
      const api = new Github(
        credential,
        {
          get: (key) => deps.repository.getCache(key),
          set: (key, value) => deps.repository.setCache(key, value),
        },
        deps.fetcher ?? fetch,
        budget,
        pollSignal,
        storedLimits,
      );

      let cacheHits304 = 0;
      let changedPrs = 0;
      let pendingChecksChecked = 0;
      const refreshedPrIds = new Set<string>();
      const pendingUpdates: Item[] = [];
      let triggerAutomation = false;
      const watchedRepoSet = new Set(watchedRepos.map((r) => r.toLowerCase()));

      async function fetchChecksState(repo: string, headSha: string) {
        const checkRuns = await api.checkRuns(repo, headSha);
        const commitStatus = await api.commitStatus(repo, headSha);
        const summary = summarizePrChecks(
          headSha,
          checkRuns,
          commitStatus,
          config.prAutomation.requiredChecks,
        );
        let checksAwaitingApproval = false;
        if (summary.state === "none" || summary.state === "pending") {
          try {
            const runs = await api.get(
              `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
            );
            checksAwaitingApproval = (runs?.workflow_runs ?? []).some(
              (run: any) => run?.conclusion === "action_required",
            );
          } catch {
            checksAwaitingApproval = false;
          }
        }
        return {
          state: summary.state,
          failedCheckNames: summary.failedChecks.map((check) => check.name),
          checksAwaitingApproval,
        };
      }

      const pollOneRepo = async (repo: string) => {
        if (pollSignal.aborted) return;
        try {
          const res = await api.getConditional(
            `/repos/${repo}/pulls?state=open&sort=updated&direction=desc&per_page=30`,
          );
          if (res.notModified) {
            cacheHits304++;
            return;
          }
          const rows = Array.isArray(res.data) ? res.data : [];
          const existingByNumber = new Map<number, Item>();
          for (const item of deps.items.values()) {
            if (
              item.kind === "pr" &&
              item.sourceRepo !== "get-bb/marketplace" &&
              item.repo.toLowerCase() === repo.toLowerCase()
            ) {
              existingByNumber.set(item.number, item);
            }
          }

          for (const row of rows) {
            if (pollSignal.aborted) break;
            if (!row || typeof row.number !== "number") continue;
            const existing = existingByNumber.get(row.number);
            const rowHeadSha =
              typeof row?.head?.sha === "string" && row.head.sha
                ? row.head.sha
                : undefined;
            const rowUpdated = row.updated_at ?? row.created_at ?? "";
            const rowDraft = row.draft === true;
            const isChanged =
              !existing ||
              existing.closed ||
              (!!rowHeadSha && existing.headSha !== rowHeadSha) ||
              existing.updated !== rowUpdated ||
              Boolean(existing.isDraft) !== rowDraft;
            if (!isChanged) continue;

            try {
              const pull = await api.get(`/repos/${repo}/pulls/${row.number}`);
              const headSha =
                typeof pull?.head?.sha === "string" && pull.head.sha
                  ? pull.head.sha
                  : rowHeadSha;
              const baseItem = githubItem(repo, "pr", row);
              let itemId = existing?.id ?? baseItem.id;
              if (!existing) {
                try {
                  const issue = await api.get(
                    `/repos/${repo}/issues/${row.number}`,
                  );
                  if (typeof issue?.id === "number")
                    itemId = `${repo}:pr:${issue.id}`;
                } catch {}
              }
              const incoming: Item = {
                ...baseItem,
                id: itemId,
                isDraft: pull?.draft === true,
                ...(headSha ? { headSha } : {}),
                ...(typeof pull?.mergeable === "boolean" ||
                pull?.mergeable === null
                  ? { mergeable: pull.mergeable }
                  : {}),
                ...(typeof pull?.mergeable_state === "string" &&
                pull.mergeable_state
                  ? { mergeableState: pull.mergeable_state }
                  : {}),
              };

              if (headSha) {
                try {
                  const checks = await fetchChecksState(repo, headSha);
                  incoming.prChecksState = checks.state;
                  incoming.failedCheckNames = checks.failedCheckNames;
                  incoming.checksAwaitingApproval =
                    checks.checksAwaitingApproval;
                  incoming.fingerprint = JSON.stringify([
                    incoming.fingerprint,
                    headSha,
                    checks.state,
                    ...(checks.checksAwaitingApproval ? ["approval"] : []),
                  ]);
                } catch (error) {
                  deps.logger?.warn?.(
                    `[fast-poll] PR checks fetch failed: ${repo} #${row.number} reason=${errorMessage(error)}`,
                  );
                }
              }

              try {
                const files = await api.pullFiles(repo, row.number);
                incoming.prFiles = files
                  .map((file) => file.filename)
                  .filter(
                    (filename): filename is string =>
                      typeof filename === "string",
                  );
                incoming.prChangedLines = files.reduce((total, file) => {
                  if (
                    typeof file.additions === "number" ||
                    typeof file.deletions === "number"
                  )
                    return (
                      total + (file.additions ?? 0) + (file.deletions ?? 0)
                    );
                  return total + (file.changes ?? 0);
                }, 0);
              } catch (error) {
                deps.logger?.warn?.(
                  `[fast-poll] PR files fetch failed: ${repo} #${row.number} reason=${errorMessage(error)}`,
                );
              }

              try {
                const reviews = await api.pages(
                  `/repos/${repo}/pulls/${row.number}/reviews`,
                );
                incoming.reviewRounds = reviews.filter(
                  (review: any) =>
                    review?.user?.login?.toLowerCase() ===
                      config.owner.toLowerCase() &&
                    review?.state === "CHANGES_REQUESTED",
                ).length;
                const authorLogin = incoming.author.toLowerCase();
                let latestAuthorActivityAt: string | undefined;
                for (const entry of reviews) {
                  if (entry?.user?.login?.toLowerCase() !== authorLogin)
                    continue;
                  const ts = entry.submitted_at ?? entry.created_at;
                  if (
                    typeof ts === "string" &&
                    ts &&
                    (!latestAuthorActivityAt || ts > latestAuthorActivityAt)
                  )
                    latestAuthorActivityAt = ts;
                }
                if (latestAuthorActivityAt)
                  incoming.lastAuthorActivityAt = latestAuthorActivityAt;
              } catch (error) {
                deps.logger?.warn?.(
                  `[fast-poll] PR reviews fetch failed: ${repo} #${row.number} reason=${errorMessage(error)}`,
                );
              }

              changedPrs++;
              refreshedPrIds.add(incoming.id);
              pendingUpdates.push(incoming);
              triggerAutomation = true;
            } catch (error) {
              deps.logger?.warn?.(
                `[fast-poll] PR detail fetch failed: ${repo} #${row.number} reason=${errorMessage(error)}`,
              );
            }
          }

          // Detect previously open tracked PRs missing from the 200 open list.
          const openNumbers = new Set(
            rows
              .map((r: any) => r?.number)
              .filter((n: unknown): n is number => typeof n === "number"),
          );
          for (const existing of existingByNumber.values()) {
            if (pollSignal.aborted) break;
            if (existing.closed || openNumbers.has(existing.number)) continue;
            try {
              const pull = await api.get(
                `/repos/${repo}/pulls/${existing.number}`,
              );
              if (pull?.state === "closed") {
                const isMerged =
                  pull.merged === true &&
                  typeof pull.merge_commit_sha === "string" &&
                  !!pull.merge_commit_sha;
                const closedIncoming: Item = {
                  ...existing,
                  closed: true,
                  updated:
                    typeof pull.updated_at === "string" && pull.updated_at
                      ? pull.updated_at
                      : existing.updated,
                  fingerprint: JSON.stringify([
                    pull.updated_at ?? existing.updated,
                    "closed",
                    null,
                  ]),
                  status: "done",
                  ...(isMerged
                    ? {
                        mergedAt:
                          typeof pull.merged_at === "string" && pull.merged_at
                            ? pull.merged_at
                            : new Date().toISOString(),
                        mergeCommitSha: pull.merge_commit_sha,
                      }
                    : {}),
                };
                changedPrs++;
                refreshedPrIds.add(existing.id);
                pendingUpdates.push(closedIncoming);
                triggerAutomation = true;
              }
            } catch (error) {
              deps.logger?.warn?.(
                `[fast-poll] Missing PR check failed: ${repo} #${existing.number} reason=${errorMessage(error)}`,
              );
            }
          }
        } catch (error) {
          deps.logger?.warn?.(
            `[fast-poll] Repo fast-poll failed: ${repo} reason=${errorMessage(error)}`,
          );
        }
      };

      const workerCount = Math.min(FAST_POLL_CONCURRENCY, watchedRepos.length);
      let nextRepoIndex = 0;
      await Promise.all(
        Array.from({ length: workerCount }, async () => {
          while (!pollSignal.aborted) {
            const idx = nextRepoIndex++;
            if (idx >= watchedRepos.length) break;
            await pollOneRepo(watchedRepos[idx]);
          }
        }),
      );

      // Separately poll pending checks (or unresolved mergeable === null) even
      // when the repo's PR list returned 304.
      const pendingCandidates = [...deps.items.values()].filter(
        (item) =>
          item.kind === "pr" &&
          item.sourceRepo !== "get-bb/marketplace" &&
          !item.closed &&
          !item.isDraft &&
          watchedRepoSet.has(item.repo.toLowerCase()) &&
          !refreshedPrIds.has(item.id) &&
          !!item.headSha &&
          (item.prChecksState === "pending" ||
            item.prChecksState === undefined ||
            item.checksAwaitingApproval === true ||
            item.mergeable === null),
      );
      for (const item of pendingCandidates) {
        if (pollSignal.aborted) break;
        const headSha = item.headSha!;
        pendingChecksChecked++;
        try {
          const checks = await fetchChecksState(item.repo, headSha);
          let nextMergeable = item.mergeable;
          let nextMergeableState = item.mergeableState;
          if (item.mergeable === null) {
            try {
              const pull = await api.get(
                `/repos/${item.repo}/pulls/${item.number}`,
              );
              if (
                typeof pull?.mergeable === "boolean" ||
                pull?.mergeable === null
              )
                nextMergeable = pull.mergeable;
              if (
                typeof pull?.mergeable_state === "string" &&
                pull.mergeable_state
              )
                nextMergeableState = pull.mergeable_state;
            } catch {}
          }
          const failedChanged =
            JSON.stringify(item.failedCheckNames ?? []) !==
            JSON.stringify(checks.failedCheckNames);
          const mergeableChanged =
            nextMergeable !== item.mergeable ||
            nextMergeableState !== item.mergeableState;
          const stateChanged =
            item.prChecksState !== checks.state ||
            Boolean(item.checksAwaitingApproval) !==
              checks.checksAwaitingApproval ||
            failedChanged ||
            mergeableChanged;
          if (stateChanged) {
            const baseFingerprint = JSON.stringify([
              item.updated,
              "open",
              undefined,
            ]);
            const updatedIncoming: Item = {
              ...item,
              prChecksState: checks.state,
              failedCheckNames: checks.failedCheckNames,
              checksAwaitingApproval: checks.checksAwaitingApproval,
              ...(nextMergeable !== undefined
                ? { mergeable: nextMergeable }
                : {}),
              ...(nextMergeableState !== undefined
                ? { mergeableState: nextMergeableState }
                : {}),
              fingerprint: JSON.stringify([
                baseFingerprint,
                headSha,
                checks.state,
                ...(checks.checksAwaitingApproval ? ["approval"] : []),
              ]),
            };
            pendingUpdates.push(updatedIncoming);
            if (
              checks.state === "passing" ||
              checks.state === "failing" ||
              nextMergeable === false ||
              nextMergeableState === "dirty"
            )
              triggerAutomation = true;
          }
        } catch (error) {
          deps.logger?.warn?.(
            `[fast-poll] Pending check poll failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
          );
        }
      }

      await deps.repository.saveAnonymousBudget(budget);
      await deps.repository.saveRateLimits(credential, api.limits);
      pollSignal.throwIfAborted();

      if (!triggerAutomation) {
        for (const item of deps.items.values()) {
          if (
            item.kind !== "pr" ||
            item.sourceRepo === "get-bb/marketplace" ||
            !watchedRepoSet.has(item.repo.toLowerCase())
          )
            continue;
          const decision = decideNextPrAction({
            item,
            ignored: false,
            active: activePhase(item.status),
            config,
          });
          if (
            (decision.kind === "post_merge_release" &&
              !item.releaseFailedStep) ||
            decision.kind === "author_reminder" ||
            decision.kind === "maintainer_takeover"
          ) {
            triggerAutomation = true;
            break;
          }
        }
      }

      if (pendingUpdates.length > 0 || triggerAutomation) {
        await deps.commitUpdate(async () => {
          for (const incoming of pendingUpdates) {
            const old = deps.items.get(incoming.id);
            const next = mergeItem(old, incoming);
            deps.items.set(next.id, next);
            await deps.repository.saveItem(next);
          }
          if (triggerAutomation) await deps.onChanges?.();
        });
      }

      const durationMs = Date.now() - started;
      deps.logger?.info?.(
        `[fast-poll] Fast poll finished: repos=${watchedRepos.length}, cacheHits304=${cacheHits304}, changedPrs=${changedPrs}, pendingChecksChecked=${pendingChecksChecked}, durationMs=${durationMs}`,
      );
      return {
        repos: watchedRepos.length,
        cacheHits304,
        changedPrs,
        pendingChecksChecked,
        durationMs,
      };
    } finally {
      inFlight = false;
    }
  }

  return { fastPoll };
}

export type FastPollService = ReturnType<typeof createFastPollService>;
