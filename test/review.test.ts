import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close } from "../src/commands/close.js";
import { lessonStats, planRetire, retireLessons } from "../src/commands/lessons.js";
import { formatReview, review } from "../src/commands/review.js";
import { loadConfig, parseConfig } from "../src/core/config.js";
import { extractJson } from "../src/core/headless.js";
import { readLastReject } from "../src/core/state.js";
import { editLessons, parseLessons, readJsonl, type ReviewEntry } from "../src/core/memory.js";
import { createTeamWorktree } from "../src/core/worktree.js";
import { runHook } from "../src/hooks/run.js";
import { diffForReview, statusEntries } from "../src/core/git.js";
import { answer, cleanHarnessEnv, fakeClis, git, makeProject, sync, tempDir } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const NO_HARNESS_ENV = {}; // as if run from a plain terminal

beforeEach(cleanHarnessEnv);
afterEach(() => vi.unstubAllEnvs());

describe("lessons.md editing", () => {
  const base = ["# Team lessons", "", "<!-- - [2020-01-01] not a lesson -->", "", "## Active", "", "## Retired", ""].join("\n");

  it("adds under Active and moves retired lessons to Retired, keeping the rest of the file", () => {
    let md = editLessons(base, { add: [{ date: "2026-12-01", text: "A" }, { date: "2026-12-02", text: "B" }] });
    expect(md).toContain("## Active\n\n- [2026-12-01] A\n- [2026-12-02] B\n\n## Retired");
    md = editLessons(md, { retire: ["a"], add: [{ date: "2026-12-03", text: "C" }] });
    expect(parseLessons(md)).toEqual({
      active: [
        { date: "2026-12-02", text: "B" },
        { date: "2026-12-03", text: "C" },
      ],
      retired: [{ date: "2026-12-01", text: "A" }],
    });
    expect(md).toContain("<!-- - [2020-01-01] not a lesson -->");
  });

  it("creates missing sections", () => {
    const md = editLessons("# Lessons\n", { add: [{ text: "X" }] });
    expect(parseLessons(md).active).toEqual([{ date: undefined, text: "X" }]);
  });
});

describe("extractJson", () => {
  it.each([
    ['{"a":1}', { a: 1 }],
    ['Here you go:\n```json\n{"a":1}\n```', { a: 1 }],
    ['Verdict below.\n{"a": {"b": 2}}\nThanks', { a: { b: 2 } }],
  ])("%s", (text, expected) => expect(extractJson(text)).toEqual(expected));
});

describe("the change to review", () => {
  it("includes new files whose name git would escape", () => {
    const root = makeProject();
    writeFileSync(join(root, "été.js"), "content of the new file\n");
    const d = diffForReview(root, { maxBytes: 100_000 });
    expect(d.files).toEqual(["été.js"]);
    expect(d.text).toContain("+content of the new file");
  });

  it("starts where the branch forked, not at the tip of a base that moved on", () => {
    const root = makeProject();
    git(root, "branch", "base");
    writeFileSync(join(root, "feature.js"), "1\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "feature");
    git(root, "checkout", "-q", "-b", "feature", "HEAD");
    git(root, "checkout", "-q", "base");
    writeFileSync(join(root, "other.js"), "something else entirely\n");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "someone else's work");
    git(root, "checkout", "-q", "feature");
    expect(diffForReview(root, { base: "base", maxBytes: 100_000 })).toMatchObject({ base: "base", files: ["feature.js"] });
  });

  it("reads renames and odd names from git status", () => {
    const root = makeProject();
    git(root, "mv", "package.json", "my package é.json");
    expect(statusEntries(root)).toEqual([{ code: "R ", paths: ["my package é.json", "package.json"] }]);
  });
});

