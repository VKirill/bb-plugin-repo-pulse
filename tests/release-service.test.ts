import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { Item } from "../src/modules/activity/index";
import { Github } from "../src/modules/activity/server/index";
import {
  createReleaseService,
  type DispatchHostClient,
  type DispatchServiceDependencies,
} from "../src/modules/dispatch/server/index";
import {
  computeNextSemver,
  createReleaseHandlers,
  isRolledBackOutput,
  prependChangelog,
  type CommandResult,
  type CommandRunner,
} from "../src/modules/placement/host/release-handlers";
import type { Section } from "../src/modules/placement/index";
import { configSchema } from "../src/modules/settings/index";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  const canonical = await realpath(dir);
  tempDirs.push(canonical);
  return canonical;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("release-handlers pure helpers", () => {
  it("computes next SemVer: minor for feat:/feat(, patch otherwise", () => {
    expect(
      computeNextSemver("1.2.3", [{ title: "feat: add release runner" }]),
    ).toEqual({ nextVersion: "1.3.0", bump: "minor" });
    expect(
      computeNextSemver("v1.2.3", [{ title: "feat(release): immediate push" }]),
    ).toEqual({ nextVersion: "1.3.0", bump: "minor" });
    expect(
      computeNextSemver("1.2.3", [
        { title: "fix: avoid race" },
        { title: "docs: update README" },
      ]),
    ).toEqual({ nextVersion: "1.2.4", bump: "patch" });
    expect(
      computeNextSemver("1.2.3", [{ title: "feature flag cleanup" }]),
    ).toEqual({ nextVersion: "1.2.4", bump: "patch" });
    expect(
      computeNextSemver("1.2.3", [
        {
          title: "Remember execution settings",
          commitMessages: ["fix: edge case", "feat(draft): persist model"],
        },
      ]),
    ).toEqual({ nextVersion: "1.3.0", bump: "minor" });
  });

  it("prepends CHANGELOG.md crediting every @author and #number", () => {
    const existing = `# Changelog\n\n## 1.0.0 — 2026-10-01\n\n- Initial release (#1, @owner)\n`;
    const result = prependChangelog(existing, {
      version: "1.1.0",
      date: "2026-12-26",
      prs: [
        { number: 42, title: "feat: fast release", author: "alice" },
        { number: 43, title: "fix: lock cleanup", author: "bob" },
      ],
    });
    expect(result.sectionBody).toBe(
      "- feat: fast release (#42, @alice)\n- fix: lock cleanup (#43, @bob)",
    );
    expect(result.fullContent).toContain("## 1.1.0 — 2026-12-26");
    expect(result.fullContent.indexOf("## 1.1.0")).toBeLessThan(
      result.fullContent.indexOf("## 1.0.0"),
    );

    const fresh = prependChangelog("", {
      version: "0.1.1",
      date: "2026-12-26",
      prs: [{ number: 7, title: "fix: typo", author: "carol" }],
    });
    expect(fresh.fullContent).toBe(
      "# Changelog\n\n## 0.1.1 — 2026-12-26\n\n- fix: typo (#7, @carol)\n",
    );
  });

  it("detects silent rolled-back output on exit code 0", () => {
    expect(isRolledBackOutput("Plugin foo was rolled back to 1.0.0", "")).toBe(
      true,
    );
    expect(isRolledBackOutput("", "status: rolled-back")).toBe(true);
    expect(isRolledBackOutput("Updated foo to 1.0.1 (running)", "")).toBe(false);
  });
});

