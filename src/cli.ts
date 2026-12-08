#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { ADAPTERS } from "./adapters/index.js";
import { close, formatClose } from "./commands/close.js";
import { checkProofs, doctor } from "./commands/doctor.js";
import { formatEval, formatTaskList, runEval } from "./commands/eval.js";
import { init } from "./commands/init.js";
import { learnApply, learnBrief } from "./commands/learn.js";
import { addLesson, formatStats, lessonStats, planRetire, retireLessons } from "./commands/lessons.js";
import { formatReview, review } from "./commands/review.js";
import { formatRun, run } from "./commands/run.js";
import { formatHistory, revert } from "./commands/revert.js";
import { applyKept, formatPropose, formatTune, propose, rejectProposal, scheduleHint, tune } from "./commands/tune.js";
import { weekly } from "./commands/weekly.js";
import { CONFIG_FILE, ConfigError, loadConfig } from "./core/config.js";
import { findProjectRoot } from "./core/fsutil.js";
import { loadGoldenTasks } from "./core/golden.js";
import { applyChanges, computeChanges, planAll, updateLocalExclude } from "./generate/sync.js";
import { readStdin, runHook } from "./hooks/run.js";

const VERSION = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string }).version;

const HELP = `agentcrew ${VERSION} — define an agent team once, run it in Claude Code, Codex and more.

Day to day you work in Claude Code or Codex: write as usual, /team <task> for the whole team, /learn at the
end of a session (Codex: $team, $learn). Guide: docs/usage.md. The commands:

Install
  agentcrew init [--local]       Create .crew/config.yaml (never overwrites; moves a project of an earlier version into
                                 .crew/). --local: keep agentcrew out of git, nothing to commit
  agentcrew sync [--check] [--force]
                                 Generate native files for each harness (--check: exit 1 if out of date;
                                 --force: also replace files of yours that are in the way)
  agentcrew doctor [--proof]     Check the environment and the generated files (--proof: also run each proof once)

Work (usually started for you from the chat)
  agentcrew run "<task>" | --file <task.md> [--harness <harness>] [--kind question|fix|feature] [--plan] [--branch] [--keep]
                                 The whole team on one task (/team): router, lead's briefs, workers in parallel
                                 worktrees, cross-model critic and fix rounds, scribe. It starts from your files as
                                 they are, uncommitted changes included. Accepted work lands in your files, not
                                 committed; otherwise, or with --branch, on a branch crew/<run>
                                 (exit 0 accepted, 1 over to you, 2 error)
  agentcrew review [--task "<request>" | --file <brief.md>] [--via <harness>] [--base <ref>] [--skip-proof] [--json]
                                 Cross-model review of the uncommitted changes: runs the proofs, then asks
                                 the other provider for ACCEPT or REJECT (exit 0 / 1; 2 = could not review).
                                 With the request or brief, it also checks that nothing is missing
  agentcrew close [--since <date>] [--dry-run] [--via <harness>]
                                 Scribe pass: turns recent failures and reviewer lessons into team lessons
  agentcrew learn [--apply]      For the 'learn' skill (/learn in Claude Code, $learn in Codex): what there is to
                                 learn from, then --apply records the lessons you accepted
  agentcrew lessons list         Active lessons, with when a review last found them relevant
  agentcrew lessons add "<rule>"  A lesson from your own correction (counts on the scoreboard)
  agentcrew lessons retire [--dry-run]
                                 Retire lessons not relevant for memory.retire_after_days, enforce the cap
  agentcrew revert [<id>]        Undo a change to the team (lessons, kept proposals), also once committed.
                                 Without an id: the latest changes

Measure and improve (weekly)
  agentcrew weekly               The two-minute weekly read: exam, reviews, weakest role, unused lessons, next step
  agentcrew eval [task…] [--harness <harness>] [--label <name>] [--runner] [--parallel <n>] [--keep] [--list]
                                 Golden-task exam: each task runs in a throwaway worktree with the current
                                 team, the other provider grades the checklist, a row goes to the scoreboard
  agentcrew propose [--via <harness>] [--force] [--print-schedule] | --reject [<proposal>]
                                 Weekly tuning, step 1: one proposed change to the team, from the scoreboard,
                                 exams, reviews and runs, written to .crew/team/proposals/ and not applied.
                                 Read it, then test it with 'tune' or turn it down with --reject
  agentcrew tune [<proposal>] [--harness <harness>] [--runner] [--repeat <n>] [--no-apply] [--apply]
                                 Weekly tuning, step 2: A/B exam, current team vs the proposal. Kept only if
                                 the score clearly goes up and the cost per task grows at most
                                 loops.tuning.max_cost_increase
                                 (exit 0 kept and applied to the working tree, 1 dropped, 2 error)

Internal
  agentcrew hook <name> --harness <claude-code|codex>
                                 Hook entry point (called by the harnesses, JSON on stdin)

Exit codes: 0 done, 1 a verdict that needs you (REJECT, dropped, out of date…), 2 could not run.

Options:
  -C, --cwd <dir>   Run as if started in <dir>
  -v, --version     Print the version
  -h, --help        Show this help
`;

