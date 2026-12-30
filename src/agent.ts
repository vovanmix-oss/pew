import { complete, getModel } from "@mariozechner/pi-ai";
import type { Model } from "@mariozechner/pi-ai";
import type {
  Message,
  TextContent,
  ToolCall,
  KnownProvider,
  LLMResponse,
  AgentDef,
  AppConfig,
  AgentContext,
  LLMConfig,
} from "./types.ts";
import { TOOLS, executeTool, MAX_SUBAGENT_DEPTH, MAX_SUBAGENTS_PER_TURN } from "./tools.ts";
import { buildSystemPrompt } from "./memory.ts";
import { compactIfNeeded } from "./compaction.ts";
import { getLogger } from "./logger.ts";
import { isInfrastructureError, LlmInfrastructureError } from "./llm-errors.ts";

const logger = getLogger();

const LLM_CALL_MAX_RETRIES = 3;
const LLM_CALL_INITIAL_BACKOFF_MS = 1000;
const LLM_CALL_MAX_BACKOFF_MS = 30_000;

/**
 * Transparent retries for transient model API / network errors.
 * Does not mutate the conversation; throws LlmInfrastructureError when exhausted.
 */
export async function withLlmInfraRetry<T>(context: string, run: () => Promise<T>): Promise<T> {
  let backoff = LLM_CALL_INITIAL_BACKOFF_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (err) {
      if (!isInfrastructureError(err)) {
        throw err;
      }
      if (attempt >= LLM_CALL_MAX_RETRIES) {
        logger.error(`[llm] request failed after ${LLM_CALL_MAX_RETRIES} retries (${context})`, err);
        const msg = err instanceof Error ? err.message : String(err);
        throw new LlmInfrastructureError(
          `LLM request failed after retries (${context}): ${msg}`,
          { cause: err },
        );
      }
      const wait = Math.min(backoff, LLM_CALL_MAX_BACKOFF_MS);
      logger.warn(`[llm] ${context} attempt ${attempt + 1} failed, retrying in ${wait}ms`, err);
      await new Promise((r) => setTimeout(r, wait));
      backoff = Math.min(backoff * 2, LLM_CALL_MAX_BACKOFF_MS);
    }
  }
}

/**
 * Get tools available to the agent. At max sub-agent depth, spawn_sub_agent is excluded
 * (no infinite spawning at max depth).
 */
function getToolsForContext(ctx?: AgentContext): typeof TOOLS {
  const depth = ctx?.subAgentDepth ?? 0;
  const spawned = ctx?.subAgentBudget?.count ?? 0;
  if (depth >= MAX_SUBAGENT_DEPTH || spawned >= MAX_SUBAGENTS_PER_TURN) {
    return TOOLS.filter((t) => t.name !== "spawn_sub_agent");
  }
  return TOOLS;
}

/** Build a custom Model for OpenAI-compatible endpoints (Ollama, LM Studio, vLLM, etc.). */
function buildCustomModel(llm: LLMConfig): Model<"openai-completions"> {
  return {
    id: llm.model,
    name: llm.model,
    api: "openai-completions",
    provider: "custom",
    baseUrl: llm.baseUrl!,
    reasoning: false,
    input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 128000,
    maxTokens: 32768,
  };
}

/** Resolve the LLM model from config. Uses custom model when baseUrl is set. */
function getModelFromLLMConfig(llm: LLMConfig) {
  if (llm.baseUrl) {
    return buildCustomModel(llm);
  }
  return getModel(
    llm.provider as KnownProvider,
    llm.model as Parameters<typeof getModel>[1],
  );
}

/**
 * Call the LLM and parse the response into a convenient shape.
 */
async function callLLM(
  llm: LLMConfig,
  systemPrompt: string,
  messages: Message[],
  tools: typeof TOOLS,
): Promise<LLMResponse> {
  const model = getModelFromLLMConfig(llm);
  const apiKey =
    llm.api_key ?? (llm.baseUrl ? "dummy" : undefined);
  const options = apiKey !== undefined ? { apiKey } : undefined;
  const result = await withLlmInfraRetry("callLLM", async () => {
    const res = await complete(model, { systemPrompt, messages, tools }, options);
    if (res.stopReason === "error") {
      const errMsg =
        (res as { errorMessage?: string }).errorMessage ?? "Unknown LLM error";
      if (isInfrastructureError(new Error(errMsg))) {
        throw new Error(errMsg);
      }
    }
    return res;
  });

  const text = result.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("");

  const toolCalls = result.content
    .filter((c): c is ToolCall => c.type === "toolCall")
    .map((c) => ({ id: c.id, name: c.name, arguments: c.arguments ?? {} }));

  return {
    message: result,
    text,
    toolCalls,
    usage: result.usage,
    stopReason: result.stopReason,
  };
}