describe("agentcrew review", { timeout: 60_000 }, () => {
  it("has nothing to review on a clean tree", async () => {
    const root = makeProject();
    const r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(r.verdict).toBe("NOTHING");
  });

  it("rejects on a red proof without calling a model", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "fail.flag"), "");
    const r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(r).toMatchObject({ verdict: "REJECT", source: "proof" });
    expect(r.summary).toContain("npm test");
    expect(cli.calls()).toEqual([]);
    expect(readJsonl<ReviewEntry>(join(root, "team/reviews.jsonl"))[0]).toMatchObject({ verdict: "REJECT", source: "proof" });
  });

  it("asks Codex when the lead is Claude Code, and records the verdict and lesson", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "team/lessons.md"), "## Active\n- [2026-11-01] Validate inputs at the boundary\n- [2026-11-02] Keep functions small\n## Retired\n");
    writeFileSync(join(root, "sum.js"), "export const sum = (a, b) => a - b;\n");
    answer({
      verdict: "REJECT",
      summary: "sum subtracts.",
      issues: [{ file: "sum.js", line: 1, problem: "uses -", fix: "a + b" }],
      lesson: "Test arithmetic helpers with a non-symmetric case",
      lessons_relevant: [1, 7],
    });
    const r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(r).toMatchObject({ verdict: "REJECT", source: "model", reviewer: "codex", lesson: "Test arithmetic helpers with a non-symmetric case" });
    expect(r.issues).toHaveLength(1);

    const call = cli.call("codex");
    expect(call.nested).toBe("1");
    expect(call.args).toEqual(expect.arrayContaining(["exec", "-s", "read-only", "--output-schema", "-o", "--ephemeral", "-"]));
    expect(JSON.parse(read(cli.log, "codex-schema.json"))).toMatchObject({ required: ["verdict", "summary", "issues", "lesson", "lessons_relevant"] });
    const prompt = cli.prompt("codex");
    expect(prompt).toContain("You are the critic");
    expect(prompt).toContain("+export const sum = (a, b) => a - b;");
    expect(prompt).toContain("1. Validate inputs at the boundary");
    expect(prompt).toContain("they pass (`npm test`)");

    const [entry] = readJsonl<ReviewEntry>(join(root, "team/reviews.jsonl"));
    expect(entry).toMatchObject({ reviewer: "codex", verdict: "REJECT", issues: 1, lessons_relevant: ["Validate inputs at the boundary"] });
  });

  it("gives the reviewer the request to check the change against", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "a.txt"), "x\n");
    answer({ verdict: "ACCEPT", summary: "fine", issues: [], lesson: null, lessons_relevant: [] });
    await review(root, loadConfig(root), { env: NO_HARNESS_ENV, request: "Add a.txt and b.txt" });
    expect(cli.prompt("codex")).toContain("## Request\nAdd a.txt and b.txt");
    await review(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(cli.prompt("codex")).toContain("The request behind this change was not given");
  });

  it("reminds the reviewer of its last REJECT of the same change, until it accepts", async () => {
    const root = makeProject();
    const cli = fakeClis();
    const cfg = loadConfig(root);
    writeFileSync(join(root, "a.js"), "1\n");
    const issue = { file: "a.js", line: 1, problem: "No test.", fix: "a test for a.js" };
    const verdict = (v: string) => answer({ verdict: v, summary: "First summary", issues: v === "REJECT" ? [issue] : [], lesson: null, lessons_relevant: [] });
    const again = async () => {
      await review(root, cfg, { env: NO_HARNESS_ENV });
      return cli.prompt("codex").includes("Your previous review: REJECT");
    };
    verdict("REJECT");
    expect(await again()).toBe(false);
    verdict("ACCEPT");
    expect(await again()).toBe(true);
    expect(cli.prompt("codex")).toContain("1. a.js:1 — No test. Expected: a test for a.js");
    expect(readLastReject(root, "any")).toBeUndefined();
    verdict("REJECT");
    expect(await again()).toBe(false); // accepted meanwhile
    git(root, "add", "-A");
    git(root, "commit", "-qm", "a");
    writeFileSync(join(root, "b.js"), "1\n");
    expect(await again()).toBe(false); // another change
  });

  it("counts the fix rounds and says when to stop", async () => {
    const root = makeProject();
    fakeClis();
    const cfg = loadConfig(root); // 2 fix rounds
    writeFileSync(join(root, "a.js"), "1\n");
    answer({ verdict: "REJECT", summary: "s", issues: [], lesson: null, lessons_relevant: [] });
    const last = async () => formatReview(await review(root, cfg, { env: NO_HARNESS_ENV }), cfg, (h) => h);
    expect(await last()).toContain("fix round 1 of 2");
    expect(await last()).toContain("fix round 2 of 2");
    expect(await last()).toContain("STOP: still rejected after 2 fix round(s)");
    expect(await last()).toContain("fix round 1 of 2"); // the human said to go on
  });

  it("asks Claude Code from a Codex session, read-only tools", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "a.txt"), "x\n");
    answer({ verdict: "ACCEPT", summary: "fine", issues: [], lesson: null, lessons_relevant: [] });
    const r = await review(root, loadConfig(root), { env: { CODEX_THREAD_ID: "t1" } });
    expect(r).toMatchObject({ verdict: "ACCEPT", reviewer: "claude-code", model: "opus" });
    expect(cli.call("claude").args).toEqual(expect.arrayContaining(["-p", "--output-format", "json", "--tools", "Read,Grep,Glob", "--model", "opus", "--effort", "high"]));
    expect(readJsonl<ReviewEntry>(join(root, "team/reviews.jsonl"))[0]).toMatchObject({ requested_from: "codex", verdict: "ACCEPT" });
  });

  it("asks again once when the answer is malformed", async () => {
    const root = makeProject();
    const cli = fakeClis();
    writeFileSync(join(root, "a.js"), "1\n");
    vi.stubEnv("FAKE_ANSWER", "I think it is fine.");
    const r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(r).toMatchObject({ verdict: "ERROR", usage: { tokens_out: 200 } }); // both tries are counted
    expect(cli.calls()).toEqual(["codex", "codex"]);
  });

  it("reviews a project in a subfolder of its repository", () => {
    const repo = tempDir();
    const root = join(repo, "packages/app");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "a.js"), "1\n");
    git(repo, "init", "-q");
    git(repo, "add", "-A");
    git(repo, "commit", "-qm", "init");
    writeFileSync(join(root, "a.js"), "2\n");
    writeFileSync(join(repo, "elsewhere.js"), "1\n");
    expect(statusEntries(root)).toEqual([{ code: " M", paths: ["a.js"] }]);
    expect(diffForReview(root, { maxBytes: 100_000 }).files).toEqual(["a.js"]);
    writeFileSync(join(root, "crew.config.yaml"), "version: 1\n");
    expect(() => createTeamWorktree(root, loadConfig(root), { hooksCommand: "x", purpose: "run" })).toThrow("root of the repository");
  });

  it("reports an error, never a verdict, when the reviewer CLI fails or is missing", async () => {
    const root = makeProject();
    fakeClis();
    writeFileSync(join(root, "a.txt"), "x\n");
    vi.stubEnv("FAKE_EXIT", "3");
    let r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV, skipProof: true });
    expect(r.verdict).toBe("ERROR");
    expect(r.error).toContain("not logged in");

    vi.stubEnv("AGENTCREW_CODEX_BIN", join(tempDir(), "nope"));
    r = await review(root, loadConfig(root), { env: NO_HARNESS_ENV, skipProof: true });
    expect(r.verdict).toBe("ERROR");
    expect(r.error).toMatch(/Codex CLI not found.*AGENTCREW_CODEX_BIN/s);
    expect(existsSync(join(root, "team/reviews.jsonl")) ? read(root, "team/reviews.jsonl") : "").toBe("");
  });
});