describe("host release handler", () => {
  it("runs test-bench in temp worktree BEFORE pushing main and tag, and always cleans up", async () => {
    const checkout = await makeTempDir("repo-pulse-checkout-");
    const commands: Array<{ cmd: string; args: string[] }> = [];
    let observedPkgVersion = "";
    let observedLockVersion = "";
    let observedChangelog = "";

    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      commands.push({ cmd, args });
      if (cmd === "git") {
        if (args.includes("rev-parse") && args.includes("--show-toplevel")) {
          return { stdout: `${checkout}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("remote.origin.url")) {
          return {
            stdout: "https://github.com/owner/repo.git\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("tag") && args.includes("--contains")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rev-parse") && args.includes("origin/main")) {
          return { stdout: "base_main_sha_1\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("worktree") && args.includes("add")) {
          const wtDir = args[args.indexOf("--detach") + 1];
          await mkdir(path.join(wtDir, "node_modules"), { recursive: true });
          await writeFile(
            path.join(wtDir, "package.json"),
            JSON.stringify({ name: "repo", version: "1.2.3" }, null, 2),
          );
          await writeFile(
            path.join(wtDir, "package-lock.json"),
            JSON.stringify(
              {
                name: "repo",
                version: "1.2.3",
                packages: { "": { name: "repo", version: "1.2.3" } },
              },
              null,
              2,
            ),
          );
          await writeFile(
            path.join(wtDir, "CHANGELOG.md"),
            "# Changelog\n\n## 1.2.3 — 2026-10-01\n\n- Old (#1, @owner)\n",
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("commit")) {
          const wtDir = args[args.indexOf("-C") + 1];
          observedPkgVersion = JSON.parse(
            await readFile(path.join(wtDir, "package.json"), "utf8"),
          ).version;
          const lock = JSON.parse(
            await readFile(path.join(wtDir, "package-lock.json"), "utf8"),
          );
          observedLockVersion = `${lock.version}/${lock.packages[""].version}`;
          observedChangelog = await readFile(
            path.join(wtDir, "CHANGELOG.md"),
            "utf8",
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rev-parse") && args.includes("HEAD")) {
          return { stdout: "release_sha_130\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("ls-remote")) {
          return {
            stdout: "base_main_sha_1\trefs/heads/main\n",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (cmd === "test-bench") {
        return {
          stdout: JSON.stringify({
            profile: "bb-plugin",
            targets: ["linux", "macos", "windows"],
            results: [
              { target: "linux", steps: [{ name: "test", ok: true }] },
              { target: "macos", steps: [{ name: "test", ok: true }] },
              { target: "windows", steps: [{ name: "test", ok: true }] },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const handlers = createReleaseHandlers({
      runCommand: runner,
      now: () => Date.parse("2026-12-26T12:00:00Z"),
    });

    const result = await handlers.release(
      {
        checkoutPath: checkout,
        repo: "owner/repo",
        defaultBranch: "main",
        prs: [
          {
            number: 15,
            title: "feat: immediate release",
            author: "alice",
            mergeCommitSha: "merge_sha_15",
          },
        ],
        runTestBench: true,
      },
      { signal: new AbortController().signal } as any,
    );

    expect(result).toEqual({
      status: "released",
      version: "1.3.0",
      tagName: "v1.3.0",
      bump: "minor",
      releaseSha: "release_sha_130",
      changelogBody: "- feat: immediate release (#15, @alice)",
      releasedMergeShas: ["merge_sha_15"],
      releasedPrNumbers: [15],
    });

    expect(observedPkgVersion).toBe("1.3.0");
    expect(observedLockVersion).toBe("1.3.0/1.3.0");
    expect(observedChangelog).toContain("## 1.3.0 — 2026-12-26");

    const pushTempIdx = commands.findIndex(
      (c) =>
        c.cmd === "git" &&
        c.args.includes("HEAD:refs/heads/repo-pulse/release-v1.3.0"),
    );
    const benchIdx = commands.findIndex((c) => c.cmd === "test-bench");
    const pushMainIdx = commands.findIndex(
      (c) =>
        c.cmd === "git" &&
        c.args.includes("release_sha_130:refs/heads/main"),
    );
    const pushTagIdx = commands.findIndex(
      (c) => c.cmd === "git" && c.args.includes("refs/tags/v1.3.0"),
    );
    const deleteTempBranchIdx = commands.findIndex(
      (c) =>
        c.cmd === "git" &&
        c.args.includes("--delete") &&
        c.args.includes("repo-pulse/release-v1.3.0"),
    );
    const removeWtIdx = commands.findIndex(
      (c) =>
        c.cmd === "git" &&
        c.args.includes("worktree") &&
        c.args.includes("remove"),
    );

    expect(pushTempIdx).toBeGreaterThan(-1);
    expect(benchIdx).toBeGreaterThan(pushTempIdx);
    expect(pushMainIdx).toBeGreaterThan(benchIdx);
    expect(pushTagIdx).toBeGreaterThan(pushMainIdx);
    expect(deleteTempBranchIdx).toBeGreaterThan(pushTagIdx);
    expect(removeWtIdx).toBeGreaterThan(pushTagIdx);
  });

  it("pushes NO tag and NO main on red test-bench, and cleans up temp branch and worktree", async () => {
    const checkout = await makeTempDir("repo-pulse-checkout-red-");
    const commands: Array<{ cmd: string; args: string[] }> = [];

    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      commands.push({ cmd, args });
      if (cmd === "git") {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${checkout}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("remote.origin.url")) {
          return {
            stdout: "https://github.com/owner/repo.git\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("tag") && args.includes("--contains")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("origin/main")) {
          return { stdout: "base_main_sha_1\n", stderr: "", exitCode: 0 };
        }
        if (args.includes("worktree") && args.includes("add")) {
          const wtDir = args[args.indexOf("--detach") + 1];
          await mkdir(path.join(wtDir, "node_modules"), { recursive: true });
          await writeFile(
            path.join(wtDir, "package.json"),
            JSON.stringify({ name: "repo", version: "1.2.3" }),
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rev-parse") && args.includes("HEAD")) {
          return { stdout: "release_sha_red\n", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (cmd === "test-bench") {
        return {
          stdout: JSON.stringify({
            results: [
              { target: "linux", steps: [{ name: "test", ok: true }] },
              {
                target: "windows",
                steps: [
                  { name: "test", ok: false, headline: "win32 path failed" },
                ],
              },
            ],
          }),
          stderr: "",
          exitCode: 1,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const handlers = createReleaseHandlers({ runCommand: runner });
    const result = await handlers.release(
      {
        checkoutPath: checkout,
        repo: "owner/repo",
        defaultBranch: "main",
        prs: [
          {
            number: 16,
            title: "fix: win32",
            author: "bob",
            mergeCommitSha: "merge_sha_16",
          },
        ],
        runTestBench: true,
      },
      { signal: new AbortController().signal } as any,
    );

    expect(result).toMatchObject({
      status: "failed",
      step: "test_bench",
      retryable: true,
    });
    if (result.status === "failed") {
      expect(result.error).toContain("windows/test: win32 path failed");
    }

    expect(
      commands.some(
        (c) => c.cmd === "git" && c.args.some((a) => a.includes("refs/heads/main")),
      ),
    ).toBe(false);
    expect(
      commands.some(
        (c) => c.cmd === "git" && c.args.some((a) => a.includes("refs/tags/")),
      ),
    ).toBe(false);
    expect(
      commands.some(
        (c) =>
          c.cmd === "git" &&
          c.args.includes("--delete") &&
          c.args.includes("repo-pulse/release-v1.2.4"),
      ),
    ).toBe(true);
    expect(
      commands.some(
        (c) =>
          c.cmd === "git" &&
          c.args.includes("worktree") &&
          c.args.includes("remove"),
      ),
    ).toBe(true);
  });

  it("recreates release commit and re-runs test-bench when origin/main advances during test-bench", async () => {
    const checkout = await makeTempDir("repo-pulse-checkout-race-");
    let revParseMainCalls = 0;
    let lsRemoteCalls = 0;
    let benchCalls = 0;
    const pushedMainRefs: string[] = [];

    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      if (cmd === "git") {
        if (args.includes("--show-toplevel")) {
          return { stdout: `${checkout}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("remote.origin.url")) {
          return {
            stdout: "https://github.com/owner/repo.git\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("tag") && args.includes("--contains")) {
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rev-parse") && args.includes("origin/main")) {
          revParseMainCalls++;
          const sha =
            revParseMainCalls === 1 ? "main_sha_v1" : "main_sha_v2";
          return { stdout: `${sha}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("worktree") && args.includes("add")) {
          const wtDir = args[args.indexOf("--detach") + 1];
          await mkdir(path.join(wtDir, "node_modules"), { recursive: true });
          await writeFile(
            path.join(wtDir, "package.json"),
            JSON.stringify({ name: "repo", version: "2.0.0" }),
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("rev-parse") && args.includes("HEAD")) {
          const sha =
            revParseMainCalls === 1 ? "rel_sha_attempt1" : "rel_sha_attempt2";
          return { stdout: `${sha}\n`, stderr: "", exitCode: 0 };
        }
        if (args.includes("ls-remote")) {
          lsRemoteCalls++;
          // First attempt sees origin/main advanced to main_sha_v2; second attempt matches!
          return {
            stdout: "main_sha_v2\trefs/heads/main\n",
            stderr: "",
            exitCode: 0,
          };
        }
        if (args.includes("push") && args.some((a) => a.endsWith(":refs/heads/main"))) {
          pushedMainRefs.push(args.find((a) => a.endsWith(":refs/heads/main"))!);
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (cmd === "test-bench") {
        benchCalls++;
        return {
          stdout: JSON.stringify({
            results: [
              { target: "linux", steps: [{ name: "test", ok: true }] },
              { target: "macos", steps: [{ name: "test", ok: true }] },
              { target: "windows", steps: [{ name: "test", ok: true }] },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const handlers = createReleaseHandlers({ runCommand: runner });
    const result = await handlers.release(
      {
        checkoutPath: checkout,
        repo: "owner/repo",
        defaultBranch: "main",
        prs: [
          {
            number: 20,
            title: "fix: concurrent merge",
            author: "alice",
            mergeCommitSha: "merge_sha_20",
          },
        ],
        runTestBench: true,
      },
      { signal: new AbortController().signal } as any,
    );

    expect(result).toMatchObject({
      status: "released",
      version: "2.0.1",
      tagName: "v2.0.1",
      releaseSha: "rel_sha_attempt2",
    });
    expect(benchCalls).toBe(2);
    expect(lsRemoteCalls).toBe(2);
    expect(pushedMainRefs).toEqual(["rel_sha_attempt2:refs/heads/main"]);
  });

  it("update_hub detects silent rollback on exit 0, skips already-current, and coordinates with auto_tazi6qlubjo", async () => {
    const lockDir = await makeTempDir("repo-pulse-locks-");

    // Case 1: silent rolled-back output on exit 0 -> fails cleanly
    const rollbackHandlers = createReleaseHandlers({
      lockDir,
      sleep: async () => {},
      runCommand: async (cmd, args) => {
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "list") {
          return {
            stdout: JSON.stringify({
              plugins: [
                {
                  id: "repo-pulse",
                  source: "git:https://github.com/owner/repo.git",
                  version: "1.0.0",
                  status: "running",
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "automation") {
          return {
            stdout: JSON.stringify({
              id: "auto_tazi6qlubjo",
              enabled: true,
              lastRunStatus: "succeeded",
              nextRunAt: Date.now() + 300_000,
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "update") {
          return {
            stdout: "Plugin repo-pulse failed to start and was rolled back to 1.0.0",
            stderr: "",
            exitCode: 0,
          };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const rollbackRes = await rollbackHandlers.update_hub(
      {
        repo: "owner/repo",
        expectedVersion: "1.0.1",
        bump: "patch",
        projectId: "proj_1",
      },
      { signal: new AbortController().signal } as any,
    );
    expect(rollbackRes).toMatchObject({
      status: "failed",
      step: "plugin_update",
      retryable: true,
    });

    // Case 2: already running at target version -> skips duplicate bb plugin update
    let updateCalled = false;
    const currentHandlers = createReleaseHandlers({
      lockDir,
      sleep: async () => {},
      runCommand: async (cmd, args) => {
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "list") {
          return {
            stdout: JSON.stringify([
              {
                id: "repo-pulse",
                source: "git:https://github.com/owner/repo.git",
                version: "1.0.1",
                status: "running",
              },
            ]),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "automation") {
          return {
            stdout: JSON.stringify({
              id: "auto_tazi6qlubjo",
              lastRunStatus: "succeeded",
              nextRunAt: Date.now() + 300_000,
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "update") {
          updateCalled = true;
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const currentRes = await currentHandlers.update_hub(
      {
        repo: "owner/repo",
        expectedVersion: "1.0.1",
        bump: "patch",
        projectId: "proj_1",
      },
      { signal: new AbortController().signal } as any,
    );
    expect(currentRes).toEqual({
      status: "running",
      pluginId: "repo-pulse",
      version: "1.0.1",
      alreadyCurrent: true,
    });
    expect(updateCalled).toBe(false);

    // Case 3: coordinates with running auto_tazi6qlubjo before running bb plugin update --range
    let autoChecks = 0;
    let updatedArgs: string[] = [];
    let pluginVersion = "1.0.1";
    const coordHandlers = createReleaseHandlers({
      lockDir,
      sleep: async () => {},
      runCommand: async (cmd, args) => {
        if (cmd === "bb" && args[0] === "automation") {
          autoChecks++;
          return {
            stdout: JSON.stringify({
              id: "auto_tazi6qlubjo",
              lastRunStatus: autoChecks === 1 ? "running" : "succeeded",
              nextRunAt: Date.now() + 300_000,
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "list") {
          return {
            stdout: JSON.stringify({
              plugins: [
                {
                  id: "repo-pulse",
                  source: "git:https://github.com/owner/repo.git",
                  version: pluginVersion,
                  status: "running",
                },
              ],
            }),
            stderr: "",
            exitCode: 0,
          };
        }
        if (cmd === "bb" && args[0] === "plugin" && args[1] === "update") {
          updatedArgs = args;
          pluginVersion = "1.1.0";
          return { stdout: "Updated repo-pulse to 1.1.0", stderr: "", exitCode: 0 };
        }
        return { stdout: "", stderr: "", exitCode: 0 };
      },
    });

    const coordRes = await coordHandlers.update_hub(
      {
        repo: "owner/repo",
        expectedVersion: "1.1.0",
        bump: "minor",
        projectId: "proj_1",
      },
      { signal: new AbortController().signal } as any,
    );
    expect(autoChecks).toBe(2);
    expect(updatedArgs).toEqual([
      "plugin",
      "update",
      "repo-pulse",
      "--yes",
      "--range",
      "^1.1.0",
    ]);
    expect(coordRes).toEqual({
      status: "running",
      pluginId: "repo-pulse",
      version: "1.1.0",
      alreadyCurrent: false,
    });
  });
});

describe("server release-service", () => {
  function makeMergedPr(
    number: number,
    overrides: Partial<Item> = {},
  ): Item {
    return {
      id: `owner/repo:pr:${number}`,
      repo: "owner/repo",
      kind: "pr",
      number,
      author: "contributor",
      title: `feat: change #${number}`,
      url: `https://github.com/owner/repo/pull/${number}`,
      updated: "2026-12-26T10:00:00Z",
      fingerprint: `fp-${number}`,
      status: "waiting",
      closed: true,
      mergedAt: `2026-12-26T10:0${number}:00Z`,
      mergeCommitSha: `merge_sha_${number}`,
      ...overrides,
    };
  }

  function makeReleaseTestHarness(options: {
    hostCall: DispatchHostClient["call"];
    fetcher: typeof fetch;
    items?: Item[];
  }) {
    const items = new Map<string, Item>(
      (options.items ?? []).map((item) => [item.id, item]),
    );
    const config = configSchema.parse({
      owner: "owner",
      projectId: "proj_1",
      hostId: "host_1",
      repositories: ["owner/repo"],
      checkouts: { "owner/repo": "/work/repo" },
      prAutomation: {
        enabled: true,
        autoReleaseAfterMerge: true,
        autoReleaseOnMergedPr: true,
        runTestBenchBeforeMerge: true,
      },
    });
    const sections: Section[] = [
      {
        id: "folder_1",
        projectId: "proj_1",
        parentId: null,
        name: "repo",
        path: "/work/repo",
        hostId: "host_1",
        kind: "folder",
      },
    ];
    const publish = vi.fn();
    const logger = {
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
    };
    const deps = {
      host: { call: options.hostCall },
      projectFolders: { list: async () => sections },
      items,
      lifecycle: new AbortController(),
      getConfig: () => config,
      logger,
    } as unknown as DispatchServiceDependencies;

    const service = createReleaseService({
      deps,
      put: async (item) => {
        items.set(item.id, item);
      },
      publish,
      createGithub: async () => ({
        api: new Github(
          "ghp_testtoken123",
          { get: async () => undefined, set: async () => {} },
          options.fetcher,
        ),
        budget: { used: 0, reset: Date.now() + 3_600_000 },
        credential: "ghp_testtoken123",
      }),
      persistGithub: async () => {},
    });

    return { service, items, publish, logger };
  }

  it("executes host release -> GitHub createRelease -> host update_hub -> PR comment -> marks PR done", async () => {
    const callOrder: string[] = [];
    const comments: Array<{ number: number; body: string }> = [];

    const hostCall = (async (method: string, input: any) => {
      callOrder.push(`host:${method}`);
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        return {
          status: "released" as const,
          version: "1.1.0",
          tagName: "v1.1.0",
          bump: "minor" as const,
          releaseSha: "rel_sha_110",
          changelogBody: "- feat: change #1 (#1, @contributor)",
          releasedMergeShas: ["merge_sha_1"],
          releasedPrNumbers: [1],
        };
      }
      if (method === "update_hub") {
        return {
          status: "running" as const,
          pluginId: "repo-pulse",
          version: "1.1.0",
          alreadyCurrent: false,
        };
      }
      throw new Error(`unexpected host method ${method}`);
    }) as DispatchHostClient["call"];

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo") {
        return new Response(JSON.stringify({ default_branch: "main" }), {
          status: 200,
        });
      }
      if (method === "POST" && url.pathname === "/repos/owner/repo/releases") {
        callOrder.push("github:createRelease");
        return new Response(
          JSON.stringify({
            id: 500,
            tag_name: "v1.1.0",
            html_url: "https://github.com/owner/repo/releases/tag/v1.1.0",
          }),
          { status: 201 },
        );
      }
      const commentMatch = url.pathname.match(
        /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/,
      );
      if (method === "POST" && commentMatch) {
        callOrder.push(`github:comment:${commentMatch[1]}`);
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        comments.push({ number: Number(commentMatch[1]), body: parsed.body });
        return new Response(JSON.stringify({ id: 901 }), { status: 201 });
      }
      return new Response("{}", { status: 200 });
    };

    const pr1 = makeMergedPr(1);
    const { service, items } = makeReleaseTestHarness({
      hostCall,
      fetcher,
      items: [pr1],
    });

    const res = await service.triggerRelease("owner/repo");
    expect(res).toEqual({
      status: "released",
      version: "1.1.0",
      tagName: "v1.1.0",
      releaseSha: "rel_sha_110",
      prNumbers: [1],
    });
    expect(callOrder).toEqual([
      "host:inspect",
      "host:release",
      "github:createRelease",
      "host:update_hub",
      "github:comment:1",
    ]);
    expect(comments).toEqual([
      {
        number: 1,
        body: "Thank you @contributor! Your changes have been released in [v1.1.0](https://github.com/owner/repo/releases/tag/v1.1.0).",
      },
    ]);
    expect(items.get(pr1.id)).toMatchObject({
      status: "done",
      releasedMergeSha: "merge_sha_1",
    });
  });

  it("queues a PR merged during an active release and runs it immediately as the next release", async () => {
    let releaseCount = 0;
    let resolveFirstRelease!: () => void;
    const firstReleaseStarted = new Promise<void>((resolve) => {
      resolveFirstRelease = resolve;
    });
    let continueFirstRelease!: () => void;
    const firstReleaseGate = new Promise<void>((resolve) => {
      continueFirstRelease = resolve;
    });
    const releasedBatches: number[][] = [];

    const hostCall = (async (method: string, input: any) => {
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        releaseCount++;
        const prNumbers = input.prs.map((p: any) => p.number);
        releasedBatches.push(prNumbers);
        if (releaseCount === 1) {
          resolveFirstRelease();
          await firstReleaseGate;
        }
        return {
          status: "released" as const,
          version: `1.${releaseCount}.0`,
          tagName: `v1.${releaseCount}.0`,
          bump: "minor" as const,
          releaseSha: `rel_sha_${releaseCount}`,
          changelogBody: `Release ${releaseCount}`,
          releasedMergeShas: input.prs.map((p: any) => p.mergeCommitSha),
          releasedPrNumbers: prNumbers,
        };
      }
      if (method === "update_hub") {
        return {
          status: "running" as const,
          pluginId: "repo-pulse",
          version: input.expectedVersion,
          alreadyCurrent: false,
        };
      }
      throw new Error(`unexpected host method ${method}`);
    }) as DispatchHostClient["call"];

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo") {
        return new Response(JSON.stringify({ default_branch: "main" }), {
          status: 200,
        });
      }
      if (method === "POST" && url.pathname === "/repos/owner/repo/releases") {
        const parsed = JSON.parse(String(init?.body ?? "{}"));
        return new Response(
          JSON.stringify({
            id: 500 + releaseCount,
            tag_name: parsed.tag_name,
            html_url: `https://github.com/owner/repo/releases/tag/${parsed.tag_name}`,
          }),
          { status: 201 },
        );
      }
      if (method === "POST") {
        return new Response(JSON.stringify({ id: 901 }), { status: 201 });
      }
      return new Response("{}", { status: 200 });
    };

    const pr1 = makeMergedPr(1);
    const { service, items } = makeReleaseTestHarness({
      hostCall,
      fetcher,
      items: [pr1],
    });

    const firstPromise = service.triggerRelease("owner/repo");
    await firstReleaseStarted;

    // While PR #1 is releasing, PR #2 merges!
    const pr2 = makeMergedPr(2);
    items.set(pr2.id, pr2);
    const secondTrigger = await service.triggerRelease("owner/repo");
    expect(secondTrigger).toEqual({ status: "queued" });

    continueFirstRelease();
    await firstPromise;
    await service.waitForIdle("owner/repo");

    expect(releasedBatches).toEqual([[1], [2]]);
    expect(items.get(pr1.id)).toMatchObject({
      status: "done",
      releasedMergeSha: "merge_sha_1",
    });
    expect(items.get(pr2.id)).toMatchObject({
      status: "done",
      releasedMergeSha: "merge_sha_2",
    });
  });

  it("records releaseFailedStep and releaseFailedError on failure without marking PR done, and retryRelease recovers cleanly", async () => {
    let shouldFail = true;
    const hostCall = (async (method: string, input: any) => {
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        if (shouldFail) {
          return {
            status: "failed" as const,
            step: "test_bench" as const,
            retryable: true,
            error: "windows/test failed with token ghp_secret12345",
          };
        }
        return {
          status: "released" as const,
          version: "1.0.1",
          tagName: "v1.0.1",
          bump: "patch" as const,
          releaseSha: "rel_sha_101",
          changelogBody: "- fix: recovered (#1, @contributor)",
          releasedMergeShas: ["merge_sha_1"],
          releasedPrNumbers: [1],
        };
      }
      if (method === "update_hub") {
        return {
          status: "running" as const,
          pluginId: "repo-pulse",
          version: "1.0.1",
        };
      }
      throw new Error(`unexpected host method ${method}`);
    }) as DispatchHostClient["call"];

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo") {
        return new Response(JSON.stringify({ default_branch: "main" }), {
          status: 200,
        });
      }
      if (method === "POST" && url.pathname === "/repos/owner/repo/releases") {
        return new Response(
          JSON.stringify({
            id: 505,
            tag_name: "v1.0.1",
            html_url: "https://github.com/owner/repo/releases/tag/v1.0.1",
          }),
          { status: 201 },
        );
      }
      return new Response(JSON.stringify({ id: 902 }), { status: 201 });
    };

    const pr1 = makeMergedPr(1, { title: "fix: recovered" });
    const { service, items } = makeReleaseTestHarness({
      hostCall,
      fetcher,
      items: [pr1],
    });

    const failed = await service.triggerRelease("owner/repo");
    expect(failed).toMatchObject({ status: "failed", step: "test_bench" });
    const afterFail = items.get(pr1.id)!;
    expect(afterFail.status).toBe("waiting");
    expect(afterFail.releasedMergeSha).toBeUndefined();
    expect(afterFail.releaseFailedStep).toBe("test_bench");
    expect(afterFail.releaseFailedError).toContain("[REDACTED]");
    expect(afterFail.releaseFailedError).not.toContain("ghp_secret12345");

    // Non-forced trigger does not hammer failed release automatically.
    expect(await service.triggerRelease("owner/repo")).toEqual({
      status: "skipped",
    });

    // Manual retry recovers cleanly and clears failure fields.
    shouldFail = false;
    const recovered = await service.retryRelease("owner/repo");
    expect(recovered).toMatchObject({
      status: "released",
      tagName: "v1.0.1",
    });
    const afterRecover = items.get(pr1.id)!;
    expect(afterRecover.status).toBe("done");
    expect(afterRecover.releasedMergeSha).toBe("merge_sha_1");
    expect(afterRecover.releaseFailedStep).toBeUndefined();
    expect(afterRecover.releaseFailedError).toBeUndefined();
  });

  it("idempotently completes GitHub Release, hub update, and thank-you comment on retry after tag already exists", async () => {
    const calls: string[] = [];
    let releaseExists = false;
    let commentExists = false;
    const hostCall = (async (method: string, input: any) => {
      calls.push(`host:${method}`);
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        return {
          status: "already_released" as const,
          tagName: "v1.2.0",
          releasedMergeShas: ["merge_sha_1"],
        };
      }
      if (method === "update_hub") {
        return {
          status: "running" as const,
          pluginId: "repo",
          version: input.expectedVersion,
          alreadyCurrent: false,
        };
      }
      throw new Error(`unexpected ${method}`);
    }) as DispatchHostClient["call"];

    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo") {
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      }
      if (method === "GET" && url.pathname.endsWith("/commits")) {
        return new Response(
          JSON.stringify([{ commit: { message: "feat: add setting\n\ndetails" } }]),
          { status: 200 },
        );
      }
      if (method === "GET" && url.pathname === "/repos/owner/repo/releases/tags/v1.2.0") {
        if (!releaseExists) return new Response("Not Found", { status: 404 });
        return new Response(
          JSON.stringify({ id: 700, tag_name: "v1.2.0", html_url: "https://github.com/owner/repo/releases/tag/v1.2.0" }),
          { status: 200 },
        );
      }
      if (method === "POST" && url.pathname === "/repos/owner/repo/releases") {
        calls.push("github:createRelease");
        releaseExists = true;
        return new Response(
          JSON.stringify({ id: 700, tag_name: "v1.2.0", html_url: "https://github.com/owner/repo/releases/tag/v1.2.0" }),
          { status: 201 },
        );
      }
      if (method === "GET" && url.pathname === "/repos/owner/repo/issues/1/comments") {
        return new Response(
          JSON.stringify(commentExists ? [{ id: 1, body: "Released in v1.2.0." }] : []),
          { status: 200 },
        );
      }
      if (method === "POST" && url.pathname === "/repos/owner/repo/issues/1/comments") {
        calls.push("github:comment");
        commentExists = true;
        return new Response(JSON.stringify({ id: 88 }), { status: 201 });
      }
      return new Response("{}", { status: 200 });
    };

    const pr1 = makeMergedPr(1);
    const { service, items } = makeReleaseTestHarness({
      hostCall,
      fetcher,
      items: [pr1],
    });

    const res = await service.retryRelease("owner/repo");
    expect(res).toMatchObject({ status: "already_released", tagName: "v1.2.0" });
    expect(calls).toEqual([
      "host:inspect",
      "host:release",
      "github:createRelease",
      "host:update_hub",
      "github:comment",
    ]);
    expect(items.get(pr1.id)).toMatchObject({
      status: "done",
      releasedMergeSha: "merge_sha_1",
    });

    // Re-running with release + comment already present skips duplicate GitHub Release and comment.
    calls.length = 0;
    items.set(pr1.id, makeMergedPr(1));
    await service.retryRelease("owner/repo");
    expect(calls).toEqual(["host:inspect", "host:release", "host:update_hub"]);
  });

  it("tags an existing untagged chore(release) commit on main after test-bench without bumping version again", async () => {
    const checkout = await makeTempDir("repo-pulse-untagged-");
    const commands: Array<{ cmd: string; args: string[] }> = [];
    let worktreePath = "";
    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      commands.push({ cmd, args });
      if (cmd === "git") {
        if (args.includes("--show-toplevel"))
          return { stdout: `${checkout}\n`, stderr: "", exitCode: 0 };
        if (args.includes("remote.origin.url"))
          return { stdout: "https://github.com/owner/repo.git\n", stderr: "", exitCode: 0 };
        if (args.includes("tag") && args.includes("--contains"))
          return { stdout: "", stderr: "", exitCode: 0 };
        if (args.includes("rev-parse") && args.includes("origin/main"))
          return { stdout: "untagged_release_sha\n", stderr: "", exitCode: 0 };
        if (args.includes("worktree") && args.includes("add")) {
          worktreePath = args[args.indexOf("--detach") + 1];
          await mkdir(worktreePath, { recursive: true });
          await writeFile(
            path.join(worktreePath, "package.json"),
            JSON.stringify({ name: "demo", version: "0.26.1" }),
          );
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("log") && args.includes("--pretty=%s"))
          return { stdout: "chore(release): v0.26.1\n", stderr: "", exitCode: 0 };
        if (args.includes("tag") && args.includes("-l"))
          return { stdout: "", stderr: "", exitCode: 0 };
        if (args.includes("--is-ancestor"))
          return { stdout: "", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      if (cmd === "test-bench") {
        return {
          stdout: JSON.stringify({
            results: [
              { target: "linux", steps: [{ name: "test", ok: true }] },
              { target: "macos", steps: [{ name: "test", ok: true }] },
              { target: "windows", steps: [{ name: "test", ok: true }] },
            ],
          }),
          stderr: "",
          exitCode: 0,
        };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };

    const handlers = createReleaseHandlers({ runCommand: runner });
    const res = await handlers.release(
      {
        checkoutPath: checkout,
        repo: "owner/repo",
        defaultBranch: "main",
        prs: [
          {
            number: 49,
            title: "fix: draft settings",
            author: "alice",
            mergeCommitSha: "merge_sha_49",
          },
        ],
        runTestBench: true,
      },
      { signal: new AbortController().signal },
    );

    expect(res).toMatchObject({
      status: "released",
      version: "0.26.1",
      tagName: "v0.26.1",
      bump: "patch",
      releaseSha: "untagged_release_sha",
    });
    const benchIdx = commands.findIndex((c) => c.cmd === "test-bench");
    const tagPushIdx = commands.findIndex(
      (c) => c.cmd === "git" && c.args.includes("refs/tags/v0.26.1"),
    );
    expect(benchIdx).toBeGreaterThan(-1);
    expect(tagPushIdx).toBeGreaterThan(benchIdx);
    expect(commands.some((c) => c.cmd === "git" && c.args.includes("commit"))).toBe(false);
    expect(
      commands.some((c) => c.cmd === "git" && c.args.some((a) => a.includes("refs/heads/main"))),
    ).toBe(false);
  });

  it("SKILL.md fix stage specifies bounded single internal check and single closure pass", async () => {
    const skill = await readFile(
      path.join(process.cwd(), "skills/repo-pulse/SKILL.md"),
      "utf8",
    );
    expect(skill).toMatch(/at most one.*internal check/i);
    expect(skill).toMatch(/at most one.*fix pass/i);
    expect(skill).toMatch(/never expand PR scope/i);
  });

  it("does not stamp releaseFailedStep when lifecycle signal is aborted during plugin reload", async () => {
    const lifecycle = new AbortController();
    const hostCall = (async (method: string, input: any) => {
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        lifecycle.abort();
        throw new Error("Aborted");
      }
      throw new Error(`unexpected ${method}`);
    }) as DispatchHostClient["call"];

    const fetcher: typeof fetch = async () =>
      new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });

    const pr1 = makeMergedPr(1);
    const items = new Map<string, Item>([[pr1.id, pr1]]);
    const config = configSchema.parse({
      owner: "owner",
      repositories: ["owner/repo"],
      projectId: "project",
      hostId: "host",
      checkouts: { "owner/repo": "/work/repo" },
      prAutomation: { enabled: true, autoReleaseOnMergedPr: true },
    });
    const service = createReleaseService({
      deps: {
        host: { call: hostCall } as DispatchHostClient,
        projectFolders: {
          list: async () => [
            {
              id: "sec_1",
              kind: "folder",
              name: "repo",
              projectId: "project",
              hostId: "host",
              path: "/work/repo",
            },
          ],
        } as any,
        items,
        lifecycle,
        getConfig: () => config,
      } as DispatchServiceDependencies,
      put: async (next) => {
        items.set(next.id, next);
      },
      publish: () => {},
      createGithub: async (signal) => ({
        api: new Github(
          "tok",
          { get: async () => undefined, set: async () => {} },
          fetcher,
          undefined,
          signal,
        ),
        budget: { used: 0, reset: Date.now() + 3_600_000 },
        credential: "tok",
      }),
      persistGithub: async () => {},
    });

    const res = await service.triggerRelease("owner/repo");
    expect(res).toMatchObject({ status: "failed", step: "release" });
    expect(items.get(pr1.id)?.releaseFailedStep).toBeUndefined();
    expect(items.get(pr1.id)?.releaseFailedError).toBeUndefined();
    expect(items.get(pr1.id)?.status).toBe("waiting");
  });

  it("update_hub returns alreadyCurrent when hub already runs a newer version than expectedVersion", async () => {
    const lockDir = await makeTempDir("repo-pulse-lock-");
    const commands: string[][] = [];
    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      commands.push([cmd, ...args]);
      if (cmd === "bb" && args[0] === "plugin" && args[1] === "list") {
        return {
          stdout: JSON.stringify([
            {
              id: "project-folders",
              source: "git:https://github.com/owner/repo.git@semver:^0.27.0",
              version: "0.27.0",
              status: "running",
              enabled: true,
            },
          ]),
          stderr: "",
          exitCode: 0,
        };
      }
      if (cmd === "bb" && args[0] === "automation") {
        return { stdout: "", stderr: "not found", exitCode: 1 };
      }
      throw new Error(`unexpected command ${cmd} ${args.join(" ")}`);
    };

    const handlers = createReleaseHandlers({
      runCommand: runner,
      lockDir,
      now: () => Date.UTC(2026, 11, 26, 10, 5, 0),
    });
    const res = await handlers.update_hub(
      { repo: "owner/repo", expectedVersion: "0.26.1", bump: "patch" },
      { signal: new AbortController().signal },
    );

    expect(res).toEqual({
      status: "running",
      pluginId: "project-folders",
      version: "0.27.0",
      alreadyCurrent: true,
    });
    expect(commands.some((c) => c.includes("update"))).toBe(false);
  });

  it("excludes failed PRs from automatic batches, rejects unpushed local tags, paginates commits, and requires release notice text for comment dedupe", async () => {
    // 1. Unpushed local tag is deleted and re-tagged instead of returning already_released.
    const checkout = await makeTempDir("repo-pulse-local-tag-");
    const gitCalls: string[][] = [];
    const runner: CommandRunner = async (cmd, args): Promise<CommandResult> => {
      if (cmd === "git") {
        gitCalls.push(args);
        if (args.includes("--show-toplevel")) return { stdout: `${checkout}\n`, stderr: "", exitCode: 0 };
        if (args.includes("remote.origin.url")) return { stdout: "https://github.com/owner/repo.git\n", stderr: "", exitCode: 0 };
        if (args.includes("tag") && args.includes("--contains")) return { stdout: "v1.0.1\n", stderr: "", exitCode: 0 };
        if (args.includes("ls-remote") && args.includes("--tags")) return { stdout: "", stderr: "", exitCode: 0 };
        if (args.includes("rev-parse") && args.includes("origin/main")) return { stdout: "sha_rel\n", stderr: "", exitCode: 0 };
        if (args.includes("worktree") && args.includes("add")) {
          const wt = args[args.indexOf("--detach") + 1];
          await mkdir(wt, { recursive: true });
          await writeFile(path.join(wt, "package.json"), JSON.stringify({ name: "demo", version: "1.0.1" }));
          return { stdout: "", stderr: "", exitCode: 0 };
        }
        if (args.includes("log") && args.includes("--pretty=%s")) return { stdout: "chore(release): v1.0.1\n", stderr: "", exitCode: 0 };
        return { stdout: "", stderr: "", exitCode: 0 };
      }
      return { stdout: "", stderr: "", exitCode: 0 };
    };
    const handlers = createReleaseHandlers({ runCommand: runner });
    const tagRes = await handlers.release(
      {
        checkoutPath: checkout,
        repo: "owner/repo",
        defaultBranch: "main",
        prs: [{ number: 1, title: "fix: a", author: "alice", mergeCommitSha: "m1" }],
        runTestBench: false,
      },
      { signal: new AbortController().signal },
    );
    expect(tagRes).toMatchObject({ status: "released", tagName: "v1.0.1" });
    expect(gitCalls.some((a) => a.includes("tag") && a.includes("-d") && a.includes("v1.0.1"))).toBe(true);

    // 2. Auto batch skips failed PR #1, paginates >100 commits, and does not suppress comment on casual tag mention.
    const failedPr = makeMergedPr(1, { releaseFailedStep: "update_hub", releaseFailedError: "err" });
    const freshPr = makeMergedPr(2, { title: "Update settings" });
    const receivedPrs: any[] = [];
    const postedComments: string[] = [];
    const hostCall = (async (method: string, input: any) => {
      if (method === "inspect") return { path: input.path };
      if (method === "release") {
        receivedPrs.push(...input.prs);
        return {
          status: "released" as const,
          version: "1.3.0",
          tagName: "v1.3.0",
          bump: "minor" as const,
          releaseSha: "rel_130",
          changelogBody: "- Update settings (#2, @contributor)",
          releasedMergeShas: ["merge_sha_2"],
          releasedPrNumbers: [2],
        };
      }
      return { status: "running" as const, pluginId: "repo", version: "1.3.0" };
    }) as DispatchHostClient["call"];
    const fetcher: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      const method = (init?.method ?? "GET").toUpperCase();
      if (method === "GET" && url.pathname === "/repos/owner/repo")
        return new Response(JSON.stringify({ default_branch: "main" }), { status: 200 });
      if (method === "GET" && url.pathname === "/repos/owner/repo/pulls/2/commits") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page === 1) {
          return new Response(
            JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ commit: { message: `fix: item ${i}` } }))),
            { status: 200 },
          );
        }
        return new Response(JSON.stringify([{ commit: { message: "feat: commit 101" } }]), { status: 200 });
      }
      if (method === "GET" && url.pathname.includes("/releases/tags/"))
        return new Response("Not Found", { status: 404 });
      if (method === "POST" && url.pathname.endsWith("/releases"))
        return new Response(JSON.stringify({ id: 5, tag_name: "v1.3.0", html_url: "https://github.com/owner/repo/releases/tag/v1.3.0" }), { status: 201 });
      if (method === "GET" && url.pathname.endsWith("/comments"))
        return new Response(JSON.stringify([{ id: 1, body: "Can we include this fix in v1.3.0?" }]), { status: 200 });
      if (method === "POST" && url.pathname.endsWith("/comments")) {
        postedComments.push(JSON.parse(String(init?.body ?? "{}")).body);
        return new Response(JSON.stringify({ id: 9 }), { status: 201 });
      }
      return new Response("{}", { status: 200 });
    };
    const { service, items } = makeReleaseTestHarness({
      hostCall,
      fetcher,
      items: [failedPr, freshPr],
    });
    await service.triggerRelease("owner/repo");
    expect(receivedPrs.map((p) => p.number)).toEqual([2]);
    expect(receivedPrs[0].commitMessages).toContain("feat: commit 101");
    expect(postedComments).toHaveLength(1);
    expect(items.get(freshPr.id)?.status).toBe("done");
    expect(items.get(failedPr.id)?.status).toBe("waiting");
    expect(items.get(failedPr.id)?.releaseFailedStep).toBe("update_hub");
  });
});
