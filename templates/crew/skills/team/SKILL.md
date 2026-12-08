---
name: team
description: Give a task to the whole agent team, every step enforced (agentcrew run). Use when the human types /team <task> or asks for "the whole team".
---
# Team

1. Write the task to `.crew/.state/team-task.md`, in the human's words, with what "done" means if they said it. A file avoids shell quoting problems.
2. Run `{{agentcrew}} run --file .crew/.state/team-task.md` from the project root. It runs the router, the lead's briefs, the workers in parallel, the critic on the other provider and the fix rounds, in a copy of the project that starts from the files as they are, uncommitted changes included. It can take up to {{run_timeout}} minutes: run it in the background if your shell has a shorter limit, and wait for it. It starts other programs and needs network access: if your shell runs in a sandbox, run it outside (request escalated permissions). Do not edit the project's files while it runs.
3. Report from its output, without changing anything: the status, the files it changes, the critic's last verdict, and what is left for the human. Accepted work is already in the project's files, not committed: say so, and that `git diff` shows it. Otherwise it is on a branch: give the commands the output prints to see it and take it. Do not commit, merge or cherry-pick yourself.
4. If it stops with an error, report it as printed. Do not do the task yourself instead.
