import { z } from "zod";
import {
  DEFAULT_CONTRACT,
  LEGACY_CONTRACT,
  TWO_STAGE_CONTRACT_V1,
  PREVIOUS_CONTRACT,
} from "../../../../contracts/agent-contract";
import { configSchema, type Config } from "../../models/config";

const envValueSchema = z.object({
  value: z.string().nullable().optional(),
});

export type ConfigKvStorage = {
  get<T>(key: string): Promise<T | undefined>;
  set(key: string, value: unknown): Promise<void>;
};

export type ConfigSecretSettings = {
  get(): Promise<{ githubToken?: string }>;
};

export type ConfigPlugins = {
  callRpc<TOutput>(args: {
    pluginId: string;
    method: string;
    input: { name: string };
    outputSchema: z.ZodType<TOutput>;
  }): Promise<TOutput>;
};

export type ConfigLogger = {
  info(message: string): void;
  warn(message: string): void;
};

export type ConfigRepositoryDependencies = {
  kv: ConfigKvStorage;
  settings: ConfigSecretSettings;
  plugins: ConfigPlugins;
  logger?: ConfigLogger;
};

function errorType(error: unknown): string {
  return error instanceof Error ? error.name : typeof error;
}

export function createConfigRepository({
  kv,
  settings,
  plugins,
  logger,
}: ConfigRepositoryDependencies) {
  async function loadConfig(): Promise<Config> {
    let config = configSchema.parse((await kv.get("config")) ?? {});
    if (
      [LEGACY_CONTRACT, PREVIOUS_CONTRACT, TWO_STAGE_CONTRACT_V1].includes(
        config.prompt,
      )
    ) {
      config = { ...config, prompt: DEFAULT_CONTRACT };
      await kv.set("config", config);
    }
    return config;
  }

  async function saveConfig(next: Config): Promise<Config> {
    const config = configSchema.parse(next);
    await kv.set("config", config);
    logger?.info(
      `Repo Pulse config saved: repositories=${config.repositories.length}, schedule=${config.schedule.mode}, prAutomation.enabled=${config.prAutomation.enabled}`,
    );
    return config;
  }

  async function resolveGithubToken(): Promise<string | undefined> {
    let own: string | undefined;
    try {
      own = (await settings.get()).githubToken;
    } catch (error) {
      logger?.warn(`Repo Pulse settings lookup failed: ${errorType(error)}`);
    }
    if (own) return own;
    try {
      const result = await plugins.callRpc({
        pluginId: "env-catalog",
        method: "env_get_value",
        input: { name: "GH_TOKEN" },
        outputSchema: envValueSchema,
      });
      return result.value ?? undefined;
    } catch (error) {
      logger?.warn(`Repo Pulse GH_TOKEN lookup failed: ${errorType(error)}`);
      return undefined;
    }
  }

  return { loadConfig, saveConfig, resolveGithubToken };
}
