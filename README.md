# agentcrew

Define a self-improving agent team **once**, then run it in **Claude Code**, **Codex** and (later) other harnesses, on Windows, macOS and Linux.

agentcrew reads one config file plus a few markdown prompts and generates each harness's **native** files (subagents, skills, hooks, `AGENTS.md`). Your harness keeps running on its own; agentcrew only steps in through small hooks that share one logic:

| Hook | What it does |
|---|---|
| **inject lessons** (session start) | Puts the most recent lessons from `team/lessons.md` into the agent's context. |
| **guardrails** (before a tool runs) | Refuses edits to protected paths (`evals/**`, `.env*`…) and blocked commands (`git push`…). |
| **failure ledger** (after a failed command) | Appends the failed command and its output tail to `team/failures.jsonl`. |
| **no "done" while red** (stop) | Re-runs your proof commands when the agent says it is finished. If they fail, the agent is sent back with the output, up to N times, then you take over. |

On top of the hooks, four commands close the self-improvement loop:

| Command | What it does |
|---|---|
| `agentcrew review` | **Cross-model review.** Runs the proofs, then sends the uncommitted changes to the *other* provider (Codex reviews Claude's work, Claude reviews Codex's) for ACCEPT or REJECT, with numbered fixes and a LESSON. |
| `agentcrew close` | **Scribe pass.** Turns recent failed commands and reviewer lessons into a few short rules in `team/lessons.md`. |
| `agentcrew lessons retire` | Retires lessons no review found relevant for 30 days, and keeps the active list under its cap. |
| `agentcrew eval` | **Exam.** Runs your golden tasks with the current team in throwaway worktrees. The other provider grades each checklist, and the result goes to `team/scoreboard.md`. |

## Credits

