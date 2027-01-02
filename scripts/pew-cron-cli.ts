#!/usr/bin/env node
/**
 * PEW Cron CLI — manage cron schedule (list, show, add, edit, delete).
 * Used by the cron skill. See tools/cron/SKILL.md.
 */
import { dirname, resolve } from "path";
import { fileURLToPath } from "url";
import {
  loadCronSchedule,
  saveCronSchedule,
  isValidCronExpression,
  type CronJob,
} from "../src/cron.ts";
import { loadAgentNamesFromConfigPath } from "../src/config.ts";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = resolve(__dirname, "..");

const SCHEDULE_PATH =
  process.env.PEW_CRON_SCHEDULE ?? resolve(process.cwd(), "cron.json");

const CONFIG_PATH = process.env.PEW_CONFIG ?? resolve(PROJECT_ROOT, "config.json");

function usage(): never {
  console.error(`
pew-cron-cli: manage cron schedule

Usage:
  pew-cron-cli list
  pew-cron-cli show --id <id>
  pew-cron-cli add --id <id> --agent <agent> --schedule <cron> --prompt <prompt> --chat <chatId>
  pew-cron-cli edit --id <id> [--agent <agent>] [--schedule <cron>] [--prompt <prompt>] [--chat <chatId>]
  pew-cron-cli delete --id <id>

Schedule format: 5-field cron (minute hour day month weekday), e.g. "0 9 * * *" for 9am daily.
Env: PEW_CRON_SCHEDULE overrides schedule file path (default: ./cron.json).
     PEW_CONFIG overrides config.json path (default: <project>/config.json) for agent name validation.
`);
  process.exit(1);
}

async function assertAgentExistsInConfig(agentName: string): Promise<void> {
  const envKnown = process.env.PEW_KNOWN_AGENTS?.split(",").map((s) => s.trim()).filter(Boolean);
  const names = envKnown && envKnown.length > 0 ? envKnown : await loadAgentNamesFromConfigPath(CONFIG_PATH);
  if (!names.includes(agentName)) {
    console.error(
      `Error: agent "${agentName}" is not defined in ${CONFIG_PATH}. Known agents: ${names.length ? names.join(", ") : "(none)"}`,
    );
    process.exit(1);
  }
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
      const jobs = await loadCronSchedule(SCHEDULE_PATH);
      if (opts.json === "true") {
        console.log(JSON.stringify(jobs, null, 2));
        return;
      }
      if (jobs.length === 0) {
        console.log("No cron jobs scheduled.");
        return;
      }
      for (const j of jobs) {
        console.log(`- ${j.id}: agent=${j.agent} schedule=${j.schedule} prompt="${j.prompt.slice(0, 50)}${j.prompt.length > 50 ? "…" : ""}"`);
      }
      return;
    }
    case "show": {
      const id = opts.id?.trim();
      if (!id) {
        console.error("show requires: --id");
        process.exit(1);
      }
      const jobs = await loadCronSchedule(SCHEDULE_PATH);
      const j = jobs.find((job) => job.id === id);
      if (!j) {
        console.error(`Job "${id}" not found.`);
        process.exit(1);
      }
      if (opts.json === "true") {
        console.log(JSON.stringify(j, null, 2));
        return;
      }
      console.log(`id: ${j.id}`);
      console.log(`agent: ${j.agent}`);
      console.log(`schedule: ${j.schedule}`);
      console.log(`chatId: ${j.chatId}`);
      console.log("prompt:");
      console.log(j.prompt);
      return;
    }
    case "add": {
      const id = opts.id?.trim();
      const agent = opts.agent?.trim();
      const schedule = opts.schedule?.trim();
      const prompt = opts.prompt?.trim();
      const chatId = opts.chat?.trim();
      if (!id || !agent || !schedule || !prompt || !chatId) {
        console.error("Error: add requires: --id, --agent, --schedule, --prompt, AND --chat");
        console.error("If this job should not send a message to Telegram, you MUST pass --chat \"headless\"");
        process.exit(1);
      }
      if (!isValidCronExpression(schedule)) {
        console.error(`Invalid cron expression: ${schedule}`);
        process.exit(1);
      }
      await assertAgentExistsInConfig(agent);
      const jobs = await loadCronSchedule(SCHEDULE_PATH);
      if (jobs.some((j) => j.id === id)) {
        console.error(`Cannot add cron job: a job with id "${id}" already exists. Use pew-cron edit to modify it or pew-cron delete first.`);
        process.exit(1);
      }
      const newJobs: CronJob[] = [...jobs, { id, agent, schedule, prompt, chatId }];
      await saveCronSchedule(SCHEDULE_PATH, newJobs);
      console.log(`Added cron job "${id}" (${agent} at ${schedule}).`);
      return;
    }
    case "edit": {
      const id = opts.id?.trim();
      if (!id) {
        console.error("edit requires: --id");
        process.exit(1);
      }
      const jobs = await loadCronSchedule(SCHEDULE_PATH);
      const idx = jobs.findIndex((j) => j.id === id);
      if (idx < 0) {
        console.error(`Job "${id}" not found.`);
        process.exit(1);
      }
      const existing = jobs[idx];
      const newAgent = opts.agent !== undefined ? opts.agent.trim() : existing.agent;
      const schedule = opts.schedule !== undefined ? opts.schedule.trim() : existing.schedule;
      const prompt = opts.prompt !== undefined ? opts.prompt.trim() : existing.prompt;
      const chatId = opts.chat !== undefined ? opts.chat.trim() : existing.chatId;
      if (!newAgent || !prompt || !chatId) {
        console.error("Error: --agent, --prompt, and --chat must be non-empty when provided.");
        process.exit(1);
      }
      if (!isValidCronExpression(schedule)) {
        console.error(`Invalid cron expression: ${schedule}`);
        process.exit(1);
      }
      await assertAgentExistsInConfig(newAgent);
      const updated: CronJob = { id: existing.id, agent: newAgent, schedule, prompt, chatId };
      const newJobs = [...jobs];
      newJobs[idx] = updated;
      await saveCronSchedule(SCHEDULE_PATH, newJobs);
      console.log(`Updated cron job "${id}".`);
      return;
    }
    case "delete": {
      const id = opts.id?.trim();
      if (!id) {
        console.error("delete requires: --id");
        process.exit(1);
      }
      const jobs = await loadCronSchedule(SCHEDULE_PATH);
      const filtered = jobs.filter((j) => j.id !== id);
      if (filtered.length === jobs.length) {
        console.error(`Job "${id}" not found.`);
        process.exit(1);
      }
      await saveCronSchedule(SCHEDULE_PATH, filtered);
      console.log(`Deleted cron job "${id}".`);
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
