import { describe, it, expect } from "vitest";
import {
  estimateTokenCount,
  estimateContextTokens,
} from "./compaction.ts";
import type { Message } from "./types.ts";

describe("estimateTokenCount", () => {
  it("estimates ~4 chars per token", () => {
    expect(estimateTokenCount("")).toBe(0);
    expect(estimateTokenCount("abcd")).toBe(1);
    expect(estimateTokenCount("a".repeat(40))).toBe(10);
  });

  it("rounds up for partial tokens", () => {
    expect(estimateTokenCount("ab")).toBe(1);
    expect(estimateTokenCount("abcde")).toBe(2);
  });
});

describe("estimateContextTokens", () => {
  it("includes system prompt tokens", () => {
    const sys = "You are a helpful assistant.";
    const tokens = estimateContextTokens(sys, []);
    expect(tokens).toBeGreaterThanOrEqual(estimateTokenCount(sys));
  });

  it("includes user message tokens", () => {
    const sys = "";
    const messages: Message[] = [
      {
        role: "user",
        content: "Hello, how are you?",
        timestamp: Date.now(),
      },
    ];
    const tokens = estimateContextTokens(sys, messages);
    expect(tokens).toBeGreaterThan(0);
  });

  it("includes assistant message tokens", () => {
    const sys = "";
    const messages: Message[] = [
      {
        role: "assistant",
        content: [{ type: "text", text: "I am fine, thanks!" }],
        timestamp: Date.now(),
      } as Message,
    ];
    const tokens = estimateContextTokens(sys, messages);
    expect(tokens).toBeGreaterThan(0);
  });

  it("includes tool result tokens", () => {
    const sys = "";
    const messages: Message[] = [
      {
        role: "toolResult",
        content: [{ type: "text", text: "Tool output here" }],
        timestamp: Date.now(),
      } as Message,
    ];
    const tokens = estimateContextTokens(sys, messages);
    expect(tokens).toBeGreaterThan(0);
  });

  it("adds overhead per message", () => {
    const emptySys = "";
    const emptyMsg: Message[] = [
      { role: "user", content: "", timestamp: Date.now() },
    ];
    const withContent: Message[] = [
      { role: "user", content: "x", timestamp: Date.now() },
    ];
    const emptyTokens = estimateContextTokens(emptySys, emptyMsg);
    const contentTokens = estimateContextTokens(emptySys, withContent);
    expect(contentTokens).toBeGreaterThan(emptyTokens);
  });
});
