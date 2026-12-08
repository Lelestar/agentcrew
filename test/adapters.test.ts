import { parse as parseToml } from "smol-toml";
import { describe, expect, it } from "vitest";
import { claudeCode } from "../src/adapters/claude-code.js";
import { codex, detectShellFailure, patchPaths } from "../src/adapters/codex.js";
import { exitCodeFromText } from "../src/adapters/shared.js";
import { parseConfig } from "../src/core/config.js";
import type { TeamIR } from "../src/core/roles.js";
import { mergeHookTable } from "../src/generate/common.js";

/** Hook payloads shaped like the harnesses' documented stdin. */
const claude = {
  preWrite: { session_id: "s", cwd: "/p", hook_event_name: "PreToolUse", tool_name: "Write", tool_input: { file_path: "/p/evals/x.md", content: "x" } },
  preNotebook: { cwd: "/p", tool_name: "NotebookEdit", tool_input: { notebook_path: "/p/n.ipynb" } },
  preBash: { cwd: "/p", tool_name: "Bash", tool_input: { command: "git push" } },
  failure: { session_id: "s", cwd: "/p", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm test" }, error: "Exit code 2\nFAIL src/a.test.ts" },
  interrupted: { cwd: "/p", hook_event_name: "PostToolUseFailure", tool_name: "Bash", tool_input: { command: "npm test" }, error: "aborted", is_interrupt: true },
  stop: { session_id: "s", cwd: "/p", hook_event_name: "Stop", stop_hook_active: true, last_assistant_message: "done" },
};

describe("claude-code adapter", () => {
  it("parses edit and shell tool calls", () => {
    expect(claudeCode.parseHook("pre-tool", claude.preWrite, "/x")).toMatchObject({ kind: "pre-tool", cwd: "/p", action: { type: "edit", paths: ["/p/evals/x.md"] } });
    expect(claudeCode.parseHook("pre-tool", claude.preNotebook, "/x")).toMatchObject({ action: { type: "edit", paths: ["/p/n.ipynb"] } });
    expect(claudeCode.parseHook("pre-tool", claude.preBash, "/x")).toMatchObject({ action: { type: "command", command: "git push" } });
  });

  it("reads exit codes from PostToolUseFailure and ignores user interrupts", () => {
    expect(claudeCode.parseHook("post-tool", claude.failure, "/x")).toMatchObject({ failed: true, exitCode: 2, command: "npm test" });
    expect(claudeCode.parseHook("post-tool", claude.interrupted, "/x")).toMatchObject({ failed: false });
  });

  it("formats decisions as Claude Code JSON", () => {
    expect(JSON.parse(claudeCode.formatHook("stop", { block: "fix it" }).stdout)).toEqual({ decision: "block", reason: "fix it" });
    expect(JSON.parse(claudeCode.formatHook("pre-tool", { deny: "no" }).stdout)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "no" },
    });
    expect(JSON.parse(claudeCode.formatHook("session-start", { context: "ctx" }).stdout).hookSpecificOutput.additionalContext).toBe("ctx");
    expect(claudeCode.formatHook("stop", {})).toEqual({ stdout: "", exitCode: 0 });
  });
});

