import type { PluginBbSdk } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { sectionSchema, type Section } from "../../models/route";

const listOutputSchema = z.object({ sections: z.array(sectionSchema) });
const createSectionOutputSchema = z.object({ id: z.string() });
const placeThreadOutputSchema = z.object({ ok: z.literal(true) });

export type ProjectFoldersPlugins = Pick<PluginBbSdk["plugins"], "callRpc">;

export function createProjectFoldersClient(plugins: ProjectFoldersPlugins) {
  async function list(projectId?: string): Promise<Section[]> {
    try {
      const output = await plugins.callRpc({
        pluginId: "project-folders",
        method: "sections_list",
        input: projectId ? { projectId } : {},
        outputSchema: listOutputSchema,
      });
      return projectId
        ? output.sections.filter((section) => section.projectId === projectId)
        : output.sections;
    } catch {
      throw Error("foldersUnavailable");
    }
  }

  async function createSection(input: {
    projectId: string;
    folderId: string;
    hostId: string;
    name: string;
    relativePath: string;
  }): Promise<{ id: string }> {
    return plugins.callRpc({
      pluginId: "project-folders",
      method: "create",
      input,
      outputSchema: createSectionOutputSchema,
    });
  }

  async function createGroup(input: {
    projectId: string;
    folderId: string;
    hostId: string;
    name: string;
  }): Promise<Section> {
    return plugins.callRpc({
      pluginId: "project-folders",
      method: "group_create",
      input,
      outputSchema: sectionSchema,
    });
  }

  async function placeThread(input: {
    threadId: string;
    projectId: string;
    folderId: string;
  }): Promise<void> {
    await plugins.callRpc({
      pluginId: "project-folders",
      method: "thread_place",
      input,
      outputSchema: placeThreadOutputSchema,
    });
  }

  return { list, createSection, createGroup, placeThread };
}

export type ProjectFoldersClient = ReturnType<
  typeof createProjectFoldersClient
>;
