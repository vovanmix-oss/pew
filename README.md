![PEW Logo](assets/logo.png)

# PEW

**PEW** stands for **Pure Execution Wisdom** — a minimal agentic harness where the agent thinks and acts directly, without orchestration layers.

**Trigger-agnostic design**: The agent doesn't know or care how it was activated. Telegram messages, cron schedules, sub-agent invocations — the trigger is decoupled from the work. The harness routes all triggers through a single entry point (`triggerAgent`).

Telegram, cron, and heartbeat. Filesystem-only persistence. Conversations live in V8 memory (lost on restart). Long-term memory (`MEMORY.md`) written to disk and maintained by an adaptive heartbeat.

## Why PEW?

Larger agent frameworks excel at **orchestration**: routing tasks to specialist agents, pipeline workflows, approval gates, 50+ pre-built integrations, and agent-to-agent coordination via sessions. That's the right choice when you need multi-agent workflows, business process automation, and production-scale integrations.

PEW takes the opposite stance. Its philosophy is **pure execution** — the agent doesn't orchestrate; it *does*. No routing layer, no pipeline DSL, no integration hub. You get a single agent loop: think → act → observe. Sub-agents exist only to delegate complex, self-contained tasks and return a summary; they are execution branches, not coordination peers. PEW favors minimalism: filesystem state, in-process runs, zero external services beyond whatever the agent calls via tools. The wisdom is in *how* the agent executes, not in how work gets routed. If you want lean, transparent, single-process agents that just run — PEW. If you need orchestration, pipelines, and integrations — use a full orchestration framework.

## Architecture

```
src/
├── main.ts       Entry point — config, multi-bot polling, cron, heartbeat
├── harness.ts    Universal trigger entry — all sources dispatch here
├── types.ts      All types in one place
├── config.ts     Loads agents from config.json + agents/ directories (1:1 bot ↔ agent)
├── agent.ts      Think → act → observe loop using pi-ai
├── compaction.ts Context compaction — token estimation, auto-compact at threshold
├── memory.ts     MEMORY.md, SOUL/USER prompts, heartbeat timestamp helpers, available_skills injection
├── skills.ts     Hardcoded + editable skills (skills.json)
├── tools.ts      read, edit, write, bash, grep, find, ls, remember, web_fetch, spawn_sub_agent
├── cron.ts       Cron schedule loader + scheduler (fires agents via harness)
├── heartbeat.ts  Adaptive memory maintenance (distills MEMORY.md when needed)
├── clients/
│   ├── index.ts   Client dispatcher (setupClient, runClient)
│   ├── telegram.ts  Telegram client (Bot API, poll loop, ChatClient)
│   └── format.ts   Markdown → Telegram HTML
tools/            Skills (SKILL.md per skill)
├── gh/           GitHub CLI skill
├── huggingface-cli/
├── cron/         Cron schedule editor (pew-cron-cli)
└── skill-creator/  Create editable skills (pew-skill-creator-cli)
scripts/
├── pew-cron-cli.ts        Cron schedule CLI
└── pew-skill-creator-cli.ts  Skill creator CLI
bin/                       Wrappers (in PATH when agent runs bash)
├── pew-cron               → pew-cron list | add | edit | delete
└── pew-skill-creator      → pew-skill-creator list | create
```

Each agent is a workspace directory under `agents/`:

```
agents/
└── my-agent/
    ├── SOUL.md      Agent personality and behavioral guidelines (preferred)
    ├── USER.md      Optional user profile (name, prefs, etc.)
    ├── agent.md     Legacy system prompt (used if SOUL.md is missing)
    └── MEMORY.md    Long-term memory (auto-managed by the agent)
```

`config.json` maps Telegram bots to agents (1:1). Each agent has a `config` block with LLM settings and context/iteration limits. Top-level `subagent.config` configures all sub-agents.

```json
{
  "subagent": {
    "config": {
      "llm": { "model": "llama3.1:8b", "base_url": "http://localhost:11434/v1" },
      "max_context_tokens": 128000,
      "compaction_threshold_percent": 85,
      "max_iterations": 15
    }
  },
  "agents": [
    {
      "name": "my-agent",
      "client": { "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN" },
      "config": {
        "llm": {
          "provider": "anthropic",
          "model": "claude-sonnet-4-20250514",
          "api_key_env": "ANTHROPIC_API_KEY"
        }
      }
    },
    {
      "name": "local-agent",
      "client": { "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN_LOCAL" },
      "config": {
        "llm": { "model": "llama3.1:8b", "base_url": "http://localhost:11434/v1" }
      }
    }
  ]
}
```

