/**
 * Cron — scheduled agent triggers.
 *
 * Loads jobs from a JSON schedule file and fires them via the harness.
 * The agent doesn't know or care that it was triggered by a schedule.
 */
import { readFile, writeFile, rename } from "fs/promises";
import { existsSync } from "fs";
import { resolve } from "path";
import cron from "node-cron";
import type { AppConfig, AgentDef, AgentContext, ChatClient } from "./types.ts";
import { ClientType } from "./types.ts";
import { triggerAgent } from "./harness.ts";
import { withTypingWhile } from "./agent-run-context.ts";
import { sendReply } from "./clients/format.ts";
import { createTelegramChatClient, sendMessage } from "./clients/telegram.ts";
import { getLogger } from "./logger.ts";

const logger = getLogger();

/** Single cron job definition */
export interface CronJob {
  readonly id: string;
  readonly agent: string;
  readonly schedule: string;
  readonly prompt: string;
  readonly chatId: string;
}

/** Schedule file format */
export interface CronSchedule {
  readonly jobs: readonly CronJob[];
}

/**
 * Load the cron schedule from JSON. Returns empty array if file doesn't exist.
 */
export async function loadCronSchedule(schedulePath: string): Promise<CronJob[]> {
  const fullPath = resolve(schedulePath);
  if (!existsSync(fullPath)) return [];

  const raw = JSON.parse(await readFile(fullPath, "utf-8")) as { jobs?: CronJob[] };
  const jobs = Array.isArray(raw.jobs) ? raw.jobs : [];
  return jobs.filter(
    (j) =>
      typeof j.id === "string" &&
      typeof j.agent === "string" &&
      typeof j.schedule === "string" &&
      typeof j.prompt === "string" &&
      typeof j.chatId === "string",
  );
}

/**
 * Validate a cron expression.
 * Strictly requires standard 5-field cron (minute hour day month weekday, no seconds)
 * to prevent 1-second 6-field cron DoS, and delegates to cron.validate() for syntax checks.
 */
export function isValidCronExpression(schedule: string): boolean {
  if (typeof schedule !== "string") return false;
  const trimmed = schedule.trim();
  return trimmed.split(/\s+/).length === 5 && cron.validate(trimmed);
}

/**
 * Verify whether a target chatId is explicitly authorized for an agent in `.authorized_chats`.
 */
export async function isAuthorizedCronChat(agentDir: string, chatId: string): Promise<boolean> {
  const normalized = chatId.trim();
  if (!normalized || normalized === "headless") return false;
  const authPath = resolve(agentDir, ".authorized_chats");
  if (!existsSync(authPath)) return false;
  try {
    const content = await readFile(authPath, "utf-8");
    const authorized = new Set(
      content
        .split("\n")
        .map((c) => c.trim())
        .filter(Boolean),
    );
    return authorized.has(normalized);
  } catch {
    return false;
  }
}

/**
 * Write the cron schedule to JSON.
 */
export async function saveCronSchedule(schedulePath: string, jobs: CronJob[]): Promise<void> {
  const tempPath = `${schedulePath}.tmp`;
  await writeFile(tempPath, JSON.stringify({ jobs }, null, 2), { encoding: "utf-8", mode: 0o600 });
  await rename(tempPath, schedulePath);
}

const SCHEDULE_RELOAD_MS = 30 * 60 * 1000; // 30 minutes

/** Per job: serialized runs so overlapping ticks queue. */
interface CronJobRunState {
  chain: Promise<void>;
}

/**
 * Execute a single scheduled cron turn for an agent, verifying `.authorized_chats`
 * whenever `job.chatId !== "headless"` before creating or sending to a chat client.
 */
