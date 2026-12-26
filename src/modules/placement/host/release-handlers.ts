import type { ExperimentalHostRpcHandlers } from "@get-bb/plugin-sdk";
import { execFile } from "node:child_process";
import {
  access,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  hostContract,
  type ReleaseHostInput,
  type ReleaseHostOutput,
  type ReleasePrEntry,
  type UpdateHubHostInput,
  type UpdateHubHostOutput,
} from "../../../contracts/host";
import { repoFromRemote } from "../../activity/index";

const execFileAsync = promisify(execFile);

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].+)?$/;
const FEAT_TITLE_RE = /^feat(?:\([^)]*\))?(?:!?:|\s)/i;
const RELEASE_COMMIT_RE = /^chore\(release\):\s*(v?\d+\.\d+\.\d+)\b/i;
const MAX_MAIN_RETRIES = 2;
const HUB_AUTOMATION_ID = "auto_tazi6qlubjo";
const HUB_AUTOMATION_WAIT_MAX_MS = 90_000;
const HUB_AUTOMATION_POLL_MS = 3_000;
const HUB_AUTOMATION_IMMINENT_MS = 15_000;
const DEFAULT_LOCK_TIMEOUT_MS = 30_000;
const DEFAULT_LOCK_POLL_MS = 250;
const DEFAULT_LOCK_STALE_MS = 5 * 60_000;
const MAX_ERROR_LEN = 500;

export type CommandResult = {
  stdout: string;
  stderr: string;
  exitCode: number;
};

export type CommandRunner = (
  cmd: string,
  args: string[],
  options?: {
    cwd?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    maxBuffer?: number;
  },
) => Promise<CommandResult>;

export type ReleaseHandlerDependencies = {
  runCommand?: CommandRunner;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  tmpDir?: () => string;
  lockDir?: string;
  automationPollMs?: number;
  automationWaitMaxMs?: number;
};

