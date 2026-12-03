import { z } from "zod";

export const failedCheck = (conclusion: string | null | undefined) =>
  ["failure", "timed_out", "action_required", "startup_failure"].includes(
    conclusion ?? "",
  );
export const gateStep = (name: string) => /\bgate:v1\b/i.test(name);
const labelMessage = (text: string) =>
  /Frozen\s+v1\s+entries\s+changed/i.test(text) &&
  /Add\s+the\s+["']?v1-change["']?\s+label/i.test(text);
type Annotation = {
  annotation_level?: string;
  message?: string;
  raw_details?: string;
};
type Step = { name: string; conclusion?: string | null };
export function maintainerGateOnly(
  check: {
    name?: string;
    output?: { summary?: string | null; text?: string | null };
  },
  annotations: Annotation[],
  steps?: Step[],
  log = "",
): boolean {
  const errors = annotations
    .filter((a) => a.annotation_level === "failure")
    .map((a) => `${a.message ?? ""}\n${a.raw_details ?? ""}`)
    .filter(
      (text) => !/^Process completed with exit code \d+\.\s*$/.test(text),
    );
  // A second concrete validation error must remain actionable, even alongside a gate message.
  if (errors.some((text) => !labelMessage(text))) return false;
  const evidence = [
    log,
    ...errors,
    check.output?.summary ?? "",
    check.output?.text ?? "",
  ].some(labelMessage);
  const otherLogError = log.split(/\r?\n/).some((line) => {
    const error = line.match(/(?:\berror:|::error::)\s*(.*)/i)?.[1];
    return (
      error &&
      !/Frozen\s+v1\s+entries\s+changed|Add\s+the\s+["']?v1-change["']?\s+label|^Process completed with exit code \d+\./i.test(
        error,
      )
    );
  });
  if (otherLogError) return false;
  if (steps) {
    const failed = steps.filter((s) => failedCheck(s.conclusion));
    return (
      failed.length > 0 &&
      failed.every((s) => s.conclusion === "failure" && gateStep(s.name)) &&
      evidence
    );
  }
  return evidence && (errors.length > 0 || gateStep(check.name ?? ""));
}

export const prChecksStateSchema = z.enum([
  "pending",
  "passing",
  "failing",
  "none",
]);
export type PrChecksState = z.infer<typeof prChecksStateSchema>;

export const prCheckRunSchema = z.object({
  id: z.number().optional(),
  name: z.string(),
  status: z.string().nullish(),
  conclusion: z.string().nullish(),
  details_url: z.string().nullish(),
  completed_at: z.string().nullish(),
  output: z
    .object({
      summary: z.string().nullish(),
      text: z.string().nullish(),
    })
    .optional(),
});
export type PrCheckRun = z.infer<typeof prCheckRunSchema>;

export const prFailedCheckSchema = z.object({
  name: z.string(),
  id: z.number().optional(),
  detailsUrl: z.string().optional(),
  conclusion: z.string(),
});
export type PrFailedCheck = z.infer<typeof prFailedCheckSchema>;

export const prCheckSummarySchema = z.object({
  state: prChecksStateSchema,
  headSha: z.string(),
  failedChecks: z.array(prFailedCheckSchema),
  missingRequired: z.array(z.string()),
  totalChecks: z.number(),
  passingChecks: z.number(),
});
export type PrCheckSummary = z.infer<typeof prCheckSummarySchema>;

type IndexedCheckRun = {
  run: PrCheckRun;
  index: number;
};

const timestamp = (run: PrCheckRun) => {
  const time = Date.parse(run.completed_at ?? "");
  return Number.isFinite(time) ? time : Number.NEGATIVE_INFINITY;
};

const isNewerRun = (candidate: IndexedCheckRun, current: IndexedCheckRun) => {
  const candidateId = candidate.run.id ?? Number.NEGATIVE_INFINITY;
  const currentId = current.run.id ?? Number.NEGATIVE_INFINITY;
  if (candidateId !== currentId) return candidateId > currentId;
  const candidateTime = timestamp(candidate.run);
  const currentTime = timestamp(current.run);
  if (candidateTime !== currentTime) return candidateTime > currentTime;
  return candidate.index > current.index;
};

const dedupeCheckRuns = (checkRuns: PrCheckRun[]) => {
  const latest = new Map<string, IndexedCheckRun>();
  checkRuns.forEach((run, index) => {
    const current = latest.get(run.name);
    if (!current || isNewerRun({ run, index }, current))
      latest.set(run.name, { run, index });
  });
  return [...latest.values()]
    .sort((a, b) => a.index - b.index)
    .map(({ run }) => run);
};

const isPendingCheck = (run: PrCheckRun) =>
  run.status !== "completed" || run.conclusion == null;

const isPassingCheck = (run: PrCheckRun) =>
  run.status === "completed" && run.conclusion === "success";

export function summarizePrChecks(
  headSha: string,
  checkRuns: PrCheckRun[],
  commitStatus: { state?: string; total_count?: number } | null | undefined,
  requiredChecks: string[] = ["ubuntu", "windows", "macos"],
): PrCheckSummary {
  const deduped = dedupeCheckRuns(checkRuns);
  const failedChecks = deduped
    .filter((run) => failedCheck(run.conclusion))
    .map((run) => ({
      name: run.name,
      ...(run.id !== undefined ? { id: run.id } : {}),
      ...(run.details_url ? { detailsUrl: run.details_url } : {}),
      conclusion: run.conclusion ?? "",
    }));
  const passing = deduped.filter(isPassingCheck);
  const passingNames = passing.map((run) => run.name.toLowerCase());
  const missingRequired = requiredChecks.filter(
    (required) =>
      !passingNames.some((name) => name.includes(required.toLowerCase())),
  );
  const hasPending = deduped.some(isPendingCheck);
  const commitFailed = ["failure", "error"].includes(
    commitStatus?.state ?? "",
  );
  const noChecksReported =
    deduped.length === 0 &&
    !commitFailed &&
    (commitStatus?.total_count ?? 0) === 0 &&
    commitStatus?.state !== "success";
  const state: PrChecksState =
    failedChecks.length > 0 || commitFailed
      ? "failing"
      : noChecksReported
        ? "none"
        : hasPending ||
            (requiredChecks.length > 0 && missingRequired.length > 0)
          ? "pending"
          : "passing";
  return {
    state,
    headSha,
    failedChecks,
    missingRequired,
    totalChecks: deduped.length,
    passingChecks: passing.length,
  };
}

export type TestBenchTargetResult = {
  target: string;
  passed: boolean;
  error?: string;
};

export type TestBenchParseResult = {
  ok: boolean;
  targets: TestBenchTargetResult[];
  summary: string;
};

const unparseableTestBenchResult = (): TestBenchParseResult => ({
  ok: false,
  targets: [],
  summary: "unparseable test-bench output",
});

const readBalancedJson = (source: string, start: number) => {
  const closers: string[] = [];
  let inString = false;
  let escaped = false;
  for (let index = start; index < source.length; index++) {
    const char = source[index];
    if (inString) {
      if (escaped) escaped = false;
      else if (char === "\\") escaped = true;
      else if (char === '"') inString = false;
      continue;
    }
    if (char === '"') {
      inString = true;
    } else if (char === "{") {
      closers.push("}");
    } else if (char === "[") {
      closers.push("]");
    } else if (char === "}" || char === "]") {
      if (closers.pop() !== char) return undefined;
      if (closers.length === 0) return source.slice(start, index + 1);
    }
  }
  return undefined;
};

const extractJsonValues = (source: string): unknown[] => {
  const values: unknown[] = [];
  for (let start = 0; start < source.length; start++) {
    if (source[start] !== "{" && source[start] !== "[") continue;
    const candidate = readBalancedJson(source, start);
    if (!candidate) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (parsed !== null && typeof parsed === "object") values.push(parsed);
    } catch {}
  }
  return values;
};