All configuration lives in `config.json`. See `config.example.json` for full examples.

## Telegram slash commands

| Command | Description |
|---------|-------------|
| `/new` | Clear the conversation history and start fresh |
| `/compact` | Manually trigger context compaction (summarize older messages to stay within token limits) |
| `/context` | Show current context length (tokens) and percentage of max context used (includes system prompt + Memory + conversation) |

## Context management

Each agent and subagent config can specify context size and compaction behavior via `config.max_context_tokens`, `config.compaction_threshold_percent`, and `config.max_iterations`.

When the context nears the threshold, older messages are summarized by the LLM into a compact block, preserving key facts and state while reducing tokens.

## Setup

```bash
npm install
cp config.example.json config.json
cp cron.example.json cron.json
cp skills.example.json skills.json  # optional, for editable skills
# Edit config.json: add your client token(s), LLM keys, agents
# Create agent directories (agent.md will be auto-created if missing)
```

## Configuration (config.json)

All settings live in `config.json`. No `.env` file is used.

| Top-level field | Description |
|---|---|
| `heartbeat_cron` | Cron for memory maintenance (default: `*/30 * * * *`) |
| `subagent` | `{ "config": {...} }` — runtime config for all sub-agents (LLM + context/iteration limits) |
| `agents` | Array of agent definitions |

Each agent requires `name`, `client` (prefer `{ "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN" }` over inline `token`), and `config` (LLM + optional context/iteration limits).

## Per-agent and subagent `config` block

| Field | Required | Description |
|---|---|---|
| `llm` | Yes | LLM config: `provider`, `model`, `base_url`, `api_key` (see below) |
| `max_context_tokens` | No | Max context tokens for compaction (default: 128000) |
| `compaction_threshold_percent` | No | Auto-compact when context reaches this % (default: 85) |
| `max_iterations` | No | Max tool-call iterations per turn (default: 20) |

**`config.llm` fields:**

| Field | Required | Description |
|---|---|---|
| `model` | Yes | Model ID (sent to the server; use whatever your server expects, e.g. `llama3.1:8b` for Ollama) |
| `base_url` | No* | Custom base URL (*required for custom servers; omit to use a cloud provider) |
| `base_url_env` | No | Env var name to read base URL from (alternative to `base_url`) |
| `provider` | No | Provider for cloud endpoints (default: anthropic); ignored when `base_url` is set |
| `api_key_env` | No | Recommended: env var name holding the LLM API key (keeps secrets out of `config.json` and strips them from agent subprocesses) |
| `api_key` | No | Inline API key fallback (local servers often use `dummy`) |

Example for multiple custom servers:

```json
{
  "agents": [
    {
      "name": "ollama-agent",
      "client": { "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN_1" },
      "config": {
        "llm": { "model": "llama3.1:8b", "base_url": "http://localhost:11434/v1" }
      }
    },
    {
      "name": "remote-vllm-agent",
      "client": { "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN_2" },
      "config": {
        "llm": {
          "model": "Qwen/Qwen2.5-7B-Instruct",
          "base_url": "http://192.168.1.10:8000/v1",
          "api_key_env": "VLLM_API_KEY"
        }
      }
    }
  ]
}
```

### Sub-agent config

Top-level `subagent.config` forces all sub-agents to use a specific runtime config (LLM, context limits, iteration limits), regardless of the parent agent. Use this to run sub-agents on a smaller/faster local model while parent agents use a stronger cloud model.

Resolution order for sub-agent config:
1. `config.subagent?.config` (if set)
2. Parent agent's `config`

```json
{
  "subagent": {
    "config": {
      "llm": {
        "model": "llama3.1:8b",
        "base_url": "http://localhost:11434/v1"
      }
    }
  },
  "agents": [...]
}
```

## Run

```bash
# Development (auto-reload on changes)
npm run dev

# Production
npm start
```

## Setting up cron

Cron jobs run **in-process** — the schedule is evaluated while the app is running. The process must stay up (e.g. `npm start` or `npm run dev`) for jobs to fire.

### 1. Create the schedule file

```bash
cp cron.example.json cron.json
```

### 2. Edit `cron.json`

Each job has four fields:

| Field | Required | Description |
|-------|----------|-------------|
| `id` | Yes | Unique identifier |
| `agent` | Yes | Must match an agent `name` in `config.json` |
| `schedule` | Yes | 5-field cron: `minute hour day-of-month month day-of-week` |
| `prompt` | Yes | The message sent to the agent when the job fires |

You can also manage cron jobs via the **cron skill** (see Skills below) or the CLI:

