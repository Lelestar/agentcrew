# Changelog

## 0.13.3

- **Global install from a release.** `npm i -g github:Lelestar/agentcrew` fails with npm 11: npm builds a package from git with a second install, which a global install makes global too, so TypeScript is missing. Each version now has a GitHub release with the package already built: `npm i -g https://github.com/Lelestar/agentcrew/releases/latest/download/agentcrew.tgz`.

## 0.13.2

- `doctor` checks the hook command the way Claude Code and Codex run it, through a shell. It reported the command of local mode (`node "<path>/cli.js"`) as failing, though the hooks worked.

## 0.13.1

- `init` no longer moves projects of 0.12 or earlier into `.crew/`, and only `.crew/config.yaml` is read: set such a project up again.

## 0.13.0

- **Fewer files in your project.** agentcrew keeps its own in one folder, `.crew/`: the config (`.crew/config.yaml`), the team memory (`.crew/team/`) and the exam (`.crew/evals/`). Roles and skills come with agentcrew: `.crew/roles/` and `.crew/skills/` hold only the ones you change. Memory files are created when first needed. `CLAUDE.md` moved to `.claude/CLAUDE.md`. At the root, only what Claude Code and Codex read there is left: `.claude/`, `.codex/`, `.agents/`, `AGENTS.md`.
- **Local mode:** `agentcrew init --local` keeps agentcrew out of git (`.git/info/exclude`), leaves the files the project commits alone (`AGENTS.override.md`, `CLAUDE.local.md`, `.claude/settings.local.json`), and calls the agentcrew installed on your machine. See [usage](docs/usage.md#without-committing-anything-local-mode).
- **`/team` starts from your files as they are**, uncommitted changes included, and accepted work lands in your files, not committed. The result is also kept under `refs/crew/<run>`. It goes on a branch `crew/<run>` when the run is not accepted, when your files changed in the same places meanwhile, or with `run --branch`.

## 0.12.0

- `/team <task>` in Claude Code (`$team` in Codex) gives a task to the whole team from the chat, every step enforced (`agentcrew run`), and reports the result branch.
- How to use agentcrew, in three moments (install, every day, every week): in the README, `agentcrew --help` and the new [usage guide](docs/usage.md).

To update a project: run `agentcrew init` (adds the `team` skill, keeps your files), then `agentcrew sync`.

## 0.11.1

- Agents are told to use `npm.cmd` and `npx.cmd` when PowerShell refuses `npm` and `npx`. Run `agentcrew sync` after updating.

## 0.11.0

- `/learn` in Claude Code (`$learn` in Codex) replaces the `close-run` skill. It turns your corrections, the failed commands and the critic's remarks into a few proposed lessons, and records only those you accept.
- Two reminders, only when there is something to learn: at the end of a task where you corrected the agent, and at the start of a session for critic remarks and repeated errors.

To update a project: run `agentcrew init` (adds the skill, keeps your files), delete `.crew/skills/close-run/` and the `close-run` step of `.crew/roles/lead.md`, then run `agentcrew sync`.

## 0.10.0

- `agentcrew weekly`: the two-minute weekly read. Exam score, cost, reviews, weakest role, best change, unused lessons and the next step, from the team's own files and without a model call.
- `agentcrew eval --parallel <n>` (or `eval.parallel`, also used by `tune`) runs several golden tasks at the same time.

## 0.9.0

- Hooks start the project's agentcrew with `node` instead of `npx`: about 0.2 s per command or edit instead of 1 s. They also work from a subfolder that has its own `package.json`. A `hooks.command` of your own is used as is.
- In `run`, the critic can run commands to check behaviour. It works in a throwaway copy, and files it changes are put back. `agentcrew review` in your own folder stays read-only.
- `agentcrew doctor --proof` also runs each proof command once.

Run `agentcrew sync` after updating. In Codex, approve the changed hooks with `/hooks`: until then they do not run.

## 0.8.0

Safety:

- `team/failures.jsonl` is committed with your project: tokens, passwords and keys are now masked in it (best effort). Check what older entries contain.
- Protected paths are also matched in another case on Windows and macOS (`Evals/`), and for Codex patches that name files from a subfolder. A `run` that changed protected files through a shell command is handed to you.

Fewer surprises:

- Failures and reviews of subagents in their own worktree are kept in the project's team memory. They were lost with the worktree.
- A proof that leaves a program running in the background no longer blocks until its time limit.
- `run` checks that the critic's CLI is installed before any worker starts, and gives the fixer the output of a red proof. An agent that answers with malformed JSON gets a second try.
- `sync` takes agentcrew's hooks out of a harness you disabled, and writes the same `AGENTS.md` on every OS.
- The critic subagent that only relays `agentcrew review` runs at low effort.
- `review`, `close` and the hooks work in a project that is a subfolder of its git repository. `run`, `eval`, `propose` and `tune` need it at the root and now say so.

Run `agentcrew sync` after updating.

## 0.7.0

Closer to the method:

- The critic remembers its last REJECT: the next review of the same change first checks those points instead of starting over. `review` counts the fix rounds and says when to stop; it was only an instruction, and leads went past it. Leads are told to pass on the human's request without adding requirements (new projects; copy the two sentences about "done means" from `templates/crew/roles/lead.md` into yours). Run `agentcrew sync` to update the critic subagents.
- The critic rejects only what the author of the request would send back. In a real exam it kept rejecting a `slugify` over Thai tone marks.
- After the last fix round, `review` tells the lead to bring the work into the main checkout. It could stay in a worker's worktree.
- The scribe counts repeats over 30 days. A mistake made once per session used to look like a one-off every time. A reviewer's lesson now needs a second occurrence too. Lessons read "when <situation>, do <action>, because <evidence>".
- New projects get workers on a mid-tier model and a router on the strong model at low effort (both were on the cheapest one). To do the same in an existing project, copy the `quick` and `mid` aliases from [configuration](docs/configuration.md#models-and-roles).
- A tuning proposal names the weakest role, which it should help, and the golden tasks that should score higher.

## 0.6.0

An exam that measures:

- The exam runs in a copy of the project without its git history. The agent could read the checklists there, and the real solution for tasks that start in the past.
- The grader can run commands in that copy, so an item about behaviour is checked by running it.
- Red proofs count as one more failed item. A golden task can have its own `proof:` commands, for code too old for the project's.
- "Rounds to ACCEPT" counts the REJECTs of tasks that were never accepted.

A tuning loop you can trust:

- `tune` keeps a proposal only if its gain is more than luck (`loops.tuning.max_luck`, 10 %). In a simulation, an identical team used to pass as better almost half the time. With too few tasks to tell, `tune` says which `--repeat` is enough before it runs any exam.
- A proposal that does the same work for at least 20 % less is kept too, if no task scores lower over at least 10 comparisons (`loops.tuning.min_saving`).
- The cost limit counts dollars, not only tokens: a bigger model at equal tokens no longer passes as free. Codex reports no cost, so give its models a price under `prices`.
- The proposer sees which tasks lose points and why in one word, never the checklists, and works in a copy without the exam.
- A proposal can no longer change the grader's model or the critic's provider.
- You approve before the exam: `propose --print-schedule` only schedules the proposal, and `agentcrew propose --reject` turns it down. **If you scheduled the old line, replace it: it runs `tune`, which applies what it keeps.**
- A proposal is merged with what changed in the team files since. Dropped and rejected proposals are in the changelog too.

`agentcrew revert <id>` undoes a change to the lessons or an applied proposal, also after a commit, and keeps later changes. Without an id it lists them.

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
