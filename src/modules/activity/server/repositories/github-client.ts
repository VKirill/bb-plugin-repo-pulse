import type { CacheEntry, RateLimits } from "../../models/item";

const REPO_RE = /^[\w.-]+\/[\w.-]+$/;

const COMPACT_FIELDS = new Set([
  "items",
  "details_url",
  "completed_at",
  "steps",
  "output",
  "summary",
  "text",
  "annotation_level",
  "message",
  "raw_details",
  "type",
  "archived",
  "sha",
  "filename",
  "content",
  "encoding",
  "check_runs",
  "statuses",
  "source",
  "git",
  "url",
  "id",
  "name",
  "full_name",
  "default_branch",
  "number",
  "state",
  "title",
  "html_url",
  "updated_at",
  "created_at",
  "submitted_at",
  "user",
  "login",
  "pull_request",
  "head",
  "repo",
  "base",
  "conclusion",
  "workflow_runs",
  "head_sha",
  "status",
  "total_count",
  "additions",
  "deletions",
  "changes",
  "draft",
  "merged",
  "merged_at",
  "merge_commit_sha",
  "mergeable",
  "mergeable_state",
  "tag_name",
  "prerelease",
  "published_at",
]);

function compactGithubPayload(v: any): any {
  if (Array.isArray(v)) return v.map(compactGithubPayload);
  if (v && typeof v === "object") {
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => COMPACT_FIELDS.has(k))
        .map(([k, val]) => [k, compactGithubPayload(val)]),
    );
  }
  return v;
}

export class GithubHttpError extends Error {
  readonly status: number;
  constructor(status: number, message = `GitHub HTTP ${status}`) {
    super(message);
    this.name = "GithubHttpError";
    this.status = status;
  }
}

