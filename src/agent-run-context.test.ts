import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { withTypingWhile } from "./agent-run-context.ts";
import type { ChatClient } from "./types.ts";

describe("withTypingWhile", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("returns fn result when client is undefined", async () => {
    const r = await withTypingWhile(undefined, "1", async () => 42);
    expect(r).toBe(42);
  });

  it("invokes sendTyping periodically when client is set", async () => {
    const sendTyping = vi.fn().mockResolvedValue(undefined);
    const client: ChatClient = {
      sendText: vi.fn(),
      sendTyping,
    };

    const p = withTypingWhile(client, "chat-1", () => new Promise<number>((resolve) => setTimeout(() => resolve(7), 10_000)));

    await vi.advanceTimersByTimeAsync(0);
    expect(sendTyping).toHaveBeenCalledWith("chat-1");

    await vi.advanceTimersByTimeAsync(4000);
    expect(sendTyping.mock.calls.length).toBeGreaterThanOrEqual(2);

    await vi.advanceTimersByTimeAsync(10_000);
    await p;
  });
});
