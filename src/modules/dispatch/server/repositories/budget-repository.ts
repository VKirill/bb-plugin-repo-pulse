export const MODEL_BUDGET_KEY = "model-budget:v1";
export const DEFAULT_DAILY_MODEL_RUNS_LIMIT = 20;
export const DEFAULT_RESUME_STEP = 20;

export type BudgetKvStorage = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};

type StoredModelBudget = {
  date: string;
  used: number;
  extraAllowance: number;
  notifiedAt?: string;
};

export type ModelBudgetStatus = {
  date: string;
  used: number;
  limit: number;
  effectiveLimit: number;
  remaining: number;
  paused: boolean;
  extraAllowance: number;
  notified: boolean;
};

export type ModelBudgetSummary = {
  date: string;
  used: number;
  limit: number;
  effectiveLimit: number;
  paused: boolean;
};

export function localDateInTimeZone(
  timeZone: string,
  nowMs = Date.now(),
): string {
  const tz = timeZone?.trim() || "UTC";
  let formatter: Intl.DateTimeFormat;
  try {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  } catch {
    formatter = new Intl.DateTimeFormat("en-CA", {
      timeZone: "UTC",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    });
  }
  const parts = formatter.formatToParts(new Date(nowMs));
  const year = parts.find((part) => part.type === "year")?.value ?? "1970";
  const month = parts.find((part) => part.type === "month")?.value ?? "01";
  const day = parts.find((part) => part.type === "day")?.value ?? "01";
  return `${year}-${month}-${day}`;
}

export function toBudgetSummary(status: ModelBudgetStatus): ModelBudgetSummary {
  return {
    date: status.date,
    used: status.used,
    limit: status.limit,
    effectiveLimit: status.effectiveLimit,
    paused: status.paused,
  };
}

export function createBudgetRepository(deps: {
  kv: BudgetKvStorage;
  now?: () => number;
}) {
  const now = () => (deps.now ? deps.now() : Date.now());

  const normalizeLimit = (limit: number) =>
    Number.isFinite(limit) && limit >= 1
      ? Math.floor(limit)
      : DEFAULT_DAILY_MODEL_RUNS_LIMIT;

  async function readForToday(timeZone: string): Promise<StoredModelBudget> {
    const today = localDateInTimeZone(timeZone, now());
    const stored = await deps.kv.get<StoredModelBudget>(MODEL_BUDGET_KEY);
    if (
      !stored ||
      typeof stored !== "object" ||
      stored.date !== today ||
      typeof stored.used !== "number" ||
      !Number.isFinite(stored.used) ||
      stored.used < 0
    ) {
      return { date: today, used: 0, extraAllowance: 0 };
    }
    const extraAllowance =
      typeof stored.extraAllowance === "number" &&
      Number.isFinite(stored.extraAllowance) &&
      stored.extraAllowance >= 0
        ? Math.floor(stored.extraAllowance)
        : 0;
    return {
      date: today,
      used: Math.floor(stored.used),
      extraAllowance,
      ...(typeof stored.notifiedAt === "string" && stored.notifiedAt
        ? { notifiedAt: stored.notifiedAt }
        : {}),
    };
  }

  function buildStatus(
    state: StoredModelBudget,
    limitInput: number,
  ): ModelBudgetStatus {
    const limit = normalizeLimit(limitInput);
    const effectiveLimit = limit + state.extraAllowance;
    const remaining = Math.max(0, effectiveLimit - state.used);
    return {
      date: state.date,
      used: state.used,
      limit,
      effectiveLimit,
      remaining,
      paused: state.used >= effectiveLimit,
      extraAllowance: state.extraAllowance,
      notified: Boolean(state.notifiedAt),
    };
  }

  async function getStatus(
    limit: number,
    timeZone: string,
  ): Promise<ModelBudgetStatus> {
    const state = await readForToday(timeZone);
    return buildStatus(state, limit);
  }

  async function consume(
    limit: number,
    timeZone: string,
  ): Promise<ModelBudgetStatus> {
    const state = await readForToday(timeZone);
    const next: StoredModelBudget = {
      ...state,
      used: state.used + 1,
    };
    await deps.kv.set(MODEL_BUDGET_KEY, next);
    return buildStatus(next, limit);
  }

  async function markNotified(timeZone: string): Promise<void> {
    const state = await readForToday(timeZone);
    if (state.notifiedAt) return;
    const next: StoredModelBudget = {
      ...state,
      notifiedAt: new Date(now()).toISOString(),
    };
    await deps.kv.set(MODEL_BUDGET_KEY, next);
  }

  async function resumeToday(
    step: number,
    limit: number,
    timeZone: string,
  ): Promise<ModelBudgetStatus> {
    const state = await readForToday(timeZone);
    const safeStep =
      Number.isFinite(step) && step >= 1
        ? Math.floor(step)
        : DEFAULT_RESUME_STEP;
    const next: StoredModelBudget = {
      date: state.date,
      used: state.used,
      extraAllowance: state.extraAllowance + safeStep,
    };
    await deps.kv.set(MODEL_BUDGET_KEY, next);
    return buildStatus(next, limit);
  }

  return {
    getStatus,
    consume,
    markNotified,
    resumeToday,
  };
}

export type BudgetRepository = ReturnType<typeof createBudgetRepository>;
