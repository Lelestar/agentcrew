# agentcrew

[![ci](https://github.com/Lelestar/agentcrew/actions/workflows/ci.yml/badge.svg)](https://github.com/Lelestar/agentcrew/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)

**Define a self-improving agent team once, run it in Claude Code and Codex.**

You describe roles, models and proof commands in one config file. agentcrew writes the native files of each harness: subagents, skills, hooks, `AGENTS.md`. Small hooks and a few commands then make the team learn from its mistakes:

- **Guardrails and proofs.** Agents cannot edit protected paths, and cannot say "done" while your tests are red.
- **Cross-model review.** Codex reviews Claude's work and Claude reviews Codex's.
- **Team memory.** Failed commands and reviewer feedback become short lessons, loaded into every new session.
- **Team runner.** One command runs the whole graph: a router, a lead that writes briefs, workers in parallel, the cross-model critic, and a scribe. The result lands on a branch for you to merge.
- **Exam.** Golden tasks from your project score the team over time, so you can tell whether a change made it better.
- **Weekly tuning.** The team proposes one change to itself. It is kept only if the exam score goes up at a similar cost.

## Quick start

You need Node 22+, git, and the Claude Code and Codex CLIs, both logged in. With only one of them, set `harnesses` and `lead_harness` in `crew.config.yaml`.

```sh
npm i -D agentcrew        # not on npm yet: npm i -D github:Lelestar/agentcrew
npx agentcrew init        # crew.config.yaml, .crew/ (roles, skills), team/, evals/
npx agentcrew sync        # writes .claude/, .codex/, .agents/skills, AGENTS.md, CLAUDE.md
npx agentcrew doctor      # checks the environment and the generated files
```

Before `sync`, check the proof commands in `crew.config.yaml`. Commit the generated files.

**Codex: trust the project, then approve the hooks with `/hooks`.** Until then, guardrails and proofs do not run there. Do it again when an update changes the hooks. Then work in Claude Code or Codex as usual.

| Command | What it does |
|---|---|
| `agentcrew run "<task>"` | The whole team on one task. The result is a new branch `crew/<run>`. |
| `agentcrew review` | Runs the proofs, then asks the other provider to ACCEPT or REJECT your uncommitted changes. |
| `/learn` in the chat | Turns your corrections and the team's mistakes into lessons, once you approve them. Codex: `$learn`. |
| `agentcrew close` | The same without you: from recent failures and reviewer lessons only. |
| `agentcrew lessons list\|retire` | Shows which lessons reviews still find relevant, and retires the stale ones. |
| `agentcrew eval` | Runs the golden tasks with the current team. The other provider grades them, and the score goes to `team/scoreboard.md`. |
| `agentcrew propose` / `tune` | One proposed team change, then an A/B exam that keeps it or drops it. |
| `agentcrew weekly` | Is the team getting better? A few lines to read once a week. |

## Documentation

- [How it works](docs/how-it-works.md): files you edit, files generated, hooks, team memory.
- [Configuration](docs/configuration.md): models, roles, proofs, hooks, guardrails.
- [Team runner](docs/run.md): `run`, the graph, budgets, the result branch.
- [Review and lessons](docs/review-and-lessons.md): `review`, `close`, `lessons`.
- [Golden-task exam](docs/eval.md): writing tasks, `eval`, the scoreboard and what its costs mean.
- [Weekly tuning](docs/tuning.md): `propose`, `tune`, the keep rule, scheduling.
- [Harness notes](docs/harnesses.md): Claude Code and Codex specifics, Windows, desktop apps, tested versions.

## Status

Early (0.11): every layer and loop of the method is in place, tested on Windows with Claude Code and the Codex CLI. See the [changelog](CHANGELOG.md).

## Credits

The method comes from NO1ennn ([@N01ennn](https://x.com/N01ennn)), *[How to Build the Most Powerful Self-Improving Agent Team With Gemini 4 Neon (Harness, Graphs, Loops)](https://x.com/N01ennn/status/2126759995866014141)* (December 2026). The article builds it on Gemini and Google Antigravity; agentcrew re-implements the ideas for Claude Code and Codex, on any OS. It is an independent project, not affiliated with the author.

## License

[MIT](LICENSE). Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
