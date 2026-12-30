/**
 * Skills — hardcoded and editable skill definitions.
 *
 * Skills are mostly implemented as CLI tools. Hardcoded skills are defined here;
 * editable skills are loaded from skills.json.
 */
import { readFile } from "fs/promises";
import { existsSync } from "fs";
import { resolve } from "path";

const ROOT = resolve(import.meta.dirname, "..");
const TOOLS_DIR = resolve(ROOT, "tools");
const SKILLS_JSON_PATH = resolve(ROOT, "skills.json");

export interface SkillDef {
  readonly id: string;
  readonly name: string;
  readonly description: string;
}

/** Hardcoded skills — defined in code, always available. */
export const HARDCODED_SKILLS: readonly SkillDef[] = [
  {
    id: "gh",
    name: "GitHub CLI",
    description: "CLI for GitHub.",
  },
  {
    id: "huggingface-cli",
    name: "Hugging Face CLI",
    description: "CLI for Hugging Face models.",
  },
  {
    id: "cron",
    name: "Cron schedule editor",
    description: "Create regular prompts sent to a predefined agent on schedule. Use pew-cron (not system crontab).",
  },
  {
    id: "skill-creator",
    name: "Skill creator",
    description: "Create new skills that agents can later use. Skills are CLI apps triggered via bash.",
  },
];

/** Load editable skills from skills.json. Returns empty array if file missing or invalid. */
export async function loadEditableSkills(): Promise<readonly SkillDef[]> {
  if (!existsSync(SKILLS_JSON_PATH)) return [];

  try {
    const raw = JSON.parse(await readFile(SKILLS_JSON_PATH, "utf-8")) as {
      skills?: Array<{ id: string; name: string; description: string }>;
    };
    const skills = Array.isArray(raw.skills) ? raw.skills : [];
    return skills.filter(
      (s) =>
        typeof s.id === "string" &&
        s.id !== "pew-service" &&
        /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(s.id) &&
        typeof s.name === "string" &&
        typeof s.description === "string",
    );
  } catch {
    return [];
  }
}

/** All skills: hardcoded first, then editable. Deduplicates by id (hardcoded wins). */
export async function getAllSkills(): Promise<readonly SkillDef[]> {
  const editable = await loadEditableSkills();
  const hardcodedIds = new Set(HARDCODED_SKILLS.map((s) => s.id));
  const extraEditable = editable.filter((s) => !hardcodedIds.has(s.id));
  return [...HARDCODED_SKILLS, ...extraEditable];
}

/** Path to a skill's SKILL.md file. */
export function getSkillMdPath(skillId: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(skillId)) {
    throw new Error(`Invalid skill id: ${skillId}`);
  }
  return resolve(TOOLS_DIR, skillId, "SKILL.md");
}

export function sanitizeSkillXmlText(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/** Format available skills for injection into the system prompt. */
export async function getAvailableSkillsMarkdown(): Promise<string> {
  const skills = await getAllSkills();
  const lines = skills.map(
    (s) =>
      `- **${sanitizeSkillXmlText(s.id)}** (${sanitizeSkillXmlText(s.name)}): ${sanitizeSkillXmlText(s.description)}`,
  );
  return lines.join("\n");
}