```bash
npm run cron -- list
npm run cron -- add --id job-id --agent my-agent --schedule "0 9 * * *" --prompt "Your prompt"
```

### 3. Schedule format

Standard cron syntax (no seconds):

```
minute  hour  day-of-month  month  day-of-week
  0      9        *           *         *       = 9:00 every day
  0     18        *           *         0       = 6:00 PM every Sunday
  */30   *        *           *         *       = Every 30 minutes
```

### 4. When changes take effect

The schedule is reloaded every 30 minutes. Edits to `cron.json` or changes via the cron skill / `pew-cron` take effect without restart (within 30 minutes).

### 5. Cron and Telegram

When a cron job has `chatId` set to a Telegram chat ID, the agent's result is sent to that chat. Use `--chat headless` if the job should run silently without messaging. In headless mode, use the `remember` tool if you want the agent to store summaries for later retrieval.

## How it works

1. Telegram long-polling receives messages
2. Chat ID maps to an agent via `config.json`
3. Agent loop runs: LLM thinks → calls tools → observes results → repeat
4. Final text response sent back to Telegram
5. Conversation array stays in memory (fast, ephemeral)
6. `MEMORY.md` written to disk via the `remember` tool (survives restarts)

## Adding an agent

1. Create `agents/<name>/SOUL.md` (or `agent.md`) with the agent's personality. The directory will be auto-created if missing.
2. Add an entry to `config.json` with `name` and `client: { "type": "telegram", "token_env": "TELEGRAM_BOT_TOKEN" }`
3. Restart

## Skills

Skills are CLI tools. Each skill has a `tools/<id>/SKILL.md` that documents the bash commands to run. The agent reads the SKILL.md when a skill applies, then runs the documented commands via bash.

**Hardcoded skills** (always available):

| Skill | Description |
|-------|-------------|
| `gh` | CLI for GitHub |
| `huggingface-cli` | CLI for Hugging Face models |
| `cron` | Create regular prompts sent to a predefined agent on schedule |
| `skill-creator` | Create new skills that agents can later use (skills are CLI apps triggered via bash) |

**Editable skills** live in `skills.json` (see `skills.example.json`). Add custom skills; the agent can create them via the skill-creator skill.

### pew-cron / pew-skill-creator

The agent's bash tool has `bin/` in PATH, so skills can be invoked with short commands:

```bash
pew-cron list
pew-cron add --id <id> --agent <agent> --schedule "<cron>" --prompt "<prompt>"
pew-cron edit --id <id> [--agent] [--schedule] [--prompt]
pew-cron delete --id <id>

pew-skill-creator list
pew-skill-creator create --id <id> --name "<name>" --description "<desc>"
```

From the terminal (or when `bin/` is not in PATH), use npm scripts:

```bash
npm run cron -- list
npm run skill-creator -- list
```

## Tools

| Tool | Description |
|---|---|
| `read`, `edit`, `write`, `bash`, `grep`, `find`, `ls` | Pi-coding-agent workspace tools |
| `remember` | Save a note to `MEMORY.md` — persists across restarts |
| `web_fetch` | Fetch a URL and return the body as text |
| `spawn_sub_agent` | Delegate a self-contained task to a sub-agent that runs in an isolated conversation context but shared workspace (SOUL/USER/MEMORY). You describe the task and, optionally, key files; you only receive the sub-agent's final summary back, keeping the parent conversation lean. |

Skills are invoked via `bash` — see `tools/<skill_id>/SKILL.md` for command syntax.

### Sub-agents and context isolation

Sub-agents are implemented by running a fresh agent loop with its own in-memory conversation. The parent:

- Sends a clear `task` (and optional `contextFiles`) via the `spawn_sub_agent` tool.
- Waits for the sub-agent's final text response, which is returned as a single tool result.
- Never sees the sub-agent's intermediate tool calls or internal messages — only the summary.

Sub-agents live in their own conversation context while sharing the same filesystem-based SOUL/USER/MEMORY state.

## Security Environment Variables

- `PEW_ALLOW_SELF_MUTATION=1` — Opt in to allowing agent tools and bash commands to modify `cron.json`, `skills.json`, editable skills under `tools/`, and identity files (`SOUL.md`, `agent.md`, `USER.md`). Disabled by default.
- `PEW_DENY_BASH_NETWORK=1` — Deny all outbound network access inside the macOS Seatbelt sandbox used by the `bash` tool.

## Documentation

- [ARCHITECTURE.md](ARCHITECTURE.md) — module map, data flow, tool security invariants, and state layout.
- [CONTRIBUTING.md](CONTRIBUTING.md) — setup, verification commands, conventions, and PR checklist.
