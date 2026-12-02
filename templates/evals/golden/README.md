# Golden tasks

10 to 20 real tasks from this project, each with a gradable checklist. They are the team's exam:
`agentcrew eval` runs each one in a throwaway worktree with the current team setup, and the grader
scores the result against the checklist. Agents may not edit this folder (guardrail), and the
checklist is never shown to the agent doing the task.

Use the `write-golden-task` skill to draft one, then save it yourself. One file per task:

```markdown
---
base: a1b2c3d        # optional: the commit the task starts from (default: HEAD)
setup: [npm ci]      # optional: replaces headless.setup for this task
timeout_min: 20      # optional: replaces eval.timeout_min
---
# Add a --json flag to the export command

## Task
What a human would ask, word for word.

## Context
Optional: constraints, where to look.

## Checklist
1. `export --json` prints valid JSON with one object per row
2. The existing text output is unchanged
3. A test covers the new flag

## Out of scope
Optional: what the team must not do.
```

Files named `README.md` or starting with `_` are skipped. Check the format with `agentcrew eval --list`.
