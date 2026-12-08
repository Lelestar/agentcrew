import { execSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { humanCorrections, lessonChurn } from "../src/commands/eval.js";
import { init } from "../src/commands/init.js";
import { learnApply, learnBrief } from "../src/commands/learn.js";
import { revert } from "../src/commands/revert.js";
import { checkProofs } from "../src/commands/doctor.js";
import { loadConfig, parseConfig } from "../src/core/config.js";
import { parseLessons } from "../src/core/memory.js";
import { DEFAULTS_DIR, splitFrontmatter } from "../src/core/roles.js";
import { hookCommand, LAUNCHER, windowsHookCommand } from "../src/generate/common.js";
import { applyChanges, computeChanges, planAll, updateLocalExclude } from "../src/generate/sync.js";
import { runHook } from "../src/hooks/run.js";
import { git, makeProject, put, sync, tempDir } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const hook = (root: string, name: string, harness: string, input: Record<string, unknown> = {}) =>
  runHook(name, harness, JSON.stringify({ session_id: "s1", cwd: root, ...input }), { cwd: root });

describe("init + sync", () => {
  it("scaffolds a valid config with detected proof commands, and never overwrites", () => {
    const root = tempDir();
    put(root, "package.json", JSON.stringify({ scripts: { test: "vitest", lint: "eslint ." } }));
    const r = init(root);
    expect(r.proof).toEqual(["npm run lint", "npm test"]);
    expect(loadConfig(root).proof).toEqual(["npm run lint", "npm test"]);
    expect(read(root, ".gitignore")).toContain(".crew/.state/\n.claude/worktrees/");
    expect(r.created).toEqual([".crew/config.yaml", ".gitignore (entries)"]); // roles, skills and memory come later
    put(root, ".crew/config.yaml", "version: 1\n");
    expect(init(root).skipped).toEqual([".crew/config.yaml"]);
    expect(read(root, ".crew/config.yaml")).toBe("version: 1\n");
  });

  it("keeps everything out of git in local mode, and leaves the project's own files alone", () => {
    const root = tempDir();
    put(root, "package.json", JSON.stringify({ scripts: { test: "node -e 0" } }));
    put(root, "AGENTS.md", "# Our rules\nUse tabs.\n");
    put(root, ".claude/CLAUDE.md", "Ours.\n");
    put(root, ".claude/settings.json", '{"permissions":{"allow":["Bash(npm test)"]}}\n');
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "project");

    init(root, { local: true });
    const cfg = loadConfig(root);
    expect(cfg.local).toBe(true);
    const planned = planAll(root, cfg);
    applyChanges(root, planned, computeChanges(root, planned));
    expect(updateLocalExclude(root, cfg, planned)).toEqual([]);

    // Nothing to commit, and the project's files are as they were.
    expect(execSync("git status --porcelain", { cwd: root, encoding: "utf8" })).toBe("");
    expect(existsSync(join(root, ".gitignore"))).toBe(false);
    expect(read(root, "AGENTS.md")).toBe("# Our rules\nUse tabs.\n");
    expect(read(root, ".claude/CLAUDE.md")).toBe("Ours.\n");
    expect(read(root, ".claude/settings.json")).toBe('{"permissions":{"allow":["Bash(npm test)"]}}\n');
    // Codex reads the override, a copy of AGENTS.md with the contract; Claude Code imports it from CLAUDE.local.md.
    expect(read(root, "AGENTS.override.md")).toContain("### Lead (main session");
    expect(read(root, "AGENTS.override.md")).toContain("Use tabs.");
    expect(read(root, "CLAUDE.local.md")).toContain("@AGENTS.override.md");
    expect(Object.keys(JSON.parse(read(root, ".claude/settings.local.json")).hooks)).toContain("Stop");

    // Back to a shared team: the list leaves .git/info/exclude.
    put(root, ".crew/config.yaml", read(root, ".crew/config.yaml").replace(/^local: true.*\n/m, ""));
    updateLocalExclude(root, loadConfig(root), planned);
    expect(read(root, ".git/info/exclude")).not.toContain("agentcrew");
  });

  it("moves a project of agentcrew 0.12 into .crew/, and drops the copies nobody edited", () => {
    const root = tempDir();
    put(
      root,
      "crew.config.yaml",
      '# yaml-language-server: $schema=./node_modules/agentcrew/schema.json\nversion: 1\nmemory:\n  dir: team\n  max_new_per_run: 5\nguardrails:\n  protected_paths: ["evals/**", "team/scoreboard.md", "team/runs/**", "team/proposals/**", ".env*"]\n',
    );
    put(root, ".crew/roles/critic.md", readFileSync(join(DEFAULTS_DIR, "roles/critic.md"), "utf8"));
    put(root, ".crew/roles/worker.md", "My own worker.\n");
    put(root, "team/lessons.md", "# Team lessons\n\n<!-- Written by the scribe. One lesson per line: \"- [YYYY-MM-DD] rule\". The newest are injected at session start. -->\n\n## Active\n\n## Retired\n");
    put(root, "team/changelog.md", "# Team changelog\n- 2026-12-01 human: +1 lesson(s)\n");
    put(root, "team/failures.jsonl", "");
    put(root, "evals/golden/task.md", "# Task\n");
    put(root, "CLAUDE.md", "<!-- agentcrew:begin -->\n@AGENTS.md\n<!-- agentcrew:end -->\n\nMy notes.\n");

    const r = init(root);
    expect(r.moved).toEqual(["team → .crew/team", "evals/golden → .crew/evals/golden", "crew.config.yaml → .crew/config.yaml"]);
    expect(r.removed.sort()).toEqual([".crew/roles/critic.md", ".crew/team/failures.jsonl", ".crew/team/lessons.md", "CLAUDE.md (agentcrew's import, now in .claude/CLAUDE.md)"]);
    const cfg = loadConfig(root);
    expect(cfg.memory).toMatchObject({ dir: ".crew/team", max_new_per_run: 5 });
    expect(cfg.guardrails.protected_paths).toContain(".crew/evals/**");
    expect(read(root, ".crew/config.yaml")).toContain("$schema=../node_modules/");
    for (const f of ["crew.config.yaml", "team", "evals", ".crew/roles/critic.md"]) expect(existsSync(join(root, f))).toBe(false);
    expect(read(root, ".crew/roles/worker.md")).toBe("My own worker.\n");
    expect(read(root, ".crew/team/changelog.md")).toContain("human: +1 lesson(s)");
    expect(read(root, ".crew/evals/golden/task.md")).toBe("# Task\n");
    expect(read(root, "CLAUDE.md")).toBe("My notes.\n");
    expect(init(root).moved).toEqual([]);
  });

  it("produces an empty but valid proof list when nothing is detected", () => {
    const root = tempDir();
    init(root);
    expect(loadConfig(root).proof).toEqual([]);
  });

  it("generates native files for both harnesses", () => {
    const root = makeProject();
    const worker = splitFrontmatter(read(root, ".claude/agents/worker.md"));
    expect(worker.data).toMatchObject({ name: "worker", model: "sonnet", effort: "medium", isolation: "worktree" });
    expect(worker.body).toContain("`npm test`");
    const critic = splitFrontmatter(read(root, ".claude/agents/critic.md"));
    expect(critic.data.tools).toBe("Read, Grep, Glob, Bash, PowerShell");
    expect(existsSync(join(root, ".claude/agents/lead.md"))).toBe(false); // lead = main session
    expect(read(root, "AGENTS.md")).toContain("### Lead (main session");
    expect(read(root, ".claude/CLAUDE.md")).toMatch(/^<!-- agentcrew:begin -->\n@\.\.\/AGENTS\.md\n/);
    expect(existsSync(join(root, "CLAUDE.md"))).toBe(false);

    const toml = parseToml(read(root, ".codex/agents/scribe.toml")) as Record<string, string>;
    expect(toml.name).toBe("scribe");
    expect(toml.developer_instructions).toContain(".crew/team/");
    expect(read(root, ".agents/skills/learn/SKILL.md")).toBe(read(root, ".claude/skills/learn/SKILL.md"));
    expect(read(root, ".claude/skills/learn/SKILL.md")).toContain("Run `npx --no-install agentcrew learn`");
    expect(read(root, ".agents/skills/team/SKILL.md")).toContain("run --file .crew/.state/team-task.md` from the project root. It runs the router");
    expect(read(root, ".claude/skills/team/SKILL.md")).toContain("up to 60 minutes");
    expect(read(root, "AGENTS.md")).toContain("`/team <task>` (`$team` in Codex)");

    const settings = JSON.parse(read(root, ".claude/settings.json"));
    expect(Object.keys(settings.hooks)).toEqual(["SessionStart", "PreToolUse", "PostToolUseFailure", "Stop"]);
    const codexHooks = JSON.parse(read(root, ".codex/hooks.json"));
    expect(Object.keys(codexHooks.hooks)).toEqual(["SessionStart", "PreToolUse", "PostToolUse", "Stop"]);
    expect(codexHooks.hooks.Stop[0].hooks[0].command).toBe(`node -e "${LAUNCHER}" agentcrew hook stop --harness codex`);
    expect(codexHooks.hooks.Stop[0].hooks[0].commandWindows).toBeUndefined();
    // Codex runs hooks in PowerShell on Windows, where npx.ps1 is blocked by the default execution policy.
    const cfg = parseConfig({ version: 1, hooks: { command: "npx agentcrew" } });
    expect(hookCommand(cfg, "stop", "codex")).toBe("npx agentcrew hook stop --harness codex");
    expect(windowsHookCommand(cfg, "stop", "codex")).toBe("npx.cmd agentcrew hook stop --harness codex");
  });

  it("starts the project's agentcrew from any subfolder, through the shell", () => {
    const root = makeProject();
    const pkg = join(root, "node_modules/agentcrew");
    mkdirSync(join(pkg, "dist"), { recursive: true });
    mkdirSync(join(root, "src/deep"), { recursive: true });
    put(pkg, "package.json", '{"type":"module"}');
    put(pkg, "dist/cli.js", "process.stdin.on('data', (d) => console.log(process.argv.slice(2).join(' '), String(d)));\n");
    const command = hookCommand(loadConfig(root), "pre-tool", "codex");
    const run = (shell: string | boolean) => execSync(command, { cwd: join(root, "src/deep"), input: "{}", encoding: "utf8", ...(shell === true ? {} : { shell: shell as string }) }).trim();
    expect(run(true)).toBe("hook pre-tool --harness codex {}");
    if (process.platform === "win32") expect(run("powershell.exe")).toBe("hook pre-tool --harness codex {}");
  });

  it("runs the proofs once for doctor --proof", async () => {
    const root = makeProject();
    const cfg = parseConfig({ version: 1, proof: ["node -e 0", "node -e process.exit(3)", "node -e 0"] });
    expect((await checkProofs(root, cfg)).map((c) => c.status)).toEqual(["ok", "fail", "warn"]);
  });

  it("is idempotent and keeps user content in merged files", () => {
    const root = makeProject();
    put(root, "AGENTS.md", `# My project\n\nKeep me.\n\n${read(root, "AGENTS.md")}`);
    const settings = JSON.parse(read(root, ".claude/settings.json"));
    settings.permissions = { allow: ["Bash(npm test)"] };
    settings.hooks.Stop.push({ hooks: [{ type: "command", command: "./mine.sh" }] });
    put(root, ".claude/settings.json", JSON.stringify(settings));
    sync(root);
    expect(sync(root)).toEqual([]);
    expect(read(root, "AGENTS.md")).toContain("Keep me.");
    const after = JSON.parse(read(root, ".claude/settings.json"));
    expect(after.permissions).toEqual({ allow: ["Bash(npm test)"] });
    expect(after.hooks.Stop.flatMap((g: { hooks: { command: string }[] }) => g.hooks.map((h) => h.command))).toEqual([
      "./mine.sh",
      `node -e "${LAUNCHER}" agentcrew hook stop --harness claude-code`,
    ]);
  });

  it("removes files for a disabled role, but keeps hand-edited ones", () => {
    const root = makeProject();
    const cfgPath = join(root, ".crew/config.yaml");
    const cfg = parseYaml(read(root, ".crew/config.yaml"));
    cfg.roles.grader.enabled = false;
    cfg.roles.scribe.enabled = false;
    writeFileSync(cfgPath, JSON.stringify(cfg)); // JSON is valid YAML
    put(root, ".claude/agents/scribe.md", "edited by hand");
    const changes = sync(root);
    expect(changes).toContainEqual({ path: ".claude/agents/grader.md", kind: "delete" });
    expect(changes).toContainEqual({ path: ".claude/agents/scribe.md", kind: "keep-modified" });
    expect(existsSync(join(root, ".codex/agents/grader.toml"))).toBe(false);
    expect(read(root, ".claude/agents/scribe.md")).toBe("edited by hand");
  });

  it("keeps a file of yours that sits where a generated one should go, unless forced", () => {
    const root = tempDir();
    mkdirSync(join(root, ".claude/agents"), { recursive: true });
    put(root, ".claude/agents/critic.md", "my own critic");
    init(root);
    for (let i = 0; i < 2; i++) {
      // the second sync must not take it for a generated file
      expect(sync(root)).toContainEqual({ path: ".claude/agents/critic.md", kind: "conflict" });
      expect(read(root, ".claude/agents/critic.md")).toBe("my own critic");
    }
    const forced = computeChanges(root, planAll(root, loadConfig(root)), { force: true });
    expect(forced.map((c) => [c.path, c.kind])).toEqual([[".claude/agents/critic.md", "update"]]);
  });

  it("only generates the enabled harnesses", () => {
    const root = makeProject();
    put(root, ".crew/config.yaml", "version: 1\nharnesses: [codex]\nlead_harness: codex\n");
    const paths = planAll(root, loadConfig(root)).map((f) => f.path);
    expect(paths.filter((p) => p.startsWith(".claude/"))).toEqual([".claude/settings.json"]); // to take our hooks out
    expect(paths).toContain(".codex/hooks.json");
    // previously generated Claude files are now stale and get removed
    expect(computeChanges(root, planAll(root, loadConfig(root))).filter((c) => c.kind === "delete").length).toBeGreaterThan(4);
  });

  it("takes its hooks out of a disabled harness, and keeps yours", () => {
    const root = makeProject();
    const doc = JSON.parse(read(root, ".codex/hooks.json"));
    doc.hooks.Stop.push({ hooks: [{ type: "command", command: "./mine.sh" }] });
    put(root, ".codex/hooks.json", JSON.stringify(doc));
    put(root, ".crew/config.yaml", "version: 1\nharnesses: [claude-code]\n");
    sync(root);
    expect(JSON.parse(read(root, ".codex/hooks.json")).hooks).toEqual({ Stop: [{ hooks: [{ type: "command", command: "./mine.sh" }] }] });
    expect(sync(root)).toEqual([]);
  });

  it("writes the same proof text whatever OS runs sync", () => {
    const root = makeProject();
    put(root, ".crew/config.yaml", 'version: 1\nproof:\n  - { run: "./gradlew test", windows: "gradlew.bat test" }\n');
    sync(root);
    expect(read(root, "AGENTS.md")).toContain("- `./gradlew test` (Windows: `gradlew.bat test`)");
  });

  it("runs the critic that only relays a review at low effort", () => {
    const root = makeProject();
    expect(splitFrontmatter(read(root, ".claude/agents/critic.md")).data.effort).toBe("low");
    expect(parseToml(read(root, ".codex/agents/critic.toml")).model_reasoning_effort).toBe("low");
  });
});

