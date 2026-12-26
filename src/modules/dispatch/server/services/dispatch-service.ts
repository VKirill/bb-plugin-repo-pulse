import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import {
  actionable,
  githubItem,
  installedRepo,
  mergeItem,
  needsOwnerDecision,
  type Item,
} from "../../../activity/index";
import {
  createPendingPrChecksWatcher,
  Github,
  type ActivityMeta,
  type ItemRepository,
  type PollPluginInventory,
} from "../../../activity/server/index";
import {
  findPrGroup,
  normalizedPath,
  resolveRoute,
} from "../../../placement/index";
import type {
  PlacementService,
  ProjectFoldersClient,
} from "../../../placement/server/index";
import {
  activePhase,
  analysisPrompt,
  decisionPrompt,
  isQualityOwnerSummary,
  issueAutopilotPrompt,
  parseOwnerSummary,
  parseReviewVerdict,
  parseTranslatedRejectReply,
  type Decision,
} from "../../../review/index";
import { hasExternalProtectedPaths } from "../../../policy/index";
import { nextCheck } from "../../../schedule/index";
import type { Config } from "../../../settings/index";
import {
  createBudgetRepository,
  DEFAULT_RESUME_STEP,
  toBudgetSummary,
  type ModelBudgetStatus,
  type ModelBudgetSummary,
} from "../repositories/budget-repository";
import type {
  ReleaseHostInput,
  ReleaseHostOutput,
  UpdateHubHostInput,
  UpdateHubHostOutput,
} from "../../../../contracts/host";
import {
  buildOwnerSummaryBackfillPrompt,
  buildRejectTranslatePrompt,
  executeOwnerReject,
} from "./github-actions-executor";
import {
  createPrOrchestrator,
  type PrOrchestrator,
} from "./pr-orchestrator";
import { createReleaseService } from "./release-service";
import {
  createPrThreadRunner,
  errorMessage,
  fixerAgent,
  isActiveThread,
  isProviderFailureText,
  itemThreadIds,
  shortSha,
  type GithubSession,
} from "./pr-thread-runner";

export { isProviderFailureText };

type Logger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

type DispatchKvStorage = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  delete?(key: string): Promise<void>;
};

