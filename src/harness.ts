/**
 * Harness — universally triggered agent execution.
 *
 * The agent doesn't know or care how it was activated. Telegram or Slack webhooks,
 * cron schedules, sub-agent invocations — the trigger is decoupled from the work.
 * The harness routes all triggers through a single entry point.
 *
 * This module is the single entry point for running an agent. All trigger sources
 * (Telegram, cron, etc.) dispatch through triggerAgent(). The caller is responsible
 * for delivery (e.g. sending to Telegram) so trigger-specific logic (e.g. runId
 * cancellation) stays in the right place.
 */
import type { Message, AgentDef, AppConfig, AgentContext } from "./types.ts";
import type { AgentRunResult } from "./agent.ts";
import { runAgentLoop } from "./agent.ts";
import { getLogger, redactSensitiveLog } from "./logger.ts";
import { isInfrastructureError } from "./llm-errors.ts";

const INFRA_USER_MESSAGE =
  "I'm currently experiencing high demand and couldn't complete your request. Please try again in a few minutes.";

const logger = getLogger();

/**
 * Trigger an agent run. The agent loop is unaware of the trigger source.
 *
 * @param config - App configuration
 * @param agent - Agent definition
 * @param conversation - Conversation history (e.g. Telegram chat transcript; cron typically uses [])
 * @param message - The user message / prompt that triggered this run
 * @param ctx - Optional context for tools (client, conversationId, subAgentDepth, etc.)
 */
export async function triggerAgent(
  config: AppConfig,
  agent: AgentDef,
  conversation: Message[],
  message: string,
  ctx?: AgentContext,
): Promise<AgentRunResult> {
  try {
    return await runAgentLoop(config, agent, conversation, message, ctx);
  } catch (err) {
    logger.error(`[harness] Agent "${agent.name}" run failed`, err);
    if (isInfrastructureError(err)) {
      return {
        response: INFRA_USER_MESSAGE,
        iterations: 0,
        toolCalls: 0,
      };
    }
    logger.error(`[harness] attempting recovery pass for non-infrastructure error`, err);
    const detail = redactSensitiveLog(err instanceof Error ? err.message : String(err));
    const recovery = `[SYSTEM: An internal error occurred: ${detail}. Do not give up: diagnose, try a simpler approach or different tools, and send a clear final reply to the user.]\n\nUser request to satisfy:\n${message}`;
    try {
      return await runAgentLoop(config, agent, conversation, recovery, ctx);
    } catch (err2) {
      logger.error(`[harness] Agent "${agent.name}" recovery pass failed`, err2);
      if (isInfrastructureError(err2)) {
        return {
          response: INFRA_USER_MESSAGE,
          iterations: 0,
          toolCalls: 0,
        };
      }
      const detail2 = redactSensitiveLog(err2 instanceof Error ? err2.message : String(err2));
      return {
        response: `Something went wrong while handling this request.\n\nTechnical detail: ${detail2}`,
        iterations: 0,
        toolCalls: 0,
      };
    }
  }
}
