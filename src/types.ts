import type {
  Message,
  Tool,
  AssistantMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
  KnownProvider,
  Model,
  Api,
  Usage,
} from "@mariozechner/pi-ai";

// Re-export pi-ai types that the rest of the codebase needs
export type {
  Message,
  Tool,
  AssistantMessage,
  TextContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
  KnownProvider,
  Model,
  Api,
  Usage,
};

/** Supported client/transport types. Extensible for future bots (discord, slack, etc.). */
export const ClientType = {
  Telegram: "telegram",
} as const;

export type ClientTypeValue = (typeof ClientType)[keyof typeof ClientType];

/** Per-agent transport config. Discriminated by type for future extensibility. */
export type ClientConfig = {
  readonly type: typeof ClientType.Telegram;
  readonly token: string;
};

/** Channel-agnostic chat client used by the agent runtime. */
export interface ChatClient {
  sendText(conversationId: string, text: string): Promise<void>;
  sendTyping(conversationId: string): Promise<void>;
}

/** Optional per-run context passed into the agent loop and tools. */
export interface AgentContext {
  readonly client?: ChatClient;
  readonly conversationId?: string;
  /**
   * Current sub-agent depth, used to enforce a maximum nesting level
   * for spawn_sub_agent / run_subagent calls.
   */
  readonly subAgentDepth?: number;
  /**
   * When running as a sub-agent: task and context files for system prompt injection.
   * Used to build the Sub-Agent Context section for sub-agent runs.
   */
  readonly subAgentTask?: string;
  readonly subAgentContextFiles?: readonly string[];
  /**
   * Shared mutable counter enforcing a maximum total number of sub-agents
   * spawned across an entire root turn tree.
   */
  subAgentBudget?: { count: number };
}

/** Per-agent LLM config. When absent, the agent uses the global default. */
export interface LLMConfig {
  readonly provider: string;
  readonly model: string;
  /** Custom base URL for local / proxy LLMs. When set, any model ID is accepted. */
  readonly baseUrl?: string;
  /** API key from config.json (required for cloud providers). */
  readonly api_key?: string;
}

/**
 * Shared runtime config for agents and subagents.
 * Contains LLM settings and context/iteration limits.
 */
export interface AgentRuntimeConfig {
  readonly llm: LLMConfig;
  /**
   * Max context tokens to pass to the LLM. When exceeded, compaction is triggered.
   * Default: 128000 (common for Claude/GPT-4 class models).
   * Best practice: reserve 5–15% for output; compaction triggers at compactionThresholdPercent of this.
   */
  readonly maxContextTokens?: number;
  /**
   * Fraction (0–100) of maxContextTokens at which to auto-trigger compaction.
   * E.g. 85 = trigger when context reaches 85% of maxContextTokens.
   * Best practice: 80–90 (trigger before limit; reserve headroom for model output).
   * Default: 85.
   */
  readonly compactionThresholdPercent?: number;
  /** Max tool-call iterations per turn. Default: 20. */
  readonly maxIterations?: number;
}

/** One agent definition: a named workspace mapped to a single client/transport */
export interface AgentDef {
  readonly name: string;
  /** Transport config (e.g. Telegram bot). Sub-agents use token: "" since they don't poll. */
  readonly client: ClientConfig;
  readonly dir: string;
  /** Runtime config: LLM, context limits, iteration limits. */
  readonly config: AgentRuntimeConfig;
}

/** Top-level application config */
export interface AppConfig {
  /** Optional sub-agent config. When set, sub-agents use subagent.config instead of the parent's config. */
  readonly subagent?: { readonly config: AgentRuntimeConfig };
  /** Cron schedule for memory maintenance heartbeat (default: every 30 min). */
  readonly heartbeatCron: string;
  readonly agents: readonly AgentDef[];
  /** Path to cron schedule JSON (cron.json). Used by cron runner and cron tools. */
  readonly cronSchedulePath: string;
}

/** Parsed LLM response with convenience fields */
export interface LLMResponse {
  readonly message: AssistantMessage;
  readonly text: string;
  readonly toolCalls: ReadonlyArray<{
    readonly id: string;
    readonly name: string;
    readonly arguments: Record<string, unknown>;
  }>;
  readonly usage: Usage;
  readonly stopReason: AssistantMessage["stopReason"];
}

/** Tool execution outcome */
export interface ToolResult {
  readonly result: string;
  readonly error?: boolean;
}

/** Runtime state for a single agent */
export interface AgentRuntime {
  readonly def: AgentDef;
  readonly systemPrompt: string;
  readonly conversations: Map<string, Message[]>;
}
