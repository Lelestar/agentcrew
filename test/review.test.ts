import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseToml } from "smol-toml";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { close } from "../src/commands/close.js";
import { lessonStats, planRetire, retireLessons } from "../src/commands/lessons.js";
import { review } from "../src/commands/review.js";
import { loadConfig, parseConfig } from "../src/core/config.js";
import { extractJson } from "../src/core/headless.js";
import { editLessons, parseLessons, readJsonl, type ReviewEntry } from "../src/core/memory.js";
import { runHook } from "../src/hooks/run.js";
import { makeProject, sync, tempDir } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const win = process.platform === "win32";
const NO_HARNESS_ENV = {}; // as if run from a plain terminal

/** Fake `claude` and `codex` executables (a .cmd shim on Windows, like npm installs) that answer with $FAKE_ANSWER. */
function fakeClis(): { log: string; calls: () => string[]; call: (k: string) => { args: string[]; nested: string | null }; prompt: (k: string) => string } {
  const dir = tempDir();
  const log = tempDir();
  const script = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
  for (const name of ["claude", "codex"]) {
    const bin = join(dir, win ? `${name}.cmd` : name);
    writeFileSync(bin, win ? `@node "${script}" %*\r\n` : `#!/bin/sh\nexec node "${script}" "$@"\n`);
    if (!win) chmodSync(bin, 0o755);
    vi.stubEnv(name === "claude" ? "AGENTCREW_CLAUDE_BIN" : "AGENTCREW_CODEX_BIN", bin);
  }
  vi.stubEnv("FAKE_LOG_DIR", log);
  return {
    log,
    calls: () => (existsSync(join(log, "calls.txt")) ? read(log, "calls.txt").trim().split("\n").filter(Boolean) : []),
    call: (k) => JSON.parse(read(log, `${k}-call.json`)) as { args: string[]; nested: string | null },
    prompt: (k) => read(log, `${k}-prompt.txt`),
  };
}

const answer = (a: object) => vi.stubEnv("FAKE_ANSWER", JSON.stringify(a));

beforeEach(() => {
  // Tests may run inside Claude Code or Codex: never let the real session leak into the reviewer choice or hooks.
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AGENTCREW_NESTED", "FAKE_EXIT"]) vi.stubEnv(k, undefined);
});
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

describe("agentcrew review", () => {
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

describe("agentcrew close", () => {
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

