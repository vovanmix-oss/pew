import type { AgentDef, AgentRuntime, AppConfig } from "../types.ts";
import { ClientType } from "../types.ts";
import { setupTelegram, runTelegram } from "./telegram.ts";

/** Run client-specific setup (verify token, clear webhooks, etc.). */
export async function setupClient(agent: AgentDef): Promise<void> {
  if (agent.client.type === ClientType.Telegram) {
    await setupTelegram(agent);
  } else {
    throw new Error(`Unsupported client type: ${(agent.client as { type: string }).type}`);
  }
}

/** Run the client's main loop. Never returns. */
export async function runClient(
  appConfig: AppConfig,
  runtime: AgentRuntime,
): Promise<never> {
  if (runtime.def.client.type === ClientType.Telegram) {
    return runTelegram(appConfig, runtime);
  }
  throw new Error(
    `Unsupported client type: ${(runtime.def.client as { type: string }).type}`,
  );
}
