import type { CacheEntry, RateLimits } from "../../models/item";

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
  ): Promise<Response> {
    if (!path.startsWith("/") || path.startsWith("//"))
      throw Error("Invalid GitHub endpoint");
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
      headers: {
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        ...(this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        ...(etag ? { "If-None-Match": etag } : {}),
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
  async get(path: string): Promise<any> {
    const old = await this.cache.get(path);
    const response = await this.request(path, old?.etag);
    if (response.status === 304 && old) return old.data;
    if (!response.ok) throw Error(`GitHub HTTP ${response.status}`);
    // Persist only the fields the collector consumes. Never persist bodies or tokens.
    const data = await response.json();
    const compact = (v: any): any =>
      Array.isArray(v)
        ? v.map(compact)
        : v && typeof v === "object"
          ? Object.fromEntries(
              Object.entries(v)
                .filter(([k]) =>
                  [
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
                    "tag_name",
                    "prerelease",
                    "published_at",
                  ].includes(k),
                )
                .map(([k, v]) => [k, compact(v)]),
            )
          : v;
    const value = compact(data);
    await this.cache.set(path, {
      etag: response.headers.get("etag") ?? undefined,
      data: value,
    });
    return value;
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