export class Github {
  get remaining() {
    return this.limits.core?.remaining ?? null;
  }
  authenticated = false;
  requests = 0;
  constructor(
    private token: string | undefined,
    private cache: {
      get: (key: string) => Promise<CacheEntry | undefined>;
      set: (key: string, value: CacheEntry) => Promise<void>;
    },
    private fetcher: typeof fetch = fetch,
    private budget: { used: number; reset: number } = {
      used: 0,
      reset: Date.now() + 3600000,
    },
    private signal?: AbortSignal,
    readonly limits: RateLimits = {},
  ) {
    this.authenticated = !!token;
  }
  private async request(
    path: string,
    etag?: string,
    log = false,
    write?: { method: "POST" | "PUT" | "PATCH"; body: unknown },
  ): Promise<Response> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw Error("Invalid GitHub endpoint");
    if (write && !this.token) throw Error("githubTokenRequired");
    if (Date.now() > this.budget.reset) {
      this.budget.used = 0;
      this.budget.reset = Date.now() + 3600000;
    }
    if (!this.token && this.budget.used >= 45) throw Error("anonymousLimit");
    const resource =
      path.split("?")[0] === "/graphql"
        ? "graphql"
        : path.startsWith("/search/")
          ? "search"
          : "core";
    const exhausted = this.limits[resource];
    const rateError = (kind: keyof RateLimits) =>
      kind === "core" ? "rateLimit" : kind + "RateLimit";
    if (exhausted?.remaining === 0 && Date.now() < (exhausted.reset ?? 0))
      throw Error(rateError(resource));
    this.budget.used++;
    this.requests++;
    const response = await this.fetcher("https://api.github.com" + path, {
      ...(write ? { method: write.method, body: JSON.stringify(write.body) } : {}),
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(write ? { "Content-Type": "application/json" } : {}),
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(etag && !write ? { "If-None-Match": etag } : {}),
      },
      signal: AbortSignal.any([
        AbortSignal.timeout(20000),
        ...(this.signal ? [this.signal] : []),
      ]),
      redirect: log ? "manual" : "error",
    });
    const headerResource = response.headers.get("x-ratelimit-resource");
    const actual =
      headerResource === "core" ||
      headerResource === "search" ||
      headerResource === "graphql"
        ? headerResource
        : resource;
    const previous = this.limits[actual] ?? {
      remaining: null,
      limit: null,
      reset: null,
    };
    const number = (key: string, fallback: number | null) => {
      const raw = response.headers.get(key);
      const value = raw === null || raw.trim() === "" ? NaN : Number(raw);
      return Number.isFinite(value) && value >= 0 ? value : fallback;
    };
    const reset = number(
      "x-ratelimit-reset",
      previous.reset === null ? null : previous.reset / 1000,
    );
    this.limits[actual] = {
      remaining: number("x-ratelimit-remaining", previous.remaining),
      limit: number("x-ratelimit-limit", previous.limit),
      reset: reset === null ? null : reset * 1000,
    };
    if (
      [403, 429].includes(response.status) &&
      this.limits[actual]?.remaining === 0
    )
      throw Error(rateError(actual));
    return response;
  }
  async getConditional(
    path: string,
  ): Promise<{ data: any; notModified: boolean }> {
    const old = await this.cache.get(path);
    const response = await this.request(path, old?.etag);
    if (response.status === 304 && old)
      return { data: old.data, notModified: true };
    if (!response.ok) throw new GithubHttpError(response.status);
    // Persist only the fields the collector consumes. Never persist bodies or tokens.
    const data = await response.json();
    const value = compactGithubPayload(data);
    await this.cache.set(path, {
      etag: response.headers.get("etag") ?? undefined,
      data: value,
    });
    return { data: value, notModified: false };
  }
  async get(path: string): Promise<any> {
    return (await this.getConditional(path)).data;
  }
  async getRaw(path: string): Promise<any> {
    // Uncached GET strictly for in-memory inspection (e.g. author takeover trigger).
    // Never persisted to KV cache.
    const response = await this.request(path);
    if (!response.ok) throw new GithubHttpError(response.status);
    return response.json();
  }
  async postIssueComment(
    repo: string,
    number: number,
    body: string,
  ): Promise<{ id: number; html_url?: string; created_at?: string }> {
    if (!REPO_RE.test(repo) || !Number.isSafeInteger(number) || number <= 0)
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/issues/${number}/comments`,
      undefined,
      false,
      { method: "POST", body: { body } },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
    const data = await response.json();
    if (typeof data?.id !== "number") throw Error("Unexpected GitHub response");
    return {
      id: data.id,
      ...(typeof data.html_url === "string" ? { html_url: data.html_url } : {}),
      ...(typeof data.created_at === "string" ? { created_at: data.created_at } : {}),
    };
  }
  async closeIssueOrPull(
    repo: string,
    number: number,
  ): Promise<{ state: "closed" }> {
    if (!REPO_RE.test(repo) || !Number.isSafeInteger(number) || number <= 0)
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/issues/${number}`,
      undefined,
      false,
      { method: "PATCH", body: { state: "closed" } },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
    const data = await response.json();
    if (data?.state !== "closed") throw Error("Unexpected GitHub response");
    return { state: "closed" };
  }
  async createPullReview(
    repo: string,
    number: number,
    input: {
      commitId: string;
      event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT";
      body: string;
    },
  ): Promise<{ id: number }> {
    if (
      !REPO_RE.test(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !input.commitId
    )
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/pulls/${number}/reviews`,
      undefined,
      false,
      {
        method: "POST",
        body: {
          commit_id: input.commitId,
          event: input.event,
          body: input.body,
        },
      },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
    const data = await response.json();
    if (typeof data?.id !== "number") throw Error("Unexpected GitHub response");
    return { id: data.id };
  }
  async dismissPullReview(
    repo: string,
    number: number,
    reviewId: number,
    message: string,
  ): Promise<void> {
    if (
      !REPO_RE.test(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !Number.isSafeInteger(reviewId) ||
      reviewId <= 0
    )
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/pulls/${number}/reviews/${reviewId}/dismissals`,
      undefined,
      false,
      { method: "PUT", body: { message } },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
  }
  async mergePullSquash(
    repo: string,
    number: number,
    sha: string,
    commitTitle?: string,
  ): Promise<{ merged: true; sha: string; message?: string }> {
    if (
      !REPO_RE.test(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0 ||
      !sha
    )
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/pulls/${number}/merge`,
      undefined,
      false,
      {
        method: "PUT",
        body: {
          merge_method: "squash",
          sha,
          ...(commitTitle ? { commit_title: commitTitle } : {}),
        },
      },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
    const data = await response.json();
    if (data?.merged !== true || typeof data?.sha !== "string" || !data.sha)
      throw new GithubHttpError(response.status, "GitHub merge not confirmed");
    return {
      merged: true,
      sha: data.sha,
      ...(typeof data.message === "string" ? { message: data.message } : {}),
    };
  }
  async createRelease(
    repo: string,
    input: { tagName: string; name: string; body: string },
  ): Promise<{ id: number; html_url?: string; tag_name: string }> {
    if (!REPO_RE.test(repo) || !input.tagName)
      throw Error("Invalid GitHub endpoint");
    const response = await this.request(
      `/repos/${repo}/releases`,
      undefined,
      false,
      {
        method: "POST",
        body: {
          tag_name: input.tagName,
          name: input.name,
          body: input.body,
          draft: false,
          prerelease: false,
        },
      },
    );
    if (!response.ok) throw new GithubHttpError(response.status);
    const data = await response.json();
    if (
      typeof data?.id !== "number" ||
      typeof data?.tag_name !== "string" ||
      !data.tag_name
    )
      throw Error("Unexpected GitHub response");
    return {
      id: data.id,
      tag_name: data.tag_name,
      ...(typeof data.html_url === "string" ? { html_url: data.html_url } : {}),
    };
  }
  async jobLog(repo: string, jobId: string): Promise<string> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !/^\d+$/.test(jobId))
      throw Error("gateEvidenceUnavailable");
    let response = await this.request(
      `/repos/${repo}/actions/jobs/${jobId}/logs`,
      undefined,
      true,
    );
    if (response.status === 302) {
      const url = new URL(response.headers.get("location") ?? "");
      if (
        url.protocol !== "https:" ||
        url.username ||
        url.password ||
        !/(?:^|\.)(?:githubusercontent\.com|blob\.core\.windows\.net|github\.com)$/.test(
          url.hostname,
        )
      )
        throw Error("gateEvidenceUnavailable");
      // The signed download URL gets no GitHub token; raw logs never enter persistent storage.
      response = await this.fetcher(url, {
        headers: { Accept: "text/plain" },
        redirect: "error",
        signal: AbortSignal.any([
          AbortSignal.timeout(20000),
          ...(this.signal ? [this.signal] : []),
        ]),
      });
    }
    if (!response.ok || !response.body) throw Error("gateEvidenceUnavailable");
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let text = "",
      bytes = 0;
    try {
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > 2 * 1024 * 1024) throw Error("gateEvidenceUnavailable");
        text += decoder.decode(value, { stream: true });
      }
      return text + decoder.decode();
    } finally {
      await reader.cancel();
    }
  }
  async checkRuns(repo: string, sha: string): Promise<any[]> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !sha)
      throw Error("Invalid GitHub endpoint");
    const checks: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const result = await this.get(
        `/repos/${repo}/commits/${encodeURIComponent(sha)}/check-runs?per_page=100&page=${page}`,
      );
      const rows = result.check_runs ?? [];
      if (!Array.isArray(rows)) throw Error("Unexpected GitHub response");
      checks.push(...rows);
      if (rows.length < 100) return checks;
      if (page === 10) throw Error("paginationLimit");
    }
    return checks;
  }
  async commitStatus(repo: string, sha: string): Promise<any> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !sha)
      throw Error("Invalid GitHub endpoint");
    return this.get(
      `/repos/${repo}/commits/${encodeURIComponent(sha)}/status`,
    );
  }
  async pullFiles(
    repo: string,
    number: number,
  ): Promise<
    Array<{
      filename: string;
      additions?: number;
      deletions?: number;
      changes?: number;
    }>
  > {
    if (
      !/^[\w.-]+\/[\w.-]+$/.test(repo) ||
      !Number.isSafeInteger(number) ||
      number <= 0
    )
      throw Error("Invalid GitHub endpoint");
    return this.pages(`/repos/${repo}/pulls/${number}/files`);
  }
  async pages(path: string): Promise<any[]> {
    const out: any[] = [];
    for (let page = 1; page <= 10; page++) {
      const rows = await this.get(
        `${path}${path.includes("?") ? "&" : "?"}per_page=100&page=${page}`,
      );
      if (!Array.isArray(rows)) throw Error("Unexpected GitHub response");
      out.push(...rows);
      if (rows.length < 100) return out;
    }
    throw Error("paginationLimit");
  }
  async isCommitReleased(
    repo: string,
    mergeCommitSha: string,
  ): Promise<{ released: boolean; tagName?: string }> {
    if (!/^[\w.-]+\/[\w.-]+$/.test(repo) || !mergeCommitSha)
      throw Error("Invalid GitHub endpoint");
    const releases = await this.get(`/repos/${repo}/releases?per_page=10`);
    if (!Array.isArray(releases)) return { released: false };
    const candidates = releases
      .filter(
        (rel: any) =>
          rel && !rel.draft && typeof rel.tag_name === "string" && rel.tag_name,
      )
      .slice(0, 5);
    for (const rel of candidates) {
      try {
        const tagCommit = await this.get(
          `/repos/${repo}/commits/${encodeURIComponent(rel.tag_name)}`,
        );
        const tagSha = tagCommit?.sha;
        if (typeof tagSha !== "string" || !tagSha) continue;
        const compare = await this.get(
          `/repos/${repo}/compare/${encodeURIComponent(mergeCommitSha)}...${encodeURIComponent(tagSha)}`,
        );
        if (compare?.status === "identical" || compare?.status === "ahead")
          return { released: true, tagName: rel.tag_name };
      } catch {
        continue;
      }
    }
    return { released: false };
  }
}
