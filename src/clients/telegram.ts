import { createHash, randomInt, timingSafeEqual } from "crypto";
import { existsSync } from "fs";
import { chmod, readFile, writeFile } from "fs/promises";
import { resolve } from "path";
import type { AgentDef, AgentRuntime, AppConfig, ChatClient } from "../types.ts";
import { ClientType } from "../types.ts";
import { triggerAgent } from "../harness.ts";
import { withTypingWhile } from "../agent-run-context.ts";
import { compactConversation, estimateContextTokens } from "../compaction.ts";
import { buildSystemPrompt } from "../memory.ts";
import { sendReply } from "./format.ts";
import { getLogger } from "../logger.ts";

const logger = getLogger();

// ─── Telegram Bot API (HTTP wrapper) ─────────────────────────────────────────

interface TelegramUpdate {
  readonly update_id: number;
  readonly message?: {
    readonly message_id: number;
    readonly chat: { readonly id: number; readonly type: string };
    readonly from?: { readonly id: number; readonly first_name: string; readonly username?: string };
    readonly text?: string;
    readonly date: number;
  };
}

const BOT_API = "https://api.telegram.org/bot";

async function apiCall<T = unknown>(
  token: string,
  method: string,
  params: Record<string, unknown> = {},
  timeout = 10_000,
): Promise<T> {
  const res = await fetch(`${BOT_API}${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeout),
  });
  const data = (await res.json()) as { ok: boolean; result?: unknown; description?: string };
  if (!data.ok) throw new Error(`Telegram ${method}: ${data.description}`);
  return data.result as T;
}

async function getMe(token: string): Promise<{ id: number; username: string; first_name: string }> {
  return apiCall(token, "getMe");
}

async function sendTypingIndicator(token: string, chatId: string): Promise<void> {
  await apiCall(token, "sendChatAction", { chat_id: chatId, action: "typing" }, 5000).catch(() => {});
}

export async function sendMessage(
  token: string,
  chatId: string,
  text: string,
  parseMode?: "HTML",
): Promise<void> {
  const params: Record<string, unknown> = { chat_id: chatId, text };
  if (parseMode) params.parse_mode = parseMode;
  await apiCall(token, "sendMessage", params);
}

async function getUpdates(token: string, offset: number, timeout = 30): Promise<TelegramUpdate[]> {
  return apiCall<TelegramUpdate[]>(
    token,
    "getUpdates",
    { offset, timeout, allowed_updates: ["message"] },
    (timeout + 5) * 1000,
  );
}

async function deleteWebhook(token: string): Promise<void> {
  await apiCall(token, "deleteWebhook", { drop_pending_updates: false });
}

// ─── PEW Telegram client (poll loop, ChatClient, agent integration) ──────────

function getToken(agent: AgentDef): string {
  return agent.client.type === ClientType.Telegram ? agent.client.token : "";
}

class TelegramClient implements ChatClient {
  constructor(private readonly token: string) {}

  async sendText(conversationId: string, text: string): Promise<void> {
    await sendMessage(this.token, conversationId, text);
  }

  async sendTyping(conversationId: string): Promise<void> {
    await sendTypingIndicator(this.token, conversationId);
  }
}

/** ChatClient for cron / other triggers that reuse the same Telegram transport as the polling loop. */
export function createTelegramChatClient(agent: AgentDef): ChatClient | null {
  if (agent.client.type !== ClientType.Telegram) return null;
  return new TelegramClient(agent.client.token);
}

const MAX_TRACKED_CONVERSATIONS = 200;

function getConversation(runtime: AgentRuntime, chatId: string) {
  let conv = runtime.conversations.get(chatId);
  if (!conv) {
    conv = [];
    if (runtime.conversations.size >= MAX_TRACKED_CONVERSATIONS) {
      const oldest = runtime.conversations.keys().next().value;
      if (oldest !== undefined) runtime.conversations.delete(oldest);
    }
    runtime.conversations.set(chatId, conv);
  } else {
    // Move to end (most recently used) by re-inserting
    runtime.conversations.delete(chatId);
    runtime.conversations.set(chatId, conv);
  }
  return conv;
}

export const MAX_AUTH_ATTEMPTS = 5;

export interface TelegramAuthState {
  authPin: string | null;
  authFailedAttempts: number;
  authLocked: boolean;
}

function pinsMatch(provided: string, expected: string): boolean {
  const a = createHash("sha256").update(provided, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

export function createInitialTelegramAuthState(isOwnerRegistered: boolean): TelegramAuthState {
  return {
    authPin: isOwnerRegistered ? null : randomInt(100000, 1000000).toString(),
    authFailedAttempts: 0,
    authLocked: false,
  };
}

export type AuthDecision =
  | { action: "allow" }
  | { action: "claimed"; chatId: string }
  | { action: "locked_now" }
  | { action: "deny_unclaimed"; mintedPin?: string }
  | { action: "deny_unauthorized" };

export function evaluateTelegramChatAuth(
  state: TelegramAuthState,
  authorizedChats: Set<string>,
  chatId: string,
  messageText: string,
  chatType = "private",
): AuthDecision {
  if (authorizedChats.size > 0) {
    return authorizedChats.has(chatId) ? { action: "allow" } : { action: "deny_unauthorized" };
  }
  if (state.authLocked) {
    return { action: "deny_unclaimed" };
  }
  let mintedPin: string | undefined;
  if (!state.authPin) {
    state.authPin = randomInt(100000, 1000000).toString();
    mintedPin = state.authPin;
  }
  const trimmed = messageText.trim();
  if (trimmed.startsWith("/auth") && chatType === "private") {
    const candidate = trimmed.slice(5).trim();
    if (candidate && pinsMatch(candidate, state.authPin)) {
      authorizedChats.add(chatId);
      state.authPin = null;
      state.authFailedAttempts = 0;
      return { action: "claimed", chatId };
    }
    state.authFailedAttempts++;
    if (state.authFailedAttempts >= MAX_AUTH_ATTEMPTS) {
      state.authPin = null;
      state.authLocked = true;
      return { action: "locked_now" };
    }
  }
  return { action: "deny_unclaimed", mintedPin };
}

export interface PendingChatEntry {
  pendingText: string;
  runId: number;
  lastActivity: number;
}

export function createTelegramChatProcessor(deps: {
  appConfig: AppConfig;
  runtime: AgentRuntime;
  token: string;
  processing: Set<string>;
  chatState: Map<string, PendingChatEntry>;
  trigger?: typeof triggerAgent;
  deliverMessage?: typeof sendMessage;
}): (chatId: string, client: ChatClient) => Promise<void> {
  const runTrigger = deps.trigger ?? triggerAgent;
  const deliver = deps.deliverMessage ?? sendMessage;
  const { appConfig, runtime, token, processing, chatState } = deps;

  async function processChat(chatId: string, client: ChatClient): Promise<void> {
    const state = chatState.get(chatId);
    if (!state || !state.pendingText) return;
    if (processing.has(chatId)) return;

    processing.add(chatId);

    const text = state.pendingText;
    const myRunId = state.runId;
    state.pendingText = "";
    chatState.set(chatId, state);

    const conversation = getConversation(runtime, chatId);

    try {
      const trimmed = text.trim();
      if (trimmed === "/new") {
        conversation.length = 0;
        await client.sendText(chatId, "History cleared.");
        return;
      }
      if (trimmed === "/compact") {
        try {
          await compactConversation(appConfig, runtime.def, conversation);
          await client.sendText(chatId, "Conversation compacted.");
        } catch (err) {
          logger.error(`[${runtime.def.name}] /compact failed`, err);
          await client.sendText(chatId, "Compaction failed. Please try again.").catch(() => {});
        }
        return;
      }
      if (trimmed === "/context") {
        try {
          const systemPrompt = await buildSystemPrompt(runtime.def, {
            client,
            conversationId: chatId,
          });
          const usedTokens = estimateContextTokens(systemPrompt, conversation);
          const maxTokens = runtime.def.config.maxContextTokens ?? 128_000;
          const percent = Math.round((usedTokens / maxTokens) * 100);
          const msg = `Context: ~${usedTokens.toLocaleString()} tokens / ${maxTokens.toLocaleString()} max (~${percent}% used)\n\nIncludes system prompt (identity, memory, skills) + conversation messages.`;
          await client.sendText(chatId, msg);
        } catch (err) {
          logger.error(`[${runtime.def.name}] /context failed`, err);
          await client.sendText(chatId, "Could not compute context stats. Please try again.").catch(() => {});
        }
        return;
      }

      const result = await withTypingWhile(client, chatId, () =>
        runTrigger(appConfig, runtime.def, conversation, text, {
          client,
          conversationId: chatId,
        }),
      );

      const latest = chatState.get(chatId);
      if (!latest || latest.runId !== myRunId) {
        return;
      }

      logger.info(
        `[${runtime.def.name}] Reply sent (${result.iterations} iters, ${result.toolCalls} tools, ${result.response.length} chars)`,
      );

      await sendReply(
        (replyText, parseMode) => deliver(token, chatId, replyText, parseMode),
        result.response,
      );
    } catch (err) {
      logger.error(`[${runtime.def.name}] Error`, err);
      await deliver(
        token,
        chatId,
        "Something went wrong. Please try again.",
      ).catch(() => {});
    } finally {
      processing.delete(chatId);
      const after = chatState.get(chatId);
      if (after && after.pendingText) {
        void processChat(chatId, client);
      }
    }
  }

  return processChat;
}

/** Poll loop for Telegram. Runs forever. */
export async function runTelegram(
  appConfig: AppConfig,
  runtime: AgentRuntime,
): Promise<never> {
  const token = getToken(runtime.def);
  let offset = 0;

  const processing = new Set<string>();
  const chatState = new Map<string, PendingChatEntry>();

  // --- Security: Auth Check Setup ---
  const authFile = resolve(runtime.def.dir, ".authorized_chats");
  const warnedChats = new Set<string>();

  let isOwnerRegistered = false;
  if (existsSync(authFile)) {
    const content = await readFile(authFile, "utf-8");
    if (content.trim().length > 0) isOwnerRegistered = true;
  }

  const authState = createInitialTelegramAuthState(isOwnerRegistered);
  if (!isOwnerRegistered && authState.authPin) {
    logger.warn(`[Security] No owner registered for agent "${runtime.def.name}".`);
    logger.warn(`[Security] To claim this bot, send the following message to it on Telegram:`);
    logger.warn(`[Security] /auth ${authState.authPin}`);
  }
  // ----------------------------------

  const processChat = createTelegramChatProcessor({
    appConfig,
    runtime,
    token,
    processing,
    chatState,
  });

  while (true) {
    let updates: TelegramUpdate[];
    try {
      updates = await getUpdates(token, offset);
    } catch (err) {
      logger.error(
        "[poll] Error fetching updates",
        err instanceof Error ? err.message : err,
      );
      await new Promise((r) => setTimeout(r, 5000));
      continue;
    }

    for (const update of updates) {
      offset = update.update_id + 1;
      const msg = update.message;
      if (!msg?.text || !msg.chat?.id) continue;

      const chatId = String(msg.chat.id);

      // --- Security: Auth Check Execution ---
      const authorizedChats = new Set<string>();
      if (existsSync(authFile)) {
        const content = await readFile(authFile, "utf-8");
        content.split("\n").map((c) => c.trim()).filter(Boolean).forEach((c) => authorizedChats.add(c));
      }

      const decision = evaluateTelegramChatAuth(authState, authorizedChats, chatId, msg.text, msg.chat.type);
      if (decision.action === "claimed") {
        await writeFile(authFile, chatId + "\n", { encoding: "utf-8", mode: 0o600 });
        await chmod(authFile, 0o600).catch(() => {});
        await sendMessage(token, chatId, "✅ Authentication successful! This bot is now locked to your account and will ignore messages from anyone else.");
        logger.info(`[Security] Agent "${runtime.def.name}" claimed by chat ${chatId}`);
        continue;
      }
      if (decision.action === "locked_now") {
        logger.error(`[Security] Too many failed /auth attempts on "${runtime.def.name}". Claiming locked until process restart.`);
        continue;
      }
      if (decision.action === "deny_unclaimed") {
        if (decision.mintedPin) {
          logger.warn(`[Security] Auth file is empty. Agent "${runtime.def.name}" requires an owner.`);
          logger.warn(`[Security] Send /auth ${decision.mintedPin}`);
        }
        if (!warnedChats.has(chatId)) {
          logger.warn(`[Security] Unauthorized access attempt on unclaimed bot from chat ${chatId}`);
          warnedChats.add(chatId);
          if (warnedChats.size > 100) {
            const first = warnedChats.keys().next().value;
            if (first !== undefined) warnedChats.delete(first);
          }
        }
        continue;
      }
      if (decision.action === "deny_unauthorized") {
        if (!warnedChats.has(chatId)) {
          logger.warn(`[Security] Ignoring messages from unauthorized chat ${chatId}. (Further attempts will be silently dropped)`);
          warnedChats.add(chatId);
          if (warnedChats.size > 100) {
            const first = warnedChats.keys().next().value;
            if (first !== undefined) warnedChats.delete(first);
          }
        }
        continue;
      }
      // --------------------------------------

      const sender = msg.from?.first_name ?? "User";
      logger.info(`[${runtime.def.name}] Message received from ${sender} (${msg.text.length} chars)`);

      const existing = chatState.get(chatId) ?? { pendingText: "", runId: 0, lastActivity: 0 };
      const combined = existing.pendingText ? `${existing.pendingText}\n\n${msg.text}` : msg.text;
      const nextState = {
        pendingText: combined,
        runId: existing.runId + 1,
        lastActivity: Date.now(),
      };
      chatState.set(chatId, nextState);

      // Evict idle chatState entries (no activity for 24h and not processing)
      if (chatState.size > MAX_TRACKED_CONVERSATIONS) {
        const cutoff = Date.now() - 24 * 60 * 60 * 1000;
        for (const [id, st] of chatState) {
          if (st.lastActivity < cutoff && !processing.has(id) && !st.pendingText) {
            chatState.delete(id);
          }
        }
      }

      const client = new TelegramClient(token);

      if (processing.has(chatId)) {
        await client
          .sendText(chatId, "Got it, let me reconsider with the new context...")
          .catch(() => {});
      } else {
        void processChat(chatId, client);
      }
    }
  }
}

/** Setup a Telegram agent: verify token, clear webhook, log info. */
export async function setupTelegram(agent: AgentDef): Promise<void> {
  const token = getToken(agent);
  const botInfo = await getMe(token);
  const llmDesc = `${agent.config.llm.provider}/${agent.config.llm.model}${agent.config.llm.baseUrl ? ` @ ${agent.config.llm.baseUrl}` : ""}`;
  logger.info(
    `  ${agent.name} → @${botInfo.username} (${botInfo.first_name}) — ${agent.dir}`,
  );
  logger.info(`    LLM: ${llmDesc}`);
  logger.info(`    max_iterations: ${agent.config.maxIterations ?? 20}`);
  await deleteWebhook(token);
  logger.info(`  Webhook cleared for @${botInfo.username}, using long-polling`);
}
