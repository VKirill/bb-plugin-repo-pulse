import type { Item } from "../../../activity/index";
import { GithubHttpError } from "../../../activity/server/index";
import { resolveRoute } from "../../../placement/index";
import type { DispatchServiceDependencies } from "./dispatch-service";
import { errorMessage, shortSha, type GithubSession } from "./pr-thread-runner";

const MAX_RELEASE_ERROR_LEN = 500;
const SEMVER_PARTS_RE = /^v?(\d+)\.(\d+)\.(\d+)/;

function inferBumpFromTag(tagName: string): "patch" | "minor" | "major" {
  const match = tagName.trim().match(SEMVER_PARTS_RE);
  if (!match) return "patch";
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (patch === 0 && minor === 0 && major > 0) return "major";
  if (patch === 0 && minor > 0) return "minor";
  return "patch";
}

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
  runWithRepoLock?<T>(repo: string, fn: () => Promise<T>): Promise<T>;
};

export function createReleaseService(ctx: ReleaseServiceContext) {
  const { deps, put, publish, createGithub, persistGithub, runWithRepoLock } =
    ctx;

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
    if (deps.lifecycle.signal.aborted) {
      deps.logger?.info?.(
        `[release] Release interrupted by plugin reload (not marked failed): repo=${repo} step=${step} prs=${prs.map((p) => `#${p.number}`).join(",")}`,
      );
      return { status: "failed", step, error };
    }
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

  async function markPrsReleased(prs: Item[], version?: string) {
    const normalizedVersion = version?.trim().replace(/^v/i, "") || undefined;
    for (const pr of prs) {
      const latest = deps.items.get(pr.id) ?? pr;
      const {
        releaseFailedStep: _step,
        releaseFailedError: _err,
        ...rest
      } = latest;
      const releasedAt = new Date().toISOString();
      await put({
        ...rest,
        status: "done",
        releasedAt,
        ...(latest.mergeCommitSha
          ? { releasedMergeSha: latest.mergeCommitSha }
          : {}),
        ...(normalizedVersion ? { releasedVersion: normalizedVersion } : {}),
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

    const allPendingPrs = collectUnreleasedMergedPrs(repo);
    if (allPendingPrs.length === 0) {
      if (trigger === "retry_manual") {
        deps.logger?.info?.(
          `[release] Nothing to release: repo=${repo} trigger=${trigger}`,
        );
      }
      return { status: "noop" };
    }
    const pendingPrs = force
      ? allPendingPrs
      : allPendingPrs.filter((pr) => !pr.releaseFailedStep);
    if (pendingPrs.length === 0) {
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

      let prsWithCommits;
      try {
        prsWithCommits = await Promise.all(
          pendingPrs.map(async (pr) => {
            const commitMessages: string[] = [];
            for (let page = 1; page <= 10; page++) {
              const commits = await api.getRaw(`/repos/${repo}/pulls/${pr.number}/commits?per_page=100&page=${page}`);
              if (!Array.isArray(commits)) break;
              for (const entry of commits) {
                const subject = typeof entry?.commit?.message === "string" ? entry.commit.message.split(/\r?\n/)[0].trim() : "";
                if (subject) commitMessages.push(subject);
              }
              if (commits.length < 100) break;
            }
            return { number: pr.number, title: pr.title, author: pr.author, mergeCommitSha: pr.mergeCommitSha!, url: pr.url, ...(commitMessages.length > 0 ? { commitMessages } : {}) };
          }),
        );
      } catch (error) {
        return stampFailure(pendingPrs, "release", errorMessage(error, "prCommitsFetchFailed"), repo);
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
            prs: prsWithCommits,
            runTestBench: config.prAutomation.runTestBenchBeforeMerge,
          },
          { hostId: route.hostId, signal: deps.lifecycle.signal, timeoutMs: 25 * 60_000 },
        );
      } catch (error) {
        return stampFailure(
          pendingPrs,
          "release",
          errorMessage(error, "hostReleaseFailed"),
          repo,
        );
      }

      if (hostRelease.status === "failed") {
        return stampFailure(
          pendingPrs,
          hostRelease.step,
          hostRelease.error,
          repo,
        );
      }

      const tagName = hostRelease.tagName;
      const version = hostRelease.status === "already_released" ? tagName.replace(/^v/i, "") : hostRelease.version;
      const bump = hostRelease.status === "already_released" ? inferBumpFromTag(tagName) : hostRelease.bump;
      const releasedPrs = hostRelease.status === "already_released"
        ? pendingPrs.filter((pr) => hostRelease.releasedMergeShas.length === 0 || hostRelease.releasedMergeShas.includes(pr.mergeCommitSha!))
        : pendingPrs.filter((pr) => hostRelease.releasedPrNumbers.length === 0 || hostRelease.releasedPrNumbers.includes(pr.number));
      const changelogBody = hostRelease.status === "already_released"
        ? releasedPrs.map((pr) => `- ${pr.title.trim()} (#${pr.number}, @${pr.author})`).join("\n")
        : hostRelease.changelogBody;

      // Step 1: Ensure GitHub Release exists for the tag (idempotent).
      let releaseUrl: string | undefined;
      try {
        let existingRelease: any = null;
        try {
          const found = await api.getRaw(`/repos/${repo}/releases/tags/${encodeURIComponent(tagName)}`);
          if (typeof found?.id === "number") existingRelease = found;
        } catch (error) {
          if (!(error instanceof GithubHttpError && error.status === 404)) throw error;
        }
        if (existingRelease) {
          releaseUrl = typeof existingRelease.html_url === "string" ? existingRelease.html_url : undefined;
        } else {
          const created = await api.createRelease(repo, { tagName, name: tagName, body: changelogBody });
          releaseUrl = created.html_url;
        }
      } catch (error) {
        return stampFailure(pendingPrs, "github_release", errorMessage(error, "githubReleaseFailed"), repo);
      }

      // Step 2: Ensure hub plugin is updated to expected version and running.
      try {
        const hubResult = await deps.host.call(
          "update_hub",
          {
            repo,
            expectedVersion: version,
            bump,
            ...(route.projectId ? { projectId: route.projectId } : {}),
          },
          { hostId: route.hostId, signal: deps.lifecycle.signal, timeoutMs: 5 * 60_000 },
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

      // Step 3: Post polite English thank-you comment if no comment with tagName exists yet.
      const releaseLink = releaseUrl
        ? `[${tagName}](${releaseUrl})`
        : `\`${tagName}\``;
      for (const pr of releasedPrs) {
        try {
          let alreadyCommented = false;
          for (let page = 1; page <= 10; page++) {
            const comments = await api.getRaw(
              `/repos/${repo}/issues/${pr.number}/comments?per_page=100&page=${page}`,
            );
            if (!Array.isArray(comments)) break;
            if (
              comments.some(
                (c: any) =>
                  typeof c?.body === "string" &&
                  c.body.includes(tagName) &&
                  /released in\b/i.test(c.body),
              )
            ) {
              alreadyCommented = true;
              break;
            }
            if (comments.length < 100) break;
          }
          if (!alreadyCommented) {
            await api.postIssueComment(
              repo,
              pr.number,
              `Thank you @${pr.author}! Your changes have been released in ${releaseLink}.`,
            );
          }
        } catch (error) {
          return stampFailure(
            pendingPrs,
            "comment",
            errorMessage(error, "releaseCommentFailed"),
            repo,
          );
        }
      }

      await markPrsReleased(releasedPrs, version);
      if (hostRelease.status === "already_released") {
        deps.logger?.info?.(
          `[release] Completed idempotent post-tag release: repo=${repo} trigger=${trigger} tag=${tagName} prs=${releasedPrs.map((p) => `#${p.number}`).join(",")}`,
        );
        return {
          status: "already_released",
          tagName,
          prNumbers: releasedPrs.map((pr) => pr.number),
        };
      }
      deps.logger?.info?.(
        `[release] Released ${repo} ${tagName} trigger=${trigger} sha=${shortSha(hostRelease.releaseSha)} prs=${releasedPrs.map((p) => `#${p.number}`).join(",")}`,
      );

      return {
        status: "released",
        version,
        tagName,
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
          try {
            const runExec = () =>
              executeRepoRelease(repo, currentForce, currentTrigger);
            lastResult = runWithRepoLock
              ? await runWithRepoLock(repo, runExec)
              : await runExec();
          } catch (error) {
            const msg = redactReleaseError(errorMessage(error, "releaseFailed"));
            deps.logger?.error?.(
              `[release] Unexpected release error: repo=${repo} error=${msg}`,
            );
            lastResult = { status: "failed", step: "release", error: msg };
          }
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

  function scheduleRelease(
    repo: string,
    options: { force?: boolean; trigger?: ReleaseTrigger } = {},
  ): void {
    void triggerRelease(repo, options).catch((error) => {
      deps.logger?.error?.(
        `[release] Background release failed: repo=${repo} error=${redactReleaseError(errorMessage(error))}`,
      );
    });
  }

  return {
    triggerRelease,
    scheduleRelease,
    retryRelease,
    isReleasing,
    waitForIdle,
  };
}

export type ReleaseService = ReturnType<typeof createReleaseService>;
