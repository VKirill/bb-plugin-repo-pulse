import { isPrConflicted, type Item } from "../../../activity/index";
import { summarizePrChecks } from "../../../checks/index";
import {
  decideNextPrAction,
  evaluatePrRisk,
  hasExternalProtectedPaths,
  hasTakeoverVetoReason,
  isOwnerAuthor,
  isPrAutomationCandidate,
} from "../../../policy/index";
import { resolveRoute, type Section } from "../../../placement/index";
import {
  activePhase,
  prMaintainerTakeoverPrompt,
  prReviewPrompt,
} from "../../../review/index";
import type { ModelBudgetStatus } from "../repositories/budget-repository";
import type { DispatchServiceDependencies } from "./dispatch-service";
import {
  executeCodeSquashMerge,
  postAuthorHandoffComment,
  postAuthorReminder,
  postScreeningComment,
} from "./github-actions-executor";
import {
  errorMessage,
  isActiveThread,
  itemThreadIds,
  shortSha,
  type GithubSession,
  type PrPhase,
  type PrThreadRunner,
  type ReadyRoute,
} from "./pr-thread-runner";

export const MAX_PARALLEL_REVIEWS = 3;

const REPO_WRITER_PHASES = new Set<PrPhase>([
  "maintainer_merge",
  "green_lane_merge",
  "post_merge_release",
  "main_fix",
]);

const LEGACY_TAKEOVER_RECOVERY_KEY = "legacy-takeover-recovery:v1";
const ROUND_LIMIT_RECOVERY_KEY = "round-limit-recovery:v1";

type LegacyTakeoverRecoveryState = {
  initializedAt: string;
  pendingIds: string[];
  processedIds: string[];
};

export type PrOrchestratorContext = {
  deps: DispatchServiceDependencies;
  put(item: Item): Promise<void>;
  publish(): void;
  displayItem(item: Item): Item;
  createGithub(signal?: AbortSignal): Promise<GithubSession>;
  persistGithub(state: GithubSession): Promise<void>;
  repositoryBusy(repo: string): Promise<boolean>;
  checkModelBudget(): Promise<ModelBudgetStatus>;
  prThreadRunner: PrThreadRunner;
  runWithRepoLock?<T>(repo: string, fn: () => Promise<T>): Promise<T>;
  isRepoMutating?(repo: string): boolean;
  scheduleRelease(repo: string): void;
  isReleasing(repo: string): boolean;
};

