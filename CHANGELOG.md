# Changelog

## 0.3.0

- `agentcrew eval`: golden tasks run in throwaway worktrees with the current team, graded item by item by the other provider. Each run writes a report to `evals/results/` and a row to `team/scoreboard.md`.
- Headless runs report new and cached tokens, and Claude Code's API-price estimate.
- `init` guesses the dependency install for eval worktrees.
- Codex on Windows: hooks call `npx.cmd`, since PowerShell's default policy blocks `npx.ps1` (`hooks.command_windows`).
- Clear error when agentcrew runs inside a sandbox that forbids starting programs.

## 0.2.0

- `agentcrew review`: proofs, then a headless, read-only review by the other provider. The critic subagent of each harness wraps it.
- `agentcrew close`: scribe pass from failures and reviewer lessons to `team/lessons.md`.
- `agentcrew lessons list|retire`.

## 0.1.0

- `crew.config.yaml`, `init`, `sync`, `doctor`.
- Native files for Claude Code and Codex: subagents, skills, hooks, `AGENTS.md`.
- Hooks: lesson injection, guardrails, failure ledger, no "done" while the proofs are red.

## Next

- 0.4: headless runner for the whole graph (`agentcrew run`), with worktrees and budgets.
- 0.5: weekly tuning loop (`agentcrew propose`), A/B-tested with `eval`.
