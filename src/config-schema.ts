import { Type, type Static } from "@sinclair/typebox";
import { Assert } from "@sinclair/typebox/value";

/** Raw config schema: matches config.json structure before resolution. */
const RawLLMEntrySchema = Type.Object({
  provider: Type.Optional(Type.String()),
  model: Type.String(),
  base_url: Type.Optional(Type.String()),
  base_url_env: Type.Optional(Type.String()),
  api_key: Type.Optional(Type.String()),
  api_key_env: Type.Optional(Type.String()),
});

const RawConfigBlockSchema = Type.Object({
  llm: RawLLMEntrySchema,
  max_context_tokens: Type.Optional(Type.Integer({ minimum: 1000, maximum: 2_000_000 })),
  compaction_threshold_percent: Type.Optional(Type.Number()),
  max_iterations: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});

const RawClientEntrySchema = Type.Object({
  type: Type.String(),
  token: Type.Optional(Type.String()),
  token_env: Type.Optional(Type.String()),
});

export const AGENT_NAME_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$";
export const AGENT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const RawAgentEntrySchema = Type.Object({
  name: Type.String({ pattern: AGENT_NAME_PATTERN }),
  client: RawClientEntrySchema,
  config: RawConfigBlockSchema,
});

export const RawConfigSchema = Type.Object({
  agents: Type.Array(RawAgentEntrySchema),
  subagent: Type.Optional(
    Type.Object({
      config: RawConfigBlockSchema,
    }),
  ),
  heartbeat_cron: Type.Optional(Type.String()),
});

export type RawConfig = Static<typeof RawConfigSchema>;

/** Validates parsed JSON and returns typed config. Throws on invalid config. */
export function validateRawConfig(value: unknown, filePath = "config.json"): RawConfig {
  try {
    Assert(RawConfigSchema, value);
    const typed = value as RawConfig;
    const seenNames = new Set<string>();
    for (const entry of typed.agents) {
      if (!AGENT_NAME_RE.test(entry.name)) {
        throw new Error(
          `Invalid agent name "${entry.name}". Agent names must match ${AGENT_NAME_RE.toString()}.`,
        );
      }
      const lower = entry.name.toLowerCase();
      if (seenNames.has(lower)) {
        throw new Error(`Duplicate agent name "${entry.name}" (case-insensitive collision).`);
      }
      seenNames.add(lower);
    }
    return typed;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`${filePath}: ${msg}`);
  }
}
