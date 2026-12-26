import { useState } from "react";
import { useBbContext, useRpc } from "@get-bb/plugin-sdk/app";
import { toast } from "sonner";
import type { rpcContract } from "../../../contracts/rpc";
import type { Config } from "../../settings/index";
import {
  RepositorySection,
  useRoutes,
} from "../../placement/ui/repository-sections";
import { errorText, useStrings } from "../../../shared/i18n";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { Textarea } from "@/components/ui/textarea";

type SettingsPanelProps = {
  initial: Config;
  onSaved: (config: Config) => void;
};

type FrequencyOption =
  | "frequent_120"
  | "frequent_custom"
  | "daily"
  | "twice"
  | "off";

export function SettingsPanel({ initial, onSaved }: SettingsPanelProps) {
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

  const isCustomFrequent =
    config.schedule.mode === "frequent" && config.intervalMinutes !== 120;
  const frequencyValue: FrequencyOption =
    config.schedule.mode === "frequent"
      ? isCustomFrequent
        ? "frequent_custom"
        : "frequent_120"
      : config.schedule.mode;

  function handleFrequencyChange(value: FrequencyOption) {
    if (value === "frequent_120") {
      setConfig((current) => ({
        ...current,
        schedule: { ...current.schedule, mode: "frequent" },
        intervalMinutes: 120,
      }));
      return;
    }
    if (value === "frequent_custom") {
      setConfig((current) => ({
        ...current,
        schedule: { ...current.schedule, mode: "frequent" },
      }));
      return;
    }
    setConfig((current) => ({
      ...current,
      schedule: { ...current.schedule, mode: value },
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
    } catch (error) {
      toast.error(errorText(error, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4">
      <section className="rp-panel" data-testid="simple-settings">
        <h2 className="rp-panel-head text-sm font-medium">{t.settings}</h2>
        <div className="rp-panel-body rp-settings">
          <div className="space-y-1.5">
            <div className="flex items-center gap-3">
              <Switch
                className="rp-switch"
                id="rp-simple-auto-work"
                checked={config.prAutomation.enabled}
                onCheckedChange={(value) =>
                  changePrAutomation("enabled", value)
                }
              />
              <Label htmlFor="rp-simple-auto-work">{t.simpleAutoWork}</Label>
            </div>
            <p className="text-xs text-muted-foreground">
              {t.simpleAutoWorkHint}
            </p>
          </div>

          <div className="space-y-1.5">
            <Label htmlFor="rp-simple-frequency">
              {t.simpleCheckFrequency}
            </Label>
            <Select
              value={frequencyValue}
              onValueChange={(value) =>
                handleFrequencyChange(value as FrequencyOption)
              }
            >
              <SelectTrigger id="rp-simple-frequency">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="frequent_120">
                  {t.simpleFreqEvery2Hours}
                </SelectItem>
                {isCustomFrequent && (
                  <SelectItem value="frequent_custom">
                    {t.simpleFreqCustom.replace(
                      "{minutes}",
                      String(config.intervalMinutes),
                    )}
                  </SelectItem>
                )}
                <SelectItem value="daily">{t.scheduleDaily}</SelectItem>
                <SelectItem value="twice">{t.scheduleTwice}</SelectItem>
                <SelectItem value="off">{t.scheduleOff}</SelectItem>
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
                  onChange={(event) =>
                    change("schedule", {
                      ...config.schedule,
                      time: event.target.value,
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
                    onChange={(event) =>
                      change("schedule", {
                        ...config.schedule,
                        secondTime: event.target.value,
                      })
                    }
                  />
                </div>
              )}
            </>
          )}

          <div className="rp-actions">
            <Button
              className="rp-accent"
              disabled={busy}
              onClick={() => void save()}
            >
              {t.save}
            </Button>
          </div>
        </div>
      </section>

      <details className="rp-panel" data-testid="specialist-settings">
        <summary className="rp-panel-head text-sm font-medium cursor-pointer">
          {t.simpleForSpecialists}
        </summary>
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
                onChange={(event) => change(key, event.target.value)}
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
                <Label htmlFor="rp-specialist-time">{t.scheduleTime}</Label>
                <Input
                  id="rp-specialist-time"
                  type="time"
                  value={config.schedule.time}
                  onChange={(event) =>
                    change("schedule", {
                      ...config.schedule,
                      time: event.target.value,
                    })
                  }
                />
              </div>
              {config.schedule.mode === "twice" && (
                <div>
                  <Label htmlFor="rp-specialist-second-time">
                    {t.scheduleSecondTime}
                  </Label>
                  <Input
                    id="rp-specialist-second-time"
                    type="time"
                    value={config.schedule.secondTime}
                    onChange={(event) =>
                      change("schedule", {
                        ...config.schedule,
                        secondTime: event.target.value,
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
                onChange={(event) =>
                  change("schedule", {
                    ...config.schedule,
                    timeZone: event.target.value,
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
                onChange={(event) =>
                  change("intervalMinutes", Number(event.target.value))
                }
              />
            </div>
          )}
          <div>
            <Label htmlFor="rp-repos">{t.repositories}</Label>
            <Textarea
              id="rp-repos"
              value={repos}
              onChange={(event) => setRepos(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="rp-excluded">{t.excludedRepositories}</Label>
            <Textarea
              id="rp-excluded"
              value={excluded}
              onChange={(event) => setExcluded(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="rp-map">{t.checkouts}</Label>
            <Textarea
              id="rp-map"
              value={mapping}
              onChange={(event) => setMapping(event.target.value)}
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
              onChange={(event) =>
                changePrAutomation("prGroupName", event.target.value)
              }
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
              onChange={(event) =>
                changePrAutomation(
                  "dailyModelRunsLimit",
                  Number(event.target.value),
                )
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
              onChange={(event) =>
                changePrAutomation(
                  "authorReminderHours",
                  Number(event.target.value),
                )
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
              onChange={(event) =>
                changePrAutomation(
                  "authorTakeoverHours",
                  Number(event.target.value),
                )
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
              onChange={(event) =>
                changePrAutomation(
                  "maxReviewRounds",
                  Number(event.target.value),
                )
              }
            />
          </div>
          <div>
            <Label htmlFor="rp-max-takeover-rounds">
              {t.maxTakeoverRounds}
            </Label>
            <Input
              id="rp-max-takeover-rounds"
              type="number"
              min={1}
              max={10}
              value={config.prAutomation.maxTakeoverRounds}
              onChange={(event) =>
                changePrAutomation(
                  "maxTakeoverRounds",
                  Number(event.target.value),
                )
              }
            />
          </div>
          <div>
            <Label htmlFor="rp-trusted-authors">{t.trustedAuthors}</Label>
            <Textarea
              id="rp-trusted-authors"
              value={trustedAuthors}
              onChange={(event) => setTrustedAuthors(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="rp-protected-paths">{t.protectedPaths}</Label>
            <Textarea
              id="rp-protected-paths"
              value={protectedPaths}
              onChange={(event) => setProtectedPaths(event.target.value)}
            />
          </div>
          <div>
            <Label htmlFor="rp-prompt">{t.prompt}</Label>
            <Textarea
              id="rp-prompt"
              className="min-h-64"
              value={config.prompt}
              onChange={(event) => change("prompt", event.target.value)}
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
      </details>
    </div>
  );
}
