import { constants, lstatSync, fstatSync, fchmodSync, ftruncateSync, mkdirSync, openSync, closeSync, readFileSync, writeFileSync } from "fs";
import { resolve } from "path";
import type { AgentDef, AgentContext } from "./types.ts";
import { getAvailableSkillsMarkdown } from "./skills.ts";

/** HTML comment pattern for last_heartbeat timestamp */
const HEARTBEAT_PATTERN = /<!-- last_heartbeat: (.+?) -->\s*$/;

/**
 * Parse the last heartbeat timestamp from MEMORY.md content.
 * Returns null if no timestamp is present.
 */
export function parseLastHeartbeat(memoryContent: string): Date | null {
  const match = memoryContent.match(HEARTBEAT_PATTERN);
  if (!match) return null;
  const d = new Date(match[1]);
  return isNaN(d.getTime()) ? null : d;
}

/**
 * Remove the heartbeat timestamp from memory content (for display or editing).
 */
export function stripTimestamp(content: string): string {
  return content.replace(HEARTBEAT_PATTERN, "").trimEnd();
}

/**
 * Append the heartbeat timestamp to distilled memory content.
 */
export function appendTimestamp(content: string): string {
  const ts = new Date().toISOString();
  return `${content.trimEnd()}\n\n<!-- last_heartbeat: ${ts} -->`;
}

function assertRealDirectory(dirPath: string, allowMissing: boolean): boolean {
  const st = lstatSync(dirPath, { throwIfNoEntry: false });
  if (!st) {
    if (allowMissing) return false;
    return false;
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error("Access via symlinked or non-directory agent path is blocked.");
  }
  return true;
}

function readRegularFileNoFollow(agentDir: string, fileName: string): string | null {
  const dirExists = assertRealDirectory(agentDir, true);
  if (!dirExists) return null;
  const targetPath = resolve(agentDir, fileName);
  const st = lstatSync(targetPath, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new Error(`Access to symlinked or non-regular file "${fileName}" is blocked.`);
  }
  let fd: number;
  try {
    fd = openSync(targetPath, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`Access to non-regular file "${fileName}" is blocked.`);
    }
    return readFileSync(fd, "utf-8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Read MEMORY.md from an agent's directory.
 * Returns empty string if the file doesn't exist yet.
 */
export async function readMemory(agentDir: string): Promise<string> {
  return readRegularFileNoFollow(agentDir, "MEMORY.md") ?? "";
}

/**
 * Write MEMORY.md to an agent's directory.
 * Called after the agentic loop completes successfully.
 */
export async function writeMemory(agentDir: string, content: string): Promise<void> {
  const dirExists = assertRealDirectory(agentDir, true);
  if (!dirExists) {
    mkdirSync(agentDir, { recursive: true });
    assertRealDirectory(agentDir, false);
  }
  const path = resolve(agentDir, "MEMORY.md");
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st) {
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error("Write access to symlinked or non-regular MEMORY.md is blocked.");
    }
    if (st.nlink > 1) {
      throw new Error("Write access to hard-linked MEMORY.md is blocked.");
    }
  }
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error("Write access to non-regular MEMORY.md is blocked.");
    }
    if (fst.nlink > 1) {
      throw new Error("Write access to hard-linked MEMORY.md is blocked.");
    }
    fchmodSync(fd, 0o600);
    ftruncateSync(fd, 0);
    writeFileSync(fd, content, "utf-8");
  } finally {
    closeSync(fd);
  }
}

/**
 * Append a timestamped note to MEMORY.md.
 * Used by the "remember" tool — simple append with a timestamp header.
 */
export async function appendMemory(agentDir: string, note: string): Promise<void> {
  const existing = await readMemory(agentDir);
  const ts = new Date().toISOString().replace("T", " ").slice(0, 19);
  const entry = `\n\n### ${ts}\n${note}`;
  const content = existing ? existing.trimEnd() + entry : `# Memory${entry}`;
  await writeMemory(agentDir, content);
}

/**
 * Read agent.md — the agent's system prompt / personality.
 */
