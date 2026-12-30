---
name: review-uncommitted-changes
description: Reviews uncommitted (staged and unstaged) git changes for bugs, security issues, code quality, and style. Use when the user wants to review changes before committing, check for issues in their working directory, or pre-commit quality assurance.
---

# Review Uncommitted Changes

## Quick Start

1. **Fetch the diff**: Run `git diff` and `git diff --staged` to capture all uncommitted changes.
2. **Review each modified file** against the checklist below.
3. **Report findings** using the feedback format.

## How to Get Changes

```bash
# Unstaged changes
git diff

# Staged changes
git diff --staged
```

Run both in the project root. If the output is large, focus on the most relevant files first.

## Review Checklist

### Correctness

- [ ] Logic is sound; edge cases handled
- [ ] No obvious bugs (off-by-one, null/undefined access, wrong condition)
- [ ] Error handling present and appropriate

### Security

- [ ] No secrets, tokens, or credentials in code
- [ ] No SQL injection, XSS, or command injection vectors
- [ ] Input validation where needed

### Code Quality

- [ ] Follows project style and conventions
- [ ] No dead code, duplicated logic, or unnecessary complexity
- [ ] Naming is clear and consistent

### Completeness

- [ ] Config/example files updated if behavior changed
- [ ] README/docs updated for user-facing changes
- [ ] Sensible tests if behavior is complex

### Project-Specific (pew)

- [ ] Agent config changes: `config.json` vs `config.example.json` — secrets belong in env, not committed
- [ ] Cron jobs: `cron.json` vs `cron.example.json` — same rule
- [ ] TypeScript: types are correct, no `any` unless justified

## Providing Feedback

Format findings as:

- 🔴 **Critical**: Must fix before commit (bugs, security, data loss)
- 🟡 **Suggestion**: Recommended improvements
- 🟢 **Nice to have**: Optional polish

Keep feedback specific: cite file, line, and a brief fix suggestion.

## Example Output

```markdown
## Review of uncommitted changes

### config.json

🔴 **Critical**: Bot token may be committed. Use `config.example.json` and `TELEGRAM_BOT_*` env vars; add `config.json` to `.gitignore` if it holds secrets.

### src/tools.ts:45

🟡 **Suggestion**: Missing null check on `args.url` before `fetch`. Add `if (!args.url) return { result: "...", error: true };`
```
