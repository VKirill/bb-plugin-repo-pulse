import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { rpcContract } from "../../../../contracts/rpc";
import type { ActivityMeta } from "../../../activity/server/index";
import type { PlacementService } from "../../../placement/server/index";
import { ownerDecision } from "../../../review/index";
import { startupDue } from "../../../schedule/index";
import type { Config } from "../../../settings/index";
import type { createSerialQueue } from "../../../../shared/serial-queue";
import type { DispatchService } from "../services/dispatch-service";

type Logger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

export type RegisterDispatchHandlersDependencies = {
  bb: BbPluginApi;
  dispatchService: DispatchService;
  placementService: PlacementService;
  queue: ReturnType<typeof createSerialQueue>;
  getConfig(): Config;
  getScheduledAt(): string | null;
  getMeta(): ActivityMeta;
  logger?: Logger;
};

export function registerDispatchHandlers({
  bb,
  dispatchService,
  placementService,
  queue,
  getConfig,
  getScheduledAt,
  getMeta,
}: RegisterDispatchHandlersDependencies) {
  bb.rpc.register(rpcContract, {
    list: () => queue.run(() => dispatchService.list()),
    refresh: () => queue.run(() => dispatchService.refresh()),
    config: async () => getConfig(),
    save_config: (next) => queue.run(() => dispatchService.saveConfig(next)),
    scan: () => queue.run(() => dispatchService.scan()),
    routes: () => queue.run(() => dispatchService.routes()),
    bind_section: ({ repo, folderId }) =>
      queue.run(() => dispatchService.bindSection(repo, folderId)),
    create_section: ({ repo }) =>
      queue.run(() => dispatchService.createSection(repo)),
    run: (input) =>
      queue.run(() =>
        dispatchService.runUnlocked(input.id, input.dryRun, input.automatic),
      ),
    batch: () => queue.run(() => dispatchService.batchUnlocked()),
    track: ({ repo, number }) =>
      queue.run(() => dispatchService.track(repo, number)),
    decide: ({ id, decision, note, headSha }) =>
      queue.run(() =>
        dispatchService.decideUnlocked(id, decision, note, headSha),
      ),
    mark: ({ id, status }) =>
      queue.run(() => dispatchService.mark(id, status)),
    approve_protected_merge: ({ id, headSha }) =>
      queue.run(() => dispatchService.approveProtectedMerge(id, headSha)),
    resume_daily_budget: () =>
      queue.run(() => dispatchService.resumeDailyBudget()),
    retry_release: ({ repo }) => dispatchService.retryRelease(repo),
  });

  bb.experimental_hooks.on("message.dispatch", async (context) => {
    if (context.experimental_submission?.pluginId === "repo-pulse")
      return { action: "proceed" };
    if (context.initiator !== "user" || context.senderThreadId !== null)
      return { action: "proceed" };
    const decision = ownerDecision(context.input.text);
    if (!decision) return { action: "proceed" };
    const handled = await queue.run(() =>
      dispatchService.applyOwnerDecision(
        context.thread.id,
        decision,
        context.input.text,
      ),
    );
    if (handled) {
      return {
        action: "reject",
        message:
          decision === "implement"
            ? "Repo Pulse приняло решение и передало предложение в безопасный цикл проверки."
            : "Repo Pulse отклонило предложение, отправило ответ автору и закрыло его.",
      };
    }
    return { action: "proceed" };
  });

  bb.events.on("thread.created", (payload) =>
    queue.run(async () => {
      await placementService.placeSubthreadIfTracked(
        payload.thread.id,
        payload.thread.parentThreadId,
      );
    }),
  );

  for (const event of [
    "thread.active",
    "thread.idle",
    "thread.failed",
    "thread.archived",
    "thread.deleted",
    "interaction.pending",
  ] as const)
    bb.events.on(event, (payload) =>
      queue.run(() => dispatchService.handleThreadEvent(event, payload)),
    );

  // SDK cron is server-local and has no timezone option. Its durable minute tick
  // checks our zoned due instant (normal poll, e.g. every 2h) and only polls
  // GitHub between scheduled checks for an in-progress PR with pending checks
  // (at most every 5m for 30m). Zero GitHub requests otherwise.
  bb.background.schedule("poll", "* * * * *", () =>
    queue.run(async () => {
      const config = getConfig();
      if (!config.projectId) return;
      const scheduledAt = getScheduledAt();
      if (scheduledAt && Date.now() >= Date.parse(scheduledAt)) {
        await dispatchService.refresh();
        return;
      }
      if (config.prAutomation.enabled) {
        await dispatchService.pollPendingPrChecks();
      }
    }),
  );

  bb.background.service("startup", {
    async start(signal) {
      try {
        await queue.run(async () => {
          const config = getConfig();
          if (signal.aborted || !config.projectId) return;
          await dispatchService.recoverStaleOwnerAcceptPrs();
          if (
            config.schedule.mode !== "off" &&
            startupDue(getMeta().lastCheck, Date.now())
          ) {
            await dispatchService.refresh(signal);
            return;
          }
          if (config.prAutomation.enabled) {
            dispatchService.resumePendingReleases();
            await dispatchService.resumeRoundLimitParkedPrs();
          }
        });
        if (!signal.aborted && getConfig().projectId) {
          void dispatchService.backfillLegacyOwnerSummaries().catch(() => {});
        }
      } catch (error) {
        if (!signal.aborted) throw error;
      }
    },
  });

  bb.cli.register({
    name: "repo-pulse",
    summary: "Monitor owned plugin repositories and launch linked agents",
    commands: [
      {
        name: "list",
        summary: "List attention items",
        usage: "bb repo-pulse list [--json]",
      },
      {
        name: "refresh",
        summary: "Poll GitHub now",
        usage: "bb repo-pulse refresh",
      },
      {
        name: "track",
        summary: "Explicitly track an owned issue or PR",
        usage: "bb repo-pulse track <owner/repo> <number>",
      },
      {
        name: "decide",
        summary: "Continue a linked analysis in the same thread",
        usage: "bb repo-pulse decide <item-id> <implement|reject> [owner note]",
      },
      {
        name: "run",
        summary: "Launch analysis per repository",
        usage: "bb repo-pulse run <item-id> [--dry-run]",
      },
      {
        name: "retry-release",
        summary: "Retry a failed or pending release for a repository",
        usage: "bb repo-pulse retry-release <owner/repo>",
      },
    ],
    run: async (argv) => {
      try {
        let result: unknown;
        switch (argv[0]) {
          case "list":
            result = dispatchService.snapshot();
            break;
          case "refresh":
            result = await queue.run(() => dispatchService.refresh());
            break;
          case "track":
            result = await queue.run(() =>
              dispatchService.track(argv[1] ?? "", Number(argv[2])),
            );
            break;
          case "decide": {
            const choice = z.enum(["implement", "reject"]).parse(argv[2]);
            result = await queue.run(() =>
              dispatchService.decideUnlocked(
                argv[1] ?? "",
                choice,
                argv.slice(3).join(" "),
              ),
            );
            break;
          }
          case "run":
            result = await queue.run(() =>
              dispatchService.runUnlocked(
                argv[1] ?? "",
                argv.includes("--dry-run"),
              ),
            );
            break;
          case "retry-release":
            result = await dispatchService.retryRelease(argv[1] ?? "");
            break;
          default:
            return {
              exitCode: 0,
              stdout:
                "bb repo-pulse list [--json] | refresh | run <item-id> [--dry-run] | retry-release <owner/repo>",
            };
        }
        return { exitCode: 0, stdout: JSON.stringify(result) };
      } catch (error) {
        return {
          exitCode: 1,
          stderr: error instanceof Error ? error.message : "failed",
        };
      }
    },
  });

  bb.agents.registerTool({
    name: "repo_pulse_list",
    description:
      "List up to 50 Repo Pulse items requiring attention. Read-only. No model calls.",
    parameters: z.object({
      limit: z.number().int().min(1).max(50).default(20),
    }),
    execute: async ({ limit }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            count: dispatchService.attention(),
            items: dispatchService.attentionItems(limit),
          }),
        },
      ],
    }),
  });
}
