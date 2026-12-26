import { createHash } from "node:crypto";
import { z } from "zod";
import { threadStatus, type Item } from "../../../activity/index";
import type { Github } from "../../../activity/server/index";
import { summarizePrChecks } from "../../../checks/index";
import {
  evaluatePrRisk,
  hasExternalProtectedPaths,
  hasTakeoverVetoReason,
  isOwnerAuthor,
  pendingTakeoverAction,
  reviewRoundLimitReached,
  type TakeoverReason,
} from "../../../policy/index";
import { resolveRoute, type Route } from "../../../placement/index";
import { prThreadKey } from "../../../placement/server/index";
import {
  activePhase,
  completion,
  evaluateReviewGate,
  hasAifGateResultBlock,
  parseOwnerSummary,
  parseReviewVerdict,
  prCompletion,
  prFailureFeedbackPrompt,
  prMaintainerTakeoverPrompt,
  prPostMergeReleasePrompt,
  prReviewPrompt,
} from "../../../review/index";
import { isShippedTwoStagePrompt } from "../../../../contracts/agent-contract";
import type { Config } from "../../../settings/index";
import type { ModelBudgetStatus } from "../repositories/budget-repository";
import type { DispatchServiceDependencies } from "./dispatch-service";

export const activeThreadStatuses = [
  "active",
  "starting",
  "pending",
  "stopping",
];
export const isActiveThread = (status: string) =>
  activeThreadStatuses.includes(status);

const MAX_FAILURE_RETRIES = 2;

export const isProviderFailureText = (
  text: string | null | undefined,
): boolean =>
  !!text &&
  (/^\s*⚠/m.test(text) || /\bNOT_FOUND\s*\(code\s*404\)/i.test(text));

export const prRunSchema = z.object({
  phase: z.enum([
    "failure_feedback",
    "review",
    "green_lane_merge",
    "post_merge_release",
    "main_fix",
    "maintainer_takeover",
    "maintainer_merge",
  ]),
  itemId: z.string(),
  headSha: z.string(),
  unfinished: z.boolean().optional(),
  turnStarted: z.boolean().optional(),
  previousOutputHash: z.string().optional(),
});
export type PrRun = z.infer<typeof prRunSchema>;
export type PrPhase = PrRun["phase"];

const hashAssistantOutput = (text: string | null | undefined): string =>
  createHash("sha256")
    .update((text ?? "").replace(/\r\n/g, "\n").trim())
    .digest("hex");

export const isStalePreTurnOutput = (
  prRun: PrRun | undefined,
  text: string | null | undefined,
): boolean =>
  Boolean(
    prRun &&
      prRun.turnStarted === false &&
      (prRun.previousOutputHash === undefined ||
        hashAssistantOutput(text) === prRun.previousOutputHash),
  );

export const prPhaseActiveStatus = (phase: PrPhase): Item["status"] =>
  phase === "review" || phase === "failure_feedback"
    ? "analysis"
    : "implementing";

export const hasTerminalPrOutput = (
  phase: PrPhase,
  text: string | null | undefined,
): boolean =>
  phase === "review"
    ? parseReviewVerdict(text) !== undefined
    : prCompletion(text) !== undefined;

export type ReadyRoute = Route & { folderId: string };

export type DispatchPrPhaseInput = {
  item: Item;
  headSha: string;
  phase: PrPhase;
  prompt: string;
  route: ReadyRoute;
  prGroupId: string;
  checkoutPath: string;
  nextStatus: Item["status"];
  extraPatch?: Partial<Item>;
  title?: string;
};

export const errorMessage = (error: unknown, fallback = "dispatchFailed") =>
  error instanceof Error ? error.message : fallback;

export const shortSha = (sha: string) => sha.slice(0, 7);

// Phases that change code or GitHub state run on the optional fixer agent;
// reviews and failure diagnosis stay on the main (reviewer) agent.
const fixerPhases = new Set<PrPhase>([
  "maintainer_takeover",
  "maintainer_merge",
  "green_lane_merge",
  "post_merge_release",
  "main_fix",
]);

export type AgentChoice = {
  provider: string;
  model: string;
  reasoning: string;
};

export function fixerAgent(config: Config): AgentChoice | undefined {
  const provider = config.fixerProvider.trim();
  if (!provider) return undefined;
  return {
    provider,
    model: config.fixerModel.trim() || config.model,
    reasoning: config.fixerReasoning.trim() || config.reasoning,
  };
}

export const ownsThread = (item: Item, threadId: string) =>
  item.threadId === threadId || item.fixerThreadId === threadId;

export const itemThreadIds = (item: Item) =>
  [item.threadId, item.fixerThreadId].filter((id): id is string => !!id);

export type GithubSession = {
  api: Github;
  budget: { used: number; reset: number };
  credential?: string;
};

export type PrThreadRunnerContext = {
  deps: DispatchServiceDependencies;
  put(item: Item): Promise<void>;
  publish(): void;
  createGithub(signal?: AbortSignal): Promise<GithubSession>;
  persistGithub(state: GithubSession): Promise<void>;
  markDiscussionHandled(item: Item, handledAt: string): Promise<void>;
  repositoryBusy(repo: string): Promise<boolean>;
  checkModelBudget(): Promise<ModelBudgetStatus>;
  consumeModelBudget(): Promise<ModelBudgetStatus>;
  mergePrByCode(
    item: Item,
    options?: {
      patch?: Partial<Item>;
      riskReasons?: string[];
      triggerRelease?: boolean;
    },
  ): Promise<{ merged: boolean; reason?: string; item: Item }>;
  handoffToAuthor(item: Item, headSha: string, reason: "takeoverRoundLimit" | "reviewRoundLimit"): Promise<void>;
  scheduleRelease(repo: string): void;
};

