# Using agentcrew

agentcrew has no AI of its own. It turns Claude Code and Codex into a team: roles, rules, a shared memory and a second model that reviews the work. You use it in three moments.

## Once: install

```sh
npm i -D github:Lelestar/agentcrew   # not on npm yet
npx agentcrew init                    # .crew/config.yaml
npx agentcrew sync                    # the native files of Claude Code and Codex
npx agentcrew doctor --proof          # checks everything, runs the tests once
```

- Check `proof` in `.crew/config.yaml`: the commands that prove the work is done (`npm test`…). Agents cannot say "done" while they fail.
- In Codex, trust the project and approve the hooks with `/hooks`. Until then, the rules do not apply there.
- Commit `.crew/` and the generated files: the team is then the same for everyone who clones the project.

The project gets one folder of its own, `.crew/`: the config, the team memory (`.crew/team/`, created as the team learns) and the exam (`.crew/evals/`). Roles and skills come with agentcrew; to change one, put your own version in `.crew/roles/` or `.crew/skills/`. The rest goes where Claude Code and Codex look for it: `.claude/`, `.codex/`, `.agents/` and `AGENTS.md`.

### Without committing anything: local mode

To try agentcrew on a project, or use it alone on a shared one, keep it out of git:

```sh
npm i -g github:Lelestar/agentcrew   # global: nothing goes into the project's package.json
agentcrew init --local
agentcrew sync
```

- agentcrew's files are listed in `.git/info/exclude`, git's ignore list for your copy only: `git status` stays clean.
- Files the project already commits are left alone. If it has an `AGENTS.md`, Codex reads `AGENTS.override.md` instead: a copy of it with the team contract on top, which `sync` refreshes. Claude Code gets its hooks from `.claude/settings.local.json`, and its instructions from `.claude/CLAUDE.md`, or `CLAUDE.local.md` when the project commits that one.
- Hooks and agents call the agentcrew installed on your machine, by its path.

To share the team later, remove `local: true` from `.crew/config.yaml`, run `agentcrew sync`, and commit.

On Windows, if PowerShell refuses `npm` or `npx` ("running scripts is disabled"), write `npm.cmd`, `npx.cmd` and `agentcrew.cmd`.

A project set up by agentcrew 0.12 or earlier: run `agentcrew init` once. It moves the config, `team/` and `evals/` into `.crew/`, and deletes the copies of built-in roles and skills you never edited.

## Every day: in Claude Code or Codex

| You type | What happens |
|---|---|
| Your request, as usual | The agent sorts it: it answers a question, makes a small fix itself, and splits a feature between workers and has the critic review it. It follows these steps because its instructions say so. Hooks always apply: protected files, and no "done" while the tests fail. |
| `/team <task>` (Codex: `$team`) | The whole team, every step enforced by agentcrew: plan, workers in parallel, review by the other model, fixes. It works in a copy of the project and the result lands on a branch you review and merge. Use it for features. |
| `/learn` (Codex: `$learn`) | At the end of a session: the agent proposes lessons from your corrections and the team's mistakes. Only those you accept are kept, and every new session starts with them. |

You do not have to remember `/learn`. The agent reminds you after a task where you corrected it, and agentcrew reminds you at the start of a session when there is something worth learning.

## Every week: measure and improve

This needs a few golden tasks: real past tasks of your project, with a checklist. See [the exam](eval.md); in the chat, ask for one with the `write-golden-task` skill.

```sh
agentcrew weekly     # is the team getting better? a few lines
agentcrew propose    # the team proposes one change to itself
agentcrew tune       # exam: current team vs the change, kept only if it helps
```

Every change to the team can be undone with `agentcrew revert`.

## Going further

- [How it works](how-it-works.md): files, hooks, team memory.
- [Configuration](configuration.md): models, roles, proofs, guardrails.
- [Team runner](run.md): `/team` and `agentcrew run` in detail.
- [Review and lessons](review-and-lessons.md), [the exam](eval.md), [weekly tuning](tuning.md), [harness notes](harnesses.md).