export function createPrOrchestrator(ctx: PrOrchestratorContext) {
  const {
    deps,
    put,
    publish,
    displayItem,
    createGithub,
    persistGithub,
    checkModelBudget,
    prThreadRunner,
    runWithRepoLock,
    isRepoMutating,
    scheduleRelease,
    isReleasing,
  } = ctx;

  const localMergeLocks = new Map<string, Promise<unknown>>();
  const activeMerges = new Set<string>();
  const withRepoMergeLock = <T>(repo: string, fn: () => Promise<T>): Promise<T> => {
    if (runWithRepoLock) return runWithRepoLock(repo, fn);
    const key = repo.toLowerCase();
    const prev = localMergeLocks.get(key) ?? Promise.resolve();
    const exec = async () => {
      activeMerges.add(key);
      try { return await fn(); } finally { activeMerges.delete(key); }
    };
    const run = prev.then(exec, exec);
    const clear = () => { if (localMergeLocks.get(key) === tail) localMergeLocks.delete(key); };
    const tail = run.then(clear, clear);
    localMergeLocks.set(key, tail);
    return run;
  };

  async function mergePrByCode(
    item: Item,
    options: {
      patch?: Partial<Item>;
      riskReasons?: string[];
      triggerRelease?: boolean;
    } = {},
  ): Promise<{ merged: boolean; reason?: string; item: Item }> {
    const config = deps.getConfig();
    const candidate: Item = { ...item, ...(options.patch ?? {}) };
    const result = await withRepoMergeLock(candidate.repo, async () => {
      let githubState: GithubSession | null = null;
      try {
        githubState = await createGithub(deps.lifecycle.signal);
        const { api } = githubState;
        const latest = deps.items.get(candidate.id);
        const current: Item = latest
          ? { ...latest, ...(options.patch ?? {}) }
          : candidate;
        const mergeRes = await executeCodeSquashMerge({
          api,
          item: current,
          config,
          logger: deps.logger,
        });
        if (mergeRes.merged) {
          const cleanReasons = (current.riskReasons ?? []).filter(
            (reason) =>
              reason !== "takeoverBlocked" &&
              reason !== "mergeConflictOrBlocked",
          );
          const updated: Item = {
            ...current,
            closed: true,
            mergedAt: mergeRes.mergedAt,
            mergeCommitSha: mergeRes.mergeCommitSha,
            takeoverPending: false,
            status: "waiting",
            ...(current.riskReasons ? { riskReasons: cleanReasons } : {}),
          };
          await put(updated);
          publish();
          return { merged: true as const, item: updated };
        }
        const reasonTag =
          mergeRes.reason === "headShaMismatch"
            ? "headShaChanged"
            : mergeRes.reason;
        const existingReasons =
          options.riskReasons ?? current.riskReasons ?? [];
        const alreadyCovered =
          existingReasons.includes(reasonTag) ||
          (reasonTag === "protectedPaths" &&
            existingReasons.some((reason) =>
              reason.startsWith("protectedPath:"),
            ));
        const nextReasons = alreadyCovered
          ? existingReasons
          : [...existingReasons, reasonTag];
        const parked: Item = {
          ...current,
          status: "awaiting_decision",
          takeoverPending: false,
          riskReasons: nextReasons,
        };
        await put(parked);
        publish();
        return {
          merged: false as const,
          reason: mergeRes.reason,
          item: parked,
        };
      } finally {
        if (githubState) {
          try {
            await persistGithub(githubState);
          } catch {}
        }
      }
    });

    if (result.merged && options.triggerRelease !== false) {
      scheduleRelease(result.item.repo);
    }
    return result;
  }

  // Every automated PR phase reads the whole discussion, so comments and
  // reviews posted up to now are covered and no longer need attention.
  /** Comments and reviews on a PR that is merged, closed or finished need no separate action. */
  async function closeResolvedPrDiscussions() {
    for (const item of [...deps.items.values()])
      if (
        item.kind === "pr" &&
        (item.closed || ["done", "rejected"].includes(item.status))
      )
        await markDiscussionHandled(item, "9999-12-31T23:59:59Z");
  }

  async function markDiscussionHandled(item: Item, handledAt: string) {
    if (item.kind !== "pr") return;
    for (const entry of [...deps.items.values()])
      if (
        (entry.kind === "comment" || entry.kind === "review") &&
        entry.repo === item.repo &&
        (entry.sourceRepo ?? entry.repo) === (item.sourceRepo ?? item.repo) &&
        entry.number === item.number &&
        !entry.closed &&
        ["new", "waiting"].includes(entry.status) &&
        entry.updated <= handledAt
      )
        await put({ ...entry, status: "done" });
  }

  async function recoverLegacyTakeoverBlockedPrs(
    github: () => Promise<GithubSession>,
  ) {
    const config = deps.getConfig();
    let state = await deps.kv.get<LegacyTakeoverRecoveryState>(
      LEGACY_TAKEOVER_RECOVERY_KEY,
    );
    if (
      !state ||
      !Array.isArray(state.pendingIds) ||
      !Array.isArray(state.processedIds)
    ) {
      const legacyIds = [...deps.items.values()]
        .filter(
          (item) =>
            item.kind === "pr" &&
            item.sourceRepo !== "get-bb/marketplace" &&
            !item.closed &&
            item.status === "awaiting_decision" &&
            !item.decision &&
            (item.riskReasons ?? []).includes("takeoverBlocked"),
        )
        .map((item) => item.id);
      state = {
        initializedAt: new Date().toISOString(),
        pendingIds: legacyIds,
        processedIds: [],
      };
      await deps.kv.set(LEGACY_TAKEOVER_RECOVERY_KEY, state);
      if (legacyIds.length > 0)
        deps.logger?.info?.(
          `[dispatch] [FIX] Initialized one-time legacy takeoverBlocked recovery: count=${legacyIds.length}`,
        );
    }
    if (state.pendingIds.length === 0) return;

    const processed = new Set(state.processedIds);
    const remaining: string[] = [];
    let changed = false;

    for (const id of state.pendingIds) {
      if (processed.has(id)) continue;
      const item = deps.items.get(id);
      if (
        !item ||
        item.kind !== "pr" ||
        item.sourceRepo === "get-bb/marketplace" ||
        item.closed ||
        item.decision ||
        item.status !== "awaiting_decision" ||
        !(item.riskReasons ?? []).includes("takeoverBlocked")
      ) {
        processed.add(id);
        continue;
      }

      let hasActiveThread = false;
      for (const tid of itemThreadIds(item)) {
        try {
          const thread = await deps.threads.get({ threadId: tid });
          if (isActiveThread(thread.status)) {
            hasActiveThread = true;
            break;
          }
        } catch {}
      }
      if (hasActiveThread) {
        remaining.push(id);
        continue;
      }

      try {
        const { api } = await github();
        const pull = await api.get(`/repos/${item.repo}/pulls/${item.number}`);
        const cleanReasons = (item.riskReasons ?? []).filter(
          (reason) =>
            reason !== "takeoverBlocked" && reason !== "takeoverRoundLimit",
        );

        if (
          pull?.merged === true &&
          typeof pull.merge_commit_sha === "string" &&
          pull.merge_commit_sha
        ) {
          const mergedAt =
            typeof pull.merged_at === "string" && pull.merged_at
              ? pull.merged_at
              : new Date().toISOString();
          const mergeCommitSha = pull.merge_commit_sha;
          const release = await api
            .isCommitReleased(item.repo, mergeCommitSha)
            .catch(() => ({ released: false as const }));
          await put({
            ...item,
            closed: true,
            mergedAt,
            mergeCommitSha,
            takeoverPending: false,
            ...(release.released
              ? { releasedMergeSha: mergeCommitSha, status: "done" as const }
              : { status: "waiting" as const }),
            riskReasons: cleanReasons,
          });
          deps.logger?.info?.(
            `[dispatch] [FIX] Legacy takeoverBlocked PR reconciled as merged: ${item.repo} #${item.number} released=${release.released}`,
          );
          processed.add(id);
          changed = true;
          continue;
        }

        if (pull?.state === "closed") {
          await put({
            ...item,
            closed: true,
            takeoverPending: false,
            status: "done",
            riskReasons: cleanReasons,
          });
          deps.logger?.info?.(
            `[dispatch] [FIX] Legacy takeoverBlocked PR reconciled as closed: ${item.repo} #${item.number}`,
          );
          processed.add(id);
          changed = true;
          continue;
        }

        const headSha =
          typeof pull?.head?.sha === "string" && pull.head.sha
            ? pull.head.sha
            : item.headSha;
        const isDraft = Boolean(pull?.draft);
        let prFiles = item.prFiles ?? [];
        let prChangedLines = item.prChangedLines ?? 0;
        try {
          const files = await api.pages(
            `/repos/${item.repo}/pulls/${item.number}/files`,
          );
          prFiles = files
            .map((entry: any) => entry?.filename)
            .filter((name: unknown): name is string => typeof name === "string");
          prChangedLines = files.reduce(
            (sum: number, entry: any) =>
              sum +
              (typeof entry?.additions === "number" ? entry.additions : 0) +
              (typeof entry?.deletions === "number" ? entry.deletions : 0),
            0,
          );
        } catch {}

        let prChecksState = item.prChecksState ?? "pending";
        let checksAwaitingApproval = Boolean(item.checksAwaitingApproval);
        let failedCheckNames = item.failedCheckNames ?? [];
        if (headSha) {
          try {
            const [checkRuns, commitStatus] = await Promise.all([
              api.checkRuns(item.repo, headSha),
              api.commitStatus(item.repo, headSha).catch(() => null),
            ]);
            const summary = summarizePrChecks(
              headSha,
              checkRuns,
              commitStatus,
              config.prAutomation.requiredChecks,
            );
            prChecksState = summary.state;
            failedCheckNames = summary.failedChecks.map((check) => check.name);
          } catch {}
        }

        const policyRisk = evaluatePrRisk({
          author: item.author,
          owner: config.owner,
          changedFiles: prFiles,
          changedLines: prChangedLines,
          checksState: prChecksState,
          checksAwaitingApproval,
          reviewVerdict: "approve_auto",
          isDraft,
          isMarketplace: false,
          policy: config.prAutomation,
        });

        if (hasTakeoverVetoReason(policyRisk.reasons)) {
          deps.logger?.info?.(
            `[dispatch] [FIX] Legacy takeoverBlocked PR kept awaiting_decision due to policy veto: ${item.repo} #${item.number} reasons=${policyRisk.reasons.join(",")}`,
          );
          processed.add(id);
          continue;
        }

        const {
          lastReviewedSha: _lastReviewedSha,
          lastTakeoverSha: _lastTakeoverSha,
          lastFeedbackSha: _lastFeedbackSha,
          reviewVerdict: _reviewVerdict,
          ...baseItem
        } = item;
        await put({
          ...baseItem,
          ...(headSha ? { headSha } : {}),
          isDraft,
          prFiles,
          prChangedLines,
          prChecksState,
          checksAwaitingApproval,
          failedCheckNames,
          status: "new",
          takeoverPending: false,
          takeoverRounds: 0,
          riskReasons: cleanReasons,
        });
        deps.logger?.info?.(
          `[dispatch] [FIX] Recovered legacy takeoverBlocked PR once: ${item.repo} #${item.number} sha=${shortSha(headSha ?? "unknown")} checks=${prChecksState}`,
        );
        processed.add(id);
        changed = true;
      } catch (error) {
        deps.logger?.warn?.(
          `[dispatch] [FIX] Legacy takeoverBlocked recovery deferred on GitHub error: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
        );
        remaining.push(id);
      }
    }

    await deps.kv.set(LEGACY_TAKEOVER_RECOVERY_KEY, {
      initializedAt: state.initializedAt,
      pendingIds: remaining,
      processedIds: [...processed],
    });
    if (changed) publish();
  }

  async function handoffToAuthor(item: Item, headSha: string, reason: "takeoverRoundLimit" | "reviewRoundLimit", github?: () => Promise<GithubSession>) {
    const cleanReasons = (item.riskReasons ?? []).filter((r) => r !== "takeoverRoundLimit" && r !== "reviewRoundLimit");
    const { waitingSince: _w, ...base } = item;
    if (item.roundLimitHandoffSha === headSha) {
      await put({ ...base, ...(reason === "reviewRoundLimit" ? { waitingSince: item.waitingSince ?? new Date().toISOString() } : {}), status: "waiting", takeoverPending: false, riskReasons: cleanReasons });
      return publish();
    }
    let owned: GithubSession | null = null;
    try {
      const session = github ? await github() : (owned = await createGithub(deps.lifecycle.signal));
      const posted = await postAuthorHandoffComment(session.api, { ...item, headSha }, reason);
      await put({ ...base, ...(reason === "reviewRoundLimit" ? { waitingSince: posted.createdAt ?? new Date().toISOString() } : {}), status: "waiting", takeoverPending: false, roundLimitHandoffSha: headSha, riskReasons: cleanReasons });
      deps.logger?.info?.(`[orchestrator] Handed PR back to author after round limit: ${item.repo} #${item.number} reason=${reason} sha=${shortSha(headSha)}`);
    } catch (error) {
      if (item.status !== "awaiting_decision") await put({ ...item, status: "waiting", takeoverPending: false, riskReasons: [...cleanReasons, reason] });
      deps.logger?.error?.(`[orchestrator] Author handoff comment failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`);
    } finally {
      publish();
      if (owned) try { await persistGithub(owned); } catch {}
    }
  }

  const isLegacyFinalRoundNeedsOwner = (item: Item, output: string | null | undefined, config: ReturnType<typeof deps.getConfig>) => {
    const open = (item.reviewFindings ?? []).filter((f) => f.status === "open"), prose = output ? output.replace(/```[\s\S]*?```/g, "") : "";
    if (!output || !item.headSha || item.lastReviewedSha !== item.headSha || item.reviewVerdict !== "needs_owner" || (item.reviewRounds ?? 0) < config.prAutomation.maxReviewRounds || hasExternalProtectedPaths(item, config) || hasTakeoverVetoReason(item.riskReasons ?? []) || open.some((f) => f.source === "security") || !/(?:финальн\S*\s+(?:проверк|ревью|круг|раунд)|final\s+(?:round|review)|(?:круг|раунд|round)\s+\d+\/\d+)/i.test(prose) || !/(?:функция подходит плагину|fits? the plugin|plugin fit[:\s]+(?:yes|ok|confirmed|good))/i.test(prose) || /(?:не подходит|out of scope|not needed|нужна ли функция|решени[ея]\s+(?:о\s+\S+\s+остаётся\s+)?владельц|требует\s+решени[яе]\s+владельц|owner\s+decision|уязвимост|угроз\S*\s+безопасност|(?<!no\s+(?:confirmed\s+)?)security\s+(?:risk|flaw|vulnerability|blocker))/i.test(prose)) return false;
    const gates = [...output.matchAll(/```aif-gate-result\s*([\s\S]*?)```/gi)].flatMap((m) => { try { return [JSON.parse(m[1])]; } catch { return []; } });
    return !gates.some((g) => g?.gate === "security" && (g.blocking === true || g.status === "fail")) && (gates.some((g) => g?.gate === "review" && (g.blocking === true || g.status === "fail")) || /\bstill_blocking\b/i.test(prose));
  };
  async function refreshMergeable(item: Item, github: () => Promise<GithubSession>): Promise<Item | undefined> {
    const pull = await (await github()).api.getRaw(`/repos/${item.repo}/pulls/${item.number}`);
    if (typeof pull?.head?.sha === "string" && pull.head.sha && pull.head.sha !== item.headSha) return undefined;
    const m = typeof pull?.mergeable === "boolean" ? pull.mergeable : item.mergeable === false ? false : pull?.mergeable === null ? null : item.mergeable;
    const ms = typeof pull?.mergeable_state === "string" && pull.mergeable_state ? pull.mergeable_state : undefined;
    const updated: Item = { ...item, ...(m !== undefined ? { mergeable: m } : {}), ...(ms && ms !== "unknown" ? { mergeableState: ms } : item.mergeableState === "dirty" ? { mergeableState: "dirty" } : ms ? { mergeableState: ms } : {}) };
    return await put(updated), updated;
  }
  async function recoverRoundLimitParkedPrs(github?: () => Promise<GithubSession>): Promise<Set<string>> {
    const config = deps.getConfig(), recovered = new Set<string>(), stored = await deps.kv.get<{ processedIds?: string[] }>(ROUND_LIMIT_RECOVERY_KEY), processed = new Set(Array.isArray(stored?.processedIds) ? stored.processedIds : []);
    let owned: GithubSession | null = null;
    const ensureGithub = async () => (github ? github() : (owned ??= await createGithub(deps.lifecycle.signal)));
    for (const item of [...deps.items.values()]) {
      if (item.kind === "pr" && !item.closed && item.status === "waiting" && item.headSha && item.roundLimitHandoffSha === item.headSha && !item.waitingSince && (item.takeoverRounds ?? 0) <= config.prAutomation.maxTakeoverRounds && config.prAutomation.maintainerTakeover && !hasExternalProtectedPaths(item, config) && !item.isDraft) {
        const rows = await (await ensureGithub()).api.getRaw(`/repos/${item.repo}/issues/${item.number}/comments?per_page=100`).catch(() => null);
        const ts = Array.isArray(rows) ? rows.filter((c: any) => c?.user?.login?.toLowerCase() === config.owner.toLowerCase() && typeof c.created_at === "string" && typeof c.body === "string" && c.body.includes(shortSha(item.headSha!)) && /automated review round limit/i.test(c.body)).map((c: any) => String(c.created_at)).sort().at(-1) : undefined;
        if (ts) { await put({ ...item, waitingSince: ts }); publish(); }
        continue;
      }
      if (processed.has(item.id) || item.kind !== "pr" || item.sourceRepo === "get-bb/marketplace" || item.closed || item.decision || item.status !== "awaiting_decision") continue;
      const hasLimit = (item.riskReasons ?? []).some((r) => r === "takeoverRoundLimit" || r === "reviewRoundLimit"), legacyOwner = !hasLimit && item.reviewVerdict === "needs_owner" && (item.reviewRounds ?? 0) >= config.prAutomation.maxReviewRounds;
      if (!hasLimit && !legacyOwner) continue;
      let busy = false;
      for (const tid of itemThreadIds(item)) { try { if (isActiveThread((await deps.threads.get({ threadId: tid })).status)) { busy = true; break; } } catch {} }
      if (busy) continue;
      if (legacyOwner) {
        const output = item.threadId ? await deps.threads.output({ threadId: item.threadId }).then((r) => r.output).catch(() => undefined) : undefined;
        if (!item.headSha || !isLegacyFinalRoundNeedsOwner(item, output, config)) continue;
        const r = item.mergeable === null || item.mergeableState === "unknown" ? await refreshMergeable(item, ensureGithub).catch(() => item) : item;
        if (!r || (!(r.reviewFindings ?? []).some((f) => f.status === "open") && !isPrConflicted(r))) continue;
        await handoffToAuthor({ ...r, reviewVerdict: "request_changes" }, item.headSha, "reviewRoundLimit", ensureGithub);
        if (deps.items.get(item.id)?.roundLimitHandoffSha === item.headSha) processed.add(item.id);
        continue;
      }
      const { roundLimitHandoffSha: _h, lastTakeoverSha, ...base } = item;
      await put({ ...base, ...(lastTakeoverSha && lastTakeoverSha !== item.headSha ? { lastTakeoverSha } : {}), ...(item.reviewVerdict === "needs_owner" ? { reviewVerdict: "request_changes" as const } : {}), status: "waiting", takeoverPending: false, takeoverRounds: Math.min(item.takeoverRounds ?? 0, config.prAutomation.maxTakeoverRounds), riskReasons: (item.riskReasons ?? []).filter((r) => r !== "takeoverRoundLimit" && r !== "reviewRoundLimit") });
      processed.add(item.id);
      recovered.add(item.id);
      deps.logger?.info?.(`[orchestrator] Recovered round-limit parked PR once: ${item.repo} #${item.number} sha=${shortSha(item.headSha ?? "unknown")}`);
    }
    if (owned) try { await persistGithub(owned); } catch {}
    if (processed.size > (stored?.processedIds?.length ?? 0)) {
      await deps.kv.set(ROUND_LIMIT_RECOVERY_KEY, { processedIds: [...processed] });
      publish();
    }
    return recovered;
  }

  async function runPrAutomation(options?: {
    onlyItemIds?: ReadonlySet<string>;
    force?: boolean;
  }) {
    const rawConfig = deps.getConfig();
    if (!rawConfig.prAutomation.enabled && !options?.force) return;
    const config =
      options?.force && !rawConfig.prAutomation.enabled
        ? {
            ...rawConfig,
            prAutomation: { ...rawConfig.prAutomation, enabled: true },
          }
        : rawConfig;
    let rows: Section[];
    try {
      rows = await deps.projectFolders.list();
    } catch (error) {
      deps.logger?.warn?.(
        `[dispatch] PR automation skipped: ${errorMessage(error, "foldersUnavailable")}`,
      );
      return;
    }

    let githubState: GithubSession | null = null;
    const mergedRepos = new Set<string>();
    const github = async () => {
      githubState ??= await createGithub(deps.lifecycle.signal);
      return githubState;
    };

    try {
      await recoverLegacyTakeoverBlockedPrs(github);
      await recoverRoundLimitParkedPrs(github);
      const dispatchedItemIds = new Set<string>();
      const writerRepos = new Set<string>();

      const itemBusy = async (candidate: Item): Promise<boolean> => {
        if (dispatchedItemIds.has(candidate.id) || activePhase(candidate.status))
          return true;
        for (const tid of itemThreadIds(candidate)) {
          try {
            const thread = await deps.threads.get({ threadId: tid });
            if (isActiveThread(thread.status)) return true;
          } catch {}
        }
        return false;
      };

      const repoWriterBusy = async (repo: string): Promise<boolean> => {
        const key = repo.toLowerCase();
        if (
          writerRepos.has(key) ||
          activeMerges.has(key) ||
          isRepoMutating?.(repo) ||
          isReleasing(repo)
        )
          return true;
        for (const other of deps.items.values()) {
          if (other.repo.toLowerCase() !== key) continue;
          if (other.kind === "ci" && activePhase(other.status)) return true;
          const tids = itemThreadIds(other);
          if (tids.length === 0) {
            if (activePhase(other.status)) return true;
            continue;
          }
          const runs = await Promise.all(
            tids.map((tid) => prThreadRunner.readPrRun(tid)),
          );
          if (runs.some((run) => run && !REPO_WRITER_PHASES.has(run.phase)))
            continue;
          for (let i = 0; i < tids.length; i++) {
            const run = runs[i];
            if (run && !REPO_WRITER_PHASES.has(run.phase)) continue;
            if (activePhase(other.status)) return true;
            try {
              const thread = await deps.threads.get({ threadId: tids[i] });
              if (isActiveThread(thread.status)) return true;
            } catch {}
          }
        }
        return false;
      };

      const repoReleaseBusy = (repo: string): boolean => {
        const key = repo.toLowerCase();
        return isReleasing(repo) || activeMerges.has(key) || Boolean(isRepoMutating?.(repo)) || writerRepos.has(key);
      };

      let activeReviewCount = 0;
      for (const existing of deps.items.values()) {
        if (existing.kind !== "pr" || !activePhase(existing.status)) continue;
        let sawPrRun = false;
        let isReviewRun = false;
        for (const tid of itemThreadIds(existing)) {
          const run = await prThreadRunner.readPrRun(tid);
          if (run) {
            sawPrRun = true;
            if (run.phase === "review") isReviewRun = true;
          }
        }
        if (isReviewRun || (!sawPrRun && existing.status === "analysis"))
          activeReviewCount++;
      }

      const candidates = [...deps.items.values()].filter(
        (item) =>
          isPrAutomationCandidate(item) &&
          (!options?.onlyItemIds || options.onlyItemIds.has(item.id)),
      );
      await closeResolvedPrDiscussions();
      for (const item of candidates) {
        if (dispatchedItemIds.has(item.id)) continue;
        const display = displayItem(item);
        if (display.ignored) continue;
        const active = activePhase(item.status);

        const decision = decideNextPrAction({
          item,
          ignored: Boolean(display.ignored),
          active,
          config,
        });
        if (decision.kind === "skip") continue;

        if (decision.kind === "recheck_mergeable") {
          try {
            if (await itemBusy(item)) continue;
            const r = await refreshMergeable(item, github);
            if (r && isPrConflicted(r) && r.lastFeedbackSha !== decision.headSha && (await postScreeningComment((await github()).api, r, "conflict")).posted) await put({ ...r, lastFeedbackSha: decision.headSha, status: "waiting", waitingSince: r.waitingSince ?? new Date().toISOString() });
            publish();
          } catch (error) { deps.logger?.warn?.(`[orchestrator] Mergeable recheck failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`); }
          continue;
        }

        if (decision.kind === "screen_comment") {
          try {
            if (await itemBusy(item)) continue;
            const { api } = await github();
            const res = await postScreeningComment(api, item, decision.reason);
            if (res.posted) {
              const nowIso = new Date().toISOString();
              await put({
                ...item,
                lastFeedbackSha: decision.headSha,
                status: "waiting",
                waitingSince: item.waitingSince ?? nowIso,
              });
              dispatchedItemIds.add(item.id);
              publish();
              deps.logger?.info?.(
                `[orchestrator] Posted screening comment: ${item.repo} #${item.number} reason=${decision.reason} sha=${shortSha(decision.headSha)}`,
              );
            }
          } catch (error) {
            deps.logger?.error?.(
              `[orchestrator] Screening comment failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
            );
          }
          continue;
        }

        if (decision.kind === "author_reminder") {
          try {
            if (await itemBusy(item)) continue;
            const { api } = await github();
            const res = await postAuthorReminder(
              api,
              item,
              decision.hoursWaiting,
              decision.waitingSince,
            );
            if (res.posted) {
              await put({
                ...item,
                reminderSentForWaitingSince: decision.waitingSince,
              });
              dispatchedItemIds.add(item.id);
              publish();
              deps.logger?.info?.(
                `[orchestrator] Posted 24h author reminder: ${item.repo} #${item.number} hours=${decision.hoursWaiting} sha=${shortSha(decision.headSha)}`,
              );
            }
          } catch (error) {
            deps.logger?.error?.(
              `[orchestrator] Author reminder failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
            );
          }
          continue;
        }

        if (decision.kind === "handoff_author") {
          if (await itemBusy(item)) continue;
          await handoffToAuthor({ ...item, ...decision.rereviewPatch }, decision.headSha, decision.reason, github);
          dispatchedItemIds.add(item.id);
          continue;
        }

        const route = resolveRoute(item.repo, config, rows);
        if (route.status !== "ready" || !route.folderId) {
          deps.logger?.warn?.(
            `[dispatch] PR automation route unavailable: ${item.repo} status=${route.status}`,
          );
          continue;
        }

        if (decision.kind === "pending_takeover") {
          try {
            if (await itemBusy(item)) continue;
            if (decision.action === "merge") {
              if (await repoWriterBusy(item.repo)) continue;
              const mergeRes = await mergePrByCode(item, {
                riskReasons: decision.riskReasons,
                triggerRelease: false,
              });
              if (mergeRes.merged) {
                mergedRepos.add(item.repo);
                writerRepos.add(item.repo.toLowerCase());
              }
              dispatchedItemIds.add(item.id);
            } else if (decision.action === "refix") {
              if ((await checkModelBudget()).paused) continue;
              await prThreadRunner.continueTakeover({
                item,
                patch: { lastFeedbackSha: decision.headSha },
                headSha: decision.headSha,
                reason: "checksFailing",
                riskReasons: decision.riskReasons,
              });
              dispatchedItemIds.add(item.id);
            } else {
              if ((await checkModelBudget()).paused) continue;
              if (activeReviewCount >= MAX_PARALLEL_REVIEWS) {
                deps.logger?.info?.(
                  `[orchestrator] Deferring PR review (concurrency cap): ${item.repo} #${item.number} activeReviews=${activeReviewCount}/${MAX_PARALLEL_REVIEWS}`,
                );
                continue;
              }
              await prThreadRunner.continueWithPhase({
                item,
                patch: {},
                headSha: decision.headSha,
                phase: "review",
                riskReasons: decision.riskReasons,
                failureReason: "reviewDispatchFailed",
                nextStatus: "analysis",
                buildPrompt: (checkout) =>
                  prReviewPrompt({
                    config,
                    item,
                    checkout,
                    headSha: decision.headSha,
                    changedFiles: item.prFiles ?? [],
                    changedLines: item.prChangedLines ?? 0,
                    riskReasons: decision.riskReasons,
                    previousReviewedSha: item.lastReviewedSha,
                    round: (item.reviewRounds ?? 0) + 1,
                    maxRounds: config.prAutomation.maxReviewRounds,
                    checksAwaitingApproval: item.checksAwaitingApproval,
                    checksState: item.prChecksState,
                    maintainerTakeover:
                      !hasExternalProtectedPaths(item, config) &&
                      !hasTakeoverVetoReason(decision.riskReasons),
                    openFindings: (item.reviewFindings ?? []).filter(
                      (finding) => finding.status === "open",
                    ),
                    maintainerFixesSince: item.lastTakeoverSha,
                    finalizing: (item.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds,
                    ownerScopeApproved: item.ownerScopeApproved,
                    ownerScopeApprovedSummary: item.ownerScopeApprovedSummary,
                  }),
              });
              activeReviewCount++;
              dispatchedItemIds.add(item.id);
              deps.logger?.info?.(
                `[orchestrator] Dispatched PR review: ${item.repo} #${item.number} sha=${shortSha(decision.headSha)} activeReviews=${activeReviewCount}/${MAX_PARALLEL_REVIEWS}`,
              );
            }
            deps.logger?.info?.(
              `[dispatch] Maintainer pipeline step: ${item.repo} #${item.number} action=${decision.action} sha=${shortSha(decision.headSha)}`,
            );
          } catch (error) {
            deps.logger?.error?.(
              `[dispatch] Maintainer pipeline failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
            );
          }
          publish();
          continue;
        }

        if (decision.kind === "post_merge_release") {
          if (repoReleaseBusy(item.repo)) continue;
          writerRepos.add(item.repo.toLowerCase());
          dispatchedItemIds.add(item.id);
          scheduleRelease(item.repo);
          continue;
        }

        try {
          if (await itemBusy(item)) continue;
          if ((await checkModelBudget()).paused) continue;

          if (
            decision.kind === "review" &&
            activeReviewCount >= MAX_PARALLEL_REVIEWS
          ) {
            deps.logger?.info?.(
              `[orchestrator] Deferring PR review (concurrency cap): ${item.repo} #${item.number} activeReviews=${activeReviewCount}/${MAX_PARALLEL_REVIEWS}`,
            );
            continue;
          }

          const checked = await deps.host.call(
            "inspect",
            { path: route.checkoutPath, repo: item.repo },
            { hostId: route.hostId, signal: deps.lifecycle.signal },
          );
          const prGroup = await deps.placementService.ensurePrGroup(
            {
              projectId: route.projectId,
              folderId: route.folderId,
              hostId: route.hostId,
            },
            rows,
            config.prAutomation.prGroupName,
          );
          const readyRoute: ReadyRoute = { ...route, folderId: route.folderId };

          if (decision.kind === "maintainer_takeover") {
            const { roundLimitHandoffSha: _h, ...takeoverItem } = item;
            await prThreadRunner.dispatchPrPhase({
              item: takeoverItem,
              headSha: decision.headSha,
              phase: "maintainer_takeover",
              prompt: prMaintainerTakeoverPrompt({
                config,
                item,
                checkout: checked.path,
                headSha: decision.headSha,
                reason: decision.reason,
                runTestBench: config.prAutomation.runTestBenchBeforeMerge,
                protectedPaths: config.prAutomation.protectedPaths,
                openFindings: item.reviewFindings,
                reviewerThreadId: item.threadId,
                round: decision.takeoverRounds + 1,
                maxRounds: config.prAutomation.maxTakeoverRounds,
                finalizing: decision.finalizing,
              }),
              route: readyRoute,
              prGroupId: prGroup.id,
              checkoutPath: checked.path,
              nextStatus: "implementing",
              extraPatch: {
                ...decision.rereviewPatch,
                lastTakeoverSha: decision.headSha,
                takeoverRounds: decision.takeoverRounds + 1,
                takeoverPending: false,
                ...(decision.fromFailure
                  ? { lastFeedbackSha: decision.headSha }
                  : { lastReviewedSha: decision.headSha }),
              },
            });
            dispatchedItemIds.add(item.id);
            deps.logger?.info?.(
              `[orchestrator] Triggered maintainer takeover: ${item.repo} #${item.number} reason=${decision.reason} round=${decision.takeoverRounds + 1}/${config.prAutomation.maxTakeoverRounds} sha=${shortSha(decision.headSha)}`,
            );
            continue;
          }

          if (decision.kind === "review") {
            const ownerPr = isOwnerAuthor(item.author, config.owner);
            const prompt = prReviewPrompt({
              config,
              item,
              checkout: checked.path,
              headSha: decision.headSha,
              changedFiles: item.prFiles ?? [],
              changedLines: item.prChangedLines ?? 0,
              riskReasons: decision.riskHint.reasons,
              previousReviewedSha: item.lastReviewedSha,
              round: (item.reviewRounds ?? 0) + 1,
              maxRounds: config.prAutomation.maxReviewRounds,
              checksAwaitingApproval: item.checksAwaitingApproval,
              checksState: item.prChecksState,
              maintainerTakeover:
                ownerPr &&
                config.prAutomation.enabled &&
                config.prAutomation.maintainerTakeover &&
                !hasTakeoverVetoReason(decision.riskHint.reasons),
              openFindings: (item.reviewFindings ?? []).filter(
                (finding) => finding.status === "open",
              ),
              ownerScopeApproved: item.ownerScopeApproved,
              ownerScopeApprovedSummary: item.ownerScopeApprovedSummary,
            });
            await prThreadRunner.dispatchPrPhase({
              item,
              headSha: decision.headSha,
              phase: "review",
              prompt,
              route: readyRoute,
              prGroupId: prGroup.id,
              checkoutPath: checked.path,
              nextStatus: "analysis",
              extraPatch: decision.rereviewPatch,
            });
            activeReviewCount++;
            dispatchedItemIds.add(item.id);
            deps.logger?.info?.(
              `[orchestrator] Dispatched PR review: ${item.repo} #${item.number} sha=${shortSha(decision.headSha)} activeReviews=${activeReviewCount}/${MAX_PARALLEL_REVIEWS}`,
            );
          }
        } catch (error) {
          deps.logger?.error?.(
            `[dispatch] PR automation failed: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
          );
        }
      }
    } finally {
      if (githubState)
        try {
          await persistGithub(githubState);
        } catch (error) {
          deps.logger?.warn?.(
            `[dispatch] GitHub automation state save failed: ${errorMessage(error)}`,
          );
        }
    }
    for (const repo of mergedRepos) {
      scheduleRelease(repo);
    }
  }

  return {
    recoverLegacyTakeoverBlockedPrs,
    recoverRoundLimitParkedPrs,
    handoffToAuthor,
    closeResolvedPrDiscussions,
    markDiscussionHandled,
    mergePrByCode,
    runPrAutomation,
  };
}

export type PrOrchestrator = ReturnType<typeof createPrOrchestrator>;
