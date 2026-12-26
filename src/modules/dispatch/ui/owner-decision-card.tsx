import { useState } from "react";
import { UrlLink } from "@get-bb/plugin-sdk/app";
import type { Item } from "../../activity/index";
import {
  describeProtectedPathsRisk,
  isQualityOwnerSummary,
} from "../../review/index";
import type { Locale, en } from "../../../shared/i18n";
import { Button } from "@/components/ui/button";

export function friendlyPluginName(
  repo: string,
  pluginNames?: Record<string, string>,
): string {
  if (pluginNames) {
    if (pluginNames[repo]) return pluginNames[repo];
    const lower = repo.toLowerCase();
    for (const [key, value] of Object.entries(pluginNames)) {
      if (key.toLowerCase() === lower && value) return value;
    }
  }
  const slug = (repo.split("/")[1] ?? repo)
    .replace(/^bb-plugin-/i, "")
    .replace(/^bb-/i, "");
  return slug
    .split(/[-_]+/)
    .filter(Boolean)
    .map((word) => word[0].toUpperCase() + word.slice(1))
    .join(" ");
}

type OwnerDecisionCardProps = {
  item: Item;
  pluginName: string;
  locale: Locale;
  t: typeof en;
  busy: boolean;
  onAccept: (item: Item) => void;
  onReject: (item: Item) => void;
  onOpenThread: (threadId: string) => void;
};

export function OwnerDecisionCard({
  item,
  pluginName,
  locale,
  t,
  busy,
  onAccept,
  onReject,
  onOpenThread,
}: OwnerDecisionCardProps) {
  const [expanded, setExpanded] = useState(false);

  const summary = isQualityOwnerSummary(item.ownerSummary)
    ? item.ownerSummary
    : undefined;
  const whatChanges = summary
    ? locale === "ru"
      ? summary.whatChangesRu
      : (summary.whatChangesEn ?? summary.whatChangesRu)
    : t.ownerSummaryMissing;

  const protectedFiles = (item.riskReasons ?? [])
    .filter((reason) => reason.startsWith("protectedPath:"))
    .map((reason) => reason.slice("protectedPath:".length));
  const protectedRisk =
    protectedFiles.length > 0
      ? describeProtectedPathsRisk(protectedFiles, locale)
      : "";

  const summaryWhyAsk = summary
    ? locale === "ru"
      ? summary.whyAskRu
      : (summary.whyAskEn ?? summary.whyAskRu)
    : "";

  const whyAsk = summaryWhyAsk
    ? summaryWhyAsk
    : protectedRisk || t.ownerDefaultWhyAsk;
  const extraProtectedRisk =
    summaryWhyAsk && protectedRisk && protectedRisk !== summaryWhyAsk
      ? protectedRisk
      : "";

  const recommendation = summary?.recommendation;
  const recommendationReason = summary
    ? locale === "ru"
      ? summary.recommendationReasonRu
      : (summary.recommendationReasonEn ?? summary.recommendationReasonRu)
    : "";

  const recommendReject = recommendation === "reject";

  return (
    <article
      className="rp-panel rp-decision-card"
      data-testid={`owner-card-${item.id}`}
    >
      <div className="rp-panel-head flex flex-wrap items-baseline justify-between gap-2">
        <h2 className="text-base font-medium rp-title">{pluginName}</h2>
        <span className="text-xs text-muted-foreground">
          {t.ownerProposedBy.replace("{author}", item.author)}
        </span>
      </div>

      <div className="rp-panel-body space-y-4">
        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {t.ownerWhatChanges}
          </p>
          <p className="text-sm rp-title">{whatChanges}</p>
        </div>

        <div className="space-y-1">
          <p className="text-xs font-medium text-muted-foreground">
            {t.ownerWhyAsk}
          </p>
          <p className="text-sm rp-title">{whyAsk}</p>
          {extraProtectedRisk && (
            <p className="text-sm rp-title">{extraProtectedRisk}</p>
          )}
        </div>

        {summary && recommendation && (
          <div className="rp-advice-box space-y-1.5">
            <span
              className={`rp-pill ${recommendation === "accept" ? "rp-pill-success" : "rp-pill-warning"}`}
            >
              {recommendation === "accept"
                ? t.ownerAdviceAccept
                : t.ownerAdviceReject}
            </span>
            {recommendationReason && (
              <p className="text-sm rp-title">{recommendationReason}</p>
            )}
          </div>
        )}

        <div className="rp-decision-actions flex flex-wrap items-center gap-2 pt-1">
          <Button
            className={recommendReject ? "rp-raised" : "rp-accent"}
            variant={recommendReject ? "outline" : "default"}
            disabled={busy || item.ignored}
            onClick={() => onAccept(item)}
          >
            {t.ownerAccept}
          </Button>
          <Button
            className={recommendReject ? "rp-accent" : "rp-raised"}
            variant={recommendReject ? "default" : "outline"}
            disabled={busy || item.ignored}
            onClick={() => onReject(item)}
          >
            {t.ownerReject}
          </Button>

          <details open={expanded} className="rp-card-details">
            <summary
              className="rp-details-summary"
              onClick={(event) => {
                event.preventDefault();
                setExpanded((current) => !current);
              }}
            >
              {expanded ? t.ownerHideDetails : t.ownerDetails}
            </summary>
            {expanded && (
              <div className="mt-3 rounded-lg border border-border bg-muted/30 p-3 space-y-2 text-xs">
                <p className="font-medium text-muted-foreground">
                  {t.ownerTechDetails}
                </p>
                <p className="rp-title font-medium">{item.title}</p>
                <p className="text-muted-foreground font-mono rp-title">
                  {item.repo} · #{item.number}
                  {item.headSha ? ` · ${item.headSha.slice(0, 7)}` : ""}
                </p>
                <div className="flex flex-wrap items-center gap-3 pt-1">
                  <UrlLink href={item.url} className="underline">
                    {t.open}
                  </UrlLink>
                  {item.threadId && (
                    <Button
                      size="sm"
                      variant="ghost"
                      className="h-auto px-2 py-1 text-xs"
                      onClick={() => onOpenThread(item.threadId!)}
                    >
                      {t.ownerOpenChat}
                    </Button>
                  )}
                </div>
              </div>
            )}
          </details>
        </div>
      </div>
    </article>
  );
}