export function redactError(raw: string, maxLen = MAX_ERROR_LEN): string {
  const cleaned = raw
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+\b/g, "[REDACTED]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+\b/g, "[REDACTED]")
    .replace(/\bBearer\s+[A-Za-z0-9._-]+\b/gi, "Bearer [REDACTED]")
    .trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 3)}...`;
}

export function normalizeVersion(version: string): string {
  return version.trim().replace(/^v/i, "");
}

function compareSemver(a: string, b: string): number | null {
  const ma = a.trim().match(SEMVER_RE);
  const mb = b.trim().match(SEMVER_RE);
  if (!ma || !mb) return null;
  for (let i = 1; i <= 3; i++) {
    const diff = Number(ma[i]) - Number(mb[i]);
    if (diff !== 0) return diff;
  }
  return 0;
}

export function inferBumpFromVersion(version: string): "patch" | "minor" | "major" {
  const match = version.trim().match(SEMVER_RE);
  if (!match) return "patch";
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (patch === 0 && minor === 0 && major > 0) return "major";
  if (patch === 0 && minor > 0) return "minor";
  return "patch";
}

export function computeNextSemver(
  currentVersion: string,
  prs: ReadonlyArray<{ title: string; commitMessages?: ReadonlyArray<string> }>,
): { nextVersion: string; bump: "patch" | "minor" | "major" } {
  const match = currentVersion.trim().match(SEMVER_RE);
  if (!match) {
    throw new Error(`Invalid SemVer version: ${currentVersion}`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const isMinor = prs.some(
    (pr) =>
      FEAT_TITLE_RE.test(pr.title.trim()) ||
      (pr.commitMessages ?? []).some((msg) => FEAT_TITLE_RE.test(msg.trim())),
  );
  if (isMinor) {
    return { nextVersion: `${major}.${minor + 1}.0`, bump: "minor" };
  }
  return { nextVersion: `${major}.${minor}.${patch + 1}`, bump: "patch" };
}

export function prependChangelog(
  existingContent: string,
  input: {
    version: string;
    date: string;
    prs: ReadonlyArray<Pick<ReleasePrEntry, "number" | "title" | "author">>;
  },
): { fullContent: string; sectionBody: string } {
  const lines = input.prs.map(
    (pr) => `- ${pr.title.trim()} (#${pr.number}, @${pr.author})`,
  );
  const sectionBody = lines.join("\n");
  const section = `## ${normalizeVersion(input.version)} — ${input.date}\n\n${sectionBody}\n`;
  const trimmed = existingContent.trimStart();
  if (!trimmed) {
    return {
      fullContent: `# Changelog\n\n${section}`,
      sectionBody,
    };
  }
  const firstH2 = existingContent.search(/^##\s+/m);
  if (firstH2 >= 0) {
    const before = existingContent.slice(0, firstH2).trimEnd();
    const after = existingContent.slice(firstH2);
    return {
      fullContent: `${before}\n\n${section}\n${after}`,
      sectionBody,
    };
  }
  const headingMatch = existingContent.match(/^#\s+[^\r\n]+(?:\r?\n)*/);
  if (headingMatch) {
    const header = headingMatch[0].trimEnd();
    const rest = existingContent.slice(headingMatch[0].length).trimStart();
    return {
      fullContent: rest
        ? `${header}\n\n${section}\n${rest}`
        : `${header}\n\n${section}`,
      sectionBody,
    };
  }
  return {
    fullContent: `${section}\n${existingContent}`,
    sectionBody,
  };
}

export async function updatePackageJsonVersions(
  worktreeDir: string,
  nextVersion: string,
): Promise<{ updatedLockfile: boolean }> {
  const version = normalizeVersion(nextVersion);
  const pkgPath = path.join(worktreeDir, "package.json");
  const pkgRaw = await readFile(pkgPath, "utf8");
  const pkg = JSON.parse(pkgRaw) as Record<string, unknown>;
  pkg.version = version;
  await writeFile(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");

  const lockPath = path.join(worktreeDir, "package-lock.json");
  let updatedLockfile = false;
  try {
    const lockRaw = await readFile(lockPath, "utf8");
    const lock = JSON.parse(lockRaw) as Record<string, any>;
    lock.version = version;
    if (lock.packages && typeof lock.packages[""] === "object" && lock.packages[""] !== null) {
      lock.packages[""].version = version;
    }
    await writeFile(lockPath, `${JSON.stringify(lock, null, 2)}\n`, "utf8");
    updatedLockfile = true;
  } catch (error: any) {
    if (error?.code !== "ENOENT") throw error;
  }
  return { updatedLockfile };
}

export function isRolledBackOutput(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`;
  return /\b(?:rolled-back|was rolled back|rolled back)\b/i.test(combined);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error("Aborted"));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? new Error("Aborted"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: any) {
    return error?.code === "EPERM";
  }
}

export async function acquirePluginUpdateLock(
  pluginId: string,
  options: {
    lockDir?: string;
    timeoutMs?: number;
    pollMs?: number;
    staleMs?: number;
    signal?: AbortSignal;
    now?: () => number;
    sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  } = {},
): Promise<() => Promise<void>> {
  const lockDir = options.lockDir ?? path.join(os.homedir(), ".bb", "locks");
  const timeoutMs = options.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const pollMs = options.pollMs ?? DEFAULT_LOCK_POLL_MS;
  const staleMs = options.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const safeId = pluginId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  const lockPath = path.join(lockDir, `plugin-update-${safeId}.lock`);
  const ownerFile = path.join(lockPath, "owner.json");

  await mkdir(lockDir, { recursive: true });
  const deadline = now() + timeoutMs;

  while (true) {
    options.signal?.throwIfAborted();
    try {
      await mkdir(lockPath);
      await writeFile(
        ownerFile,
        JSON.stringify({ pid: process.pid, createdAt: now() }),
        "utf8",
      );
      return async () => {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {});
      };
    } catch (error: any) {
      if (error?.code !== "EEXIST") throw error;

      let stale = false;
      try {
        const raw = await readFile(ownerFile, "utf8");
        const parsed = JSON.parse(raw) as { pid?: unknown; createdAt?: unknown };
        const ownerPid = typeof parsed.pid === "number" ? parsed.pid : -1;
        const createdAt = typeof parsed.createdAt === "number" ? parsed.createdAt : 0;
        if (ownerPid > 0 && !isPidAlive(ownerPid)) {
          stale = true;
        } else if (createdAt > 0 && now() - createdAt > staleMs) {
          stale = true;
        }
      } catch {
        try {
          const info = await stat(lockPath);
          if (now() - info.mtimeMs > staleMs) stale = true;
        } catch {
          stale = true;
        }
      }

      if (stale) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => {});
        continue;
      }

      if (now() >= deadline) {
        throw new Error(`Timed out acquiring plugin update lock for ${pluginId}`);
      }
      await sleep(pollMs, options.signal);
    }
  }
}

export const defaultCommandRunner: CommandRunner = async (
  cmd,
  args,
  options = {},
) => {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, {
      cwd: options.cwd,
      timeout: options.timeoutMs ?? 120_000,
      maxBuffer: options.maxBuffer ?? 10 * 1024 * 1024,
      signal: options.signal,
    });
    return {
      stdout: String(stdout ?? ""),
      stderr: String(stderr ?? ""),
      exitCode: 0,
    };
  } catch (error: any) {
    if (error?.name === "AbortError" || options.signal?.aborted) {
      throw error;
    }
    const exitCode = typeof error?.code === "number" ? error.code : 1;
    return {
      stdout: String(error?.stdout ?? ""),
      stderr: String(error?.stderr ?? error?.message ?? "command failed"),
      exitCode,
    };
  }
};

type TestBenchTargetResult = {
  target?: string;
  name?: string;
  error?: string;
  steps?: Array<{ name?: string; ok?: boolean; headline?: string; tail?: string }>;
};

type TestBenchOutput = {
  results?: TestBenchTargetResult[];
};

function parseTestBenchJson(stdout: string): TestBenchOutput | null {
  const trimmed = stdout.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as TestBenchOutput;
  } catch {
    const start = trimmed.indexOf("{");
    const end = trimmed.lastIndexOf("}");
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1)) as TestBenchOutput;
      } catch {
        return null;
      }
    }
    return null;
  }
}

function evaluateTestBenchResult(res: CommandResult): {
  ok: boolean;
  summary: string;
} {
  const parsed = parseTestBenchJson(res.stdout);
  if (
    res.exitCode === 0 &&
    parsed &&
    Array.isArray(parsed.results) &&
    parsed.results.length > 0 &&
    parsed.results.every(
      (r) =>
        !r.error &&
        Array.isArray(r.steps) &&
        r.steps.length > 0 &&
        r.steps.every((s) => s.ok === true),
    )
  ) {
    return { ok: true, summary: "" };
  }
  if (parsed && Array.isArray(parsed.results)) {
    const failures = parsed.results
      .filter(
        (r) =>
          !!r.error ||
          !Array.isArray(r.steps) ||
          r.steps.length === 0 ||
          r.steps.some((s) => s.ok !== true),
      )
      .map((r) => {
        const label = r.target ?? r.name ?? "target";
        if (r.error) return `${label}: ${r.error}`;
        const failedStep = r.steps?.find((s) => s.ok !== true);
        if (failedStep) {
          return `${label}/${failedStep.name ?? "step"}: ${failedStep.headline ?? failedStep.tail ?? "failed"}`;
        }
        return `${label}: no passing steps`;
      });
    if (failures.length > 0) {
      return { ok: false, summary: redactError(failures.join("; ")) };
    }
  }
  return {
    ok: false,
    summary: redactError(
      res.stderr || res.stdout || `test-bench exited with code ${res.exitCode}`,
    ),
  };
}

function parseRemoteHeadSha(stdout: string, defaultBranch: string): string | null {
  const ref = `refs/heads/${defaultBranch}`;
  for (const line of stdout.split(/\r?\n/)) {
    const parts = line.trim().split(/\s+/);
    if (parts.length >= 2 && parts[1] === ref && parts[0]) {
      return parts[0];
    }
  }
  return null;
}

function commandErrorText(res: CommandResult, fallback: string): string {
  return redactError(res.stderr.trim() || res.stdout.trim() || fallback);
}

async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

type InstalledPluginRecord = {
  id: string;
  source?: string;
  version?: string;
  status?: string;
  enabled?: boolean;
};

function parsePluginList(stdout: string): InstalledPluginRecord[] | null {
  try {
    const parsed = JSON.parse(stdout.trim());
    if (Array.isArray(parsed)) return parsed as InstalledPluginRecord[];
    if (parsed && Array.isArray(parsed.plugins)) {
      return parsed.plugins as InstalledPluginRecord[];
    }
    return null;
  } catch {
    return null;
  }
}

function findInstalledPluginForRepo(
  plugins: InstalledPluginRecord[],
  repo: string,
): InstalledPluginRecord | undefined {
  const target = repo.toLowerCase();
  return plugins.find((entry) => {
    const source = typeof entry.source === "string" ? entry.source : "";
    if (!source.toLowerCase().startsWith("git:https://github.com/")) return false;
    const match = source.match(
      /github\.com[/:]([\w.-]+\/[\w.-]+?)(?:\.git)?(?:@|$)/i,
    );
    return match?.[1]?.toLowerCase() === target;
  });
}

export function createReleaseHandlers(
  deps: ReleaseHandlerDependencies = {},
): Pick<
  ExperimentalHostRpcHandlers<typeof hostContract>,
  "release" | "update_hub"
> {
  const runCommand = deps.runCommand ?? defaultCommandRunner;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? defaultSleep;
  const tmpDir = deps.tmpDir ?? os.tmpdir;
  const automationPollMs = deps.automationPollMs ?? HUB_AUTOMATION_POLL_MS;
  const automationWaitMaxMs =
    deps.automationWaitMaxMs ?? HUB_AUTOMATION_WAIT_MAX_MS;

  async function runRelease(
    input: ReleaseHostInput,
    ctx: { signal: AbortSignal },
  ): Promise<ReleaseHostOutput> {
    const { repo, defaultBranch, prs, runTestBench } = input;
    const signal = ctx.signal;

    // 1. Validate canonical checkout path without mutating it.
    let checkout: string;
    try {
      checkout = await realpath(input.checkoutPath);
      if (!(await stat(checkout)).isDirectory()) {
        return {
          status: "failed",
          step: "worktree",
          retryable: false,
          error: "checkoutInvalid",
        };
      }
      const top = await runCommand(
        "git",
        ["-C", checkout, "rev-parse", "--show-toplevel"],
        { timeoutMs: 10_000, signal },
      );
      if (top.exitCode !== 0 || (await realpath(top.stdout.trim())) !== checkout) {
        return {
          status: "failed",
          step: "worktree",
          retryable: false,
          error: "checkoutInvalid",
        };
      }
      const origin = await runCommand(
        "git",
        ["-C", checkout, "config", "--get", "remote.origin.url"],
        { timeoutMs: 10_000, signal },
      );
      if (
        origin.exitCode !== 0 ||
        repoFromRemote(origin.stdout)?.toLowerCase() !== repo.toLowerCase()
      ) {
        return {
          status: "failed",
          step: "worktree",
          retryable: false,
          error: "checkoutInvalid",
        };
      }
    } catch (error) {
      return {
        status: "failed",
        step: "worktree",
        retryable: false,
        error: redactError(error instanceof Error ? error.message : "checkoutInvalid"),
      };
    }

    // Read-only fetch on shared checkout.
    const initialFetch = await runCommand(
      "git",
      ["-C", checkout, "fetch", "origin", "--tags", "--prune"],
      { timeoutMs: 60_000, signal },
    );
    if (initialFetch.exitCode !== 0) {
      return {
        status: "failed",
        step: "worktree",
        retryable: true,
        error: commandErrorText(initialFetch, "git fetch failed"),
      };
    }

    // 2. Filter merged PRs to commits NOT already covered by any published SemVer tag on origin.
    const unreleasedPrs: ReleasePrEntry[] = [];
    let existingTagName: string | undefined;
    const taggedByExisting: string[] = [];
    for (const pr of prs) {
      const tagsRes = await runCommand(
        "git",
        ["-C", checkout, "tag", "--sort=version:refname", "--contains", pr.mergeCommitSha],
        { timeoutMs: 15_000, signal },
      );
      const matchingTag =
        tagsRes.exitCode === 0
          ? tagsRes.stdout.split(/\r?\n/).map((line) => line.trim()).find((tag) => SEMVER_RE.test(tag))
          : undefined;
      let publishedTag: string | undefined;
      if (matchingTag) {
        const remoteTag = await runCommand(
          "git",
          ["-C", checkout, "ls-remote", "--tags", "origin", `refs/tags/${matchingTag}`],
          { timeoutMs: 15_000, signal },
        );
        if (remoteTag.exitCode === 0 && remoteTag.stdout.trim()) {
          publishedTag = matchingTag;
        } else if (remoteTag.exitCode === 0) {
          await runCommand("git", ["-C", checkout, "tag", "-d", matchingTag], { timeoutMs: 15_000, signal }).catch(() => {});
        }
      }
      if (publishedTag) {
        existingTagName ??= publishedTag;
        if (publishedTag === existingTagName) taggedByExisting.push(pr.mergeCommitSha);
      } else {
        unreleasedPrs.push(pr);
      }
    }
    if (unreleasedPrs.length === 0) {
      return {
        status: "already_released",
        tagName: existingTagName ?? "v0.0.0",
        releasedMergeShas: taggedByExisting.length > 0 ? taggedByExisting : prs.map((pr) => pr.mergeCommitSha),
      };
    }

    const repoSlug = repo.replace(/[^a-zA-Z0-9._-]+/g, "-");

    for (let attempt = 0; attempt <= MAX_MAIN_RETRIES; attempt++) {
      signal.throwIfAborted();
      if (attempt > 0) {
        const refetch = await runCommand(
          "git",
          ["-C", checkout, "fetch", "origin", "--tags", "--prune"],
          { timeoutMs: 60_000, signal },
        );
        if (refetch.exitCode !== 0) {
          return {
            status: "failed",
            step: "worktree",
            retryable: true,
            error: commandErrorText(refetch, "git fetch failed"),
          };
        }
      }

      const baseShaRes = await runCommand(
        "git",
        ["-C", checkout, "rev-parse", `origin/${defaultBranch}`],
        { timeoutMs: 15_000, signal },
      );
      if (baseShaRes.exitCode !== 0 || !baseShaRes.stdout.trim()) {
        return {
          status: "failed",
          step: "worktree",
          retryable: true,
          error: commandErrorText(baseShaRes, "failed to resolve base SHA"),
        };
      }
      const baseMainSha = baseShaRes.stdout.trim();

      const tempParent = await mkdtemp(
        path.join(tmpDir(), `repo-pulse-release-${repoSlug}-`),
      );
      const tempDir = path.join(tempParent, "worktree");
      let worktreeAdded = false;
      let pushedTempBranch: string | null = null;

      try {
        const addWt = await runCommand(
          "git",
          ["-C", checkout, "worktree", "add", "--detach", tempDir, baseMainSha],
          { timeoutMs: 60_000, signal },
        );
        if (addWt.exitCode !== 0) {
          return {
            status: "failed",
            step: "worktree",
            retryable: true,
            error: commandErrorText(addWt, "git worktree add failed"),
          };
        }
        worktreeAdded = true;

        // 2b. Untagged chore(release) already on main: run test-bench on that SHA and tag it without bumping again.
        const headSubjectRes = await runCommand("git", ["-C", tempDir, "log", "-1", "--pretty=%s"], { timeoutMs: 15_000, signal });
        const headReleaseMatch = headSubjectRes.exitCode === 0 ? headSubjectRes.stdout.trim().match(RELEASE_COMMIT_RE) : null;
        if (headReleaseMatch) {
          let pkgVersion = "";
          try {
            const pkg = JSON.parse(await readFile(path.join(tempDir, "package.json"), "utf8")) as { version?: string };
            if (typeof pkg.version === "string") pkgVersion = normalizeVersion(pkg.version);
          } catch {}
          const candidateTag = `v${pkgVersion}`;
          if (pkgVersion && pkgVersion === normalizeVersion(headReleaseMatch[1])) {
            const tagCheck = await runCommand("git", ["-C", checkout, "tag", "-l", candidateTag], { timeoutMs: 15_000, signal });
            let canReuse = tagCheck.exitCode === 0 && !tagCheck.stdout.trim();
            for (const pr of canReuse ? unreleasedPrs : []) {
              const anc = await runCommand("git", ["-C", tempDir, "merge-base", "--is-ancestor", pr.mergeCommitSha, "HEAD"], { timeoutMs: 15_000, signal });
              if (anc.exitCode !== 0) {
                canReuse = false;
                break;
              }
            }
            if (canReuse) {
              if (runTestBench) {
                const benchRes = await runCommand("test-bench", [tempDir, "--targets", "linux,macos,windows", "--json"], { cwd: tempDir, timeoutMs: 900_000, signal });
                const evaluated = evaluateTestBenchResult(benchRes);
                if (!evaluated.ok) return { status: "failed", step: "test_bench", retryable: true, error: evaluated.summary };
              }
              const tagCreate = await runCommand("git", ["-C", tempDir, "tag", "-a", candidateTag, baseMainSha, "-m", `Release ${candidateTag}`], { timeoutMs: 15_000, signal });
              if (tagCreate.exitCode !== 0) return { status: "failed", step: "tag_push", retryable: true, error: commandErrorText(tagCreate, "git tag creation failed") };
              const tagPush = await runCommand("git", ["-C", tempDir, "push", "origin", `refs/tags/${candidateTag}`], { timeoutMs: 60_000, signal });
              if (tagPush.exitCode !== 0) {
                await runCommand("git", ["-C", tempDir, "tag", "-d", candidateTag], { timeoutMs: 15_000 }).catch(() => {});
                return { status: "failed", step: "tag_push", retryable: true, error: commandErrorText(tagPush, "git push tag failed") };
              }
              return {
                status: "released",
                version: pkgVersion,
                tagName: candidateTag,
                bump: inferBumpFromVersion(pkgVersion),
                releaseSha: baseMainSha,
                changelogBody: unreleasedPrs.map((pr) => `- ${pr.title.trim()} (#${pr.number}, @${pr.author})`).join("\n"),
                releasedMergeShas: unreleasedPrs.map((pr) => pr.mergeCommitSha),
                releasedPrNumbers: unreleasedPrs.map((pr) => pr.number),
              };
            }
          }
        }

        // 3. Compute next SemVer and update package.json, package-lock.json, CHANGELOG.md.
        let nextVersion: string;
        let bump: "patch" | "minor" | "major";
        let tagName: string;
        let tempBranch: string;
        let changelogBody: string;
        let updatedLockfile = false;
        try {
          const pkgJsonRaw = await readFile(
            path.join(tempDir, "package.json"),
            "utf8",
          );
          const pkgJson = JSON.parse(pkgJsonRaw) as { version?: string };
          if (typeof pkgJson.version !== "string" || !pkgJson.version) {
            throw new Error("package.json missing version");
          }
          const computed = computeNextSemver(pkgJson.version, unreleasedPrs);
          nextVersion = computed.nextVersion;
          bump = computed.bump;
          tagName = `v${nextVersion}`;
          tempBranch = `repo-pulse/release-${tagName}`;

          const checkoutBranch = await runCommand(
            "git",
            ["-C", tempDir, "checkout", "-B", tempBranch],
            { timeoutMs: 15_000, signal },
          );
          if (checkoutBranch.exitCode !== 0) {
            return {
              status: "failed",
              step: "worktree",
              retryable: true,
              error: commandErrorText(checkoutBranch, "git checkout temp branch failed"),
            };
          }

          const pkgUpdate = await updatePackageJsonVersions(tempDir, nextVersion);
          updatedLockfile = pkgUpdate.updatedLockfile;

          const changelogPath = path.join(tempDir, "CHANGELOG.md");
          let existingChangelog = "";
          try {
            existingChangelog = await readFile(changelogPath, "utf8");
          } catch (error: any) {
            if (error?.code !== "ENOENT") throw error;
          }
          const date = new Date(now()).toISOString().slice(0, 10);
          const updatedChangelog = prependChangelog(existingChangelog, {
            version: nextVersion,
            date,
            prs: unreleasedPrs,
          });
          changelogBody = updatedChangelog.sectionBody;
          await writeFile(changelogPath, updatedChangelog.fullContent, "utf8");
        } catch (error) {
          return {
            status: "failed",
            step: "semver",
            retryable: false,
            error: redactError(
              error instanceof Error ? error.message : "semver update failed",
            ),
          };
        }

        // 4. Local typecheck / test / build in temp worktree.
        if (!(await pathExists(path.join(tempDir, "node_modules")))) {
          const installArgs = updatedLockfile
            ? ["ci"]
            : ["install", "--no-audit", "--no-fund"];
          const installRes = await runCommand("npm", installArgs, {
            cwd: tempDir,
            timeoutMs: 300_000,
            signal,
          });
          if (installRes.exitCode !== 0) {
            return {
              status: "failed",
              step: "build_test",
              retryable: true,
              error: commandErrorText(installRes, "npm install failed"),
            };
          }
        }

        const buildSteps: Array<[string, string[]]> = [
          ["npm", ["run", "typecheck", "--if-present"]],
          ["npm", ["test", "--if-present"]],
          ["npm", ["run", "build"]],
        ];
        for (const [cmd, args] of buildSteps) {
          const res = await runCommand(cmd, args, {
            cwd: tempDir,
            timeoutMs: 300_000,
            signal,
          });
          if (res.exitCode !== 0) {
            return {
              status: "failed",
              step: "build_test",
              retryable: true,
              error: commandErrorText(res, `${cmd} ${args.join(" ")} failed`),
            };
          }
        }

        // 5. Commit chore(release): vX.Y.Z and push ONLY the temporary branch (NO tag yet!).
        const filesToAdd = [
          "package.json",
          ...(updatedLockfile ? ["package-lock.json"] : []),
          "CHANGELOG.md",
        ];
        const addRes = await runCommand(
          "git",
          ["-C", tempDir, "add", ...filesToAdd],
          { timeoutMs: 15_000, signal },
        );
        if (addRes.exitCode !== 0) {
          return {
            status: "failed",
            step: "commit_push",
            retryable: true,
            error: commandErrorText(addRes, "git add failed"),
          };
        }

        const commitRes = await runCommand(
          "git",
          ["-C", tempDir, "commit", "-m", `chore(release): ${tagName}`],
          { timeoutMs: 30_000, signal },
        );
        if (commitRes.exitCode !== 0) {
          return {
            status: "failed",
            step: "commit_push",
            retryable: true,
            error: commandErrorText(commitRes, "git commit failed"),
          };
        }

        const releaseShaRes = await runCommand(
          "git",
          ["-C", tempDir, "rev-parse", "HEAD"],
          { timeoutMs: 15_000, signal },
        );
        if (releaseShaRes.exitCode !== 0 || !releaseShaRes.stdout.trim()) {
          return {
            status: "failed",
            step: "commit_push",
            retryable: true,
            error: commandErrorText(releaseShaRes, "failed to read releaseSha"),
          };
        }
        const releaseSha = releaseShaRes.stdout.trim();

        const pushTempRes = await runCommand(
          "git",
          [
            "-C",
            tempDir,
            "push",
            "-u",
            "origin",
            `HEAD:refs/heads/${tempBranch}`,
            "--force",
          ],
          { timeoutMs: 60_000, signal },
        );
        if (pushTempRes.exitCode !== 0) {
          return {
            status: "failed",
            step: "commit_push",
            retryable: true,
            error: commandErrorText(pushTempRes, "git push temp branch failed"),
          };
        }
        pushedTempBranch = tempBranch;

        // 6. Run pre-tag 3-OS test-bench on exact releaseSha.
        if (runTestBench) {
          const benchRes = await runCommand(
            "test-bench",
            [tempDir, "--targets", "linux,macos,windows", "--json"],
            { cwd: tempDir, timeoutMs: 900_000, signal },
          );
          const evaluated = evaluateTestBenchResult(benchRes);
          if (!evaluated.ok) {
            return {
              status: "failed",
              step: "test_bench",
              retryable: true,
              error: evaluated.summary,
            };
          }
        }

        // 7. Re-check origin/<defaultBranch> before fast-forwarding and tagging.
        const lsRemote = await runCommand(
          "git",
          ["-C", checkout, "ls-remote", "origin", `refs/heads/${defaultBranch}`],
          { timeoutMs: 30_000, signal },
        );
        if (lsRemote.exitCode !== 0) {
          return {
            status: "failed",
            step: "fast_forward",
            retryable: true,
            error: commandErrorText(lsRemote, "git ls-remote failed"),
          };
        }
        const remoteHeadSha = parseRemoteHeadSha(lsRemote.stdout, defaultBranch);
        if (remoteHeadSha && remoteHeadSha !== baseMainSha) {
          if (attempt < MAX_MAIN_RETRIES) {
            continue;
          }
          return {
            status: "failed",
            step: "fast_forward",
            retryable: true,
            error: `origin/${defaultBranch} advanced during test-bench (retries exhausted)`,
          };
        }

        // 8. Fast-forward <defaultBranch>, create annotated tag on exact releaseSha, and push tag.
        const ffPush = await runCommand(
          "git",
          [
            "-C",
            tempDir,
            "push",
            "origin",
            `${releaseSha}:refs/heads/${defaultBranch}`,
          ],
          { timeoutMs: 60_000, signal },
        );
        if (ffPush.exitCode !== 0) {
          if (attempt < MAX_MAIN_RETRIES) {
            continue;
          }
          return {
            status: "failed",
            step: "fast_forward",
            retryable: true,
            error: commandErrorText(ffPush, "fast-forward push failed"),
          };
        }

        const tagCreate = await runCommand(
          "git",
          [
            "-C",
            tempDir,
            "tag",
            "-a",
            tagName,
            releaseSha,
            "-m",
            `Release ${tagName}`,
          ],
          { timeoutMs: 15_000, signal },
        );
        if (tagCreate.exitCode !== 0) {
          return {
            status: "failed",
            step: "tag_push",
            retryable: true,
            error: commandErrorText(tagCreate, "git tag creation failed"),
          };
        }

        const tagPush = await runCommand(
          "git",
          ["-C", tempDir, "push", "origin", `refs/tags/${tagName}`],
          { timeoutMs: 60_000, signal },
        );
        if (tagPush.exitCode !== 0) {
          await runCommand("git", ["-C", tempDir, "tag", "-d", tagName], { timeoutMs: 15_000 }).catch(() => {});
          return {
            status: "failed",
            step: "tag_push",
            retryable: true,
            error: commandErrorText(tagPush, "git push tag failed"),
          };
        }

        return {
          status: "released",
          version: nextVersion,
          tagName,
          bump,
          releaseSha,
          changelogBody,
          releasedMergeShas: unreleasedPrs.map((pr) => pr.mergeCommitSha),
          releasedPrNumbers: unreleasedPrs.map((pr) => pr.number),
        };
      } finally {
        if (pushedTempBranch) {
          await runCommand(
            "git",
            ["-C", checkout, "push", "origin", "--delete", pushedTempBranch],
            { timeoutMs: 30_000 },
          ).catch(() => {});
        }
        if (worktreeAdded) {
          await runCommand(
            "git",
            ["-C", checkout, "worktree", "remove", "--force", tempDir],
            { timeoutMs: 30_000 },
          ).catch(() => {});
        }
        await rm(tempParent, { recursive: true, force: true }).catch(() => {});
      }
    }

    return {
      status: "failed",
      step: "fast_forward",
      retryable: true,
      error: "release retry loop exhausted",
    };
  }

  async function waitForHubAutomation(
    projectId: string | undefined,
    signal: AbortSignal,
  ): Promise<{ ok: true } | { ok: false; error: string }> {
    const deadline = now() + automationWaitMaxMs;
    if (projectId) {
      while (true) {
        signal.throwIfAborted();
        const show = await runCommand(
          "bb",
          [
            "automation",
            "show",
            HUB_AUTOMATION_ID,
            "--project",
            projectId,
            "--json",
          ],
          { timeoutMs: 15_000, signal },
        );
        if (show.exitCode !== 0) {
          // Graceful fallback to minute :17 guard below.
          break;
        }
        let parsed: {
          lastRunStatus?: string;
          nextRunAt?: number;
        } | null = null;
        try {
          parsed = JSON.parse(show.stdout.trim());
        } catch {
          break;
        }
        const status = parsed?.lastRunStatus;
        const nextRunAt = parsed?.nextRunAt;
        const current = now();
        const busy =
          status === "running" ||
          status === "in_progress" ||
          (typeof nextRunAt === "number" &&
            nextRunAt >= current &&
            nextRunAt - current < HUB_AUTOMATION_IMMINENT_MS);
        if (!busy) return { ok: true };
        if (current >= deadline) {
          return {
            ok: false,
            error: `Timed out waiting for ${HUB_AUTOMATION_ID} to finish`,
          };
        }
        await sleep(automationPollMs, signal);
      }
    }

    // Fallback wall-clock minute :17 guard when automation status is unavailable.
    while (new Date(now()).getMinutes() === 17) {
      signal.throwIfAborted();
      if (now() >= deadline) {
        return {
          ok: false,
          error: "Timed out waiting for :17 automation window",
        };
      }
      await sleep(automationPollMs, signal);
    }
    return { ok: true };
  }

  async function runUpdateHub(
    input: UpdateHubHostInput,
    ctx: { signal: AbortSignal },
  ): Promise<UpdateHubHostOutput> {
    const signal = ctx.signal;
    const expectedVersion = normalizeVersion(input.expectedVersion);

    const initialListRes = await runCommand("bb", ["plugin", "list", "--json"], {
      timeoutMs: 30_000,
      signal,
    });
    if (initialListRes.exitCode !== 0) {
      return {
        status: "failed",
        step: "plugin_list",
        retryable: true,
        error: commandErrorText(initialListRes, "bb plugin list failed"),
      };
    }
    const initialPlugins = parsePluginList(initialListRes.stdout);
    if (!initialPlugins) {
      return {
        status: "failed",
        step: "plugin_list",
        retryable: true,
        error: "Invalid JSON from bb plugin list",
      };
    }
    const initialPlugin = findInstalledPluginForRepo(initialPlugins, input.repo);
    if (!initialPlugin) {
      return { status: "not_installed" };
    }
    const pluginId = initialPlugin.id;

    let releaseLock: (() => Promise<void>) | null = null;
    try {
      releaseLock = await acquirePluginUpdateLock(pluginId, {
        lockDir: deps.lockDir,
        signal,
        now,
        sleep,
      });
    } catch (error) {
      return {
        status: "failed",
        step: "lock",
        retryable: true,
        error: redactError(
          error instanceof Error ? error.message : "lock acquisition failed",
        ),
      };
    }

    try {
      const waitRes = await waitForHubAutomation(input.projectId, signal);
      if (!waitRes.ok) {
        return {
          status: "failed",
          step: "automation_wait",
          retryable: true,
          error: waitRes.error,
        };
      }

      // Re-check installed plugin version after acquiring lock & waiting for automation.
      const preListRes = await runCommand("bb", ["plugin", "list", "--json"], {
        timeoutMs: 30_000,
        signal,
      });
      if (preListRes.exitCode !== 0) {
        return {
          status: "failed",
          step: "plugin_list",
          retryable: true,
          error: commandErrorText(preListRes, "bb plugin list failed"),
        };
      }
      const prePlugins = parsePluginList(preListRes.stdout);
      const currentPlugin = prePlugins
        ? findInstalledPluginForRepo(prePlugins, input.repo)
        : undefined;
      if (!currentPlugin) {
        return { status: "not_installed" };
      }
      const currentCmp =
        typeof currentPlugin.version === "string"
          ? compareSemver(currentPlugin.version, expectedVersion)
          : null;
      if (
        currentCmp !== null &&
        currentCmp >= 0 &&
        currentPlugin.status === "running"
      ) {
        return {
          status: "running",
          pluginId,
          version: normalizeVersion(currentPlugin.version!),
          alreadyCurrent: true,
        };
      }

      const updateArgs = ["plugin", "update", pluginId, "--yes"];
      if (input.bump === "minor" || input.bump === "major") {
        const match = expectedVersion.match(SEMVER_RE);
        if (match) {
          updateArgs.push("--range", `^${match[1]}.${match[2]}.0`);
        }
      }
      const updateRes = await runCommand("bb", updateArgs, {
        timeoutMs: 180_000,
        signal,
      });
      if (
        updateRes.exitCode !== 0 ||
        isRolledBackOutput(updateRes.stdout, updateRes.stderr)
      ) {
        return {
          status: "failed",
          step: "plugin_update",
          retryable: true,
          error: isRolledBackOutput(updateRes.stdout, updateRes.stderr)
            ? redactError(
                `Plugin update rolled back: ${updateRes.stderr || updateRes.stdout}`,
              )
            : commandErrorText(updateRes, "bb plugin update failed"),
        };
      }

      // Verify exact expectedVersion and running status.
      const verifyRes = await runCommand("bb", ["plugin", "list", "--json"], {
        timeoutMs: 30_000,
        signal,
      });
      if (verifyRes.exitCode !== 0) {
        return {
          status: "failed",
          step: "verify",
          retryable: true,
          error: commandErrorText(verifyRes, "bb plugin list verify failed"),
        };
      }
      const postPlugins = parsePluginList(verifyRes.stdout);
      const updatedPlugin = postPlugins
        ? findInstalledPluginForRepo(postPlugins, input.repo)
        : undefined;
      const updatedCmp =
        typeof updatedPlugin?.version === "string"
          ? compareSemver(updatedPlugin.version, expectedVersion)
          : null;
      if (
        !updatedPlugin ||
        updatedCmp === null ||
        updatedCmp < 0 ||
        updatedPlugin.status !== "running"
      ) {
        return {
          status: "failed",
          step: "verify",
          retryable: true,
          error: redactError(
            `Expected ${pluginId}@${expectedVersion} running, got ${updatedPlugin?.version ?? "missing"} (${updatedPlugin?.status ?? "unknown"})`,
          ),
        };
      }

      return {
        status: "running",
        pluginId,
        version: normalizeVersion(updatedPlugin.version!),
        alreadyCurrent: false,
      };
    } finally {
      await releaseLock();
    }
  }

  return {
    release: runRelease,
    update_hub: runUpdateHub,
  };
}

export const releaseHandlers = createReleaseHandlers();
