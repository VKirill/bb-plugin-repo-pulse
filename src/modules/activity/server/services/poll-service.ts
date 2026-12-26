import {
  failedCheck,
  gateStep,
  maintainerGateOnly,
  summarizePrChecks,
} from "../../../checks/index";
import type { Config } from "../../../settings/index";
import {
  actionable,
  githubItem,
  hasAuthorTakeoverRequest,
  marketplaceRepo,
  mergeItem,
  type Item,
} from "../../models/item";
import { Github } from "../repositories/github-client";
import type {
  ActivityMeta,
  ItemRepository,
} from "../repositories/item-repository";

export type MarketplaceAlias = { repo: string; names: string[] };

export type PollPluginInventory = {
  aliases: MarketplaceAlias[];
  activePlugins: ReadonlySet<string>;
  inactivePlugins: ReadonlySet<string>;
};

export type PollLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
};

export type PollServiceDependencies = {
  items: Map<string, Item>;
  archivedRepos: Set<string>;
  repository: ItemRepository;
  getConfig: () => Config;
  saveConfig: (config: Config) => Promise<void>;
  scanCheckouts: (input: {
    hostId: string;
    root: string;
    signal: AbortSignal;
  }) => Promise<Record<string, string>>;
  resolveGithubToken: () => Promise<string | undefined>;
  loadInstalled: (repos?: string[]) => Promise<PollPluginInventory>;
  reconcile?: () => Promise<void>;
  publish?: () => void;
  publishNewItems?: (count: number) => void;
  runAutomatic?: () => Promise<void>;
  fetcher?: typeof fetch;
  lifecycleSignal?: AbortSignal;
  logger?: PollLogger;
};

export type PollResult = ActivityMeta & {
  items: Item[];
  count: number;
  newCount: number;
  repositories: number;
};

const emptyInventory = (): PollPluginInventory => ({
  aliases: [],
  activePlugins: new Set<string>(),
  inactivePlugins: new Set<string>(),
});

const errorMessage = (error: unknown, fallback = "pollFailed") =>
  error instanceof Error ? error.message : fallback;

const isRateLimitError = (error: unknown) =>
  error instanceof Error &&
  /^(?:anonymousLimit|rateLimit|searchRateLimit|graphqlRateLimit)$/.test(
    error.message,
  );

