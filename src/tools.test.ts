import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, rm } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import {
  executeTool,
  TOOLS,
  MAX_SUBAGENT_DEPTH,
  MAX_SUBAGENTS_PER_TURN,
  MAX_WEB_FETCH_BYTES,
  readResponseTextWithLimit,
} from "./tools.ts";
import { validateSafeUrl } from "./url-sanitizer.ts";
import type { AppConfig, AgentDef, AgentContext } from "./types.ts";
import { ClientType } from "./types.ts";

const minimalConfig: AppConfig = {
  heartbeatCron: "*/30 * * * *",
  agents: [],
  cronSchedulePath: "/tmp/cron.json",
};

function createAgent(dir: string): AgentDef {
  return {
    name: "test-agent",
    client: { type: ClientType.Telegram, token: "" },
    dir,
    config: {
      llm: { provider: "test", model: "test" },
      maxContextTokens: 128000,
      maxIterations: 20,
    },
  };
}

describe("TOOLS", () => {
  it("includes remember, web_fetch, spawn_sub_agent", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toContain("remember");
    expect(names).toContain("web_fetch");
    expect(names).toContain("spawn_sub_agent");
  });

  it("includes pi-coding-agent tools", () => {
    const names = TOOLS.map((t) => t.name);
    expect(names).toContain("read");
    expect(names).toContain("edit");
    expect(names).toContain("write");
    expect(names).toContain("bash");
  });
});

describe("MAX_SUBAGENT_DEPTH", () => {
  it("is a positive number", () => {
    expect(MAX_SUBAGENT_DEPTH).toBeGreaterThan(0);
  });
});

describe("executeTool", () => {
  it("remember: saves note to memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "remember",
        { note: "User prefers dark mode" },
        agent,
      );
      expect(result.error).toBeUndefined();
      expect(result.result).toContain("Saved");
      const { readFile } = await import("fs/promises");
      const mem = await readFile(join(dir, "MEMORY.md"), "utf-8");
      expect(mem).toContain("User prefers dark mode");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("remember: returns error for empty note", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "remember",
        { note: "" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("non-empty");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("remember: trims whitespace-only note", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "remember",
        { note: "   \n  " },
        agent,
      );
      expect(result.error).toBe(true);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("spawn_sub_agent: returns error at max depth", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const ctx: AgentContext = {
        subAgentDepth: MAX_SUBAGENT_DEPTH,
      };
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "spawn_sub_agent",
        { task: "Do something" },
        agent,
        ctx,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("depth limit");
      expect(result.result).toContain(String(MAX_SUBAGENT_DEPTH));
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("spawn_sub_agent: returns error when task is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "spawn_sub_agent",
        { task: "" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("task");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: returns error for empty url", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("url");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks localhost (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://localhost/admin" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks 127.0.0.1 (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://127.0.0.1:8080/" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks cloud metadata IP 169.254.169.254 (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://169.254.169.254/latest/meta-data/" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks private IP 192.168.1.1 (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://192.168.1.1/" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks file:// protocol", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "file:///etc/passwd" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("http and https");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks gopher protocol", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "gopher://localhost:1234/_" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("http and https");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks decimal IP hostname 2130706433 (SSRF bypass)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://2130706433/" },
        agent,
      );
      expect(result.error).toBe(true);
      // URL parser normalizes 2130706433 to 127.0.0.1; we block via IP check
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks carrier-grade NAT 100.64.0.1 (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "web_fetch",
        { url: "http://100.64.0.1/" },
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("private, loopback, or internal");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("web_fetch: blocks IPv6 loopback, mapped IPv4, link-local, ULA, NAT64, and zone indices (SSRF)", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const blockedUrls = [
        "http://[::1]:8080/admin",
        "http://[::]/",
        "http://[::ffff:127.0.0.1]/",
        "http://[::ffff:100.64.0.1]/",
        "http://[::ffff:169.254.169.254]/latest/meta-data/",
        "http://[fe80::1]/",
        "http://[fc00::1]/",
        "http://[fd12:3456:789a::1]/",
        "http://[fe80::1%25en0]/",
        "http://[fe80::1%en0]/",
        "http://[64:ff9b::127.0.0.1]/",
        "http://[::127.0.0.1]/",
      ];
      for (const badUrl of blockedUrls) {
        const result = await executeTool(
          minimalConfig,
          "call-ipv6",
          "web_fetch",
          { url: badUrl },
          agent,
        );
        expect(result.error, `Expected ${badUrl} to be blocked`).toBe(true);
        expect(result.result).toContain("private, loopback, or internal");
      }
      // Global unicast IPv6 remains valid at URL validation stage
      expect(validateSafeUrl("https://[2606:4700:4700::1111]/dns-query")).toBe(
        "https://[2606:4700:4700::1111]/dns-query",
      );
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("readResponseTextWithLimit: caps streamed response body at MAX_WEB_FETCH_BYTES and cancels stream", async () => {
    const chunkSize = 262_144; // 256 KB
    let chunksPulled = 0;
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled++;
        if (chunksPulled > 20) {
          controller.close();
          return;
        }
        controller.enqueue(new Uint8Array(chunkSize).fill(65)); // 'A'
      },
      cancel() {
        cancelled = true;
      },
    });
    const text = await readResponseTextWithLimit({ body: stream }, MAX_WEB_FETCH_BYTES);
    expect(Buffer.byteLength(text, "utf-8")).toBe(MAX_WEB_FETCH_BYTES);
    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(5);
  });

  it("spawn_sub_agent: enforces MAX_SUBAGENTS_PER_TURN shared budget across root turn", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const ctx: AgentContext = {
        subAgentDepth: 0,
        subAgentBudget: { count: MAX_SUBAGENTS_PER_TURN },
      };
      const result = await executeTool(
        minimalConfig,
        "call-cap",
        "spawn_sub_agent",
        { task: "Exceed per-turn spawn cap" },
        agent,
        ctx,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain(`limit of ${MAX_SUBAGENTS_PER_TURN}`);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("returns error for unknown tool", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-tools-"));
    try {
      const agent = createAgent(dir);
      const result = await executeTool(
        minimalConfig,
        "call-1",
        "nonexistent_tool",
        {},
        agent,
      );
      expect(result.error).toBe(true);
      expect(result.result).toContain("Unknown");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
