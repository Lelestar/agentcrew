import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EvalRun, TaskResult } from "../src/commands/eval.js";
import { addLesson } from "../src/commands/lessons.js";
import { formatHistory, revert } from "../src/commands/revert.js";
import { type AbSide, checkProposal, comparePairs, decide, listProposals, luckOf, type Proposal, propose, proposeMine, rejectProposal, saveProposal, scheduleHint, tune } from "../src/commands/tune.js";
import { weekly } from "../src/commands/weekly.js";
import { loadConfig } from "../src/core/config.js";
import { priceUsage } from "../src/core/headless.js";
import { cleanHarnessEnv, fakeClis, type FakeRule, git, makeProject, script } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const HOOKS = { hooksCommand: "node x.js" };

beforeEach(cleanHarnessEnv);
afterEach(() => vi.unstubAllEnvs());

const TASK = "# Add work\n\n## Task\nExport a `work` constant from work.js.\n\n## Checklist\n1. work.js exports `work`\n2. `work` is 2\n";
const SKILL = { path: ".crew/skills/magic/SKILL.md", content: "---\nname: magic\ndescription: How to write work.js\n---\nExport work = 2.\n" };

function projectWithExam(): string {
  const root = makeProject();
  mkdirSync(join(root, "evals/golden"), { recursive: true });
  writeFileSync(join(root, "evals/golden/add-work.md"), TASK);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "exam");
  return root;
}

// The team with the magic skill writes work = 2 and passes both items; without it, work = 1 and one item.
const exam: FakeRule[] = [
  { match: "Export a `work`", edit: true, if_file: ".claude/skills/magic/SKILL.md", write: { "work.js": "export const work = 2;\n" } },
  { match: "Export a `work`", edit: true, write: { "work.js": "export const work = 1;\n" } },
  { match: "+export const work = 2", answer: { items: [{ n: 1, pass: true, evidence: "work.js:1" }, { n: 2, pass: true, evidence: "work.js:1" }], note: "all good" } },
  { match: "# Headless grading", answer: { items: [{ n: 1, pass: true, evidence: "work.js:1" }, { n: 2, pass: false, evidence: "work is 1" }], note: "half" } },
];