const compactError = (value: unknown) => {
  if (typeof value !== "string" || !value.trim()) return undefined;
  return extractLogExcerpt(value, 500).trim() || undefined;
};

const targetFromJson = (
  value: unknown,
  index: number,
): TestBenchTargetResult | undefined => {
  if (value === null || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const target =
    typeof record.target === "string" && record.target
      ? record.target
      : typeof record.name === "string" && record.name
        ? record.name
        : `target-${index + 1}`;
  const steps = Array.isArray(record.steps)
    ? record.steps.filter(
        (step): step is Record<string, unknown> =>
          step !== null && typeof step === "object",
      )
    : [];
  const explicitPassed =
    typeof record.passed === "boolean"
      ? record.passed
      : typeof record.ok === "boolean"
        ? record.ok
        : undefined;
  const passed =
    explicitPassed ??
    (!record.error &&
      steps.length > 0 &&
      steps.every((step) => step.ok === true));
  const failedStep = steps.find((step) => step.ok === false);
  const error =
    compactError(record.error) ??
    compactError(failedStep?.tail) ??
    compactError(failedStep?.headline);
  return { target, passed, ...(error ? { error } : {}) };
};

export function parseTestBenchOutput(rawOutput: string): TestBenchParseResult {
  try {
    if (!rawOutput.trim()) return unparseableTestBenchResult();
    const parsedValues = extractJsonValues(rawOutput);
    if (parsedValues.length === 0) return unparseableTestBenchResult();
    for (const parsed of parsedValues) {
      const container = parsed as Record<string, unknown>;
      const rawTargets = Array.isArray(parsed)
        ? parsed
        : Array.isArray(container.results)
          ? container.results
          : Array.isArray(container.targets) &&
              container.targets.every(
                (target) => target !== null && typeof target === "object",
              )
            ? container.targets
            : typeof container.target === "string" ||
                typeof container.name === "string"
              ? [parsed]
              : [];
      const targets = rawTargets
        .map((target, index) => targetFromJson(target, index))
        .filter(
          (target): target is TestBenchTargetResult => target !== undefined,
        );
      if (targets.length === 0) continue;
      const passed = targets.filter((target) => target.passed).length;
      return {
        ok: passed === targets.length,
        targets,
        summary: `${passed}/${targets.length} targets passed`,
      };
    }
    return unparseableTestBenchResult();
  } catch {
    return unparseableTestBenchResult();
  }
}

const ansiPattern =
  /(?:\u001B\][^\u0007]*(?:\u0007|\u001B\\)|\u001B\[[0-?]*[ -/]*[@-~]|\u009B[0-?]*[ -/]*[@-~]|\u001B[@-_])/g;

const redactTokens = (text: string) =>
  text
    .replace(
      /\bAuthorization:\s*\S+(?:\s+\S+)?/gi,
      "Authorization: [redacted-token]",
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [redacted-token]")
    .replace(/\bgithub_pat_[A-Za-z0-9_]+/g, "[redacted-token]")
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]+/g, "[redacted-token]");