/**
 * Call the LLM for a single text completion (no tools). Used by heartbeat distillation.
 */
export async function callLLMForText(
  llm: LLMConfig,
  systemPrompt: string,
  userMessage: string,
): Promise<string> {
  const model = getModelFromLLMConfig(llm);
  const apiKey =
    llm.api_key ?? (llm.baseUrl ? "dummy" : undefined);
  const options = apiKey !== undefined ? { apiKey } : undefined;
  const result = await withLlmInfraRetry("callLLMForText", async () => {
    const res = await complete(
      model,
      {
        systemPrompt,
        messages: [{ role: "user" as const, content: userMessage, timestamp: Date.now() }],
        tools: [],
      },
      options,
    );
    if (res.stopReason === "error") {
      const errMsg =
        (res as { errorMessage?: string }).errorMessage ?? "Unknown LLM error";
      if (isInfrastructureError(new Error(errMsg))) {
        throw new Error(errMsg);
      }
    }
    return res;
  });
  return result.content
    .filter((c): c is TextContent => c.type === "text")
    .map((c) => c.text)
    .join("");
}

const MAX_CONVERSATION_MESSAGES = 100;

const PRUNING = {
  keepRecentMessages: 6,
  softTrimMaxChars: 4000,
  softTrimHead: 1500,
  softTrimTail: 1500,
} as const;

const TOOL_CALL_FLUSH_INTERVAL_MS = 30_000;

/**
 * Aggregates tool calls and sends a single message to the client every 30 seconds.
 * These messages are sent only to the transport (e.g. Telegram) and are NOT added
 * to the conversation/LLM context.
 */
function createToolCallAggregator(sendMessage?: (text: string) => void | Promise<void>): {
  record: (toolName: string) => void;
} {
  const counts = new Map<string, number>();
  let lastFlushTime = 0;

  async function flush(): Promise<void> {
    if (counts.size === 0 || !sendMessage) return;
    const parts = [...counts.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([name, n]) => `${name}: ${n}×`);
    const text = `[tools] ${parts.join("; ")}`;
    counts.clear(); // Reset to 0 so we don't accumulate between flushes
    lastFlushTime = Date.now();
    await Promise.resolve(sendMessage(text)).catch(() => {});
  }

  function record(toolName: string): void {
    counts.set(toolName, (counts.get(toolName) ?? 0) + 1);
    const now = Date.now();
    if (lastFlushTime === 0) lastFlushTime = now;
    if (now - lastFlushTime >= TOOL_CALL_FLUSH_INTERVAL_MS) {
      void flush();
    }
  }

  return { record };
}

/**
 * Prune old tool results to keep context lean.
 * Keeps recent messages untouched, trims older tool results.
 */
function pruneOldToolResults(messages: Message[]): void {
  const pruneUpTo = Math.max(0, messages.length - PRUNING.keepRecentMessages);

  for (let i = 0; i < pruneUpTo; i++) {
    const msg = messages[i];
    if (msg.role !== "toolResult") continue;
    for (const block of msg.content) {
      if (block.type === "text" && block.text.length > PRUNING.softTrimMaxChars) {
        const head = block.text.slice(0, PRUNING.softTrimHead);
        const tail = block.text.slice(-PRUNING.softTrimTail);
        const trimmed = block.text.length - PRUNING.softTrimHead - PRUNING.softTrimTail;
        (block as { text: string }).text = `${head}\n\n... [${trimmed} chars trimmed] ...\n\n${tail}`;
      }
    }
  }
}

export interface AgentRunResult {
  readonly response: string;
  readonly iterations: number;
  readonly toolCalls: number;
}

/**
 * Run the agent loop: think → act → observe, repeat.
 *
 * Mutates `conversation` in place: appends the new user message and, when the
 * turn completes, a single assistant message with the final text. Tool calls,
 * tool results, and in-turn system hints use a temporary scratchpad so large
 * tool payloads are not kept in permanent history.
 */
