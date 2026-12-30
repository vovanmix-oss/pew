---
name: git-workflow
description: Guides the agent through git workflows: create branch, stage and commit changes, push, and open GitHub PRs. Use when the user wants to branch, commit, push, create a PR, or perform a full feature-branch workflow.
---

# Git Workflow

## Full Workflow (branch → commit → push → PR)

Execute in order:

1. **Create branch**: `git checkout -b <branch-name>`
2. **Stage changes**: `git add <files>` (explicit file paths only).
   - **WARNING — Never stage untracked runtime agent state**: Do **NOT** blindly run `git add -A` or `git add .` without checking `git status`. Never stage `agents/*` (except `agents/example/agent.md`), `.authorized_chats`, `.env*`, `config.json`, `cron.json`, `skills.json`, or `*.log`.
3. **Commit**: `git commit -m "<message>"`
4. **Push**: `git push -u origin <branch-name>`
5. **Create PR**: `gh pr create` (opens interactive prompt) or `gh pr create --title "..." --body "..."`

Run each step in the same terminal so the working directory and branch state are preserved.

## Branch Naming

Common patterns:

| Type     | Format                                                | Example                  |
| -------- | ----------------------------------------------------- | ------------------------ |
| Feature  | `feature/<short-description>` or `feat/<description>` | `feature/add-login-form` |
| Fix      | `fix/<short-description>` or `bugfix/<description>`   | `fix/date-timezone-bug`  |
| Refactor | `refactor/<description>`                              | `refactor/simplify-auth` |

Use lowercase, hyphens between words. Keep names short and descriptive.

## Commit Messages

Use: `git commit -c commit.template= -m "your message"`

Prefer conventional commits:

```
<type>(<scope>): <subject>

[optional body]
```

Types: `feat`, `fix`, `chore`, `docs`, `style`, `refactor`, `test`.

Examples:

```
feat(auth): add JWT token validation
fix(reports): correct date formatting in export
chore: update dependencies
```

Subject: imperative mood, lowercase, no period. Max ~50 chars for subject line.

## GitHub PR (gh CLI)

**Prerequisites**: `gh` installed and authenticated (`gh auth status`).

**Interactive** (agent runs, user fills in terminal):

```bash
gh pr create
```

**Non-interactive** (fully automated):

```bash
gh pr create --title "feat: add login form" --body "Implements user login with email/password. Closes #42."
```

**Options**:

- `--base main` — target branch (default: default branch of repo)
- `--draft` — create as draft
- `--fill` — use commit messages for title/body

## Checklist Before PR

- [ ] Changes are committed
- [ ] Branch is pushed
- [ ] No sensitive data or untracked runtime agent state (`agents/*`, `.authorized_chats`, `.env*`, `config.json`, `cron.json`, `skills.json`) in commits
- [ ] Commit messages are clear