export function createPrThreadRunner(ctx: PrThreadRunnerContext) {
  const {
    deps,
    put,
    publish,
    createGithub,
    persistGithub,
    markDiscussionHandled,
    checkModelBudget,
    consumeModelBudget,
    mergePrByCode,
    handoffToAuthor,
    scheduleRelease,
  } = ctx;

  const prRunKey = (threadId: string) => "pr-run:" + threadId;
  const lastObservedOutputHash = new Map<string, string>();
  const prRetryKey = (itemId: string, phase: PrPhase, headSha: string) =>
    `pr-retry:${itemId}:${phase}:${headSha}`;

  async function readPrRetries(
    itemId: string,
    phase: PrPhase,
    headSha: string,
  ): Promise<number> {
    const value = await deps.kv.get<number>(prRetryKey(itemId, phase, headSha));
    return typeof value === "number" && Number.isFinite(value) && value >= 0
      ? value
      : 0;
  }

  async function writePrRetries(
    itemId: string,
    phase: PrPhase,
    headSha: string,
    attempts: number,
  ) {
    await deps.kv.set(prRetryKey(itemId, phase, headSha), attempts);
  }

  async function clearPrRetries(
    itemId: string,
    phase: PrPhase,
    headSha: string,
  ) {
    const key = prRetryKey(itemId, phase, headSha);
    if (deps.kv.delete) await deps.kv.delete(key);
    else await deps.kv.set(key, null);
  }

  async function readPrRun(threadId: string): Promise<PrRun | undefined> {
    const parsed = prRunSchema.safeParse(await deps.kv.get(prRunKey(threadId)));
    return parsed.success ? parsed.data : undefined;
  }

  async function clearPrRun(threadId: string) {
    if (deps.kv.delete) await deps.kv.delete(prRunKey(threadId));
    else await deps.kv.set(prRunKey(threadId), null);
  }

  async function attachActivePrRun(threadId: string, prRun: PrRun) {
    await deps.kv.set(prRunKey(threadId), prRun);
  }

  async function deferOrClearPrRun(
    threadId: string,
    prRun: PrRun,
    terminalEvent: boolean,
  ) {
    if (terminalEvent) await clearPrRun(threadId);
    else await deps.kv.set(prRunKey(threadId), { ...prRun, unfinished: true });
  }

  async function ensurePrThreadLineage(
    threadId: string,
    input: {
      projectId: string;
      folderId: string;
      prGroupId: string;
      repo: string;
    },
  ) {
    await deps.kv.set(prThreadKey(threadId), input);
  }

  async function dispatchPrPhase(input: DispatchPrPhaseInput) {
    const budget = await checkModelBudget();
    if (budget.paused) {
      return { threadId: null, budgetPaused: true as const };
    }
    const config = deps.getConfig();
    const contract = isShippedTwoStagePrompt(config.prompt)
      ? "default"
      : "custom";
    const { prGroupId } = input;
    const handledAt = new Date().toISOString();
    const item: Item = {
      ...input.item,
      ...(input.item.kind === "pr" ? { handledAt } : {}),
    };
    const fixer = fixerPhases.has(input.phase) ? fixerAgent(config) : undefined;
    const threadField = fixer ? "fixerThreadId" : "threadId";
    const agent: AgentChoice = fixer ?? {
      provider: config.provider,
      model: config.model,
      reasoning: config.reasoning,
    };
    const existingThreadId = item[threadField];
    let continueExisting = false;
    if (existingThreadId) {
      try {
        const thread = await deps.threads.get({
          threadId: existingThreadId,
        });
        const providerMatches =
          !thread.providerId || thread.providerId === agent.provider;
        continueExisting = !isActiveThread(thread.status) && providerMatches;
      } catch {
        continueExisting = false;
      }
    }

    if (existingThreadId && continueExisting) {
      const threadId = existingThreadId;
      let previousOutputHash: string | undefined;
      if (typeof deps.threads.output === "function") {
        try {
          previousOutputHash = hashAssistantOutput(
            (await deps.threads.output({ threadId })).output,
          );
        } catch (outputError) {
          previousOutputHash = lastObservedOutputHash.get(threadId);
          deps.logger?.warn?.(
            `[dispatch] [FIX] Pre-turn threads.output lookup failed; using last observed output hash fallback: thread=${threadId} hasFallback=${Boolean(previousOutputHash)} reason=${errorMessage(outputError, "outputFailed")}`,
          );
        }
      } else {
        previousOutputHash = lastObservedOutputHash.get(threadId);
      }
      const next: Item = {
        ...item,
        status: input.nextStatus,
        prGroupId,
        seen: item.fingerprint,
        ...input.extraPatch,
      };
      await put(next);
      try {
        await deps.kv.set(prRunKey(threadId), {
          phase: input.phase,
          itemId: item.id,
          headSha: input.headSha,
          turnStarted: false,
          ...(previousOutputHash !== undefined ? { previousOutputHash } : {}),
        });
        await ensurePrThreadLineage(threadId, {
          projectId: input.route.projectId,
          folderId: input.route.folderId,
          prGroupId,
          repo: item.repo,
        });
        await deps.threads.send({
          threadId,
          input: [
            {
              type: "text",
              mentions: [],
              text: input.prompt,
            },
          ],
          mode: "start",
          model: agent.model,
          reasoningLevel: agent.reasoning,
          permissionMode: config.permission,
          pluginSubmission: {
            pluginId: "repo-pulse",
            data: { id: item.id, phase: input.phase, headSha: input.headSha },
          },
        });
      } catch (error) {
        await put(input.item);
        await clearPrRun(threadId);
        throw error;
      }
      await consumeModelBudget();
      await markDiscussionHandled(item, handledAt);
      publish();
      deps.logger?.info?.(
        `[dispatch] Phase dispatched: phase=${input.phase} repo=${item.repo} number=${item.number} sha=${shortSha(input.headSha)} thread=${threadId} continued=${continueExisting} contract=${contract} agent=${agent.provider}/${agent.model}`,
      );
      return { threadId, budgetPaused: false as const };
    }

    if (existingThreadId) await clearPrRun(existingThreadId);

    const thread = await deps.threads.spawn({
      projectId: input.route.projectId,
      environment: {
        type: "host",
        hostId: input.route.hostId,
        workspace: { type: "unmanaged", path: input.checkoutPath },
      },
      providerId: agent.provider,
      model: agent.model,
      reasoningLevel: agent.reasoning,
      permissionMode: config.permission,
      prompt: input.prompt,
      title:
        input.title ??
        (fixer
          ? `Repo Pulse fix: ${item.repo} #${item.number}`
          : `Repo Pulse PR: ${item.repo} #${item.number}`),
      pluginMetadata: {
        repo: item.repo,
        itemIds: [item.id],
        automatic: true,
        phase: input.phase,
        folderId: prGroupId,
        checkoutPath: input.checkoutPath,
        headSha: input.headSha,
      },
    });
    let placed = false;
    try {
      await deps.placementService.placeAndTrackThread({
        threadId: thread.id,
        projectId: input.route.projectId,
        folderId: input.route.folderId,
        targetFolderId: prGroupId,
        repo: item.repo,
        isPrGroup: true,
      });
      placed = true;
      await put({
        ...item,
        status: input.nextStatus,
        [threadField]: thread.id,
        prGroupId,
        seen: item.fingerprint,
        ...input.extraPatch,
      });
      await deps.kv.set(prRunKey(thread.id), {
        phase: input.phase,
        itemId: item.id,
        headSha: input.headSha,
      });
    } catch (error) {
      if (placed) {
        try {
          await deps.threads.stop({ threadId: thread.id });
        } catch {}
      }
      throw error;
    }
    await consumeModelBudget();
    await markDiscussionHandled(item, handledAt);
    publish();
    deps.logger?.info?.(
      `[dispatch] Phase dispatched: phase=${input.phase} repo=${item.repo} number=${item.number} sha=${shortSha(input.headSha)} thread=${thread.id} continued=${continueExisting} contract=${contract} agent=${agent.provider}/${agent.model}`,
    );
    return { threadId: thread.id, budgetPaused: false as const };
  }

  // Continue a reviewed PR into its next phase (merge or takeover) in the same
  // thread; if the route or checkout is unavailable, stop for the owner.
  async function continueWithPhase(input: {
    item: Item;
    patch: Partial<Item>;
    headSha: string;
    phase: PrPhase;
    riskReasons: string[];
    failureReason: string;
    buildPrompt: (checkout: string) => string;
    nextStatus?: Item["status"];
  }) {
    const config = deps.getConfig();
    const { item } = input;
    const budget = await checkModelBudget();
    if (budget.paused) {
      await put({
        ...item,
        ...input.patch,
        status: activePhase(item.status) ? "waiting" : item.status,
      });
      publish();
      return;
    }
    try {
      const rows = await deps.projectFolders.list();
      const route = resolveRoute(item.repo, config, rows);
      if (route.status !== "ready" || !route.folderId) throw Error(route.status);
      const checked = await deps.host.call(
        "inspect",
        { path: route.checkoutPath, repo: item.repo },
        { hostId: route.hostId, signal: deps.lifecycle.signal },
      );
      const prGroupId =
        item.prGroupId ??
        (
          await deps.placementService.ensurePrGroup(
            {
              projectId: route.projectId,
              folderId: route.folderId,
              hostId: route.hostId,
            },
            rows,
            config.prAutomation.prGroupName,
          )
        ).id;
      await dispatchPrPhase({
        item: { ...item, ...input.patch },
        headSha: input.headSha,
        phase: input.phase,
        prompt: input.buildPrompt(checked.path),
        route: { ...route, folderId: route.folderId },
        prGroupId,
        checkoutPath: checked.path,
        nextStatus: input.nextStatus ?? "implementing",
      });
      deps.logger?.info?.(
        `[dispatch] Dispatched ${input.phase}: ${item.repo} #${item.number} sha=${shortSha(input.headSha)}`,
      );
    } catch (error) {
      deps.logger?.warn?.(
        `[dispatch] ${input.phase} dispatch blocked: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
      );
      await put({
        ...item,
        ...input.patch,
        status: "awaiting_decision",
        riskReasons: [
          ...input.riskReasons.filter((reason) => reason !== input.failureReason),
          input.failureReason,
        ],
      });
    }
  }

  // Send the PR to the maintainer fix stage (fixer agent), at most
  // maxTakeoverRounds times; afterwards the owner decides.
  async function continueTakeover(input: {
    item: Item;
    patch: Partial<Item>;
    headSha: string;
    reason: string;
    riskReasons: string[];
  }) {
    const config = deps.getConfig();
    const { item } = input;
    const candidate: Item = { ...item, ...input.patch };
    const risk = evaluatePrRisk({
      author: candidate.author,
      owner: config.owner,
      changedFiles: candidate.prFiles ?? [],
      changedLines: candidate.prChangedLines ?? 0,
      checksState: candidate.prChecksState ?? "pending",
      checksAwaitingApproval: candidate.checksAwaitingApproval,
      reviewVerdict: "approve_auto",
      isDraft: candidate.isDraft,
      isMarketplace: false,
      ownerApprovedMergeSha: candidate.ownerApprovedMergeSha,
      headSha: input.headSha,
      policy: config.prAutomation,
    });
    const combinedReasons = [
      ...new Set([
        ...risk.reasons,
        ...input.riskReasons.filter((reason) => reason !== "untrustedAuthor"),
      ]),
    ];
    const vetoReasons = combinedReasons.filter((reason) =>
      hasTakeoverVetoReason([reason]),
    );
    if (vetoReasons.length > 0 || hasExternalProtectedPaths(candidate, config)) {
      deps.logger?.warn?.(
        `[dispatch] Maintainer takeover vetoed: ${item.repo} #${item.number} sha=${shortSha(input.headSha)} vetoReason=${vetoReasons.join(",") || "protectedPaths"}`,
      );
      await put({
        ...candidate,
        status: "awaiting_decision",
        takeoverPending: false,
        riskReasons: combinedReasons,
      });
      return;
    }
    const rounds = item.takeoverRounds ?? 0;
    if (rounds > config.prAutomation.maxTakeoverRounds) {
      await handoffToAuthor(candidate, input.headSha, "takeoverRoundLimit");
      return;
    }
    const finalizing = rounds === config.prAutomation.maxTakeoverRounds;
    const findings = input.patch.reviewFindings ?? item.reviewFindings;
    const budget = await checkModelBudget();
    if (budget.paused) {
      await put({
        ...item,
        ...input.patch,
        status: activePhase(item.status) ? "waiting" : item.status,
      });
      publish();
      return;
    }
    await continueWithPhase({
      item,
      patch: {
        ...input.patch,
        lastTakeoverSha: input.headSha,
        takeoverRounds: rounds + 1,
        takeoverPending: false,
      },
      headSha: input.headSha,
      phase: "maintainer_takeover",
      riskReasons: input.riskReasons,
      failureReason: "takeoverDispatchFailed",
      buildPrompt: (checkout) =>
        prMaintainerTakeoverPrompt({
          config,
          item,
          checkout,
          headSha: input.headSha,
          reason: input.reason,
          runTestBench: config.prAutomation.runTestBenchBeforeMerge,
          protectedPaths: config.prAutomation.protectedPaths,
          openFindings: findings,
          reviewerThreadId: item.threadId,
          round: rounds + 1,
          maxRounds: config.prAutomation.maxTakeoverRounds,
          finalizing,
        }),
    });
  }

  async function reconcilePrWithGithub(
    item: Item,
    prRun: PrRun,
    threadId: string,
  ): Promise<boolean> {
    if (item.kind !== "pr" || item.sourceRepo === "get-bb/marketplace")
      return false;
    let githubState: GithubSession | null = null;
    try {
      githubState = await createGithub(deps.lifecycle.signal);
      const { api } = githubState;
      const pull = await api.get(`/repos/${item.repo}/pulls/${item.number}`);
      const cleanReasons = (item.riskReasons ?? []).filter(
        (reason) => reason !== "takeoverBlocked",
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
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        if (release.released) {
          await put({
            ...item,
            closed: true,
            mergedAt,
            mergeCommitSha,
            releasedMergeSha: mergeCommitSha,
            takeoverPending: false,
            status: "done",
            ...(item.riskReasons ? { riskReasons: cleanReasons } : {}),
          });
          deps.logger?.info?.(
            `[dispatch] Reconciled already-released PR on GitHub: ${item.repo} #${item.number} mergeSha=${shortSha(mergeCommitSha)} tag=${release.tagName ?? "unknown"}`,
          );
          publish();
          return true;
        }
        await put({
          ...item,
          closed: true,
          mergedAt,
          mergeCommitSha,
          takeoverPending: false,
          status: "waiting",
          ...(item.riskReasons ? { riskReasons: cleanReasons } : {}),
        });
        deps.logger?.info?.(
          `[dispatch] Reconciled merged PR awaiting release on GitHub: ${item.repo} #${item.number} mergeSha=${shortSha(mergeCommitSha)}`,
        );
        publish();
        return true;
      }
      if (pull?.state === "closed") {
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        await put({
          ...item,
          closed: true,
          takeoverPending: false,
          status: "done",
          ...(item.riskReasons ? { riskReasons: cleanReasons } : {}),
        });
        deps.logger?.info?.(
          `[dispatch] Reconciled closed PR on GitHub: ${item.repo} #${item.number}`,
        );
        publish();
        return true;
      }
      if (
        prRun.phase !== "post_merge_release" &&
        prRun.phase !== "maintainer_takeover" &&
        typeof pull?.head?.sha === "string" &&
        pull.head.sha &&
        pull.head.sha !== prRun.headSha
      ) {
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        await put({
          ...item,
          headSha: pull.head.sha,
          status: "new",
        });
        deps.logger?.info?.(
          `[dispatch] Reconciled PR with moved head on GitHub: ${item.repo} #${item.number} oldSha=${shortSha(prRun.headSha)} newSha=${shortSha(pull.head.sha)}`,
        );
        publish();
        return true;
      }
      return false;
    } catch (error) {
      deps.logger?.warn?.(
        `[dispatch] GitHub failure reconciliation skipped: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
      );
      return false;
    } finally {
      if (githubState)
        try {
          await persistGithub(githubState);
        } catch {}
    }
  }

  async function redispatchPrPhase(item: Item, prRun: PrRun) {
    const config = deps.getConfig();
    if (
      prRun.phase === "maintainer_merge" ||
      prRun.phase === "green_lane_merge"
    ) {
      await mergePrByCode(item, {
        riskReasons: item.riskReasons ?? [],
        triggerRelease: true,
      });
      return;
    }
    if (prRun.phase === "post_merge_release") {
      await continueWithPhase({
        item,
        patch: {},
        headSha: prRun.headSha,
        phase: "post_merge_release",
        riskReasons: item.riskReasons ?? [],
        failureReason: "releaseDispatchFailed",
        buildPrompt: (checkout) =>
          prPostMergeReleasePrompt({
            config,
            item,
            checkout,
            mergeCommitSha: prRun.headSha,
            runTestBench: config.prAutomation.runTestBenchBeforeMerge,
          }),
      });
      return;
    }
    if (prRun.phase === "maintainer_takeover") {
      await continueWithPhase({
        item,
        patch: {},
        headSha: prRun.headSha,
        phase: "maintainer_takeover",
        riskReasons: item.riskReasons ?? [],
        failureReason: "takeoverDispatchFailed",
        buildPrompt: (checkout) =>
          prMaintainerTakeoverPrompt({
            config,
            item,
            checkout,
            headSha: prRun.headSha,
            reason: "blockingFindings",
            runTestBench: config.prAutomation.runTestBenchBeforeMerge,
            protectedPaths: config.prAutomation.protectedPaths,
            openFindings: item.reviewFindings,
            reviewerThreadId: item.threadId,
            round: item.takeoverRounds ?? 1,
            maxRounds: config.prAutomation.maxTakeoverRounds,
            finalizing: (item.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds,
          }),
      });
      return;
    }
    if (prRun.phase === "review") {
      const riskHint = evaluatePrRisk({
        author: item.author,
        owner: config.owner,
        changedFiles: item.prFiles ?? [],
        changedLines: item.prChangedLines ?? 0,
        checksState: item.prChecksState ?? "pending",
        checksAwaitingApproval: item.checksAwaitingApproval,
        reviewVerdict: "approve_auto",
        isDraft: item.isDraft,
        isMarketplace: false,
        policy: config.prAutomation,
      });
      await continueWithPhase({
        item,
        patch: {},
        headSha: prRun.headSha,
        phase: "review",
        riskReasons: riskHint.reasons,
        failureReason: "reviewDispatchFailed",
        nextStatus: "analysis",
        buildPrompt: (checkout) =>
          prReviewPrompt({
            config,
            item,
            checkout,
            headSha: prRun.headSha,
            changedFiles: item.prFiles ?? [],
            changedLines: item.prChangedLines ?? 0,
            riskReasons: riskHint.reasons,
            previousReviewedSha: item.lastReviewedSha,
            round: (item.reviewRounds ?? 0) + 1,
            maxRounds: config.prAutomation.maxReviewRounds,
            checksAwaitingApproval: item.checksAwaitingApproval,
            checksState: item.prChecksState,
            maintainerTakeover:
              (isOwnerAuthor(item.author, config.owner) ||
                Boolean(item.takeoverPending)) &&
              config.prAutomation.enabled &&
              config.prAutomation.maintainerTakeover &&
              !hasExternalProtectedPaths(item, config) &&
              !hasTakeoverVetoReason(riskHint.reasons),
            openFindings: (item.reviewFindings ?? []).filter(
              (finding) => finding.status === "open",
            ),
            ...(item.takeoverPending && item.lastTakeoverSha
              ? { maintainerFixesSince: item.lastTakeoverSha }
              : {}),
            finalizing: Boolean(item.takeoverPending) && (item.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds,
            ownerScopeApproved: item.ownerScopeApproved,
            ownerScopeApprovedSummary: item.ownerScopeApprovedSummary,
          }),
      });
      return;
    }
    if (prRun.phase === "failure_feedback") {
      await continueWithPhase({
        item,
        patch: {},
        headSha: prRun.headSha,
        phase: "failure_feedback",
        riskReasons: item.riskReasons ?? [],
        failureReason: "feedbackDispatchFailed",
        buildPrompt: (checkout) =>
          prFailureFeedbackPrompt({
            config,
            item,
            checkout,
            headSha: prRun.headSha,
            failedChecks: (item.failedCheckNames ?? []).map((name) => ({
              name,
              conclusion: "failure",
            })),
          }),
      });
    }
  }

  async function handleUnfinishedPrPhase(
    threadId: string,
    item: Item,
    prRun: PrRun,
    assistantText: string | null | undefined,
    terminalEvent: boolean,
  ): Promise<boolean> {
    if (!terminalEvent && !isProviderFailureText(assistantText)) {
      deps.logger?.info?.(
        `[dispatch] [FIX] Preserving PR run across non-terminal idle pause: phase=${prRun.phase} repo=${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
      );
      return false;
    }
    if (await reconcilePrWithGithub(item, prRun, threadId)) return true;
    const attempts = await readPrRetries(item.id, prRun.phase, prRun.headSha);
    if (attempts >= MAX_FAILURE_RETRIES) {
      await clearPrRun(threadId);
      deps.logger?.error?.(
        `[dispatch] PR phase retry limit exhausted: phase=${prRun.phase} repo=${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} attempts=${attempts}/${MAX_FAILURE_RETRIES}`,
      );
      const needsTakeoverBlocked =
        prRun.phase === "maintainer_takeover" ||
        prRun.phase === "maintainer_merge";
      await put({
        ...item,
        status: "awaiting_decision",
        ...(needsTakeoverBlocked
          ? {
              riskReasons: [
                ...(item.riskReasons ?? []).filter(
                  (reason) => reason !== "takeoverBlocked",
                ),
                "takeoverBlocked",
              ],
            }
          : {}),
      });
      publish();
      return true;
    }
    const nextAttempt = attempts + 1;
    await writePrRetries(item.id, prRun.phase, prRun.headSha, nextAttempt);
    await clearPrRun(threadId);
    deps.logger?.warn?.(
      `[dispatch] Retrying failed PR phase after GitHub check: phase=${prRun.phase} repo=${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} attempt=${nextAttempt}/${MAX_FAILURE_RETRIES}`,
    );
    await redispatchPrPhase(item, prRun);
    publish();
    return true;
  }

  async function advanceAfterTakeoverReady(savedItem: Item) {
    const config = deps.getConfig();
    if (!config.prAutomation.enabled || savedItem.kind !== "pr") return;
    let githubState: GithubSession | null = null;
    try {
      githubState = await createGithub(deps.lifecycle.signal);
      const { api } = githubState;
      const pull = await api.get(
        `/repos/${savedItem.repo}/pulls/${savedItem.number}`,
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
          .isCommitReleased(savedItem.repo, mergeCommitSha)
          .catch(() => ({ released: false as const }));
        if (release.released) {
          await put({
            ...savedItem,
            closed: true,
            mergedAt,
            mergeCommitSha,
            releasedMergeSha: mergeCommitSha,
            takeoverPending: false,
            status: "done",
          });
          deps.logger?.info?.(
            `[dispatch] Post-ready PR already merged and released: ${savedItem.repo} #${savedItem.number} mergeSha=${shortSha(mergeCommitSha)} tag=${release.tagName ?? "unknown"}`,
          );
          publish();
          return;
        }
        const mergedItem: Item = {
          ...savedItem,
          closed: true,
          mergedAt,
          mergeCommitSha,
          takeoverPending: false,
          status: "waiting",
        };
        await put(mergedItem);
        deps.logger?.info?.(
          `[dispatch] Post-ready PR merged awaiting release: ${savedItem.repo} #${savedItem.number} mergeSha=${shortSha(mergeCommitSha)}`,
        );
        if (
          config.prAutomation.autoReleaseAfterMerge ||
          config.prAutomation.autoReleaseOnMergedPr
        ) {
          scheduleRelease(mergedItem.repo);
        }
        publish();
        return;
      }
      if (pull?.state === "closed") {
        await put({
          ...savedItem,
          closed: true,
          takeoverPending: false,
          status: "done",
        });
        deps.logger?.info?.(
          `[dispatch] Post-ready PR closed without merge: ${savedItem.repo} #${savedItem.number}`,
        );
        publish();
        return;
      }
      const headSha =
        typeof pull?.head?.sha === "string" && pull.head.sha
          ? pull.head.sha
          : savedItem.headSha;
      if (!headSha) return;

      const checkRuns = await api.checkRuns(savedItem.repo, headSha);
      const commitStatus = await api.commitStatus(savedItem.repo, headSha);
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
            `/repos/${savedItem.repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
          );
          checksAwaitingApproval = (runs?.workflow_runs ?? []).some(
            (run: any) => run?.conclusion === "action_required",
          );
        } catch {}
      }
      let prFiles = savedItem.prFiles ?? [];
      let prChangedLines = savedItem.prChangedLines ?? 0;
      try {
        const files = await api.pullFiles(savedItem.repo, savedItem.number);
        prFiles = files
          .map((file) => file.filename)
          .filter((filename): filename is string => typeof filename === "string");
        prChangedLines = files.reduce((total, file) => {
          if (
            typeof file.additions === "number" ||
            typeof file.deletions === "number"
          )
            return total + (file.additions ?? 0) + (file.deletions ?? 0);
          return total + (file.changes ?? 0);
        }, 0);
      } catch {}

      const updated: Item = {
        ...savedItem,
        headSha,
        isDraft: pull?.draft === true,
        prChecksState: summary.state,
        checksAwaitingApproval,
        failedCheckNames: summary.failedChecks.map((check) => check.name),
        prFiles,
        prChangedLines,
      };
      await put(updated);

      const action = pendingTakeoverAction(updated);
      deps.logger?.info?.(
        `[dispatch] Immediate post-ready refresh: ${updated.repo} #${updated.number} sha=${shortSha(headSha)} checks=${updated.prChecksState} action=${action}`,
      );
      if (action === "wait") {
        publish();
        return;
      }

      const liveRisk = evaluatePrRisk({
        author: updated.author,
        owner: config.owner,
        changedFiles: updated.prFiles ?? [],
        changedLines: updated.prChangedLines ?? 0,
        checksState: updated.prChecksState ?? "pending",
        checksAwaitingApproval: updated.checksAwaitingApproval,
        reviewVerdict: "approve_auto",
        isDraft: updated.isDraft,
        isMarketplace: false,
        policy: config.prAutomation,
      });
      const riskReasons = [
        ...new Set([...(updated.riskReasons ?? []), ...liveRisk.reasons]),
      ];

      if (action === "merge") {
        await mergePrByCode(updated, {
          riskReasons,
          triggerRelease: true,
        });
      } else if (action === "refix") {
        await continueTakeover({
          item: updated,
          patch: { lastFeedbackSha: headSha },
          headSha,
          reason: "checksFailing",
          riskReasons,
        });
      } else {
        await continueWithPhase({
          item: updated,
          patch: {},
          headSha,
          phase: "review",
          riskReasons,
          failureReason: "reviewDispatchFailed",
          nextStatus: "analysis",
          buildPrompt: (checkout) =>
            prReviewPrompt({
              config,
              item: updated,
              checkout,
              headSha,
              changedFiles: updated.prFiles ?? [],
              changedLines: updated.prChangedLines ?? 0,
              riskReasons,
              previousReviewedSha: updated.lastReviewedSha,
              round: (updated.reviewRounds ?? 0) + 1,
              maxRounds: config.prAutomation.maxReviewRounds,
              checksAwaitingApproval: updated.checksAwaitingApproval,
              checksState: updated.prChecksState,
              maintainerTakeover:
                !hasExternalProtectedPaths(updated, config) &&
                !hasTakeoverVetoReason(riskReasons),
              openFindings: (updated.reviewFindings ?? []).filter(
                (finding) => finding.status === "open",
              ),
              maintainerFixesSince: updated.lastTakeoverSha,
              finalizing: (updated.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds,
              ownerScopeApproved: updated.ownerScopeApproved,
              ownerScopeApprovedSummary: updated.ownerScopeApprovedSummary,
            }),
        });
      }
      publish();
    } catch (error) {
      deps.logger?.warn?.(
        `[dispatch] Immediate post-ready refresh failed: ${savedItem.repo} #${savedItem.number} reason=${errorMessage(error)}`,
      );
    } finally {
      if (githubState)
        try {
          await persistGithub(githubState);
        } catch {}
    }
  }

  async function handleThreadIdleOrDone(
    threadId: string,
    assistantText: string | null | undefined,
    isActive: boolean,
    terminalEvent = false,
  ) {
    if (isActive) {
      const prRun = await readPrRun(threadId);
      if (prRun && (prRun.unfinished || prRun.turnStarted === false)) {
        await deps.kv.set(prRunKey(threadId), {
          ...prRun,
          unfinished: false,
          turnStarted: true,
        });
        if (prRun.turnStarted === false) {
          deps.logger?.info?.(
            `[dispatch] [FIX] Continued PR turn started: phase=${prRun.phase} thread=${threadId} sha=${shortSha(prRun.headSha)}`,
          );
        }
      }
      for (const item of deps.items.values()) {
        if (!ownsThread(item, threadId)) continue;
        if (prRun && item.id === prRun.itemId && prRun.unfinished) {
          const nextReasons = (item.riskReasons ?? []).filter(
            (reason) => reason !== "takeoverBlocked",
          );
          await put({
            ...item,
            status: prPhaseActiveStatus(prRun.phase),
            ...(item.riskReasons ? { riskReasons: nextReasons } : {}),
          });
        } else {
          await put(threadStatus(item, true));
        }
      }
      publish();
      return;
    }

    const prRun = await readPrRun(threadId);
    const automationItem = prRun ? deps.items.get(prRun.itemId) : undefined;
    if (
      prRun &&
      automationItem &&
      ownsThread(automationItem, threadId) &&
      isStalePreTurnOutput(prRun, assistantText)
    ) {
      if (!terminalEvent) {
        deps.logger?.info?.(
          `[dispatch] [FIX] Ignoring stale pre-turn output before continued turn started: phase=${prRun.phase} repo=${automationItem.repo} #${automationItem.number} sha=${shortSha(prRun.headSha)} thread=${threadId}`,
        );
        return;
      }
      deps.logger?.warn?.(
        `[dispatch] [FIX] Stripping stale pre-turn output on terminal thread event before turn started: phase=${prRun.phase} repo=${automationItem.repo} #${automationItem.number} sha=${shortSha(prRun.headSha)} thread=${threadId}`,
      );
      assistantText = undefined;
    }
    const hasGateBlock = hasAifGateResultBlock(assistantText);
    if (typeof assistantText === "string" && assistantText.trim()) {
      lastObservedOutputHash.set(threadId, hashAssistantOutput(assistantText));
    }
    if (prRun && automationItem && ownsThread(automationItem, threadId)) {
      const item = automationItem;
      if (prRun.phase === "failure_feedback") {
        const result = prCompletion(assistantText);
        if (result === "feedback_sent") {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
          await put({
            ...item,
            status: "waiting",
            lastFeedbackSha: prRun.headSha,
          });
          deps.logger?.info?.(
            `[dispatch] PR failure feedback sent: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        } else {
          if (
            await handleUnfinishedPrPhase(
              threadId,
              item,
              prRun,
              assistantText,
              terminalEvent,
            )
          )
            return;
          await deferOrClearPrRun(threadId, prRun, terminalEvent);
          await put({ ...item, status: "awaiting_decision" });
          deps.logger?.warn?.(
            `[dispatch] PR failure feedback unfinished: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
          if (!result && hasGateBlock)
            deps.logger?.warn?.(
              `[dispatch] ${prRun.phase} had aif-gate-result without REPO_PULSE_RESULT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
            );
        }
        publish();
        return;
      }

      if (prRun.phase === "review") {
        const parsedVerdict = parseReviewVerdict(assistantText);
        const parsedOwnerSummary = parseOwnerSummary(
          assistantText,
          prRun.headSha,
        );
        if (!parsedVerdict && hasGateBlock)
          deps.logger?.warn?.(
            `[dispatch] PR review had aif-gate-result without REPO_PULSE_VERDICT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
          );
        const config = deps.getConfig();
        const isOwner = isOwnerAuthor(item.author, config.owner);
        const externalProtected = hasExternalProtectedPaths(item, config);
        const preRisk = evaluatePrRisk({
          author: item.author,
          owner: config.owner,
          changedFiles: item.prFiles ?? [],
          changedLines: item.prChangedLines ?? 0,
          checksState: item.prChecksState ?? "pending",
          checksAwaitingApproval: item.checksAwaitingApproval,
          reviewVerdict: "approve_auto",
          isDraft: item.isDraft,
          isMarketplace: false,
          ownerApprovedMergeSha: item.ownerApprovedMergeSha,
          headSha: prRun.headSha,
          policy: config.prAutomation,
        });
        const gate = evaluateReviewGate({
          text: assistantText,
          verdict: parsedVerdict,
          round: (item.reviewRounds ?? 0) + 1,
          maxRounds: config.prAutomation.maxReviewRounds,
          headSha: prRun.headSha,
          previousFindings: item.reviewFindings,
          maintainerTakeover:
            config.prAutomation.enabled &&
            config.prAutomation.maintainerTakeover &&
            !externalProtected &&
            !hasTakeoverVetoReason(preRisk.reasons),
        });
        const verdict = gate.reason === "unverifiedPreviousFindings" && item.takeoverPending && (item.takeoverRounds ?? 0) > config.prAutomation.maxTakeoverRounds ? "request_changes" : gate.verdict;
        if (!verdict) {
          if (
            await handleUnfinishedPrPhase(
              threadId,
              item,
              prRun,
              assistantText,
              terminalEvent,
            )
          )
            return;
        }
        if (gate.openCount === 0 && verdict !== "approve_auto")
          deps.logger?.warn?.(
            `[dispatch] PR review gate has openCount=0 with non-approval verdict: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} verdict=${verdict ?? "unparsed"} openCount=${gate.openCount}`,
          );
        const findingFields: Partial<Item> = {
          ...(gate.findings.length > 0
            ? { reviewFindings: gate.findings }
            : {}),
        };
        if (gate.reason === "unverifiedPreviousFindings")
          deps.logger?.warn?.(
            `[dispatch] PR review omitted previous finding verification: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} open=${gate.openCount}`,
          );
        if (!item.headSha || item.headSha !== prRun.headSha) {
          await clearPrRun(threadId);
          deps.logger?.warn?.(
            `[dispatch] Blocked auto-merge because PR head SHA changed during review: ${item.repo} #${item.number} reviewed=${shortSha(prRun.headSha)} current=${shortSha(item.headSha ?? "unknown")}`,
          );
          await put({
            ...item,
            ...findingFields,
            lastReviewedSha: prRun.headSha,
            ...(verdict && verdict !== "approve_auto"
              ? { reviewRounds: (item.reviewRounds ?? 0) + 1 }
              : {}),
            ...(verdict ? { reviewVerdict: verdict } : {}),
            riskReasons: ["headShaChanged"],
            status: "awaiting_decision",
          });
          publish();
          return;
        }
        if (verdict) {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        } else await deferOrClearPrRun(threadId, prRun, terminalEvent);
        const risk = evaluatePrRisk({
          author: item.author,
          owner: config.owner,
          changedFiles: item.prFiles ?? [],
          changedLines: item.prChangedLines ?? 0,
          checksState: item.prChecksState ?? "pending",
          checksAwaitingApproval: item.checksAwaitingApproval,
          reviewVerdict: verdict,
          isDraft: item.isDraft,
          isMarketplace: false,
          ownerApprovedMergeSha: item.ownerApprovedMergeSha,
          headSha: prRun.headSha,
          policy: config.prAutomation,
        });
        const effectiveReasons =
          gate.reason === "unverifiedPreviousFindings" &&
          !risk.reasons.includes("unverifiedPreviousFindings")
            ? [...risk.reasons, "unverifiedPreviousFindings"]
            : risk.reasons;
        deps.logger?.info?.(
          `[dispatch] PR review finished: ${item.repo} #${item.number} verdict=${verdict ?? "unparsed"} eligible=${risk.eligibleForAutoMerge} reasons=${effectiveReasons.join(",") || "none"} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock} parser=${gate.parserMode} mode=${gate.effectiveRoundMode} open=${gate.openCount} resolved=${gate.resolvedCount} new=${gate.newBlockingCount} downgraded=${gate.downgradedToAdvisories}`,
        );
        const nextReviewRounds =
          verdict && verdict !== "approve_auto"
            ? (item.reviewRounds ?? 0) + 1
            : (item.reviewRounds ?? 0);
        const baseFields: Partial<Item> = {
          ...findingFields,
          ...(parsedOwnerSummary ? { ownerSummary: parsedOwnerSummary } : {}),
          lastReviewedSha: prRun.headSha,
          ...(verdict && verdict !== "approve_auto"
            ? { reviewRounds: nextReviewRounds }
            : {}),
          ...(verdict ? { reviewVerdict: verdict } : {}),
          riskReasons: effectiveReasons,
        };

        const canTakeover =
          config.prAutomation.enabled &&
          config.prAutomation.maintainerTakeover &&
          !externalProtected &&
          !hasTakeoverVetoReason(effectiveReasons);

        if (
          item.takeoverPending &&
          (verdict === "approve_auto" || verdict === "request_changes")
        ) {
          // Independent verification of the maintainer agent's fixes.
          if (verdict === "approve_auto")
            await mergePrByCode(item, {
              patch: baseFields,
              riskReasons: effectiveReasons,
              triggerRelease: true,
            });
          else
            await continueTakeover({
              item,
              patch: baseFields,
              headSha: prRun.headSha,
              reason: "blockingFindings",
              riskReasons: effectiveReasons,
            });
        } else if (verdict === "approve_auto" && risk.eligibleForAutoMerge) {
          deps.logger?.info?.(
            `[dispatch] Verified PR head SHA pin before code squash merge: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
          );
          await mergePrByCode(item, {
            patch: baseFields,
            riskReasons: effectiveReasons,
            triggerRelease: true,
          });
        } else if (verdict === "approve_auto" && canTakeover) {
          await continueTakeover({
            item,
            patch: baseFields,
            headSha: prRun.headSha,
            reason: "cleanReviewBlockedByPolicy",
            riskReasons: effectiveReasons,
          });
        } else if (verdict === "request_changes") {
          const openFindings = gate.findings.filter(
            (finding) => finding.status === "open",
          );
          let immediateReason: TakeoverReason | undefined;
          if (canTakeover) {
            if (isOwner) {
              immediateReason = "ownerPr";
            } else if (item.authorRequestedTakeover === true) {
              immediateReason = "authorRequested";
            } else if (
              reviewRoundLimitReached(nextReviewRounds, config.prAutomation)
            ) {
              immediateReason = "reviewRoundLimit";
            } else if (
              openFindings.length === 1 &&
              openFindings[0].source === "code" &&
              nextReviewRounds >= 2
            ) {
              immediateReason = "minorFix";
            }
          }
          if (immediateReason) {
            deps.logger?.info?.(
              `[orchestrator] Triggered maintainer takeover: ${item.repo} #${item.number} reason=${immediateReason} sha=${shortSha(prRun.headSha)}`,
            );
            await continueTakeover({
              item,
              patch: baseFields,
              headSha: prRun.headSha,
              reason: immediateReason,
              riskReasons: effectiveReasons,
            });
          } else {
            const waitingSince = new Date().toISOString();
            await put({
              ...item,
              ...baseFields,
              status: "waiting",
              waitingSince,
            });
            deps.logger?.info?.(
              `[orchestrator] Waiting for author after review: ${item.repo} #${item.number} round=${nextReviewRounds} waitingSince=${waitingSince} sha=${shortSha(prRun.headSha)}`,
            );
          }
        } else {
          const vetoReasons = effectiveReasons.filter((reason) =>
            hasTakeoverVetoReason([reason]),
          );
          if (verdict === "approve_auto" && vetoReasons.length > 0)
            deps.logger?.warn?.(
              `[dispatch] PR auto-merge and takeover vetoed: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} vetoReason=${vetoReasons.join(",")}`,
            );
          else if (!verdict || verdict === "approve_auto")
            deps.logger?.warn?.(
              `[dispatch] PR auto-merge skipped: ${item.repo} #${item.number} reasons=${effectiveReasons.join(",") || "unparsedVerdict"}`,
            );
          const {
            ownerScopeApproved: _ownerScopeApproved,
            ownerScopeApprovedSummary: _ownerScopeApprovedSummary,
            ownerScopeApprovedSha: _ownerScopeApprovedSha,
            ...itemWithoutScopeApproval
          } = item;
          const parkedBase =
            verdict === "needs_owner" && item.ownerScopeApproved
              ? itemWithoutScopeApproval
              : item;
          await put({
            ...parkedBase,
            ...baseFields,
            status: "awaiting_decision",
            ...(item.takeoverPending ? { takeoverPending: false } : {}),
          });
        }
        publish();
        return;
      }

      if (
        prRun.phase === "maintainer_takeover" &&
        prCompletion(assistantText) === "ready"
      ) {
        // Fixes are pushed; the independent reviewer verifies the new head
        // before the maintainer merge stage may merge it.
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        const nextReasons = (item.riskReasons ?? []).filter(
          (reason) => reason !== "takeoverBlocked",
        );
        const savedItem: Item = {
          ...item,
          status: "waiting",
          takeoverPending: true,
          ...(item.riskReasons ? { riskReasons: nextReasons } : {}),
        };
        await put(savedItem);
        deps.logger?.info?.(
          `[dispatch] Maintainer fixes ready for verification: ${item.repo} #${item.number} startSha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
        );
        publish();
        await advanceAfterTakeoverReady(savedItem);
        return;
      }

      if (prRun.phase === "maintainer_merge") {
        const result = prCompletion(assistantText);
        if (result === "done") {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
          const nextReasons = (item.riskReasons ?? []).filter(
            (reason) => reason !== "takeoverBlocked",
          );
          await put({
            ...item,
            status: "done",
            takeoverPending: false,
            ...(item.riskReasons ? { riskReasons: nextReasons } : {}),
            ...(item.mergeCommitSha
              ? { releasedMergeSha: item.mergeCommitSha }
              : {}),
          });
          deps.logger?.info?.(
            `[dispatch] Maintainer merge merged and released: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        } else if (result === "needs_fix") {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
          deps.logger?.warn?.(
            `[dispatch] Maintainer merge found PR defects, back to fixer: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
          );
          await continueTakeover({
            item,
            patch: {},
            headSha: prRun.headSha,
            reason: "checksFailing",
            riskReasons: item.riskReasons ?? [],
          });
        } else {
          if (
            await handleUnfinishedPrPhase(
              threadId,
              item,
              prRun,
              assistantText,
              terminalEvent,
            )
          )
            return;
          await deferOrClearPrRun(threadId, prRun, terminalEvent);
          await put({
            ...item,
            status: "awaiting_decision",
            riskReasons: [
              ...(item.riskReasons ?? []).filter(
                (reason) => reason !== "takeoverBlocked",
              ),
              "takeoverBlocked",
            ],
          });
          deps.logger?.warn?.(
            `[dispatch] Maintainer merge unfinished: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        }
        publish();
        return;
      }

      if (prRun.phase === "maintainer_takeover") {
        const result = prCompletion(assistantText);
        if (result === "done") {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
          const nextReasons = (item.riskReasons ?? []).filter(
            (reason) => reason !== "takeoverBlocked",
          );
          await put({
            ...item,
            status: "done",
            ...(item.riskReasons ? { riskReasons: nextReasons } : {}),
            ...(item.mergeCommitSha
              ? { releasedMergeSha: item.mergeCommitSha }
              : {}),
          });
          deps.logger?.info?.(
            `[dispatch] Maintainer takeover merged and released: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        } else {
          if (
            await handleUnfinishedPrPhase(
              threadId,
              item,
              prRun,
              assistantText,
              terminalEvent,
            )
          )
            return;
          await deferOrClearPrRun(threadId, prRun, terminalEvent);
          await put({
            ...item,
            status: "awaiting_decision",
            riskReasons: [
              ...(item.riskReasons ?? []).filter(
                (reason) => reason !== "takeoverBlocked",
              ),
              "takeoverBlocked",
            ],
          });
          deps.logger?.warn?.(
            `[dispatch] Maintainer takeover unfinished: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
          if (!result && hasGateBlock)
            deps.logger?.warn?.(
              `[dispatch] ${prRun.phase} had aif-gate-result without REPO_PULSE_RESULT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
            );
        }
        publish();
        return;
      }

      if (prRun.phase === "main_fix") {
        const result = prCompletion(assistantText);
        if (result === "done") await clearPrRun(threadId);
        else await deferOrClearPrRun(threadId, prRun, terminalEvent);
        await put({
          ...item,
          lastFixSha: prRun.headSha,
          status: item.closed
            ? "done"
            : result === "done"
              ? "waiting"
              : "awaiting_decision",
        });
        if (result === "done")
          deps.logger?.info?.(
            `[dispatch] Main branch fix PR prepared: ${item.repo} run=${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        else
          deps.logger?.warn?.(
            `[dispatch] Main branch fix unfinished: ${item.repo} run=${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        if (!result && hasGateBlock)
          deps.logger?.warn?.(
            `[dispatch] ${prRun.phase} had aif-gate-result without REPO_PULSE_RESULT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
          );
        publish();
        return;
      }

      if (prRun.phase === "post_merge_release") {
        const result = prCompletion(assistantText);
        if (result === "done") {
          await clearPrRun(threadId);
          await clearPrRetries(item.id, prRun.phase, prRun.headSha);
          await put({
            ...item,
            status: "done",
            releasedMergeSha: prRun.headSha,
          });
          deps.logger?.info?.(
            `[dispatch] Post-merge release finished: ${item.repo} #${item.number} mergeSha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
        } else {
          if (
            await handleUnfinishedPrPhase(
              threadId,
              item,
              prRun,
              assistantText,
              terminalEvent,
            )
          )
            return;
          await deferOrClearPrRun(threadId, prRun, terminalEvent);
          await put({ ...item, status: "awaiting_decision" });
          deps.logger?.warn?.(
            `[dispatch] Post-merge release unfinished: ${item.repo} #${item.number} mergeSha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
          );
          if (!result && hasGateBlock)
            deps.logger?.warn?.(
              `[dispatch] ${prRun.phase} had aif-gate-result without REPO_PULSE_RESULT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
            );
        }
        publish();
        return;
      }

      const result = prCompletion(assistantText);
      if (result === "done") {
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        await put({
          ...item,
          status: "done",
          ...(item.mergeCommitSha
            ? { releasedMergeSha: item.mergeCommitSha }
            : {}),
        });
        deps.logger?.info?.(
          `[dispatch] Green-lane merge finished: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
        );
      } else if (result === "feedback_sent") {
        await clearPrRun(threadId);
        await clearPrRetries(item.id, prRun.phase, prRun.headSha);
        await put({
          ...item,
          status: "waiting",
          lastFeedbackSha: prRun.headSha,
        });
        deps.logger?.info?.(
          `[dispatch] Green-lane test feedback sent: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
        );
      } else {
        if (
          await handleUnfinishedPrPhase(
            threadId,
            item,
            prRun,
            assistantText,
            terminalEvent,
          )
        )
          return;
        await deferOrClearPrRun(threadId, prRun, terminalEvent);
        await put({ ...item, status: "awaiting_decision" });
        deps.logger?.warn?.(
          `[dispatch] Green-lane merge unfinished: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)} hasGateBlock=${hasGateBlock}`,
        );
        if (!result && hasGateBlock)
          deps.logger?.warn?.(
            `[dispatch] ${prRun.phase} had aif-gate-result without REPO_PULSE_RESULT: ${item.repo} #${item.number} sha=${shortSha(prRun.headSha)}`,
          );
      }
      publish();
      return;
    }

    if (prRun) await clearPrRun(threadId);
    const result = completion(assistantText);
    const matched: Item[] = [];
    for (const item of deps.items.values())
      if (item.threadId === threadId) {
        matched.push(item);
        await put(threadStatus(item, false, result));
      }
    if (matched.length > 0)
      deps.logger?.info?.(
        `[dispatch] Thread idle reconciled: thread=${threadId} items=${matched.length} result=${result ?? "none"} hasGateBlock=${hasGateBlock}`,
      );
    if (
      !result &&
      hasGateBlock &&
      matched.some((entry) => entry.status === "implementing")
    )
      deps.logger?.warn?.(
        `[dispatch] Implementing thread had aif-gate-result without REPO_PULSE_RESULT: thread=${threadId} items=${matched.length}`,
      );
    publish();
  }

  async function reconcile() {
    const handled = new Set<string>();
    for (const item of [...deps.items.values()]) {
      const ids = itemThreadIds(item);
      if (ids.length === 0) continue;
      if (!activePhase(item.status)) {
        // Recover PR phases parked after an intermediate idle (for example,
        // update_environment_directory switching to a worktree) once the thread
        // resumes or finishes with a terminal marker.
        if (item.status !== "awaiting_decision") continue;
        try {
          let pendingTarget: string | undefined;
          let pendingRun: PrRun | undefined;
          for (const id of ids) {
            const run = await readPrRun(id);
            if (run?.unfinished && run.itemId === item.id) {
              pendingTarget = id;
              pendingRun = run;
              break;
            }
          }
          if (!pendingTarget || !pendingRun || handled.has(pendingTarget))
            continue;
          const thread = await deps.threads.get({ threadId: pendingTarget });
          if (isActiveThread(thread.status)) {
            handled.add(pendingTarget);
            await handleThreadIdleOrDone(pendingTarget, undefined, true);
            continue;
          }
          let output: string | null | undefined;
          try {
            output = (await deps.threads.output({ threadId: pendingTarget }))
              .output;
          } catch {}
          if (
            !isStalePreTurnOutput(pendingRun, output) &&
            hasTerminalPrOutput(pendingRun.phase, output)
          ) {
            handled.add(pendingTarget);
            await handleThreadIdleOrDone(pendingTarget, output, false);
          }
        } catch {}
        continue;
      }
      try {
        // A PR can own a reviewer and a fixer thread; it is finished only when
        // neither runs, and the thread holding the PR phase reports for it.
        const idle: string[] = [];
        let running = false;
        for (const id of ids) {
          const thread = await deps.threads.get({ threadId: id });
          if (isActiveThread(thread.status)) {
            running = true;
            const run = await readPrRun(id);
            if (run && run.turnStarted === false) {
              await deps.kv.set(prRunKey(id), { ...run, turnStarted: true });
            }
          } else idle.push(id);
        }
        if (running) continue;
        let target: string | undefined;
        let prRun: PrRun | undefined;
        for (const id of idle) {
          prRun = await readPrRun(id);
          if (prRun) {
            target = id;
            break;
          }
        }
        target ??= item.threadId ?? idle[0];
        if (!target || handled.has(target)) continue;
        handled.add(target);
        let output: string | null | undefined;
        if (prRun || item.status === "implementing") {
          try {
            output = (await deps.threads.output({ threadId: target })).output;
          } catch {}
        }
        await handleThreadIdleOrDone(target, output, false);
      } catch {
        const current = deps.items.get(item.id);
        if (current && activePhase(current.status))
          await put(threadStatus(current, false));
      }
    }
  }

  async function handleThreadEvent(
    event:
      | "thread.active"
      | "thread.idle"
      | "thread.failed"
      | "thread.archived"
      | "thread.deleted"
      | "interaction.pending",
    payload: {
      thread: { id: string };
      lastAssistantText?: string | null;
    },
  ) {
    if (event === "interaction.pending") {
      publish();
      return;
    }
    await handleThreadIdleOrDone(
      payload.thread.id,
      payload.lastAssistantText,
      event === "thread.active",
      event === "thread.failed" ||
        event === "thread.archived" ||
        event === "thread.deleted",
    );
  }

  return {
    readPrRetries,
    writePrRetries,
    clearPrRetries,
    readPrRun,
    clearPrRun,
    attachActivePrRun,
    deferOrClearPrRun,
    ensurePrThreadLineage,
    dispatchPrPhase,
    continueWithPhase,
    continueTakeover,
    reconcilePrWithGithub,
    redispatchPrPhase,
    handleUnfinishedPrPhase,
    advanceAfterTakeoverReady,
    handleThreadIdleOrDone,
    reconcile,
    handleThreadEvent,
  };
}

export type PrThreadRunner = ReturnType<typeof createPrThreadRunner>;
