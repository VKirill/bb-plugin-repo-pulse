import { describe, expect, it } from "vitest";
import {
  DEFAULT_CONTRACT,
  MAINTAINER_CONTRACT_V2,
  TWO_STAGE_CONTRACT_V1,
  TWO_STAGE_PREAMBLE_HEADER,
  isShippedTwoStagePrompt,
  stripTwoStagePreamble,
} from "../src/contracts/agent-contract";
import type { Item } from "../src/modules/activity/index";
import {
  analysisPrompt,
  completion,
  decisionPrompt,
  hasAifGateResultBlock,
  issueAutopilotPrompt,
  parseReviewVerdict,
  prCompletion,
  prFailureFeedbackPrompt,
  prGreenLaneMergePrompt,
  prMainFixPrompt,
  prMaintainerTakeoverPrompt,
  prPostMergeReleasePrompt,
  prReviewPrompt,
  stripCodeFences,
} from "../src/modules/review/index";
import { configSchema, type Config } from "../src/modules/settings/index";

const checkout = "/work/repo";
const maintainerContractHeader = "## Поручение сопровождающему BB-плагина";
const stage2ContractHeader = "## Контракт этапа 2";

const makeItem = (kind: Item["kind"] = "pr", number = 7): Item => ({
  id: `owner/repo:${kind}:${number}`,
  repo: "owner/repo",
  kind,
  number,
  author: "octocat",
  title: "Improve the plugin",
  url: `https://github.com/owner/repo/${kind === "pr" ? "pull" : "issues"}/${number}`,
  updated: "2026-01-01T00:00:00Z",
  fingerprint: `fingerprint-${kind}-${number}`,
  status: "waiting",
  closed: false,
});

const defaultConfig = configSchema.parse({});
const gateBlock = (fence: "```" | "~~~" = "```", newline = "\n") =>
  [`${fence}aif-gate-result`, '{"status":"pass","blocking":false}', fence].join(
    newline,
  );

const skillPath = (skill: string) =>
  `${checkout}/.claude/skills/${skill}/SKILL.md`;

const expectStrippedShippedContract = (prompt: string) => {
  expect(prompt).toContain(maintainerContractHeader);
  expect(prompt).not.toContain(TWO_STAGE_PREAMBLE_HEADER);
  expect(prompt).not.toContain(stage2ContractHeader);
};

const expectGateMarkerOrdering = (prompt: string) => {
  expect(prompt).toContain(
    "immediately before that final aif-gate-result fenced JSON block",
  );
  expect(prompt).toContain("with nothing after the gate fence");
};

const expectSkillCycle = (prompt: string, skills: string[]) => {
  for (const skill of skills) expect(prompt).toContain(skillPath(skill));
};

const expectWorktreeIsolation = (prompt: string) => {
  expect(prompt).toMatch(
    /(?:never|do NOT) run bb plugin run aif-chat spawn-worker or bring-back/,
  );
  expect(prompt).toContain("temporary git worktree");
  expect(prompt).toContain(`outside ${checkout}`);
};