describe("proposal rules", () => {
  it("allows team files only, and never a change to the exam", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    const conf = read(root, "crew.config.yaml");
    expect(checkProposal(root, cfg, [SKILL, { path: ".crew/roles/worker.md", content: "x" }, { path: "team/lessons.md", content: "x" }])).toEqual([]);
    expect(checkProposal(root, cfg, [{ path: "evals/golden/a.md", content: "x" }, { path: "src/app.js", content: "x" }, { path: ".crew/roles/../../x.md", content: "x" }, { path: ".crew/roles/grader.md", content: "x" }])).toHaveLength(4);
    // A proposal never widens what agents may do without a human.
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("headless:\n", "headless:\n  codex_sandbox: danger-full-access\n") }])[0]).toContain("changes the exam");
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("parallel: 3", "parallel: 2") }])).toEqual([]);
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("max_cost_increase: 0.1", "max_cost_increase: 5") }])[0]).toContain("changes the exam");
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: `${conf}\nproof: []\n`.replace(/^proof:\n(\s+- .*\n)+/m, "") }])[0]).toMatch(/changes the exam|Cannot parse|proof/);
  });

  it("freezes the grader's model and the critic's provider, not the team's models", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    const conf = read(root, "crew.config.yaml");
    const check = (from: string | RegExp, to: string) => {
      const content = conf.replace(from, to);
      expect(content).not.toBe(conf);
      return checkProposal(root, cfg, [{ path: "crew.config.yaml", content }]);
    };
    expect(check(/^( {2}strong:.*)claude-code: \w+/m, "$1claude-code: haiku")[0]).toContain("the grader or its model");
    expect(check(/^( {2}critic:.*)harness: other/m, "$1harness: same")[0]).toContain("the critic's provider");
    expect(check(/^( {2}worker:.*)model: \w+/m, "$1model: strong")).toEqual([]);
  });

  const side = (score: number, tokens: number, cost_usd?: number, unpriced?: number): AbSide => ({ evals: [], tasks: 5, graded: 5, score, tokens, cost_usd, unpriced });
  const rule = { maxIncrease: 0.1, maxLuck: 0.1, minSaving: 0.2 };
  const up = [2, 2, 2, 2, 2];

  it("keeps a change only if the score goes up within the cost limit", () => {
    expect(decide(side(5, 1000), side(7, 1050), up, rule)).toMatchObject({ decision: "keep", token_change: 0.05 });
    expect(decide(side(5, 1000), side(7, 1200), up, rule)).toMatchObject({ decision: "drop", reason: expect.stringContaining("+20 %") });
    expect(decide(side(5, 1000), side(5, 500), [0, 0, 0, 0, 0], rule).decision).toBe("drop");
    expect(decide({ evals: [], tasks: 1, graded: 0 }, side(5, 1), [], rule).reason).toContain("nothing to compare");
  });

  it("counts dollars, so a bigger model at equal tokens does not pass as free", () => {
    expect(decide(side(5, 1000, 0.1), side(7, 1000, 1), up, rule)).toMatchObject({ decision: "drop", cost_change: 9 });
    // All priced: cheaper in dollars is enough, whatever the tokens. Partly priced: the tokens count too.
    expect(decide(side(5, 1000, 1), side(7, 1500, 0.8), up, rule).decision).toBe("keep");
    expect(decide(side(5, 1000, 1, 500), side(7, 1500, 0.8, 500), up, rule).decision).toBe("drop");

    const cfg = loadConfig(makeProject());
    cfg.prices = { "gpt-x": { input: 2, cached: 0.2, output: 10 } };
    const usage = { tokens_in: 100_000, tokens_cached: 1_000_000, tokens_out: 10_000 };
    expect(priceUsage(cfg, "gpt-x", usage)).toEqual({ ...usage, cost_usd: 0.5 });
    expect(priceUsage(cfg, undefined, usage)).toEqual({ ...usage, unpriced: 110_000 });
    expect(priceUsage(cfg, "gpt-x", { ...usage, cost_usd: 3 })).toMatchObject({ cost_usd: 3 });
  });

  it("keeps the same work for clearly less, if no task scores lower over enough comparisons", () => {
    const same = Array<number>(10).fill(0);
    const cheaper = Array<number>(10).fill(0.3);
    const [base, prop] = [side(10, 1000, 1), side(10, 1000, 0.7)];
    expect(decide(base, prop, same, rule, cheaper)).toMatchObject({ decision: "keep", reason: expect.stringContaining("costs less") });
    expect(decide(base, prop, same.slice(1), rule, cheaper.slice(1)).decision).toBe("drop"); // too few comparisons
    expect(decide(base, prop, [...same.slice(1), -1], rule, cheaper).decision).toBe("drop"); // one task got worse
    expect(decide(base, side(10, 1000, 0.9), same, rule, cheaper).decision).toBe("drop"); // too small
    expect(decide(base, prop, same, rule, [3, ...Array<number>(9).fill(-0.01)]).decision).toBe("drop"); // one lucky run
    expect(decide(base, prop, same, { ...rule, minSaving: 1 }, cheaper).decision).toBe("drop");
    // No prices: fewer new tokens do not count if more are re-read from the cache.
    const tokens = (t: number, tokens_cached: number) => ({ ...side(10, t), tokens_cached });
    expect(decide(tokens(1000, 5000), tokens(700, 5000), same, rule, cheaper).decision).toBe("keep");
    expect(decide(tokens(1000, 5000), tokens(700, 9000), same, rule, cheaper).decision).toBe("drop");
  });

  it("does not take luck for progress", () => {
    expect(luckOf([2, 2, 2, 2, 2])).toBe(0.031);
    expect(luckOf([2, -2])).toBe(0.75);
    expect(luckOf([0, 0, 1])).toBe(0.5);
    const gains = [3, -2, 2, -1, 0];
    expect(decide(side(5, 1000), side(5.4, 1000), gains, rule)).toMatchObject({ decision: "drop", reason: expect.stringContaining("luck") });
    expect(decide(side(5, 1000), side(5.4, 1000), gains, { ...rule, maxLuck: 1 }).decision).toBe("keep");
  });

  it("compares the tasks graded on both sides; a team that cannot start scores 0", () => {
    const run = (tasks: Partial<TaskResult>[]) => ({ id: "x", tasks: tasks.map((t) => ({ status: "done", ...t })) }) as EvalRun;
    const usage = (tokens_in: number) => ({ tokens_in, tokens_cached: 0, tokens_out: 0 });
    const r = comparePairs([
      {
        baseline: run([{ task: "a", score: 5, usage: usage(100) }, { task: "b", score: 9 }, { task: "c", score: 8, usage: usage(900) }]),
        proposal: run([{ task: "a", score: 6, usage: usage(110) }, { task: "b", status: "grader-error" as TaskResult["status"] }, { task: "c", status: "setup-error" }]),
      },
    ]);
    expect(r.skipped).toEqual(["b"]);
    expect(r.gains).toEqual([1, -8]);
    expect(r.savings).toHaveLength(1);
    expect(r.savings[0]).toBeCloseTo(-0.1);
    expect(r.baseline).toMatchObject({ score: 6.5, graded: 2, tokens: 100 }); // c has no usage on one side
    expect(r.proposal).toMatchObject({ score: 3, graded: 2, tokens: 110 });
  });
});

