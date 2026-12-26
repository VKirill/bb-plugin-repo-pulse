import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";

export const releasePrEntrySchema = z.object({
  number: z.number().int().positive(),
  title: z.string(),
  author: z.string(),
  mergeCommitSha: z.string().min(1),
  url: z.string().optional(),
  commitMessages: z.array(z.string()).optional(),
});
export type ReleasePrEntry = z.infer<typeof releasePrEntrySchema>;

export const releaseInputSchema = z.object({
  checkoutPath: z.string().min(1),
  repo: z.string().min(1),
  defaultBranch: z.string().min(1).default("main"),
  prs: z.array(releasePrEntrySchema).min(1),
  runTestBench: z.boolean().default(true),
});
export type ReleaseHostInput = z.infer<typeof releaseInputSchema>;

export const releaseOutputSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("released"),
    version: z.string(),
    tagName: z.string(),
    bump: z.enum(["patch", "minor", "major"]),
    releaseSha: z.string(),
    changelogBody: z.string(),
    releasedMergeShas: z.array(z.string()),
    releasedPrNumbers: z.array(z.number().int().positive()),
  }),
  z.object({
    status: z.literal("already_released"),
    tagName: z.string(),
    releasedMergeShas: z.array(z.string()),
  }),
  z.object({
    status: z.literal("failed"),
    step: z.enum([
      "worktree",
      "semver",
      "build_test",
      "commit_push",
      "test_bench",
      "fast_forward",
      "tag_push",
    ]),
    retryable: z.boolean(),
    error: z.string(),
  }),
]);
export type ReleaseHostOutput = z.infer<typeof releaseOutputSchema>;

export const updateHubInputSchema = z.object({
  repo: z.string().min(1),
  expectedVersion: z.string().min(1),
  bump: z.enum(["patch", "minor", "major"]),
  projectId: z.string().optional(),
});
export type UpdateHubHostInput = z.infer<typeof updateHubInputSchema>;

export const updateHubOutputSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("running"),
    pluginId: z.string(),
    version: z.string(),
    alreadyCurrent: z.boolean().optional(),
  }),
  z.object({
    status: z.literal("not_installed"),
  }),
  z.object({
    status: z.literal("failed"),
    step: z.enum([
      "lock",
      "automation_wait",
      "plugin_list",
      "plugin_update",
      "verify",
    ]),
    retryable: z.boolean(),
    error: z.string(),
  }),
]);
export type UpdateHubHostOutput = z.infer<typeof updateHubOutputSchema>;

export const hostContract = defineRpcContract({
  inspect: {
    input: z.object({ path: z.string().min(1), repo: z.string().min(1) }),
    output: z.object({ path: z.string() }),
  },
  scan: {
    input: z.object({ root: z.string().min(1) }),
    output: z.record(z.string(), z.string()),
  },
  release: {
    input: releaseInputSchema,
    output: releaseOutputSchema,
  },
  update_hub: {
    input: updateHubInputSchema,
    output: updateHubOutputSchema,
  },
});
