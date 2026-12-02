# Weekly tuning

The third loop of [the method](https://x.com/N01ennn/status/2126759995866014141). Once a week, the team proposes **one** change to itself. The change is tested against the current team on the golden-task exam, and kept only if it makes the team better without making it much more expensive.

```sh
agentcrew propose     # one proposal in team/proposals/, not applied
agentcrew tune        # A/B exam: current team vs the proposal; keeps it or drops it
```

## `agentcrew propose`

The proposer works from evidence (by default the lead role, see `loops.tuning.role`). It reads:
- the scoreboard and the failed checklist items of the latest exams;
- the REJECT reviews and their lessons;
- the commands that keep failing;
- the latest `agentcrew run` reports;
- the team changelog and earlier proposals.

It also reads the current team files: the config, the role prompts, the skills and the lessons. From all this it writes one change, with the problem it addresses and the number it should move.

A proposal may change only team files:
- `crew.config.yaml`: models, efforts, roles, parallelism, budgets;
- `.crew/roles/*.md`;
- `.crew/skills/`;
- `team/lessons.md`.

It may never change the exam or its safety net:
- golden tasks, the grader and its prompt, proof commands;
- guardrails, eval, review, memory and tuning settings;
- what agents may do without a human: the `headless` section (sandbox, shell) and the hooks. Only the number of lessons the hooks inject may change.

agentcrew checks this and refuses such a proposal.

The proposal goes to `team/proposals/<date>-<title>.md`, with the diff. Nothing is applied. `propose` refuses to write another one while a proposal is untested, or while a kept one is less than `loops.tuning.min_days_between` days old (7). That is the article's "one change per week". `--force` overrides it.

## `agentcrew tune`

```sh
agentcrew tune                        # the pending proposal
agentcrew tune 2026-12-07-add-skill   # a given one
agentcrew tune --runner               # score with the whole team graph (agentcrew run)
agentcrew tune --repeat 3             # three exams per side, averaged
agentcrew tune --no-apply             # decide, but do not apply
```

`tune` runs the exam twice: once with the current team (baseline), once with the proposal on top. Both use the same tasks and harness, and the same grader and proof commands, which always come from your project. The proposal only changes the team taking the exam, in its throwaway worktrees.

**The rule**: the proposal is kept only if the exam score goes up, and tokens per task grow by at most `loops.tuning.max_cost_increase` (10 %).

A kept proposal is written into your working tree, the native files are synced, and `team/changelog.md` gets a line with the scores and how to revert it. Nothing is committed: review `git diff`, then commit. You keep the merge. A dropped proposal changes nothing. Both sides get a row in `team/scoreboard.md`, and the proposal file gets the A/B result.

Use `--runner` (or `loops.tuning.runner: true`) when the change is about workers, briefs or the critic. A plain exam runs only the lead session.

## Noise and cost

One exam per side is noisy: the same team can score differently on two runs. With few golden tasks, a one-point difference may be luck. `--repeat` (or `loops.tuning.repeat`) runs each side several times and compares the averages. That is more reliable, and it costs proportionally more.

The rule only looks at the score. A change that keeps the score and cuts the cost is dropped. So once the team scores 10/10 on every task, nothing can be kept any more: that is the signal to add harder golden tasks.

A tune costs two full exams per repeat. With 10 golden tasks and the whole graph, expect an hour or more and a noticeable share of your subscription limits.

## Scheduling

agentcrew does not schedule anything itself. `agentcrew propose --print-schedule` prints a cron line and a Windows Task Scheduler command that run `propose` then `tune` every Monday. The machine needs the harness CLIs installed and logged in.
