import { summarizePrChecks } from "../../../checks/index";
import type { Config } from "../../../settings/index";
import { mergeItem, type Item } from "../../models/item";
import { Github } from "../repositories/github-client";
import type { ItemRepository } from "../repositories/item-repository";
import type { PollLogger } from "./poll-service";

export const PENDING_CHECK_INTERVAL_MS = 5 * 60_000;
export const PENDING_CHECK_MAX_WINDOW_MS = 30 * 60_000;
const PENDING_WATCH_KV_KEY = "pending-pr-watch:v1";

export type PendingPrChecksResult = {
  checked: number;
  changed: number;
};

export type PendingPrChecksDependencies = {
  items: Map<string, Item>;
  archivedRepos: ReadonlySet<string>;
  repository: ItemRepository;
  kv?: {
    get<T>(key: string): Promise<T | undefined>;
    set(key: string, value: unknown): Promise<void>;
  };
  getConfig: () => Config;
  resolveGithubToken: () => Promise<string | undefined>;
  isWatching?: (repo: string) => boolean;
  onChanges?: (changedIds: ReadonlySet<string>) => Promise<void>;
  publish?: () => void;
  now?: () => number;
  fetcher?: typeof fetch;
  lifecycleSignal?: AbortSignal;
  logger?: PollLogger;
};

type WatchWindow = {
  headSha: string;
  startedAt: number;
  lastCheckedAt: number;
};

const isInWorkPendingPr = (
  item: Item,
  config: Config,
  archivedRepos: ReadonlySet<string>,
  isWatching?: (repo: string) => boolean,
): boolean => {
  if (
    item.kind !== "pr" ||
    item.sourceRepo === "get-bb/marketplace" ||
    item.closed ||
    item.isDraft ||
    !item.headSha ||
    item.roundLimitHandoffSha === item.headSha ||
    ["done", "rejected", "muted", "marketplace_waiting", "maintainer_waiting"].includes(
      item.status,
    )
  )
    return false;
  const key = item.repo.toLowerCase();
  if (
    archivedRepos.has(key) ||
    config.excludedRepositories.some((entry) => entry.toLowerCase() === key) ||
    (isWatching && !isWatching(item.repo))
  )
    return false;
  const inWork = Boolean(
    item.threadId ||
      item.fixerThreadId ||
      item.takeoverPending ||
      item.lastReviewedSha ||
      item.lastTakeoverSha,
  );
  if (!inWork) return false;
  return (
    item.prChecksState === "pending" ||
    (item.takeoverPending === true && item.prChecksState === undefined)
  );
};

