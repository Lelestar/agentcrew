import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ConfigError, parseConfig, resolveRoleHarness } from "../src/core/config.js";
import { matchesGlob } from "../src/core/glob.js";
import { parseLessons, recentLessons } from "../src/core/memory.js";
import { resolveProofCommand, runProofs } from "../src/core/proof.js";
import { renderTemplate } from "../src/core/roles.js";
import { tempDir, put } from "./helpers.js";

describe("config", () => {
  it("fills every default from a minimal file", () => {
    const cfg = parseConfig({ version: 1 });
    expect(cfg.harnesses).toEqual(["claude-code", "codex"]);
    expect(Object.keys(cfg.roles)).toEqual(["router", "lead", "worker", "critic", "scribe", "grader"]);
    expect(cfg.run).toMatchObject({ timeout_min: 60, max_briefs: 5, close: true, branch_prefix: "crew/" });
    expect(cfg.hooks.verify_before_stop).toMatchObject({ enabled: true, max_attempts: 3, timeout_s: 300 });
    expect(cfg.memory.dir).toBe(".crew/team");
    expect(cfg.guardrails.protected_paths).toContain(".crew/evals/**");
  });

  it("applies nested defaults when a section is partially given", () => {
    const cfg = parseConfig({ version: 1, hooks: { verify_before_stop: { max_attempts: 5 } } });
    expect(cfg.hooks.verify_before_stop).toMatchObject({ max_attempts: 5, timeout_s: 300, enabled: true });
    expect(cfg.hooks.inject_lessons.max).toBe(12);
  });

  it("rejects unknown model aliases, unknown keys and a lead harness that is not enabled", () => {
    expect(() => parseConfig({ version: 1, roles: { x: { model: "nope" } } })).toThrow(/unknown model alias 'nope'/);
    expect(() => parseConfig({ version: 1, typo: true })).toThrow(ConfigError);
    expect(() => parseConfig({ version: 1, harnesses: ["codex"], lead_harness: "claude-code" })).toThrow(/lead_harness/);
  });

  it("resolves 'other' to a different provider than the current one", () => {
    const cfg = parseConfig({ version: 1 });
    const critic = cfg.roles.critic!;
    expect(resolveRoleHarness(critic, cfg, "claude-code")).toBe("codex");
    expect(resolveRoleHarness(critic, cfg, "codex")).toBe("claude-code");
    const solo = parseConfig({ version: 1, harnesses: ["codex"], lead_harness: "codex" });
    expect(resolveRoleHarness(solo.roles.critic!, solo, "codex")).toBe("codex");
  });
});

describe("harness binaries", () => {
  it("uses the env var, then crew.config binaries, then PATH", async () => {
    const { resolveBinary, ADAPTERS } = await import("../src/adapters/index.js");
    const cfg = parseConfig({ version: 1, binaries: { codex: "/opt/codex/bin/codex" } });
    expect(resolveBinary(ADAPTERS.codex, cfg, { AGENTCREW_CODEX_BIN: "C:/tools/codex.exe" })).toEqual({ command: "C:/tools/codex.exe", source: "AGENTCREW_CODEX_BIN" });
    expect(resolveBinary(ADAPTERS.codex, cfg, {})).toEqual({ command: "/opt/codex/bin/codex", source: "binaries.codex" });
    expect(resolveBinary(ADAPTERS["claude-code"], cfg, {})).toEqual({ command: "claude", source: "PATH" });
  });
});

describe("glob", () => {
  it.each([
    ["evals/golden/a.md", "evals/**", true],
    ["evals", "evals/**", true],
    ["src/evals/a.md", "evals/**", false],
    [".env", ".env*", true],
    ["app/.env.local", ".env*", true],
    [".crew/team/scoreboard.md", ".crew/team/scoreboard.md", true],
    [".crew/team/lessons.md", ".crew/team/scoreboard.md", false],
    ["src/a/b/c.test.ts", "src/**/*.test.ts", true],
    ["src/c.test.ts", "src/**/*.test.ts", true],
    ["src/a/b.tsx", "src/**/*.{ts,tsx}", true],
    ["src/a/b.css", "src/**/*.{ts,tsx}", false],
    ["app/[id]/page.tsx", "app/[id]/*.tsx", true],
    ["app/i/page.tsx", "app/[id]/*.tsx", false],
  ])("%s vs %s → %s", (path, pattern, expected) => {
    expect(matchesGlob(path, pattern)).toBe(expected);
  });
});

describe("lessons", () => {
  const md = [
    "# Team lessons",
    "<!-- - [2020-01-01] not a lesson -->",
    "## Active",
    "- [2026-11-02] B",
    "- [2026-10-01] A",
    "- undated C",
    "## Retired",
    "- [2025-01-01] old",
  ].join("\r\n");

  it("parses active and retired sections, ignoring comments", () => {
    const l = parseLessons(md);
    expect(l.active.map((x) => x.text)).toEqual(["B", "A", "undated C"]);
    expect(l.retired).toEqual([{ date: "2025-01-01", text: "old" }]);
  });

  it("returns the most recent lessons, oldest first", () => {
    expect(recentLessons(parseLessons(md), 2).map((x) => x.text)).toEqual(["A", "B"]);
  });
});

describe("proof", () => {
  it("picks the per-OS variant", () => {
    const cmd = { run: "./gradlew test", windows: "gradlew.bat test" };
    expect(resolveProofCommand(cmd, "windows")).toBe("gradlew.bat test");
    expect(resolveProofCommand(cmd, "linux")).toBe("./gradlew test");
  });

  it("runs commands in order and stops at the first failure", async () => {
    const r = await runProofs(['node -e "console.log(1)"', 'node -e "console.error(\'boom\'); process.exit(3)"', 'node -e "1"'], {
      cwd: tempDir(),
      budgetMs: 30_000,
      tailLines: 5,
    });
    expect(r.map((x) => [x.ok, x.code, x.skipped])).toEqual([
      [true, 0, false],
      [false, 3, false],
      [false, null, true],
    ]);
    expect(r[1]!.tail).toContain("boom");
  });

  it("does not wait for a program the command left in the background", async () => {
    const cwd = tempDir();
    const child = "require('child_process').spawn(process.execPath,['-e','setTimeout(()=>{},9000)'],{stdio:'inherit'}).unref();process.exit(0)";
    put(cwd, "bg.js", child);
    const started = Date.now();
    const [r] = await runProofs(["node bg.js"], { cwd, budgetMs: 20_000, tailLines: 5 });
    expect(r).toMatchObject({ ok: true, timedOut: false });
    expect(Date.now() - started).toBeLessThan(7000);
    await new Promise((z) => setTimeout(z, process.platform === "win32" ? 8000 : 0)); // Windows cannot delete its folder before
  });

  it("kills commands that exceed the budget", async () => {
    const r = await runProofs(['node -e "setTimeout(() => {}, 20000)"'], { cwd: tempDir(), budgetMs: 1_000, tailLines: 5 });
    expect(r[0]).toMatchObject({ ok: false, timedOut: true });
  }, 15_000);
});

describe("templates", () => {
  it("renders placeholders from the config", () => {
    const cfg = parseConfig({ version: 1, proof: ["npm test", { run: "make lint" }] });
    expect(renderTemplate("proof: {{proof}}, rounds: {{ fix_rounds }}, keep {{unknown}}", cfg)).toBe(
      "proof: `npm test`, `make lint`, rounds: 2, keep {{unknown}}",
    );
  });
});
