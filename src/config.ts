import { readFile, writeFile, mkdir, stat } from "fs/promises";
import { existsSync } from "fs";
import { resolve } from "path";
import { ClientType } from "./types.ts";
import type { AgentDef, AppConfig, AgentRuntimeConfig, ClientConfig, LLMConfig } from "./types.ts";
import { validateRawConfig } from "./config-schema.ts";
import { getLogger } from "./logger.ts";

/**
 * Read agent names from a config.json path (e.g. pew-cron CLI validation).
 * Uses the same schema validation as the main process.
 */
export async function loadAgentNamesFromConfigPath(configPath: string): Promise<readonly string[]> {
  const fullPath = resolve(configPath);
  if (!existsSync(fullPath)) {
    throw new Error(`config not found: ${fullPath}`);
  }
  const raw = validateRawConfig(JSON.parse(await readFile(fullPath, "utf-8")), fullPath);
  return raw.agents.map((a) => a.name);
}

const ROOT = resolve(import.meta.dirname, "..");
const AGENTS_DIR = resolve(ROOT, "agents");

/** Raw config types come from config-schema.ts (TypeBox schema + Static inference). */
type RawLLMEntry = import("./config-schema.ts").RawConfig["agents"][number]["config"]["llm"];
type RawConfigBlock = import("./config-schema.ts").RawConfig["agents"][number]["config"];

/** Built-in defaults for LLM fields not specified per-agent. */
const DEFAULT_LLM: LLMConfig = {
  provider: "anthropic",
  model: "claude-sonnet-4-20250514",
  baseUrl: undefined,
  api_key: undefined,
};

export const SECRET_ENV_VARS = new Set<string>([
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "GEMINI_API_KEY",
  "TELEGRAM_BOT_TOKEN",
]);

function resolveLLM(raw: RawLLMEntry, globalFallback: LLMConfig): LLMConfig {
  if (raw.base_url_env) SECRET_ENV_VARS.add(raw.base_url_env);
  const baseUrl = raw.base_url ?? (raw.base_url_env ? process.env[raw.base_url_env] : undefined);
  if (raw.api_key_env) SECRET_ENV_VARS.add(raw.api_key_env);
  const envKey = raw.api_key_env ? process.env[raw.api_key_env]?.trim() : undefined;
  return {
    provider: raw.provider ?? globalFallback.provider,
    model: raw.model,
    baseUrl: baseUrl || globalFallback.baseUrl,
    api_key: raw.api_key ?? envKey ?? globalFallback.api_key,
  };
}

function resolveConfigBlock(raw: RawConfigBlock): AgentRuntimeConfig {
  const llm = resolveLLM(raw.llm, DEFAULT_LLM);
  return {
    llm,
    maxContextTokens: raw.max_context_tokens ?? 128_000,
    compactionThresholdPercent: Math.min(
      100,
      Math.max(1, raw.compaction_threshold_percent ?? 85),
    ),
    maxIterations: raw.max_iterations ?? 20,
  };
}

/** Discover agents from the agents/ directory and config.json.
 *
 * Each agent has a 1:1 mapping to a Telegram bot token. The token is stored
 * directly in config.json per agent.
 * Each agent can have its own LLM config (provider, model, baseUrl) for custom/local servers.
 */
export async function loadConfig(): Promise<AppConfig> {
  const configPath = process.env.PEW_CONFIG?.trim()
    ? resolve(process.env.PEW_CONFIG.trim())
    : resolve(ROOT, "config.json");
  if (!existsSync(configPath)) {
    throw new Error(`config.json not found at ${configPath}`);
  }

  try {
    const cfgStat = await stat(configPath);
    if ((cfgStat.mode & 0o077) !== 0) {
      getLogger().warn(
        `[Security] ${configPath} permissions are ${(cfgStat.mode & 0o777).toString(8)}; recommended mode is 600.`,
      );
    }
  } catch {
    /* ignore stat errors */
  }

  const raw = validateRawConfig(JSON.parse(await readFile(configPath, "utf-8")), configPath);

  if (!Array.isArray(raw.agents) || raw.agents.length === 0) {
    throw new Error("config.json must have a non-empty agents array");
  }

  const heartbeatCron = raw.heartbeat_cron ?? "*/30 * * * *";
  const { isValidCronExpression } = await import("./cron.ts");
  if (!isValidCronExpression(heartbeatCron)) {
    throw new Error(
      `Invalid heartbeat_cron expression "${heartbeatCron}". Must be a valid 5-field cron schedule.`,
    );
  }
  let subagent: { config: AgentRuntimeConfig } | undefined;
  if (raw.subagent) {
    if (!raw.subagent.config?.llm?.model) {
      throw new Error("config.json subagent.config.llm must have a 'model' field");
    }
    subagent = { config: resolveConfigBlock(raw.subagent.config) };
  }

  const agents: AgentDef[] = [];
  for (const entry of raw.agents) {
    const dir = resolve(AGENTS_DIR, entry.name);
    const agentMdPath = resolve(dir, "agent.md");

    const rawClient = entry.client;
    if (!rawClient?.type) {
      throw new Error(
        `Missing client for agent "${entry.name}" in config.json. Each agent needs client: { type: "telegram", token: "..." }.`,
      );
    }
    if (rawClient.type !== ClientType.Telegram) {
      throw new Error(
        `Unsupported client type "${rawClient.type}" for agent "${entry.name}". Supported: ${ClientType.Telegram}.`,
      );
    }
    if (rawClient.token_env) SECRET_ENV_VARS.add(rawClient.token_env);
    const token = (rawClient.token?.trim() || (rawClient.token_env ? process.env[rawClient.token_env]?.trim() : "")) ?? "";
    if (!token) {
      throw new Error(
        `Missing client.token (or client.token_env) for agent "${entry.name}" in config.json. Telegram requires a bot token.`,
      );
    }
    const client: ClientConfig = { type: ClientType.Telegram, token };
    if (!entry.config?.llm?.model) {
      throw new Error(
        `Missing config.llm.model for agent "${entry.name}" in config.json. Each agent needs config.llm with at least "model".`,
      );
    }

    // Ensure workspace directory exists
    if (!existsSync(dir)) {
      await mkdir(dir, { recursive: true });
    }

    // Ensure agent.md exists with a simple default prompt
    if (!existsSync(agentMdPath)) {
      const defaultPrompt = `# ${entry.name} Agent\n\nYou are an AI agent called "${entry.name}".\nYou talk to the user over Telegram.\nBe concise, helpful, and honest.`;
      await writeFile(agentMdPath, defaultPrompt, "utf-8");
    }

    const config = resolveConfigBlock(entry.config);

    agents.push({
      name: entry.name,
      client,
      dir,
      config,
    });
  }

  const cronSchedulePath = process.env.PEW_CRON_SCHEDULE?.trim()
    ? resolve(process.env.PEW_CRON_SCHEDULE.trim())
    : resolve(ROOT, "cron.json");

  return {
    subagent,
    heartbeatCron,
    agents,
    cronSchedulePath,
  };
}
