import { useState, useEffect, useCallback } from "react";
import {
  definePluginApp,
  useRpc,
  useRealtime,
  useBbNavigate,
  useBbContext,
  UrlLink,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./src/contracts/rpc";
import { activePhase } from "./src/modules/review/index";
import {
  actionable,
  isBot,
  isPrConflicted,
  type Item,
  type RateLimits,
} from "./src/modules/activity/index";
import type { Config } from "./src/modules/settings/index";
import {
  useRoutes,
  RepositorySection,
} from "./src/modules/placement/ui/repository-sections";
import {
  mountChromeLocalization,
  detectLocale,
  useStrings,
  strings,
  errorText,
  type en,
} from "./src/shared/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableRow, TableCell } from "@/components/ui/table";
import {
  Select,
  SelectTrigger,
  SelectValue,
  SelectContent,
  SelectItem,
} from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import "./app.css";
type ModelBudget = {
  date: string;
  used: number;
  limit: number;
  effectiveLimit: number;
  paused: boolean;
};
type Snapshot = {
  items: Item[];
  count: number;
  lastCheck: string | null;
  errors: string[];
  authenticated: boolean;
  remaining: number | null;
  limits?: RateLimits;
  nextCheck?: string | null;
  timeZone?: string;
  modelBudget?: ModelBudget;
};
function usePulse() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const t = useStrings();
  const reload = useCallback(() => {
    rpc.call("list").then(setData, (e) => setError(errorText(e, t)));
  }, [rpc, t]);
  useEffect(reload, [reload]);
  useRealtime("changed", reload);
  return { rpc, data, error, setError, reload };
}
function Count() {
  const { data } = usePulse();
  const t = useStrings();
  return (
    <span
      aria-label={t.attention}
      className="rp-pill rp-pill-warning font-mono"
      data-testid="pulse-count"
    >
      {data?.count ?? "…"}
    </span>
  );
}
function Notifications() {
  const t = useStrings();
  useRealtime("new-items", (payload) => {
    toast.info(
      `${t.notification}: ${Number((payload as { count?: number })?.count ?? 1)}`,
    );
  });
  useRealtime("budget-reached", (payload) => {
    const data = payload as { used?: number; effectiveLimit?: number } | null;
    toast.warning(
      t.budgetReachedHint
        .replace("{used}", String(Number(data?.used ?? 0)))
        .replace("{limit}", String(Number(data?.effectiveLimit ?? 0))),
    );
  });
  return null;
}
const kindKeys = {
  issue: "kindIssue",
  pr: "kindPr",
  comment: "kindComment",
  review: "kindReview",
  ci: "kindCi",
  marketplace: "kindMarketplace",
} as const;
function statusLabel(item: Item, t: typeof en) {
  return item.status === "done" ? t.resolved : t[item.status];
}
const prCheckPills: Record<
  NonNullable<Item["prChecksState"]>,
  { key: keyof typeof en; className: string }
> = {
  passing: { key: "prChecksPassing", className: "rp-pill-success" },
  failing: { key: "prChecksFailing", className: "rp-pill-danger" },
  pending: { key: "prChecksPending", className: "rp-pill-neutral" },
  none: { key: "prChecksNone", className: "rp-pill-neutral" },
};
const reviewVerdictPills: Record<
  NonNullable<Item["reviewVerdict"]>,
  { key: keyof typeof en; className: string }
