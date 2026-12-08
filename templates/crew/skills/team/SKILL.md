---
name: team
description: Give a task to the whole agent team, every step enforced (agentcrew run). Use when the human types /team <task> or asks for "the whole team".
---
# Team

1. If `git status` shows uncommitted changes, tell the human the team starts from the last commit, without them, and ask whether to go on.
2. Write the task to `.crew/.state/team-task.md`, in the human's words, with what "done" means if they said it. A file avoids shell quoting problems.
3. Run `{{agentcrew}} run --file .crew/.state/team-task.md` from the project root. It runs the router, the lead's briefs, the workers in parallel, the critic on the other provider and the fix rounds, in a copy of the project. It can take up to {{run_timeout}} minutes: run it in the background if your shell has a shorter limit, and wait for it. It starts other programs and needs network access: if your shell runs in a sandbox, run it outside (request escalated permissions).
4. Report from its output, without changing anything: the status, the branch with the result, the files it changes, the critic's last verdict, and what is left for the human. Give the commands to look at it and merge it (`git diff HEAD...<branch>`, `git merge <branch>`). Do not merge it yourself.
5. If it stops with an error, report it as printed. Do not do the task yourself instead.
