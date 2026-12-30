import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { writeFile, unlink } from "fs/promises";
import { tmpdir } from "os";
import { join } from "path";
import { loadAgentNamesFromConfigPath } from "./config.ts";

const minimalValidConfig = {
  agents: [
    {
      name: "alpha",
      client: { type: "telegram", token: "1:tok" },
      config: { llm: { model: "m" } },
    },
    {
      name: "beta",
      client: { type: "telegram", token: "2:tok" },
      config: { llm: { model: "m" } },
    },
  ],
};

describe("loadAgentNamesFromConfigPath", () => {
  let path: string;

  beforeEach(async () => {
    path = join(tmpdir(), `pew-config-test-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
    await writeFile(path, JSON.stringify(minimalValidConfig), "utf-8");
  });

  afterEach(async () => {
    await unlink(path).catch(() => {});
  });

  it("returns agent names in file order", async () => {
    const names = await loadAgentNamesFromConfigPath(path);
    expect(names).toEqual(["alpha", "beta"]);
  });

  it("throws when file is missing", async () => {
    await expect(loadAgentNamesFromConfigPath(join(tmpdir(), "nope-pew-config.json"))).rejects.toThrow(
      /config not found/,
    );
  });
});
