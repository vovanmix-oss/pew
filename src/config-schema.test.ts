import { describe, it, expect } from "vitest";
import { validateRawConfig } from "./config-schema.ts";

describe("validateRawConfig", () => {
  const validConfig = {
    agents: [
      {
        name: "test-agent",
        client: { type: "telegram", token: "123:abc" },
        config: { llm: { model: "claude-sonnet-4" } },
      },
    ],
  };

  it("accepts valid config with minimal required fields", () => {
    const result = validateRawConfig(validConfig);
    expect(result.agents).toHaveLength(1);
    expect(result.agents[0].name).toBe("test-agent");
    expect(result.agents[0].client.type).toBe("telegram");
    expect(result.agents[0].config.llm.model).toBe("claude-sonnet-4");
  });

  it("accepts config with optional heartbeat_cron", () => {
    const config = { ...validConfig, heartbeat_cron: "*/15 * * * *" };
    const result = validateRawConfig(config);
    expect(result.heartbeat_cron).toBe("*/15 * * * *");
  });

  it("accepts config with optional subagent", () => {
    const config = {
      ...validConfig,
      subagent: {
        config: {
          llm: { model: "gpt-4", provider: "openai" },
          max_context_tokens: 64000,
        },
      },
    };
    const result = validateRawConfig(config);
    expect(result.subagent?.config.llm.model).toBe("gpt-4");
    expect(result.subagent?.config.max_context_tokens).toBe(64000);
  });

  it("accepts config with full LLM options", () => {
    const config = {
      agents: [
        {
          name: "agent",
          client: { type: "telegram", token: "x" },
          config: {
            llm: {
              provider: "anthropic",
              model: "claude-3",
              base_url: "https://api.example.com",
              base_url_env: "LLM_BASE_URL",
              api_key: "sk-xxx",
            },
            max_context_tokens: 128000,
            compaction_threshold_percent: 85,
            max_iterations: 20,
          },
        },
      ],
    };
    const result = validateRawConfig(config);
    expect(result.agents[0].config.llm.provider).toBe("anthropic");
    expect(result.agents[0].config.max_iterations).toBe(20);
  });

  it("throws on missing agents", () => {
    expect(() => validateRawConfig({})).toThrow(/required|agents/);
  });

  it("accepts empty agents array (schema allows it; loadConfig validates non-empty)", () => {
    const result = validateRawConfig({ agents: [] });
    expect(result.agents).toHaveLength(0);
  });

  it("throws on invalid agent structure (missing client)", () => {
    const invalid = {
      agents: [{ name: "a", config: { llm: { model: "x" } } }],
    };
    expect(() => validateRawConfig(invalid)).toThrow();
  });

  it("throws on invalid agent structure (missing llm.model)", () => {
    const invalid = {
      agents: [
        {
          name: "a",
          client: { type: "telegram", token: "x" },
          config: { llm: {} },
        },
      ],
    };
    expect(() => validateRawConfig(invalid)).toThrow(/required|model/);
  });

  it("throws on non-object input", () => {
    expect(() => validateRawConfig(null)).toThrow();
    expect(() => validateRawConfig("invalid")).toThrow();
    expect(() => validateRawConfig(123)).toThrow();
  });

  it("includes filePath in error message when provided", () => {
    try {
      validateRawConfig(null, "/path/to/config.json");
    } catch (e) {
      expect((e as Error).message).toContain("/path/to/config.json");
    }
  });

  it("rejects unsafe or malformed agent names", () => {
    for (const badName of ["", "../escape", "a/b", ".hidden", "-leading-dash", "a,b", "space name", "a".repeat(65)]) {
      expect(() =>
        validateRawConfig({
          agents: [
            {
              name: badName,
              client: { type: "telegram", token: "123:abc" },
              config: { llm: { model: "claude-sonnet-4" } },
            },
          ],
        }),
      ).toThrow();
    }
  });
});