describe("hooks end to end", () => {
  it("injects the most recent lessons at session start", async () => {
    const root = makeProject();
    put(root, ".crew/team/lessons.md", "## Active\n- [2026-11-01] Run the linter.\n- [2026-11-20] Never mock the database.\n");
    for (const harness of ["claude-code", "codex"]) {
      const out = await hook(root, "session-start", harness, { source: "startup" });
      const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain("- [2026-11-01] Run the linter.\n- [2026-11-20] Never mock the database.");
    }
  });

  it("reminds the human to learn, once there is something worth it", async () => {
    const root = makeProject();
    const start = async (harness: string, source = "startup") => (JSON.parse((await hook(root, "session-start", harness, { source })).stdout || "{}") as { systemMessage?: string }).systemMessage;
    const failed = (command: string) => JSON.stringify({ ts: new Date().toISOString(), harness: "codex", command, detection: "exit-code", output_tail: "x" });
    put(root, ".crew/team/failures.jsonl", `${failed("npm run a")}\n${failed("npm run b")}\n`);
    expect(await start("claude-code")).toBeUndefined(); // failing once is everyday work
    put(root, ".crew/team/failures.jsonl", `${read(root, ".crew/team/failures.jsonl")}${failed("npm run a")}\n`);
    expect(await start("claude-code")).toBe("agentcrew: 1 repeated error(s) to learn from. Type /learn when you have a minute.");
    expect(await start("codex")).toContain("$learn");
    expect(await start("claude-code", "compact")).toBeUndefined();

    // Handled, whatever the human accepted.
    mkdirSync(join(root, ".crew/.state"), { recursive: true });
    put(root, ".crew/.state/learn.json", '\uFEFF{"add": []}');
    expect(learnApply(root, loadConfig(root))).toContain("No change");
    expect(await start("claude-code")).toBeUndefined();
  });

  it("records the lessons the human accepted, and nothing else", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    put(root, ".crew/team/lessons.md", "## Active\n- [2026-11-01] Old wording\n\n## Retired\n");
    const now = new Date("2026-12-04T10:00:00Z");
    const brief = learnBrief(root, cfg, now);
    expect(brief).toContain("1. Old wording");
    expect(brief).toContain('"until": "2026-12-04T10:00:00.000Z"');
    expect(read(root, ".crew/team/lessons.md")).toContain("Old wording");
    expect(() => learnApply(root, cfg, now)).toThrow("agentcrew learn");

    const add = [{ rule: 'Say "no" to `$x`', from: "correction" }, { rule: "From the critic", from: "critic" }];
    put(root, ".crew/.state/learn.json", JSON.stringify({ until: now.toISOString(), add, retire: [1] }));
    expect(learnApply(root, cfg, now)).toContain("agentcrew revert learn-20261204-100000");
    const lessons = parseLessons(read(root, ".crew/team/lessons.md"));
    expect(lessons.active.map((l) => l.text)).toEqual(['Say "no" to `$x`', "From the critic"]);
    expect(lessons.retired.map((l) => l.text)).toEqual(["Old wording"]);
    const log = read(root, ".crew/team/changelog.md");
    expect(lessonChurn(log, now)).toEqual({ added: 2, retired: 1 });
    expect(humanCorrections(log, [], now)).toBe(1);
    expect(existsSync(join(root, ".crew/.state/learn.json"))).toBe(false);
    revert(root, cfg, "learn-20261204-100000", now);
    expect(parseLessons(read(root, ".crew/team/lessons.md")).active.map((l) => l.text)).toEqual(["Old wording"]);
  });

  it("denies protected paths and blocked commands", async () => {
    const root = makeProject();
    const deny = async (harness: string, input: Record<string, unknown>) => JSON.parse((await hook(root, "pre-tool", harness, input)).stdout || "{}").hookSpecificOutput?.permissionDecision;
    expect(await deny("claude-code", { tool_name: "Edit", tool_input: { file_path: join(root, ".crew", "evals", "golden", "t.md") } })).toBe("deny");
    expect(await deny("claude-code", { tool_name: "Write", tool_input: { file_path: join(root, "src", "a.ts") } })).toBeUndefined();
    expect(await deny("codex", { tool_name: "apply_patch", tool_input: { command: "*** Begin Patch\n*** Add File: config/.env.prod\n+A=1\n*** End Patch" } })).toBe("deny");
    expect(await deny("codex", { tool_name: "Bash", tool_input: { command: "git  push --force" } })).toBe("deny");
    expect(await deny("codex", { tool_name: "Bash", tool_input: { command: "git status" } })).toBeUndefined();
  });

  it("sees a protected file named from a subfolder, and in another case where the file system ignores it", async () => {
    const root = makeProject();
    mkdirSync(join(root, ".crew/evals/golden"), { recursive: true });
    const patch = (file: string) => ({ tool_name: "apply_patch", tool_input: { command: `*** Begin Patch\n*** Update File: ${file}\n*** End Patch` } });
    const denied = async (cwd: string, file: string) => (await hook(root, "pre-tool", "codex", { cwd, ...patch(file) })).stdout.includes("protected");
    expect(await denied(join(root, ".crew/evals/golden"), "task.md")).toBe(true);
    expect(await denied(root, "src/a.js")).toBe(false);
    expect(await denied(root, ".crew/Evals/golden/task.md")).toBe(process.platform !== "linux");
  });

  it("keeps the failures of a subagent's worktree, without credentials", async () => {
    const root = makeProject();
    const wt = join(root, ".claude/worktrees/agent-1");
    mkdirSync(join(wt, "team"), { recursive: true });
    put(wt, ".crew/config.yaml", "version: 1\n");
    const secret = `ghp_${"a1".repeat(18)}`;
    const command = `curl -H "Authorization: Bearer ${"x9".repeat(12)}" https://me:hunter22@example.com`;
    await hook(root, "post-tool", "claude-code", { cwd: wt, hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command }, error: `Exit code 1\nGITHUB_TOKEN=${secret}\nUnexpected token` });
    const log = read(root, ".crew/team/failures.jsonl");
    expect(log).toContain("https://me:[secret]@example.com");
    expect(log).toContain("Unexpected token");
    for (const s of [secret, "x9x9", "hunter22"]) expect(log).not.toContain(s);
    expect(existsSync(join(wt, ".crew/team/failures.jsonl"))).toBe(false);
  });

  it("logs failed commands to the failure ledger", async () => {
    const root = makeProject();
    await hook(root, "post-tool", "claude-code", { hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm run build" }, error: "Exit code 1\nerror TS2322" });
    await hook(root, "post-tool", "codex", { tool_name: "Bash", tool_input: { command: "ls" }, tool_response: "Exit code: 0\nOutput:\na" });
    // Real Codex payload shape: no exit code, only the output → logged through an output pattern.
    await hook(root, "post-tool", "codex", { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "npm run nope" }, tool_response: 'npm error Missing script: "nope"\n' });
    await hook(root, "post-tool", "codex", { tool_name: "Bash", tool_input: { command: "echo ok" }, tool_response: "ok\n" });
    const lines = read(root, ".crew/team/failures.jsonl").trim().split("\n").map((l) => JSON.parse(l));
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatchObject({ harness: "claude-code", command: "npm run build", exit_code: 1, detection: "exit-code" });
    expect(lines[1]).toMatchObject({ harness: "codex", command: "npm run nope", detection: "output-pattern: npm error" });
  });

  it("can turn output-pattern detection off", async () => {
    const root = makeProject();
    put(root, ".crew/config.yaml", `${read(root, ".crew/config.yaml").replace("heuristic: true", "heuristic: false")}`);
    await hook(root, "post-tool", "codex", { tool_name: "Bash", tool_input: { command: "npm run nope" }, tool_response: "npm error Missing script" });
    expect(existsSync(join(root, ".crew/team/failures.jsonl"))).toBe(false);
  });

  it("blocks 'done' while proofs fail, up to max_attempts, then hands back", async () => {
    const root = makeProject();
    // clean tree → nothing to verify
    expect((await hook(root, "stop", "codex")).stdout).toBe("{}");

    put(root, "fail.flag", "");
    for (let i = 1; i <= 3; i++) {
      const out = JSON.parse((await hook(root, "stop", "codex")).stdout);
      expect(out.decision).toBe("block");
      expect(out.reason).toContain(`attempt ${i}/3`);
      expect(out.reason).toContain("$ npm test");
    }
    expect(JSON.parse((await hook(root, "stop", "codex")).stdout).systemMessage).toMatch(/after 3 attempts/);

    unlinkSync(join(root, "fail.flag"));
    put(root, "feature.txt", "work");
    expect((await hook(root, "stop", "claude-code")).stdout).toBe("");
  }, 60_000);

  it("skips re-running proofs when nothing changed since the last green run", async () => {
    const root = makeProject();
    put(root, "feature.txt", "v1");
    expect((await hook(root, "stop", "claude-code")).stdout).toBe("");
    put(root, "fail.flag", ""); // would fail, but it is a new change → must re-run
    expect(JSON.parse((await hook(root, "stop", "claude-code")).stdout).decision).toBe("block");
  }, 60_000);

  it("re-runs the proofs when an untracked file with an accent changes", async () => {
    const root = makeProject();
    put(root, "package.json", JSON.stringify({ scripts: { test: "node -e \"process.exit(require('fs').readFileSync('été.txt','utf8') === 'bad' ? 1 : 0)\"" } }));
    put(root, "été.txt", "good");
    expect((await hook(root, "stop", "claude-code")).stdout).toBe("");
    put(root, "été.txt", "bad");
    expect(JSON.parse((await hook(root, "stop", "claude-code")).stdout).decision).toBe("block");
  }, 60_000);

  it("runs proofs on every stop outside git, and does nothing outside an agentcrew project", async () => {
    const root = makeProject({ git: false });
    put(root, "fail.flag", "");
    expect(JSON.parse((await hook(root, "stop", "claude-code")).stdout).decision).toBe("block");
    expect(await hook(tempDir(), "stop", "codex")).toEqual({ stdout: "{}", exitCode: 0 });
  }, 60_000);

  it("never breaks the session on bad input", async () => {
    const root = makeProject();
    expect(await runHook("stop", "codex", "{not json", { cwd: root })).toMatchObject({ exitCode: 1, stdout: "" });
    expect(await runHook("nope", "codex", "{}", { cwd: root })).toMatchObject({ exitCode: 1 });
    expect(await runHook("stop", "cursor", "{}", { cwd: root })).toMatchObject({ exitCode: 1 });
  });
});
