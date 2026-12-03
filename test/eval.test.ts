import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { appendScoreboardRow, humanCorrections, isoWeek, lessonChurn, runEval, summarize, type TaskResult } from "../src/commands/eval.js";
import { detectSetup, init } from "../src/commands/init.js";
import { loadConfig } from "../src/core/config.js";
import { parseGoldenTask } from "../src/core/golden.js";
import { createTeamWorktree, removeTeamWorktree } from "../src/core/worktree.js";
import { answer, cleanHarnessEnv, fakeClis, git, makeProject, tempDir } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");

const TASK = `---
timeout_min: 5
---
# Add a work flag

## Task
Export a \`work\` constant from work.js.

## Checklist
1. work.js exports \`work\`
2. A test covers it

## Out of scope
Do not touch math.
`;

beforeEach(cleanHarnessEnv);
afterEach(() => vi.unstubAllEnvs());

describe("golden tasks", () => {
  it("parses frontmatter, sections and the numbered checklist, and keeps the checklist out of the prompt", () => {
    const t = parseGoldenTask("add-work", "evals/golden/add-work.md", TASK);
    expect(t).toMatchObject({ title: "Add a work flag", checklist: ["work.js exports `work`", "A test covers it"], timeoutMin: 5, problems: [] });
    expect(t.prompt).toContain("## Task\nExport a `work` constant");
    expect(t.prompt).toContain("## Out of scope\nDo not touch math.");
    expect(t.prompt).not.toContain("A test covers it");
  });

  it("reports format problems", () => {
    const t = parseGoldenTask("bad", "x.md", "---\ntimeout_min: -1\n---\n# Bad\n## Checklist\n- not numbered\n");
    expect(t.problems).toEqual(["missing or empty '## Task' section", "missing '## Checklist' with numbered items (1. …)", "'timeout_min' must be a positive number"]);
  });
});

describe("scoreboard helpers", () => {
  it("computes ISO weeks", () => {
    expect(isoWeek(new Date("2026-12-02T12:00:00Z"))).toBe("2026-W49");
    expect(isoWeek(new Date("2027-01-01T12:00:00Z"))).toBe("2026-W53");
  });

  it("counts lesson churn over the last 7 days from the changelog", () => {
    const log = [
      "# Team changelog",
      "- 2026-11-01 close (scribe on codex): +4 lesson(s), retired 0. old",
      "- 2026-11-30 close (scribe on codex): +2 lesson(s), retired 1. x",
      "- 2026-12-01 lessons retire: retired 3 (3 over the cap of 40).",
    ].join("\n");
    expect(lessonChurn(log, new Date("2026-12-02T00:00:00Z"))).toEqual({ added: 2, retired: 4 });
  });

  it("counts human corrections: lessons the human added and runs handed back", () => {
    const log = ["- 2026-11-20 human: +1 lesson(s). old", "- 2026-11-30 human: +1 lesson(s). Run X first.", "- 2026-12-01 close (scribe on codex): +2 lesson(s), retired 0."].join("\n");
    const runs = [
      { date: "2026-12-01T10:00:00Z", status: "needs-human" },
      { date: "2026-12-01T11:00:00Z", status: "accepted" },
      { date: "2026-11-01T10:00:00Z", status: "budget" },
    ];
    expect(humanCorrections(log, runs, new Date("2026-12-02T00:00:00Z"))).toBe(2);
  });

  it("appends rows under the existing table", () => {
    const md = "# Scoreboard\n\n| Week | Exam score |\n|---|---|\n| a | 1 |\n\nNotes below.\n";
    expect(appendScoreboardRow(md, "| b | 2 |")).toBe("# Scoreboard\n\n| Week | Exam score |\n|---|---|\n| a | 1 |\n| b | 2 |\n\nNotes below.\n");
    expect(appendScoreboardRow(undefined, "| b | 2 |")).toContain("| Week | Exam score | Rounds to ACCEPT");
  });
});

