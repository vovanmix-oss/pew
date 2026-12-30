# pew-service

This skill is used to manage the PEW background service (macOS LaunchAgent). Use it when you need to restart the service or apply code updates.

## Commands

```bash
pew-service restart
pew-service update
```

## restart

Restarts the PEW background service. Use when you need the service to pick up configuration changes or after manual code edits.

## update

Runs `git pull` in the project root and then restarts the service. Use when you want to pull the latest code changes and apply them immediately.
