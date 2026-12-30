import { describe, it, expect } from "vitest";
import { mkdtemp, writeFile, readFile, rm, stat, chmod } from "fs/promises";
import { join } from "path";
import { tmpdir } from "os";
import {
  parseLastHeartbeat,
  stripTimestamp,
  appendTimestamp,
  readMemory,
  writeMemory,
  appendMemory,
  readAgentPrompt,
  buildSystemPrompt,
} from "./memory.ts";
import type { AgentDef } from "./types.ts";
import { ClientType } from "./types.ts";

describe("parseLastHeartbeat", () => {
  it("returns null when no timestamp", () => {
    expect(parseLastHeartbeat("# Memory\n\nSome content")).toBeNull();
    expect(parseLastHeartbeat("")).toBeNull();
  });

  it("parses valid ISO timestamp", () => {
    const ts = "2025-03-07T12:00:00.000Z";
    const content = `# Memory\n\nContent\n\n<!-- last_heartbeat: ${ts} -->\n`;
    const result = parseLastHeartbeat(content);
    expect(result).toBeInstanceOf(Date);
    expect(result!.toISOString()).toBe(ts);
  });

  it("returns null for invalid timestamp", () => {
    const content = "<!-- last_heartbeat: not-a-date -->";
    expect(parseLastHeartbeat(content)).toBeNull();
  });
});

describe("stripTimestamp", () => {
  it("removes heartbeat comment", () => {
    const content = "Memory content\n\n<!-- last_heartbeat: 2025-03-07T12:00:00.000Z -->\n";
    expect(stripTimestamp(content)).toBe("Memory content");
  });

  it("returns content unchanged when no timestamp", () => {
    const content = "Just memory";
    expect(stripTimestamp(content)).toBe("Just memory");
  });
});

describe("appendTimestamp", () => {
  it("appends valid ISO timestamp", () => {
    const content = "Memory";
    const result = appendTimestamp(content);
    expect(result).toMatch(/Memory\n\n<!-- last_heartbeat: .+ -->/);
    const match = result.match(/last_heartbeat: (.+?) -->/);
    expect(match).toBeTruthy();
    const d = new Date(match![1]);
    expect(isNaN(d.getTime())).toBe(false);
  });
});

describe("readMemory / writeMemory", () => {
  it("returns empty string when file does not exist", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-mem-"));
    try {
      const content = await readMemory(dir);
      expect(content).toBe("");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("reads written content and enforces 0600 permissions on MEMORY.md", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-mem-"));
    try {
      const memPath = join(dir, "MEMORY.md");
      await writeFile(memPath, "old", { mode: 0o644 });
      await chmod(memPath, 0o644);
      await writeMemory(dir, "# Memory\n\nNote 1");
      const content = await readMemory(dir);
      expect(content).toBe("# Memory\n\nNote 1");
      const st = await stat(memPath);
      expect(st.mode & 0o777).toBe(0o600);
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("appendMemory", () => {
  it("creates MEMORY.md with note when empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-mem-"));
    try {
      await appendMemory(dir, "First note");
      const content = await readMemory(dir);
      expect(content).toContain("# Memory");
      expect(content).toContain("First note");
      expect(content).toMatch(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/);
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("appends to existing memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-mem-"));
    try {
      await writeMemory(dir, "# Memory\n\n### 2025-01-01 00:00:00\nOld note");
      await appendMemory(dir, "New note");
      const content = await readMemory(dir);
      expect(content).toContain("Old note");
      expect(content).toContain("New note");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("readAgentPrompt", () => {
  it("reads SOUL.md when present", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-agent-"));
    try {
      await writeFile(join(dir, "SOUL.md"), "# Soul prompt");
      await writeFile(join(dir, "agent.md"), "# Legacy prompt");
      const prompt = await readAgentPrompt(dir);
      expect(prompt).toBe("# Soul prompt");
    } finally {
      await rm(dir, { recursive: true });
    }
  });

  it("falls back to agent.md when SOUL.md missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-agent-"));
    try {
      await writeFile(join(dir, "agent.md"), "# Legacy prompt");
      const prompt = await readAgentPrompt(dir);
      expect(prompt).toBe("# Legacy prompt");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});

describe("buildSystemPrompt", () => {
  it("builds prompt with identity and memory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pew-agent-"));
    try {
      await writeFile(join(dir, "agent.md"), "# Test Agent");
      await writeMemory(dir, "Remember: user likes cats");
      const agent: AgentDef = {
        name: "test",
        client: { type: ClientType.Telegram, token: "" },
        dir,
        config: {
          llm: { provider: "test", model: "test" },
        },
      };
      const prompt = await buildSystemPrompt(agent);
      expect(prompt).toContain("# Test Agent");
      expect(prompt).toContain("Remember: user likes cats");
      expect(prompt).toContain("## Memory");
      expect(prompt).toContain("Available Skills");
    } finally {
      await rm(dir, { recursive: true });
    }
  });
});
