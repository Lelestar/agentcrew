---
name: write-golden-task
description: Turn a real past task into a golden task for {{golden_dir}}. Use when the user wants to add an eval or exam task for the agent team.
---
# Golden task

Draft `{{golden_dir}}/<kebab-name>.md` from a real task this project actually had. Shape:

```
---
base: <commit just before the real change was made>
---
# <title>
## Task
<the request exactly as a human would give it>
## Context
<constraints, where to look>
## Checklist
1. <gradable item — observable in code, tests or output>
2. …   (5 to 8 items)
## Out of scope
<what the team must not do>
```

- `base` makes the task start from the code as it was before the change (find it with `git log`).
- If today's proof commands do not work on code that old, add `proof: [<command>]` under `base`.
- Items must be verifiable by the grader without guessing. Never write the solution in the file.
- The agent never sees the checklist: put everything it needs to know in Task and Context.

Golden tasks are protected: agents cannot edit `{{golden_dir}}/` (guardrail), so show the draft to the human and let them save it.
Check it with `agentcrew eval --list`.
