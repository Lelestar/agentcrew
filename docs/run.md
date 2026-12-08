# The team runner

`agentcrew run` gives one task to the whole team, without you in the loop until the end. It follows the graph of [the original method](https://x.com/N01ennn/status/2126759995866014141):

```
router ─┬─ question ── lead answers
        ├─ fix ─────── one worker ─────────────────────────┐
        └─ feature ─── lead writes briefs ── workers ── join ┴─ critic ─┬─ ACCEPT ── scribe ── branch
                                            (parallel)           ▲     └─ REJECT ── owners fix ─┐
                                                                 └──────────────────────────────┘
                                                                   at most loops.fix_rounds, then you
```

From the chat, type `/team <task>` (`$team` in Codex): the agent runs it for you and reports the result. From a terminal:

```sh
agentcrew run "Add a --json flag to the report command, with a test"
agentcrew run --file task.md
agentcrew run "Add a --json flag…" --plan     # stop after the briefs, change nothing
agentcrew run "…" --kind feature              # skip the router
agentcrew run "…" --harness codex             # lead on Codex
```

## Steps

1. **Router.** A strong model at low effort, read-only, classifies the request: `question`, `fix` or `feature`.
2. **Question.** The lead answers from the code and nothing changes.
3. **Briefs.** For a feature, the lead reads the code and the team lessons, then writes one brief per worker:
   - the goal;
   - the files the worker **owns**;
   - the files it **must not touch**;
   - what **done means**.

   A small fix skips the lead: one worker gets the request as its brief.
4. **Workers.** Each worker gets its own worktree and a fresh context, and runs with the team hooks: lessons, guardrails, proofs before "done". Up to `roles.worker.parallel` run at once. Changes a worker makes outside the files it owns are taken out and handed to the lead. A worker that fails gets a second try.
5. **Join.** The workers' commits are applied one after the other. If one does not apply, or a worker needed files it did not own, the lead integrates by hand, editing as few files as its contract allows.
6. **Critic.** `agentcrew review` runs the proofs, then has the other provider check the combined change against the request and the briefs. The critic may run commands in this throwaway copy (`headless.allow_shell`), and files it changes are put back.
   - On REJECT, each numbered fix goes to the worker that owns the file. The rest (failing proofs, files nobody owns) goes to the lead.
   - A brief whose worker failed gets a turn in the fix round. If it is still unfinished, the run is handed to you even after an ACCEPT.
   - After `loops.fix_rounds` rounds, the run stops and hands over to you.
7. **Scribe.** `agentcrew close` turns the failures since the last close and the critic's lessons into team lessons (`run.close`).

## The result

The team never works in your checkout. It works in throwaway copies outside the project that start from **your files as they are**: uncommitted changes and new files are included, ignored files are not. Do not edit the same files while it runs.

When the critic accepts, the team's work is **applied to your files, not committed**, like the work of an agent in the chat. Review it with `git status` and `git diff`, then commit it yourself. Your own uncommitted changes stay where they were.

The work is also kept as one commit under `refs/crew/<run id>` (the last 20 runs; `git log refs/crew/<run id>` shows it). It goes on a branch `crew/<run id>` instead of your files when:

- the run does not end with an ACCEPT: the commit title then starts with `WIP:`;
- your files changed during the run in the same places;
- you asked for it: `agentcrew run --branch`.

The run prints how to see it and take it:

```sh
git diff <start> crew/20261202-1500-add-a-json-flag
git cherry-pick crew/20261202-1500-add-a-json-flag   # after committing your own changes, if you had any
```

Each run writes `.crew/team/runs/<run id>.json`. It holds the route, the briefs, what each worker changed, every review, every agent run with its tokens, and the scribe's result.

Exit code: 0 for accepted, answered or planned; 1 when it is over to you (still rejected, budget used up, nothing changed); 2 when the run could not run.

## Budgets

| Key | Default | Meaning |
|---|---|---|
| `run.timeout_min` | 60 | Time for the whole run. No agent starts with less than a minute left. |
| `run.max_tokens` | none | New input + output tokens over all agents. |
| `run.max_briefs` | 5 | Most briefs the lead may write. |
| `roles.worker.parallel` | 3 | Workers at once. |
| `loops.fix_rounds` | 2 | Fix rounds after a REJECT before handing over. |

When a budget runs out, the run stops before the next agent and leaves what was done on a WIP branch.

A run costs one agent session per step, so a feature with three briefs and one fix round is about eight runs of a CLI. On a subscription, it uses your usage limits accordingly.

## Scoring the runner

`agentcrew eval --runner` runs each golden task through this graph instead of one lead session. Compare it with a plain `agentcrew eval` on the same tasks to see what the graph is worth on your project. See [golden-task exam](eval.md).

## Roles and models

| Role | Default | Used for |
|---|---|---|
| `router` | `quick` (strong model, low effort), read-only, `mode: headless` | Step 1. Without it, the lead routes, at low effort. |
| `lead` | `strong`, `mode: main` | Briefs, integration, fixes nobody owns, answers. |
| `worker` | `mid` | Briefs and their fixes. |
| `critic` | `strong`, `harness: other` | The review, on the provider the workers are not on. |
| `scribe` | `cheap` | The closing pass. |

A role's `harness` decides where it runs. For example, `worker: { harness: codex }` with a Claude lead puts the workers on Codex, and the critic, being `other`, then runs on Claude.

Codex workers run in Codex's sandbox: see [harness notes](harnesses.md#codex-sandbox). They do not need to run `agentcrew review` themselves, since the runner calls the critic.
