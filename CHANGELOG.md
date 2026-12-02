# Changelog

## 0.5.0

- `agentcrew propose`: one team change from the evidence (scoreboard, failed checklist items, reviews, failures, runs, earlier proposals). It is written to `team/proposals/` and not applied. Only team files may change, never the exam. One change at a time.
- `agentcrew tune`: A/B exam of the current team against the proposal, on the same tasks, grader and proofs. The proposal is kept only if the score goes up and tokens per task grow by at most `loops.tuning.max_cost_increase`. A kept proposal is applied to the working tree and synced, with a changelog line saying how to revert it; nothing is committed. `--runner`, `--repeat`, `--no-apply`, `--apply`.
- `agentcrew propose --print-schedule`: cron and Task Scheduler lines for the weekly loop.
- `eval` tests the team in its worktree (overlay of team files) while the exam stays the project's.

## 0.4.0

- `agentcrew run`: the team graph of the method. A router, the lead's briefs (owns / must not touch / done means), workers in parallel worktrees, join, cross-model critic with fixes routed to the owners, and the scribe. The result is one commit on a new branch, with a report in `team/runs/`.
- Time and token budgets for a run, `--plan` to stop after the briefs.
- `agentcrew eval --runner` scores the graph instead of one lead session.
- New `router` role (`mode: headless`: used only by `run`, no native file).
- Config: `eval.setup`, `eval.allow_shell`, `eval.trust_codex_hooks` and `eval.codex_sandbox` move to `headless.*`, shared by `run` and `eval`.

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