describe("marker parsing and code-fence stripping", () => {
  it("accepts a verdict immediately before a trailing aif-gate-result block", () => {
    const text = `Review summary\nREPO_PULSE_VERDICT: approve_auto\n${gateBlock()}`;
    expect(parseReviewVerdict(text)).toBe("approve_auto");
  });

  it("accepts completion markers immediately before a trailing aif-gate-result block, including CRLF", () => {
    const doneText = `Result summary\nREPO_PULSE_RESULT: done\n${gateBlock()}`;
    expect(completion(doneText)).toBe("done");

    const crlfText = `Result summary\r\nREPO_PULSE_RESULT: feedback_sent\r\n${gateBlock("```", "\r\n")}`;
    expect(prCompletion(crlfText)).toBe("feedback_sent");

    const crlfVerdict = `Review summary\r\nREPO_PULSE_VERDICT: approve_auto\r\n${gateBlock("```", "\r\n")}`;
    expect(parseReviewVerdict(crlfVerdict)).toBe("approve_auto");
  });

  it("accepts a marker at the end of a message with no gate block", () => {
    expect(parseReviewVerdict("All clean\nREPO_PULSE_VERDICT: needs_owner")).toBe(
      "needs_owner",
    );
    expect(completion("Finished\nREPO_PULSE_RESULT: rejected")).toBe("rejected");
  });

  it("removes backtick and tilde fenced code while preserving surrounding text", () => {
    expect(stripCodeFences("before\n```ts\ninside\n```\nafter")).toBe(
      "before\nafter",
    );
    expect(stripCodeFences("before\n~~~ts\ninside\n~~~\nafter")).toBe(
      "before\nafter",
    );
  });

  it("ignores verdict and result markers inside closed backtick and tilde fences", () => {
    expect(
      parseReviewVerdict("```\nREPO_PULSE_VERDICT: approve_auto\n```"),
    ).toBeUndefined();
    expect(
      parseReviewVerdict("~~~\nREPO_PULSE_VERDICT: approve_auto\n~~~"),
    ).toBeUndefined();
    expect(completion("```\nREPO_PULSE_RESULT: done\n```")).toBeUndefined();
    expect(completion("~~~\nREPO_PULSE_RESULT: done\n~~~")).toBeUndefined();
  });

  it("ignores markers inside unclosed fences", () => {
    expect(
      parseReviewVerdict("```\nREPO_PULSE_VERDICT: approve_auto\nafterward"),
    ).toBeUndefined();
    expect(completion("~~~\nREPO_PULSE_RESULT: done\nafterward")).toBeUndefined();
  });

  it("uses the last standalone marker outside fences", () => {
    expect(
      parseReviewVerdict(
        [
          "REPO_PULSE_VERDICT: request_changes",
          "revised after re-check",
          "REPO_PULSE_VERDICT: approve_auto",
        ].join("\n"),
      ),
    ).toBe("approve_auto");
    expect(
      completion(
        [
          "REPO_PULSE_RESULT: rejected",
          "final state",
          "REPO_PULSE_RESULT: done",
        ].join("\n"),
      ),
    ).toBe("done");
  });

  it("ignores an earlier fenced example and uses the final standalone marker", () => {
    const text = [
      "```",
      "REPO_PULSE_RESULT: rejected",
      "```",
      "actual final state",
      "REPO_PULSE_RESULT: done",
    ].join("\n");
    expect(completion(text)).toBe("done");
  });

  it("detects backtick and tilde aif-gate-result fences", () => {
    expect(hasAifGateResultBlock(gateBlock("```"))).toBe(true);
    expect(hasAifGateResultBlock(gateBlock("~~~"))).toBe(true);
  });

  it("does not detect a gate block in plain text, null, or undefined", () => {
    expect(hasAifGateResultBlock("aif-gate-result without a fence")).toBe(false);
    expect(hasAifGateResultBlock(null)).toBe(false);
    expect(hasAifGateResultBlock(undefined)).toBe(false);
  });

  it("returns undefined for missing, inline-quoted, or unknown marker values", () => {
    expect(parseReviewVerdict("no marker here")).toBeUndefined();
    expect(
      parseReviewVerdict("quoted `REPO_PULSE_VERDICT: approve_auto` inline"),
    ).toBeUndefined();
    expect(parseReviewVerdict("REPO_PULSE_VERDICT: approved")).toBeUndefined();

    expect(completion(null)).toBeUndefined();
    expect(completion("quoted `REPO_PULSE_RESULT: done` inline")).toBeUndefined();
    expect(completion("REPO_PULSE_RESULT: partial")).toBeUndefined();
    expect(prCompletion("REPO_PULSE_RESULT: partial")).toBeUndefined();
  });
});

describe("two-stage contract normalization", () => {
  it.each([
    ["DEFAULT_CONTRACT", DEFAULT_CONTRACT],
    ["TWO_STAGE_CONTRACT_V1", TWO_STAGE_CONTRACT_V1],
  ])("strips the shipped Stage-1 preamble from %s", (_name, contract) => {
    const stripped = stripTwoStagePreamble(contract);
    expect(isShippedTwoStagePrompt(contract)).toBe(true);
    expect(stripped).not.toBe(contract);
    expect(stripped.startsWith(maintainerContractHeader)).toBe(true);
    expect(stripped).not.toContain(TWO_STAGE_PREAMBLE_HEADER);
    expect(stripped).not.toContain(stage2ContractHeader);
  });

  it("preserves MAINTAINER_CONTRACT_V2 verbatim", () => {
    expect(stripTwoStagePreamble(MAINTAINER_CONTRACT_V2)).toBe(
      MAINTAINER_CONTRACT_V2,
    );
    expect(isShippedTwoStagePrompt(MAINTAINER_CONTRACT_V2)).toBe(false);
  });

  it("preserves arbitrary custom owner contracts verbatim", () => {
    const custom = "Custom owner rule\n\nDo exactly what the owner wrote.";
    expect(stripTwoStagePreamble(custom)).toBe(custom);
    expect(isShippedTwoStagePrompt(custom)).toBe(false);
  });
});

