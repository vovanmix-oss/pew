# Contributing

## Local Setup

- Runtime: Node.js `>=22.0.0` (uses native `--experimental-strip-types`).
- Install: `npm install`
- Copy example configs before running locally:
  - `cp config.example.json config.json`
  - `cp cron.example.json cron.json`
  - `cp skills.example.json skills.json`

## Verification Commands

Run all checks before pushing:

```bash
npm run typecheck
npm test
```

Individual modes:

```bash
npm run dev          # watch mode
npm start            # production start (2048MB heap limit)
npm run test:watch   # interactive Vitest
```

CI workflow (`.github/workflows/ci.yml`) runs typecheck and the full Vitest suite.

## Conventions

- Keep changes minimal and scoped to the owning module in `src/`.
- Do not add external databases; keep state in filesystem JSON/Markdown formats.
- Preserve `assertSafeToolPath()` and `buildAgentSubprocessEnv()` invariants whenever touching `src/tools.ts`.
- Add unit tests next to the modified module (`src/<module>.test.ts`).
- Never commit `config.json`, `cron.json`, `.authorized_chats`, `.env`, tokens, or personal chat IDs.

## Pull Request Checklist

1. `npm run typecheck` exits `0`.
2. `npm test` passes with zero skipped regressions.
3. Config schema changes update `src/config-schema.ts`, `config.example.json`, and `src/config-schema.test.ts`.
4. New CLI/env behavior is documented in `README.md` or `ARCHITECTURE.md`.
