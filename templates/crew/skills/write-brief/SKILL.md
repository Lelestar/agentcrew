---
name: write-brief
description: Write a brief for a worker subagent. Use when the lead splits a feature into parallel pieces of work.
---
# Worker brief

Write one brief per worker, in this exact shape:

```
## Brief: <short title>
Goal: <one or two sentences — the outcome, not the steps>
Owns: <files/directories this worker may change>
Must not touch: <files other workers own, plus anything risky>
Context: <relevant code, decisions already made, relevant lessons from {{memory_dir}}/lessons.md>
Done means:
  - [ ] <checkable item>
  - [ ] proof passes: {{proof}}
```

Rules: "Owns" sets must not overlap between workers. If two pieces of work need the same file, give it to one worker and sequence the other.
