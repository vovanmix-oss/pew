# pew-skill-creator

This skill is used to create new skills that agents can later use. Skills are cli apps triggered via bash.

## Commands

```bash
pew-skill-creator list
pew-skill-creator create --id <id> --name "<name>" --description "<desc>"
```

## create

- **id**: Unique identifier for the skill. Use kebab-case (e.g. `my-custom-skill`). Must not duplicate an existing skill id — the CLI will fail with an error if the id already exists.
- **name**: Human-readable name for the skill.
- **description**: Short description of what the skill does (used in available_skills).
