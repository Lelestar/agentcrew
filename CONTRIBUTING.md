# Contributing

```sh
npm install
npm run build      # tsc + schema.json
npm test           # vitest: unit tests, and end-to-end tests on temporary git repos with fake CLIs
```

Node 22 or later. CI runs Node 24 on Ubuntu, Windows and macOS, plus Node 22 on Ubuntu.

## Layout

| Path | Contents |
|---|---|
| `src/core` | Config schema, proof runner, team memory, git helpers, headless CLI runner, golden tasks, eval worktrees. |
| `src/hooks` | Hook logic shared by every harness. |
| `src/adapters/<harness>.ts` | Native file generation, hook stdin/stdout translation, headless invocation. A new harness is one new adapter. |
| `src/commands` | One file per command. |
| `src/generate` | `AGENTS.md`, merges of files the user also edits, the sync manifest. |
| `templates/` | What `init` scaffolds (`crew/` becomes `.crew/`). |

## Rules

- Everything must work on Windows, macOS and Linux. Hooks are Node only, never shell scripts.
- A hook must never break a session: an internal error exits 1, which both harnesses treat as non-blocking.
- Proof commands are command lines and run in a shell. Everything else is spawned with argument arrays, through `proc.ts`, which handles the Windows exceptions.
- Tests use the fake CLIs in `test/fake-cli.mjs`. They never call a real model.
