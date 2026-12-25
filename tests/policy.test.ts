import { describe, expect, it } from "vitest";
import {
  evaluatePrRisk,
  hasTakeoverVetoReason,
  maintainerTakeoverReason,
  pendingTakeoverAction,
  shouldRunPostMergeRelease,
  shouldRunReview,
  shouldSendFailureFeedback,
  type PrRiskInput,
} from "../src/modules/policy/index";
import {
  extractLogExcerpt,
  parseTestBenchOutput,
  summarizePrChecks,
  type PrCheckRun,
} from "../src/modules/checks/index";
import {
  prAutomationSchema,
  type PrAutomation,
} from "../src/modules/settings/index";

const automation = (overrides: Partial<PrAutomation> = {}): PrAutomation => ({
  ...prAutomationSchema.parse({}),
  ...overrides,
});

const greenInput = (): PrRiskInput => ({
  author: "owner",
  owner: "owner",
  changedFiles: ["src/feature.ts"],
  changedLines: 120,
  checksState: "passing",
  missingRequiredChecks: [],
  reviewVerdict: "approve_auto",
  isDraft: false,
  isMarketplace: false,
  policy: automation(),
});

describe("evaluatePrRisk", () => {
  it.each([
    { author: "OWNER", trustedAuthors: [] },
    { author: "TrustedDev", trustedAuthors: ["trusteddev"] },
  ])(
    "uses the green lane for a trusted author ($author) with clean evidence",
    ({ author, trustedAuthors }) => {
      const result = evaluatePrRisk({
        ...greenInput(),
        author,
        policy: automation({ trustedAuthors }),
      });
      expect(result).toEqual({
        lane: "green_lane",
        eligibleForAutoMerge: true,
        reasons: [],
      });
    },
  );

  it("uses the yellow lane for an external author", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      author: "outside-contributor",
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.eligibleForAutoMerge).toBe(false);
    expect(result.reasons).toContain("untrustedAuthor");
  });

  it.each([
    ".github/workflows/ci.yml",
    "package.json",
    "package-lock.json",
    ".npmrc",
    ".env",
    ".env.local",
    "config/secrets.ts",
    "cert.pem",
  ])("uses the yellow lane for protected path %s", (file) => {
    const result = evaluatePrRisk({
      ...greenInput(),
      changedFiles: [file],
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain(`protectedPath:${file}`);
  });

  it("uses the yellow lane when the diff exceeds the size limit", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      changedLines: 301,
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain("diffTooLarge");
  });

  it("uses the yellow lane when the changed-file list is empty", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      changedFiles: [],
      changedLines: 0,
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain("diffTooLarge");
  });

  it.each(["failing", "pending"] as const)(
    "uses the yellow lane when checks are %s",
    (checksState) => {
      const result = evaluatePrRisk({ ...greenInput(), checksState });
      expect(result.lane).toBe("yellow_lane");
      expect(result.reasons).toContain("checksNotPassing");
    },
  );

  it("uses the yellow lane when a required OS check is missing", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      missingRequiredChecks: ["windows"],
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain("checksNotPassing");
  });

  it.each(["request_changes", "needs_owner", undefined] as const)(
    "uses the yellow lane when the review verdict is %s",
    (reviewVerdict) => {
      const result = evaluatePrRisk({ ...greenInput(), reviewVerdict });
      expect(result.lane).toBe("yellow_lane");
      expect(result.reasons).toContain("reviewNotApproved");
    },
  );

  it.each([
    [{ isDraft: true }, "draftPr"],
    [{ isMarketplace: true }, "marketplacePr"],
  ] as const)("uses the yellow lane for %s", (patch, reason) => {
    const result = evaluatePrRisk({ ...greenInput(), ...patch });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain(reason);
  });

  it("uses the yellow lane when PR automation is disabled", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      policy: automation({ enabled: false }),
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain("prAutomationDisabled");
  });

  it("uses the yellow lane when green-lane auto-merge is disabled", () => {
    const result = evaluatePrRisk({
      ...greenInput(),
      policy: automation({ autoMergeGreenLane: false }),
    });
    expect(result.lane).toBe("yellow_lane");
    expect(result.reasons).toContain("autoMergeDisabled");
  });

  it("allows clean external PRs in green lane only when allowUntrustedGreenLane is opted in", () => {
    const cleanExternal = evaluatePrRisk({
      ...greenInput(),
      author: "external-dev",
      policy: automation({ allowUntrustedGreenLane: true }),
    });
    expect(cleanExternal).toEqual({
      lane: "green_lane",
      eligibleForAutoMerge: true,
      reasons: [],
    });

    const protectedExternal = evaluatePrRisk({
      ...greenInput(),
      author: "external-dev",
      changedFiles: ["package.json"],
      policy: automation({ allowUntrustedGreenLane: true }),
    });
    expect(protectedExternal.lane).toBe("yellow_lane");
    expect(protectedExternal.reasons).toContain("protectedPath:package.json");
  });
});

