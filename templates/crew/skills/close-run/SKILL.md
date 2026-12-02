---
name: close-run
description: Close a work session and update the team memory. Use when the user says "close the run", "wrap up", "end of session", or after the critic ACCEPTs a feature.
---
# Close the run

1. Collect, from this session: the critic's `LESSON:` lines, the human's corrections, and the entries appended to `{{memory_dir}}/failures.jsonl` since the session started.
2. Hand them to the **scribe** subagent with this instruction: "Update the team memory following your rules."
3. Show the human the diff of `{{memory_dir}}/` and ask them to keep or revert it. Never commit it yourself.