export async function runAgentLoop(
  config: AppConfig,
  agent: AgentDef,
  conversation: Message[],
  userMessage: string,
  ctx?: AgentContext,
): Promise<AgentRunResult> {
  const effectiveCtx: AgentContext = ctx?.subAgentBudget
    ? ctx
    : { ...ctx, subAgentBudget: { count: 0 } };
  const systemPrompt = await buildSystemPrompt(agent, effectiveCtx);

  if (effectiveCtx.subAgentTask != null) {
    logger.info(`[subagent] ${agent.name} starting`, {
      task: effectiveCtx.subAgentTask,
      contextFiles: effectiveCtx.subAgentContextFiles ?? [],
      systemPromptChars: systemPrompt.length,
    });
  }

  if (conversation.length > MAX_CONVERSATION_MESSAGES) {
    conversation.splice(0, conversation.length - MAX_CONVERSATION_MESSAGES);
  }

  conversation.push({
    role: "user" as const,
    content: userMessage,
    timestamp: Date.now(),
  });

  await compactIfNeeded(config, agent, conversation, systemPrompt, effectiveCtx);

  const turnContext: Message[] = structuredClone(conversation);

  const sendToolSummary =
    effectiveCtx.client && effectiveCtx.conversationId
      ? (text: string) => effectiveCtx.client!.sendText(effectiveCtx.conversationId!, text).catch(() => {})
      : undefined;
  const toolAggregator = createToolCallAggregator(sendToolSummary);

  let iterations = 0;
  let totalToolCalls = 0;
  let finalResponse = "";
  let done = false;

  const maxIterations = agent.config.maxIterations ?? 20;
  while (!done && iterations < maxIterations) {
    await compactIfNeeded(config, agent, turnContext, systemPrompt, effectiveCtx);
    const tools = getToolsForContext(effectiveCtx);

    iterations++;

    if (iterations > 3) {
      pruneOldToolResults(turnContext);
    }

    const budgetWarning =
      iterations >= maxIterations - 2
        ? `\n\n[SYSTEM: You are on iteration ${iterations} of ${maxIterations}. You MUST respond with your final answer NOW.]`
        : iterations >= maxIterations - 5
          ? `\n\n[SYSTEM: Iteration ${iterations}/${maxIterations}. Start wrapping up.]`
          : "";

    const messagesForLLM: Message[] = budgetWarning
      ? [
          ...turnContext,
          { role: "user" as const, content: budgetWarning, timestamp: Date.now() },
        ]
      : turnContext;

    const llmResponse = await callLLM(agent.config.llm, systemPrompt, messagesForLLM, tools);

    if (llmResponse.stopReason === "error") {
      const errMsg = llmResponse.message.errorMessage ?? llmResponse.text ?? "Unknown LLM error";
      if (isInfrastructureError(new Error(errMsg))) {
        throw new LlmInfrastructureError(errMsg);
      }
      logger.warn(`  [loop] LLM stopReason=error: ${errMsg}`);
      turnContext.push({
        role: "user" as const,
        content: `[SYSTEM: The model returned an error: ${errMsg}. Do not give up: try another approach, simplify the task, or explain what failed and what the user can do next. Continue until you can reply with a clear final message (no tool calls).]`,
        timestamp: Date.now(),
      });
      continue;
    }

    if (llmResponse.toolCalls.length > 0) {
      turnContext.push(llmResponse.message);

      for (const tc of llmResponse.toolCalls) {
        totalToolCalls++;

        logger.info(
          `  [tool] ${tc.name}(${JSON.stringify(tc.arguments).slice(0, 100)})`,
        );

        toolAggregator.record(tc.name);

        let toolResult: Awaited<ReturnType<typeof executeTool>>;
        try {
          toolResult = await executeTool(config, tc.id, tc.name, tc.arguments, agent, effectiveCtx);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          logger.error(`  [tool] ${tc.name} execute threw`, err);
          toolResult = { result: `Tool execution crashed: ${msg}`, error: true };
        }

        turnContext.push({
          role: "toolResult" as const,
          toolCallId: tc.id,
          toolName: tc.name,
          content: [{ type: "text" as const, text: toolResult.result }],
          isError: toolResult.error ?? false,
          timestamp: Date.now(),
        });

        if (toolResult.error) {
          turnContext.push({
            role: "user" as const,
            content: `[SYSTEM: Tool "${tc.name}" reported failure. Analyze the error, try a different tool or arguments, or proceed without tools — do not stop until you send a useful final text reply to the user.]`,
            timestamp: Date.now(),
          });
        }
      }
    } else if (llmResponse.text) {
      finalResponse = llmResponse.text;
      done = true;
      conversation.push({
        role: "assistant" as const,
        content: [{ type: "text" as const, text: finalResponse }],
        timestamp: Date.now(),
      } as Message);
    } else {
      turnContext.push({
        role: "user" as const,
        content: `[SYSTEM: The model returned no text and no tool calls. Either call tools to make progress or reply with text explaining the situation. You must end with a normal text response.]`,
        timestamp: Date.now(),
      });
    }

    if (llmResponse.usage) {
      logger.info(
        `  [loop] iter=${iterations} tools=${llmResponse.toolCalls.length} in=${llmResponse.usage.input} out=${llmResponse.usage.output} cost=$${llmResponse.usage.cost?.total?.toFixed(4) ?? "?"}`,
      );
    }
  }

  if (!done) {
    finalResponse = `(Reached max iterations: ${maxIterations})`;
    conversation.push({
      role: "assistant" as const,
      content: [{ type: "text" as const, text: finalResponse }],
      timestamp: Date.now(),
    } as Message);
  }

  return { response: finalResponse, iterations, toolCalls: totalToolCalls };
}
