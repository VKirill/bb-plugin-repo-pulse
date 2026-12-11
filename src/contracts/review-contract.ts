import { z } from "zod";

export const reviewStrategySchema = z.enum([
  "closure_first",
  "search_then_close",
  "full_re_review",
]);
export type ReviewStrategy = z.infer<typeof reviewStrategySchema>;

export const reviewFindingSourceSchema = z.enum([
  "code",
  "security",
  "regression",
]);
export type ReviewFindingSource = z.infer<typeof reviewFindingSourceSchema>;

export const reviewFindingSchema = z.object({
  id: z.string().min(1).max(32),
  source: reviewFindingSourceSchema,
  text: z.string().min(1).max(2000),
  status: z.enum(["open", "resolved"]),
  introducedSha: z.string().min(1).max(80).optional(),
  resolvedSha: z.string().min(1).max(80).optional(),
  note: z.string().max(2000).optional(),
});
export type ReviewFinding = z.infer<typeof reviewFindingSchema>;