export type DispatchHostClient = {
  call(
    method: "inspect",
    input: { path: string; repo: string },
    options: { hostId: string; signal?: AbortSignal },
  ): Promise<{ path: string }>;
  call(
    method: "scan",
    input: { root: string },
    options: { hostId: string; signal?: AbortSignal },
  ): Promise<Record<string, string>>;
  call(
    method: "release",
    input: ReleaseHostInput,
    options: { hostId: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<ReleaseHostOutput>;
  call(
    method: "update_hub",
    input: UpdateHubHostInput,
    options: { hostId: string; signal?: AbortSignal; timeoutMs?: number },
  ): Promise<UpdateHubHostOutput>;
};

type ConfigRepositoryLike = {
  saveConfig(config: Config): Promise<Config>;
  resolveGithubToken(): Promise<string | undefined>;
};

type PollServiceLike = {
  poll(serviceSignal?: AbortSignal): Promise<ActivityMeta>;
};

export type RetryReleaseResult = {
  status: "released" | "already_released" | "nothing_to_release" | "failed";
  version?: string;
  step?: string;
  error?: string;
};

export type DispatchServiceDependencies = {
  plugins: BbPluginApi["sdk"]["plugins"];
  threads: BbPluginApi["sdk"]["threads"];
  realtime: BbPluginApi["realtime"];
  host: DispatchHostClient;
  kv: DispatchKvStorage;
  configRepo: ConfigRepositoryLike;
  itemRepo: ItemRepository;
  projectFolders: ProjectFoldersClient;
  placementService: PlacementService;
  pollService: PollServiceLike;
  items: Map<string, Item>;
  archivedRepos: Set<string>;
  lifecycle: AbortController;
  getConfig(): Config;
  setConfig(config: Config): void;
  getMeta(): ActivityMeta;
  setMeta(meta: ActivityMeta): void;
  getScheduledAt(): string | null;
  setScheduledAt(value: string | null): void;
  fetcher?: typeof fetch;
  logger?: Logger;
};

function formatRepoFallback(repo: string): string {
  const slug = (repo.split("/")[1] ?? repo)
    .replace(/^bb-plugin-/, "")
    .replace(/^bb-/, "")
    .replace(/-/g, " ")
    .trim();
  if (!slug) return repo;
  return slug
    .split(/\s+/)
    .map((word) => (word ? `${word[0].toUpperCase()}${word.slice(1)}` : ""))
    .join(" ");
}

export function createDispatchService(deps: DispatchServiceDependencies) {
  let inactivePlugins = new Set<string>();
  let activePlugins = new Set<string>();
  let aliases: { repo: string; names: string[] }[] = [];
  let pluginNames: Record<string, string> = {};

  async function loadInstalled(
    repos = [
      ...new Set([
        ...Object.keys(deps.getConfig().checkouts),
        ...deps.getConfig().repositories,
      ]),
    ],
  ): Promise<PollPluginInventory> {
    const config = deps.getConfig();
    const { plugins } = await deps.plugins.list();
    const nextPluginNames: Record<string, string> = {};
    for (const plugin of plugins) {
      const repo = installedRepo(plugin, config.owner, repos);
      if (!repo) continue;
      nextPluginNames[repo] = plugin.name?.trim() || formatRepoFallback(repo);
    }
    pluginNames = nextPluginNames;
    aliases = plugins.flatMap((plugin) => {
      const repo = installedRepo(plugin, config.owner, repos);
      return repo
        ? [
            {
              repo,
              names: [
                plugin.id,
                plugin.name ?? "",
                repo.split("/")[1].replace(/^bb-plugin-/, ""),
              ],
            },
          ]
        : [];
    });
    activePlugins = new Set(
      plugins
        .filter((plugin) => plugin.enabled)
        .map((plugin) => installedRepo(plugin, config.owner, repos))
        .filter((repo): repo is string => !!repo)
        .map((repo) => repo.toLowerCase()),
    );
    inactivePlugins = new Set(
      plugins
        .filter((plugin) => !plugin.enabled)
        .map((plugin) => installedRepo(plugin, config.owner, repos))
        .filter((repo): repo is string => !!repo)
        .map((repo) => repo.toLowerCase()),
    );
    return { aliases, activePlugins, inactivePlugins };
  }

  const watching = (repo: string) => {
    const config = deps.getConfig();
    return (
      !inactivePlugins.has(repo.toLowerCase()) &&
      !deps.archivedRepos.has(repo.toLowerCase()) &&
      !config.excludedRepositories.some(
        (entry) => entry.toLowerCase() === repo.toLowerCase(),
      )
    );
  };

  const displayItem = (item: Item): Item => {
    const config = deps.getConfig();
    return {
      ...item,
      ignored:
        item.sourceRepo === "get-bb/marketplace"
          ? config.excludedRepositories.some(
              (entry) => entry.toLowerCase() === item.repo.toLowerCase(),
            )
          : !watching(item.repo) ||
            (item.kind === "ci" && !activePlugins.has(item.repo.toLowerCase())),
    };
  };

  const attention = () =>
    [...deps.items.values()].filter((item) =>
      needsOwnerDecision(displayItem(item)),
    ).length;

  const budgetRepo = createBudgetRepository({ kv: deps.kv });
  let cachedModelBudget: ModelBudgetSummary | undefined;

  async function refreshBudgetCache(): Promise<ModelBudgetStatus> {
    const config = deps.getConfig();
    const status = await budgetRepo.getStatus(
      config.prAutomation.dailyModelRunsLimit,
      config.schedule.timeZone,
    );
    cachedModelBudget = toBudgetSummary(status);
    return status;
  }

  async function checkModelBudget(): Promise<ModelBudgetStatus> {
    const config = deps.getConfig();
    const status = await budgetRepo.getStatus(
      config.prAutomation.dailyModelRunsLimit,
      config.schedule.timeZone,
    );
    cachedModelBudget = toBudgetSummary(status);
    if (status.paused && !status.notified) {
      await budgetRepo.markNotified(config.schedule.timeZone);
      deps.logger?.warn?.(
        `[budget] Daily model run limit reached: used=${status.used}/${status.effectiveLimit} date=${status.date}`,
      );
      deps.realtime.publish("budget-reached", {
        used: status.used,
        effectiveLimit: status.effectiveLimit,
        date: status.date,
      });
      try {
        await deps.plugins.callRpc({
          pluginId: "push-notifications",
          method: "notify",
          input: {
            title: "Repo Pulse: daily model budget reached",
            body: `Paused automated model runs (${status.used}/${status.effectiveLimit} on ${status.date}).`,
          },
          outputSchema: z.unknown(),
        });
      } catch {
        // Optional push-notifications plugin; ignore if unavailable.
      }
    }
    return status;
  }

  async function consumeModelBudget(): Promise<ModelBudgetStatus> {
    const config = deps.getConfig();
    const status = await budgetRepo.consume(
      config.prAutomation.dailyModelRunsLimit,
      config.schedule.timeZone,
    );
    cachedModelBudget = toBudgetSummary(status);
    return status;
  }

  const snapshot = () => {
    const names: Record<string, string> = { ...pluginNames };
    for (const item of deps.items.values()) {
      if (!names[item.repo]) {
        names[item.repo] = formatRepoFallback(item.repo);
      }
    }
    return {
      ...deps.getMeta(),
      nextCheck: deps.getScheduledAt(),
      timeZone: deps.getConfig().schedule.timeZone,
      ...(cachedModelBudget ? { modelBudget: cachedModelBudget } : {}),
      pluginNames: names,
      items: [...deps.items.values()]
        .map(displayItem)
        .sort((a, b) => b.updated.localeCompare(a.updated))
        .slice(0, 2000),
      count: attention(),
    };
  };

  const publish = () =>
    deps.realtime.publish("changed", { count: attention() });

  async function put(item: Item) {
    deps.items.set(item.id, item);
    await deps.itemRepo.saveItem(item);
  }

  async function saveConfigState(next: Config): Promise<Config> {
    const saved = await deps.configRepo.saveConfig(next);
    deps.setConfig(saved);
    return saved;
  }

  async function createGithub(
    signal = deps.lifecycle.signal,
  ): Promise<GithubSession> {
    const budget = await deps.itemRepo.loadAnonymousBudget();
    const credential = await deps.configRepo.resolveGithubToken();
    const limits = await deps.itemRepo.loadRateLimits(credential);
    const api = new Github(
      credential,
      {
        get: (key) => deps.itemRepo.getCache(key),
        set: (key, value) => deps.itemRepo.setCache(key, value),
      },
      deps.fetcher ?? fetch,
      budget,
      signal,
      limits,
    );
    return { api, budget, credential };
  }

  async function persistGithub(state: GithubSession) {
    await deps.itemRepo.saveRateLimits(state.credential, state.api.limits);
    await deps.itemRepo.saveAnonymousBudget(state.budget);
  }

  async function repositoryBusy(repo: string): Promise<boolean> {
    for (const threadId of new Set(
      [...deps.items.values()]
        .filter((item) => item.repo === repo)
        .flatMap(itemThreadIds),
    )) {
      const thread = await deps.threads.get({ threadId });
      if (isActiveThread(thread.status)) return true;
    }
    return [...deps.items.values()].some(
      (item) => item.repo === repo && activePhase(item.status),
    );
  }

  const repoMutationLocks = new Map<string, Promise<unknown>>();
  const activeRepoMutations = new Set<string>();
  const runWithRepoLock = <T>(repo: string, fn: () => Promise<T>): Promise<T> => {
    const key = repo.toLowerCase();
    const prev = repoMutationLocks.get(key) ?? Promise.resolve();
    const exec = async () => {
      activeRepoMutations.add(key);
      try { return await fn(); } finally { activeRepoMutations.delete(key); }
    };
    const run = prev.then(exec, exec);
    const clear = () => { if (repoMutationLocks.get(key) === tail) repoMutationLocks.delete(key); };
    const tail = run.then(clear, clear);
    repoMutationLocks.set(key, tail);
    return run;
  };

  const releaseService = createReleaseService({
    deps,
    put,
    publish,
    createGithub,
    persistGithub,
    runWithRepoLock,
  });

  let prOrchestrator!: PrOrchestrator;
  const prThreadRunner = createPrThreadRunner({
    deps,
    put,
    publish,
    createGithub,
    persistGithub,
    markDiscussionHandled: (item, handledAt) =>
      prOrchestrator.markDiscussionHandled(item, handledAt),
    repositoryBusy,
    checkModelBudget,
    consumeModelBudget,
    mergePrByCode: (item, options) =>
      prOrchestrator.mergePrByCode(item, options),
    handoffToAuthor: (item, headSha, reason) => prOrchestrator.handoffToAuthor(item, headSha, reason),
    scheduleRelease: (repo) => releaseService.scheduleRelease(repo),
  });
  prOrchestrator = createPrOrchestrator({
    deps,
    put,
    publish,
    displayItem,
    createGithub,
    persistGithub,
    repositoryBusy,
    checkModelBudget,
    prThreadRunner,
    runWithRepoLock,
    isRepoMutating: (repo) => activeRepoMutations.has(repo.toLowerCase()),
    scheduleRelease: (repo) => releaseService.scheduleRelease(repo),
    isReleasing: (repo) => releaseService.isReleasing(repo),
  });

  const pendingPrChecks = createPendingPrChecksWatcher({
    items: deps.items,
    archivedRepos: deps.archivedRepos,
    repository: deps.itemRepo,
    kv: deps.kv,
    getConfig: deps.getConfig,
    resolveGithubToken: () => deps.configRepo.resolveGithubToken(),
    isWatching: watching,
    publish,
    onChanges: async (changedIds) => {
      if (deps.getConfig().prAutomation.enabled)
        await prOrchestrator.runPrAutomation({ onlyItemIds: changedIds });
    },
    fetcher: deps.fetcher,
    lifecycleSignal: deps.lifecycle.signal,
    logger: deps.logger,
  });

  function resumePendingReleases() {
    const config = deps.getConfig();
    if (!config.prAutomation.enabled || !config.prAutomation.autoReleaseOnMergedPr)
      return;
    const repos = new Set<string>();
    for (const item of deps.items.values()) {
      if (
        item.kind === "pr" &&
        item.sourceRepo !== "get-bb/marketplace" &&
        item.closed &&
        !!item.mergedAt &&
        !!item.mergeCommitSha &&
        item.releasedMergeSha !== item.mergeCommitSha &&
        !["done", "muted", "rejected", "awaiting_decision"].includes(item.status) &&
        !item.releaseFailedStep &&
        watching(item.repo)
      ) {
        repos.add(item.repo);
      }
    }
    for (const repo of repos) {
      releaseService.scheduleRelease(repo);
    }
  }

  async function resumeRoundLimitParkedPrs() {
    if (!deps.getConfig().prAutomation.enabled) return;
    const recovered = await prOrchestrator.recoverRoundLimitParkedPrs();
    if (recovered.size > 0) await prOrchestrator.runPrAutomation({ onlyItemIds: recovered });
  }

  async function scan() {
    const config = deps.getConfig();
    if (!config.hostId || !config.scanRoot) throw Error("configureHost");
    const found = await deps.host.call(
      "scan",
      { root: config.scanRoot },
      { hostId: config.hostId, signal: deps.lifecycle.signal },
    );
    // A fresh scan wins: a moved checkout must not keep its old path forever.
    const next = {
      ...config,
      checkouts: { ...config.checkouts, ...found },
    };
    await saveConfigState(next);
    return next.checkouts;
  }

  async function routes() {
    const config = deps.getConfig();
    const rows = await deps.projectFolders.list();
    const repos = [
      ...new Set([
        ...Object.keys(config.checkouts),
        ...Object.keys(config.bindings),
        ...[...deps.items.values()].map((item) => item.repo),
        ...config.repositories,
      ]),
    ];
    return {
      sections: rows,
      routes: repos.map((repo) => {
        const route = resolveRoute(repo, config, rows);
        return {
          ...route,
          prGroupId: route.folderId
            ? (findPrGroup(
                rows,
                route.folderId,
                config.prAutomation.prGroupName,
              )?.id ?? null)
            : null,
        };
      }),
    };
  }

  async function bindSection(repo: string, folderId: string | null) {
    const rows = await deps.projectFolders.list();
    const config = deps.getConfig();
    const bindings = { ...config.bindings };
    if (folderId) {
      const section = rows.find(
        (row) => row.id === folderId && row.kind === "folder",
      );
      if (!section) throw Error("sectionMissing");
      const current = resolveRoute(repo, config, rows);
      if (section.hostId !== current.hostId) throw Error("bindingInvalid");
      if (!current.checkoutPath) throw Error("configureCheckout");
      bindings[repo] = {
        projectId: section.projectId,
        folderId: section.id,
        hostId: section.hostId,
        checkoutPath: current.checkoutPath,
      };
    } else delete bindings[repo];
    const next = { ...config, bindings };
    await saveConfigState(next);
    publish();
    return resolveRoute(repo, next, rows);
  }

  async function createSection(repo: string) {
    const rows = await deps.projectFolders.list();
    const config = deps.getConfig();
    const route = resolveRoute(repo, config, rows);
    if (route.status === "ready") return route;
    if (!route.checkoutPath || !route.hostId || !route.projectId)
      throw Error("configureCheckout");
    const checked = await deps.host.call(
      "inspect",
      { path: route.checkoutPath, repo },
      { hostId: route.hostId, signal: deps.lifecycle.signal },
    );
    const parent =
      rows.find(
        (section) =>
          section.id === config.parentFolderId &&
          section.hostId === route.hostId &&
          section.projectId === route.projectId,
      ) ??
      rows.find(
        (section) =>
          section.projectId === route.projectId &&
          section.hostId === route.hostId &&
          normalizedPath(section.path) === normalizedPath(config.scanRoot),
      );
    if (!parent) throw Error("parentMissing");
    const created = await deps.projectFolders.createSection({
      projectId: route.projectId,
      folderId: parent.id,
      hostId: route.hostId,
      name: repo
        .split("/")
        .pop()!
        .replace(/^bb-plugin-/, "")
        .replace(/^bb-/, ""),
      relativePath: checked.path,
    });
    return bindSection(repo, created.id);
  }

  function issueAutopilotItem(entry: Item): boolean {
    if (entry.kind === "issue") return true;
    if (entry.kind !== "comment") return false;
    return ![...deps.items.values()].some(
      (other) =>
        (other.kind === "pr" || other.kind === "marketplace") &&
        other.repo === entry.repo &&
        other.number === entry.number,
    );
  }

  async function runUnlocked(
    id: string,
    dryRun = false,
    automatic = false,
    autopilot = false,
  ) {
    const item = deps.items.get(id);
    if (!item) throw Error("itemMissing");
    await loadInstalled();
    if (displayItem(item).ignored) throw Error("notWatching");
    if (
      item.reason === "maintainerLabel" ||
      item.status === "maintainer_waiting"
    )
      throw Error("maintainer_waiting");
    if (item.repo === "get-bb/marketplace") throw Error("marketplaceUnmapped");
    if (item.status === "awaiting_decision") throw Error("decisionRequired");
    if (item.closed || ["done", "muted", "rejected"].includes(item.status))
      throw Error("itemResolved");
    await prThreadRunner.reconcile();
    if (await repositoryBusy(item.repo)) throw Error("repoBusy");
    if (
      [...deps.items.values()].some(
        (entry) =>
          entry.repo === item.repo && entry.status === "awaiting_decision",
      )
    )
      throw Error("decisionRequired");
    const config = deps.getConfig();
    const rows = await deps.projectFolders.list();
    const route = resolveRoute(item.repo, config, rows);
    if (route.status !== "ready" || !route.folderId) throw Error(route.status);
    const checked = await deps.host.call(
      "inspect",
      { path: route.checkoutPath, repo: item.repo },
      { hostId: route.hostId, signal: deps.lifecycle.signal },
    );
    const checkoutPath = checked.path;
    const group = [...deps.items.values()].filter(
      (entry) =>
        entry.repo === item.repo &&
        (entry.id === id ||
          (entry.status === "new" &&
            actionable(displayItem(entry)) &&
            (!autopilot || issueAutopilotItem(entry)))),
    );
    const prompt = autopilot
      ? issueAutopilotPrompt(
          config,
          group,
          checkoutPath,
          config.prAutomation.runTestBenchBeforeMerge,
        )
      : analysisPrompt(config, group, checkoutPath);
    const usePrGroup =
      config.prAutomation.enabled &&
      (item.kind === "pr" || item.kind === "marketplace");
    let targetFolderId = route.folderId;
    if (usePrGroup) {
      const existingPrGroup = findPrGroup(
        rows,
        route.folderId,
        config.prAutomation.prGroupName,
      );
      if (existingPrGroup) targetFolderId = existingPrGroup.id;
    }
    if (usePrGroup && !dryRun) {
      const prGroup = await deps.placementService.ensurePrGroup(
        {
          projectId: route.projectId,
          folderId: route.folderId,
          hostId: route.hostId,
        },
        rows,
        config.prAutomation.prGroupName,
      );
      targetFolderId = prGroup.id;
    }
    if (dryRun)
      return {
        threadId: null,
        prompt,
        checkoutPath,
        projectId: route.projectId,
        folderId: targetFolderId,
      };
    const thread = await deps.threads.spawn({
      projectId: route.projectId,
      environment: {
        type: "host",
        hostId: route.hostId,
        workspace: { type: "unmanaged", path: checkoutPath },
      },
      ...(() => {
        const agent = (autopilot ? fixerAgent(config) : undefined) ?? {
          provider: config.provider,
          model: config.model,
          reasoning: config.reasoning,
        };
        return {
          providerId: agent.provider,
          model: agent.model,
          reasoningLevel: agent.reasoning,
        };
      })(),
      permissionMode: config.permission,
      prompt,
      title: `Repo Pulse: ${item.repo}`,
      pluginMetadata: {
        repo: item.repo,
        itemIds: group.map((entry) => entry.id),
        automatic,
        phase: autopilot ? "issue_autopilot" : "analysis",
        folderId: targetFolderId,
        checkoutPath,
      },
    });
    await deps.placementService.placeAndTrackThread({
      threadId: thread.id,
      projectId: route.projectId,
      folderId: route.folderId,
      targetFolderId,
      repo: item.repo,
      isPrGroup: usePrGroup,
    });
    for (const entry of group) {
      const next: Item = {
        ...entry,
        status: autopilot ? "implementing" : "analysis",
        threadId: thread.id,
        seen: entry.fingerprint,
        ...(usePrGroup || entry.prGroupId !== undefined
          ? { prGroupId: usePrGroup ? targetFolderId : entry.prGroupId }
          : {}),
      };
      if (autopilot) next.decision = "implement";
      else delete next.decision;
      await put(next);
    }
    publish();
    return {
      threadId: thread.id,
      prompt: "",
      checkoutPath,
      projectId: route.projectId,
      folderId: targetFolderId,
    };
  }

  async function runHiddenModelPrompt(title: string, prompt: string, errorCode: string, label: string): Promise<string> {
    const config = deps.getConfig();
    if (!config.projectId) {
      deps.logger?.warn?.(`[dispatch] ${title} aborted (missing projectId): ${label}`);
      throw Error(errorCode);
    }
    const environment = config.hostId
      ? ({ type: "host", hostId: config.hostId, workspace: { type: "unmanaged", path: null } } as const)
      : ({ type: "project-default" } as const);
    let threadId: string | undefined;
    try {
      const thread = await deps.threads.spawn({
        projectId: config.projectId, visibility: "hidden", environment,
        providerId: config.provider, model: config.model, reasoningLevel: "low", permissionMode: config.permission,
        title, prompt,
      });
      threadId = thread.id;
      if (typeof deps.threads.wait === "function") {
        try {
          await deps.threads.wait({ threadId: thread.id, status: "idle", timeoutMs: 90_000, signal: deps.lifecycle.signal });
        } catch (waitError) {
          deps.logger?.warn?.(`[dispatch] ${title} wait ended early: ${label} thread=${thread.id} reason=${errorMessage(waitError, "waitFailed")}`);
        }
      }
      const status = String((await deps.threads.get({ threadId: thread.id })).status);
      if (status === "failed" || status === "error" || isActiveThread(status)) {
        deps.logger?.warn?.(`[dispatch] ${title} thread did not reach idle: ${label} thread=${thread.id} status=${status}`);
        throw Error(errorCode);
      }
      return (await deps.threads.output({ threadId: thread.id })).output ?? "";
    } catch (error) {
      if (error instanceof Error && error.message === errorCode) throw error;
      deps.logger?.warn?.(`[dispatch] ${title} failed: ${label} reason=${errorMessage(error, errorCode)}`);
      throw Error(errorCode);
    } finally {
      if (threadId) try { await deps.threads.archive?.({ threadId }); } catch {}
    }
  }

  async function translateRejectReason(
    reasonRu: string,
    item: Item,
  ): Promise<string> {
    const label = `${item.repo} #${item.number}`;
    deps.logger?.info?.(
      `[dispatch] Translating owner reject reason to English: ${label}`,
    );
    const output = await runHiddenModelPrompt(
      "Repo Pulse translate rejection",
      buildRejectTranslatePrompt({
        reasonRu,
        author: item.author,
        repo: item.repo,
        number: item.number,
        title: item.title,
        kind: item.kind,
      }),
      "rejectTranslateFailed",
      label,
    );
    const translated = parseTranslatedRejectReply(output);
    if (!translated) {
      deps.logger?.warn?.(
        `[dispatch] Reject translation output failed validation: ${label}`,
      );
      throw Error("rejectTranslateFailed");
    }
    return translated;
  }

  const isPrPipelineItem = (item: Item, config: Config) =>
    item.kind === "pr" &&
    item.sourceRepo !== "get-bb/marketplace" &&
    (config.prAutomation.enabled ||
      item.reviewVerdict !== undefined ||
      item.lastReviewedSha !== undefined ||
      item.ownerSummary !== undefined);

  async function decideUnlocked(
    id: string,
    decision: Decision,
    note: string,
    expectedHeadSha?: string,
  ) {
    await prThreadRunner.reconcile();
    const item = deps.items.get(id);
    await loadInstalled();
    if (!item) throw Error("itemMissing");
    if (displayItem(item).ignored) throw Error("notWatching");
    if (item.status !== "awaiting_decision" || item.closed)
      throw Error("decisionRequired");

    const config = deps.getConfig();
    const isManagedPr =
      item.kind === "pr" && item.sourceRepo !== "get-bb/marketplace";
    if (isManagedPr && expectedHeadSha && item.headSha !== expectedHeadSha) {
      throw Error("headShaMismatch");
    }
    const runAutomatedPrAccept =
      decision === "implement" && isPrPipelineItem(item, config);
    const runDeterministicReject =
      decision === "reject" &&
      (isManagedPr || (item.kind === "issue" && !item.threadId));

    if (runAutomatedPrAccept || runDeterministicReject) {
      if (item.threadId) {
        try {
          const thread = await deps.threads.get({ threadId: item.threadId });
          if (isActiveThread(thread.status)) throw Error("repoBusy");
        } catch (error) {
          if (error instanceof Error && error.message === "repoBusy") {
            throw error;
          }
        }
      }

      if (runAutomatedPrAccept) {
        const nowIso = new Date().toISOString();
        if (
          item.reviewVerdict === "approve_auto" &&
          item.headSha &&
          hasExternalProtectedPaths(item, config)
        ) {
          await put({ ...item, ownerActedAt: nowIso });
          let updated: Item;
          try {
            updated = await approveProtectedMerge(
              id,
              expectedHeadSha ?? item.headSha,
            );
          } catch (error) {
            await put(item);
            throw error;
          }
          return {
            threadId: item.threadId ?? null,
            status: updated.status,
            action: "merge_started" as const,
          };
        }

        const approvedSummary =
          item.ownerSummary?.whatChangesRu ||
          item.ownerSummary?.whatChangesEn ||
          item.title;
        const {
          lastReviewedSha: _lastReviewedSha,
          reviewVerdict: _reviewVerdict,
          decision: _decision,
          ownerSummary: _ownerSummary,
          ...restItem
        } = item;
        const filteredRiskReasons = (item.riskReasons ?? []).filter(
          (reason) =>
            reason !== "needsOwner" &&
            reason !== "scope" &&
            reason !== "unparsedVerdict",
        );
        const openFindingsCount = (item.reviewFindings ?? []).filter(
          (finding) => finding.status === "open",
        ).length;
        const accepted: Item = {
          ...restItem,
          ...(item.riskReasons ? { riskReasons: filteredRiskReasons } : {}),
          ownerScopeApproved: true,
          ownerScopeApprovedSummary: approvedSummary,
          ...(item.headSha ? { ownerScopeApprovedSha: item.headSha } : {}),
          ownerActedAt: nowIso,
          status: "new",
          ...(openFindingsCount === 0 ? { reviewRounds: 0 } : {}),
        };
        await put(accepted);
        publish();
        deps.logger?.info?.(
          `[dispatch] Owner approved PR scope; returning to automated review pipeline: ${item.repo} #${item.number} sha=${shortSha(item.headSha ?? "unknown")}`,
        );
        await prOrchestrator.runPrAutomation({
          onlyItemIds: new Set([item.id]),
          force: true,
        });
        const latest = deps.items.get(id) ?? accepted;
        return {
          threadId: latest.threadId ?? null,
          status: latest.status,
          action: "review_started" as const,
        };
      }

      const norm = (s: string) => s.replace(/\s+/g, " ").trim();
      const trimmedNote = note.trim();
      const readySummary = isQualityOwnerSummary(item.ownerSummary)
        ? item.ownerSummary
        : undefined;
      const preparedRu =
        readySummary?.rejectReasonRu ||
        readySummary?.recommendationReasonRu ||
        "";
      const preparedEn = readySummary?.rejectReplyEn?.trim() || "";
      const CYRILLIC_RE = /\p{Script=Cyrillic}/u;

      let replyEn: string;
      if (!trimmedNote) {
        if (preparedEn) {
          replyEn = preparedEn;
        } else if (preparedRu) {
          replyEn = await translateRejectReason(preparedRu, item);
        } else {
          throw Error("rejectReasonRequired");
        }
      } else if (
        preparedEn &&
        preparedRu &&
        norm(trimmedNote) === norm(preparedRu)
      ) {
        replyEn = preparedEn;
      } else if (CYRILLIC_RE.test(trimmedNote)) {
        replyEn = await translateRejectReason(trimmedNote, item);
      } else {
        replyEn = trimmedNote;
      }

      let githubState: GithubSession | null = null;
      try {
        githubState = await createGithub(deps.lifecycle.signal);
        await executeOwnerReject(githubState.api, item, replyEn);
      } finally {
        if (githubState) {
          try {
            await persistGithub(githubState);
          } catch {}
        }
      }
      await put({
        ...item,
        status: "rejected",
        closed: true,
        decision: "reject",
        ownerActedAt: new Date().toISOString(),
      });
      publish();
      deps.logger?.info?.(
        `[dispatch] Owner rejected ${item.kind === "pr" ? "PR" : "issue"} deterministically: ${item.repo} #${item.number}`,
      );
      return {
        threadId: item.threadId ?? null,
        status: "rejected" as const,
        action: "rejected" as const,
      };
    }

    if (!item.threadId) throw Error("itemMissing");
    const thread = await deps.threads.get({ threadId: item.threadId });
    if (isActiveThread(thread.status)) throw Error("repoBusy");
    const route = resolveRoute(
      item.repo,
      config,
      await deps.projectFolders.list(),
    );
    if (route.status !== "ready") throw Error(route.status);
    await deps.host.call(
      "inspect",
      { path: route.checkoutPath, repo: item.repo },
      { hostId: route.hostId, signal: deps.lifecycle.signal },
    );
    // Persist before send; our dispatch hook recognizes pluginSubmission and never re-enters this queue.
    await put({
      ...item,
      status: "implementing",
      decision,
      ownerActedAt: new Date().toISOString(),
    });
    try {
      await deps.threads.send({
        threadId: item.threadId,
        input: [
          {
            type: "text",
            mentions: [],
            text: decisionPrompt(
              config,
              [item],
              route.checkoutPath,
              decision,
              note,
            ),
          },
        ],
        mode: "start",
        permissionMode: config.permission,
        pluginSubmission: { pluginId: "repo-pulse", data: { id, decision } },
      });
    } catch (error) {
      await put(item);
      throw error;
    }
    publish();
    return {
      threadId: item.threadId,
      status: "implementing" as const,
      action: "thread_continued" as const,
    };
  }

  async function batchUnlocked(automatic = false, autopilot = false) {
    await loadInstalled();
    const threads: string[] = [],
      errors: string[] = [];
    const repos = new Set<string>();
    const repoOrder: string[] = [];
    const candidates = new Map<string, Item>();
    const prPlaced = (item: Item) =>
      item.kind === "pr" || item.kind === "marketplace";
    for (const item of deps.items.values()) {
      if (!actionable(displayItem(item)) || item.status !== "new") continue;
      if (autopilot && !issueAutopilotItem(item)) continue;
      if (!candidates.has(item.repo)) repoOrder.push(item.repo);
      const current = candidates.get(item.repo);
      if (!current || (prPlaced(current) && !prPlaced(item)))
        candidates.set(item.repo, item);
    }
    for (const repo of repoOrder) {
      const item = candidates.get(repo)!;
      if (repos.has(item.repo)) continue;
      repos.add(item.repo);
      try {
        if (autopilot && (await repositoryBusy(item.repo))) continue;
        const result = await runUnlocked(item.id, false, automatic, autopilot);
        if (result.threadId) threads.push(result.threadId);
      } catch (error) {
        errors.push(
          `${item.repo}: ${errorMessage(error, "launchFailed")}`,
        );
      }
    }
    return { threads, errors };
  }

  async function refresh(serviceSignal?: AbortSignal) {
    const result = await deps.pollService.poll(serviceSignal);
    deps.setMeta({
      lastCheck: result.lastCheck,
      errors: result.errors,
      authenticated: result.authenticated,
      remaining: result.remaining,
      limits: result.limits,
    });
    deps.setScheduledAt(
      nextCheck(
        deps.getConfig().schedule,
        deps.getConfig().intervalMinutes,
        Date.now(),
      ),
    );
    if (deps.getConfig().prAutomation.enabled)
      await prOrchestrator.runPrAutomation();
    await refreshBudgetCache();
    return snapshot();
  }

  async function track(repo: string, number: number) {
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0
    )
      throw Error("invalidSettings");
    if (
      repo.split("/")[0].toLowerCase() !== deps.getConfig().owner.toLowerCase()
    )
      throw Error("itemMissing");
    const budget = await deps.itemRepo.loadAnonymousBudget();
    const credential = await deps.configRepo.resolveGithubToken();
    const storedLimits = await deps.itemRepo.loadRateLimits(credential);
    const api = new Github(
      credential,
      { get: async () => undefined, set: async () => {} },
      deps.fetcher ?? fetch,
      budget,
      deps.lifecycle.signal,
      storedLimits,
    );
    try {
      const row = await api.get(`/repos/${repo}/issues/${number}`);
      const item: Item = {
        ...githubItem(repo, row.pull_request ? "pr" : "issue", row),
        manual: true,
      };
      await put(mergeItem(deps.items.get(item.id), item));
      publish();
      return deps.items.get(item.id)!;
    } finally {
      await deps.itemRepo.saveRateLimits(credential, api.limits);
      await deps.itemRepo.saveAnonymousBudget(budget);
    }
  }

  async function mark(
    id: string,
    status: "new" | "done" | "muted" | "waiting",
  ) {
    const item = deps.items.get(id);
    if (!item) throw Error("itemMissing");
    if (activePhase(item.status)) throw Error("repoBusy");
    await put({
      ...item,
      status:
        status === "new" && item.reason === "maintainerLabel"
          ? "maintainer_waiting"
          : status,
      seen: item.fingerprint,
    });
    publish();
    return true;
  }

  async function saveConfig(next: Config) {
    const config = await saveConfigState(next);
    deps.setScheduledAt(
      nextCheck(config.schedule, config.intervalMinutes, Date.now()),
    );
    await refreshBudgetCache();
    publish();
    return config;
  }

  async function approveProtectedMerge(id: string, headSha: string) {
    await prThreadRunner.reconcile();
    const item = deps.items.get(id);
    if (!item || item.kind !== "pr" || item.closed) throw Error("itemMissing");
    if (item.headSha !== headSha) throw Error("headShaMismatch");
    if (item.reviewVerdict !== "approve_auto") throw Error("reviewNotApproved");
    const openFindings = (item.reviewFindings ?? []).filter(
      (finding) => finding.status === "open",
    ).length;
    if (openFindings > 0) throw Error("openFindings");
    if (item.prChecksState !== "passing") throw Error("checksNotPassing");
    const approved: Item = {
      ...item,
      ownerApprovedMergeSha: headSha,
      ownerActedAt: item.ownerActedAt ?? new Date().toISOString(),
    };
    await put(approved);
    deps.logger?.info?.(
      `[merge] Owner approved protected merge: ${item.repo}#${item.number} sha=${shortSha(headSha)}`,
    );
    const result = await prOrchestrator.mergePrByCode(approved, {
      triggerRelease: true,
    });
    return deps.items.get(id) ?? result.item;
  }

  async function resumeDailyBudget(): Promise<ModelBudgetSummary> {
    const config = deps.getConfig();
    const status = await budgetRepo.resumeToday(
      DEFAULT_RESUME_STEP,
      config.prAutomation.dailyModelRunsLimit,
      config.schedule.timeZone,
    );
    cachedModelBudget = toBudgetSummary(status);
    deps.logger?.info?.(
      `[budget] Resumed daily model budget: used=${status.used}/${status.effectiveLimit} date=${status.date}`,
    );
    publish();
    if (config.prAutomation.enabled) {
      await prOrchestrator.runPrAutomation();
    }
    const latest = await refreshBudgetCache();
    publish();
    return toBudgetSummary(latest);
  }

  const OWNER_ACCEPT_STALE_RECOVERY_KEY = "owner-accept-stale-recovery:v1";

  async function recoverStaleOwnerAcceptPrs(): Promise<void> {
    const stored = await deps.kv.get<{ processedIds?: unknown }>(
      OWNER_ACCEPT_STALE_RECOVERY_KEY,
    );
    const processed = new Set(
      Array.isArray(stored?.processedIds)
        ? stored.processedIds.filter((e): e is string => typeof e === "string")
        : [],
    );
    let dirty = false;
    for (const item of [...deps.items.values()]) {
      if (
        item.kind !== "pr" ||
        item.sourceRepo === "get-bb/marketplace" ||
        item.closed ||
        item.status !== "awaiting_decision" ||
        item.decision ||
        !item.headSha ||
        item.lastReviewedSha !== item.headSha ||
        !item.threadId ||
        !item.ownerActedAt ||
        !item.handledAt ||
        item.reviewVerdict !== "needs_owner" ||
        item.ownerScopeApproved ||
        item.ownerSummary
      ) {
        continue;
      }
      const actedMs = Date.parse(item.ownerActedAt);
      const handledMs = Date.parse(item.handledAt);
      if (
        !Number.isFinite(actedMs) ||
        !Number.isFinite(handledMs) ||
        handledMs < actedMs ||
        handledMs - actedMs > 60_000
      ) {
        continue;
      }
      const key = `${item.id}@${item.headSha}@${item.ownerActedAt}`;
      if (processed.has(key)) continue;
      if (await prThreadRunner.readPrRun(item.threadId)) continue;

      let thread: Awaited<ReturnType<typeof deps.threads.get>>;
      try {
        thread = await deps.threads.get({ threadId: item.threadId });
      } catch (error) {
        deps.logger?.warn?.(
          `[dispatch] [FIX] Post-accept stale recovery skipped (thread lookup failed): ${item.repo} #${item.number} reason=${errorMessage(error)}`,
        );
        continue;
      }

      const {
        lastReviewedSha: _lastReviewedSha,
        reviewVerdict: _reviewVerdict,
        ...base
      } = item;
      const openFindingsCount = (item.reviewFindings ?? []).filter(
        (f) => f.status === "open",
      ).length;
      const filteredRiskReasons = (item.riskReasons ?? []).filter(
        (r) => r !== "needsOwner" && r !== "scope" && r !== "reviewNotApproved",
      );
      const restored: Item = {
        ...base,
        ...(item.riskReasons ? { riskReasons: filteredRiskReasons } : {}),
        ownerScopeApproved: true,
        ownerScopeApprovedSummary: item.ownerScopeApprovedSummary ?? item.title,
        ownerScopeApprovedSha: item.headSha,
        ...(openFindingsCount === 0 ? { reviewRounds: 0 } : {}),
      };

      if (isActiveThread(thread.status)) {
        await put({ ...restored, status: "analysis" });
        await prThreadRunner.attachActivePrRun(item.threadId, {
          phase: "review",
          itemId: item.id,
          headSha: item.headSha,
          turnStarted: true,
        });
        processed.add(key);
        dirty = true;
        publish();
        deps.logger?.info?.(
          `[dispatch] [FIX] Recovered active post-accept PR review without re-dispatching: ${item.repo} #${item.number} sha=${shortSha(item.headSha)} thread=${item.threadId}`,
        );
        continue;
      }

      let output: string | null | undefined;
      if (typeof deps.threads.output === "function") {
        try {
          output = (await deps.threads.output({ threadId: item.threadId }))
            .output;
        } catch {}
      }
      const verdict = parseReviewVerdict(output);
      const citedShas = [...(output ?? "").matchAll(/\b(?:sha[=:\s]+|commit\s+|head\s+)([0-9a-f]{7,40})\b/gi)].map((m) => m[1].toLowerCase());
      const headLower = item.headSha.toLowerCase();
      const outputMatchesSha =
        citedShas.length === 0 ||
        citedShas.every((s) => headLower.startsWith(s) || s.startsWith(headLower));
      if (
        (verdict === "approve_auto" || verdict === "request_changes") &&
        outputMatchesSha
      ) {
        await put({ ...restored, status: "analysis" });
        await prThreadRunner.attachActivePrRun(item.threadId, {
          phase: "review",
          itemId: item.id,
          headSha: item.headSha,
          turnStarted: true,
        });
        processed.add(key);
        dirty = true;
        await deps.kv.set(OWNER_ACCEPT_STALE_RECOVERY_KEY, {
          processedIds: [...processed].slice(-500),
        });
        deps.logger?.info?.(
          `[dispatch] [FIX] Consuming finished post-accept PR code review without re-running: ${item.repo} #${item.number} sha=${shortSha(item.headSha)} verdict=${verdict}`,
        );
        await prThreadRunner.handleThreadIdleOrDone(
          item.threadId,
          output,
          false,
        );
        continue;
      }
      if (verdict === "needs_owner" && parseOwnerSummary(output, item.headSha)) {
        processed.add(key);
        dirty = true;
        continue;
      }
      await put({ ...restored, status: "new" });
      processed.add(key);
      dirty = true;
      await deps.kv.set(OWNER_ACCEPT_STALE_RECOVERY_KEY, {
        processedIds: [...processed].slice(-500),
      });
      publish();
      deps.logger?.info?.(
        `[dispatch] [FIX] Re-queuing post-accept PR review after stale-output drop: ${item.repo} #${item.number} sha=${shortSha(item.headSha)}`,
      );
      await loadInstalled().catch(() => {});
      await prOrchestrator.runPrAutomation({
        onlyItemIds: new Set([item.id]),
        force: true,
      });
    }
    if (dirty) {
      await deps.kv.set(OWNER_ACCEPT_STALE_RECOVERY_KEY, {
        processedIds: [...processed].slice(-500),
      });
    }
  }

  const OWNER_SUMMARY_BACKFILL_KEY = "owner-summary-backfill:v3";
  const OWNER_SUMMARY_BACKFILL_MAX = 500;
  let summaryBackfillProcessed: Set<string> | null = null;
  let summaryBackfillPromise: Promise<void> | null = null;

  function needsSummaryBackfill(
    item: Item,
  ): item is Item & { threadId: string; headSha: string } {
    return (
      !item.closed &&
      item.status === "awaiting_decision" &&
      item.kind === "pr" &&
      item.sourceRepo !== "get-bb/marketplace" &&
      !displayItem(item).ignored &&
      !!item.threadId &&
      !!item.headSha &&
      (!isQualityOwnerSummary(item.ownerSummary) ||
        !item.ownerSummary.rejectReplyEn)
    );
  }

  async function backfillLegacyOwnerSummaries(): Promise<void> {
    if (summaryBackfillPromise) return summaryBackfillPromise;
    const candidates = [...deps.items.values()].filter(needsSummaryBackfill);
    if (candidates.length === 0) return;
    if (summaryBackfillProcessed && candidates.every((i) => summaryBackfillProcessed!.has(`${i.id}@${i.headSha}`))) return;

    summaryBackfillPromise = (async () => {
      if (!summaryBackfillProcessed) {
        const stored = await deps.kv.get<{ processedIds?: unknown }>(OWNER_SUMMARY_BACKFILL_KEY);
        summaryBackfillProcessed = new Set(Array.isArray(stored?.processedIds) ? stored.processedIds.filter((e): e is string => typeof e === "string") : []);
      }
      let updatedCount = 0;
      let kvDirty = false;
      for (const item of candidates) {
        if (deps.lifecycle.signal.aborted) break;
        const key = `${item.id}@${item.headSha}`;
        if (summaryBackfillProcessed.has(key)) continue;
        if (typeof deps.threads.output !== "function") break;

        const current = deps.items.get(item.id);
        if (!current || current.closed || current.status !== "awaiting_decision" || current.headSha !== item.headSha) continue;
        if (current.ownerSummary && !isQualityOwnerSummary(current.ownerSummary)) {
          const { ownerSummary: _bad, ...clean } = current;
          await put(clean);
          updatedCount += 1;
        }
        let reviewerOutput: string | null;
        try {
          reviewerOutput = (await deps.threads.output({ threadId: item.threadId })).output;
        } catch (error) {
          deps.logger?.warn?.(`[dispatch] Owner summary backfill skipped: ${item.repo} #${item.number} reason=${errorMessage(error, "outputFailed")}`);
          continue;
        }
        if (!reviewerOutput?.trim()) {
          summaryBackfillProcessed.add(key);
          kvDirty = true;
          continue;
        }
        let prBody = "";
        let githubState: GithubSession | null = null;
        try {
          githubState = await createGithub(deps.lifecycle.signal);
          const pull = await githubState.api.getRaw(`/repos/${item.repo}/pulls/${item.number}`);
          if (typeof pull?.body === "string") prBody = pull.body;
        } catch (error) {
          deps.logger?.warn?.(`[dispatch] Owner summary backfill PR body skipped: ${item.repo} #${item.number} reason=${errorMessage(error, "githubError")}`);
        } finally {
          if (githubState) try { await persistGithub(githubState); } catch {}
        }

        let parsed = parseOwnerSummary(reviewerOutput, item.headSha);
        if (!parsed || !parsed.rejectReplyEn) {
          try {
            const generated = await runHiddenModelPrompt(
              "Repo Pulse owner summary",
              buildOwnerSummaryBackfillPrompt({ repo: item.repo, number: item.number, author: item.author, title: item.title, body: prBody, reviewerOutput }),
              "ownerSummaryFailed",
              `${item.repo} #${item.number}`,
            );
            parsed = parseOwnerSummary(generated, item.headSha);
          } catch {
            parsed = undefined;
          }
        }
        const latest = deps.items.get(item.id);
        if (latest && !latest.closed && latest.status === "awaiting_decision" && latest.headSha === item.headSha) {
          if (parsed && isQualityOwnerSummary(parsed) && parsed.rejectReplyEn) {
            await put({ ...latest, ownerSummary: parsed });
            updatedCount += 1;
            deps.logger?.info?.(`[dispatch] Built owner summary via model backfill: ${item.repo} #${item.number}`);
          } else if (latest.ownerSummary && (!isQualityOwnerSummary(latest.ownerSummary) || !latest.ownerSummary.rejectReplyEn)) {
            const { ownerSummary: _stale, ...withoutSummary } = latest;
            await put(withoutSummary);
            updatedCount += 1;
          }
        }
        summaryBackfillProcessed.delete(key);
        summaryBackfillProcessed.add(key);
        kvDirty = true;
      }
      if (kvDirty) {
        const entries = [...summaryBackfillProcessed].slice(-OWNER_SUMMARY_BACKFILL_MAX);
        summaryBackfillProcessed = new Set(entries);
        await deps.kv.set(OWNER_SUMMARY_BACKFILL_KEY, { processedIds: entries });
      }
      if (updatedCount > 0) publish();
    })().finally(() => { summaryBackfillPromise = null; });
    return summaryBackfillPromise;
  }

  function stripDecisionPrefix(text: string): string {
    return text
      .replace(
        /^\s*(?:не\s+надо|отклони(?:ть)?|отклоняем|reject|decline|внедр(?:яй|ить|яем)|реализ(?:уй|овать)|делай|принимаем|вариант\s+\d+|implement|proceed)(?:[\s.,:;!?—–-]+|$)/iu,
        "",
      )
      .trim();
  }

  async function applyOwnerDecision(
    threadId: string,
    decision: Decision,
    rawText = "",
  ): Promise<boolean> {
    const config = deps.getConfig();
    const cleanedNote = stripDecisionPrefix(rawText);
    let changed = false;
    let handledManagedPr = false;
    for (const item of [...deps.items.values()]) {
      if (
        item.threadId !== threadId ||
        item.closed ||
        item.status !== "awaiting_decision"
      ) {
        continue;
      }
      if (isPrPipelineItem(item, config)) {
        await decideUnlocked(item.id, decision, cleanedNote, item.headSha);
        handledManagedPr = true;
        continue;
      }

      await put({
        ...item,
        status: "implementing",
        decision,
        ownerActedAt: new Date().toISOString(),
      });
      changed = true;
    }
    if (changed) publish();
    return handledManagedPr;
  }

  async function retryRelease(repo: string): Promise<RetryReleaseResult> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw Error("invalidSettings");
    const result = await releaseService.retryRelease(repo, {
      trigger: "retry_manual",
    });
    if (result.status === "released") {
      return { status: "released", version: result.version };
    }
    if (result.status === "already_released") {
      return {
        status: "already_released",
        ...(result.tagName
          ? { version: result.tagName.replace(/^v/, "") }
          : {}),
      };
    }
    if (result.status === "failed") {
      return {
        status: "failed",
        step: result.step,
        error: result.error,
      };
    }
    if (result.status === "queued") {
      return {
        status: "failed",
        step: "release",
        error: "Release already in progress; follow-up queued",
      };
    }
    return { status: "nothing_to_release" };
  }

  async function list() {
    await loadInstalled();
    await prThreadRunner.reconcile();
    void backfillLegacyOwnerSummaries().catch(() => {});
    await refreshBudgetCache();
    return snapshot();
  }

  function attentionItems(limit: number) {
    return [...deps.items.values()]
      .filter((item) => needsOwnerDecision(displayItem(item)))
      .slice(0, limit)
      .map(({ id, repo, kind, title, url, status, threadId }) => ({
        id,
        repo,
        kind,
        title,
        url,
        status,
        threadId,
      }));
  }

  return {
    loadInstalled,
    displayItem,
    attention,
    snapshot,
    publish,
    reconcile: prThreadRunner.reconcile,
    scan,
    routes,
    bindSection,
    createSection,
    runUnlocked,
    decideUnlocked,
    batchUnlocked,
    refresh,
    pollPendingPrChecks: (serviceSignal?: AbortSignal) =>
      pendingPrChecks.pollPendingPrChecks(serviceSignal),
    resumePendingReleases,
    resumeRoundLimitParkedPrs,
    runPrAutomation: prOrchestrator.runPrAutomation,
    triggerRelease: releaseService.triggerRelease,
    retryRelease,
    waitForReleaseIdle: releaseService.waitForIdle,
    dispatchPrPhase: prThreadRunner.dispatchPrPhase,
    handleThreadIdleOrDone: prThreadRunner.handleThreadIdleOrDone,
    handleThreadEvent: prThreadRunner.handleThreadEvent,
    track,
    mark,
    approveProtectedMerge,
    resumeDailyBudget,
    saveConfig,
    getConfig: deps.getConfig,
    applyOwnerDecision,
    recoverStaleOwnerAcceptPrs,
    backfillLegacyOwnerSummaries,
    list,
    attentionItems,
  };
}

export type DispatchService = ReturnType<typeof createDispatchService>;