describe("agentcrew propose + tune", { timeout: 180_000 }, () => {
  it("writes one proposal, A/B-tests it on the exam, keeps it and applies it", async () => {
    const root = projectWithExam();
    const cli = fakeClis();
    script([
      { match: "# Weekly tuning proposal", answer: { title: "Add a magic skill", problem: "Item 2 fails: work is 1.", change: "A skill that says work is 2.", expected: "Exam score up.", role: "lead", tasks: ["add-work"], files: [SKILL] } },
      ...exam,
    ]);
    const cfg = loadConfig(root);
    mkdirSync(join(root, "evals/results"), { recursive: true });
    const items = [{ n: 2, item: "SECRET ITEM", pass: false, evidence: "SECRET EVIDENCE", cause: "wrong" }];
    writeFileSync(join(root, "evals/results/old.json"), JSON.stringify({ id: "old", tasks: [{ task: "add-work", status: "done", score: 5, items, note: "SECRET NOTE" }], summary: { tasks: 1, graded: 1, score: 5 } }));
    const p = await propose(root, cfg, { now: new Date("2026-12-07T06:00:00Z") });
    // It learns where points are lost, never the checklist, and works in a copy without the exam.
    expect(cli.prompt("claude")).toContain("add-work: 5, failed items 2 (wrong)");
    expect(cli.prompt("claude")).not.toContain("SECRET");
    expect(cli.call("claude").seen.evals).toBe(false);
    expect(cli.call("claude").cwd).not.toBe(root);
    expect(p).toMatchObject({ status: "written", proposal: { id: "2026-12-07-add-a-magic-skill", status: "pending", files: [SKILL] } });
    expect(cli.prompt("claude")).toContain("## Scoreboard");
    expect(cli.prompt("claude")).toContain("## .crew/roles/lead.md");
    expect(read(root, "team/proposals/2026-12-07-add-a-magic-skill.md")).toContain("+Export work = 2.");
    expect(read(root, "team/proposals/2026-12-07-add-a-magic-skill.md")).toContain("should score higher: add-work");
    expect(existsSync(join(root, SKILL.path))).toBe(false);

    // One change at a time.
    expect((await propose(root, cfg)).status).toBe("refused");

    // One task says nothing: refused before any exam is paid for.
    await expect(tune(root, cfg, HOOKS)).rejects.toThrow("--repeat 4");
    const r = await tune(root, cfg, { ...HOOKS, repeat: 4, now: new Date("2026-12-07T07:00:00Z") });
    expect(r.ab).toMatchObject({ decision: "keep", baseline: { score: 5 }, proposal: { score: 10 }, token_change: 0 });
    expect(r.applied).toBe(true);
    expect(read(root, SKILL.path)).toBe(SKILL.content);
    expect(existsSync(join(root, ".claude/skills/magic/SKILL.md"))).toBe(true);
    expect(read(root, "team/changelog.md")).toMatch(/tune: Add a magic skill\. The score went up \(5 → 10\).*Revert: agentcrew revert 2026-12-07-add-a-magic-skill/);
    expect(read(root, "team/scoreboard.md")).toContain("| 2026-W50 · tune 2026-12-07-add-a-magic-skill: proposal (keep) | 10/10 (4/4)");
    expect(listProposals(root, cfg)[0]).toMatchObject({ status: "kept", applied: true });
    expect(read(root, "team/proposals/2026-12-07-add-a-magic-skill.md")).toContain("Decision: **keep**");

    // A kept change settles for a week before the next proposal.
    expect((await propose(root, cfg, { now: new Date("2026-12-09T06:00:00Z") })).status).toBe("refused");

    // It can be undone, also once committed.
    git(root, "add", "-A");
    git(root, "commit", "-qm", "tuned");
    expect(formatHistory(root, cfg)).toContain("2026-12-07-add-a-magic-skill");
    revert(root, cfg, "2026-12-07-add-a-magic-skill");
    expect(existsSync(join(root, SKILL.path))).toBe(false);
    expect(existsSync(join(root, ".claude/skills/magic/SKILL.md"))).toBe(false);
    expect(listProposals(root, cfg)[0]).toMatchObject({ status: "reverted", applied: false });
  });

  it("drops a proposal that does not raise the score, and changes nothing", async () => {
    const root = projectWithExam();
    fakeClis();
    script(exam);
    const cfg = loadConfig(root);
    const p: Proposal = {
      id: "2026-12-07-reword-worker",
      date: "2026-12-07T06:00:00Z",
      base: "HEAD",
      title: "Reword the worker",
      problem: "p",
      change: "c",
      expected: "e",
      files: [{ path: ".crew/roles/worker.md", content: "You are a careful worker.\n" }],
      proposer: { harness: "claude-code" },
      status: "pending",
    };
    saveProposal(root, cfg, p);
    const worker = read(root, ".crew/roles/worker.md");
    const r = await tune(root, cfg, { ...HOOKS, repeat: 4 });
    expect(r.ab).toMatchObject({ decision: "drop", reason: expect.stringContaining("did not go up (5 → 5") });
    expect(r.applied).toBe(false);
    expect(read(root, ".crew/roles/worker.md")).toBe(worker);
    expect(listProposals(root, cfg)[0]!.status).toBe("dropped");
    expect(read(root, "team/changelog.md")).toContain("tune: Reword the worker. Dropped.");
  });

  it("merges a kept proposal with lessons added since, and revert keeps them too", async () => {
    const root = projectWithExam();
    fakeClis();
    const lessons = "## Active\n- [2026-12-01] Old rule\n\n## Retired\n";
    writeFileSync(join(root, "team/lessons.md"), lessons);
    script(exam.map((r) => (r.if_file ? { ...r, if_file: ".claude/skills/magic/SKILL.md" } : r)));
    const cfg = loadConfig(root);
    saveProposal(root, cfg, {
      id: "p1",
      date: "2026-12-07T06:00:00Z",
      base: "HEAD",
      title: "Two files",
      problem: "p",
      change: "c",
      expected: "e",
      files: [SKILL, { path: "team/lessons.md", content: lessons.replace("Old rule", "Old rule\n- [2026-12-07] Proposed rule") }],
      original: { [SKILL.path]: null, "team/lessons.md": lessons },
      proposer: { harness: "claude-code" },
      status: "pending",
    });
    addLesson(root, cfg, "Human rule", new Date("2026-12-08T00:00:00Z"));
    const r = await tune(root, cfg, { ...HOOKS, repeat: 4 });
    expect(r).toMatchObject({ applied: true, notes: [] });
    for (const rule of ["Old rule", "Proposed rule", "Human rule"]) expect(read(root, "team/lessons.md")).toContain(rule);
    revert(root, cfg, "p1");
    expect(read(root, "team/lessons.md")).not.toContain("Proposed rule");
    for (const rule of ["Old rule", "Human rule"]) expect(read(root, "team/lessons.md")).toContain(rule);
  });

  it("lets the human turn a proposal down before the exam, and schedules only the proposal", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    saveProposal(root, cfg, { id: "p1", date: "2026-12-07T06:00:00Z", base: "HEAD", title: "T", problem: "p", change: "c", expected: "e", files: [SKILL], proposer: { harness: "codex" }, status: "pending" });
    rejectProposal(root, cfg);
    expect(listProposals(root, cfg)[0]!.status).toBe("rejected");
    expect(read(root, "team/changelog.md")).toContain("Rejected by the human");
    expect(() => rejectProposal(root, cfg)).toThrow("No pending proposal");
    const lines = scheduleHint(root, cfg).split("\n").filter((l) => !l.startsWith("#"));
    expect(lines.join("\n")).toContain("agentcrew propose");
    expect(lines.join("\n")).not.toContain("agentcrew tune");
  });
});