export async function executeCronTurn(
  config: AppConfig,
  job: CronJob,
  agent: AgentDef,
  deps?: {
    createClient?: (agent: AgentDef) => ChatClient | null;
    sendDirect?: (token: string, chatId: string, text: string, parseMode?: "HTML") => Promise<void>;
    trigger?: typeof triggerAgent;
  },
): Promise<void> {
  if (job.chatId !== "headless") {
    const authorized = await isAuthorizedCronChat(agent.dir, job.chatId);
    if (!authorized) {
      logger.warn(
        `[cron] Blocked job "${job.id}": chat "${job.chatId}" is not authorized in ${resolve(agent.dir, ".authorized_chats")}`,
      );
      return;
    }
  }

  const toTelegram = job.chatId !== "headless" && agent.client.type === ClientType.Telegram;
  const makeClient = deps?.createClient ?? createTelegramChatClient;
  const chatClient: ChatClient | undefined = toTelegram ? makeClient(agent) ?? undefined : undefined;

  const ctx: AgentContext = {
    client: chatClient,
    conversationId: toTelegram ? job.chatId : undefined,
  };

  const runTrigger = deps?.trigger ?? triggerAgent;
  const result = await withTypingWhile(chatClient, toTelegram ? job.chatId : undefined, () =>
    runTrigger(config, agent, [], job.prompt, ctx),
  );

  if (toTelegram) {
    if (!(await isAuthorizedCronChat(agent.dir, job.chatId))) {
      logger.warn(
        `[cron] Suppressed reply for job "${job.id}": chat "${job.chatId}" is no longer authorized`,
      );
      return;
    }
    logger.info(
      `[cron] Job "${job.id}" finished (${result.iterations} iters, ${result.toolCalls} tools), sending result to chat ${job.chatId}`,
    );
    const deliver = deps?.sendDirect ?? sendMessage;
    await sendReply(
      (text, parseMode) => deliver(agent.client.token, job.chatId, text, parseMode),
      result.response,
    ).catch((err) => logger.error(`[cron] Failed to send result to Telegram`, err));
  } else {
    logger.info(
      `[cron] Job "${job.id}" finished (headless: ${result.iterations} iters, ${result.toolCalls} tools).`,
    );
  }
}

/**
 * Start cron jobs. Each job triggers the harness with the configured agent and prompt.
 * Schedule is reloaded every 30 minutes so pew-cron add/edit/delete take effect without restart.
 */
export async function startCronScheduler(
  config: AppConfig,
  schedulePath: string,
): Promise<() => void> {
  const fullPath = resolve(schedulePath);
  let tasks: ReturnType<typeof cron.schedule>[] = [];
  const jobRunState = new Map<string, CronJobRunState>();

  function getRunState(jobId: string): CronJobRunState {
    let s = jobRunState.get(jobId);
    if (!s) {
      s = { chain: Promise.resolve() };
      jobRunState.set(jobId, s);
    }
    return s;
  }

  function runJob(job: CronJob): void {
    const agent = config.agents.find((a) => a.name === job.agent);
    if (!agent) {
      logger.warn(`[cron] Job "${job.id}": agent "${job.agent}" not found`);
      return;
    }

    logger.info(`[cron] Firing job "${job.id}" (agent: ${job.agent})`);
    const state = getRunState(job.id);
    state.chain = state.chain
      .catch(() => {})
      .then(() => executeCronTurn(config, job, agent))
      .catch(async (err) => {
        logger.error(`[cron] Job "${job.id}" failed`, err);
        if (
          job.chatId !== "headless" &&
          agent.client.type === ClientType.Telegram &&
          (await isAuthorizedCronChat(agent.dir, job.chatId))
        ) {
          const msg =
            err instanceof Error
              ? err.message
              : typeof err === "string"
                ? err
                : "Unknown error";
          void sendMessage(
            agent.client.token,
            job.chatId,
            `Scheduled job "${job.id}" crashed before a reply could be sent.\n\n${msg}`,
          ).catch((e) => logger.error(`[cron] Failed to send failure notice to Telegram`, e));
        }
      });
  }

  function applySchedule(jobs: CronJob[], log = true): void {
    tasks.forEach((t) => t.stop());
    tasks = [];
    const ids = new Set(jobs.map((j) => j.id));
    for (const id of jobRunState.keys()) {
      if (!ids.has(id)) jobRunState.delete(id);
    }
    for (const job of jobs) {
      if (!isValidCronExpression(job.schedule)) {
        if (log) logger.warn(`[cron] Invalid schedule for job "${job.id}": ${job.schedule}`);
        continue;
      }
      const task = cron.schedule(job.schedule.trim(), () => runJob(job));
      tasks.push(task);
      if (log) logger.info(`[cron] Scheduled "${job.id}" (${job.agent}) at ${job.schedule}`);
    }
  }

  async function reloadSchedule(): Promise<void> {
    try {
      const fresh = await loadCronSchedule(schedulePath);
      const freshJson = JSON.stringify(fresh);
      if (freshJson === lastScheduleJson) return;
      logger.info(`[cron] Schedule reloaded: ${fresh.length} job(s) from ${fullPath}`);
      applySchedule(fresh, false);
      lastScheduleJson = freshJson;
    } catch (err) {
      logger.error(`[cron] Failed to reload schedule from ${fullPath}`, err);
    }
  }

  let lastScheduleJson = "";
  const jobs = await loadCronSchedule(schedulePath);
  lastScheduleJson = JSON.stringify(jobs);
  logger.info(`[cron] Loaded ${jobs.length} job(s) from ${fullPath}`);
  applySchedule(jobs);

  const reloadInterval = setInterval(() => void reloadSchedule(), SCHEDULE_RELOAD_MS);

  return () => {
    clearInterval(reloadInterval);
    tasks.forEach((t) => t.stop());
  };
}