describe("generated critic", () => {
  it("delegates to agentcrew review on the other provider in each harness", () => {
    const root = makeProject();
    expect(read(root, ".claude/agents/critic.md")).toContain("npx --no-install agentcrew review --via codex");
    const toml = parseToml(read(root, ".codex/agents/critic.toml")) as { developer_instructions: string };
    expect(toml.developer_instructions).toContain("review --via claude-code");
    expect(read(root, "AGENTS.md")).toContain("runs `npx --no-install agentcrew review` on the other provider");
  });

  it("keeps the full critic prompt when there is no other provider", () => {
    const root = makeProject();
    const cfgPath = join(root, "crew.config.yaml");
    writeFileSync(cfgPath, read(root, "crew.config.yaml").replace(/^harnesses:.*$/m, "harnesses: [codex]").replace(/^lead_harness:.*$/m, "lead_harness: codex"));
    sync(root);
    const toml = parseToml(read(root, ".codex/agents/critic.toml")) as { developer_instructions: string };
    expect(toml.developer_instructions).toContain("You are the critic. You did not write this code");
  });
});

describe("hooks inside a CLI started by agentcrew", () => {
  it("skip everything but the guardrails", async () => {
    const root = makeProject();
    writeFileSync(join(root, "team/lessons.md"), "## Active\n- [2026-11-01] L1\n");
    vi.stubEnv("AGENTCREW_NESTED", "1");
    const start = await runHook("session-start", "claude-code", JSON.stringify({ cwd: root }), { cwd: root });
    expect(start.stdout).toBe("");
    const pre = await runHook("pre-tool", "claude-code", JSON.stringify({ cwd: root, tool_name: "Write", tool_input: { file_path: join(root, "evals/x.md") } }), { cwd: root });
    expect(pre.stdout).toContain('"deny"');
  });
});

