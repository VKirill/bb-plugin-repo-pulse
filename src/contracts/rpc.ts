import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { configSchema } from "../modules/settings/index";
import { itemSchema, rateLimitsSchema } from "../modules/activity/index";
import { sectionSchema, routeSchema } from "../modules/placement/index";

export const runInput = z.object({
  id: z.string(),
  dryRun: z.boolean().default(false),
  automatic: z.boolean().default(false),
});
export const modelBudgetSchema = z.object({
  date: z.string(),
  used: z.number(),
  limit: z.number(),
  effectiveLimit: z.number(),
  paused: z.boolean(),
});

export const snapshotSchema = z.object({
  items: z.array(itemSchema),
  count: z.number(),
  lastCheck: z.string().nullable(),
  errors: z.array(z.string()),
  authenticated: z.boolean(),
  remaining: z.number().nullable(),
  limits: rateLimitsSchema,
  nextCheck: z.string().nullable(),
  timeZone: z.string(),
  modelBudget: modelBudgetSchema.optional(),
  pluginNames: z.record(z.string(), z.string()).optional(),
});
export const rpcContract = defineRpcContract({
  list: { input: z.null(), output: snapshotSchema },
  refresh: { input: z.null(), output: snapshotSchema },
  config: { input: z.null(), output: configSchema },
  save_config: { input: configSchema, output: configSchema },
  scan: { input: z.null(), output: z.record(z.string(), z.string()) },
  routes: {
    input: z.null(),
    output: z.object({
      sections: z.array(sectionSchema),
      routes: z.array(routeSchema),
    }),
  },
  bind_section: {
    input: z.object({ repo: z.string(), folderId: z.string().nullable() }),
    output: routeSchema,
  },
  create_section: {
    input: z.object({ repo: z.string() }),
    output: routeSchema,
  },
  run: {
    input: runInput,
    output: z.object({
      threadId: z.string().nullable(),
      prompt: z.string(),
      checkoutPath: z.string(),
      projectId: z.string(),
      folderId: z.string(),
    }),
  },
  batch: {
    input: z.null(),
    output: z.object({
      threads: z.array(z.string()),
      errors: z.array(z.string()),
    }),
  },
  track: {
    input: z.object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
      number: z.number().int().positive(),
    }),
    output: itemSchema,
  },
  decide: {
    input: z.object({
      id: z.string(),
      decision: z.enum(["implement", "reject"]),
      note: z.string().max(10000).default(""),
      headSha: z.string().min(1).optional(),
    }),
    output: z.object({
      threadId: z.string().nullable(),
      status: itemSchema.shape.status.optional(),
      action: z
        .enum(["review_started", "merge_started", "rejected", "thread_continued"])
        .optional(),
    }),
  },
  mark: {
    input: z.object({
      id: z.string(),
      status: z.enum(["new", "done", "muted", "waiting"]),
    }),
    output: z.boolean(),
  },
  approve_protected_merge: {
    input: z.object({
      id: z.string(),
      headSha: z.string().min(1),
    }),
    output: itemSchema,
  },
  resume_daily_budget: {
    input: z.null(),
    output: modelBudgetSchema,
  },
  retry_release: {
    input: z.object({
      repo: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
    }),
    output: z.object({
      status: z.enum([
        "released",
        "already_released",
        "nothing_to_release",
        "failed",
      ]),
      version: z.string().optional(),
      step: z.string().optional(),
      error: z.string().optional(),
    }),
  },
});
