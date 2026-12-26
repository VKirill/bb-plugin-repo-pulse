import { z } from "zod";
import { bindingSchema } from "../../placement/index";
import { DEFAULT_CONTRACT } from "../../../contracts/agent-contract";
import { reviewStrategySchema } from "../../../contracts/review-contract";
import { scheduleSchema } from "../../schedule/index";

export const prAutomationSchema = z.object({
  enabled: z.boolean().default(true),
  prGroupName: z.string().trim().min(1).max(120).default("PR"),
  autoReviewOnGreen: z.boolean().default(true),
  reviewWhenNoChecks: z.boolean().default(true),
  autoFeedbackOnFailure: z.boolean().default(true),
  autoMergeGreenLane: z.boolean().default(true),
  autoReleaseAfterMerge: z.boolean().default(true),
  autoReleaseOnMergedPr: z.boolean().default(true),
  allowUntrustedGreenLane: z.boolean().default(false),
  runTestBenchBeforeMerge: z.boolean().default(true),
  autoFixMainFailures: z.boolean().default(false),
  maintainerTakeover: z.boolean().default(true),
  autoIssues: z.boolean().default(true),
  reviewStrategy: reviewStrategySchema.default("closure_first"),
  maxReviewRounds: z.number().int().min(1).max(20).default(3),
  maxTakeoverRounds: z.number().int().min(1).max(10).default(2),
  authorReminderHours: z.number().int().min(1).max(336).default(24),
  authorTakeoverHours: z.number().int().min(1).max(720).default(48),
  dailyModelRunsLimit: z.number().int().min(1).max(500).default(20),
  trustedAuthors: z.array(z.string().trim().min(1)).max(100).default([]),
  maxAutoMergeChangedLines: z.number().int().min(1).max(10000).default(300),
  protectedPaths: z
    .array(z.string().trim().min(1))
    .max(100)
    .default([
      ".github/workflows/",
      "package.json",
      "package-lock.json",
      ".npmrc",
      ".env",
    ]),
  requiredChecks: z
    .array(z.string().trim().min(1))
    .max(20)
    .default(["ubuntu", "windows", "macos"]),
});
export type PrAutomation = z.infer<typeof prAutomationSchema>;

export const configSchema = z.object({
  owner: z
    .string()
    .regex(/^[\w-]+$/)
    .default("VKirill"),
  repositories: z
    .array(z.string().regex(/^[\w.-]+\/[\w.-]+$/))
    .max(100)
    .default([]),
  excludedRepositories: z
    .array(z.string().regex(/^[\w.-]+\/[\w.-]+$/))
    .default(["VKirill/bb-plugin-agency"]),
  projectId: z.string().default(""),
  hostId: z.string().default(""),
  scanRoot: z.string().default(""),
  checkouts: z.record(z.string(), z.string()).default({}),
  bindings: z.record(z.string(), bindingSchema).default({}),
  parentFolderId: z.string().default(""),
  provider: z.string().min(1).default("codex"),
  model: z.string().min(1).default("gpt-6.1-sol"),
  reasoning: z.string().min(1).default("high"),
  // Optional separate agent for code-changing phases (maintainer fixes, merge,
  // release, issue autopilot). Empty = use provider/model/reasoning above.
  fixerProvider: z.string().default(""),
  fixerModel: z.string().default(""),
  fixerReasoning: z.string().default(""),
  permission: z.enum(["full", "auto", "accept-edits"]).default("full"),
  intervalMinutes: z.number().int().min(5).max(1440).default(15),
  schedule: scheduleSchema.prefault({}),
  automatic: z.boolean().default(false),
  marketplace: z.boolean().default(true),
  prompt: z.string().max(50000).default(DEFAULT_CONTRACT),
  prAutomation: prAutomationSchema.prefault({}),
});
export type Config = z.infer<typeof configSchema>;
