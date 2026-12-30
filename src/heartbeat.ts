/**
 * Heartbeat — adaptive memory maintenance.
 *
 * Runs on a frequent cron (default: every 30min) but only triggers LLM distillation
 * when actually needed:
 *
 * 1. Parse last_heartbeat timestamp from MEMORY.md (no LLM, just string parse)
 * 2. Check MEMORY.md size
 * 3. IF size > threshold OR hours since last distill > max → run distillation
 * 4. ELSE → skip (costs nothing)
 *
 * This means:
 * - Light agents: distills rarely
 * - Heavy agents (lots of "remember" calls): distills as soon as memory gets chunky
 * - Most runs are just a file read + string parse — no LLM cost
 *
 * Loops through all agents. Each step is independent per agent.
 */
import cron from "node-cron";
import type { AppConfig, AgentDef } from "./types.ts";
import {
  readMemory,
  writeMemory,
  parseLastHeartbeat,
  stripTimestamp,
  appendTimestamp,
} from "./memory.ts";
import { callLLMForText } from "./agent.ts";
import { getLogger } from "./logger.ts";

const logger = getLogger();

// --- Config ---
const MEMORY_SIZE_THRESHOLD = 4096; // Bytes — distill when MEMORY.md exceeds this
const MAX_HOURS_BETWEEN = 8; // Force distill after this many hours

const DISTILLATION_PROMPT = `You are maintaining an AI agent's long-term memory file (MEMORY.md).

## Current MEMORY.md
{{MEMORY}}

## Your Task
Update MEMORY.md by incorporating and organizing the entries:

1. **Consolidate** redundant or duplicate notes
2. **Update** existing entries if newer information supersedes them
3. **Remove** anything that's clearly outdated or no longer relevant
4. **Keep it concise** — this is curated memory, not a raw log
5. **Preserve structure** — use markdown headers and bullets for organization
6. **Don't include timestamps or log formatting** — distill into clean notes

Output ONLY the updated MEMORY.md content. No explanations or commentary.`;

async function runHeartbeatForAgent(config: AppConfig, agent: AgentDef): Promise<{
  status: "skipped" | "distilled";
  reason?: string;
  memorySize?: number;
  hoursSinceLast?: number;
}> {
  const currentMemory = await readMemory(agent.dir);
  const lastHeartbeat = parseLastHeartbeat(currentMemory);
  const memorySize = Buffer.byteLength(currentMemory, "utf-8");
  const hoursSinceLast = lastHeartbeat
    ? (Date.now() - lastHeartbeat.getTime()) / (1000 * 60 * 60)
    : Infinity;

  const shouldDistill =
    memorySize > MEMORY_SIZE_THRESHOLD || hoursSinceLast > MAX_HOURS_BETWEEN;

  if (!shouldDistill) {
    return {
      status: "skipped",
      reason: "below thresholds",
      memorySize,
      hoursSinceLast: Math.round(hoursSinceLast * 10) / 10,
    };
  }

  const reason =
    memorySize > MEMORY_SIZE_THRESHOLD
      ? `memory size (${memorySize} bytes > ${MEMORY_SIZE_THRESHOLD})`
      : `hours since last (${Math.round(hoursSinceLast)}h > ${MAX_HOURS_BETWEEN}h)`;

  const cleanMemory = stripTimestamp(currentMemory) || "(empty — fresh start)";
  const prompt = DISTILLATION_PROMPT.replace("{{MEMORY}}", cleanMemory);

  const llm = agent.config.llm;
  const updatedMemory = await callLLMForText(
    llm,
    "You are a memory maintenance assistant. Output only the updated MEMORY.md content.",
    prompt,
  );

  const withTimestamp = appendTimestamp(updatedMemory.trim());
  await writeMemory(agent.dir, withTimestamp);

  return {
    status: "distilled",
    reason,
    memorySize,
    hoursSinceLast: Math.round(hoursSinceLast * 10) / 10,
  };
}

/**
 * Start the heartbeat scheduler. Runs memory maintenance for all agents on the configured cron.
 */
export function startHeartbeat(config: AppConfig): () => void {
  const task = cron.schedule(config.heartbeatCron, async () => {
    for (const agent of config.agents) {
      try {
        const result = await runHeartbeatForAgent(config, agent);
        if (result.status === "skipped") {
          logger.debug(
            `[heartbeat] ${agent.name}: skipped (${result.reason}, ${result.memorySize} bytes)`,
          );
        } else {
          logger.info(
            `[heartbeat] ${agent.name}: distilled (${result.reason})`,
          );
        }
      } catch (err) {
        logger.error(`[heartbeat] ${agent.name} failed`, err);
      }
    }
  });

  logger.info(`[heartbeat] Scheduled memory maintenance at ${config.heartbeatCron} (all agents)`);
  return () => task.stop();
}