export function createPollService(deps: PollServiceDependencies) {
  let inventory = emptyInventory();

  async function put(item: Item) {
    deps.items.set(item.id, item);
    await deps.repository.saveItem(item);
  }

  function makeDisplayItem(config: Config) {
    const watching = (repo: string) =>
      !inventory.inactivePlugins.has(repo.toLowerCase()) &&
      !deps.archivedRepos.has(repo.toLowerCase()) &&
      !config.excludedRepositories.some(
        (r) => r.toLowerCase() === repo.toLowerCase(),
      );
    return (item: Item): Item => ({
      ...item,
      ignored:
        item.sourceRepo === "get-bb/marketplace"
          ? config.excludedRepositories.some(
              (r) => r.toLowerCase() === item.repo.toLowerCase(),
            )
          : !watching(item.repo) ||
            (item.kind === "ci" &&
              !inventory.activePlugins.has(item.repo.toLowerCase())),
    });
  }

  async function poll(serviceSignal?: AbortSignal): Promise<PollResult> {
    const started = Date.now();
    deps.logger?.info?.(
      `[poll] Poll started: repositories=${deps.getConfig().repositories.length}, items=${deps.items.size}, errors=0`,
    );
    const pollSignal = AbortSignal.any([
      ...(deps.lifecycleSignal ? [deps.lifecycleSignal] : []),
      ...(serviceSignal ? [serviceSignal] : []),
    ]);
    pollSignal.throwIfAborted();
    await deps.reconcile?.();

    let config = deps.getConfig();
    // Rescan every check so moved checkouts heal themselves; with known
    // checkouts an offline host must not fail the whole check.
    if (config.hostId && config.scanRoot) {
      const known = Object.keys(config.checkouts).length > 0;
      try {
        const found = await deps.scanCheckouts({
          hostId: config.hostId,
          root: config.scanRoot,
          signal: pollSignal,
        });
        config = {
          ...config,
          checkouts: { ...config.checkouts, ...found },
        };
        await deps.saveConfig(config);
      } catch (error) {
        if (!known) throw error;
        deps.logger?.warn?.(
          "[poll] Host scan unavailable; using saved checkouts",
        );
      }
    }

    if (deps.archivedRepos.size === 0) {
      const storedArchived = await deps.repository.loadArchivedRepos();
      for (const repo of storedArchived) deps.archivedRepos.add(repo);
    }
    const displayItem = makeDisplayItem(config);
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
    const errors: string[] = [];
    let newCount = 0;

    const warnRateLimit = (error: unknown, context: string) => {
      if (isRateLimitError(error))
        deps.logger?.warn?.(`[poll] GitHub rate limit during ${context}`);
    };

    async function accept(incoming: Item, handledAt?: string) {
      let old = deps.items.get(incoming.id);
      let normalized = incoming;
      if (!old && incoming.kind === "pr") {
        const byNumber = [...deps.items.values()].find(
          (candidate) =>
            candidate.kind === "pr" &&
            candidate.repo.toLowerCase() === incoming.repo.toLowerCase() &&
            (candidate.sourceRepo ?? "") === (incoming.sourceRepo ?? "") &&
            candidate.number === incoming.number,
        );
        if (byNumber) {
          old = byNumber;
          normalized = { ...incoming, id: byNumber.id };
        }
      }
      let next = mergeItem(old, normalized);
      // Discussion already covered by a later automated PR phase is not new.
      if (
        handledAt &&
        (next.kind === "comment" || next.kind === "review") &&
        next.status === "new" &&
        !!next.updated &&
        next.updated <= handledAt
      )
        next = { ...next, status: "done" };
      if (
        actionable(displayItem(next)) &&
        next.status === "new" &&
        (!old || old.fingerprint !== incoming.fingerprint)
      )
        newCount++;
      await put(next);
    }

    async function enrichOpenPr(repo: string, row: any, parent: Item) {
      if (!config.prAutomation.enabled) return;
      const recordPartialError = (error: unknown) => {
        const message = `${repo} #${row.number}: ${errorMessage(error)}`;
        if (!errors.includes(message)) errors.push(message);
      };
      let pull: any;
      try {
        pull = await api.get(`/repos/${repo}/pulls/${row.number}`);
      } catch (error) {
        warnRateLimit(error, "PR metadata");
        recordPartialError(error);
        return;
      }
      const headSha = pull?.head?.sha;
      if (typeof headSha !== "string" || !headSha) {
        if (!errors.includes(`${repo} #${row.number}: prMetadataUnavailable`))
          errors.push(`${repo} #${row.number}: prMetadataUnavailable`);
        return;
      }
      parent.headSha = headSha;
      parent.isDraft = pull.draft === true;
      if (typeof pull.mergeable === "boolean" || pull.mergeable === null)
        parent.mergeable = pull.mergeable;
      if (typeof pull.mergeable_state === "string" && pull.mergeable_state)
        parent.mergeableState = pull.mergeable_state;
      let checksState: Item["prChecksState"];
      try {
        const checkRuns = await api.checkRuns(repo, headSha);
        const commitStatus = await api.commitStatus(repo, headSha);
        const summary = summarizePrChecks(
          headSha,
          checkRuns,
          commitStatus,
          config.prAutomation.requiredChecks,
        );
        checksState = summary.state;
        parent.prChecksState = summary.state;
        parent.failedCheckNames = summary.failedChecks.map((check) => check.name);
      } catch (error) {
        warnRateLimit(error, "PR checks");
        recordPartialError(error);
      }
      // Fork / first-time contributor runs wait for maintainer approval and
      // create no check-runs; GitHub reports them only as workflow runs.
      if (checksState === "none" || checksState === "pending") {
        try {
          const runs = await api.get(
            `/repos/${repo}/actions/runs?head_sha=${encodeURIComponent(headSha)}&per_page=20`,
          );
          parent.checksAwaitingApproval = (runs?.workflow_runs ?? []).some(
            (run: any) => run?.conclusion === "action_required",
          );
        } catch (error) {
          warnRateLimit(error, "PR workflow runs");
          recordPartialError(error);
        }
      } else if (checksState) parent.checksAwaitingApproval = false;
      try {
        const files = await api.pullFiles(repo, row.number);
        parent.prFiles = files
          .map((file) => file.filename)
          .filter((filename): filename is string => typeof filename === "string");
        parent.prChangedLines = files.reduce((total, file) => {
          if (
            typeof file.additions === "number" ||
            typeof file.deletions === "number"
          )
            return total + (file.additions ?? 0) + (file.deletions ?? 0);
          return total + (file.changes ?? 0);
        }, 0);
      } catch (error) {
        warnRateLimit(error, "PR files");
        recordPartialError(error);
      }
      if (checksState)
        parent.fingerprint = JSON.stringify([
          parent.fingerprint,
          headSha,
          checksState,
          ...(parent.checksAwaitingApproval ? ["approval"] : []),
        ]);
    }

    async function collect(repo: string, marketplace = false) {
      const rows = marketplace
        ? (
            await api.get(
              `/search/issues?q=${encodeURIComponent(`repo:get-bb/marketplace is:pr is:open author:${config.owner}`)}&per_page=100`,
            )
          ).items
        : await api.pages(`/repos/${repo}/issues?state=open`);
      for (const row of rows) {
        try {
          let target = repo;
          let pull: any;
          if (marketplace) {
            pull = await api.get(`/repos/${repo}/pulls/${row.number}`);
            const files = await api.pages(
              `/repos/${repo}/pulls/${row.number}/files`,
            );
            const entries: unknown[] = [];
            for (const file of files.filter((f) =>
              /^entries\/[^/]+\.json$/.test(f.filename),
            )) {
              const entry = await api.get(
                `/repos/${pull.head.repo.full_name}/contents/${file.filename}?ref=${encodeURIComponent(pull.head.sha)}`,
              );
              if (entry.encoding !== "base64")
                throw Error("marketplaceUnmapped");
              entries.push(
                JSON.parse(
                  Buffer.from(entry.content, "base64").toString("utf8"),
                ),
              );
            }
            target = marketplaceRepo(entries, config.owner, {
              files: files.map((f) => f.filename),
              title: row.title,
              aliases: inventory.aliases,
            });
          }
          const decorate = (item: Item): Item => ({
            ...item,
            repo: target,
            ...(marketplace ? { sourceRepo: repo } : {}),
          });
          const parent = decorate(
            githubItem(
              repo,
              marketplace ? "marketplace" : row.pull_request ? "pr" : "issue",
              row,
            ),
          );
          if (marketplace) {
            const checks = await api.checkRuns(repo, pull.head.sha);
            const statuses = await api.commitStatus(repo, pull.head.sha);
            const failed = checks.filter((c) => failedCheck(c.conclusion));
            let gateOnlyCount = 0;
            for (const check of failed) {
              if (
                check.conclusion !== "failure" ||
                !Number.isSafeInteger(check.id) ||
                !check.completed_at
              )
                continue;
              const cached = await deps.repository.getGateResult<{
                gateOnly: boolean;
              }>(check.id, check.completed_at);
              let gateOnly = cached?.gateOnly;
              if (gateOnly === undefined) {
                try {
                  const annotations = await api.pages(
                    `/repos/${repo}/check-runs/${check.id}/annotations`,
                  );
                  const detailPath = new URL(
                    check.details_url ?? "https://github.com/",
                  );
                  const jobId =
                    detailPath.hostname === "github.com" &&
                    detailPath.pathname.startsWith(`/${repo}/actions/runs/`)
                      ? detailPath.pathname.match(/\/job\/(\d+)(?:\/|$)/)?.[1]
                      : undefined;
                  const job = jobId
                    ? await api.get(`/repos/${repo}/actions/jobs/${jobId}`)
                    : undefined;
                  const failures = job?.steps?.filter((step: any) =>
                    failedCheck(step.conclusion),
                  );
                  let log = "";
                  if (
                    jobId &&
                    failures?.length &&
                    failures.every((step: any) => gateStep(step.name)) &&
                    !maintainerGateOnly(check, annotations, job.steps)
                  )
                    log = await api.jobLog(repo, jobId);
                  gateOnly = maintainerGateOnly(
                    check,
                    annotations,
                    job?.steps,
                    log,
                  );
                  await deps.repository.setGateResult(
                    check.id,
                    check.completed_at,
                    { gateOnly },
                  );
                } catch {
                  // Unknown evidence is a real failure until a later poll can verify the gate.
                  errors.push(
                    `${repo} #${row.number}: gateEvidenceUnavailable`,
                  );
                  gateOnly = false;
                }
              }
              if (gateOnly) gateOnlyCount++;
            }
            const otherFailure =
              failed.length > gateOnlyCount ||
              ["failure", "error"].includes(statuses.state);
            const waitingLabel = !otherFailure && gateOnlyCount > 0;
            parent.status = otherFailure
              ? "new"
              : waitingLabel
                ? "maintainer_waiting"
                : "marketplace_waiting";
            if (otherFailure) parent.reason = "checksFailed";
            else if (waitingLabel) parent.reason = "maintainerLabel";
            parent.bot = false;
            parent.fingerprint = JSON.stringify([
              parent.fingerprint,
              pull.head.sha,
              otherFailure,
              waitingLabel,
            ]);
          } else if (row.pull_request && row.state === "open") {
            await enrichOpenPr(repo, row, parent);
          }
          const reviewRows =
            row.pull_request || marketplace
              ? await api.pages(`/repos/${repo}/pulls/${row.number}/reviews`)
              : [];
          const issueCommentRows = await api.pages(
            `/repos/${repo}/issues/${row.number}/comments`,
          );
          const pullCommentRows =
            row.pull_request || marketplace
              ? await api.pages(`/repos/${repo}/pulls/${row.number}/comments`)
              : [];
          if (!marketplace && row.pull_request) {
            // Change requests the owner (or Repo Pulse acting as the owner)
            // already posted: the floor for the automated review round count.
            parent.reviewRounds = reviewRows.filter(
              (review: any) =>
                review?.user?.login?.toLowerCase() ===
                  config.owner.toLowerCase() &&
                review?.state === "CHANGES_REQUESTED",
            ).length;
            if (row.state === "open") {
              const authorLogin = parent.author.toLowerCase();
              let latestAuthorActivityAt: string | undefined;
              const considerTimestamp = (ts: unknown) => {
                if (
                  typeof ts === "string" &&
                  ts &&
                  (!latestAuthorActivityAt || ts > latestAuthorActivityAt)
                )
                  latestAuthorActivityAt = ts;
              };
              for (const entry of issueCommentRows)
                if (entry?.user?.login?.toLowerCase() === authorLogin)
                  considerTimestamp(entry.created_at);
              for (const entry of pullCommentRows)
                if (entry?.user?.login?.toLowerCase() === authorLogin)
                  considerTimestamp(entry.created_at);
              for (const entry of reviewRows)
                if (entry?.user?.login?.toLowerCase() === authorLogin)
                  considerTimestamp(entry.submitted_at ?? entry.created_at);
              if (latestAuthorActivityAt)
                parent.lastAuthorActivityAt = latestAuthorActivityAt;

              const previousItem = deps.items.get(parent.id);
              const previousActivityAt = previousItem?.lastAuthorActivityAt;
              const isExternalPr =
                authorLogin !== config.owner.toLowerCase();
              const hasNewAuthorIssueComment =
                isExternalPr &&
                issueCommentRows.some(
                  (entry: any) =>
                    entry?.user?.login?.toLowerCase() === authorLogin &&
                    typeof entry.created_at === "string" &&
                    (!previousActivityAt ||
                      entry.created_at > previousActivityAt),
                );
              if (hasNewAuthorIssueComment) {
                try {
                  const rawComments = await api.getRaw(
                    `/repos/${repo}/issues/${row.number}/comments?per_page=100`,
                  );
                  if (
                    Array.isArray(rawComments) &&
                    rawComments.some(
                      (entry: any) =>
                        entry?.user?.login?.toLowerCase() === authorLogin &&
                        typeof entry.created_at === "string" &&
                        (!previousActivityAt ||
                          entry.created_at > previousActivityAt) &&
                        hasAuthorTakeoverRequest(entry?.body),
                    )
                  )
                    parent.authorRequestedTakeover = true;
                } catch {
                  // Raw comment inspection is best-effort; never fail poll on missing mock/endpoint.
                }
              }
            }
          }
          const ownerAuthored =
            row.user?.login?.toLowerCase() === config.owner.toLowerCase();
          const ownerAutomationPr =
            !marketplace &&
            config.prAutomation.enabled &&
            !!row.pull_request &&
            row.state === "open";
          if (
            !ownerAuthored ||
            marketplace ||
            deps.items.get(parent.id)?.manual ||
            ownerAutomationPr
          )
            await accept(parent);
          const handledAt = deps.items.get(parent.id)?.handledAt;
          const feedback = async (kind: "comment" | "review", rows: any[]) => {
            for (const entry of rows)
              if (
                entry.user?.login?.toLowerCase() !==
                  config.owner.toLowerCase() &&
                !(
                  kind === "review" &&
                  ["PENDING", "DISMISSED"].includes(entry.state)
                )
              )
                await accept(
                  decorate({
                    ...githubItem(repo, kind, entry, row.number),
                    title: row.title,
                    closed: row.state === "closed",
                  }),
                  handledAt,
                );
          };
          await feedback("comment", issueCommentRows);
          if (row.pull_request || marketplace) {
            await feedback("review", reviewRows);
            await feedback("comment", pullCommentRows);
          }
        } catch (error) {
          warnRateLimit(error, "repository row");
          const message = `${repo} #${row.number}: ${errorMessage(error)}`;
          if (!errors.includes(message)) errors.push(message);
        }
      }
      // Only explicit closed responses resolve an item; absence from a partial list never does.
      const tracked = [...deps.items.values()].filter(
        (i) =>
          (i.sourceRepo ?? i.repo) === repo &&
          !i.closed &&
          i.kind !== "ci" &&
          !rows.some((r: any) => r.number === i.number),
      );
      for (const number of new Set(tracked.map((i) => i.number))) {
        const row = await api.get(`/repos/${repo}/issues/${number}`);
        if (row.state === "closed") {
          const matching = tracked.filter((i) => i.number === number);
          let mergedMeta:
            | { mergedAt: string; mergeCommitSha: string }
            | undefined;
          const prNeedsReleaseCheck =
            !marketplace &&
            config.prAutomation.enabled &&
            config.prAutomation.autoReleaseOnMergedPr &&
            matching.some(
              (item) =>
                item.kind === "pr" &&
                item.status !== "done" &&
                item.decision !== "reject",
            );
          let mergedMetaFailed = false;
          if (prNeedsReleaseCheck) {
            try {
              const pull = await api.get(`/repos/${repo}/pulls/${number}`);
              if (
                pull?.merged === true &&
                typeof pull.merge_commit_sha === "string" &&
                pull.merge_commit_sha
              ) {
                mergedMeta = {
                  mergedAt:
                    typeof pull.merged_at === "string" && pull.merged_at
                      ? pull.merged_at
                      : new Date().toISOString(),
                  mergeCommitSha: pull.merge_commit_sha,
                };
              }
            } catch (error) {
              mergedMetaFailed = true;
              warnRateLimit(error, "closed PR metadata");
            }
          }
          for (const item of matching) {
            if (
              mergedMetaFailed &&
              item.kind === "pr" &&
              item.status !== "done" &&
              item.decision !== "reject"
            )
              continue;
            const pendingRelease =
              item.kind === "pr" &&
              !!mergedMeta &&
              item.status !== "done" &&
              item.decision !== "reject" &&
              item.releasedMergeSha !== mergedMeta.mergeCommitSha;
            await put({
              ...item,
              closed: true,
              ...(item.kind === "pr" && mergedMeta
                ? {
                    mergedAt: mergedMeta.mergedAt,
                    mergeCommitSha: mergedMeta.mergeCommitSha,
                  }
                : {}),
              status:
                item.decision === "reject"
                  ? "rejected"
                  : pendingRelease
                    ? "waiting"
                    : "done",
            });
          }
        }
      }
      if (!marketplace && inventory.activePlugins.has(repo.toLowerCase())) {
        const details = await api.get(`/repos/${repo}`);
        if (details.archived) {
          deps.archivedRepos.add(repo.toLowerCase());
          return;
        }
        const runs = await api.get(
          `/repos/${repo}/actions/runs?branch=${encodeURIComponent(details.default_branch)}&per_page=1`,
        );
        const latest = runs.workflow_runs?.[0];
        if (latest?.conclusion === "failure") {
          const current = { ...githubItem(repo, "ci", latest), bot: false };
          await accept(current);
          // Only the latest failing default-branch run stays actionable.
          for (const item of [...deps.items.values()])
            if (
              item.repo === repo &&
              item.kind === "ci" &&
              !item.closed &&
              item.id !== current.id &&
              !["running", "analysis", "implementing"].includes(item.status)
            )
              await put({ ...item, status: "done", closed: true });
        }
        if (latest?.conclusion === "success")
          for (const item of deps.items.values())
            if (item.repo === repo && item.kind === "ci" && !item.closed)
              await put({ ...item, status: "done", closed: true });
      }
    }

    let repoCount = 0;
    try {
      let repos = config.repositories;
      if (!repos.length) {
        const discovered = await api.pages(
          `/users/${config.owner}/repos?type=owner&sort=full_name`,
        );
        deps.archivedRepos.clear();
        for (const repo of discovered
          .filter((r) => r.archived)
          .map((r) => r.full_name.toLowerCase()))
          deps.archivedRepos.add(repo);
        repos = discovered
          .filter(
            (r) =>
              r.name.startsWith("bb-plugin-") ||
              r.name === "claude-lane-stack" ||
              Object.keys(config.checkouts).some(
                (repo) => repo.toLowerCase() === r.full_name.toLowerCase(),
              ),
          )
          .map((r) => r.full_name);
      }
      inventory = await deps.loadInstalled(repos);
      if (config.repositories.length) {
        for (const repo of repos) {
          try {
            const details = await api.get(`/repos/${repo}`);
            if (details.archived) deps.archivedRepos.add(repo.toLowerCase());
            else deps.archivedRepos.delete(repo.toLowerCase());
          } catch (error) {
            warnRateLimit(error, "repository metadata");
            errors.push(`${repo}: ${errorMessage(error)}`);
          }
        }
      }
      const watching = (repo: string) =>
        !inventory.inactivePlugins.has(repo.toLowerCase()) &&
        !deps.archivedRepos.has(repo.toLowerCase()) &&
        !config.excludedRepositories.some(
          (r) => r.toLowerCase() === repo.toLowerCase(),
        );
      const watchedRepos = repos.filter(watching);
      repoCount = watchedRepos.length + (config.marketplace ? 1 : 0);
      for (const repo of watchedRepos) {
        if (pollSignal.aborted) break;
        try {
          await collect(repo);
        } catch (error) {
          warnRateLimit(error, "repository poll");
          errors.push(`${repo}: ${errorMessage(error)}`);
        }
      }
      if (config.marketplace)
        try {
          await collect("get-bb/marketplace", true);
        } catch (error) {
          warnRateLimit(error, "marketplace poll");
          errors.push(`marketplace: ${errorMessage(error)}`);
        }
    } catch (error) {
      warnRateLimit(error, "poll discovery");
      errors.push(errorMessage(error));
    }
    await deps.repository.saveArchivedRepos(deps.archivedRepos);
    await deps.repository.saveAnonymousBudget(budget);
    await deps.repository.saveRateLimits(credential, api.limits);
    pollSignal.throwIfAborted();
    const meta: ActivityMeta = {
      lastCheck: new Date().toISOString(),
      errors: errors.slice(0, 100),
      authenticated: api.authenticated,
      remaining: api.remaining,
      limits: api.limits,
    };
    await deps.repository.saveMeta(meta);
    if (newCount) deps.publishNewItems?.(newCount);
    deps.publish?.();
    if (
      config.automatic ||
      (config.prAutomation.enabled && config.prAutomation.autoIssues)
    )
      await deps.runAutomatic?.();
    const displayed = [...deps.items.values()].map(displayItem);
    const count = displayed.filter((item) => actionable(item)).length;
    const items = displayed
      .sort((a, b) => b.updated.localeCompare(a.updated))
      .slice(0, 2000);
    deps.logger?.info?.(
      `[poll] Poll finished: repositories=${repoCount}, items=${items.length}, errors=${errors.length}, durationMs=${Date.now() - started}`,
    );
    return {
      ...meta,
      items,
      count,
      newCount,
      repositories: repoCount,
    };
  }

  return { poll };
}

export type PollService = ReturnType<typeof createPollService>;
