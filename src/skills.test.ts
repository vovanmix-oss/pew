import { describe, it, expect } from "vitest";
import {
  HARDCODED_SKILLS,
  getSkillMdPath,
  loadEditableSkills,
  getAllSkills,
  getAvailableSkillsMarkdown,
} from "./skills.ts";

describe("HARDCODED_SKILLS", () => {
  it("includes expected skills", () => {
    const ids = HARDCODED_SKILLS.map((s) => s.id);
    expect(ids).toContain("gh");
    expect(ids).toContain("huggingface-cli");
    expect(ids).toContain("cron");
    expect(ids).toContain("skill-creator");
    expect(ids).not.toContain("pew-service");
  });

  it("each skill has id, name, description", () => {
    for (const s of HARDCODED_SKILLS) {
      expect(typeof s.id).toBe("string");
      expect(s.id.length).toBeGreaterThan(0);
      expect(typeof s.name).toBe("string");
      expect(typeof s.description).toBe("string");
    }
  });
});

describe("getSkillMdPath", () => {
  it("returns path ending with tools/<id>/SKILL.md", () => {
    const path = getSkillMdPath("gh");
    expect(path).toMatch(/tools\/gh\/SKILL\.md$/);
  });

  it("handles different skill ids", () => {
    expect(getSkillMdPath("cron")).toContain("cron");
    expect(getSkillMdPath("skill-creator")).toContain("skill-creator");
  });
});

describe("loadEditableSkills", () => {
  it("returns array (empty when skills.json missing)", async () => {
    const skills = await loadEditableSkills();
    expect(Array.isArray(skills)).toBe(true);
  });
});

describe("getAllSkills", () => {
  it("returns at least hardcoded skills", async () => {
    const skills = await getAllSkills();
    expect(skills.length).toBeGreaterThanOrEqual(HARDCODED_SKILLS.length);
    const ids = skills.map((s) => s.id);
    for (const h of HARDCODED_SKILLS) {
      expect(ids).toContain(h.id);
    }
  });

  it("hardcoded skills appear before editable", async () => {
    const skills = await getAllSkills();
    const hardcodedIds = new Set(HARDCODED_SKILLS.map((s) => s.id));
    let seenEditable = false;
    for (const s of skills) {
      if (hardcodedIds.has(s.id)) {
        expect(seenEditable).toBe(false);
      } else {
        seenEditable = true;
      }
    }
  });
});

describe("getAvailableSkillsMarkdown", () => {
  it("returns markdown with skill id, name, description", async () => {
    const md = await getAvailableSkillsMarkdown();
    expect(md).toContain("**gh**");
    expect(md).toContain("GitHub CLI");
    expect(md).toMatch(/- \*\*[\w-]+\*\* \([^)]+\): .+/);
  });
});
