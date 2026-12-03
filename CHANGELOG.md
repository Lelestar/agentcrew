# Changelog

## 0.5.2

Runs that claimed too much:

- The critic now gets what was asked: the request and every brief's "done means". In `run` this is automatic; by hand, use `agentcrew review --task "<request>"` or `--file <brief.md>`. Run `agentcrew sync` to update the critic subagents.
- `run` no longer ends as accepted when a worker failed. A failed worker gets a second try, then a turn in the fix round; if its brief is still unfinished, the run is handed to you. When no worker could do anything, the run reports an error.
- `run` puts files in the right folder with `diff.noprefix` in your git config, and works with commit signing on and with files that are not UTF-8.
- Briefs may own `src/**/*.{ts,tsx}` and folders like `app/[id]`. Workers' changes there used to be taken out. `guardrails.protected_paths` understands braces too.

Lost data:

- `sync` keeps a file of yours that sits where a generated one should go, and says so (exit code 1). `sync --force` replaces it.
- New files with accents in their name are part of reviews, and changing them re-runs the proofs.
- `eval` saves its report after every task. A program still running in a worktree no longer makes `eval` or `run` fail on Windows.
- When `run` hits its budget, the briefs already finished are on the WIP branch.
- The scribe pass after a `run`, or with `close --since`, no longer hides earlier failures from the next `close`.

Also: `review --base <branch>` starts where your work forked, so newer commits on that branch are left out.

## 0.5.1

- A tuning proposal can no longer change the grader's prompt, the hooks (except how many lessons they inject) or the `headless` section, so it can never widen the sandbox or turn off a safety net. `tune` refuses to re-test a proposal that is already applied.
- `agentcrew lessons add "<rule>"`: a lesson from your own correction. The scoreboard's "Human corrections" column now counts these, plus team runs handed back to you.
- Exit code 2 whenever a command could not run, so scripts can tell it from a verdict (1). Hooks still exit 1, which never blocks the harness.
- Files agentcrew writes itself (run reports, proposals, exam results, scoreboard) no longer trigger the proofs at the end of a session nor show up in reviews. Agents may not edit run reports and proposals (`guardrails.protected_paths`).
- `propose --print-schedule`: `tune` also runs when `propose` writes nothing, so an untested proposal still gets its test.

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
