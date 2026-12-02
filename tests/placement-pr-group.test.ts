import { describe, expect, it, vi } from "vitest";
import {
  createFakePluginHost,
  makeThreadResponse,
} from "@get-bb/plugin-sdk/testing";
import plugin from "../server";
import { githubItem } from "../src/modules/activity/index";
import {
  findPrGroup,
  type Section,
} from "../src/modules/placement/index";
import {
  createPlacementService,
  prThreadKey,
} from "../src/modules/placement/server/index";
import { configSchema } from "../src/modules/settings/index";

const folder: Section = {
  id: "folder",
  projectId: "project",
  parentId: "parent",
  name: "repo",
  path: "/work/repo",
  hostId: "host",
  kind: "folder",
};
const parent: Section = {
  id: "parent",
  projectId: "project",
  parentId: null,
  name: "Plugins",
  path: "/work",
  hostId: "host",
  kind: "folder",
};
const prGroup: Section = {
  id: "grp_pr",
  projectId: "project",
  parentId: "folder",
  name: "PR",
  path: "",
  hostId: "host",
  kind: "group",
};

describe("findPrGroup", () => {
  it("matches a same-parent group case-insensitively and with trimmed names", () => {
    expect(
      findPrGroup(
        [parent, folder, { ...prGroup, name: "  pr  " }],
        "folder",
        " PR ",
      )?.id,
    ).toBe("grp_pr");
  });

  it("ignores folders and groups below another parent", () => {
    expect(
      findPrGroup(
        [
          parent,
          folder,
          { ...prGroup, kind: "folder" },
          { ...prGroup, id: "other-pr", parentId: "other" },
        ],
        "folder",
      ),
    ).toBeUndefined();
  });
});

describe("placement service", () => {
  function setupService() {
    const kv = new Map<string, unknown>();
    const projectFolders = {
      list: vi.fn(async () => [parent, folder]),
      createSection: vi.fn(),
      createGroup: vi.fn(async (input: Record<string, unknown>) => ({
        ...prGroup,
        ...input,
        parentId: input.folderId,
        kind: "group" as const,
      })),
      placeThread: vi.fn(async () => undefined),
    };
    const threads = { stop: vi.fn(async () => ({})) };
    const service = createPlacementService({
      projectFolders: projectFolders as any,
      kv: {
        get: async <T>(key: string) => kv.get(key) as T | undefined,
        set: async (key, value) => {
          kv.set(key, value);
        },
      },
      threads,
    });
    return { service, projectFolders, threads, kv };
  }

  it("reuses an existing PR group without calling group_create", async () => {
    const { service, projectFolders } = setupService();
    const group = await service.ensurePrGroup(
      { projectId: "project", folderId: "folder", hostId: "host" },
      [parent, folder, prGroup],
    );
    expect(group.id).toBe("grp_pr");
    expect(projectFolders.createGroup).not.toHaveBeenCalled();
  });

  it("creates a missing PR group through project-folders", async () => {
    const { service, projectFolders } = setupService();
    const group = await service.ensurePrGroup(
      { projectId: "project", folderId: "folder", hostId: "host" },
      [parent, folder],
      "PR",
    );
    expect(projectFolders.createGroup).toHaveBeenCalledWith({
      projectId: "project",
      folderId: "folder",
      hostId: "host",
      name: "PR",
    });
    expect(group.kind).toBe("group");
  });

  it("places a thread in the target folder and records PR lineage", async () => {
    const { service, projectFolders, kv } = setupService();
    await service.placeAndTrackThread({
      threadId: "thr_root",
      projectId: "project",
      folderId: "folder",
      targetFolderId: "grp_pr",
      repo: "owner/repo",
      isPrGroup: true,
    });
    expect(projectFolders.placeThread).toHaveBeenCalledWith({
      threadId: "thr_root",
      projectId: "project",
      folderId: "grp_pr",
    });
    expect(kv.get(prThreadKey("thr_root"))).toEqual({
      projectId: "project",
      folderId: "folder",
      prGroupId: "grp_pr",
      repo: "owner/repo",
    });
  });

  it("stops the spawned thread and throws placementFailed when placement fails", async () => {
    const { service, projectFolders, threads, kv } = setupService();
    projectFolders.placeThread.mockRejectedValueOnce(new Error("denied"));
    await expect(
      service.placeAndTrackThread({
        threadId: "thr_root",
        projectId: "project",
        folderId: "folder",
        targetFolderId: "grp_pr",
        repo: "owner/repo",
        isPrGroup: true,
      }),
    ).rejects.toThrow("placementFailed");
    expect(threads.stop).toHaveBeenCalledWith({ threadId: "thr_root" });
    expect(kv.has(prThreadKey("thr_root"))).toBe(false);
  });
});

