---
name: write-golden-task
description: Turn a real past task into a golden task for evals/golden. Use when the user wants to add an eval or exam task for the agent team.
---
# Golden task

Draft `evals/golden/<kebab-name>.md` from a real task this project actually had. Shape:

```
# <title>
## Task
<the request exactly as a human would give it>
## Context
<starting commit or setup, constraints>
## Checklist
1. <gradable item — observable in code, tests or output>
2. …   (5 to 8 items)
## Out of scope
<what the team must not do>
```

Items must be verifiable by the grader without guessing. Never write the solution in the file.
Golden tasks are protected: agents cannot edit `evals/` (guardrail), so show the draft to the human and let them save it.
