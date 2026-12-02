import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runEval } from "../src/commands/eval.js";
import { type Brief, normalizeBriefs, overlappingBriefs, ownsFile, run } from "../src/commands/run.js";
import { loadConfig } from "../src/core/config.js";
import { cleanHarnessEnv, fakeClis, type FakeRule, git, makeProject, script } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const out = (cwd: string, ...args: string[]) => spawnSync("git", args, { cwd, encoding: "utf8" }).stdout;
const HOOKS = { hooksCommand: "node x.js" };

beforeEach(cleanHarnessEnv);
afterEach(() => vi.unstubAllEnvs());

const ROUTE = "# Route this request";
const PLAN = "# Plan this feature";
const REVIEW = "# Headless review";
const SCRIBE = "# Headless scribe pass";
const FIX = "# Fix round after a REJECT";

const route = (kind: string): FakeRule => ({ match: ROUTE, answer: { kind, reason: `looks like a ${kind}` } });
const accept: FakeRule = { match: REVIEW, answer: { verdict: "ACCEPT", summary: "Looks right.", issues: [], lesson: null, lessons_relevant: [] } };
const reject = (file: string, extra: Partial<FakeRule> = {}): FakeRule => ({
  match: REVIEW,
  answer: { verdict: "REJECT", summary: "One bug.", issues: [{ file, line: 1, problem: "off by one", fix: "return n + 1" }], lesson: "Test the edge you change", lessons_relevant: [] },
  ...extra,
});
const scribe: FakeRule = { match: SCRIBE, answer: { add: ["Test the edge you change"], retire: [], notes: "from the critic" } };

describe("brief helpers", () => {
  it("matches owned files by path, folder or glob", () => {
    expect(ownsFile(["src/a.ts"], "src/a.ts")).toBe(true);
    expect(ownsFile(["src/report"], "src/report/x.ts")).toBe(true);
    expect(ownsFile(["src/report/"], "src/report/x.ts")).toBe(true);
    expect(ownsFile(["src/**/*.test.ts"], "src/a/b.test.ts")).toBe(true);
    expect(ownsFile(["./src/a.ts"], "src\\a.ts")).toBe(true);
    expect(ownsFile(["src/a.ts"], "src/ab.ts")).toBe(false);
  });

  it("finds briefs that own the same files and makes ids usable as names", () => {
    const b = (id: string, owns: string[]): Brief => ({ id, title: id, goal: id, owns, must_not_touch: [], done_means: [] });
    expect(overlappingBriefs([b("a", ["src/x.ts"]), b("b", ["src/**"]), b("c", ["docs/"])])).toEqual([["a", "b"]]);
    expect(normalizeBriefs([b("Add API!", ["a"]), b("add api", ["b"]), b("", ["c"])]).map((x) => x.id)).toEqual(["add-api", "add-api-2", "brief-3"]);
  });
});

