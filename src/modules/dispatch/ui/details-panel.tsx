import { useState } from "react";
import { UrlLink, useBbNavigate, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../../contracts/rpc";
import {
  actionable,
  isBot,
  isPrConflicted,
  type Item,
  type RateLimits,
} from "../../activity/index";
import { activePhase } from "../../review/index";
import type { Config } from "../../settings/index";
import {
  RepositorySection,
  useRoutes,
} from "../../placement/ui/repository-sections";
import { errorText, type Locale, type en } from "../../../shared/i18n";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { Table, TableBody, TableCell, TableRow } from "@/components/ui/table";

export type ModelBudget = {
  date: string;
  used: number;
  limit: number;
  effectiveLimit: number;
  paused: boolean;
};

export type Snapshot = {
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
  pluginNames?: Record<string, string>;
};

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

type DetailsPanelProps = {
  data: Snapshot | null;
  config: Config | null;
  routeData: ReturnType<typeof useRoutes>;
  busy: boolean;
  dry: boolean;
  setDry: (value: boolean) => void;
  preview: string;
  setPreview: (value: string) => void;
  action: (fn: () => Promise<unknown>) => Promise<void>;
  rpc: ReturnType<typeof useRpc<typeof rpcContract>>;
  navigate: ReturnType<typeof useBbNavigate>;
  t: typeof en;
  locale: Locale;
};

export function DetailsPanel({
  data,
  config,
  routeData,
  busy,
  dry,
  setDry,
  preview,
  setPreview,
  action,
  rpc,
  navigate,
  t,
  locale,
}: DetailsPanelProps) {
  const [filter, setFilter] = useState<"active" | "all" | "bots">("active");
  const dateLocale = locale === "ru" ? "ru-RU" : "en-US";

  const visible = (data?.items ?? []).filter(
    (item) =>
      filter === "all" ||
      (filter === "bots"
        ? item.kind !== "ci" && (item.bot || isBot(item.author))
        : actionable(item) ||
          (!item.ignored && !item.closed && activePhase(item.status))),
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
      ...visible.map((item) => item.repo),
      ...(filter !== "bots" ? [...failedReleasesByRepo.keys()] : []),
    ]),
  ];

  return (
    <section
      data-testid="details-panel"
      className="space-y-4 pt-2 border-t border-border"
    >
      <div className="rp-strip flex flex-wrap items-center gap-3">
        <h2 className="text-sm font-medium">{t.ownerDetailsHeading}</h2>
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
            size="sm"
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
            size="sm"
            className="rp-raised"
            disabled={busy}
            onClick={() => void action(() => rpc.call("refresh"))}
          >
            {t.refresh}
          </Button>
        </div>
      </div>

      <div className="space-y-1 text-xs text-muted-foreground">
        <p>
          {data?.authenticated ? t.auth : t.anonymous}
          {data?.lastCheck
            ? ` · ${t.last}: ${new Date(data.lastCheck).toLocaleString(dateLocale)}`
            : ""}
          {data?.remaining != null
            ? ` · ${t.remaining}: ${data.remaining.toLocaleString(dateLocale)}${data.limits?.core?.limit != null ? " " + t.hourlyBudget.replace("{limit}", data.limits.core.limit.toLocaleString(dateLocale)) : ""}`
            : ""}
        </p>
        {data?.limits?.search?.remaining === 0 &&
          (data.limits.search.reset ?? 0) > Date.now() && (
            <p>
              {t.searchExhausted.replace(
                "{time}",
                new Date(data.limits.search.reset!).toLocaleTimeString(
                  dateLocale,
                ),
              )}
            </p>
          )}
        <p data-testid="next-check">
          {data?.nextCheck
            ? `${t.nextCheck}: ${new Date(data.nextCheck).toLocaleString(dateLocale, { timeZone: data.timeZone ?? "Europe/Madrid" })} · ${data.timeZone ?? "Europe/Madrid"}`
            : t.scheduleDisabled}
        </p>
      </div>

      {routeData.error && (
        <p role="alert" className="rp-pill rp-pill-warning">
          {errorText(new Error(routeData.error), t)}
        </p>
      )}

      {!!data?.errors.length && (
        <details className="rp-card p-3 text-xs">
          <summary>
            {t.errors} ({data.errors.length})
          </summary>
          <pre className="whitespace-pre-wrap">
            {data.errors.map((err) => errorText(new Error(err), t)).join("\n")}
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
          const repoItems = visible.filter((item) => item.repo === repo);
          return (
            <section className="rp-panel" key={repo}>
              <div className="rp-panel-head flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-medium rp-title">{repo}</h3>
                {failedRelease && (
                  <div
                    role="alert"
                    data-testid={`details-release-failed-${repo}`}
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
                                item.reviewFindings.length > 0 &&
                                (() => {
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
                                dateLocale,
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
                                            if (result.threadId) {
                                              navigate.toThread(
                                                result.threadId,
                                              );
                                            }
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
    </section>
  );
}
