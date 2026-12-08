# agentcrew

[![ci](https://github.com/Lelestar/agentcrew/actions/workflows/ci.yml/badge.svg)](https://github.com/Lelestar/agentcrew/actions/workflows/ci.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
![node >= 22](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)

**Define a self-improving agent team once, run it in Claude Code and Codex.**

You describe roles, models and proof commands in one config file. agentcrew writes the native files of each harness: subagents, skills, hooks, `AGENTS.md`. Small hooks and a few commands then make the team learn from its mistakes:

- **Guardrails and proofs.** Agents cannot edit protected paths, and cannot say "done" while your tests are red.
- **Cross-model review.** Codex reviews Claude's work and Claude reviews Codex's.
- **Team memory.** Failed commands and reviewer feedback become short lessons, loaded into every new session.
- **Team runner.** One command runs the whole graph: a router, a lead that writes briefs, workers in parallel, the cross-model critic, and a scribe. It starts from your files as they are, and accepted work lands in them, for you to review and commit.
- **Exam.** Golden tasks from your project score the team over time, so you can tell whether a change made it better.
- **Weekly tuning.** The team proposes one change to itself. It is kept only if the exam score goes up at a similar cost.

## Using it

You need Node 22+, git, and the Claude Code and Codex CLIs, both logged in. With only one of them, set `harnesses` and `lead_harness` in `.crew/config.yaml`.

```
Once: install
  npm i -D github:Lelestar/agentcrew   not on npm yet
  npx agentcrew init                  then check the proof commands in .crew/config.yaml
  npx agentcrew sync                  then in Codex: /hooks to approve the hooks. Commit the files.

Every day: in Claude Code or Codex
  your request, as usual              questions, fixes, small tasks
  /team <task>                        a feature: the whole team, every step enforced, result in your files
  /learn                              end of session: keep what you corrected (Codex: $team, $learn)

Every week, once you have golden tasks
  agentcrew weekly                    is the team getting better?
  agentcrew propose, agentcrew tune   one change to the team, kept only if the exam says it helps
```

Everything agentcrew adds lives in `.crew/` and in the folders Claude Code and Codex read (`.claude/`, `.codex/`, `.agents/`, `AGENTS.md`). To try it on a project without committing anything, install it globally and run `agentcrew init --local`.

The [usage guide](docs/usage.md) explains each moment.

## Documentation

- [Using agentcrew](docs/usage.md): install, every day, every week.
- [How it works](docs/how-it-works.md): files you edit, files generated, hooks, team memory.
- [Configuration](docs/configuration.md): models, roles, proofs, hooks, guardrails.
- [Team runner](docs/run.md): `/team` and `run`, the graph, budgets, where the result goes.
- [Review and lessons](docs/review-and-lessons.md): `review`, `close`, `lessons`.
- [Golden-task exam](docs/eval.md): writing tasks, `eval`, the scoreboard and what its costs mean.
- [Weekly tuning](docs/tuning.md): `propose`, `tune`, the keep rule, scheduling.
- [Harness notes](docs/harnesses.md): Claude Code and Codex specifics, Windows, desktop apps, tested versions.

## Status

Early (0.13): every layer and loop of the method is in place, tested on Windows with Claude Code and the Codex CLI. See the [changelog](CHANGELOG.md).

## Credits

The method comes from NO1ennn ([@N01ennn](https://x.com/N01ennn)), *[How to Build the Most Powerful Self-Improving Agent Team With Gemini 4 Neon (Harness, Graphs, Loops)](https://x.com/N01ennn/status/2126759995866014141)* (December 2026). The article builds it on Gemini and Google Antigravity; agentcrew re-implements the ideas for Claude Code and Codex, on any OS. It is an independent project, not affiliated with the author.

## License

[MIT](LICENSE). Contributions welcome: see [CONTRIBUTING.md](CONTRIBUTING.md).
