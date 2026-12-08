# Golden-task exam

The exam tells you whether the team gets better or worse as its lessons and config change.

## Writing golden tasks

A golden task is a real past task of your project, with a checklist a grader can verify. It is one markdown file in `.crew/evals/golden/`:

```markdown
---
base: 3f2c1a9        # optional: start from the code as it was before the change (default: HEAD)
setup: [npm ci]      # optional: replaces headless.setup for this task
proof: [npm test]    # optional: replaces the project's proof commands, for code too old for them
timeout_min: 20      # optional: replaces eval.timeout_min
---
# Add a --json flag to the report command

## Task
What you would have asked the agent, in your words.

## Context
Optional: pointers a new teammate would need.

## Checklist
1. `report --json` prints valid JSON with the same fields as the text output
2. A test covers the flag
3. The README documents it

## Out of scope
Optional: what the agent must not touch.
```

The agent sees everything except the checklist. Write checklist items the grader can check from the diff and the code: "a test covers X", not "the code is clean". The `write-golden-task` skill drafts a task with you, and `agentcrew eval --list` checks the files. Files named `README.md` or starting with `_` are skipped. Aim for 10 to 20 tasks.

## Running the exam

```sh
agentcrew eval                              # every task, team on lead_harness
agentcrew eval add-json-flag --keep         # one task, and keep its copy to look at
agentcrew eval --harness codex --label codex-team
agentcrew eval --runner --label graph           # the whole team graph instead of one lead session
agentcrew eval --parallel 3                     # three tasks at the same time (default: eval.parallel, 1)
```

Run tasks in parallel only if your proof commands can run side by side (no fixed port, no shared database). It uses your subscription limits faster, not more.

For each task, `eval`:

1. Copies your project as it was at the task's `base` to a temporary folder, as a git repository without history. It puts the *current* team on top (config, `.crew/`, active lessons, committed or not) and runs `sync`. The golden tasks and past results are left out, so the agent finds neither the checklist nor the real solution.
2. Runs `headless.setup` (the dependency install `init` guessed) and commits, so the agent's work is exactly the diff from there.
3. Runs the lead headless on the task, with its hooks and its critic. Edits are allowed, and so are shell commands (`headless.allow_shell`). With `--runner`, the whole [team graph](run.md) does the task instead.
4. Records the diff, runs the proofs and counts the team's own reviews.
5. Asks the grader (the other provider by default) to pass or fail each checklist item, with evidence. The grader may run commands in the copy (`headless.allow_shell`). Red proofs count as one more failed item. The score is the share of items passed, out of 10. If the agent changed nothing, the score is 0 and no grader is called.
6. Deletes the copy.

## Results

Each run writes `.crew/evals/results/<run>.json` with every task's status, checklist items, evidence and usage, and adds a row to `.crew/team/scoreboard.md`:

| Column | Meaning |
|---|---|
| Exam score | Average score, with graded tasks / tasks. |
| Rounds to ACCEPT | REJECTs before the first ACCEPT of the team's own critic, or all of them if it never accepted. |
| Cost / task | Tokens and, for Claude Code, an API-price estimate. See below. |
| Human corrections | Over the past 7 days: lessons you added with `agentcrew lessons add`, plus team runs handed back to you (`needs-human` or out of budget). |
| Lessons +/- | Lessons added and retired over the past 7 days, from `.crew/team/changelog.md`. |

### What "cost" means

- **New tokens** are input that was not in the prompt cache, plus output (reasoning included).
- **Cached tokens** are input re-read from the prompt cache. They are most of an agent's input, because every turn re-sends the conversation, and they cost far less.
- **`~$ API`** is the cost Claude Code computes at API list prices. It is printed even when the session runs on a subscription (Pro, Max, ChatGPT plans), where you pay nothing per token: there, read it as a relative measure. Codex reports tokens only; agentcrew computes its cost if you give the model a price under `prices` (see [weekly tuning](tuning.md#agentcrew-tune)).

On a subscription, what an eval really consumes is a share of your usage limits. Neither CLI reports that share in headless mode. Tokens and time are the best proxy: compare them between runs of the same tasks, not with API prices.

As an order of magnitude, a small task takes one to five minutes per run.

## Codex teams

A Codex team runs with `codex exec -s workspace-write`. Its hooks work, but its critic usually cannot run `agentcrew review` from inside the sandbox, and `codex exec` cannot ask you to approve running it outside. See [harness notes](harnesses.md#codex-sandbox). `headless.codex_sandbox: danger-full-access` removes the sandbox for the eval agent, which then has access to the whole machine.
