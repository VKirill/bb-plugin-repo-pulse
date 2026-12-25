import type { Item } from "../../../activity/index";
import { collectFailedCheckExcerpts } from "../../../checks/server/index";
import { summarizePrChecks } from "../../../checks/index";
import {
  decideNextPrAction,
  evaluatePrRisk,
  hasTakeoverVetoReason,
  isPrAutomationCandidate,
} from "../../../policy/index";
import { resolveRoute, type Section } from "../../../placement/index";
import {
  activePhase,
  prFailureFeedbackPrompt,
  prMainFixPrompt,
  prMaintainerTakeoverPrompt,
  prPostMergeReleasePrompt,
  prReviewPrompt,
} from "../../../review/index";
import type { DispatchServiceDependencies } from "./dispatch-service";
import {
  errorMessage,
  isActiveThread,
  itemThreadIds,
  shortSha,
  type GithubSession,
  type PrThreadRunner,
  type ReadyRoute,
} from "./pr-thread-runner";

const LEGACY_TAKEOVER_RECOVERY_KEY = "legacy-takeover-recovery:v1";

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
  prThreadRunner: PrThreadRunner;
};

export function createPrOrchestrator(ctx: PrOrchestratorContext) {
  const {
    deps,
    put,
    publish,
    displayItem,
    createGithub,
    persistGithub,
    repositoryBusy,
    prThreadRunner,
  } = ctx;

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

  async function runPrAutomation() {
    const config = deps.getConfig();
    if (!config.prAutomation.enabled) return;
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
    const github = async () => {
      githubState ??= await createGithub(deps.lifecycle.signal);
      return githubState;
    };

    try {
      await recoverLegacyTakeoverBlockedPrs(github);
      const repos = new Set<string>();
      const candidates = [...deps.items.values()].filter(
        isPrAutomationCandidate,
      );
      await closeResolvedPrDiscussions();
      for (const item of candidates) {
        if (repos.has(item.repo)) continue;
        const display = displayItem(item);
        if (display.ignored) continue;
        const active = activePhase(item.status);

        if (item.kind === "ci") {
          const decision = decideNextPrAction({
            item,
            ignored: Boolean(display.ignored),
            active,
            config,
          });
          if (decision.kind !== "main_fix") continue;
          const ciRoute = resolveRoute(item.repo, config, rows);
          if (ciRoute.status !== "ready" || !ciRoute.folderId) {
            deps.logger?.warn?.(
              `[dispatch] Main fix route unavailable: ${item.repo} status=${ciRoute.status}`,
            );
            continue;
          }
          repos.add(item.repo);
          try {
            if (await repositoryBusy(item.repo)) continue;
            const checked = await deps.host.call(
              "inspect",
              { path: ciRoute.checkoutPath, repo: item.repo },
              { hostId: ciRoute.hostId, signal: deps.lifecycle.signal },
            );
            const prGroup = await deps.placementService.ensurePrGroup(
              {
                projectId: ciRoute.projectId,
                folderId: ciRoute.folderId,
                hostId: ciRoute.hostId,
              },
              rows,
              config.prAutomation.prGroupName,
            );
            await prThreadRunner.dispatchPrPhase({
              item,
              headSha: decision.headSha,
              phase: "main_fix",
              prompt: prMainFixPrompt({
                config,
                item,
                checkout: checked.path,
                headSha: decision.headSha,
              }),
              route: { ...ciRoute, folderId: ciRoute.folderId },
              prGroupId: prGroup.id,
              checkoutPath: checked.path,
              nextStatus: "implementing",
              title: `Repo Pulse CI fix: ${item.repo} ${shortSha(decision.headSha)}`,
            });
            deps.logger?.info?.(
              `[dispatch] Dispatched main branch fix: ${item.repo} run=${item.number} sha=${shortSha(decision.headSha)}`,
            );
          } catch (error) {
            deps.logger?.error?.(
              `[dispatch] Main branch fix failed: ${item.repo} run=${item.number} reason=${errorMessage(error)}`,
            );
          }
          continue;
        }

        const route = resolveRoute(item.repo, config, rows);
        if (route.status !== "ready" || !route.folderId) {
          deps.logger?.warn?.(
            `[dispatch] PR automation route unavailable: ${item.repo} status=${route.status}`,
          );
          continue;
        }

        const decision = decideNextPrAction({
          item,
          ignored: Boolean(display.ignored),
          active,
          config,
        });
        if (decision.kind === "skip") continue;

        if (decision.kind === "pending_takeover") {
          repos.add(item.repo);
          try {
            if (await repositoryBusy(item.repo)) continue;
            if (decision.action === "merge")
              await prThreadRunner.continueMaintainerMerge({
                item,
                patch: {},
                headSha: decision.headSha,
                riskReasons: decision.riskReasons,
              });
            else if (decision.action === "refix")
              await prThreadRunner.continueTakeover({
                item,
                patch: { lastFeedbackSha: decision.headSha },
                headSha: decision.headSha,
                reason: "checksFailing",
                riskReasons: decision.riskReasons,
              });
            else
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
                    riskLaneHint: "yellow_lane",
                    riskReasons: decision.riskReasons,
                    previousReviewedSha: item.lastReviewedSha,
                    round: (item.reviewRounds ?? 0) + 1,
                    maxRounds: config.prAutomation.maxReviewRounds,
                    checksAwaitingApproval: item.checksAwaitingApproval,
                    checksState: item.prChecksState,
                    maintainerTakeover: !hasTakeoverVetoReason(
                      decision.riskReasons,
                    ),
                    reviewStrategy: config.prAutomation.reviewStrategy,
                    openFindings: (item.reviewFindings ?? []).filter(
                      (finding) => finding.status === "open",
                    ),
                    maintainerFixesSince: item.lastTakeoverSha,
                  }),
              });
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

        if (decision.kind === "park_review_round_limit") {
          // Stop the reviewer/author ping-pong: the owner decides whether the
          // maintainer finishes the PR or it is declined.
          await put({
            ...item,
            ...decision.rereviewPatch,
            status: "awaiting_decision",
            riskLane: "yellow_lane",
            riskReasons: [
              ...(item.riskReasons ?? []).filter(
                (reason) => reason !== "reviewRoundLimit",
              ),
              "reviewRoundLimit",
            ],
          });
          publish();
          deps.logger?.warn?.(
            `[dispatch] PR review round limit reached: ${item.repo} #${item.number} rounds=${item.reviewRounds ?? 0} max=${config.prAutomation.maxReviewRounds} sha=${shortSha(decision.headSha ?? "unknown")}`,
          );
          continue;
        }

        repos.add(item.repo);

        try {
          if (await repositoryBusy(item.repo)) continue;
          if (decision.kind === "park_takeover_round_limit") {
            await put({
              ...item,
              ...decision.rereviewPatch,
              status: "awaiting_decision",
              takeoverPending: false,
              riskLane: "yellow_lane",
              riskReasons: [
                ...(item.riskReasons ?? []).filter(
                  (reason) => reason !== "takeoverRoundLimit",
                ),
                "takeoverRoundLimit",
              ],
            });
            publish();
            deps.logger?.warn?.(
              `[dispatch] Maintainer round limit reached: ${item.repo} #${item.number} rounds=${decision.takeoverRounds} max=${config.prAutomation.maxTakeoverRounds} sha=${shortSha(decision.headSha)}`,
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

          if (decision.kind === "post_merge_release") {
            const prompt = prPostMergeReleasePrompt({
              config,
              item,
              checkout: checked.path,
              mergeCommitSha: decision.mergeCommitSha,
              runTestBench: config.prAutomation.runTestBenchBeforeMerge,
            });
            await prThreadRunner.dispatchPrPhase({
              item,
              headSha: decision.mergeCommitSha,
              phase: "post_merge_release",
              prompt,
              route: readyRoute,
              prGroupId: prGroup.id,
              checkoutPath: checked.path,
              nextStatus: "implementing",
            });
            deps.logger?.info?.(
              `[dispatch] Dispatched PR post-merge release: ${item.repo} #${item.number} mergeSha=${shortSha(decision.mergeCommitSha)}`,
            );
            continue;
          }

          if (decision.kind === "maintainer_takeover") {
            await prThreadRunner.dispatchPrPhase({
              item,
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
            deps.logger?.info?.(
              `[dispatch] Dispatched maintainer takeover: ${item.repo} #${item.number} reason=${decision.reason} sha=${shortSha(decision.headSha)}`,
            );
            continue;
          }

          if (decision.kind === "failure_feedback") {
            const { api } = await github();
            let failedChecks: Awaited<
              ReturnType<typeof collectFailedCheckExcerpts>
            > = [];
            let summaryChecks: {
              name: string;
              id?: number;
              detailsUrl?: string;
              conclusion: string;
            }[] = [];
            let checkRuns: any[] | null = null;
            try {
              checkRuns = await api.checkRuns(item.repo, decision.headSha);
            } catch (error) {
              deps.logger?.warn?.(
                `[dispatch] Failed to fetch check-runs for failure excerpts: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
              );
              checkRuns = null;
            }
            if (checkRuns) {
              let commitStatus: { state?: string } | null = null;
              try {
                commitStatus = await api.commitStatus(
                  item.repo,
                  decision.headSha,
                );
              } catch (error) {
                deps.logger?.warn?.(
                  `[dispatch] Failed to fetch commit status for failure excerpts: ${item.repo} #${item.number} reason=${errorMessage(error)}`,
                );
              }
              summaryChecks = summarizePrChecks(
                decision.headSha,
                checkRuns,
                commitStatus,
                config.prAutomation.requiredChecks,
              ).failedChecks;
            }
            if (!summaryChecks.length)
              summaryChecks = (item.failedCheckNames ?? []).map((name) => ({
                name,
                conclusion: "failure",
              }));
            if (summaryChecks.length)
              failedChecks = await collectFailedCheckExcerpts(
                { github: api, logger: deps.logger },
                item.repo,
                summaryChecks,
              );
            const prompt = prFailureFeedbackPrompt({
              config,
              item,
              checkout: checked.path,
              headSha: decision.headSha,
              failedChecks,
            });
            await prThreadRunner.dispatchPrPhase({
              item,
              headSha: decision.headSha,
              phase: "failure_feedback",
              prompt,
              route: readyRoute,
              prGroupId: prGroup.id,
              checkoutPath: checked.path,
              nextStatus: "implementing",
            });
            deps.logger?.info?.(
              `[dispatch] Dispatched PR failure feedback: ${item.repo} #${item.number} sha=${shortSha(decision.headSha)}`,
            );
            continue;
          }

          if (decision.kind === "review") {
            const prompt = prReviewPrompt({
              config,
              item,
              checkout: checked.path,
              headSha: decision.headSha,
              changedFiles: item.prFiles ?? [],
              changedLines: item.prChangedLines ?? 0,
              riskLaneHint: decision.riskHint.lane,
              riskReasons: decision.riskHint.reasons,
              previousReviewedSha: item.lastReviewedSha,
              round: (item.reviewRounds ?? 0) + 1,
              maxRounds: config.prAutomation.maxReviewRounds,
              checksAwaitingApproval: item.checksAwaitingApproval,
              checksState: item.prChecksState,
              maintainerTakeover:
                config.prAutomation.enabled &&
                config.prAutomation.maintainerTakeover &&
                !hasTakeoverVetoReason(decision.riskHint.reasons),
              reviewStrategy: config.prAutomation.reviewStrategy,
              openFindings: (item.reviewFindings ?? []).filter(
                (finding) => finding.status === "open",
              ),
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
            deps.logger?.info?.(
              `[dispatch] Dispatched PR AI Factory review: ${item.repo} #${item.number} sha=${shortSha(decision.headSha)}`,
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
  }

  return {
    recoverLegacyTakeoverBlockedPrs,
    closeResolvedPrDiscussions,
    markDiscussionHandled,
    runPrAutomation,
  };
}

export type PrOrchestrator = ReturnType<typeof createPrOrchestrator>;
