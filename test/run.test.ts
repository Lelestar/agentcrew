import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runEval } from "../src/commands/eval.js";
import { type Brief, formatRun, normalizeBriefs, overlappingBriefs, ownsFile, run } from "../src/commands/run.js";
import { init } from "../src/commands/init.js";
import { loadConfig } from "../src/core/config.js";
import { applyChanges, computeChanges, planAll, updateLocalExclude } from "../src/generate/sync.js";
import { cleanHarnessEnv, fakeClis, type FakeRule, git, makeProject, put, script, tempDir } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
/** A file the run wrote into the project: git gives it the line endings of the checkout (CRLF with core.autocrlf). */
const text = (root: string, f: string) => read(root, f).replace(/\r\n/g, "\n");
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
    expect(ownsFile(["src/**/*.{ts,tsx}"], "src/x/a.tsx")).toBe(true);
    expect(ownsFile(["{src,test}/api"], "test/api/a.ts")).toBe(true);
    expect(ownsFile(["app/[id]"], "app/[id]/page.tsx")).toBe(true);
  });

  it("finds briefs that own the same files and makes ids usable as names", () => {
    const b = (id: string, owns: string[]): Brief => ({ id, title: id, goal: id, owns, must_not_touch: [], done_means: [] });
    expect(overlappingBriefs([b("a", ["src/x.ts"]), b("b", ["src/**"]), b("c", ["docs/"])])).toEqual([["a", "b"]]);
    expect(normalizeBriefs([b("Add API!", ["a"]), b("add api", ["b"]), b("", ["c"])]).map((x) => x.id)).toEqual(["add-api", "add-api-2", "brief-3"]);
  });
});

