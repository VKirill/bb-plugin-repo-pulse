import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { hostContract } from "./src/contracts/host";
import {
  createItemRepository,
  createPollService,
} from "./src/modules/activity/server/index";
import {
  createDispatchService,
  registerDispatchHandlers,
  type DispatchService,
} from "./src/modules/dispatch/server/index";
import {
  createPlacementService,
  createProjectFoldersClient,
} from "./src/modules/placement/server/index";
import { nextCheck } from "./src/modules/schedule/index";
import { createConfigRepository } from "./src/modules/settings/server/index";
import { en } from "./src/shared/messages";
import { createSerialQueue } from "./src/shared/serial-queue";

export { rpcContract } from "./src/contracts/rpc";

export default async function plugin(bb: BbPluginApi) {
  const secrets = bb.settings.define({
    githubToken: {
      type: "string",
      label: en.token,
      secret: true,
    },
  });
  const configRepo = createConfigRepository({
    kv: bb.storage.kv,
    settings: secrets,
    plugins: bb.sdk.plugins,
    logger: bb.log,
  });
  const itemRepo = createItemRepository({ kv: bb.storage.kv });
  let config = await configRepo.loadConfig();
  const items = await itemRepo.loadItems();
  const archivedRepos = await itemRepo.loadArchivedRepos();
  let meta = await itemRepo.loadMeta();
  const lastCheckMs = meta.lastCheck ? Date.parse(meta.lastCheck) : NaN;
  const scheduleAnchor =
    config.schedule.mode === "frequent" && Number.isFinite(lastCheckMs)
      ? lastCheckMs
      : Date.now();
  let scheduledAt = nextCheck(
    config.schedule,
    config.intervalMinutes,
    scheduleAnchor,
  );

  const host = bb.hosts.experimental_client({ contract: hostContract });
  const lifecycle = new AbortController();
  const queue = createSerialQueue({
    error: (message) => bb.log.error(message),
  });
  bb.onDispose(async () => {
    lifecycle.abort();
    await queue.drain();
  });

  const projectFolders = createProjectFoldersClient(bb.sdk.plugins);
  const placementService = createPlacementService({
    projectFolders,
    kv: bb.storage.kv,
    threads: bb.sdk.threads,
    logger: bb.log,
  });

  let dispatchService!: DispatchService;
  const saveConfigState = async (next: typeof config) => {
    config = await configRepo.saveConfig(next);
  };
  const pollService = createPollService({
    items,
    archivedRepos,
    repository: itemRepo,
    getConfig: () => config,
    saveConfig: saveConfigState,
    scanCheckouts: ({ hostId, root, signal }) =>
      host.call("scan", { root }, { hostId, signal }),
    resolveGithubToken: () => configRepo.resolveGithubToken(),
    loadInstalled: (repos) => dispatchService.loadInstalled(repos),
    reconcile: () => dispatchService.reconcile(),
    publish: () => dispatchService.publish(),
    publishNewItems: (count) =>
      bb.realtime.publish("new-items", { count }),
    runAutomatic: async () => {
      const autopilot =
        config.prAutomation.enabled && config.prAutomation.autoIssues;
      await dispatchService.batchUnlocked(!autopilot, autopilot);
    },
    lifecycleSignal: lifecycle.signal,
    logger: bb.log,
  });

  dispatchService = createDispatchService({
    plugins: bb.sdk.plugins,
    threads: bb.sdk.threads,
    realtime: bb.realtime,
    host,
    kv: bb.storage.kv,
    configRepo,
    itemRepo,
    projectFolders,
    placementService,
    pollService,
    items,
    archivedRepos,
    lifecycle,
    getConfig: () => config,
    setConfig: (next) => {
      config = next;
    },
    getMeta: () => meta,
    setMeta: (next) => {
      meta = next;
    },
    getScheduledAt: () => scheduledAt,
    setScheduledAt: (value) => {
      scheduledAt = value;
    },
    logger: bb.log,
  });
  try {
    await dispatchService.loadInstalled();
  } catch {
    bb.log.warn(
      "[server] Deferred initial plugin inventory load until first request",
    );
  }

  registerDispatchHandlers({
    bb,
    dispatchService,
    placementService,
    queue,
    getConfig: () => config,
    getScheduledAt: () => scheduledAt,
    getMeta: () => meta,
    logger: bb.log,
  });
}
