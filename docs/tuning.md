# Weekly tuning

The third loop of [the method](https://x.com/N01ennn/status/2126759995866014141). Once a week, the team proposes **one** change to itself. The change is tested against the current team on the golden-task exam, and kept only if it makes the team better without making it much more expensive.

```sh
agentcrew propose            # one proposal in team/proposals/, not applied
                             # you read it, then one of:
agentcrew tune               # A/B exam: current team vs the proposal; keeps it or drops it
agentcrew propose --reject   # turn it down, no exam
```

## `agentcrew propose`

The proposer works from evidence (by default the lead role, see `loops.tuning.role`). It reads:
- the scoreboard, and for the latest exams which items failed and why in one word ("missing", "wrong", "untested"…), never their text: a change written from the checklist would teach the answers;
- the REJECT reviews and their lessons;
- the commands that keep failing;
- the latest `agentcrew run` reports;
- the team changelog and earlier proposals.

It also reads the current team files: the config, the role prompts, the skills and the lessons. It works in a copy of the project without the exam. From all this it writes one change, with the problem it addresses and the number it should move.

A proposal may change only team files:
- `crew.config.yaml`: models, efforts, roles, parallelism, budgets;
- `.crew/roles/*.md`;
- `.crew/skills/`;
- `team/lessons.md`.

It may never change the exam or its safety net:
- golden tasks, the grader with its prompt and model, proof commands;
- the critic's provider, guardrails, prices, and eval, review, memory and tuning settings;
- what agents may do without a human: the `headless` section (sandbox, shell) and the hooks. Only the number of lessons the hooks inject may change.

agentcrew checks this and refuses such a proposal.

The proposal goes to `team/proposals/<date>-<title>.md`, with the diff. Nothing is applied. `propose` refuses to write another one while a proposal is untested, or while a kept one is less than `loops.tuning.min_days_between` days old (7). That is the article's "one change per week". `--force` overrides it.

### Your own idea: `--mine`

Edit the team files yourself (config, role prompts, skills), do not commit, then:

```sh
agentcrew propose --mine "Lead at xhigh"
agentcrew tune
```

Your edits move into a proposal and the committed team comes back, so the exam compares the two. If yours wins, `tune` puts the edits back. If not, they stay readable in `team/proposals/`. The rules above apply: to try another effort for the lead, for example, do not change the `strong` alias, which the grader uses too. Add one:

```yaml
models:
  strong: { claude-code: opus, effort: high }
  deep:   { claude-code: opus, effort: xhigh }
roles:
  lead:   { mode: main, model: deep, access: edit, max_files: 1 }
```

## `agentcrew tune`

```sh
agentcrew tune                        # the pending proposal
agentcrew tune 2026-12-07-add-skill   # a given one
agentcrew tune --runner               # score with the whole team graph (agentcrew run)
agentcrew tune --repeat 3             # three exams per side, averaged
agentcrew tune --no-apply             # decide, but do not apply
```

`tune` runs the exam twice: once with the current team (baseline), once with the proposal on top. Both use the same tasks and harness, and the same grader and proof commands, which always come from your project. The proposal only changes the team taking the exam, in its throwaway worktrees.

**The rule**: the proposal is kept only if
- the exam score goes up, and luck alone would give such a gain at most 1 time in 10 (`loops.tuning.max_luck`);
- the cost per task grows by at most `loops.tuning.max_cost_increase` (10 %).

One exception, for a team that already passes nearly everything: a proposal is also kept if no task scores lower over at least 10 comparisons (tasks × repeats) and the cost per task drops by at least `loops.tuning.min_saving` (20 %). `min_saving: 1` turns this off.

The cost is in dollars at API prices. Codex reports tokens only: give its models a price under `prices` in the config. Without one, its tokens must stay within the limit instead, and a proposal may not move a role to or from that model.

```yaml
prices:   # USD per million tokens
  <codex-model-id>: { input: 1.25, cached: 0.125, output: 10 }   # example numbers
```

A kept proposal is merged into your working tree, the native files are synced, and `team/changelog.md` gets a line with the scores and how to revert it. Nothing is committed: review `git diff`, then commit. You keep the merge. `agentcrew revert <proposal>` takes it out again, also after a commit. A dropped proposal changes nothing but is noted in the changelog. Both sides get a row in `team/scoreboard.md`, and the proposal file gets the A/B result.

Use `--runner` (or `loops.tuning.runner: true`) when the change is about workers, briefs or the critic. A plain exam runs only the lead session.

## Noise and cost

One exam per side is noisy: the same team can score differently on two runs. `tune` therefore compares the two sides task by task and asks how often luck alone would give such a gain. A small gain on few tasks is dropped as luck. `--repeat` (or `loops.tuning.repeat`) runs each side several times: smaller gains become visible, and it costs proportionally more. You need at least 4 tasks × repeats; with fewer, `tune` refuses to start.

Once the team scores 10/10 on every task, only savings can be kept: that is the signal to add harder golden tasks.

A tune costs two full exams per repeat. With 10 golden tasks and the whole graph, expect an hour or more and a noticeable share of your subscription limits.

## The weekly read

`agentcrew weekly` prints a few lines: exam score, rounds and cost next to an earlier week, reviews, the weakest role, the kept change that helped most, the lessons not relevant for 30 days, and the next step. It only reads the files in `team/` and calls no model.

## Scheduling

agentcrew does not schedule anything itself. `agentcrew propose --print-schedule` prints a cron line and a PowerShell command that write a proposal every Monday. Reading it and running `tune` stays with you. The machine needs the harness CLIs installed and logged in.
