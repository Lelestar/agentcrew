# Review and lessons

## `agentcrew review`

```sh
agentcrew review                     # reviewer from roles.critic.harness (default: the other provider)
agentcrew review --via claude-code   # force a reviewer
agentcrew review --task "Add a --json flag, with a test"   # also check that nothing is missing
agentcrew review --file brief.md     # the same, from a brief
agentcrew review --base main         # everything since the branch left main, not only uncommitted work
agentcrew review --json              # machine-readable report
```

1. It runs the proof commands. A red proof is a REJECT, and no model is called.
2. It sends the diff, the request if you gave one, the critic prompt and the active lessons to the reviewer CLI, headless and read-only (`claude -p` or `codex exec -s read-only`).
3. It prints ACCEPT or REJECT, with numbered fixes (`file:line`) and a LESSON on REJECT, and appends the verdict to `team/reviews.jsonl`.

After a REJECT, the next review of the same change gets the previous points, so the critic first checks they are fixed instead of starting over.

Exit code: 0 ACCEPT, 1 REJECT, 2 the review could not run (CLI missing, not logged in, timeout). On exit 2 nothing is recorded.

You rarely run it by hand. When the critic role has `harness: other`, the generated critic subagent runs it. A lead that asks "have the critic review it" therefore gets a cross-model review, and fixes the code after each REJECT for at most `loops.fix_rounds` rounds before handing back to you.

A review is one headless run of the other CLI, usually 15 to 60 seconds. The critic is told to allow up to `review.timeout_s` plus the proof time.

## `agentcrew close`

The scribe pass, at the end of a session:

```sh
agentcrew close              # since the last close (default: the last 7 days)
agentcrew close --dry-run    # show the result, write nothing
```

It reads the failed commands and reviewer lessons since the last close. With a later `--since`, the entries it skips stay for the next close. It asks the scribe role for at most `memory.max_new_per_run` new lessons, for mistakes made at least twice in the last 30 days, and to retire duplicates. Then it writes `team/lessons.md` and a `team/changelog.md` line with the command to revert.

Lessons apply to the next sessions straight away, but nothing is committed: check `git diff team/` and revert what you do not want.

```sh
agentcrew revert                         # the latest changes to the team
agentcrew revert close-20261203-101500   # undo one, also after a commit; later changes are kept
```

## `agentcrew lessons`

```sh
agentcrew lessons list             # active lessons, and when a review last found each relevant
agentcrew lessons add "<rule>"     # a lesson from your own correction
agentcrew lessons retire           # retire stale lessons, enforce the cap
agentcrew lessons retire --dry-run
```

Each review records which active lessons applied to the change. `retire` moves to `## Retired` the lessons not seen for `memory.retire_after_days`, counting from their date or the last review that cited them. It then retires the least recently seen until at most `memory.max_active_lessons` remain.

## Nested runs

The CLIs that `review` and `close` start run with `AGENTCREW_NESTED=1`. Inside them, the agentcrew hooks only apply the guardrails: no lesson injection, and no proof re-run on stop.
