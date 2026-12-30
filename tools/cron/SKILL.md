# pew-cron

This skill is used to create regular prompts that are sent to a predefined agent on schedule.

**Important:** Use `pew-cron` (this project's cron CLI) — never the system cron command (`crontab`, `cron -e`, etc.). Pew-cron manages jobs in `cron.json`, which the PEW scheduler reads.

## Commands

```bash
pew-cron list
pew-cron show --id <id>
pew-cron add --id <id> --agent <agent> --schedule "<cron>" --prompt "<prompt>" --chat "<chatId>"
pew-cron edit --id <id> [--agent] [--schedule] [--prompt] [--chat "<chatId>"]
pew-cron delete --id <id>
```

## list

Summarizes all jobs. Prompts are truncated for readability. Use `pew-cron show --id <id>` when you need the full prompt or every field for one job.

## show

Prints one job’s **full** details: `id`, `agent`, `schedule`, `chatId`, and the complete **prompt** (no truncation, multiline-safe). Requires `--id`.

## add

- **id**: Unique identifier for the job. Use kebab-case (e.g. `morning-digest`, `weekly-review`). Must not duplicate an existing job id — the CLI will fail with an error if the id already exists.
- **agent**: Must match an agent `name` in `../../config.json`. Run `pew-cron list` to see agents used by existing jobs, or read `config.json` for the full list. if user does not specify the agent preference, use the main agent.
- **schedule**: 5-field cron `minute hour day-of-month month day-of-week` (e.g. `0 9 * * *` = 9:00 daily).
- **prompt**: The message sent to the agent when the job fires.
- **chat**: REQUIRED. The Telegram chat ID to send the result to (You can find your current chat ID at the very bottom of your system prompt guidelines). If the job should run silently without messaging the user, explicitly pass `headless`.