describe("server PR group placement", () => {
  const prItem = githubItem("owner/repo", "pr", {
    id: 101,
    number: 7,
    title: "Improve the plugin",
    state: "open",
    user: { login: "helper" },
    html_url: "https://github.com/owner/repo/pull/7",
    updated_at: "2026-10-16",
  });

  async function setupServer(initialSections: Section[] = [parent, folder]) {
    const sections = initialSections.map((section) => ({ ...section }));
    let h = createFakePluginHost({
      pluginId: "repo-pulse",
      experimental_callHostRpc: async (call: any) =>
        call.method === "scan"
          ? { "owner/repo": "/work/repo" }
          : { path: call.input.path },
      sdk: {
        plugins: {
          list: async () => ({ plugins: [] }),
          callRpc: async (args: any) => {
            if (args.method === "sections_list")
              return { sections };
            if (args.method === "group_create") {
              const created: Section = {
                id: "grp_pr",
                projectId: args.input.projectId,
                parentId: args.input.folderId,
                name: args.input.name,
                path: "",
                hostId: args.input.hostId,
                kind: "group",
              };
              sections.push(created);
              return created;
            }
            if (args.method === "thread_place") return { ok: true };
            throw new Error(`unexpected RPC ${args.method}`);
          },
        },
        threads: {
          spawn: async () => ({ id: "thr_root" }) as any,
          get: async () =>
            makeThreadResponse({ id: "thr_root", status: "active" }),
          stop: async () => ({}) as any,
        },
      },
    });
    await plugin(h.bb);
    await h.harness.behavior.callRpc(
      "save_config",
      configSchema.parse({
        owner: "owner",
        projectId: "project",
        hostId: "host",
        repositories: ["owner/repo"],
        checkouts: { "owner/repo": "/work/repo" },
        marketplace: false,
      }),
    );
    await h.bb.storage.kv.set("item:" + prItem.id, prItem);
    h = await h.harness.lifecycle.reload(plugin);
    return h;
  }

  const pluginRpc = (h: Awaited<ReturnType<typeof setupServer>>, method: string) =>
    h.harness.inspection.sdk
      .callsTo("plugins.callRpc")
      .map(([args]) => args as any)
      .filter((args) => args.method === method)
      .map((args) => args.input);

  it("creates the PR group, places the root thread, and recursively places subthreads", async () => {
    const h = await setupServer();
    try {
      const result = (await h.harness.behavior.callRpc("run", {
        id: prItem.id,
      })) as any;
      expect(result).toMatchObject({ threadId: "thr_root", folderId: "grp_pr" });
      expect(pluginRpc(h, "group_create")).toEqual([
        {
          projectId: "project",
          folderId: "folder",
          hostId: "host",
          name: "PR",
        },
      ]);
      expect(pluginRpc(h, "thread_place")).toContainEqual({
        threadId: "thr_root",
        projectId: "project",
        folderId: "grp_pr",
      });
      expect(await h.bb.storage.kv.get(prThreadKey("thr_root"))).toMatchObject({
        projectId: "project",
        folderId: "folder",
        prGroupId: "grp_pr",
        repo: "owner/repo",
      });

      await h.harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id: "thr_child",
          parentThreadId: "thr_root",
        }),
      });
      expect(pluginRpc(h, "thread_place")).toContainEqual({
        threadId: "thr_child",
        projectId: "project",
        folderId: "grp_pr",
      });

      await h.harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id: "thr_grandchild",
          parentThreadId: "thr_child",
        }),
      });
      expect(pluginRpc(h, "thread_place")).toContainEqual({
        threadId: "thr_grandchild",
        projectId: "project",
        folderId: "grp_pr",
      });

      const before = pluginRpc(h, "thread_place").length;
      await h.harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id: "thr_unrelated",
          parentThreadId: "thr_other",
        }),
      });
      await h.harness.behavior.emitThreadEvent("thread.created", {
        thread: makeThreadResponse({
          id: "thr_top_level",
          parentThreadId: null,
        }),
      });
      expect(pluginRpc(h, "thread_place")).toHaveLength(before);
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });

  it("reuses an existing PR group instead of creating another one", async () => {
    const h = await setupServer([parent, folder, prGroup]);
    try {
      const result = (await h.harness.behavior.callRpc("run", {
        id: prItem.id,
      })) as any;
      expect(result.folderId).toBe("grp_pr");
      expect(pluginRpc(h, "group_create")).toHaveLength(0);
      expect(pluginRpc(h, "thread_place")).toContainEqual({
        threadId: "thr_root",
        projectId: "project",
        folderId: "grp_pr",
      });
    } finally {
      await h.harness.lifecycle.dispose();
    }
  });
});
