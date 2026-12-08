# Configuration

Everything lives in `.crew/config.yaml`. Every field is documented in [`schema.json`](../schema.json). With the `# yaml-language-server` line that `init` puts at the top of the file, VS Code (YAML extension) gives you completion and validation.

## Models and roles

```yaml
models:
  strong: { claude-code: opus, codex: <model-id>, effort: high }   # omit a harness to inherit its session model
  quick:  { claude-code: opus, effort: low }
  mid:    { claude-code: sonnet, effort: medium }
  cheap:  { claude-code: haiku, effort: low }

roles:
  router: { mode: headless, model: quick, access: readonly }   # headless = only used by agentcrew run
  lead:   { mode: main, model: strong, max_files: 1 }   # main = written into AGENTS.md for the main session
  worker: { model: mid, isolation: worktree }
  critic: { model: strong, access: readonly, harness: other }   # other = a different provider than the one that wrote the code
```

Each role's prompt comes with agentcrew; your own `.crew/roles/<role>.md` replaces it (copy the original from `node_modules/agentcrew/templates/crew/roles/`). With `harness: other`, the critic subagent of each harness becomes a thin wrapper around `agentcrew review --via <other provider>`. For other roles, `harness: other` is only recorded in `AGENTS.md`.

## Proof commands

```yaml
proof:
  - npm test
  - { run: "./gradlew test", windows: "gradlew.bat test" }   # per-OS variant
```

The proofs decide whether work is done: the stop hook, `review` and `eval` all run them. `init` guesses them from your project; check them.

## Knobs worth knowing

| Key | Default | Meaning |
|---|---|---|
| `hooks.command` | `npx --no-install agentcrew` | How harnesses call agentcrew. With the default, hooks start the project's agentcrew with `node` directly and use `npx` only when it is not installed there. With a global install, set it to `agentcrew`. |
| `hooks.command_windows` | `command` with `npx` → `npx.cmd` | What Codex runs on Windows. See [harness notes](harnesses.md#codex-on-windows). |
| `hooks.verify_before_stop` | 3 attempts | `max_attempts`, `timeout_s`, `only_when_dirty`. Proofs are not re-run when nothing changed since the last green run. |
| `hooks.log_failures.heuristic` | `true` | On Codex, detect failed commands from their output. See [harness notes](harnesses.md#codex). |
| `local` | `false` | Keep agentcrew out of git: see [local mode](usage.md#without-committing-anything-local-mode). `init --local` sets it. |
| `guardrails.protected_paths` | `.crew/evals/**`, `.crew/team/runs/**`, `.env*`… | Globs agents may not edit. |
| `guardrails.blocked_commands` | `git push`… | Plain text matches a substring; `/regex/flags` is a regex. |
| `memory` | | `max_active_lessons`, `max_new_per_run`, `retire_after_days`. |
| `review` | | `role` (default `critic`), `run_proofs`, `timeout_s`, `max_diff_kb`. |
| `close` | | `role` (default `scribe`), `timeout_s`, `since_days`. |
| `headless` | | Agents agentcrew starts itself (`run`, `eval`): `setup` (dependency install in each fresh worktree, guessed by `init`), `allow_shell`, `trust_codex_hooks`, `codex_sandbox`. |
| `run` | | `timeout_min`, `max_tokens`, `max_briefs`, `close`, `branch_prefix`. See [team runner](run.md). |
| `eval` | | `timeout_min`, `parallel`, `dir`, `results_dir`. See [golden-task exam](eval.md). |
| `prices` | | USD per million tokens, by model id. Lets `tune` compare the cost of Codex models. |
| `loops.tuning` | | `max_cost_increase` (0.1), `max_luck` (0.1), `min_saving` (0.2), `role`, `repeat`, `runner`, `min_days_between`, `timeout_s`. See [weekly tuning](tuning.md). |
| `binaries.<harness>` | `PATH` lookup | Path to the `claude` or `codex` executable for the whole team. On one machine only, use `AGENTCREW_CLAUDE_BIN` / `AGENTCREW_CODEX_BIN`. |

After editing the config or a role, run `agentcrew sync`.
