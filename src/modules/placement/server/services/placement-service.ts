import { z } from "zod";
import { findPrGroup, type Section } from "../../models/route";
import type { ProjectFoldersClient } from "../repositories/project-folders-client";

const prThreadLineageSchema = z.object({
  projectId: z.string().min(1),
  folderId: z.string().min(1),
  prGroupId: z.string().min(1),
  repo: z.string().min(1),
});

export type PrThreadLineage = z.infer<typeof prThreadLineageSchema>;

export function prThreadKey(threadId: string): string {
  return "pr-thread:" + threadId;
}

export type PlacementKvStorage = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};

export type PlacementThreads = {
  stop(input: { threadId: string }): Promise<unknown>;
};

export type PlacementLogger = {
  info?: (message: string) => void;
  warn?: (message: string) => void;
  error?: (message: string) => void;
};

export type PlacementServiceDependencies = {
  projectFolders: ProjectFoldersClient;
  kv: PlacementKvStorage;
  threads: PlacementThreads;
  logger?: PlacementLogger;
};

export function createPlacementService({
  projectFolders,
  kv,
  threads,
  logger,
}: PlacementServiceDependencies) {
  async function ensurePrGroup(
    route: { projectId: string; folderId: string; hostId: string },
    sections: Section[],
    groupName = "PR",
  ): Promise<Section> {
    const existing = findPrGroup(sections, route.folderId, groupName);
    if (existing) return existing;
    const created = await projectFolders.createGroup({
      projectId: route.projectId,
      folderId: route.folderId,
      hostId: route.hostId,
      name: groupName,
    });
    logger?.info?.("[placement] Created PR group");
    return created;
  }

  async function placeAndTrackThread(input: {
    threadId: string;
    projectId: string;
    folderId: string;
    targetFolderId: string;
    repo: string;
    isPrGroup: boolean;
  }): Promise<void> {
    try {
      await projectFolders.placeThread({
        threadId: input.threadId,
        projectId: input.projectId,
        folderId: input.targetFolderId,
      });
    } catch {
      try {
        await threads.stop({ threadId: input.threadId });
      } catch {}
      logger?.error?.("[placement] Thread placement failed");
      throw Error("placementFailed");
    }
    if (!input.isPrGroup) return;
    const lineage: PrThreadLineage = {
      projectId: input.projectId,
      folderId: input.folderId,
      prGroupId: input.targetFolderId,
      repo: input.repo,
    };
    await kv.set(prThreadKey(input.threadId), lineage);
  }

  async function placeSubthreadIfTracked(
    threadId: string,
    parentThreadId: string | null | undefined,
  ): Promise<boolean> {
    if (!parentThreadId) return false;
    try {
      const stored = await kv.get<PrThreadLineage>(
        prThreadKey(parentThreadId),
      );
      const parsed = prThreadLineageSchema.safeParse(stored);
      if (!parsed.success) return false;
      const lineage = parsed.data;
      await projectFolders.placeThread({
        threadId,
        projectId: lineage.projectId,
        folderId: lineage.prGroupId,
      });
      await kv.set(prThreadKey(threadId), lineage);
      logger?.info?.("[placement] Placed PR subthread");
      return true;
    } catch {
      logger?.warn?.("[placement] Failed to place PR subthread");
      return false;
    }
  }

  return { ensurePrGroup, placeAndTrackThread, placeSubthreadIfTracked };
}

export type PlacementService = ReturnType<typeof createPlacementService>;