describe("agentcrew close", { timeout: 60_000 }, () => {
  it("does nothing without new failures or reviewer lessons", async () => {
    const root = makeProject();
    const cli = fakeClis();
    const r = await close(root, loadConfig(root), { env: NO_HARNESS_ENV });
    expect(r.status).toBe("nothing");
    expect(cli.calls()).toEqual([]);
  });

  it("turns failures and reviewer lessons into lessons, within the limits", async () => {
    const root = makeProject();
    const cli = fakeClis();
    const ts = new Date().toISOString();
    writeFileSync(join(root, "team/lessons.md"), "# Team lessons\n\n## Active\n\n- [2026-11-01] Old wording\n- [2026-11-02] Keep\n\n## Retired\n");
    writeFileSync(join(root, "team/failures.jsonl"), `${JSON.stringify({ ts, harness: "codex", command: "npm run nope", detection: "output-pattern: npm error", output_tail: "npm error Missing script" })}\n`);
    writeFileSync(
      join(root, "team/reviews.jsonl"),
      `${JSON.stringify({ ts, reviewer: "codex", verdict: "REJECT", source: "model", summary: "s", issues: 1, lesson: "Run npm run to list scripts first", lessons_relevant: [] })}\n`,
    );
    answer({ add: ["Check package.json scripts before running one", "keep", "New wording", "N3", "N4", "N5", "N6"], retire: [1, 9], notes: "sharpened one" });
    const cfg = loadConfig(root);
    const r = await close(root, cfg, { env: NO_HARNESS_ENV });
    expect(r).toMatchObject({ status: "applied", scribe: "claude-code", inputs: { failures: 1, reviewLessons: 1 } });
    expect(r.added).toEqual(["Check package.json scripts before running one", "New wording", "N3", "N4", "N5"]); // "keep" is a duplicate; max 5
    expect(r.retired).toEqual(["Old wording"]);
    expect(cli.call("claude").args).toEqual(expect.arrayContaining(["--tools", "", "--model", "haiku"]));
    expect(cli.prompt("claude")).toContain("LESSON: Run npm run to list scripts first");
    expect(cli.prompt("claude")).toContain("`npm run nope`");

    const lessons = parseLessons(read(root, "team/lessons.md"));
    expect(lessons.active.map((l) => l.text)).toEqual(["Keep", ...r.added]);
    expect(lessons.retired.map((l) => l.text)).toEqual(["Old wording"]);
    expect(read(root, "team/changelog.md")).toMatch(/close \(scribe on claude-code\): \+5 lesson\(s\), retired 1\. sharpened one/);

    // The same inputs are not processed twice.
    expect((await close(root, cfg, { env: NO_HARNESS_ENV })).status).toBe("nothing");

    // But they count as repeats next time.
    const later = new Date(Date.now() + 86_400_000);
    writeFileSync(join(root, "team/failures.jsonl"), `${read(root, "team/failures.jsonl")}${JSON.stringify({ ts: later.toISOString(), harness: "codex", command: "npm run new", detection: "exit-code", output_tail: "x" })}\n`);
    await close(root, cfg, { env: NO_HARNESS_ENV, now: new Date(later.getTime() + 1000) });
    const [fresh, earlier] = cli.prompt("claude").split("## Earlier entries");
    expect(fresh).toContain("npm run new");
    expect(fresh).not.toContain("npm run nope");
    expect(earlier).toContain("npm run nope");
    expect(earlier).toContain("LESSON: Run npm run to list scripts first");
  });
});

describe("agentcrew close --since", { timeout: 60_000 }, () => {
  it("leaves the entries it skipped to the next close", async () => {
    const root = makeProject();
    fakeClis();
    const ts = new Date(Date.now() - 3_600_000).toISOString();
    writeFileSync(join(root, "team/failures.jsonl"), `${JSON.stringify({ ts, harness: "codex", command: "npm run nope", detection: "exit-code", output_tail: "x" })}\n`);
    const cfg = loadConfig(root);
    expect((await close(root, cfg, { env: NO_HARNESS_ENV, since: new Date(Date.now() - 60_000).toISOString() })).status).toBe("nothing");
    expect((await close(root, cfg, { env: NO_HARNESS_ENV, dryRun: true })).inputs.failures).toBe(1);
  });
});

describe("agentcrew lessons retire", () => {
  it("retires lessons no review found relevant for N days, then enforces the cap", () => {
    const root = makeProject();
    writeFileSync(
      join(root, "team/lessons.md"),
      "## Active\n- [2026-01-01] Stale\n- [2026-01-01] Old but cited\n- [2026-11-20] Recent\n- Undated\n## Retired\n",
    );
    writeFileSync(join(root, "team/reviews.jsonl"), `${JSON.stringify({ ts: "2026-11-25T10:00:00Z", verdict: "ACCEPT", lessons_relevant: ["old but cited"] })}\n`);
    const cfg = parseConfig({ version: 1, memory: { retire_after_days: 30, max_active_lessons: 2 } });
    const today = new Date("2026-12-02T00:00:00Z");
    const plan = planRetire(lessonStats(root, cfg), cfg, today);
    expect(plan.stale.map((l) => l.text)).toEqual(["Stale"]);
    expect(plan.overCap.map((l) => l.text)).toEqual(["Undated"]);
    expect(retireLessons(root, cfg, plan, today)).toBe(2);
    expect(parseLessons(read(root, "team/lessons.md")).active.map((l) => l.text)).toEqual(["Old but cited", "Recent"]);
    expect(read(root, "team/changelog.md")).toContain("lessons retire: retired 2");
  });
});

