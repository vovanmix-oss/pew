# Architecture

PEW is a single-process, filesystem-backed execution harness written in TypeScript on Node.js >=22 (`--experimental-strip-types`). It connects a messaging transport (Telegram) to an LLM runtime (`@mariozechner/pi-ai` / `@mariozechner/pi-agent-core`) with isolated per-agent workspaces, cron scheduling, heartbeat execution, and persistent markdown memory.

## Module Map

| Path | Responsibility |
| --- | --- |
| `src/main.ts` | Process entrypoint: loads config, starts transport, scheduler, and heartbeat loops. |
| `src/config.ts`, `src/config-schema.ts` | Reads `config.json` (or `PEW_CONFIG`), validates schema, resolves agent definitions and paths. |
| `src/harness.ts` | Core runtime orchestrating incoming messages, per-agent queueing, and lifecycle hooks. |
| `src/agent.ts`, `src/agent-run-context.ts` | Builds LLM agent sessions, system prompts, and per-run execution context. |
| `src/tools.ts` | Wires `pi-coding-agent` tools (`read`, `edit`, `write`, `bash`, `grep`, `find`, `ls`), path guards (`assertSafeToolPath`), and subprocess env sanitization (`buildAgentSubprocessEnv`). |
| `src/compaction.ts` | Context-window compaction when conversation history exceeds token thresholds. |
| `src/memory.ts` | Filesystem-backed markdown memory read/write helpers per agent. |
| `src/skills.ts` | Discovers and loads `SKILL.md` definitions from `tools/` and configured skill roots. |
| `src/cron.ts` | Loads `cron.json` (`PEW_CRON_SCHEDULE`), evaluates `node-cron` jobs, dispatches scheduled runs. |
| `src/heartbeat.ts` | Periodic proactive check loop executing agent heartbeat checklists. |
| `src/clients/index.ts`, `src/clients/telegram.ts`, `src/clients/format.ts` | Transport interface, Telegram long-polling client, message chunking/formatting. |
| `src/url-sanitizer.ts` | SSRF and URL validation helpers for outbound network requests. |
| `src/llm-errors.ts` | Normalized classification and retry/fallback handling for provider errors. |
| `src/logger.ts` | Structured logger writing to stdout and optional `PEW_LOG_FILE`. |
| `scripts/pew-cron-cli.ts`, `scripts/pew-skill-creator-cli.ts` | CLI entrypoints invoked via `bin/pew-cron` and `bin/pew-skill-creator`. |

## Data Flow

1. Inbound message arrives via `src/clients/telegram.ts` and is checked against `.authorized_chats`.
2. `src/harness.ts` resolves the target agent from `config.json`, loads workspace memory/skills, and invokes `src/agent.ts`.
3. Tool calls route through `executeTool()` in `src/tools.ts`:
   - Path arguments (`path`, `filePath`, `file_path`, `directory`, `cwd`) pass `assertSafeToolPath()`, blocking `config.json`, `.authorized_chats`, `.env`, and `.env.*`.
   - `bash` spawns with `buildAgentSubprocessEnv()`, stripping `SECRET_ENV_VARS`, `TELEGRAM_BOT_*`, `*_BOT_TOKEN`, and `*_API_KEY`.
4. `src/compaction.ts` trims history when needed; replies are formatted via `src/clients/format.ts` and sent over Telegram.
5. `src/cron.ts` and `src/heartbeat.ts` trigger identical agent runs on schedule without external databases.

## Invariants & Security Boundaries

- **Filesystem-only state**: All persistence lives in JSON/Markdown files (`config.json`, `cron.json`, `agents/<name>/`, `.authorized_chats`).
- **Protected files**: Tool access to `config.json`, `.authorized_chats`, `.env`, and `.env.*` is rejected using `realpathSync()` checks.
- **Secret isolation**: Child processes spawned by `bash` never inherit bot tokens or provider API keys.
- **Environment variables**: `PEW_CONFIG`, `PEW_CRON_SCHEDULE`, `PEW_LOG_FILE`, `DEBUG`.
