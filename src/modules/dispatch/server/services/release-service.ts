import type { Item } from "../../../activity/index";
import { resolveRoute } from "../../../placement/index";
import type { DispatchServiceDependencies } from "./dispatch-service";
import { errorMessage, shortSha, type GithubSession } from "./pr-thread-runner";

const MAX_RELEASE_ERROR_LEN = 500;

function redactReleaseError(raw: string): string {
  const cleaned = raw
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]")
    .trim();
  if (cleaned.length <= MAX_RELEASE_ERROR_LEN) return cleaned;
  return `${cleaned.slice(0, MAX_RELEASE_ERROR_LEN - 3)}...`;
}

export type ReleaseTrigger = "post_merge" | "retry_manual";

export type ReleaseRunResult =
  | {
      status: "released";
      version: string;
      tagName: string;
      releaseSha: string;
      prNumbers: number[];
    }
  | { status: "already_released"; tagName: string; prNumbers: number[] }
  | { status: "queued" }
  | { status: "skipped" }
  | { status: "noop" }
  | { status: "failed"; step: string; error: string };

export type ReleaseServiceContext = {
  deps: DispatchServiceDependencies;
  put(item: Item): Promise<void>;
  publish(): void;
  createGithub(signal?: AbortSignal): Promise<GithubSession>;
  persistGithub(state: GithubSession): Promise<void>;
};

