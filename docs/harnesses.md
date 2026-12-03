# Harness notes

## Claude Code

- Hooks go in `.claude/settings.json`, merged with your own settings and hooks.
- Failed commands have their own hook event, with the exit code.
- Its shell has no sandbox unless you enable one, so the critic can run `agentcrew review` directly.

## Codex

- **Trust and approval.** Codex loads project hooks only in trusted projects, and every new or changed hook must be approved once with `/hooks`.
- **Failed commands.** Codex passes hooks the command output but no exit code. The failure ledger therefore recognises failures from output patterns (`npm error`, `error TS…`, `Traceback`, `FAIL`…), and each entry records how it was detected. Turn this off with `hooks.log_failures.heuristic: false`.
- **Read-only roles.** Codex custom agents cannot set their own sandbox, so read-only roles rely on their instructions plus the guardrail hook.

### Codex on Windows

Codex starts hook commands in PowerShell. There, `npx` resolves to `npx.ps1`, which Windows refuses to run under its default execution policy (`Restricted`). The default hooks call `node`, which is not affected. If `hooks.command` starts with `npx`, Codex gets a Windows variant that calls `npx.cmd`. For any other script, set `hooks.command_windows`.

Your own PowerShell can refuse `npm` and `npx` for the same reason: write `npm.cmd` and `npx.cmd`.

### Codex sandbox

Hooks are not affected: Codex runs them outside its sandbox. Commands the agent runs itself, such as the critic's `agentcrew review`, run inside it:

- The sandbox has no network, and `review` calls the other provider.
- On Windows, with the default `unelevated` sandbox, a program started inside it cannot start other programs, and agentcrew needs git, the proofs and the harness CLIs. The `elevated` sandbox, which needs a one-time admin setup, has not been tested.

The generated critic therefore asks Codex to run `agentcrew review` outside the sandbox, which needs your approval. When it cannot, agentcrew says so instead of failing with an unrelated error. In `eval`, `codex exec` cannot ask for approval: see [golden-task exam](eval.md#codex-teams).

## Desktop apps and IDE extensions

The generated files belong to the project, so any front-end built on the same engine should pick them up: the Claude desktop app and IDE extensions for Claude Code, the Codex app and IDE extension for Codex. So far this is only tested with the CLIs.

These apps run `hooks.command` from their own environment. On macOS, apps launched from the Dock do not see your shell `PATH` (nvm, volta…). If hooks do not fire there, use an absolute command, for example:

```yaml
hooks:
  command: /usr/local/bin/node /path/to/node_modules/agentcrew/dist/cli.js
```

## Finding the CLIs

`review`, `close`, `eval` and `doctor` start `claude` and `codex` themselves, looked up on `PATH`. Override with `binaries.<harness>` in the config (whole team) or `AGENTCREW_CLAUDE_BIN` / `AGENTCREW_CODEX_BIN` (one machine). agentcrew never guesses install paths.

## Tested with

On Windows 11, with Claude Code 2.1.334 and Codex CLI 0.173:

- **Hooks.** In both harnesses, lessons were injected, and an agent that said it was done while `npm test` was red was sent back until it fixed the bug. In Codex, an edit to `evals/` was refused and a failed command was logged from its output.
- **Review.** On an untested `average()` that divided by `length - 1` while `npm test` passed, Codex and Claude (Opus) both rejected it with the right fix and a lesson. In a Claude Code session, the critic subagent delegated to Codex. Claude fixed the code after each REJECT and handed back to the human after the two allowed rounds.
- **Close.** Claude (Haiku) as scribe merged five reviewer lessons into three rules.
- **Eval.** On a five-item task:
  - Claude team (Opus lead), graded by Codex: 10/10 in 99 s, with one cross-model review.
  - Codex team, graded by Claude: 8/10 over three runs. Each time, Codex claimed tests it had not written, and the grader caught it in the diff.

- **Run.** Claude team (Opus lead, Haiku router and workers) with Codex as critic:
  - A median function plus a small CLI, with tests: the lead wrote one brief, since the two parts share `test.js`. Codex rejected twice (blank arguments read as 0, CLI tests that could not catch swapped fields). The worker fixed both and the third review accepted. 3 min 21 s, 8 agent runs. The scribe turned the two rejections into lessons.
  - Two independent parts (a function with its tests, and a README): two briefs, both workers in parallel, accepted at the first review. 61 s, 4 agent runs.
- **Tuning.** `propose` (Claude Opus) read the history and found that reviews kept rejecting untested code. It proposed one change to the worker prompt: test every changed function, edge cases included. `tune --runner` on the "clamp" task: 10/10 on both sides. The proposal got its ACCEPT without a REJECT and used 42 % fewer tokens, but it was dropped because the score did not go up. That is the rule of the method; see [weekly tuning](tuning.md#noise-and-cost) on few tasks and a maxed-out score.

CI runs the test suite on Ubuntu, Windows and macOS.