describe("agentcrew propose --mine", { timeout: 180_000 }, () => {
  it("tests the human's own edits against the committed team, and puts them back if they win", async () => {
    const root = projectWithExam();
    fakeClis();
    script(exam);
    const cfg = loadConfig(root);
    expect(proposeMine(root, cfg, "Magic").status).toBe("nothing");

    const worker = read(root, ".crew/roles/worker.md");
    mkdirSync(join(root, ".crew/skills/magic"), { recursive: true });
    writeFileSync(join(root, SKILL.path), SKILL.content);
    writeFileSync(join(root, ".crew/roles/worker.md"), "You are a careful worker.\n");
    writeFileSync(join(root, "notes.txt"), "not a team file\n");
    addLesson(root, cfg, "Not part of it");
    git(root, "add", ".crew/roles/worker.md");
    const r = proposeMine(root, cfg, "Magic skill", { now: new Date("2026-12-07T06:00:00Z") });
    expect(r).toMatchObject({ status: "written", proposal: { id: "2026-12-07-magic-skill", proposer: { harness: "human" } } });
    expect(r.proposal!.files.map((f) => f.path).sort()).toEqual([".crew/roles/worker.md", SKILL.path]);

    // The team is back to the committed one, other work is untouched.
    expect(existsSync(join(root, SKILL.path))).toBe(false);
    expect(read(root, ".crew/roles/worker.md")).toBe(worker);
    expect(read(root, "notes.txt")).toBe("not a team file\n");
    expect(read(root, "team/lessons.md")).toContain("Not part of it");
    expect(proposeMine(root, cfg, "Another").status).toBe("refused");

    const t = await tune(root, cfg, { ...HOOKS, repeat: 4 });
    expect(t).toMatchObject({ applied: true, ab: { decision: "keep" } });
    expect(read(root, SKILL.path)).toBe(SKILL.content);
    expect(read(root, ".crew/roles/worker.md")).toBe("You are a careful worker.\n");
  });

  it("refuses edits to the exam and leaves them in place", () => {
    const root = projectWithExam();
    const file = join(root, "crew.config.yaml");
    const edited = "version: 1\neval: { timeout_min: 5 }\n";
    writeFileSync(file, edited);
    const r = proposeMine(root, loadConfig(root), "Shorter exam");
    expect(r).toMatchObject({ status: "error", message: expect.stringContaining("changes the exam") });
    expect(read(root, "crew.config.yaml")).toBe(edited);
    expect(listProposals(root, loadConfig(root))).toEqual([]);
  });
});