describe("post-merge release guard", () => {
  it("runs once per mergeCommitSha and stops on done or awaiting_decision", () => {
    const policy = automation();
    expect(
      shouldRunPostMergeRelease(
        {
          closed: true,
          status: "waiting",
          mergedAt: "2026-12-03T00:00:00Z",
          mergeCommitSha: "merge_1",
        },
        policy,
      ),
    ).toBe(true);
    expect(
      shouldRunPostMergeRelease(
        {
          closed: true,
          status: "waiting",
          mergedAt: "2026-12-03T00:00:00Z",
          mergeCommitSha: "merge_1",
          releasedMergeSha: "merge_1",
        },
        policy,
      ),
    ).toBe(false);
    expect(
      shouldRunPostMergeRelease(
        {
          closed: true,
          status: "awaiting_decision",
          mergedAt: "2026-12-03T00:00:00Z",
          mergeCommitSha: "merge_1",
        },
        policy,
      ),
    ).toBe(false);
    expect(
      shouldRunPostMergeRelease(
        {
          closed: true,
          status: "waiting",
          mergedAt: "2026-12-03T00:00:00Z",
          mergeCommitSha: "merge_1",
        },
        automation({ autoReleaseOnMergedPr: false }),
      ),
    ).toBe(false);
  });
});

describe("automation dedupe guards", () => {
  it("sends failure feedback once per head SHA", () => {
    const policy = automation();
    expect(
      shouldSendFailureFeedback(
        { headSha: "sha-new", prChecksState: "failing" },
        policy,
      ),
    ).toBe(true);
    expect(
      shouldSendFailureFeedback(
        {
          headSha: "sha-new",
          lastFeedbackSha: "sha-new",
          prChecksState: "failing",
        },
        policy,
      ),
    ).toBe(false);
  });

  it.each(["closed", "ignored", "active", "awaitingDecision"] as const)(
    "does not send failure feedback when %s",
    (flag) => {
      expect(
        shouldSendFailureFeedback(
          {
            headSha: "sha-new",
            prChecksState: "failing",
            [flag]: true,
          } as Parameters<typeof shouldSendFailureFeedback>[0],
          automation(),
        ),
      ).toBe(false);
    },
  );

  it("runs review once per head SHA", () => {
    const policy = automation();
    expect(
      shouldRunReview({ headSha: "sha-new", prChecksState: "passing" }, policy),
    ).toBe(true);
    expect(
      shouldRunReview(
        {
          headSha: "sha-new",
          lastReviewedSha: "sha-new",
          prChecksState: "passing",
        },
        policy,
      ),
    ).toBe(false);
  });

  it.each(["closed", "ignored", "active", "awaitingDecision"] as const)(
    "does not run review when %s",
    (flag) => {
      expect(
        shouldRunReview(
          {
            headSha: "sha-new",
            prChecksState: "passing",
            [flag]: true,
          },
          automation(),
        ),
      ).toBe(false);
    },
  );
});