> = {
  approve_auto: { key: "verdictApproveAuto", className: "rp-pill-success" },
  request_changes: {
    key: "verdictRequestChanges",
    className: "rp-pill-warning",
  },
  needs_owner: { key: "verdictNeedsOwner", className: "rp-pill-warning" },
};
function Settings({
  initial,
  onSaved,
}: {
  initial: Config;
  onSaved: (config: Config) => void;
}) {
  const [config, setConfig] = useState(initial);
  const [mapping, setMapping] = useState(
    JSON.stringify(initial.checkouts, null, 2),
  );
  const [repos, setRepos] = useState(initial.repositories.join("\n"));
  const [excluded, setExcluded] = useState(
    initial.excludedRepositories.join("\n"),
  );
  const [trustedAuthors, setTrustedAuthors] = useState(
    initial.prAutomation.trustedAuthors.join("\n"),
  );
  const [protectedPaths, setProtectedPaths] = useState(
    initial.prAutomation.protectedPaths.join("\n"),
  );
  const [busy, setBusy] = useState(false);
  const rpc = useRpc<typeof rpcContract>();
  const context = useBbContext();
  const routeData = useRoutes();
  const t = useStrings();
  const change = (key: keyof Config, value: unknown) =>
    setConfig((current) => ({ ...current, [key]: value }));
  function changePrAutomation<K extends keyof Config["prAutomation"]>(
    key: K,
    value: Config["prAutomation"][K],
  ) {
    setConfig((current) => ({
      ...current,
      prAutomation: { ...current.prAutomation, [key]: value },
    }));
  }
  async function save(scan = false) {
    setBusy(true);
    try {
      const latest = await rpc.call("config");
      let value = await rpc.call("save_config", {
        ...config,
        prAutomation: {
          ...config.prAutomation,
          trustedAuthors: trustedAuthors.split(/\s+/).filter(Boolean),
          protectedPaths: protectedPaths
            .split(/\n/)
            .map((line) => line.trim())
            .filter(Boolean),
        },
        bindings: latest.bindings,
        projectId: config.projectId || context.projectId || "",
        repositories: repos.split(/\s+/).filter(Boolean),
        excludedRepositories: excluded.split(/\s+/).filter(Boolean),
        checkouts: JSON.parse(mapping),
      });
      if (scan) {
        const checkouts = await rpc.call("scan");
        value = { ...value, checkouts };
        setMapping(JSON.stringify(checkouts, null, 2));
      }
      setConfig(value);
      onSaved(value);
      toast.success(scan ? t.scanned : t.saved);
    } catch (e) {
      toast.error(errorText(e, t));
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="rp-panel mt-5">
      <h2 className="rp-panel-head text-sm font-medium">{t.settings}</h2>
      <div className="rp-panel-body rp-settings">
        {(
          [
            "owner",
            "projectId",
            "hostId",
            "scanRoot",
            "parentFolderId",
            "provider",
            "model",
            "reasoning",
            "fixerProvider",
            "fixerModel",
            "fixerReasoning",
            "permission",
          ] as const
        ).map((key) => (
          <div key={key}>
            <Label htmlFor={`rp-${key}`}>{t[key]}</Label>
            <Input
              className="mt-1"
              id={`rp-${key}`}
              type="text"
              value={String(config[key])}
              onChange={(e) => change(key, e.target.value)}
            />
          </div>
        ))}
        <div>
          <Label htmlFor="rp-schedule">{t.schedule}</Label>
          <Select
            value={config.schedule.mode}
            onValueChange={(mode: Config["schedule"]["mode"]) =>
              change("schedule", { ...config.schedule, mode })
            }
          >
            <SelectTrigger id="rp-schedule">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="daily">{t.scheduleDaily}</SelectItem>
              <SelectItem value="twice">{t.scheduleTwice}</SelectItem>
              <SelectItem value="off">{t.scheduleOff}</SelectItem>
              <SelectItem value="frequent">{t.scheduleFrequent}</SelectItem>
            </SelectContent>
          </Select>
        </div>
        {(config.schedule.mode === "daily" ||
          config.schedule.mode === "twice") && (
          <>
            <div>
              <Label htmlFor="rp-time">{t.scheduleTime}</Label>
              <Input
                id="rp-time"
                type="time"
                value={config.schedule.time}
                onChange={(e) =>
                  change("schedule", {
                    ...config.schedule,
                    time: e.target.value,
                  })
                }
              />
            </div>
            {config.schedule.mode === "twice" && (
              <div>
                <Label htmlFor="rp-second-time">{t.scheduleSecondTime}</Label>
                <Input
                  id="rp-second-time"
                  type="time"
                  value={config.schedule.secondTime}
                  onChange={(e) =>
                    change("schedule", {
                      ...config.schedule,
                      secondTime: e.target.value,
                    })
                  }
                />
              </div>
            )}
          </>
        )}
        {config.schedule.mode !== "off" && (
          <div>
            <Label htmlFor="rp-time-zone">{t.scheduleTimeZone}</Label>
            <Input
              id="rp-time-zone"
              value={config.schedule.timeZone}
              onChange={(e) =>
                change("schedule", {
                  ...config.schedule,
                  timeZone: e.target.value,
                })
              }
            />
          </div>
        )}
        {config.schedule.mode === "frequent" && (
          <div>
            <Label htmlFor="rp-intervalMinutes">{t.intervalMinutes}</Label>
            <Input
              id="rp-intervalMinutes"
              type="number"
              min={5}
              max={1440}
              value={config.intervalMinutes}
              onChange={(e) =>
                change("intervalMinutes", Number(e.target.value))
              }
            />
          </div>
        )}
        <div>
          <Label htmlFor="rp-repos">{t.repositories}</Label>
          <Textarea
            id="rp-repos"
            value={repos}
            onChange={(e) => setRepos(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rp-excluded">{t.excludedRepositories}</Label>
          <Textarea
            id="rp-excluded"
            value={excluded}
            onChange={(e) => setExcluded(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rp-map">{t.checkouts}</Label>
          <Textarea
            id="rp-map"
            value={mapping}
            onChange={(e) => setMapping(e.target.value)}
          />
        </div>
        {(["automatic", "marketplace"] as const).map((key) => (
          <div key={key} className="flex items-center gap-3">
            <Switch
              className="rp-switch"
              id={`rp-${key}`}
              checked={config[key]}
              onCheckedChange={(value) => change(key, value)}
            />
            <Label htmlFor={`rp-${key}`}>{t[key]}</Label>
          </div>
        ))}
        <h3 className="text-sm font-medium">{t.prAutomationHeading}</h3>
        {(
          [
            ["enabled", t.prAutomationEnabled],
            ["autoReviewOnGreen", t.autoReviewOnGreen],
            ["reviewWhenNoChecks", t.reviewWhenNoChecks],
            ["autoFeedbackOnFailure", t.autoFeedbackOnFailure],
            ["autoReleaseAfterMerge", t.autoReleaseAfterMerge],
            ["autoReleaseOnMergedPr", t.autoReleaseOnMergedPr],
            ["runTestBenchBeforeMerge", t.runTestBenchBeforeMerge],
            ["maintainerTakeover", t.maintainerTakeover],
            ["autoIssues", t.autoIssues],
          ] as const
        ).map(([key, label]) => (
          <div key={key} className="flex items-center gap-3">
            <Switch
              className="rp-switch"
              id={`rp-pr-${key}`}
              checked={config.prAutomation[key]}
              onCheckedChange={(value) => changePrAutomation(key, value)}
            />
            <Label htmlFor={`rp-pr-${key}`}>{label}</Label>
          </div>
        ))}
        <div>
          <Label htmlFor="rp-pr-group-name">{t.prGroupName}</Label>
          <Input
            id="rp-pr-group-name"
            type="text"
            value={config.prAutomation.prGroupName}
            onChange={(e) => changePrAutomation("prGroupName", e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rp-daily-model-runs-limit">
            {t.dailyModelRunsLimit}
          </Label>
          <Input
            id="rp-daily-model-runs-limit"
            type="number"
            min={1}
            max={500}
            value={config.prAutomation.dailyModelRunsLimit}
            onChange={(e) =>
              changePrAutomation("dailyModelRunsLimit", Number(e.target.value))
            }
          />
        </div>
        <div>
          <Label htmlFor="rp-author-reminder-hours">
            {t.authorReminderHours}
          </Label>
          <Input
            id="rp-author-reminder-hours"
            type="number"
            min={1}
            max={336}
            value={config.prAutomation.authorReminderHours}
            onChange={(e) =>
              changePrAutomation("authorReminderHours", Number(e.target.value))
            }
          />
        </div>
        <div>
          <Label htmlFor="rp-author-takeover-hours">
            {t.authorTakeoverHours}
          </Label>
          <Input
            id="rp-author-takeover-hours"
            type="number"
            min={1}
            max={720}
            value={config.prAutomation.authorTakeoverHours}
            onChange={(e) =>
              changePrAutomation("authorTakeoverHours", Number(e.target.value))
            }
          />
        </div>
        <div>
          <Label htmlFor="rp-max-review-rounds">{t.maxReviewRounds}</Label>
          <Input
            id="rp-max-review-rounds"
            type="number"
            min={1}
            max={20}
            value={config.prAutomation.maxReviewRounds}
            onChange={(e) =>
              changePrAutomation("maxReviewRounds", Number(e.target.value))
            }
          />
        </div>
        <div>
          <Label htmlFor="rp-max-takeover-rounds">{t.maxTakeoverRounds}</Label>
          <Input
            id="rp-max-takeover-rounds"
            type="number"
            min={1}
            max={10}
            value={config.prAutomation.maxTakeoverRounds}
            onChange={(e) =>
              changePrAutomation("maxTakeoverRounds", Number(e.target.value))
            }
          />
        </div>
        <div>
          <Label htmlFor="rp-trusted-authors">{t.trustedAuthors}</Label>
          <Textarea
            id="rp-trusted-authors"
            value={trustedAuthors}
            onChange={(e) => setTrustedAuthors(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rp-protected-paths">{t.protectedPaths}</Label>
          <Textarea
            id="rp-protected-paths"
            value={protectedPaths}
            onChange={(e) => setProtectedPaths(e.target.value)}
          />
        </div>
        <div>
          <Label htmlFor="rp-prompt">{t.prompt}</Label>
          <Textarea
            id="rp-prompt"
            className="min-h-64"
            value={config.prompt}
            onChange={(e) => change("prompt", e.target.value)}
          />
        </div>
        <p className="text-xs text-muted-foreground">{t.tokenHint}</p>
        <h3 className="text-sm font-medium">{t.routes}</h3>
        {routeData.error && (
          <p role="alert">{errorText(new Error(routeData.error), t)}</p>
        )}
        {routeData.routes.map((route) => (
          <RepositorySection
            key={route.repo}
            repo={route.repo}
            route={route}
            sections={routeData.sections}
            reload={routeData.reload}
            prGroupName={config.prAutomation.prGroupName}
          />
        ))}
        <div className="rp-actions">
          <Button disabled={busy} onClick={() => void save()}>
            {t.save}
          </Button>
          <Button
            disabled={busy}
            variant="outline"
            onClick={() => void save(true)}
          >
            {t.scan}
          </Button>
        </div>
      </div>
    </section>
  );
}
function Page() {
  const { rpc, data, error, setError, reload } = usePulse();
  const [busy, setBusy] = useState(false),
    [settings, setSettings] = useState(false),
    [config, setConfig] = useState<Config | null>(null),
    [filter, setFilter] = useState<"active" | "all" | "bots">("active"),
    [dry, setDry] = useState(false),
    [preview, setPreview] = useState("");
  const t = useStrings();
  const navigate = useBbNavigate();
  const routeData = useRoutes();
  useEffect(() => {
    rpc.call("config").then(setConfig, (e) => setError(errorText(e, t)));
  }, [rpc, t, setError]);
  async function action(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      reload();
    } catch (e) {
      setError(errorText(e, t));
    } finally {
      setBusy(false);
    }
  }
  const visible = (data?.items ?? []).filter(
    (i) =>
      filter === "all" ||
      (filter === "bots"
        ? i.kind !== "ci" && (i.bot || isBot(i.author))
        : actionable(i) || (!i.ignored && !i.closed && activePhase(i.status))),
  );
  const failedReleasesByRepo = new Map<
    string,
    { step: string; error: string }
  >();
  for (const item of data?.items ?? []) {
    if (
      item.kind === "pr" &&
      item.sourceRepo !== "get-bb/marketplace" &&
      item.status !== "done" &&
      item.releaseFailedStep &&
      (!item.mergeCommitSha || item.releasedMergeSha !== item.mergeCommitSha) &&
      !failedReleasesByRepo.has(item.repo)
    ) {
      failedReleasesByRepo.set(item.repo, {
        step: item.releaseFailedStep,
        error: item.releaseFailedError ?? "",
      });
    }
  }
  const repos = [
    ...new Set([
      ...visible.map((i) => i.repo),
      ...(filter !== "bots" ? [...failedReleasesByRepo.keys()] : []),
    ]),
  ];
  return (
    <div
      data-rp-content
      translate="no"
      className="h-full min-h-0 overflow-y-auto"
    >
      <div className="mx-auto w-full max-w-5xl p-4 space-y-5">
        <div className="rp-strip flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-medium">{t.title}</h1>
          <span className="rp-pill rp-pill-warning">
            {data?.count ?? "…"} {t.attention}
          </span>
          {data?.modelBudget && (
            <span
              data-testid="daily-budget-status"
              className={`rp-pill font-mono ${data.modelBudget.paused ? "rp-pill-warning" : "rp-pill-neutral"}`}
            >
              {t.dailyBudgetStatus
                .replace("{used}", String(data.modelBudget.used))
                .replace("{limit}", String(data.modelBudget.effectiveLimit))}
            </span>
          )}
          <div className="rp-actions ml-auto">
            <Button
              className="rp-accent"
              disabled={busy || dry}
              onClick={() =>
                void action(async () => {
                  const result = await rpc.call("batch");
                  if (result.errors.length)
                    throw Error(result.errors.join("\n"));
                })
              }
            >
              {t.batch}
            </Button>
            <Button
              variant="outline"
              className="rp-raised"
              disabled={busy}
              onClick={() => void action(() => rpc.call("refresh"))}
            >
              {t.refresh}
            </Button>
            <Button variant="ghost" onClick={() => setSettings((v) => !v)}>
              {t.settings}
            </Button>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {data?.authenticated ? t.auth : t.anonymous}
          {data?.lastCheck
            ? ` · ${t.last}: ${new Date(data.lastCheck).toLocaleString(t === strings() && detectLocale() === "ru" ? "ru-RU" : "en-US")}`
            : ""}
          {data?.remaining != null
            ? ` · ${t.remaining}: ${data.remaining.toLocaleString(detectLocale() === "ru" ? "ru-RU" : "en-US")}${data.limits?.core?.limit != null ? " " + t.hourlyBudget.replace("{limit}", data.limits.core.limit.toLocaleString(detectLocale() === "ru" ? "ru-RU" : "en-US")) : ""}`
            : ""}
        </p>
        {data?.limits?.search?.remaining === 0 &&
          (data.limits.search.reset ?? 0) > Date.now() && (
            <p className="text-xs text-muted-foreground">
              {t.searchExhausted.replace(
                "{time}",
                new Date(data.limits.search.reset!).toLocaleTimeString(
                  detectLocale() === "ru" ? "ru-RU" : "en-US",
                ),
              )}
            </p>
          )}
        <p className="text-xs text-muted-foreground" data-testid="next-check">
          {data?.nextCheck
            ? `${t.nextCheck}: ${new Date(data.nextCheck).toLocaleString(detectLocale() === "ru" ? "ru-RU" : "en-US", { timeZone: data.timeZone ?? "Europe/Madrid" })} · ${data.timeZone ?? "Europe/Madrid"}`
            : t.scheduleDisabled}
        </p>
        {data?.modelBudget?.paused && (
          <div
            role="alert"
            data-testid="daily-budget-banner"
            className="rp-card p-3 flex flex-wrap items-center justify-between gap-3"
          >
            <span className="rp-pill rp-pill-warning">
              {t.budgetReachedHint
                .replace("{used}", String(data.modelBudget.used))
                .replace("{limit}", String(data.modelBudget.effectiveLimit))}
            </span>
            <Button
              size="sm"
              variant="outline"
              disabled={busy}
              onClick={() =>
                void action(async () => {
                  const resumed = await rpc.call("resume_daily_budget", null);
                  toast.success(
                    t.budgetResumed.replace(
                      "{limit}",
                      String(resumed.effectiveLimit),
                    ),
                  );
                })
              }
            >
              {t.resumeDailyBudget}
            </Button>
          </div>
        )}
        {config && (!config.hostId || !config.projectId) && (
          <p className="rp-pill rp-pill-warning">{t.unconfigured}</p>
        )}
        {routeData.error && (
          <p role="alert" className="rp-pill rp-pill-warning">
            {errorText(new Error(routeData.error), t)}
          </p>
        )}
        {error && (
          <p
            role="alert"
            className="rp-pill rp-pill-danger whitespace-pre-wrap"
          >
            {error}
          </p>
        )}
        {!!data?.errors.length && (
          <details className="rp-card p-3 text-xs">
            <summary>
              {t.errors} ({data.errors.length})
            </summary>
            <pre className="whitespace-pre-wrap">
              {data.errors.map((e) => errorText(new Error(e), t)).join("\n")}
            </pre>
          </details>
        )}
        <div className="flex flex-wrap gap-3 items-center">
          <div className="rp-seg">
            <Button
              variant="ghost"
              className="rp-seg-item"
              aria-pressed={filter === "active"}
              onClick={() => setFilter("active")}
            >
              {t.active}
            </Button>
            <Button
              variant="ghost"
              className="rp-seg-item"
              aria-pressed={filter === "all"}
              onClick={() => setFilter("all")}
            >
              {t.all}
            </Button>
            <Button
              variant="ghost"
              className="rp-seg-item"
              aria-pressed={filter === "bots"}
              onClick={() => setFilter("bots")}
            >
              {t.bots}
            </Button>
          </div>
          <div className="flex items-center gap-2">
            <Switch id="rp-dry" checked={dry} onCheckedChange={setDry} />
            <Label htmlFor="rp-dry">{t.dryMode}</Label>
          </div>
        </div>
        <p className="text-xs text-muted-foreground">
          {config?.prAutomation.enabled ? t.autoModeHint : t.analysisHint}
        </p>
        {data === null ? (
          <Skeleton className="h-32 w-full" />
        ) : repos.length === 0 ? (
          <p className="rp-card p-6 text-sm text-muted-foreground">{t.empty}</p>
        ) : (
          repos.map((repo) => {
            const failedRelease = failedReleasesByRepo.get(repo);
            const repoItems = visible.filter((i) => i.repo === repo);
            return (
            <section className="rp-panel" key={repo}>
              <div className="rp-panel-head flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-medium rp-title">{repo}</h2>
                {failedRelease && (
                  <div
                    role="alert"
                    data-testid={`release-failed-${repo}`}
                    className="flex flex-wrap items-center gap-2"
                  >
                    <span className="rp-pill rp-pill-danger">
                      {t.releaseFailed
                        .replace("{step}", failedRelease.step)
                        .replace("{error}", failedRelease.error)}
                    </span>
                    <Button
                      size="sm"
                      variant="outline"
                      disabled={busy}
                      onClick={() =>
                        void action(async () => {
                          const res = await rpc.call("retry_release", { repo });
                          if (
                            res.status === "released" ||
                            res.status === "already_released"
                          ) {
                            toast.success(
                              t.releaseRetried.replace(
                                "{version}",
                                res.version ?? "",
                              ),
                            );
                          } else if (res.status === "failed") {
                            toast.error(
                              t.releaseFailed
                                .replace("{step}", res.step ?? "")
                                .replace("{error}", res.error ?? ""),
                            );
                          }
                        })
                      }
                    >
                      {t.retryRelease}
                    </Button>
                  </div>
                )}
              </div>
              <RepositorySection
                repo={repo}
                route={routeData.routes.find((r) => r.repo === repo)}
                sections={routeData.sections}
                reload={routeData.reload}
                prGroupName={config?.prAutomation.prGroupName ?? "PR"}
              />
              {repoItems.length > 0 && (
              <div className="rp-panel-body overflow-x-auto rp-items">
                <Table>
                  <TableBody>
                    {repoItems.map((item) => (
                        <TableRow key={item.id}>
                          <TableCell className="min-w-48 max-w-xl whitespace-normal">
                            <div className="flex flex-wrap items-center gap-1.5 mb-1 min-w-0">
                              <span className="rp-pill rp-pill-neutral">
                                {t[kindKeys[item.kind]]}
                              </span>
                              <span
                                className={`rp-pill ${["marketplace_waiting", "maintainer_waiting"].includes(item.status) || item.ignored ? "rp-pill-neutral" : item.status === "done" ? "rp-pill-success" : activePhase(item.status) ? "rp-pill-info" : "rp-pill-warning"}`}
                              >
                                {item.reason === "checksFailed" &&
                                ["new", "waiting"].includes(item.status)
                                  ? t.checksFailed
                                  : statusLabel(item, t)}
                              </span>
                              {item.kind === "pr" &&
                                !item.closed &&
                                isPrConflicted(item) && (
                                  <span className="rp-pill rp-pill-danger">
                                    {t.prMergeConflict}
                                  </span>
                                )}
                              {item.kind === "pr" && item.prChecksState && (
                                <span
                                  className={`rp-pill ${prCheckPills[item.prChecksState].className}`}
                                >
                                  {t[prCheckPills[item.prChecksState].key]}
                                </span>
                              )}
                              {item.kind === "pr" &&
                                item.checksAwaitingApproval && (
                                  <span className="rp-pill rp-pill-warning">
                                    {t.prChecksAwaitingApproval}
                                  </span>
                                )}
                              {item.kind === "pr" && item.reviewVerdict && (
                                <span
                                  className={`rp-pill ${reviewVerdictPills[item.reviewVerdict].className}`}
                                >
                                  {t[reviewVerdictPills[item.reviewVerdict].key]}
                                </span>
                              )}
                              {item.kind === "pr" &&
                                item.reviewFindings &&
                                item.reviewFindings.length > 0 && (() => {
                                  const openCount = item.reviewFindings.filter(
                                    (finding) => finding.status === "open",
                                  ).length;
                                  const resolvedCount =
                                    item.reviewFindings.length - openCount;
                                  return openCount > 0 ? (
                                    <span className="rp-pill rp-pill-warning">
                                      {t.openFindingsCount.replace(
                                        "{count}",
                                        String(openCount),
                                      )}
                                    </span>
                                  ) : (
                                    <span className="rp-pill rp-pill-success">
                                      {t.allFindingsResolved.replace(
                                        "{count}",
                                        String(resolvedCount),
                                      )}
                                    </span>
                                  );
                                })()}
                            </div>
                            {item.ignored && (
                              <span className="rp-pill rp-pill-muted">
                                {t.notWatching}
                              </span>
                            )}
                            <p className="rp-title font-medium">{item.title}</p>
                            <p className="text-xs text-muted-foreground">
                              @{item.author} · #{item.number} ·{" "}
                              {new Date(item.updated).toLocaleString(
                                detectLocale() === "ru" ? "ru-RU" : "en-US",
                              )}
                            </p>
                            <UrlLink
                              href={item.url}
                              className="text-xs underline"
                            >
                              {t.open}
                            </UrlLink>
                          </TableCell>
                          <TableCell>
                            <div className="rp-actions">
                              {item.kind === "pr" &&
                                !item.closed &&
                                item.status === "awaiting_decision" &&
                                item.reviewVerdict === "approve_auto" &&
                                item.headSha &&
                                (item.riskReasons ?? []).some((r) =>
                                  r.startsWith("protectedPath:"),
                                ) && (
                                  <Button
                                    size="sm"
                                    className="rp-accent"
                                    disabled={busy || item.ignored}
                                    onClick={() =>
                                      void action(async () => {
                                        await rpc.call(
                                          "approve_protected_merge",
                                          {
                                            id: item.id,
                                            headSha: item.headSha!,
                                          },
                                        );
                                        toast.success(t.protectedMergeApproved);
                                      })
                                    }
                                  >
                                    {t.approveProtectedMerge}
                                  </Button>
                                )}
                              {(item.status === "awaiting_decision" ||
                                (item.kind === "pr" &&
                                  (item.status === "waiting" ||
                                    item.status === "new") &&
                                  item.reviewVerdict === "request_changes")) &&
                              item.threadId ? (
                                <>
                                  {(["implement", "reject"] as const).map(
                                    (decision) => (
                                      <Button
                                        key={decision}
                                        size="sm"
                                        variant={
                                          decision === "implement"
                                            ? "outline"
                                            : "ghost"
                                        }
                                        disabled={busy || item.ignored}
                                        onClick={() =>
                                          void action(async () => {
                                            const result = await rpc.call(
                                              "decide",
                                              {
                                                id: item.id,
                                                decision,
                                                note: "",
                                              },
                                            );
                                            navigate.toThread(result.threadId);
                                          })
                                        }
                                      >
                                        {t[decision]}
                                      </Button>
                                    ),
                                  )}
                                </>
                              ) : (
                                <Button
                                  size="sm"
                                  variant="outline"
                                  disabled={
                                    busy ||
                                    item.ignored ||
                                    item.reason === "maintainerLabel" ||
                                    routeData.routes.find(
                                      (r) => r.repo === repo,
                                    )?.status !== "ready" ||
                                    [
                                      "running",
                                      "analysis",
                                      "implementing",
                                      "rejected",
                                      "done",
                                      "muted",
                                      "maintainer_waiting",
                                    ].includes(item.status)
                                  }
                                  onClick={() =>
                                    void action(async () => {
                                      const result = await rpc.call("run", {
                                        id: item.id,
                                        dryRun: dry,
                                        automatic: false,
                                      });
                                      if (dry) {
                                        setPreview(result.prompt);
                                        toast.success(t.previewReady);
                                      } else if (result.threadId)
                                        navigate.toThread(result.threadId);
                                    })
                                  }
                                >
                                  {t.run}
                                </Button>
                              )}
                              {item.threadId && (
                                <Button
                                  size="sm"
                                  variant="ghost"
                                  onClick={() =>
                                    navigate.toThread(item.threadId!)
                                  }
                                >
                                  {t.thread}
                                </Button>
                              )}
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy || activePhase(item.status)}
                                onClick={() =>
                                  void action(() =>
                                    rpc.call("mark", {
                                      id: item.id,
                                      status:
                                        item.status === "done" ? "new" : "done",
                                    }),
                                  )
                                }
                              >
                                {item.status === "done" ? t.restore : t.done}
                              </Button>
                              <Button
                                size="sm"
                                variant="ghost"
                                disabled={busy || activePhase(item.status)}
                                onClick={() =>
                                  void action(() =>
                                    rpc.call("mark", {
                                      id: item.id,
                                      status:
                                        item.status === "muted"
                                          ? "new"
                                          : "muted",
                                    }),
                                  )
                                }
                              >
                                {item.status === "muted" ? t.restore : t.mute}
                              </Button>
                            </div>
                          </TableCell>
                        </TableRow>
                      ))}
                  </TableBody>
                </Table>
              </div>
              )}
            </section>
            );
          })
        )}
        {preview && (
          <details open className="rp-card p-4">
            <summary>{t.preview}</summary>
            <pre className="text-xs whitespace-pre-wrap break-words">
              {preview}
            </pre>
          </details>
        )}
        {settings && config && (
          <Settings initial={config} onSaved={setConfig} />
        )}
      </div>
    </div>
  );
}
export default definePluginApp((app) => {
  app.contentScripts.register({ id: "locale", mount: mountChromeLocalization });
  app.slots.navPanel({
    id: "pulse",
    title: strings().title,
    icon: "repo-pulse/pulse",
    path: "pulse",
    component: Page,
    headerContent: Count,
  });
  app.slots.experimental_appOverlay({
    id: "notifications",
    component: Notifications,
  });
});