describe("agentcrew weekly", () => {
  it("sums up the team's own files", () => {
    const root = projectWithExam();
    const cfg = loadConfig(root);
    const now = new Date("2026-12-10T10:00:00Z");
    expect(weekly(root, cfg, now)).toContain("Exam: none yet");
    expect(weekly(root, cfg, now)).toContain("Next: 'agentcrew eval'");

    const row = (week: string, score: string) => `| ${week} | ${score} | 0.5 | 45k tok | 0 | +0 / −0 |\n`;
    writeFileSync(join(root, "team/scoreboard.md"), `| Week | Exam score | R | C | H | L |\n|--|--|--|--|--|--|\n${row("2026-W48", "7.5/10 (10/10)")}${row("2026-W50", "8.2/10 (10/10)")}${row("2026-W50 · tune p0: proposal (drop)", "1/10 (10/10)")}`);
    const review = (ts: string, verdict: string) => JSON.stringify({ ts, verdict, source: "model", reviewer: "codex", summary: "", issues: 0, lessons_relevant: [] });
    writeFileSync(join(root, "team/reviews.jsonl"), `${review("2026-12-09T00:00:00Z", "REJECT")}\n${review("2026-12-08T00:00:00Z", "ACCEPT")}\n${review("2026-12-01T00:00:00Z", "ACCEPT")}\n`);
    writeFileSync(join(root, "team/lessons.md"), "## Active\n- [2026-10-01] Old rule\n- [2026-12-05] New rule\n");
    mkdirSync(join(root, "team/runs"), { recursive: true });
    writeFileSync(join(root, "team/runs/r.json"), JSON.stringify({ date: "2026-12-09T00:00:00Z", steps: [{ role: "lead", ok: true }, { role: "worker", ok: true }, { role: "worker", ok: false }] }));
    const ab = { date: "2026-11-01T00:00:00Z", baseline: { score: 5 }, proposal: { score: 8 } } as Proposal["ab"];
    saveProposal(root, cfg, { id: "p1", date: "2026-11-01T00:00:00Z", base: "HEAD", title: "Better briefs", problem: "p", change: "c", expected: "e", files: [], proposer: { harness: "codex" }, status: "kept", ab });
    expect(weekly(root, cfg, now).split("\n")).toEqual([
      "Exam: 8.2/10 (10/10) in 2026-W50 (2026-W48: 7.5/10 (10/10))",
      "Rounds to ACCEPT: 0.5 (2026-W48: 0.5). Cost per task: 45k tok (2026-W48: 45k tok)",
      "Reviews in the last 7 days: 2, 1 rejected (the 7 days before: 1, 0 rejected)",
      "Weakest role: worker, 1 of 2 agent runs failed in 30 days",
      "Best kept change: Better briefs (5 → 8)",
      'Lessons not relevant for 30 days: 1 of 2, e.g. "Old rule"',
      "Next: 'agentcrew propose' for this week's one change",
    ]);
  });
});

describe("agentcrew revert", () => {
  it("undoes a lesson change after a commit, once, and keeps later ones", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    addLesson(root, cfg, "First rule", new Date("2026-12-01T10:00:00Z"));
    addLesson(root, cfg, "Second rule", new Date("2026-12-02T10:00:00Z"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "lessons");
    expect(formatHistory(root, cfg)).toContain("human-20261201-100000");
    revert(root, cfg, "human-20261201-100000");
    expect(read(root, "team/lessons.md")).not.toContain("First rule");
    expect(read(root, "team/lessons.md")).toContain("Second rule");
    expect(() => revert(root, cfg, "human-20261201-100000")).toThrow("already reverted");
    expect(() => revert(root, cfg, "nope")).toThrow("No change 'nope'");
  });
});
