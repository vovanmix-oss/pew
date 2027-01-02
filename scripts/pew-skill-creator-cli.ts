#!/usr/bin/env node
/**
 * PEW Skill Creator CLI — create editable skills.
 * Used by the skill-creator skill. See tools/skill-creator/SKILL.md.
 */
import { readFile, writeFile, rename, mkdir, chmod } from "fs/promises";
import { existsSync } from "fs";
import { resolve } from "path";

const ROOT = resolve(import.meta.dirname, "..");
const SKILLS_JSON = resolve(ROOT, "skills.json");
const TOOLS_DIR = resolve(ROOT, "tools");

const RESERVED_SKILL_IDS = new Set([
  "pew-service",
  "gh",
  "huggingface-cli",
  "cron",
  "skill-creator",
]);

function usage(): never {
  console.error(`
pew-skill-creator: create editable skills

Usage:
  pew-skill-creator list
  pew-skill-creator create --id <id> --name <name> --description <desc>

Commands:
  list                List editable skills from skills.json
  create              Create a new skill (adds to skills.json, creates tools/<id>/SKILL.md)
`);
  process.exit(1);
}

function parseArgs(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const token = args[i];
    if (token.startsWith("--") && token.length > 2) {
      const eq = token.indexOf("=");
      if (eq !== -1) {
        out[token.slice(2, eq)] = token.slice(eq + 1);
        continue;
      }
      const key = token.slice(2);
      const val = args[i + 1];
      if (val !== undefined && !val.startsWith("--")) {
        out[key] = val;
        i++;
      } else {
        out[key] = "true";
      }
    }
  }
  return out;
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const cmd = argv[0];
  if (!cmd) usage();

  const opts = parseArgs(argv.slice(1));

  switch (cmd) {
    case "list": {
      if (!existsSync(SKILLS_JSON)) {
        if (opts.json === "true") {
          console.log("[]");
          return;
        }
        console.log("No skills.json found. Editable skills: (none)");
        return;
      }
      const raw = JSON.parse(await readFile(SKILLS_JSON, "utf-8")) as {
        skills?: Array<{ id: string; name: string; description: string }>;
      };
      const skills = Array.isArray(raw.skills) ? raw.skills : [];
      if (opts.json === "true") {
        console.log(JSON.stringify(skills, null, 2));
        return;
      }
      if (skills.length === 0) {
        console.log("Editable skills: (none)");
        return;
      }
      for (const s of skills) {
        console.log(`- ${s.id}: ${s.name} — ${s.description.slice(0, 60)}${s.description.length > 60 ? "…" : ""}`);
      }
      return;
    }
    case "create": {
      const id = opts.id?.trim();
      const name = opts.name?.trim();
      const description = opts.description?.trim();
      if (!id || !name || !description) {
        console.error("create requires: --id, --name, --description");
        process.exit(1);
      }
      // Load existing skills
      let skills: Array<{ id: string; name: string; description: string }> = [];
      if (existsSync(SKILLS_JSON)) {
        const raw = JSON.parse(await readFile(SKILLS_JSON, "utf-8")) as { skills?: typeof skills };
        skills = Array.isArray(raw.skills) ? raw.skills : [];
      }
      if (!/^[a-zA-Z0-9][a-zA-Z0-9_-]*$/.test(id) || RESERVED_SKILL_IDS.has(id)) {
        console.error(`Invalid or reserved skill id "${id}". Use only letters, numbers, hyphens, and underscores.`);
        process.exit(1);
      }
      if (skills.some((s) => s.id === id)) {
        console.error(`Cannot create skill: a skill with id "${id}" already exists. Use a different id or edit the existing skill.`);
        process.exit(1);
      }
      skills.push({ id, name, description });
      const tmpPath = `${SKILLS_JSON}.tmp`;
      await writeFile(tmpPath, JSON.stringify({ skills }, null, 2), { encoding: "utf-8", mode: 0o600 });
      await chmod(tmpPath, 0o600).catch(() => {});
      await rename(tmpPath, SKILLS_JSON);
      await chmod(SKILLS_JSON, 0o600).catch(() => {});
      const skillDir = resolve(TOOLS_DIR, id);
      await mkdir(skillDir, { recursive: true });
      const skillMd = resolve(skillDir, "SKILL.md");
      const defaultSkillMd = `# ${name}

Document the bash commands to run this skill below.

## Commands

\`\`\`bash
# Add your CLI commands here
\`\`\`
`;
      await writeFile(skillMd, defaultSkillMd, { encoding: "utf-8", mode: 0o600 });
      await chmod(skillMd, 0o600).catch(() => {});
      console.log(`Created skill "${id}" at tools/${id}/SKILL.md and added to skills.json.`);
      return;
    }
    default:
      usage();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
