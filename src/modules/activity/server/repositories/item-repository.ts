import { createHash } from "node:crypto";
import {
  itemSchema,
  rateLimitsSchema,
  type CacheEntry,
  type Item,
  type RateLimits,
} from "../../models/item";

export type ActivityKvStorage = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
  list(prefix: string): Promise<string[]>;
};

export type AnonymousBudget = { used: number; reset: number };

export type ActivityMeta = {
  lastCheck: string | null;
  errors: string[];
  authenticated: boolean;
  remaining: number | null;
  limits: RateLimits;
};

const sha256 = (value: string) =>
  createHash("sha256").update(value).digest("hex");

export function createItemRepository({ kv }: { kv: ActivityKvStorage }) {
  async function loadItems(): Promise<Map<string, Item>> {
    const items = new Map<string, Item>();
    for (const key of await kv.list("item:")) {
      const value = itemSchema.safeParse(await kv.get(key));
      if (!value.success) continue;
      const item = { ...value.data };
      if (item.repo === "VKirill/bb-plugin-agency" && !item.closed)
        item.status = "muted";
      if (
        item.kind === "marketplace" &&
        !item.sourceRepo &&
        ["new", "waiting"].includes(item.status)
      )
        item.status = "marketplace_waiting";
      items.set(item.id, item);
      if (JSON.stringify(item) !== JSON.stringify(value.data))
        await kv.set(key, item);
    }
    return items;
  }

  async function saveItem(item: Item): Promise<void> {
    await kv.set("item:" + item.id, item);
  }

  async function loadMeta(): Promise<ActivityMeta> {
    const stored = await kv.get<{
      lastCheck: string | null;
      errors: string[];
      authenticated: boolean;
      remaining: number | null;
      limits?: unknown;
    }>("meta");
    const savedLimits = rateLimitsSchema.safeParse(stored?.limits ?? {});
    return {
      lastCheck: stored?.lastCheck ?? null,
      errors: stored?.errors ?? [],
      authenticated: stored?.authenticated ?? false,
      // Older snapshots mixed search/core. Do not relabel the old scalar as core.
      remaining: savedLimits.success
        ? (savedLimits.data.core?.remaining ?? null)
        : null,
      limits: savedLimits.success ? savedLimits.data : {},
    };
  }

  async function saveMeta(meta: ActivityMeta): Promise<void> {
    await kv.set("meta", meta);
  }

  async function getCache(key: string): Promise<CacheEntry | undefined> {
    return kv.get<CacheEntry>("http:v3:" + sha256(key));
  }

  async function setCache(key: string, value: CacheEntry): Promise<void> {
    await kv.set("http:v3:" + sha256(key), value);
  }

  async function loadAnonymousBudget(): Promise<AnonymousBudget> {
    return (
      (await kv.get<AnonymousBudget>("anonymous-budget")) ?? {
        used: 0,
        reset: Date.now() + 3600000,
      }
    );
  }

  async function saveAnonymousBudget(budget: AnonymousBudget): Promise<void> {
    await kv.set("anonymous-budget", budget);
  }

  async function loadRateLimits(credential?: string): Promise<RateLimits> {
    const stored = rateLimitsSchema.safeParse(
      (await kv.get(rateLimitsKey(credential))) ?? {},
    );
    return stored.success ? stored.data : {};
  }

  async function saveRateLimits(
    credential: string | undefined,
    limits: RateLimits,
  ): Promise<void> {
    await kv.set(rateLimitsKey(credential), limits);
  }

  async function getGateResult<T>(
    checkId: number,
    completedAt: string,
  ): Promise<T | undefined> {
    return kv.get<T>(gateResultKey(checkId, completedAt));
  }

  async function setGateResult(
    checkId: number,
    completedAt: string,
    value: unknown,
  ): Promise<void> {
    await kv.set(gateResultKey(checkId, completedAt), value);
  }

  async function loadArchivedRepos(): Promise<Set<string>> {
    return new Set((await kv.get<string[]>("archived-repos")) ?? []);
  }

  async function saveArchivedRepos(repos: Set<string>): Promise<void> {
    await kv.set("archived-repos", [...repos]);
  }

  return {
    loadItems,
    saveItem,
    loadMeta,
    saveMeta,
    getCache,
    setCache,
    loadAnonymousBudget,
    saveAnonymousBudget,
    loadRateLimits,
    saveRateLimits,
    getGateResult,
    setGateResult,
    loadArchivedRepos,
    saveArchivedRepos,
  };
}

export type ItemRepository = ReturnType<typeof createItemRepository>;

export function rateLimitsKey(credential?: string): string {
  return "rate-limits:" + sha256(credential ?? "anonymous");
}

export function gateResultKey(checkId: number, completedAt: string): string {
  return `gate-result:v1:${checkId}:${completedAt}`;
}