export function createReleaseService(ctx: ReleaseServiceContext) {
  const { deps, put, publish, createGithub, persistGithub } = ctx;

  const activeReleases = new Set<string>();
  const pendingRepos = new Set<string>();
  const pendingForce = new Set<string>();
  const pendingTrigger = new Map<string, ReleaseTrigger>();
  const activePromises = new Map<string, Promise<ReleaseRunResult>>();

  function collectUnreleasedMergedPrs(repo: string): Item[] {
    const key = repo.toLowerCase();
    return [...deps.items.values()]
      .filter(
        (item) =>
          item.repo.toLowerCase() === key &&
          item.kind === "pr" &&
          item.sourceRepo !== "get-bb/marketplace" &&
          item.closed &&
          !!item.mergedAt &&
          !!item.mergeCommitSha &&
          item.releasedMergeSha !== item.mergeCommitSha &&
          item.status !== "done" &&
          item.decision !== "reject",
      )
      .sort((a, b) => (a.mergedAt ?? "").localeCompare(b.mergedAt ?? ""));
  }

  async function stampFailure(
    prs: Item[],
    step: string,
    rawError: string,
    repo: string,
  ): Promise<ReleaseRunResult> {
    const error = redactReleaseError(rawError);
    deps.logger?.error?.(
      `[release] Release failed: repo=${repo} step=${step} prs=${prs.map((p) => `#${p.number}`).join(",")} error=${error}`,
    );
    for (const pr of prs) {
      const latest = deps.items.get(pr.id) ?? pr;
      await put({
        ...latest,
        releaseFailedStep: step,
        releaseFailedError: error,
      });
    }
    publish();
    return { status: "failed", step, error };
  }

  async function markPrsReleased(prs: Item[]) {
    for (const pr of prs) {
      const latest = deps.items.get(pr.id) ?? pr;
      const {
        releaseFailedStep: _step,
        releaseFailedError: _err,
        ...rest
      } = latest;
      await put({
        ...rest,
        status: "done",
        ...(latest.mergeCommitSha
          ? { releasedMergeSha: latest.mergeCommitSha }
          : {}),
      });
    }
    publish();
  }

  async function executeRepoRelease(
    repo: string,
    force: boolean,
    trigger: ReleaseTrigger,
  ): Promise<ReleaseRunResult> {
    const config = deps.getConfig();
    if (
      !force &&
      (!config.prAutomation.enabled ||
        !config.prAutomation.autoReleaseOnMergedPr)
    ) {
      return { status: "skipped" };
    }

    const pendingPrs = collectUnreleasedMergedPrs(repo);
    if (pendingPrs.length === 0) {
      if (trigger === "retry_manual") {
        deps.logger?.info?.(
          `[release] Nothing to release: repo=${repo} trigger=${trigger}`,
        );
      }
      return { status: "noop" };
    }
    if (!force && pendingPrs.every((pr) => !!pr.releaseFailedStep)) {
      return { status: "skipped" };
    }

    let rows;
    try {
      rows = await deps.projectFolders.list();
    } catch (error) {
      return stampFailure(
        pendingPrs,
        "route",
        errorMessage(error, "foldersUnavailable"),
        repo,
      );
    }

    const route = resolveRoute(repo, config, rows);
    if (route.status !== "ready" || !route.checkoutPath || !route.hostId) {
      return stampFailure(pendingPrs, "route", route.status, repo);
    }

    let checkoutPath: string;
    try {
      const checked = await deps.host.call(
        "inspect",
        { path: route.checkoutPath, repo },
        { hostId: route.hostId, signal: deps.lifecycle.signal },
      );
      checkoutPath = checked.path;
    } catch (error) {
      return stampFailure(
        pendingPrs,
        "inspect",
        errorMessage(error, "checkoutInvalid"),
        repo,
      );
    }

    let githubState: GithubSession | null = null;
    try {
      githubState = await createGithub(deps.lifecycle.signal);
      const { api } = githubState;

      let defaultBranch = "main";
      try {
        const repoMeta = await api.get(`/repos/${repo}`);
        if (
          typeof repoMeta?.default_branch === "string" &&
          repoMeta.default_branch
        ) {
          defaultBranch = repoMeta.default_branch;
        }
      } catch {
        defaultBranch = "main";
      }

      deps.logger?.info?.(
        `[release] Starting immediate release: repo=${repo} trigger=${trigger} prs=${pendingPrs.map((p) => `#${p.number}`).join(",")} runTestBench=${config.prAutomation.runTestBenchBeforeMerge}`,
      );

      let hostRelease;
      try {
        hostRelease = await deps.host.call(
          "release",
          {
            checkoutPath,
            repo,
            defaultBranch,
            prs: pendingPrs.map((pr) => ({
              number: pr.number,
              title: pr.title,
              author: pr.author,
              mergeCommitSha: pr.mergeCommitSha!,
              url: pr.url,
            })),
            runTestBench: config.prAutomation.runTestBenchBeforeMerge,
          },
          { hostId: route.hostId, signal: deps.lifecycle.signal },
        );
      } catch (error) {
        return stampFailure(
          pendingPrs,
          "release",
          errorMessage(error, "hostReleaseFailed"),
          repo,
        );
      }

      if (hostRelease.status === "already_released") {
        await markPrsReleased(pendingPrs);
        deps.logger?.info?.(
          `[release] Commits already covered by tag: repo=${repo} trigger=${trigger} tag=${hostRelease.tagName}`,
        );
        return {
          status: "already_released",
          tagName: hostRelease.tagName,
          prNumbers: pendingPrs.map((pr) => pr.number),
        };
      }

      if (hostRelease.status === "failed") {
        return stampFailure(
          pendingPrs,
          hostRelease.step,
          hostRelease.error,
          repo,
        );
      }

      // Create GitHub Release for the pushed tag.
      let releaseUrl: string | undefined;
      try {
        const created = await api.createRelease(repo, {
          tagName: hostRelease.tagName,
          name: hostRelease.tagName,
          body: hostRelease.changelogBody,
        });
        releaseUrl = created.html_url;
      } catch (error) {
        return stampFailure(
          pendingPrs,
          "github_release",
          errorMessage(error, "githubReleaseFailed"),
          repo,
        );
      }

      // Update hub plugin after GitHub Release exists.
      try {
        const hubResult = await deps.host.call(
          "update_hub",
          {
            repo,
            expectedVersion: hostRelease.version,
            bump: hostRelease.bump,
            ...(route.projectId ? { projectId: route.projectId } : {}),
          },
          { hostId: route.hostId, signal: deps.lifecycle.signal },
        );
        if (hubResult.status === "failed") {
          return stampFailure(
            pendingPrs,
            "update_hub",
            hubResult.error,
            repo,
          );
        }
        deps.logger?.info?.(
          `[release] Hub update completed: repo=${repo} status=${hubResult.status}${hubResult.status === "running" ? ` version=${hubResult.version} alreadyCurrent=${Boolean(hubResult.alreadyCurrent)}` : ""}`,
        );
      } catch (error) {
        return stampFailure(
          pendingPrs,
          "update_hub",
          errorMessage(error, "updateHubFailed"),
          repo,
        );
      }

      // Post polite English thank-you comment on every PR in the release.
      const releaseLink = releaseUrl
        ? `[${hostRelease.tagName}](${releaseUrl})`
        : `\`${hostRelease.tagName}\``;
      const releasedSet = new Set(hostRelease.releasedPrNumbers);
      const releasedPrs = pendingPrs.filter(
        (pr) => releasedSet.size === 0 || releasedSet.has(pr.number),
      );
      for (const pr of releasedPrs) {
        try {
          await api.postIssueComment(
            repo,
            pr.number,
            `Thank you @${pr.author}! Your changes have been released in ${releaseLink}.`,
          );
        } catch (error) {
          deps.logger?.warn?.(
            `[release] Thank-you comment failed: repo=${repo} #${pr.number} reason=${errorMessage(error)}`,
          );
        }
      }

      await markPrsReleased(pendingPrs);
      deps.logger?.info?.(
        `[release] Released ${repo} ${hostRelease.tagName} trigger=${trigger} sha=${shortSha(hostRelease.releaseSha)} prs=${releasedPrs.map((p) => `#${p.number}`).join(",")}`,
      );

      return {
        status: "released",
        version: hostRelease.version,
        tagName: hostRelease.tagName,
        releaseSha: hostRelease.releaseSha,
        prNumbers: releasedPrs.map((pr) => pr.number),
      };
    } finally {
      if (githubState) {
        try {
          await persistGithub(githubState);
        } catch {}
      }
    }
  }

  function triggerRelease(
    repo: string,
    options: { force?: boolean; trigger?: ReleaseTrigger } = {},
  ): Promise<ReleaseRunResult> {
    const key = repo.toLowerCase();
    const force = options.force === true;
    const trigger: ReleaseTrigger = options.trigger ?? "post_merge";

    if (activeReleases.has(key)) {
      pendingRepos.add(key);
      if (force) pendingForce.add(key);
      if (
        trigger === "retry_manual" ||
        !pendingTrigger.has(key)
      ) {
        pendingTrigger.set(key, trigger);
      }
      deps.logger?.info?.(
        `[release] Release already active for ${repo}; queued immediate follow-up release trigger=${trigger}`,
      );
      return Promise.resolve({ status: "queued" });
    }

    activeReleases.add(key);
    let runPromise!: Promise<ReleaseRunResult>;
    runPromise = (async (): Promise<ReleaseRunResult> => {
      let currentForce = force;
      let currentTrigger = trigger;
      let lastResult: ReleaseRunResult = { status: "noop" };
      try {
        while (true) {
          lastResult = await executeRepoRelease(
            repo,
            currentForce,
            currentTrigger,
          );
          if (pendingRepos.delete(key)) {
            currentForce = pendingForce.delete(key);
            currentTrigger = pendingTrigger.get(key) ?? "post_merge";
            pendingTrigger.delete(key);
            deps.logger?.info?.(
              `[release] Running queued immediate follow-up release for ${repo} trigger=${currentTrigger}`,
            );
            continue;
          }
          break;
        }
      } finally {
        activeReleases.delete(key);
        pendingRepos.delete(key);
        pendingForce.delete(key);
        pendingTrigger.delete(key);
        if (activePromises.get(key) === runPromise) {
          activePromises.delete(key);
        }
      }
      return lastResult;
    })();

    activePromises.set(key, runPromise);
    return runPromise;
  }

  async function retryRelease(
    repo: string,
    options: { trigger?: ReleaseTrigger } = {},
  ): Promise<ReleaseRunResult> {
    const pendingPrs = collectUnreleasedMergedPrs(repo);
    for (const pr of pendingPrs) {
      const {
        releaseFailedStep: _step,
        releaseFailedError: _err,
        ...rest
      } = pr;
      await put(rest);
    }
    if (pendingPrs.length > 0) publish();
    return triggerRelease(repo, {
      force: true,
      trigger: options.trigger ?? "retry_manual",
    });
  }

  function isReleasing(repo: string): boolean {
    return activeReleases.has(repo.toLowerCase());
  }

  async function waitForIdle(repo?: string): Promise<void> {
    if (repo) {
      const key = repo.toLowerCase();
      while (activePromises.has(key)) {
        await activePromises.get(key);
      }
      return;
    }
    while (activePromises.size > 0) {
      await Promise.all([...activePromises.values()]);
    }
  }

  return {
    triggerRelease,
    retryRelease,
    isReleasing,
    waitForIdle,
  };
}

export type ReleaseService = ReturnType<typeof createReleaseService>;