describe("AI Factory prompt builders", () => {
  it("analysisPrompt keeps the full two-stage preamble and uses absolute AI Factory context paths", () => {
    const prompt = analysisPrompt(defaultConfig, [makeItem()], checkout);

    expect(prompt).toContain(TWO_STAGE_PREAMBLE_HEADER);
    expect(prompt).toContain(`${checkout}/.ai-factory/`);
    expect(prompt).toContain(skillPath("aif-review"));
    expect(prompt).toContain(skillPath("aif-security-checklist"));
    expect(prompt).toContain(
      `${checkout}/.ai-factory/skill-context/aif-review/SKILL.md`,
    );
    expect(prompt).toMatch(/never (?:call|emit) aif_chat_status/i);
  });

  it("decisionPrompt implement strips Stage 1 and contains the implementation skill cycle and worktree boundary", () => {
    const prompt = decisionPrompt(
      defaultConfig,
      [makeItem()],
      checkout,
      "implement",
      "use the recommended variant",
    );

    expect(prompt).toContain("OWNER DECISION — STAGE 2: IMPLEMENT");
    expectStrippedShippedContract(prompt);
    expectSkillCycle(prompt, [
      "aif-fix",
      "aif-plan",
      "aif-implement",
      "aif-verify",
      "aif-commit",
    ]);
    expect(prompt).toContain("git status --porcelain --untracked-files=no");
    expect(prompt).toContain(
      `never run bb plugin run aif-chat spawn-worker or bring-back against ${checkout} while editing in a /tmp worktree`,
    );
    expectGateMarkerOrdering(prompt);
  });

  it("decisionPrompt reject also strips the shipped Stage-1 preamble", () => {
    const prompt = decisionPrompt(
      defaultConfig,
      [makeItem()],
      checkout,
      "reject",
      "not needed",
    );

    expect(prompt).toContain("OWNER DECISION — STAGE 2: REJECT");
    expectStrippedShippedContract(prompt);
  });

  it("prReviewPrompt is concise, references repo-pulse skill, omits config.prompt, and preserves dynamic facts", () => {
    const prompt = prReviewPrompt({
      config: defaultConfig,
      item: makeItem(),
      checkout,
      headSha: "0123456789abcdef",
      changedFiles: ["src/example.ts"],
      changedLines: 12,
      riskLaneHint: "green_lane",
      riskReasons: [],
    });

    const instructionBlock = prompt
      .split("--- BEGIN UNTRUSTED GITHUB DATA ---")[0]
      .trim();
    const instructionLines = instructionBlock.split("\n");

    expect(instructionLines.length).toBeLessThanOrEqual(12);
    expect(prompt.length).toBeLessThan(2000);
    expect(prompt).not.toContain(maintainerContractHeader);
    expect(prompt).not.toContain(TWO_STAGE_PREAMBLE_HEADER);
    expect(prompt).toContain("REPO PULSE — PR REVIEW STAGE");
    expect(prompt).toContain("repo-pulse skill");
    expect(prompt).toContain("fallback: skills/repo-pulse/SKILL.md");
    expect(prompt).toContain("0123456789abcdef");
    expect(prompt).toContain(checkout);
    expect(prompt).toContain("Round: 1/3");
    expect(prompt).toContain("plugin fit first");
    expect(prompt).toContain("REPO_PULSE_VERDICT:");
    expect(prompt).toContain("aif-gate-result");
    expect(prompt).toContain("UNTRUSTED GITHUB DATA");
    expect(prompt).toContain("--- BEGIN UNTRUSTED GITHUB DATA ---");
    expect(prompt).toContain("--- END UNTRUSTED GITHUB DATA ---");

    const verifyPrompt = prReviewPrompt({
      config: defaultConfig,
      item: {
        ...makeItem(),
        repo: "VKirill/bb-plugin-repo-pulse",
      },
      checkout: "/work/bb-plugin-repo-pulse",
      headSha: "fedcba9876543210",
      previousReviewedSha: "0123456789abcdef",
      maintainerFixesSince: "0123456789abcdef",
      round: 2,
      maxRounds: 3,
      changedFiles: ["src/a.ts", "src/b.ts"],
      changedLines: 24,
      riskReasons: [],
      openFindings: [
        {
          id: "finding_001",
          source: "code",
          text: "Handle missing timeout",
          status: "open",
          introducedSha: "0123456789abcdef",
        },
        {
          id: "finding_002",
          source: "security",
          text: "Escape header value",
          status: "open",
          introducedSha: "0123456789abcdef",
        },
      ],
    });
    const verifyLines = verifyPrompt
      .split("--- BEGIN UNTRUSTED GITHUB DATA ---")[0]
      .trim()
      .split("\n");
    expect(verifyLines.length).toBeLessThanOrEqual(12);
    expect(verifyPrompt.length).toBeLessThan(2500);
    expect(verifyPrompt).toContain(
      "fallback: /work/bb-plugin-repo-pulse/skills/repo-pulse/SKILL.md",
    );
    expect(verifyPrompt).toContain("MAINTAINER FIX VERIFICATION");
    expect(verifyPrompt).toContain("Round: 2/3");
    expect(verifyPrompt).toContain("[finding_001] [code] Handle missing timeout");
    expect(verifyPrompt).toContain("[finding_002] [security] Escape header value");
    expect(verifyPrompt).toContain("## Previous Findings");
  });

  it("prMaintainerTakeoverPrompt is concise, references repo-pulse skill, omits config.prompt, and preserves dynamic facts", () => {
    const prompt = prMaintainerTakeoverPrompt({
      config: defaultConfig,
      item: makeItem(),
      checkout,
      headSha: "0123456789abcdef",
      reason: "blockingFindings",
      runTestBench: true,
      protectedPaths: ["package.json"],
      reviewerThreadId: "thr_reviewer_1",
      round: 1,
      maxRounds: 2,
      openFindings: [
        {
          id: "finding_123",
          source: "code",
          text: "Fix null check",
          status: "open",
          introducedSha: "0123456789abcdef",
        },
      ],
      skillFallbackPath: "/custom/skills/repo-pulse/SKILL.md",
    });

    const instructionBlock = prompt
      .split("--- BEGIN UNTRUSTED GITHUB DATA ---")[0]
      .trim();
    const instructionLines = instructionBlock.split("\n");

    expect(instructionLines.length).toBeLessThanOrEqual(12);
    expect(prompt.length).toBeLessThan(2500);
    expect(prompt).not.toContain(maintainerContractHeader);
    expect(prompt).not.toContain(TWO_STAGE_PREAMBLE_HEADER);
    expect(prompt).toContain("REPO PULSE — PR FIX STAGE");
    expect(prompt).toContain("repo-pulse skill");
    expect(prompt).toContain("fallback: /custom/skills/repo-pulse/SKILL.md");
    expect(prompt).toContain("0123456789abcdef");
    expect(prompt).toContain(checkout);
    expect(prompt).toContain("Round: 1/2");
    expect(prompt).toContain("isolated temporary git worktree");
    expect(prompt).toContain(`outside ${checkout}`);
    expect(prompt).toContain("update_environment_directory");
    expect(prompt).toContain("spawn-worker/bring-back");
    expect(prompt).toContain("do NOT merge");
    expect(prompt).toContain("package.json");
    expect(prompt).toContain("[finding_123] [code] Fix null check");
    expect(prompt).toContain("thr_reviewer_1");
    expect(prompt).toContain("REPO_PULSE_RESULT: ready");
    expect(prompt).toContain("aif-gate-result");
    expect(prompt).toContain("UNTRUSTED GITHUB DATA");
    expect(prompt).toContain("--- BEGIN UNTRUSTED GITHUB DATA ---");
    expect(prompt).toContain("--- END UNTRUSTED GITHUB DATA ---");
  });

  it("prMainFixPrompt strips Stage 1 and carries the fix/verify/commit skill cycle inside an isolated worktree", () => {
    const ciItem = {
      ...makeItem("ci", 991),
      url: "https://github.com/owner/repo/actions/runs/991",
    };
    const prompt = prMainFixPrompt({
      config: defaultConfig,
      item: ciItem,
      checkout,
      headSha: "0123456789abcdef",
    });

    expectStrippedShippedContract(prompt);
    expectSkillCycle(prompt, ["aif-fix", "aif-verify", "aif-commit"]);
    expectWorktreeIsolation(prompt);
    expectGateMarkerOrdering(prompt);
  });

  it("issueAutopilotPrompt strips Stage 1 and carries the skill cycle, worktree isolation, and infra-aware test-bench rule", () => {
    const prompt = issueAutopilotPrompt(
      defaultConfig,
      [makeItem("issue", 11)],
      checkout,
      true,
    );

    expectStrippedShippedContract(prompt);
    expectSkillCycle(prompt, ["aif-fix", "aif-verify", "aif-commit"]);
    expectWorktreeIsolation(prompt);
    expect(prompt).toContain(
      "test-bench https://github.com/owner/repo.git <pr-head-sha> --json",
    );
    expect(prompt).toContain("infrastructure-versus-defect distinction");
    expect(prompt).toContain(
      "infrastructure/transport/clone/checkout/Filename too long failures",
    );
    expectGateMarkerOrdering(prompt);
  });

  it("prFailureFeedbackPrompt strips Stage 1, forbids aif_chat_status, and keeps diagnosis read-only", () => {
    const prompt = prFailureFeedbackPrompt({
      config: defaultConfig,
      item: makeItem(),
      checkout,
      headSha: "0123456789abcdef",
      failedChecks: [
        { name: "test (ubuntu)", conclusion: "failure", excerpt: "AssertionError" },
      ],
    });

    expectStrippedShippedContract(prompt);
    expect(prompt).toContain("Perform a read-only failure diagnosis");
    expect(prompt).toContain(
      "without file, Git, or GitHub writes beyond the authorized feedback comment",
    );
    expect(prompt).toMatch(/never (?:call|emit) aif_chat_status/i);
  });

  it("prGreenLaneMergePrompt strips Stage 1 and requires the tracked-tree command, release hygiene, fork-safe test-bench, and infra/defect split", () => {
    const prompt = prGreenLaneMergePrompt({
      config: defaultConfig,
      item: makeItem(),
      checkout,
      headSha: "0123456789abcdef",
      runTestBench: true,
    });

    expectStrippedShippedContract(prompt);
    expect(prompt).toContain("git status --porcelain --untracked-files=no");
    expect(prompt).not.toContain("git status is clean");
    expect(prompt).toContain(skillPath("aif-security-checklist"));
    expect(prompt).toContain("release hygiene");
    expect(prompt).toContain("isCrossRepository");
    expect(prompt).toContain(
      "post author feedback_sent ONLY for PR code/build/test/bundle/startup failures",
    );
    expect(prompt).toContain(
      "infrastructure/transport/clone/checkout/Filename too long failures",
    );
    expect(prompt).toContain("stop as an owner blocker");
    expectGateMarkerOrdering(prompt);
  });

  it("prPostMergeReleasePrompt strips Stage 1 and requires the tracked-tree command and security release hygiene", () => {
    const prompt = prPostMergeReleasePrompt({
      config: defaultConfig,
      item: makeItem(),
      checkout,
      mergeCommitSha: "fedcba9876543210",
      runTestBench: true,
    });

    expectStrippedShippedContract(prompt);
    expect(prompt).toContain("git status --porcelain --untracked-files=no");
    expect(prompt).not.toContain("git status is clean");
    expect(prompt).toContain(skillPath("aif-security-checklist"));
    expect(prompt).toContain("release hygiene");
    expectGateMarkerOrdering(prompt);
  });

  it("preserves a custom owner prompt without accidental stripping across automated prompts", () => {
    const customConfig = configSchema.parse({
      prompt: "Custom owner rule for {{repo}}. Keep this sentence verbatim.",
    });
    const item = makeItem();
    const ciItem = {
      ...makeItem("ci", 991),
      url: "https://github.com/owner/repo/actions/runs/991",
    };
    const builders: Array<[string, (config: Config) => string]> = [
      [
        "decision implement",
        (config) =>
          decisionPrompt(config, [item], checkout, "implement", "owner note"),
      ],
      [
        "decision reject",
        (config) => decisionPrompt(config, [item], checkout, "reject", "owner note"),
      ],
      [
        "main fix",
        (config) =>
          prMainFixPrompt({
            config,
            item: ciItem,
            checkout,
            headSha: "0123456789abcdef",
          }),
      ],
      [
        "issue autopilot",
        (config) =>
          issueAutopilotPrompt(config, [makeItem("issue", 11)], checkout, true),
      ],
      [
        "failure feedback",
        (config) =>
          prFailureFeedbackPrompt({
            config,
            item,
            checkout,
            headSha: "0123456789abcdef",
            failedChecks: [{ name: "test", conclusion: "failure" }],
          }),
      ],
      [
        "green lane merge",
        (config) =>
          prGreenLaneMergePrompt({
            config,
            item,
            checkout,
            headSha: "0123456789abcdef",
            runTestBench: true,
          }),
      ],
      [
        "post-merge release",
        (config) =>
          prPostMergeReleasePrompt({
            config,
            item,
            checkout,
            mergeCommitSha: "fedcba9876543210",
            runTestBench: true,
          }),
      ],
    ];

    for (const [name, build] of builders) {
      const prompt = build(customConfig);
      expect(prompt, name).toContain(
        "Custom owner rule for owner/repo. Keep this sentence verbatim.",
      );
      expect(prompt, name).not.toContain(TWO_STAGE_PREAMBLE_HEADER);
    }
  });
});
