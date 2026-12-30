/**
 * Context compaction — summarize older conversation to stay within token limits.
 *
 * Best practice (per OpenAI/Claude docs, production guides):
 * - Trigger at 80–90% of max context to reserve headroom for model output.
 * - Replace older messages with an LLM-generated summary that preserves key facts and state.
 *
 * Context calculation (used for auto-compaction, /compact message, /context command):
 * - Includes system prompt (identity, Memory, skills, guidelines) + conversation messages.
 * - Does NOT include automated Telegram messages (e.g. "Got it, let me reconsider...",
 *   "[tool was called]", "[Context compacted...]") — those are sent via client.sendText
 *   only and never pushed to the conversation array.
 */
import type { Message, AgentDef, AppConfig, AgentContext } from "./types.ts";
import { callLLMForText } from "./agent.ts";
import { getLogger } from "./logger.ts";

const logger = getLogger();

/** ~4 chars per token is a reasonable heuristic for English text and code. */
const CHARS_PER_TOKEN = 4;

/** Estimate token count from text length. Cross-provider approximation. */
export function estimateTokenCount(text: string): number {
  return Math.ceil(text.length / CHARS_PER_TOKEN);
}

/** Estimate tokens for a single message (role + content). */
function messageTokenEstimate(msg: Message): number {
  let text = "";
  if (msg.role === "user" && typeof msg.content === "string") {
    text = msg.content;
  } else if (msg.role === "assistant" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "text") text += block.text;
    }
  } else if (msg.role === "toolResult" && Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block.type === "text") text += block.text;
    }
  }
  // Add overhead for role, structure, etc. (~10 tokens per message)
  return estimateTokenCount(text) + 10;
}

/** Estimate total tokens for system prompt + all messages. */
export function estimateContextTokens(
  systemPrompt: string,
  messages: Message[],
): number {
  let total = estimateTokenCount(systemPrompt);
  for (const msg of messages) {
    total += messageTokenEstimate(msg);
  }
  return total;
}

/** Get total character count of system prompt + all message content. */
function contextCharCount(systemPrompt: string, messages: Message[]): number {
  let total = systemPrompt.length;
  for (const msg of messages) {
    if (msg.role === "user" && typeof msg.content === "string") {
      total += msg.content.length;
    } else if (
      (msg.role === "assistant" || msg.role === "toolResult") &&
      Array.isArray(msg.content)
    ) {
      for (const block of msg.content) {
        if (block.type === "text") total += block.text.length;
      }
    }
  }
  return total;
}

/** Number of recent messages to keep untouched during compaction. */
const KEEP_RECENT = 8;

/**
 * Compact the conversation by summarizing older messages into a single user message.
 * Mutates the conversation array in place. Keeps the last KEEP_RECENT messages.
 */
export async function compactConversation(
  config: AppConfig,
  agent: AgentDef,
  conversation: Message[],
  ctx?: AgentContext,
): Promise<void> {
  if (conversation.length <= KEEP_RECENT) {
    return;
  }

  const toSummarize = conversation.slice(0, conversation.length - KEEP_RECENT);
  const recent = conversation.slice(-KEEP_RECENT);

  const conversationText = toSummarize
    .map((m) => {
      if (m.role === "user" && typeof m.content === "string") {
        return `User: ${m.content}`;
      }
      if (m.role === "assistant" && Array.isArray(m.content)) {
        const text = m.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("");
        return `Assistant: ${text}`;
      }
      if (m.role === "toolResult" && Array.isArray(m.content)) {
        const text = m.content
          .filter((c): c is { type: "text"; text: string } => c.type === "text")
          .map((c) => c.text)
          .join("");
        return `[Tool result]: ${text.slice(0, 500)}${text.length > 500 ? "..." : ""}`;
      }
      return "";
    })
    .filter(Boolean)
    .join("\n\n");

  const summarizerPrompt = `Summarize this conversation concisely. Preserve key facts, decisions, user preferences, and any context needed for the assistant to continue the conversation naturally. Keep it under 500 words. Output only the summary, no preamble.

Conversation:
${conversationText}`;

  const llm = agent.config.llm;
  let summary: string;
  try {
    summary = await callLLMForText(llm, "", summarizerPrompt);
  } catch (err) {
    logger.error(`[${agent.name}] Compaction summarization failed`, err);
    // Fallback: truncate instead of summarizing
    summary = `[Previous conversation: ${toSummarize.length} messages. Summary failed—older context discarded.]`;
  }

  const summaryMessage: Message = {
    role: "user" as const,
    content: `[Summary of earlier conversation]\n${summary.trim()}`,
    timestamp: Date.now(),
  };

  conversation.length = 0;
  conversation.push(summaryMessage, ...recent);

  logger.info(
    `[${agent.name}] Compacted ${toSummarize.length} messages into summary; kept ${recent.length} recent`,
  );
}

/**
 * Check if compaction should run and run it if so.
 * Uses agent's maxContextTokens and compactionThresholdPercent.
 */
export async function compactIfNeeded(
  config: AppConfig,
  agent: AgentDef,
  conversation: Message[],
  systemPrompt: string,
  ctx?: AgentContext,
): Promise<void> {
  const maxTokens = agent.config.maxContextTokens ?? 128_000;
  const thresholdPercent = agent.config.compactionThresholdPercent ?? 85;
  const thresholdTokens = Math.floor((maxTokens * thresholdPercent) / 100);

  const estimated = estimateContextTokens(systemPrompt, conversation);
  if (estimated >= thresholdTokens) {
    logger.info(
      `[${agent.name}] Context at ~${estimated} tokens (threshold ${thresholdTokens}), compacting`,
    );
    const oldTokens = estimated;
    const oldChars = contextCharCount(systemPrompt, conversation);
    await compactConversation(config, agent, conversation, ctx);
    const newTokens = estimateContextTokens(systemPrompt, conversation);
    const newChars = contextCharCount(systemPrompt, conversation);
    if (ctx?.client && ctx.conversationId) {
      const msg = `[Context compacted to stay within limits: ~${oldTokens.toLocaleString()} → ~${newTokens.toLocaleString()} tokens (${oldChars.toLocaleString()} → ${newChars.toLocaleString()} chars)]`;
      await ctx.client.sendText(ctx.conversationId, msg).catch(() => {});
    }
  }
}