describe("PR check summary", () => {
  const check = (
    name: string,
    conclusion: string | null = "success",
    overrides: Partial<PrCheckRun> = {},
  ): PrCheckRun => ({
    name,
    status: "completed",
    conclusion,
    ...overrides,
  });
  const greenChecks = () => [
    check("test (ubuntu)"),
    check("test (windows)"),
    check("test (macos)"),
  ];

  it("reports passing when ubuntu, windows and macos all pass", () => {
    const summary = summarizePrChecks("sha", greenChecks(), { state: "success" });
    expect(summary).toMatchObject({
      state: "passing",
      headSha: "sha",
      failedChecks: [],
      missingRequired: [],
      totalChecks: 3,
      passingChecks: 3,
    });
  });

  it("reports failing with the failed check details", () => {
    const summary = summarizePrChecks(
      "sha",
      [
        check("test (ubuntu)"),
        check("test (windows)", "failure", {
          id: 123,
          details_url: "https://github.com/owner/repo/actions/runs/1/job/2",
        }),
        check("test (macos)"),
      ],
      { state: "success" },
    );
    expect(summary.state).toBe("failing");
    expect(summary.failedChecks).toEqual([
      {
        name: "test (windows)",
        id: 123,
        detailsUrl: "https://github.com/owner/repo/actions/runs/1/job/2",
        conclusion: "failure",
      },
    ]);
  });

  it("reports pending when a required OS check is missing", () => {
    const summary = summarizePrChecks(
      "sha",
      [check("test (ubuntu)"), check("test (windows)")],
      { state: "success" },
    );
    expect(summary.state).toBe("pending");
    expect(summary.missingRequired).toEqual(["macos"]);
  });

  it("reports none when neither check-runs nor commit statuses are reported", () => {
    const defaultPolicy = prAutomationSchema.parse({});
    const summary = summarizePrChecks("sha", [], {
      state: "pending",
      total_count: 0,
    });
    expect(summary.state).toBe("none");
    expect(summary.totalChecks).toBe(0);
    expect(
      shouldRunReview(
        { headSha: "sha", prChecksState: "none" },
        defaultPolicy,
      ),
    ).toBe(true);
    expect(
      shouldRunReview(
        { headSha: "sha", prChecksState: "none" },
        { ...defaultPolicy, reviewWhenNoChecks: false },
      ),
    ).toBe(false);
    expect(
      evaluatePrRisk({
        author: "VKirill",
        owner: "VKirill",
        changedFiles: ["src/a.ts"],
        changedLines: 10,
        checksState: "none",
        reviewVerdict: "approve_auto",
        policy: defaultPolicy,
      }),
    ).toMatchObject({
      lane: "yellow_lane",
      eligibleForAutoMerge: false,
      reasons: ["checksNotPassing"],
    });
  });
});

describe("test-bench output parsing", () => {
  it("parses per-OS JSON results", () => {
    const parsed = parseTestBenchOutput(
      `noise before\n${JSON.stringify({
        results: [
          { target: "linux", passed: true },
          { target: "macos", passed: true },
          { target: "windows", passed: false, error: "build failed" },
        ],
      })}\nnoise after`,
    );
    expect(parsed.ok).toBe(false);
    expect(parsed.summary).toBe("2/3 targets passed");
    expect(parsed.targets).toEqual([
      { target: "linux", passed: true },
      { target: "macos", passed: true },
      { target: "windows", passed: false, error: "build failed" },
    ]);
  });

  it("handles malformed output gracefully", () => {
    expect(parseTestBenchOutput("not json at all")).toEqual({
      ok: false,
      targets: [],
      summary: "unparseable test-bench output",
    });
    expect(parseTestBenchOutput("{ broken json")).toEqual({
      ok: false,
      targets: [],
      summary: "unparseable test-bench output",
    });
  });
});