describe("init", () => {
  it("guesses the dependency install for eval worktrees", () => {
    const root = tempDir();
    writeFileSync(join(root, "package.json"), "{}");
    expect(detectSetup(root)).toEqual(["npm install"]);
    writeFileSync(join(root, "package-lock.json"), "{}");
    expect(detectSetup(root)).toEqual(["npm ci"]);
    init(root);
    expect(loadConfig(root).headless.setup).toEqual(["npm ci"]);
  });
});

describe("agentcrew eval", { timeout: 60_000 }, () => {
  function projectWithTask(): string {
    const root = makeProject();
    mkdirSync(join(root, "evals/golden"), { recursive: true });
    writeFileSync(join(root, "evals/golden/add-work.md"), TASK);
    writeFileSync(join(root, "team/lessons.md"), "## Active\n- [2026-12-01] Committed lesson\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "task");
    // Uncommitted team change: the eval must use the current team, not the committed one.
    writeFileSync(join(root, "team/lessons.md"), "## Active\n- [2026-12-02] Current lesson\n");
    return root;
  }

  it("runs the task in a throwaway worktree with the current team, grades it on the other provider, and records the run", async () => {
    const root = projectWithTask();
    const cli = fakeClis();
    vi.stubEnv("FAKE_AGENT_WRITE", "work.js");
    answer({ items: [{ n: 1, pass: true, evidence: "work.js:1" }, { n: 2, pass: false, evidence: "no test" }], note: "half done" });
    const now = new Date("2026-12-02T10:00:00Z");
    const run = await runEval(root, loadConfig(root), { now, label: "baseline", hooksCommand: "node fake-hooks.js" });

    expect(run).toMatchObject({ id: "2026-12-02T10-00-00-baseline", week: "2026-W49", harness: "claude-code" });
    expect(run.tasks[0]).toMatchObject({
      task: "add-work",
      status: "done",
      harness: "claude-code",
      model: "opus",
      grader: "codex",
      score: 5,
      proofs_ok: true,
      reviews: 0,
      usage: { tokens_in: 10, tokens_cached: 990, tokens_out: 200, cost_usd: 0.5 },
    });
    expect(run.summary).toMatchObject({ tasks: 1, graded: 1, score: 5, cost_usd: 0.5, tokens: 210, tokens_cached: 990 });

    // The agent: edit mode, team hooks active (not nested), current lessons, no access to the golden tasks.
    const agent = cli.call("claude-edit");
    expect(agent.args).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits", "--allowedTools", "Bash,PowerShell", "--model", "opus"]));
    expect(agent.nested).toBeNull();
    expect(agent.seen).toMatchObject({ evals: false, lessons: expect.stringContaining("Current lesson") });
    expect(cli.prompt("claude-edit")).toContain("Export a `work` constant");
    expect(cli.prompt("claude-edit")).not.toContain("A test covers it");

    // The grader: may run commands in the throwaway copy, sees the checklist and the agent's diff.
    expect(cli.call("codex").args).toEqual(expect.arrayContaining(["-s", "workspace-write", "--output-schema"]));
    expect(cli.prompt("codex")).toContain("2. A test covers it");
    expect(cli.prompt("codex")).toContain("+export const work = 1;");

    // Recorded, and the worktree is gone.
    const report = JSON.parse(read(root, "evals/results/2026-12-02T10-00-00-baseline.json"));
    expect(report.tasks[0].items[1]).toMatchObject({ n: 2, pass: false, evidence: "no test" });
    expect(read(root, "team/scoreboard.md")).toContain("| 2026-W49 · baseline | 5/10 (1/1) | — | 0.2k tok + 1.0k cached · ~$0.50 API | 0 | +0 / −0 |");
    expect(existsSync(agent.cwd)).toBe(false);
    const worktrees = spawnSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).stdout.trim().split("\n");
    expect(worktrees).toHaveLength(1);
    expect(existsSync(join(root, "work.js"))).toBe(false);
  });

  it("scores 0 without calling the grader when the agent changed nothing", async () => {
    const root = projectWithTask();
    const cli = fakeClis();
    const run = await runEval(root, loadConfig(root), { harness: "codex", hooksCommand: "node x.js" });
    expect(run.tasks[0]).toMatchObject({ harness: "codex", score: 0, note: "The agent changed nothing.", usage: { tokens_in: 2000, tokens_cached: 1000, tokens_out: 100 } });
    expect(cli.calls()).toEqual(["codex-edit"]);
  });

  it("removes the worktrees the agent's subagents left in the main checkout, and only those", async () => {
    const root = projectWithTask();
    fakeClis();
    git(root, "worktree", "add", "-q", "-b", "mine", join(tempDir(), "mine"), "HEAD"); // the user's own
    vi.stubEnv("FAKE_AGENT_WRITE", "work.js");
    vi.stubEnv("FAKE_AGENT_WORKTREE", "agent-1");
    answer({ items: [{ n: 1, pass: true, evidence: "x" }], note: "" });
    await runEval(root, loadConfig(root), { hooksCommand: "node x.js" });
    const branches = spawnSync("git", ["branch", "--list"], { cwd: root, encoding: "utf8" }).stdout;
    expect(branches).not.toContain("worktree-agent-1");
    expect(branches).toContain("mine");
    expect(existsSync(join(root, ".claude/worktrees/agent-1"))).toBe(false);
    expect(spawnSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).stdout.trim().split("\n")).toHaveLength(2);
  });

  it("keeps the worktree on request and reports setup failures", async () => {
    const root = projectWithTask();
    fakeClis();
    vi.stubEnv("FAKE_AGENT_WRITE", "work.js");
    answer({ items: [], note: "nothing verified" });
    const now = new Date("2026-12-02T10:00:00Z"); // same second for both runs: the second report must not overwrite the first
    let run = await runEval(root, loadConfig(root), { keep: true, now, hooksCommand: "node x.js" });
    expect(run.tasks[0]!.score).toBe(0);
    expect(existsSync(join(run.tasks[0]!.worktree!, "work.js"))).toBe(true);
    rmSync(dirname(run.tasks[0]!.worktree!), { recursive: true, force: true, maxRetries: 3 });

    writeFileSync(join(root, "crew.config.yaml"), `${read(root, "crew.config.yaml").replace(/^headless:\n {2}setup: .*$/m, 'headless:\n  setup: [\'node -e "process.exit(4)"\']')}`);
    run = await runEval(root, loadConfig(root), { now, hooksCommand: "node x.js" });
    expect(run.id).toBe("2026-12-02T10-00-00-2");
    expect(run.tasks[0]).toMatchObject({ status: "setup-error" });
    expect(run.tasks[0]!.error).toContain("exit code 4");
    expect(readdirSync(join(root, "evals/results"))).toHaveLength(2);
  });

  it("saves the report after every task", async () => {
    const root = projectWithTask();
    writeFileSync(join(root, "evals/golden/second.md"), TASK);
    fakeClis();
    const saved: number[] = [];
    await runEval(root, loadConfig(root), {
      hooksCommand: "node x.js",
      onProgress: (l) => {
        if (!l.startsWith("[2/2]")) return;
        const dir = join(root, "evals/results");
        for (const f of readdirSync(dir).filter((x) => x.endsWith(".json"))) saved.push(JSON.parse(readFileSync(join(dir, f), "utf8")).tasks.length);
      },
    });
    expect(saved).toEqual([1]);
    expect(readdirSync(join(root, "evals/results"))).toHaveLength(1);
  });

  it("runs tasks at the same time on request, and reports them in order", async () => {
    const root = projectWithTask();
    for (const n of ["b", "c"]) writeFileSync(join(root, `evals/golden/${n}.md`), TASK);
    fakeClis();
    vi.stubEnv("FAKE_AGENT_WRITE", "work.js");
    answer({ items: [{ n: 1, pass: true, evidence: "x" }, { n: 2, pass: true, evidence: "x" }], note: "ok" });
    const lines: string[] = [];
    const run = await runEval(root, loadConfig(root), { hooksCommand: "node x.js", parallel: 2, onProgress: (l) => lines.push(l) });
    expect(run.tasks.map((t) => [t.task, t.score])).toEqual([["add-work", 10], ["b", 10], ["c", 10]]);
    expect(lines.indexOf("[2/3] b")).toBeLessThan(lines.findIndex((l) => l.includes("→")));
    expect(lines).toContain("add-work: → 10/10");
  });

  it("survives a program still running in the worktree", async () => {
    const root = makeProject();
    const wt = createTeamWorktree(root, loadConfig(root), { hooksCommand: "node x.js", purpose: "eval" });
    const child = spawn(process.execPath, ["-e", "console.log(1); setTimeout(() => {}, 30000)"], { cwd: wt.dir, stdio: ["ignore", "pipe", "ignore"] });
    await new Promise((r) => child.stdout.once("data", r));
    const left = removeTeamWorktree(root, wt); // Windows cannot delete the folder: reported, not thrown
    expect(left).toBe(process.platform === "win32" ? dirname(wt.dir) : undefined);
    expect(spawnSync("git", ["worktree", "list"], { cwd: root, encoding: "utf8" }).stdout.trim().split("\n")).toHaveLength(1);
    await new Promise((r) => {
      child.once("exit", r);
      child.kill();
    });
    rmSync(dirname(wt.dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  it("gives the exam a copy without history, where neither the checklists nor the solution can be found", () => {
    const root = projectWithTask();
    writeFileSync(join(root, "solution.js"), "export const work = 2;\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "the real solution");
    const wt = createTeamWorktree(root, loadConfig(root), { base: "HEAD~1", hooksCommand: "node x.js", purpose: "eval" });
    const out = (...args: string[]) => spawnSync("git", args, { cwd: wt.dir, encoding: "utf8" }).stdout;
    expect(out("rev-list", "--all", "--count").trim()).toBe("1");
    expect(out("rev-list", "--all", "--objects")).not.toMatch(/evals\/golden\/|solution\.js/);
    expect(existsSync(join(wt.dir, "package.json"))).toBe(true);
    expect(removeTeamWorktree(root, wt)).toBeUndefined();
  });

  it("counts red proofs as a failed item, and uses the task's own proof commands", async () => {
    const root = projectWithTask();
    fakeClis();
    vi.stubEnv("FAKE_AGENT_WRITE", "fail.flag"); // makes npm test fail
    answer({ items: [{ n: 1, pass: true, evidence: "x" }, { n: 2, pass: true, evidence: "x" }], note: "" });
    let run = await runEval(root, loadConfig(root), { hooksCommand: "node x.js" });
    expect(run.tasks[0]).toMatchObject({ proofs_ok: false, score: 6.7 });
    expect(run.tasks[0]!.items!.at(-1)).toMatchObject({ n: 3, pass: false, item: "The proof commands pass" });

    writeFileSync(join(root, "evals/golden/add-work.md"), TASK.replace("timeout_min: 5", "timeout_min: 5\nproof: [node --version]"));
    run = await runEval(root, loadConfig(root), { hooksCommand: "node x.js" });
    expect(run.tasks[0]).toMatchObject({ proofs_ok: true, score: 10 });
  });

  it("lets a Claude grader run commands, but not edit", async () => {
    const root = projectWithTask();
    const cli = fakeClis();
    vi.stubEnv("FAKE_AGENT_WRITE", "work.js");
    answer({ items: [], note: "" });
    await runEval(root, loadConfig(root), { harness: "codex", hooksCommand: "node x.js" });
    const args = cli.call("claude").args;
    expect(args).toEqual(expect.arrayContaining(["--tools", "Read,Grep,Glob,Bash,PowerShell"]));
    expect(args).not.toContain("acceptEdits");
  });

  it("counts every REJECT of a task that was never accepted", () => {
    const t = (reviews: number, rejects_before_accept: number | null) => ({ task: "x", title: "x", status: "done", harness: "codex", reviews, rejects_before_accept }) as TaskResult;
    expect(summarize([t(3, null), t(2, 1), t(0, null)]).rounds).toBe(2);
  });

  it("refuses unknown tasks and projects without tasks", async () => {
    const root = makeProject();
    await expect(runEval(root, loadConfig(root))).rejects.toThrow(/No golden tasks/);
    const withTask = projectWithTask();
    await expect(runEval(withTask, loadConfig(withTask), { tasks: ["nope"] })).rejects.toThrow(/Unknown golden task/);
  });
});