describe("codex adapter", () => {
  it("extracts files from apply_patch envelopes", () => {
    const patch = "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-a\n+b\n*** Move to: src/b.ts\n*** Add File: .env\n+X=1\n*** Delete File: old.ts\n*** End Patch";
    expect(patchPaths(patch)).toEqual(["src/a.ts", "src/b.ts", ".env", "old.ts"]);
    expect(codex.parseHook("pre-tool", { cwd: "/p", tool_name: "apply_patch", tool_input: { command: patch } }, "/x")).toMatchObject({
      action: { type: "edit", paths: ["src/a.ts", "src/b.ts", ".env", "old.ts"] },
    });
  });

  it("accepts shell commands as string or argv array", () => {
    expect(codex.parseHook("pre-tool", { cwd: "/p", tool_name: "Bash", tool_input: { command: "npm publish" } }, "/x")).toMatchObject({ action: { command: "npm publish" } });
    expect(codex.parseHook("pre-tool", { cwd: "/p", tool_name: "Bash", tool_input: { command: ["git", "push"] } }, "/x")).toMatchObject({ action: { command: "git push" } });
  });

  it("detects shell failures best-effort", () => {
    expect(detectShellFailure({ exit_code: 1, output: "x" })).toMatchObject({ failed: true, exitCode: 1 });
    expect(detectShellFailure({ exitCode: 0 })).toMatchObject({ failed: false });
    expect(detectShellFailure("Exit code: 127\nWall time: 0.1s\nOutput:\nnot found")).toMatchObject({ failed: true, exitCode: 127 });
    expect(detectShellFailure("just some output")).toEqual({ failed: "unknown", output: "just some output", probableFailure: undefined });
    expect(exitCodeFromText("Process exited with code 0")).toBe(0);
  });

  it("flags probable failures from output patterns when there is no exit code", () => {
    // Real payload captured from codex-cli 0.167 on Windows (tool_response is the bare output string).
    const real = 'npm error Missing script: "nope"\nnpm error\nnpm error To see a list of scripts, run:\nnpm error   npm run\n';
    expect(detectShellFailure(real)).toMatchObject({ failed: "unknown", probableFailure: "npm error" });
    expect(detectShellFailure("src/a.ts(3,1): error TS2322: Type 'x'")).toMatchObject({ probableFailure: "typescript error" });
    expect(detectShellFailure("Traceback (most recent call last):\n  File x")).toMatchObject({ probableFailure: "python traceback" });
    expect(detectShellFailure(" FAIL  src/a.test.ts")).toMatchObject({ probableFailure: "test failures" });
    expect(detectShellFailure("Tests  41 passed (41)\n0 failed")).toMatchObject({ probableFailure: undefined });
    expect(detectShellFailure("rg : Le terme «rg» n'est pas reconnu… CommandNotFoundException")).toMatchObject({ probableFailure: "command not found" });
  });

  it("always prints JSON (Codex rejects plain text on Stop)", () => {
    expect(codex.formatHook("stop", {})).toEqual({ stdout: "{}", exitCode: 0 });
    expect(JSON.parse(codex.formatHook("stop", { block: "again" }).stdout)).toEqual({ decision: "block", reason: "again" });
  });

  it("generates valid agent TOML with model mapping", () => {
    const cfg = parseConfig({ version: 1, models: { strong: { codex: "gpt-x", effort: "max" } }, roles: { critic: { model: "strong", access: "readonly" } } });
    const ir: TeamIR = {
      roles: [{ name: "critic", description: 'Says "no"', prompt: "Line 1\nLine '2'", mode: "subagent", config: cfg.roles.critic!, model: { codex: "gpt-x" }, effort: "max" }],
      skills: [],
    };
    const file = codex.plan(ir, cfg, () => undefined, { agents: "AGENTS.md", claude: ".claude/CLAUDE.md", claudeSettings: ".claude/settings.json" }).find((f) => f.path === ".codex/agents/critic.toml")!;
    const toml = parseToml(file.content) as Record<string, string>;
    expect(toml).toMatchObject({ name: "critic", description: 'Says "no"', model: "gpt-x", model_reasoning_effort: "xhigh" });
    expect(toml.developer_instructions).toContain("Line '2'");
    expect(toml.developer_instructions).toContain("Do not create, edit or delete any file");
  });
});

describe("hook table merge", () => {
  it("keeps user hooks and replaces previous agentcrew hooks", () => {
    const existing = {
      Stop: [
        { hooks: [{ type: "command", command: "./my-hook.sh" }] },
        { hooks: [{ type: "command", command: "old agentcrew hook stop --harness codex", statusMessage: "agentcrew: x" }] },
      ],
      PreToolUse: [{ matcher: "Bash", hooks: [{ type: "command", command: "npx --no-install agentcrew hook pre-tool --harness codex" }] }],
    };
    const merged = mergeHookTable(existing, { Stop: [{ hooks: [{ type: "command", command: "new" }] }] });
    expect(merged.Stop!.map((g) => g.hooks[0]!.command)).toEqual(["./my-hook.sh", "new"]);
    expect(merged.PreToolUse).toBeUndefined();
  });
});