describe("agentcrew run", { timeout: 120_000 }, () => {
  it("runs a feature through the whole graph from the user's files, and puts the result in them", async () => {
    const root = makeProject();
    const cli = fakeClis();
    put(root, "notes.txt", "uncommitted work of the user\n");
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
    expect(r.uncommitted).toBe(true);

    // Who did what: the router and lead read only, workers in their own worktrees with the team hooks, the fix to the owner.
    const log = cli.history();
    const calls = log.map((c) => `${c.key}:${c.rule}`);
    calls.splice(2, 2, ...calls.slice(2, 4).sort()); // the two workers run in parallel, in any order
    expect(calls).toEqual([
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

    // The team started from the user's files, uncommitted ones included, and its work is one commit on top, kept.
    expect(r.result).toBe("refs/crew/20261202-1000-add-a-and-b");
    expect(out(root, "show", `${r.result}~1:notes.txt`)).toBe("uncommitted work of the user\n");
    expect(out(root, "rev-parse", `${r.result}~2`)).toBe(out(root, "rev-parse", "HEAD"));
    expect(out(root, "diff", "--name-only", `${r.result}~1`, r.result!).trim().split("\n").sort()).toEqual(["index.js", "src/a.js", "src/a.js.reviewed", "src/b.js"]);
    expect(out(root, "log", "-1", "--format=%s", r.result!).trim()).toBe("Add a and b");

    // Accepted: the work is in the user's files, not committed, next to their own changes. No branch, no worktree left.
    expect(r.applied).toBe(true);
    expect(r.branch).toBeUndefined();
    expect(text(root, "src/a.js")).toBe("export const a = 2;\n");
    expect(text(root, "index.js")).toBe("export * from './src/a.js';\n");
    expect(read(root, "notes.txt")).toBe("uncommitted work of the user\n");
    expect(out(root, "log", "--format=%s").trim()).toBe("init");
    expect(out(root, "worktree", "list").trim().split("\n")).toHaveLength(1);
    expect(out(root, "branch", "--list").trim().split("\n")).toHaveLength(1);
    expect(read(root, ".crew/team/reviews.jsonl").trim().split("\n")).toHaveLength(2);
    expect(read(root, ".crew/team/lessons.md")).toContain("Test the edge you change");
    expect(JSON.parse(read(root, `.crew/team/runs/${r.id}.json`))).toMatchObject({ status: "accepted", applied: true, result: r.result });
    expect(r.usage.tokens_out).toBeGreaterThan(0);
  });

  const brief = (id: string, file = `src/${id}.js`): Brief => ({ id, title: `Add ${id}`, goal: `Write ${file}`, owns: [file], must_not_touch: [], done_means: [`${id} is exported`] });
  const plan = (...briefs: Brief[]): FakeRule => ({ match: PLAN, answer: { summary: "The plan.", briefs } });
  const FAILS = ""; // an empty answer is an agent error

  it("never accepts a run whose worker failed, and tells the critic what was asked", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([plan(brief("a"), brief("b")), { match: "## Brief a:", edit: true, write: { "src/a.js": "1\n" } }, { match: "## Brief b:", edit: true, answer: FAILS }, accept]);
    const r = await run(root, loadConfig(root), "Add a and b", { ...HOOKS, kind: "feature" });
    expect(r.briefs.map((b) => b.status)).toEqual(["done", "agent-error"]);
    expect(r.status).toBe("needs-human");
    expect(r.error).toContain("the worker of brief b failed");
    expect(out(root, "log", "-1", "--format=%s", r.branch!).trim()).toBe("WIP: Add a and b");
    expect(cli.history().filter((c) => c.rule === "## Brief b:")).toHaveLength(2); // one more try
    const prompt = cli.history().find((c) => c.rule === REVIEW)!.prompt;
    expect(prompt).toContain("## Request\nAdd a and b");
    expect(prompt).toContain("- b is exported");
    expect(prompt).toContain("Check these closely: the worker of brief b failed");
  });

  it("gives a failed brief its turn in the fix round", async () => {
    const root = makeProject();
    fakeClis();
    script([
      plan(brief("a"), brief("b")),
      { match: FIX, edit: true, write: { "src/b.js": "1\n" }, answer: "done" },
      { match: "## Brief a:", edit: true, write: { "src/a.js": "1\n" } },
      { match: "## Brief b:", edit: true, answer: FAILS },
      reject("(request)", { unless_file: "src/b.js" }),
      accept,
      scribe,
    ]);
    const r = await run(root, loadConfig(root), "Add a and b", { ...HOOKS, kind: "feature" });
    expect(r.status).toBe("accepted");
    expect(r.steps.map((s) => s.step)).toContain("fix 1 b");
  });

  it("reports an error when no worker could do anything", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([{ match: "## Brief fix:", edit: true, answer: FAILS }]);
    const r = await run(root, loadConfig(root), "Fix it", { ...HOOKS, kind: "fix" });
    expect(r).toMatchObject({ status: "error", error: expect.stringContaining("Nothing was done: the worker of brief fix failed") });
    expect(cli.calls()).toEqual(["claude-edit", "claude-edit"]);
  });

  it("joins the finished briefs when the budget runs out", async () => {
    const root = makeProject();
    put(root, ".crew/config.yaml", read(root, ".crew/config.yaml").replace("parallel: 3", "parallel: 1").replace("timeout_min: 60", "timeout_min: 60\n  max_tokens: 400"));
    fakeClis(); // 210 tokens per Claude run: the plan and the first worker use up the budget
    script([plan(brief("a"), brief("b")), { match: "## Brief a:", edit: true, write: { "src/a.js": "1\n" } }]);
    const r = await run(root, loadConfig(root), "Add a and b", { ...HOOKS, kind: "feature" });
    expect(r.status).toBe("budget");
    expect(r.briefs.map((b) => b.status)).toEqual(["done", "skipped"]);
    expect(r.files).toEqual(["src/a.js"]);
  });

  it("puts every file in its place whatever the git config, the encoding or the name", async () => {
    const root = makeProject();
    put(root, "latin1.txt", Buffer.from("caf\xe9 cr\xe8me\n", "latin1"));
    git(root, "add", "-A");
    git(root, "commit", "-qm", "latin1");
    git(root, "config", "diff.noprefix", "true");
    git(root, "config", "commit.gpgsign", "true");
    git(root, "config", "gpg.program", "no-such-gpg"); // signing would fail
    fakeClis();
    script([plan(brief("a", "src/é.js"), brief("b", "latin1.txt")), { match: "## Brief a:", edit: true, write: { "src/é.js": "1\n" } }, { match: "## Brief b:", edit: true, write: { "latin1.txt": "ascii\n" } }, accept]);
    const r = await run(root, loadConfig(root), "Add a and b", { ...HOOKS, kind: "feature" });
    expect(r.error).toBeUndefined();
    expect(r.status).toBe("accepted");
    expect(r.applied).toBe(true);
    expect([...r.files!].sort()).toEqual(["latin1.txt", "src/é.js"]);
    expect(text(root, "latin1.txt")).toBe("ascii\n");
    expect(text(root, "src/é.js")).toBe("1\n");
  });

  it("closes the run together with the failures from before it", async () => {
    const root = makeProject();
    const cli = fakeClis();
    put(root, ".crew/team/failures.jsonl", `${JSON.stringify({ ts: new Date(Date.now() - 3_600_000).toISOString(), harness: "codex", command: "npm run earlier", detection: "exit-code", output_tail: "x" })}\n`);
    script([{ match: "## Brief fix:", edit: true, write: { "fix.js": "ok\n" } }, accept, scribe]);
    const r = await run(root, loadConfig(root), "Fix it", { ...HOOKS, kind: "fix" });
    expect(r.close?.status).toBe("applied");
    expect(cli.history().at(-1)!.prompt).toContain("npm run earlier");
  });

  it("sends a small fix to one worker without a lead, in place", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([route("fix"), { match: "## Brief fix:", edit: true, write: { "fix.js": "ok\n" } }, accept, scribe]);
    const r = await run(root, loadConfig(root), "Fix the typo in fix.js", HOOKS);
    expect(r).toMatchObject({ status: "accepted", kind: "fix" });
    expect(r.plan).toBeUndefined();
    expect(cli.history().map((c) => c.rule)).toEqual([ROUTE, "## Brief fix:", REVIEW]);
    expect(text(root, "fix.js")).toBe("ok\n");
    expect(r.close?.status).toBe("nothing");
  });

  it("leaves accepted work on a branch when the files changed meanwhile, or on request", async () => {
    const root = makeProject();
    fakeClis();
    script([{ match: "## Brief fix:", edit: true, write: { "fix.js": "ok\n" } }, accept, scribe]);
    // The user writes fix.js while the team works on it.
    let lines = 0;
    const onProgress = () => {
      if (++lines === 2) put(root, "fix.js", "the user's own\n");
    };
    const r = await run(root, loadConfig(root), "Fix fix.js", { ...HOOKS, kind: "fix", onProgress });
    expect(r).toMatchObject({ status: "accepted", branch: `crew/${r.id}` });
    expect(r.applied).toBeUndefined();
    expect(r.notes).toContain("Not applied to your files: they changed during the run in the same places.");
    expect(text(root, "fix.js")).toBe("the user's own\n");
    expect(out(root, "show", `${r.branch}:fix.js`)).toBe("ok\n");
    expect(formatRun(r, loadConfig(root))).toContain(`git cherry-pick ${r.branch}`);

    rmSync(join(root, "fix.js"));
    const b = await run(root, loadConfig(root), "Fix fix.js", { ...HOOKS, kind: "fix", branch: true });
    expect(b).toMatchObject({ status: "accepted", branch: `crew/${b.id}` });
    expect(existsSync(join(root, "fix.js"))).toBe(false);
  });

  it("works in local mode, where the team is in no commit, and hands over only the code", async () => {
    const root = tempDir();
    put(root, "package.json", JSON.stringify({ name: "demo", private: true, scripts: { test: "node -e 0" } }));
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "project");
    init(root, { local: true });
    const cfg = loadConfig(root);
    const planned = planAll(root, cfg);
    applyChanges(root, planned, computeChanges(root, planned));
    updateLocalExclude(root, cfg, planned);
    const cli = fakeClis();
    script([plan(brief("a"), brief("b")), { match: "## Brief a:", edit: true, write: { "src/a.js": "1\n" } }, { match: "## Brief b:", edit: true, write: { "src/b.js": "1\n" } }, accept, scribe]);
    const r = await run(root, loadConfig(root), "Add a and b", { ...HOOKS, kind: "feature" });
    expect(r).toMatchObject({ status: "accepted", applied: true });
    expect([...r.files!].sort()).toEqual(["src/a.js", "src/b.js"]);
    expect(r.uncommitted).toBeUndefined();
    // Every worker had the team's files, in its own copy.
    const workers = cli.history().filter((c) => c.rule?.startsWith("## Brief"));
    expect(new Set(workers.map((c) => c.cwd)).size).toBe(2);
    expect(workers.map((c) => c.seen.hooks)).toEqual(["local", "local"]);
    expect(out(root, "status", "--porcelain").trim()).toBe("?? src/");
  });

  it("starts no work when the critic cannot run", async () => {
    const root = makeProject();
    const cli = fakeClis();
    vi.stubEnv("AGENTCREW_CODEX_BIN", "no-such-codex");
    script([route("fix")]);
    const r = await run(root, loadConfig(root), "Fix it", HOOKS);
    expect(r).toMatchObject({ status: "error", error: expect.stringContaining("Codex CLI not found") });
    expect(cli.calls()).toEqual(["claude"]); // the router
  });

  it("gives the fixer the output of a red proof, and hands over a run that changed protected files", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([
      route("fix"),
      { match: FIX, edit: true, write: { "fail.flag.txt": "", ".env": "X=1\n" }, answer: "fixed" },
      { match: "## Brief fix:", edit: true, write: { "fail.flag": "", "a.js": "1\n" }, answer: "done" },
      accept,
      scribe,
    ]);
    const r = await run(root, loadConfig(root), "Fix it", HOOKS);
    const fix = cli.history().find((c) => c.rule === FIX)!.prompt;
    expect(fix).toContain("## Output of the proof commands");
    expect(fix).toContain("exit code 1");
    expect(r.status).toBe("needs-human");
    expect(r.error).toContain("protected files: .env");
  });

  it("lets the critic run commands and puts back the files it changed", async () => {
    const root = makeProject();
    const cli = fakeClis();
    script([
      route("fix"),
      { match: "## Brief fix:", edit: true, write: { "a.js": "1\n", "[id].js": "1\n" }, answer: "done" },
      { ...accept, write: { "a.js": "critic\n", "[id].js": "critic\n", "probe.js": "critic\n" } },
      scribe,
    ]);
    const r = await run(root, loadConfig(root), "Fix it", HOOKS);
    expect(r.status).toBe("accepted");
    expect(cli.history().find((c) => c.rule === REVIEW)!.prompt).toContain("throwaway copy");
    expect([...r.files!].sort()).toEqual(["[id].js", "a.js"]);
    expect(text(root, "a.js")).toBe("1\n");
    expect(text(root, "[id].js")).toBe("1\n");
    expect(existsSync(join(root, "probe.js"))).toBe(false);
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
    put(root, ".crew/config.yaml", read(root, ".crew/config.yaml").replace("fix_rounds: 2", "fix_rounds: 1"));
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
    mkdirSync(join(root, ".crew/evals/golden"), { recursive: true });
    put(root, ".crew/evals/golden/fix.md", "# Fix\n\n## Task\nFix fix.js.\n\n## Checklist\n1. fix.js is fixed\n");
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
