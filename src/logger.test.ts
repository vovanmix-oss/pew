import { describe, it, expect } from "vitest";
import { getLogger, redactSensitiveLog } from "./logger.ts";

describe("getLogger", () => {
  it("returns an object with info, warn, error, debug methods", () => {
    const logger = getLogger();
    expect(logger).toBeDefined();
    expect(typeof logger.info).toBe("function");
    expect(typeof logger.warn).toBe("function");
    expect(typeof logger.error).toBe("function");
    expect(typeof logger.debug).toBe("function");
  });

  it("returns same instance on multiple calls", () => {
    const a = getLogger();
    const b = getLogger();
    expect(a).toBe(b);
  });

  it("methods can be called without throwing", () => {
    const logger = getLogger();
    expect(() => logger.info("test")).not.toThrow();
    expect(() => logger.warn("test")).not.toThrow();
    expect(() => logger.error("test")).not.toThrow();
    expect(() => logger.debug("test")).not.toThrow();
  });

  it("methods accept optional meta", () => {
    const logger = getLogger();
    expect(() => logger.info("msg", { key: "value" })).not.toThrow();
  });

  it("redacts Telegram bot tokens in standalone and Bot API URL forms", () => {
    const tok = "123456789:AAHfiqksKZ8WmR2zabc1234567890abcdef";
    expect(redactSensitiveLog(`token=${tok}`)).not.toContain(tok);
    expect(redactSensitiveLog(`token=${tok}`)).toContain("[REDACTED_BOT_TOKEN]");
    expect(redactSensitiveLog(`POST https://api.telegram.org/bot${tok}/sendMessage`)).toBe(
      "POST https://api.telegram.org/bot[REDACTED_BOT_TOKEN]/sendMessage",
    );
  });
});