The method comes from **NO1ennn ([@N01ennn](https://x.com/N01ennn))**, *[How to Build the Most Powerful Self-Improving Agent Team With Gemini 4 Neon (Harness, Graphs, Loops)](https://x.com/N01ennn/status/2126759995866014141)* (December 2026). The article covers:
- the three layers (harness, graph, loops);
- the lead / workers / critic / scribe / grader roles;
- the team memory files and the three hooks;
- the golden-task evals.

The article builds all of this on Gemini and Google Antigravity. agentcrew re-implements the same ideas for Claude Code and Codex without tying them to one model, harness or OS. It is an independent project, not affiliated with the author.

## Quick start

```sh
npm i -D agentcrew          # not published yet: npm i -D /path/to/agentcrew
npx agentcrew init          # crew.config.yaml, .crew/roles, .crew/skills, team/, evals/
# review crew.config.yaml (proof commands!) and .crew/roles/*.md
npx agentcrew sync          # writes .claude/, .codex/, .agents/skills, AGENTS.md, CLAUDE.md
npx agentcrew doctor        # checks the environment and the generated files
npx agentcrew review        # cross-model review of your uncommitted changes
npx agentcrew close         # turn the session's mistakes into lessons
npx agentcrew eval         # score the team on evals/golden/ (once you have written some tasks)
```

Commit everything except `.crew/.state/` and `.claude/worktrees/` (added to `.gitignore` by `init`).

**Codex:** project hooks only load in trusted projects, and every new or changed hook must be approved once with `/hooks`.

## What you edit

```
crew.config.yaml        harnesses, model aliases, roles, proof commands, hooks, memory limits, guardrails
.crew/roles/<role>.md   one prompt per role ({{proof}}, {{fix_rounds}}, {{memory_dir}}… are filled in)
.crew/skills/<name>/    shared skills (SKILL.md), copied to .claude/skills and .agents/skills
team/                   team memory: lessons.md, failures.jsonl, reviews.jsonl, scoreboard.md, changelog.md, proposals/
evals/golden/           your golden tasks (the team's exam: agents may not edit them)
```

Every field is documented in `schema.json`. The `# yaml-language-server` line at the top of the config gives you completion and validation in VS Code with the YAML extension.

```yaml
models:
  strong: { claude-code: opus, codex: <model-id>, effort: high }   # omit a harness to inherit its session model
  cheap:  { claude-code: haiku, effort: low }

roles:
  lead:   { mode: main, model: strong, max_files: 1 }   # main = written into AGENTS.md for the main session
  worker: { model: cheap, isolation: worktree }
  critic: { model: strong, access: readonly, harness: other }   # other = a different provider than the one that wrote the code

proof:
  - npm test
  - { run: "./gradlew test", windows: "gradlew.bat test" }      # per-OS variant
```

## What gets generated

| | Claude Code | Codex |
|---|---|---|
| Team contract | `CLAUDE.md` imports `AGENTS.md` | `AGENTS.md` |
| Subagents | `.claude/agents/<role>.md` (model, effort, tools by access level, worktree isolation) | `.codex/agents/<role>.toml` (model, reasoning effort, instructions) |
| Skills | `.claude/skills/` | `.agents/skills/` |
| Hooks | `.claude/settings.json` (merged: your settings and hooks are kept) | `.codex/hooks.json` (merged) |

agentcrew-managed regions are marked; everything else in `AGENTS.md`, `CLAUDE.md` and the settings files stays yours. Files that are no longer generated are deleted, unless you edited them by hand. `agentcrew sync --check` exits 1 when something is out of date (useful in CI).

## Cross-model review and team memory

```sh
agentcrew review                     # reviewer chosen from roles.critic.harness (default: the other provider)
agentcrew review --via claude-code   # force a reviewer
agentcrew review --base main         # review everything since main, not only uncommitted work
agentcrew review --json              # machine-readable report
```

`review` works in this order:
1. It runs your proof commands. A red proof is a REJECT and no model is called.
2. It sends the diff, the critic prompt and the active lessons to the reviewer CLI, headless and read-only (`claude -p` with read-only tools, or `codex exec -s read-only` with a JSON schema).
3. It prints the verdict and appends it to `team/reviews.jsonl`.

Exit code: 0 ACCEPT, 1 REJECT, 2 the review could not run (CLI missing, not logged in, timeout). On exit 2 there is no verdict and nothing is recorded.

You rarely call it by hand. When the critic should run on the other provider, `sync` generates the `critic` subagent of each harness as a thin wrapper around `agentcrew review --via <other>`, so the lead's usual "have the critic review it" becomes a cross-model review.

`close` reads the failed commands and reviewer lessons since the last close (default: the last 7 days). It asks the scribe for at most `memory.max_new_per_run` new lessons and retires the duplicates. It writes `lessons.md` and a `changelog.md` line with the revert command. Check the result with `git diff team/`. `--dry-run` shows the result without writing anything.

`lessons list` shows each active lesson with how often reviews found it relevant. `lessons retire` moves to `## Retired` the lessons not seen for `memory.retire_after_days`, using their date or the last review that cited them. It then keeps the oldest-seen ones out while more than `memory.max_active_lessons` are active.

The CLIs that `review` and `close` start run with `AGENTCREW_NESTED=1`. Inside them, the agentcrew hooks only apply the guardrails: no lesson injection, and no proof re-run on stop.

## Golden-task exam

A golden task is a real past task of your project, with a checklist the grader can verify:
- one markdown file in `evals/golden/`;
- sections `## Task` and `## Checklist`, plus optionally `## Context` and `## Out of scope`;
- optional front matter `base: <commit>` to start from the code as it was before the change.

The format is in `evals/golden/README.md`, and the `write-golden-task` skill drafts one. `agentcrew eval --list` checks the files.

```sh
agentcrew eval                          # every task, team on lead_harness
agentcrew eval add-json-flag --keep     # one task, keep its worktree to look at
agentcrew eval --harness codex --label codex-team
```

For each task, `eval`:
1. Creates a git worktree outside the project at the task's `base`. It copies the *current* team into it (config, `.crew/`, active lessons; committed or not) and runs `sync`. It removes the golden tasks, so the agent never sees a checklist.
2. Runs `eval.setup` (dependency install, guessed by `init`) and commits, so the agent's work is exactly the diff from there.
3. Runs the lead headless on the task, with its hooks, edits allowed and shell commands allowed (`eval.allow_shell`).
4. Records the diff, runs the proofs and counts the team's own reviews.
5. Asks the grader (the other provider by default) to pass or fail each checklist item with evidence. The score is the share of items passed, out of 10. If the agent changed nothing, the score is 0 and no grader is called.
6. Removes the worktree, plus any worktree the agent's subagents left in your checkout.

Each run writes `evals/results/<run>.json` and adds a row to `team/scoreboard.md`. A row holds:
- the score;
- the REJECTs before the first ACCEPT;
- the cost per task: dollars from Claude Code, tokens from both;
- the lessons added and retired over the past 7 days.

The "human corrections" column is not measured yet.

An eval runs real sessions on your subscriptions: a small task costs one to five minutes and roughly 0.5 to 1.5 M tokens.

## Configuration knobs worth knowing

- `hooks.command`: how harnesses call agentcrew. The default is `npx --no-install agentcrew`. Use `agentcrew` with a global install to save the npx start-up time on every hook.
- `hooks.command_windows`: what Codex runs on Windows, where it starts hooks in PowerShell. By default `npx` becomes `npx.cmd`, because the default execution policy blocks `npx.ps1`.
- `hooks.verify_before_stop`: `max_attempts`, `timeout_s`, `only_when_dirty` (skip when the git tree is clean). Proofs are not re-run when nothing changed since the last green run.
- `guardrails.blocked_commands`: plain text is a substring match; `/regex/flags` is a regex.
- `review`: `role` (default `critic`: its prompt, model and `harness` are used), `run_proofs`, `timeout_s`, `max_diff_kb`.
- `close`: `role` (default `scribe`), `timeout_s`, `since_days`.
- `eval`: `setup`, `timeout_min`, `allow_shell`, `trust_codex_hooks`, `codex_sandbox`, `dir`, `results_dir`.

## Limits (v0.3)

- **Guardrails are best effort.** They check edit tools and shell command text; a shell command that writes a protected file indirectly is not caught.
- **Codex exit codes.** Codex gives hooks the shell output only, with no exit code. On Codex, the failure ledger therefore recognises failures from output patterns (`npm error`, `error TS…`, `Traceback`, `FAIL`…), and each entry records how it was detected. Turn this off with `hooks.log_failures.heuristic: false`. Claude Code has a dedicated failure event with the exit code.
- **Codex's sandbox and agentcrew commands.** Hooks are fine: Codex starts them outside its sandbox. Commands an agent runs inside the sandbox are not.
  - On Windows, a program started there cannot start other programs.
  - On every OS, the sandbox has no network.
  - So a Codex agent must run `agentcrew review` or `close` outside the sandbox. The generated critic says so, and Codex asks you to approve it.
  - `codex exec` cannot ask for approval. In `eval`, a Codex team's critic therefore fails unless `eval.codex_sandbox: danger-full-access`, which lifts the sandbox on the whole machine.
  - Claude Code's shell has no sandbox unless you enable one.
- **Desktop apps and IDE extensions.** The generated files belong to the project, so any front-end built on the same engine should pick them up (Claude desktop / IDE extensions for Claude Code, the Codex app / IDE extension for Codex). This is only tested with the CLIs so far. These apps run `hooks.command` from their own environment: on macOS, apps launched from the Dock do not see your shell `PATH` (nvm, volta…). If hooks do not fire there, use an absolute command, for example `hooks.command: /usr/local/bin/node /path/to/node_modules/agentcrew/dist/cli.js`.
- **Finding the CLIs.** `claude` and `codex` are looked up on `PATH`. Override with `binaries.<harness>` in the config (whole team) or `AGENTCREW_CLAUDE_BIN` / `AGENTCREW_CODEX_BIN` (one machine). agentcrew never guesses install paths. `doctor`, `review` and `close` use the CLIs; the hooks are run by the harness itself.
- **Read-only roles on Codex.** Codex custom agents cannot set their own sandbox, so read-only roles rely on their instructions plus the guardrail hook.
- **Cross-model roles.** Only the review role actually runs on the other provider. For other roles, `harness: other` is only recorded in `AGENTS.md`; the grader follows with `agentcrew eval`.
- **Review cost and time.** Each review is one headless run of the other CLI on your subscription, usually 15 to 60 seconds. The critic wrapper tells the agent to allow up to `review.timeout_s` plus the proof time. If its shell tool has a shorter limit, it should run the command in the background.
- **Lessons need a human look.** `close` writes lessons directly, so the next sessions get them. Nothing is committed: review `git diff team/` and revert what you do not want.

## Roadmap

- **0.1**: config, `init`, `sync`, `doctor`, the four hooks.
- **0.2**: `agentcrew review` (cross-model critic through `claude -p` / `codex exec`), `close` (scribe pass), `lessons list|retire`.
- **0.3** (this): golden tasks, grader, scoreboard (`agentcrew eval`).
- **0.4**: headless graph runner (`agentcrew run`) with worktrees and budgets.
- **0.5**: weekly tuning loop (`agentcrew propose` + A/B).

## Tested with

- Claude Code 2.1.334, headless, on Windows: lessons injected, `Stop` blocked a red `npm test` until the agent fixed the bug.
- Codex CLI 0.173, `codex exec`, on Windows: lessons injected, `apply_patch` on `evals/` denied, failed `npm run nope` logged (output pattern), `Stop` blocked a red `npm test` until the agent fixed the bug.
- `agentcrew review` on Windows, on an untested `average()` that divided by `length - 1` while `npm test` passed. Codex and Claude (Opus) both rejected it with the right fix and a LESSON.
- A Claude Code session (Sonnet) asked its `critic` subagent for a review. The subagent ran `agentcrew review --via codex` and Claude fixed the code after each REJECT. It stopped after the 2 allowed fix rounds and handed back to the human.
- `agentcrew close` with Claude (Haiku) as the scribe merged five reviewer lessons into three rules.
- `agentcrew eval` on a golden task ("add clamp", 5 checklist items):
  - Claude team (Opus lead), graded by Codex: 10/10 in 99 s for $0.49, with one cross-model review (ACCEPT).
  - Codex team, graded by Claude: 8/10 in three runs. Each time, Codex claimed tests it had not written; the grader caught it against the diff.

## Development

```sh
npm install
npm run build      # tsc + schema.json
npm test           # vitest (unit + end-to-end on temp git repos)
```

Requires Node 22 or later. CI runs Node 24 on Ubuntu, Windows and macOS, plus Node 22 on Ubuntu.

Layout:
- `src/core`: config schema, proof runner, team memory, git and glob helpers, headless CLI runner, golden tasks, eval worktrees.
- `src/hooks`: hook logic shared by every harness.
- `src/adapters/<harness>.ts`: native file generation, translation of hook stdin/stdout, and how to run one prompt headless. A new harness means one new adapter.
- `src/commands`: one file per command (`review`, `close`, `lessons`, `eval`…).
- `src/generate`: `AGENTS.md`, merges of files the user also edits, the sync manifest.
- `templates/`: what `init` scaffolds (`crew/` becomes `.crew/`).

Hooks must stay cross-OS (Node only, no shell scripts) and must never break a session: an internal error exits 1, which both harnesses treat as non-blocking.