export function createPendingPrChecksWatcher(
  deps: PendingPrChecksDependencies,
) {
  const windows = new Map<string, WatchWindow>();
  let loadedFromKv = false;
  let inFlight = false;

  async function ensureLoaded() {
    if (loadedFromKv || !deps.kv) return;
    loadedFromKv = true;
    const stored = await deps.kv.get<Record<string, WatchWindow>>(
      PENDING_WATCH_KV_KEY,
    );
    if (!stored || typeof stored !== "object") return;
    for (const [id, entry] of Object.entries(stored)) {
      if (
        entry &&
        typeof entry.headSha === "string" &&
        typeof entry.startedAt === "number" &&
        typeof entry.lastCheckedAt === "number"
      ) {
        windows.set(id, { ...entry });
      }
    }
  }

  async function persistWindows() {
    if (!deps.kv) return;
    await deps.kv.set(PENDING_WATCH_KV_KEY, Object.fromEntries(windows));
  }

  async function pollPendingPrChecks(
    serviceSignal?: AbortSignal,
  ): Promise<PendingPrChecksResult> {
    if (inFlight) return { checked: 0, changed: 0 };
    const config = deps.getConfig();
    if (!config.prAutomation.enabled) return { checked: 0, changed: 0 };

    const now = (deps.now ?? Date.now)();
    const candidates = [...deps.items.values()].filter((item) =>
      isInWorkPendingPr(item, config, deps.archivedRepos, deps.isWatching),
    );
    if (candidates.length === 0 && windows.size === 0) {
      return { checked: 0, changed: 0 };
    }
    await ensureLoaded();

    const activeIds = new Set(candidates.map((item) => item.id));
    let windowsDirty = false;
    for (const id of [...windows.keys()]) {
      if (!activeIds.has(id)) {
        windows.delete(id);
        windowsDirty = true;
      }
    }

    const due: Array<{ item: Item; window: WatchWindow }> = [];
    for (const item of candidates) {
      const headSha = item.headSha!;
      const existing = windows.get(item.id);
      if (!existing || existing.headSha !== headSha) {
        windows.set(item.id, { headSha, startedAt: now, lastCheckedAt: now });
        windowsDirty = true;
        continue;
      }
      if (now - existing.startedAt > PENDING_CHECK_MAX_WINDOW_MS) continue;
      if (now - existing.lastCheckedAt >= PENDING_CHECK_INTERVAL_MS) {
        due.push({ item, window: existing });
      }
    }
    if (due.length === 0) {
      if (windowsDirty) await persistWindows();
      return { checked: 0, changed: 0 };
    }

    inFlight = true;
    try {
      const signal = AbortSignal.any([
        ...(deps.lifecycleSignal ? [deps.lifecycleSignal] : []),
        ...(serviceSignal ? [serviceSignal] : []),
      ]);
      signal.throwIfAborted();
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
        signal,
        storedLimits,
      );

      let changed = 0;
      const triggeredIds = new Set<string>();
      for (const { item, window } of due) {
        if (signal.aborted) break;
        window.lastCheckedAt = now;
        windowsDirty = true;
        const headSha = item.headSha!;
        try {
          const checkRuns = await api.checkRuns(item.repo, headSha);
          const commitStatus = await api.commitStatus(item.repo, headSha);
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
                `/repos/${item.repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
              );
              checksAwaitingApproval = (runs?.workflow_runs ?? []).some(
                (run: any) => run?.conclusion === "action_required",
              );
            } catch {}
          }
          const failedCheckNames = summary.failedChecks.map((c) => c.name);
          const stateChanged =
            item.prChecksState !== summary.state ||
            Boolean(item.checksAwaitingApproval) !== checksAwaitingApproval ||
            JSON.stringify(item.failedCheckNames ?? []) !==
              JSON.stringify(failedCheckNames);
          if (stateChanged) {
            const latest = deps.items.get(item.id) ?? item;
            const next = mergeItem(latest, {
              ...latest,
              prChecksState: summary.state,
              failedCheckNames,
              checksAwaitingApproval,
              fingerprint: JSON.stringify([
                JSON.stringify([latest.updated, "open", undefined]),
                headSha,
                summary.state,
                ...(checksAwaitingApproval ? ["approval"] : []),
              ]),
            });
            deps.items.set(next.id, next);
            await deps.repository.saveItem(next);
            changed++;
            if (summary.state === "passing" || summary.state === "failing") {
              windows.delete(item.id);
              windowsDirty = true;
              triggeredIds.add(item.id);
            }
          }
        } catch (error) {
          deps.logger?.warn?.(
            `[poll] Pending PR check failed: ${item.repo} #${item.number} reason=${error instanceof Error ? error.message : "checkFailed"}`,
          );
        }
      }

      if (windowsDirty) await persistWindows();
      await deps.repository.saveAnonymousBudget(budget);
      await deps.repository.saveRateLimits(credential, api.limits);
      if (changed > 0) deps.publish?.();
      if (triggeredIds.size > 0) await deps.onChanges?.(triggeredIds);
      deps.logger?.info?.(
        `[poll] Pending PR checks polled: checked=${due.length}, changed=${changed}`,
      );
      return { checked: due.length, changed };
    } finally {
      inFlight = false;
    }
  }

  return { pollPendingPrChecks };
}

export type PendingPrChecksWatcher = ReturnType<
  typeof createPendingPrChecksWatcher
>;
