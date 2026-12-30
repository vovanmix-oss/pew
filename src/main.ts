import type { AgentDef, AgentRuntime, AppConfig } from "./types.ts";
import { loadConfig } from "./config.ts";
import { startCronScheduler } from "./cron.ts";
import { startHeartbeat } from "./heartbeat.ts";
import { setupClient, runClient } from "./clients/index.ts";
import { getLogger } from "./logger.ts";

const logger = getLogger();

/** Build the runtime state for a single agent. */
function buildRuntime(agent: AgentDef): AgentRuntime {
  return {
    def: agent,
    systemPrompt: "",
    conversations: new Map(),
  };
}

async function main(): Promise<void> {
  const config = await loadConfig();

  logger.info(`\nAgents (1:1 client mapping):`);
  for (const agent of config.agents) {
    await setupClient(agent);
  }

  if (config.subagent?.config) {
    const llm = config.subagent.config.llm;
    logger.info(
      `Sub-agent LLM: ${llm.provider}/${llm.model}${llm.baseUrl ? ` @ ${llm.baseUrl}` : ""}`,
    );
  }

  // Start cron scheduler (loads cron.json, fires jobs via harness)
  const stopCron = await startCronScheduler(config, config.cronSchedulePath);

  // Start heartbeat (memory maintenance for all agents)
  const stopHeartbeat = startHeartbeat(config);

  // Graceful shutdown: destroy cron tasks and heartbeat on exit
  const shutdown = () => {
    logger.info("[shutdown] Cleaning up...");
    stopCron();
    stopHeartbeat();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  logger.info(`\nListening for messages...\n`);

  // Start a client loop per agent. They run forever in parallel.
  await Promise.all(
    config.agents.map(async (agent) => {
      const runtime = buildRuntime(agent);
      return runClient(config, runtime);
    }),
  );
}

main().catch((err) => {
  logger.error("Fatal", err);
});