function projectRoot(cwd: string): string {
  const root = findProjectRoot(cwd);
  if (!root) throw new ConfigError(`No ${CONFIG_FILE} found in ${cwd} or its parents. Run 'agentcrew init' first.`);
  return root;
}

function positive(flag: string, value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (!(Number.isInteger(n) && n > 0)) throw new ConfigError(`${flag}: a positive whole number`);
  return n;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cwd: { type: "string", short: "C" },
      local: { type: "boolean" },
      branch: { type: "boolean" },
      check: { type: "boolean" },
      proof: { type: "boolean" },
      harness: { type: "string" },
      via: { type: "string" },
      base: { type: "string" },
      since: { type: "string" },
      json: { type: "boolean" },
      "skip-proof": { type: "boolean" },
      "dry-run": { type: "boolean" },
      label: { type: "string" },
      keep: { type: "boolean" },
      list: { type: "boolean" },
      runner: { type: "boolean" },
      task: { type: "string" },
      file: { type: "string" },
      kind: { type: "string" },
      plan: { type: "boolean" },
      force: { type: "boolean" },
      reject: { type: "boolean" },
      parallel: { type: "string" },
      "print-schedule": { type: "boolean" },
      repeat: { type: "string" },
      "no-apply": { type: "boolean" },
      apply: { type: "boolean" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  const cwd = resolve(values.cwd ?? process.cwd());
  const [command, ...rest] = positionals;

  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }

  switch (command) {
    case "init": {
      const r = init(cwd, { local: values.local });
      for (const f of r.moved) console.log(`  > ${f}`);
      for (const f of r.removed) console.log(`  - ${f}`);
      for (const f of r.created) console.log(`  + ${f}`);
      for (const f of r.skipped) console.log(`  = ${f} (exists, kept)`);
      for (const n of r.notes) console.log(`Note: ${n}`);
      if (r.moved.length) console.log("\nMoved to the layout of agentcrew 0.13: the team lives in .crew/. Built-in roles and skills you had not edited now come from agentcrew.");
      console.log(r.proof.length ? `\nDetected proof commands: ${r.proof.join(", ")}` : `\nNo proof commands detected: add them under \`proof:\` in ${CONFIG_FILE}.`);
      console.log(`Next: check ${CONFIG_FILE}, then run 'agentcrew sync'.`);
      return 0;
    }
    case "sync": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      const planned = planAll(root, cfg);
      const changes = computeChanges(root, planned, { force: values.force });
      const symbol = { create: "+", update: "~", delete: "-", "keep-modified": "!", conflict: "!" } as const;
      const notes: Partial<Record<(typeof changes)[number]["kind"], string>> = {
        "keep-modified": " (no longer generated but edited by hand — kept, delete it yourself)",
        conflict: " (yours, not written by agentcrew — kept)",
      };
      for (const c of changes) console.log(`  ${symbol[c.kind]} ${c.path}${notes[c.kind] ?? ""}`);
      const pending = changes.filter((c) => c.kind !== "keep-modified" && c.kind !== "conflict");
      const conflicts = changes.filter((c) => c.kind === "conflict").length;
      const inTheWay = `${conflicts} generated file(s) not written: yours are in the way. Rename them, or replace them with 'agentcrew sync --force'.`;
      if (values.check) {
        if (pending.length) console.log(`\n${pending.length} file(s) out of date. Run 'agentcrew sync'.`);
        if (conflicts) console.log(`\n${inTheWay}`);
        if (!pending.length && !conflicts) console.log("Up to date.");
        return pending.length || conflicts ? 1 : 0;
      }
      applyChanges(root, planned, changes);
      const seen = updateLocalExclude(root, cfg, planned);
      if (pending.length) console.log(`\nSynced ${pending.length} file(s) for ${cfg.harnesses.join(", ")}.`);
      else if (!conflicts) console.log("Already up to date.");
      if (cfg.local) console.log(`Local mode: agentcrew's files are listed in .git/info/exclude, out of git.${seen.length ? ` The project commits ${seen.join(", ")}: changes to it still show in git status.` : ""}`);
      if (conflicts) console.log(`\n${inTheWay}`);
      return conflicts ? 1 : 0;
    }
    case "doctor": {
      const root = findProjectRoot(cwd) ?? cwd;
      const checks = doctor(root);
      if (values.proof && !checks.some((c) => c.label === "config")) checks.push(...(await checkProofs(root, loadConfig(root))));
      const icon = { ok: "✔", warn: "!", fail: "✘" } as const;
      for (const c of checks) console.log(`${icon[c.status]} ${c.label}${c.detail ? `\n    ${c.detail}` : ""}`);
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }
    case "review": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      const request = values.file ? readFileSync(resolve(cwd, values.file), "utf8") : values.task;
      const r = await review(root, cfg, { via: values.via, base: values.base, skipProof: values["skip-proof"], request });
      console.log(values.json ? JSON.stringify(r, null, 2) : formatReview(r, cfg, (h) => ADAPTERS[h].displayName));
      return { ACCEPT: 0, NOTHING: 0, REJECT: 1, ERROR: 2 }[r.verdict];
    }
    case "close": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      const r = await close(root, cfg, { since: values.since, dryRun: values["dry-run"], via: values.via });
      console.log(values.json ? JSON.stringify(r, null, 2) : formatClose(r, cfg));
      return r.status === "error" ? 2 : 0;
    }
    case "learn": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      console.log(values.apply ? learnApply(root, cfg) : learnBrief(root, cfg));
      return 0;
    }
    case "lessons": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      if (rest[0] === "add") {
        const text = addLesson(root, cfg, rest.slice(1).join(" "));
        console.log(`Added to ${cfg.memory.dir}/lessons.md: ${text}`);
        return 0;
      }
      const stats = lessonStats(root, cfg);
      if (rest[0] === "list" || !rest[0]) {
        console.log(formatStats(stats));
        return 0;
      }
      if (rest[0] !== "retire") {
        console.error(`Unknown 'lessons' subcommand '${rest[0]}' (expected list, add or retire).`);
        return 2;
      }
      const plan = planRetire(stats, cfg);
      for (const l of plan.stale) console.log(`  - ${l.text}  (last seen ${l.lastSeen})`);
      for (const l of plan.overCap) console.log(`  - ${l.text}  (over the cap of ${cfg.memory.max_active_lessons})`);
      const n = plan.stale.length + plan.overCap.length;
      if (!n) console.log("Nothing to retire.");
      else if (values["dry-run"]) console.log(`Dry run: ${n} lesson(s) would be retired.`);
      else console.log(`Retired ${retireLessons(root, cfg, plan)} lesson(s). Review with 'git diff ${cfg.memory.dir}/'.`);
      return 0;
    }
    case "eval": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      if (values.list) {
        const tasks = loadGoldenTasks(root, cfg);
        console.log(formatTaskList(tasks, cfg));
        return tasks.some((t) => t.problems.length) ? 1 : 0;
      }
      const run = await runEval(root, cfg, {
        tasks: rest,
        harness: values.harness,
        label: values.label,
        keep: values.keep,
        runner: values.runner,
        parallel: positive("--parallel", values.parallel),
        onProgress: (l) => console.error(l),
      });
      console.log(values.json ? JSON.stringify(run, null, 2) : `\n${formatEval(run, cfg)}`);
      return run.summary.graded ? 0 : 2;
    }
    case "run": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      const task = values.file ? readFileSync(resolve(cwd, values.file), "utf8") : rest.join(" ");
      const r = await run(root, cfg, task, { harness: values.harness, kind: values.kind, planOnly: values.plan, keep: values.keep, branch: values.branch, onProgress: (l) => console.error(l) });
      console.log(values.json ? JSON.stringify(r, null, 2) : `\n${formatRun(r, cfg)}`);
      return { answered: 0, planned: 0, accepted: 0, "needs-human": 1, budget: 1, "no-changes": 1, error: 2 }[r.status];
    }
    case "propose": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      if (values["print-schedule"]) {
        console.log(scheduleHint(root, cfg));
        return 0;
      }
      if (values.reject) {
        console.log(`Rejected: ${rejectProposal(root, cfg, rest[0]).id}. 'agentcrew propose' may write another one.`);
        return 0;
      }
      const r = await propose(root, cfg, { via: values.via, force: values.force });
      console.log(values.json ? JSON.stringify(r, null, 2) : formatPropose(r));
      return { written: 0, nothing: 1, refused: 1, error: 2 }[r.status];
    }
    case "weekly": {
      const root = projectRoot(cwd);
      console.log(weekly(root, loadConfig(root)));
      return 0;
    }
    case "revert": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      console.log(rest[0] ? revert(root, cfg, rest[0]) : formatHistory(root, cfg));
      return 0;
    }
    case "tune": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      if (values.apply) {
        if (!rest[0]) throw new ConfigError("tune --apply: give the proposal id.");
        const p = applyKept(root, cfg, rest[0]);
        console.log(`Applied ${p.id} to the working tree and synced. Review with 'git diff', then commit.`);
        return 0;
      }
      const repeat = positive("--repeat", values.repeat);
      const r = await tune(root, cfg, { id: rest[0], harness: values.harness, runner: values.runner, repeat, noApply: values["no-apply"], onProgress: (l) => console.error(l) });
      console.log(values.json ? JSON.stringify(r, null, 2) : `\n${formatTune(r, cfg)}`);
      return r.ab.decision === "keep" ? 0 : 1;
    }
    case "hook": {
      const name = rest[0] ?? "";
      if (!values.harness) {
        console.error("agentcrew hook: --harness is required");
        return 1;
      }
      const out = await runHook(name, values.harness, await readStdin(), { cwd, projectDir: process.env.CLAUDE_PROJECT_DIR });
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(`${out.stderr}\n`);
      return out.exitCode;
    }
    default:
      console.error(`Unknown command '${command}'.\n`);
      console.log(HELP);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof Error && !process.env.AGENTCREW_DEBUG ? `agentcrew: ${e.message}` : e);
    // 2 = could not run, so scripts can tell it from a verdict (1). A hook must exit 1: 2 would block the tool call.
    process.exitCode = process.argv[2] === "hook" ? 1 : 2;
  },
);
