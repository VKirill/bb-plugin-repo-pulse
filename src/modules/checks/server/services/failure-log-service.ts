import {
  extractLogExcerpt,
  type PrCheckSummary,
} from "../../models/check-classifier";

type FailedCheck = PrCheckSummary["failedChecks"][number];

export type FailureLogGithub = {
  get: (path: string) => Promise<any>;
  pages: (path: string) => Promise<any[]>;
  jobLog: (repo: string, jobId: string) => Promise<string>;
};

export type FailureLogLogger = {
  info?: (message: string, data?: Record<string, unknown>) => void;
  warn?: (message: string, data?: Record<string, unknown>) => void;
};

export type FailureLogServiceDeps = {
  github: FailureLogGithub;
  logger?: FailureLogLogger;
};

export type FailedCheckExcerpt = FailedCheck & {
  excerpt: string;
  error?: string;
};

const jobIdFromDetailsUrl = (repo: string, detailsUrl?: string) => {
  if (!detailsUrl) return undefined;
  try {
    const url = new URL(detailsUrl);
    if (url.protocol !== "https:" || url.hostname !== "github.com")
      return undefined;
    if (!url.pathname.startsWith(`/${repo}/actions/runs/`)) return undefined;
    return url.pathname.match(/\/job\/(\d+)(?:\/|$)/)?.[1];
  } catch {
    return undefined;
  }
};

const annotationText = (annotation: unknown) => {
  if (annotation === null || typeof annotation !== "object") return "";
  const record = annotation as Record<string, unknown>;
  return [record.message, record.raw_details]
    .filter((value): value is string => typeof value === "string")
    .filter(Boolean)
    .join("\n");
};

const safeErrorReason = (error: unknown) => {
  if (
    error instanceof Error &&
    /^[a-z][a-zA-Z0-9]*$/.test(error.message)
  )
    return error.message;
  return "fetchFailed";
};

const safeCheckName = (name: string) =>
  extractLogExcerpt(name, 200).replace(/\s+/g, " ").trim();

export async function collectFailedCheckExcerpts(
  deps: FailureLogServiceDeps,
  repo: string,
  failedChecks: FailedCheck[],
  maxChecks = 3,
): Promise<FailedCheckExcerpt[]> {
  const selected = failedChecks.slice(0, Math.max(0, maxChecks));
  const excerpts: FailedCheckExcerpt[] = [];
  for (const check of selected) {
    try {
      const jobId = jobIdFromDetailsUrl(repo, check.detailsUrl);
      if (!jobId) throw new Error("jobUrlUnavailable");
      const annotations =
        typeof check.id === "number" && Number.isSafeInteger(check.id)
          ? await deps.github.pages(
              `/repos/${repo}/check-runs/${check.id}/annotations`,
            )
          : [];
      const annotationTexts = annotations
        .map(annotationText)
        .filter(Boolean);
      const log = await deps.github.jobLog(repo, jobId);
      excerpts.push({
        ...check,
        excerpt: extractLogExcerpt(
          [...annotationTexts, log].filter(Boolean).join("\n"),
        ),
      });
    } catch (error) {
      const reason = safeErrorReason(error);
      deps.logger?.warn?.("Failed to collect failed check excerpt", {
        repo,
        checkName: safeCheckName(check.name),
        checkId: check.id,
        reason,
      });
      excerpts.push({
        ...check,
        excerpt: "",
        error: reason,
      });
    }
  }
  deps.logger?.info?.("Collected failed check excerpts", {
    repo,
    checkCount: selected.length,
  });
  return excerpts;
}

export function createFailureLogService(deps: FailureLogServiceDeps): {
  collectFailedCheckExcerpts: (
    repo: string,
    failedChecks: FailedCheck[],
    maxChecks?: number,
  ) => Promise<FailedCheckExcerpt[]>;
} {
  return {
    collectFailedCheckExcerpts: (repo, failedChecks, maxChecks = 3) =>
      collectFailedCheckExcerpts(deps, repo, failedChecks, maxChecks),
  };
}
