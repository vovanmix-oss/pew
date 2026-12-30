import { describe, it, expect } from "vitest";
import { isInfrastructureError, LlmInfrastructureError } from "./llm-errors.ts";

describe("isInfrastructureError", () => {
  it("is true for LlmInfrastructureError", () => {
    expect(isInfrastructureError(new LlmInfrastructureError("x"))).toBe(true);
  });

  it("is true for messages containing 503 and rate limit patterns", () => {
    expect(
      isInfrastructureError(new Error("Request failed: 503 — service unavailable")),
    ).toBe(true);
    expect(
      isInfrastructureError(new Error("Error 429: rate limit exceeded")),
    ).toBe(true);
  });

  it("is true for provider overload / edge status codes in plain strings", () => {
    expect(isInfrastructureError(new Error("529 Overloaded"))).toBe(true);
    expect(isInfrastructureError(new Error("524 Gateway Timeout"))).toBe(true);
    expect(isInfrastructureError(new Error("502 Bad Gateway from upstream"))).toBe(true);
  });

  it("is true for network error codes on Error", () => {
    const e = new Error("read ECONNRESET");
    (e as Error & { code: string }).code = "ECONNRESET";
    expect(isInfrastructureError(e)).toBe(true);
  });

  it("is true for HTTP 500 on a plain object in the chain", () => {
    const apiErr = { message: "bad", status: 500 };
    const wrapper = new Error("wrapped", { cause: apiErr });
    expect(isInfrastructureError(wrapper)).toBe(true);
  });

  it("is false for typical tool/logic errors", () => {
    expect(isInfrastructureError(new Error("ENOENT: no such file"))).toBe(false);
    expect(isInfrastructureError(new Error("Tool returned invalid JSON"))).toBe(false);
  });
});
