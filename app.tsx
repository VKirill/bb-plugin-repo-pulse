import { useCallback, useEffect, useState } from "react";
import {
  definePluginApp,
  useBbNavigate,
  useRealtime,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "./src/contracts/rpc";
import {
  isAutomatedInProgress,
  needsOwnerDecision,
  type Item,
} from "./src/modules/activity/index";
import type { Config } from "./src/modules/settings/index";
import { useRoutes } from "./src/modules/placement/ui/repository-sections";
import {
  OwnerDecisionCard,
  friendlyPluginName,
} from "./src/modules/dispatch/ui/owner-decision-card";
import { RejectDialog } from "./src/modules/dispatch/ui/reject-dialog";
import {
  DetailsPanel,
  type Snapshot,
} from "./src/modules/dispatch/ui/details-panel";
import { SettingsPanel } from "./src/modules/dispatch/ui/settings-panel";
import {
  errorText,
  mountChromeLocalization,
  ru,
  strings,
  useStrings,
  type Locale,
  type en,
} from "./src/shared/i18n";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import "./app.css";

const RECENT_WINDOW_MS = 24 * 60 * 60 * 1000;

function usePulse() {
  const rpc = useRpc<typeof rpcContract>();
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState("");
  const t = useStrings();
  const reload = useCallback(() => {
    rpc.call("list").then(setData, (err) => setError(errorText(err, t)));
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
      aria-label={t.ownerPendingCount}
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

function formatAutoSummary(count: number, locale: Locale, t: typeof en): string {
  if (count <= 0) return t.ownerAutoSummaryZero;
  if (locale === "en") {
    return count === 1
      ? t.ownerAutoSummaryOne
      : t.ownerAutoSummaryMany.replace("{count}", String(count));
  }
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (count === 1) return t.ownerAutoSummaryOne;
  if (mod10 === 1 && mod100 !== 11) {
    return t.ownerAutoSummaryOne.replace("1", String(count));
  }
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) {
    return t.ownerAutoSummaryFew.replace("{count}", String(count));
  }
  return t.ownerAutoSummaryMany.replace("{count}", String(count));
}

function isWithinRecentWindow(iso: string): boolean {
  const parsed = Date.parse(iso);
  if (!Number.isFinite(parsed)) return false;
  return Date.now() - parsed <= RECENT_WINDOW_MS;
}

function recentStatusInfo(
  item: Item,
  t: typeof en,
): { label: string; pillClass: string } {
  if (item.status === "rejected") {
    return { label: t.ownerStatusRejectedSent, pillClass: "rp-pill-neutral" };
  }
  if (item.status === "done" && item.releasedVersion) {
    return {
      label: t.ownerStatusReleased.replace("{version}", item.releasedVersion),
      pillClass: "rp-pill-success",
    };
  }
  if (item.status === "done") {
    return { label: t.ownerStatusDone, pillClass: "rp-pill-success" };
  }
  if (item.releaseFailedStep) {
    return { label: t.ownerStatusReleaseFailed, pillClass: "rp-pill-danger" };
  }
  if (
    item.closed &&
    item.mergedAt &&
    item.releasedMergeSha !== item.mergeCommitSha
  ) {
    return { label: t.ownerStatusReleasing, pillClass: "rp-pill-info" };
  }
  if (item.status === "implementing") {
    return { label: t.ownerStatusFixing, pillClass: "rp-pill-info" };
  }
  return { label: t.ownerStatusAcceptedChecking, pillClass: "rp-pill-info" };
}

function Page() {
  const { rpc, data, error, setError, reload } = usePulse();
  const [busy, setBusy] = useState(false);
  const [settings, setSettings] = useState(false);
  const [showDetails, setShowDetails] = useState(false);
  const [config, setConfig] = useState<Config | null>(null);
  const [dry, setDry] = useState(false);
  const [preview, setPreview] = useState("");
  const [rejectTarget, setRejectTarget] = useState<Item | null>(null);
  const [rejectSubmitting, setRejectSubmitting] = useState(false);
  const [rejectError, setRejectError] = useState("");

  const t = useStrings();
  const locale: Locale = t === ru ? "ru" : "en";
  const navigate = useBbNavigate();
  const routeData = useRoutes();

  useEffect(() => {
    rpc.call("config").then(setConfig, (err) => setError(errorText(err, t)));
  }, [rpc, t, setError]);

  async function action(fn: () => Promise<unknown>) {
    setBusy(true);
    setError("");
    try {
      await fn();
      reload();
    } catch (err) {
      setError(errorText(err, t));
    } finally {
      setBusy(false);
    }
  }

  async function handleAccept(item: Item) {
    await action(async () => {
      const result = await rpc.call("decide", {
        id: item.id,
        decision: "implement",
        note: "",
        ...(item.headSha ? { headSha: item.headSha } : {}),
      });
      if (result.action === "thread_continued" && result.threadId) {
        navigate.toThread(result.threadId);
      }
    });
  }

  async function handleRejectSubmit(item: Item, reason: string) {
    setRejectSubmitting(true);
    setRejectError("");
    try {
      await rpc.call("decide", {
        id: item.id,
        decision: "reject",
        note: reason,
        ...(item.headSha ? { headSha: item.headSha } : {}),
      });
      setRejectTarget(null);
      reload();
    } catch (err) {
      setRejectError(errorText(err, t));
    } finally {
      setRejectSubmitting(false);
    }
  }

  const allItems = data?.items ?? [];
  const ownerItems = allItems.filter(needsOwnerDecision);
  const autoCount = allItems.filter(isAutomatedInProgress).length;

  const isActedInProgress = (item: Item) =>
    !item.closed ||
    (item.kind === "pr" &&
      Boolean(item.mergedAt) &&
      Boolean(item.mergeCommitSha) &&
      item.releasedMergeSha !== item.mergeCommitSha &&
      item.status !== "done" &&
      item.status !== "rejected");

  const recentTimestamp = (item: Item) =>
    item.releasedAt ?? item.mergedAt ?? item.ownerActedAt ?? "";

  const recentActed = allItems
    .filter(
      (item) =>
        Boolean(item.ownerActedAt) &&
        !needsOwnerDecision(item) &&
        (isActedInProgress(item) ||
          isWithinRecentWindow(recentTimestamp(item))),
    )
    .sort((a, b) => recentTimestamp(b).localeCompare(recentTimestamp(a)))
    .slice(0, 5);

  const failedReleasesByRepo = new Map<
    string,
    { step: string; error: string }
  >();
  for (const item of allItems) {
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

  return (
    <div
      data-rp-content
      translate="no"
      className="h-full min-h-0 overflow-y-auto"
    >
      <div className="mx-auto w-full max-w-5xl p-4 space-y-5">
        <div className="rp-strip flex flex-wrap items-center gap-3">
          <h1 className="text-xl font-medium">{t.title}</h1>
          {(data?.count ?? 0) > 0 && (
            <span className="rp-pill rp-pill-warning">
              {data!.count} {t.ownerPendingCount}
            </span>
          )}
          <div className="rp-actions ml-auto">
            <Button variant="ghost" onClick={() => setSettings((v) => !v)}>
              {settings ? t.ownerBackToHome : t.settings}
            </Button>
          </div>
        </div>

        {settings ? (
          config ? (
            <SettingsPanel initial={config} onSaved={setConfig} />
          ) : (
            <Skeleton className="h-32 w-full" />
          )
        ) : (
          <>
            {data?.modelBudget?.paused && (
              <div
                role="alert"
                data-testid="daily-budget-banner"
                className="rp-card p-3 flex flex-wrap items-center justify-between gap-3"
              >
                <span className="rp-pill rp-pill-warning">
                  {t.budgetReachedHint
                    .replace("{used}", String(data.modelBudget.used))
                    .replace(
                      "{limit}",
                      String(data.modelBudget.effectiveLimit),
                    )}
                </span>
                <Button
                  size="sm"
                  variant="outline"
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      const resumed = await rpc.call(
                        "resume_daily_budget",
                        null,
                      );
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

            {[...failedReleasesByRepo.entries()].map(([repo, failed]) => (
              <div
                key={repo}
                role="alert"
                data-testid={`release-failed-${repo}`}
                className="rp-card p-3 flex flex-wrap items-center justify-between gap-3"
              >
                <div className="space-y-1 min-w-0">
                  <p className="text-sm font-medium rp-title">
                    {friendlyPluginName(repo, data?.pluginNames)}
                  </p>
                  <span className="rp-pill rp-pill-danger">
                    {t.releaseFailed
                      .replace("{step}", failed.step)
                      .replace("{error}", failed.error)}
                  </span>
                </div>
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
            ))}

            {config && (!config.hostId || !config.projectId) && (
              <p className="rp-pill rp-pill-warning">{t.unconfigured}</p>
            )}

            {error && (
              <p
                role="alert"
                className="rp-pill rp-pill-danger whitespace-pre-wrap"
              >
                {error}
              </p>
            )}

            {data === null ? (
              <Skeleton className="h-32 w-full" />
            ) : ownerItems.length === 0 ? (
              <section
                data-testid="owner-empty-state"
                className="rp-card p-6 text-center space-y-2"
              >
                <h2 className="text-base font-medium">{t.ownerEmptyTitle}</h2>
                <p className="text-sm text-muted-foreground">
                  {formatAutoSummary(autoCount, locale, t)}
                </p>
              </section>
            ) : (
              <div className="space-y-4">
                {ownerItems.map((item) => (
                  <OwnerDecisionCard
                    key={item.id}
                    item={item}
                    pluginName={friendlyPluginName(
                      item.repo,
                      data?.pluginNames,
                    )}
                    locale={locale}
                    t={t}
                    busy={busy}
                    onAccept={(target) => void handleAccept(target)}
                    onReject={(target) => {
                      setRejectError("");
                      setRejectTarget(target);
                    }}
                    onOpenThread={(threadId) => navigate.toThread(threadId)}
                  />
                ))}
              </div>
            )}

            {recentActed.length > 0 && (
              <section
                data-testid="owner-recent-decisions"
                className="rp-panel"
              >
                <h2 className="rp-panel-head text-sm font-medium">
                  {t.ownerRecentHeading}
                </h2>
                <div className="rp-panel-body divide-y divide-border">
                  {recentActed.map((item) => {
                    const status = recentStatusInfo(item, t);
                    return (
                      <div
                        key={item.id}
                        className="py-2.5 first:pt-0 last:pb-0 flex flex-wrap items-center justify-between gap-2"
                      >
                        <div className="min-w-0">
                          <span className="text-sm font-medium rp-title">
                            {friendlyPluginName(item.repo, data?.pluginNames)}
                          </span>
                          <span className="ml-2 text-xs text-muted-foreground">
                            @{item.author}
                          </span>
                        </div>
                        <span className={`rp-pill ${status.pillClass}`}>
                          {status.label}
                        </span>
                      </div>
                    );
                  })}
                </div>
              </section>
            )}

            <div className="pt-1">
              <Button
                variant="ghost"
                size="sm"
                data-testid="toggle-details"
                aria-expanded={showDetails}
                onClick={() => setShowDetails((v) => !v)}
              >
                {showDetails ? t.ownerHideDetails : t.ownerDetails}
              </Button>
            </div>

            {showDetails && (
              <DetailsPanel
                data={data}
                config={config}
                routeData={routeData}
                busy={busy}
                dry={dry}
                setDry={setDry}
                preview={preview}
                setPreview={setPreview}
                action={action}
                rpc={rpc}
                navigate={navigate}
                t={t}
                locale={locale}
              />
            )}

            <RejectDialog
              item={rejectTarget}
              pluginName={
                rejectTarget
                  ? friendlyPluginName(rejectTarget.repo, data?.pluginNames)
                  : ""
              }
              locale={locale}
              t={t}
              submitting={rejectSubmitting}
              error={rejectError}
              onClose={() => {
                setRejectTarget(null);
                setRejectError("");
              }}
              onSubmit={handleRejectSubmit}
            />
          </>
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
