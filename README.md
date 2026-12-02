# agentcrew

Define a self-improving agent team **once**, then run it in **Claude Code**, **Codex** and (later) other harnesses, on Windows, macOS and Linux.

agentcrew reads one config file plus a few markdown prompts and generates each harness's **native** files (subagents, skills, hooks, `AGENTS.md`). Your harness keeps running on its own; agentcrew only steps in through small hooks that share one logic:

| Hook | What it does |
|---|---|
| **inject lessons** (session start) | Puts the most recent lessons from `team/lessons.md` into the agent's context. |
| **guardrails** (before a tool runs) | Refuses edits to protected paths (`evals/**`, `.env*`…) and blocked commands (`git push`…). |
| **failure ledger** (after a failed command) | Appends the failed command and its output tail to `team/failures.jsonl`. |
| **no "done" while red** (stop) | Re-runs your proof commands when the agent says it is finished. If they fail, the agent is sent back with the output, up to N times, then you take over. |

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
```

Commit everything except `.crew/.state/` (added to `.gitignore` by `init`).

**Codex:** project hooks only load in trusted projects, and every new or changed hook must be approved once with `/hooks`.

## What you edit

```
crew.config.yaml        harnesses, model aliases, roles, proof commands, hooks, memory limits, guardrails
.crew/roles/<role>.md   one prompt per role ({{proof}}, {{fix_rounds}}, {{memory_dir}}… are filled in)
.crew/skills/<name>/    shared skills (SKILL.md), copied to .claude/skills and .agents/skills
team/                   team memory: lessons.md, failures.jsonl, scoreboard.md, changelog.md, proposals/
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

## Configuration knobs worth knowing

- `hooks.command`: how harnesses call agentcrew. The default is `npx --no-install agentcrew`. Use `agentcrew` with a global install to save the npx start-up time on every hook.
- `hooks.verify_before_stop`: `max_attempts`, `timeout_s`, `only_when_dirty` (skip when the git tree is clean). Proofs are not re-run when nothing changed since the last green run.
- `guardrails.blocked_commands`: plain text is a substring match; `/regex/flags` is a regex.

## Limits (v0.1)

- **Guardrails are best effort.** They check edit tools and shell command text; a shell command that writes a protected file indirectly is not caught.
- **Codex exit codes.** Codex gives hooks the shell output only, with no exit code. On Codex, the failure ledger therefore recognises failures from output patterns (`npm error`, `error TS…`, `Traceback`, `FAIL`…), and each entry records how it was detected. Turn this off with `hooks.log_failures.heuristic: false`. Claude Code has a dedicated failure event with the exit code.
- **Desktop apps and IDE extensions.** The generated files belong to the project, so any front-end built on the same engine should pick them up (Claude desktop / IDE extensions for Claude Code, the Codex app / IDE extension for Codex). This is only tested with the CLIs so far. These apps run `hooks.command` from their own environment: on macOS, apps launched from the Dock do not see your shell `PATH` (nvm, volta…). If hooks do not fire there, use an absolute command, for example `hooks.command: /usr/local/bin/node /path/to/node_modules/agentcrew/dist/cli.js`.
- **Finding the CLIs.** `claude` and `codex` are looked up on `PATH`. Override with `binaries.<harness>` in the config (whole team) or `AGENTCREW_CLAUDE_BIN` / `AGENTCREW_CODEX_BIN` (one machine). agentcrew never guesses install paths. The CLIs are only needed by `doctor` today, and later by cross-model review: the hooks are run by the harness itself.
- **Read-only roles on Codex.** Codex custom agents cannot set their own sandbox, so read-only roles rely on their instructions plus the guardrail hook.
- **Cross-model roles.** `harness: other` is recorded in `AGENTS.md`. Actually running the critic on the other provider comes with `agentcrew review`.

## Roadmap

- **0.1** (this): config, `init`, `sync`, `doctor`, the four hooks.
- **0.2**: `agentcrew review` (cross-model critic through `claude -p` / `codex exec`), `close` (scribe pass), `lessons retire`.
- **0.3**: golden tasks, grader, scoreboard (`agentcrew eval`).
- **0.4**: headless graph runner (`agentcrew run`) with worktrees and budgets.
- **0.5**: weekly tuning loop (`agentcrew propose` + A/B).

## Tested with

- Claude Code 2.1.334, headless, on Windows: lessons injected, `Stop` blocked a red `npm test` until the agent fixed the bug.
- Codex CLI 0.173, `codex exec`, on Windows: lessons injected, `apply_patch` on `evals/` denied, failed `npm run nope` logged (output pattern), `Stop` blocked a red `npm test` until the agent fixed the bug.

## Development

```sh
npm install
npm run build      # tsc + schema.json
npm test           # vitest (unit + end-to-end on temp git repos)
```

Requires Node 22 or later. CI runs Node 24 on Ubuntu, Windows and macOS, plus Node 22 on Ubuntu.

Layout:
- `src/core`: config schema, proof runner, team memory, git and glob helpers.
- `src/hooks`: hook logic shared by every harness.
- `src/adapters/<harness>.ts`: native file generation plus translation of hook stdin/stdout. A new harness means one new adapter.
- `src/generate`: `AGENTS.md`, merges of files the user also edits, the sync manifest.
- `templates/`: what `init` scaffolds (`crew/` becomes `.crew/`).

Hooks must stay cross-OS (Node only, no shell scripts) and must never break a session: an internal error exits 1, which both harnesses treat as non-blocking.