const failureLine = (line: string) =>
  /(?:\berror\b|::error::|\bfail(?:ed|ing|ure|s)?\b|\bexception\b|\bassert(?:ion)?\b|npm err!|✖)/i.test(
    line,
  );

export function extractLogExcerpt(log: string, maxChars = 4000): string {
  const clean = redactTokens(String(log ?? "").replace(ansiPattern, ""));
  if (!Number.isFinite(maxChars) || maxChars <= 0) return "";
  const budget = Math.floor(maxChars);
  if (clean.length <= budget) return clean;
  if (budget < 32) return clean.slice(-budget);
  const errorLines = clean.split(/\r?\n/).filter(failureLine);
  if (errorLines.length === 0) return clean.slice(-budget);
  const separator = "\n…\n";
  const minimumTail = Math.floor(budget * 0.35);
  const importantBudget = Math.max(
    0,
    budget - minimumTail - separator.length,
  );
  let important = errorLines.join("\n").slice(0, importantBudget);
  const lastCompleteLine = important.lastIndexOf("\n");
  if (important.length < errorLines.join("\n").length && lastCompleteLine > 0)
    important = important.slice(0, lastCompleteLine);
  if (!important) return clean.slice(-budget);
  const tailBudget = Math.max(
    0,
    budget - important.length - separator.length,
  );
  const tail = tailBudget > 0 ? clean.slice(-tailBudget) : "";
  return `${important}${separator}${tail}`;
}