describe("agentcrew run", { timeout: 120_000 }, () => {
  it("runs a feature through the whole graph and leaves the result on a branch", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "notes.txt"), "uncommitted work of the user\n");
    script([
      route("feature"),
      {
        match: PLAN,
        answer: {
          summary: "Two parts.",
          briefs: [
            { id: "A", title: "Add a", goal: "Write src/a.js", owns: ["src/a.js"], must_not_touch: [], done_means: ["a exists"] },
            { id: "b", title: "Add b", goal: "Write src/b.js", owns: ["src/b.js"], must_not_touch: ["src/a.js"], done_means: ["b exists"] },
          ],
        },
      },
      { match: FIX, edit: true, write: { "src/a.js": "export const a = 2;\n" }, answer: "fixed a" },
      { match: "# Integrate the workers", edit: true, write: { "index.js": "export * from './src/a.js';\n" }, answer: "integrated" },
      { match: "## Brief a:", edit: true, write: { "src/a.js": "export const a = 1;\n", "index.js": "worker a went out of scope\n" }, answer: "a done" },
      { match: "## Brief b:", edit: true, write: { "src/b.js": "export const b = 1;\n" }, answer: "b done" },
      reject("src/a.js", { unless_file: "src/a.js.reviewed" }),
      accept,
      scribe,
    ]);
    // Second review sees the fix: mark it once the worker fixed a.
    const rules = JSON.parse(process.env.FAKE_SCRIPT!) as FakeRule[];
    rules[2]!.write!["src/a.js.reviewed"] = "";
    script(rules);

    const r = await run(root, loadConfig(root), "Add a and b\n\nBoth modules.", { ...HOOKS, now: new Date("2026-12-02T10:00:00Z") });

    expect(r).toMatchObject({ id: "20261202-1000-add-a-and-b", status: "accepted", kind: "feature", harness: "claude-code" });
    expect(r.briefs.map((b) => [b.id, b.status, b.files, b.dropped])).toEqual([
      ["a", "done", ["src/a.js"], ["index.js"]],
      ["b", "done", ["src/b.js"], []],
    ]);
    expect(r.reviews.map((v) => [v.verdict, v.reviewer])).toEqual([
      ["REJECT", "codex"],
      ["ACCEPT", "codex"],
    ]);
    expect(r.notes[0]).toContain("notes.txt");

    // Who did what: the router and lead read only, workers in their own worktrees with the team hooks, the fix to the owner.
    const log = cli.history();
    expect(log.map((c) => `${c.key}:${c.rule}`)).toEqual([
      `claude:${ROUTE}`,
      `claude:${PLAN}`,
      "claude-edit:## Brief a:",
      "claude-edit:## Brief b:",
      "claude-edit:# Integrate the workers",
      `codex:${REVIEW}`,
      `claude-edit:${FIX}`,
      `codex:${REVIEW}`,
      `claude:${SCRIBE}`,
    ]);
    const cwdOf = (rule: string) => log.find((c) => c.rule === rule)!.cwd;
    expect(new Set([cwdOf("## Brief a:"), cwdOf("## Brief b:"), cwdOf("# Integrate the workers")]).size).toBe(3);
    expect(log.find((c) => c.rule === FIX)!.prompt).toContain("## Brief a: Add a");
    expect(log.find((c) => c.rule === "# Integrate the workers")!.prompt).toContain("worker a went out of scope");

    // The branch holds the team's work only, as one commit on the starting commit.
    expect(r.branch).toBe("crew/20261202-1000-add-a-and-b");
    expect(out(root, "diff", "--name-only", "HEAD", r.branch!).trim().split("\n").sort()).toEqual(["index.js", "src/a.js", "src/a.js.reviewed", "src/b.js"]);
    expect(out(root, "show", `${r.branch}:src/a.js`)).toBe("export const a = 2;\n");
    expect(out(root, "log", "--format=%s", `HEAD..${r.branch}`).trim()).toBe("Add a and b");

    // The user's checkout is untouched, the worktrees are gone, the team memory is back in the project.
    expect(existsSync(join(root, "src/a.js"))).toBe(false);
    expect(read(root, "notes.txt")).toBe("uncommitted work of the user\n");
    expect(out(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(out(root, "branch", "--list").trim().split("\n")).toHaveLength(2);
    expect(read(root, "team/reviews.jsonl").trim().split("\n")).toHaveLength(2);
    expect(read(root, "team/lessons.md")).toContain("Test the edge you change");
    expect(JSON.parse(read(root, `team/runs/${r.id}.json`))).toMatchObject({ status: "accepted", branch: r.branch });
    expect(r.usage.tokens_out).toBeGreaterThan(0);
  });

  it("sends a small fix to one worker without a lead, in place", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([route("fix"), { match: "## Brief fix:", edit: true, write: { "fix.js": "ok\n" } }, accept, scribe]);
    const r = await run(root, loadConfig(root), "Fix the typo in fix.js", HOOKS);
    expect(r).toMatchObject({ status: "accepted", kind: "fix" });
    expect(r.plan).toBeUndefined();
    expect(cli.history().map((c) => c.rule)).toEqual([ROUTE, "## Brief fix:", REVIEW]);
    expect(out(root, "show", `${r.branch}:fix.js`)).toBe("ok\n");
    expect(r.close?.status).toBe("nothing");
  });

  it("answers a question without changing anything", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([route("question"), { match: "# Question (agentcrew run)", answer: "It is in src/x.js:3." }]);
    const r = await run(root, loadConfig(root), "Where is x defined?", HOOKS);
    expect(r).toMatchObject({ status: "answered", answer: "It is in src/x.js:3." });
    expect(r.branch).toBeUndefined();
    expect(cli.calls()).toEqual(["claude", "claude"]);
  });

  it("hands over to the human after the allowed fix rounds, with the work on a WIP branch", async () => {
    const root = makeProject();
    writeFileSync(join(root, "crew.config.yaml"), read(root, "crew.config.yaml").replace("fix_rounds: 2", "fix_rounds: 1"));
    git(root, "commit", "-qam", "one round");
    fakeClis();
    script([{ match: "## Brief fix:", edit: true, write: { "fix.js": "still wrong\n" } }, reject("fix.js"), scribe]);
    const r = await run(root, loadConfig(root), "Fix fix.js", { ...HOOKS, kind: "fix" });
    expect(r.status).toBe("needs-human");
    expect(r.reviews.map((v) => v.verdict)).toEqual(["REJECT", "REJECT"]);
    expect(out(root, "log", "-1", "--format=%s", r.branch!).trim()).toBe("WIP: Fix fix.js");
    expect(r.close?.added).toEqual(["Test the edge you change"]);
  });

  it("stops after the plan with --plan", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([{ match: PLAN, answer: { summary: "One part.", briefs: [{ id: "x", title: "X", goal: "g", owns: ["x.js"], must_not_touch: [], done_means: [] }] } }]);
    const r = await run(root, loadConfig(root), "Add x", { ...HOOKS, kind: "feature", planOnly: true });
    expect(r).toMatchObject({ status: "planned", plan: { summary: "One part." } });
    expect(cli.calls()).toEqual(["claude"]);
    expect(out(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
  });

  it("can run the whole graph in eval", async () => {
    const root = makeProject();
    mkdirSync(join(root, "evals/golden"), { recursive: true });
    writeFileSync(join(root, "evals/golden/fix.md"), "# Fix\n\n## Task\nFix fix.js.\n\n## Checklist\n1. fix.js is fixed\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "task");
    const cli = fakeClis();
    script([
      route("fix"),
      { match: "## Brief fix:", edit: true, write: { "fix.js": "ok\n" } },
      accept,
      { match: "# Headless grading", answer: { items: [{ n: 1, pass: true, evidence: "fix.js:1" }], note: "ok" } },
    ]);
    const e = await runEval(root, loadConfig(root), { ...HOOKS, runner: true });
    expect(e.tasks[0]).toMatchObject({ status: "done", score: 10, reviews: 1, rejects_before_accept: 0, runner: { kind: "fix", status: "accepted", briefs: 1 } });
    expect(cli.history().map((c) => c.rule)).toEqual([ROUTE, "## Brief fix:", REVIEW, "# Headless grading"]);
  });
});
