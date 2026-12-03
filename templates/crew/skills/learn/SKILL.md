---
name: learn
description: Turn this session's mistakes into team lessons, with the human's approval. Use when the human types /learn, or says "wrap up" or "end of session".
---
# Learn

1. List the corrections the human made in this conversation ("no", "instead", "that failed"…) and what worked in the end.
2. Run `{{agentcrew}} learn`. It prints the failed commands and critic remarks not handled yet, the active lessons, and the rules for a good lesson.
3. Show the human a short numbered list: the lessons you propose (at most {{max_new_lessons}}), where each comes from, and the active lessons to retire. If there is nothing worth a lesson, say so. Then stop and wait for their answer: write nothing before it.
4. Record what they accepted, as the output of step 2 explains. Never edit `{{memory_dir}}/lessons.md` yourself, and never commit.