export async function readAgentPrompt(agentDir: string): Promise<string> {
  const soul = readRegularFileNoFollow(agentDir, "SOUL.md");
  if (soul !== null) return soul;

  const legacy = readRegularFileNoFollow(agentDir, "agent.md");
  if (legacy !== null) return legacy;

  throw new Error(`No SOUL.md or agent.md found in ${agentDir}`);
}

/**
 * Build the Sub-Agent Context section.
 * Injected when running as a sub-agent (ctx.subAgentTask present).
 */
function buildSubAgentContextSection(task: string, contextFiles: readonly string[]): string {
  const keyFiles =
    contextFiles.length > 0
      ? `\n### Key Files\n${contextFiles.map((f) => `- ${f}`).join("\n")}`
      : "";

  return `## Sub-Agent Context

You are a sub-agent spawned by the parent session for a specific task.

### Your Task
${task}${keyFiles}

### Rules
1. Complete the assigned task — that's your entire purpose.
2. Your final text response will be returned to the parent as a summary.
3. Be concise but informative in your summary — include what you changed and why.
4. Write important decisions/context to memory if they should persist.
5. You have full access to the workspace (read, edit, write, bash).

### Output Format
When done, your response should include:
- What you accomplished
- Files changed (with brief descriptions)
- Any issues or decisions the parent should know about`;
}

/**
 * Build the full system prompt for an agent.
 * Combines agent.md identity + MEMORY.md long-term memory + guidelines.
 * When ctx.subAgentTask is present, injects the Sub-Agent Context section.
 */
export async function buildSystemPrompt(
  agent: AgentDef,
  ctx?: AgentContext,
): Promise<string> {
  const identity = await readAgentPrompt(agent.dir);
  const memory = await readMemory(agent.dir);

  // Inject Sub-Agent Context when running as a sub-agent
  const subAgentSection =
    ctx?.subAgentTask != null
      ? buildSubAgentContextSection(ctx.subAgentTask, ctx.subAgentContextFiles ?? [])
      : "";

  // Optional USER.md for user profile
  let userSection = "";
  const userMd = readRegularFileNoFollow(agent.dir, "USER.md");
  if (userMd && userMd.trim()) {
    userSection = `## User\n\n${userMd}`;
  }

  const parts: string[] = [identity];

  if (subAgentSection) {
    parts.push(subAgentSection);
  }

  if (userSection) {
    parts.push(userSection);
  }

  if (memory) {
    const cleanMemory = stripTimestamp(memory);
    parts.push(`## Memory\n\n${cleanMemory || "(Empty)"}`);
  } else {
    parts.push(
      "## Memory\n\n(No memories yet. Use the 'remember' tool to save important information.)",
    );
  }

  const availableSkills = await getAvailableSkillsMarkdown();
  parts.push(`## Available Skills

<available_skills>
${availableSkills}
</available_skills>

Before replying: scan <available_skills> entries. If exactly one skill clearly applies: read its SKILL.md at ../../tools/<skill_id>/SKILL.md with the read tool, then follow it. Each SKILL.md explains how to invoke the CLI via bash — use the bash tool to run those commands.
Constraints: never read more than one skill up front; only read after selecting.

## Guidelines

- Your text response IS the reply. When you respond with text and no tool calls, the conversation turn ends.
- For most messages: just reply with text. No tools needed.
- Use tools only when you actually need capabilities beyond pure reasoning — for example, to recall or store long-term information, fetch external data, or delegate complex, self-contained work.
- When deciding whether to delegate to a sub-agent, prefer it for complex, tool-heavy, or self-contained tasks that can be described as a clear goal instead of simple Q&A.
- Do not delegate or use tools just to answer simple questions or when a direct text reply or a single straightforward tool call is sufficient.
- Respect sub-agent depth limits: if the system reports that the maximum depth has been reached, complete the task in the current agent without spawning further sub-agents.
- Each tool call costs time and tokens. Be efficient, and if you can answer from what you already know, do that instead of using tools.
- When a tool fails or returns an error, do not stop: interpret the failure, try a different tool or arguments, narrow the goal, or explain what blocked you — keep iterating until you send a useful final text reply.

Current time: ${new Date().toISOString()}${ctx?.conversationId ? `\nCurrent chat ID: ${ctx.conversationId}` : ""}`);

  return parts.join("\n\n---\n\n");
}