describe("extractLogExcerpt", () => {
  it("redacts GitHub and authorization tokens", () => {
    const excerpt = extractLogExcerpt(
      [
        "error: token ghp_abcdefghijklmnopqrstuvwxyz123456 leaked",
        "error: Bearer abcdef1234567890 leaked",
        "error: Authorization: token abcdef1234567890 leaked",
        "error: github_pat_abcdefghijklmnopqrstuvwxyz leaked",
      ].join("\n"),
    );
    expect(excerpt).not.toContain("ghp_abcdefghijklmnopqrstuvwxyz123456");
    expect(excerpt).not.toContain("Bearer abcdef1234567890");
    expect(excerpt).not.toContain("Authorization: token abcdef1234567890");
    expect(excerpt).not.toContain("github_pat_abcdefghijklmnopqrstuvwxyz");
    expect(excerpt).toContain("[redacted-token]");
  });

  it("caps long output while retaining failure details", () => {
    const excerpt = extractLogExcerpt(
      `${"noise\n".repeat(200)}error: final failure\n${"tail\n".repeat(200)}`,
      200,
    );
    expect(excerpt.length).toBeLessThanOrEqual(200);
    expect(excerpt).toContain("error:");
  });
});

describe("takeover veto and pending takeover check gate", () => {
  it.each([
    "prAutomationDisabled",
    "autoMergeDisabled",
    "draftPr",
    "marketplacePr",
    "headShaChanged",
    "untrustedAuthor",
    "protectedPath:.github/workflows/ci.yml",
    "protectedPath:package.json",
    "protectedPath:.env",
  ])("flags %s as a takeover veto reason", (reason) => {
    expect(hasTakeoverVetoReason([reason])).toBe(true);
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: [reason] },
        automation({ maintainerTakeover: true }),
      ),
    ).toBeUndefined();
    expect(
      maintainerTakeoverReason(
        { verdict: "request_changes", riskReasons: [reason] },
        automation({ maintainerTakeover: true }),
      ),
    ).toBeUndefined();
    expect(
      maintainerTakeoverReason(
        { checksFailing: true, riskReasons: [reason] },
        automation({ maintainerTakeover: true }),
      ),
    ).toBeUndefined();
  });

  it("allows takeover for trusted PRs with non-veto reasons like diffTooLarge", () => {
    const policy = automation({ maintainerTakeover: true });
    expect(hasTakeoverVetoReason(["diffTooLarge", "checksNotPassing"])).toBe(
      false,
    );
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: ["diffTooLarge"] },
        policy,
      ),
    ).toBe("cleanReviewBlockedByPolicy");
    expect(
      maintainerTakeoverReason(
        { verdict: "request_changes", riskReasons: ["diffTooLarge"] },
        policy,
      ),
    ).toBe("blockingFindings");
  });

  it("vetoes untrustedAuthor when allowUntrustedGreenLane is false", () => {
    const policy = automation({
      maintainerTakeover: true,
      allowUntrustedGreenLane: false,
    });
    const risk = evaluatePrRisk({
      ...greenInput(),
      author: "outside-contributor",
      policy,
    });
    expect(risk.reasons).toContain("untrustedAuthor");
    expect(hasTakeoverVetoReason(risk.reasons)).toBe(true);
    expect(
      maintainerTakeoverReason(
        { verdict: "approve_auto", riskReasons: risk.reasons },
        policy,
      ),
    ).toBeUndefined();
  });

  it("only returns merge from pendingTakeoverAction when checks are passing on an unchanged approved head", () => {
    expect(
      pendingTakeoverAction({
        headSha: "sha_1",
        lastReviewedSha: "sha_1",
        reviewVerdict: "approve_auto",
        prChecksState: "pending",
      }),
    ).toBe("wait");
    expect(
      pendingTakeoverAction({
        headSha: "sha_1",
        lastReviewedSha: "sha_1",
        reviewVerdict: "approve_auto",
        prChecksState: "none",
      }),
    ).toBe("wait");
    expect(
      pendingTakeoverAction({
        headSha: "sha_1",
        lastReviewedSha: "sha_1",
        reviewVerdict: "approve_auto",
        prChecksState: "failing",
      }),
    ).toBe("refix");
    expect(
      pendingTakeoverAction({
        headSha: "sha_1",
        lastReviewedSha: "sha_1",
        reviewVerdict: "approve_auto",
        prChecksState: "passing",
      }),
    ).toBe("merge");
    expect(
      pendingTakeoverAction({
        headSha: "sha_2",
        lastReviewedSha: "sha_1",
        reviewVerdict: "approve_auto",
        prChecksState: "passing",
      }),
    ).toBe("review");
  });
});
