import { posix } from "node:path";
import { stringify as toYaml } from "yaml";
import type { Config } from "../core/config.js";
import type { RoleIR } from "../core/roles.js";
import type { HookEvent, ToolAction } from "../hooks/types.js";
import { accessRules, delegatedPrompt, GENERATED_NOTE, type HookTable, hookCommand, mergeHookTable, parseJsonObject, upsertManagedBlock } from "../generate/common.js";
import { exitCodeFromText, formatCommonHookOutput, obj, str } from "./shared.js";
import type { HarnessAdapter, PlannedFile } from "./types.js";

const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);
const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);

const TOOLS_BY_ACCESS: Record<string, string[] | undefined> = {
  readonly: ["Read", "Grep", "Glob", "Bash", "PowerShell"],
  "memory-only": ["Read", "Grep", "Glob", "Edit", "Write"],
  edit: undefined, // inherit all tools
};

function agentFile(role: RoleIR, cfg: Config): string {
  const fm: Record<string, unknown> = { name: role.name, description: role.description };
  const model = role.model["claude-code"];
  if (model) fm.model = model;
  const delegated = delegatedPrompt(role, cfg, "claude-code");
  if (delegated) fm.effort = "low"; // it only runs a command and reports its output
  else if (role.effort) fm.effort = role.effort;
  const tools = TOOLS_BY_ACCESS[role.config.access];
  if (tools) fm.tools = tools.join(", ");
  if (role.config.isolation === "worktree") fm.isolation = "worktree";
  const rules = accessRules(role, cfg);
  return [
    "---",
    toYaml(fm, { lineWidth: 0 }).trimEnd(),
    "---",
    `<!-- ${GENERATED_NOTE} -->`,
    "",
    delegated ?? role.prompt,
    ...(rules.length ? ["", "## Constraints", ...rules.map((r) => `- ${r}`)] : []),
    "",
  ].join("\n");
}

function hookTable(cfg: Config): HookTable {
  const h = cfg.hooks;
  const cmd = (name: Parameters<typeof hookCommand>[1], statusMessage: string, timeout?: number) => ({
    type: "command" as const,
    command: hookCommand(cfg, name, "claude-code"),
    ...(statusMessage ? { statusMessage: `agentcrew: ${statusMessage}` } : {}),
    ...(timeout ? { timeout } : {}),
  });
  const t: HookTable = {};
  if (h.inject_lessons.enabled) t.SessionStart = [{ matcher: "startup|resume|clear|compact", hooks: [cmd("session-start", "loading team lessons", 30)] }];
  if (h.guardrails.enabled) t.PreToolUse = [{ matcher: "Edit|Write|MultiEdit|NotebookEdit|Bash|PowerShell", hooks: [cmd("pre-tool", "", 30)] }];
  if (h.log_failures.enabled) t.PostToolUseFailure = [{ matcher: "Bash|PowerShell", hooks: [cmd("post-tool", "", 30)] }];
  if (h.verify_before_stop.enabled && cfg.proof.length) t.Stop = [{ hooks: [cmd("stop", "running proof commands", h.verify_before_stop.timeout_s + 60)] }];
  return t;
}

function toolAction(toolName: string, input: Record<string, unknown>): ToolAction {
  if (EDIT_TOOLS.has(toolName)) {
    const p = str(input.file_path) ?? str(input.notebook_path);
    return p ? { type: "edit", paths: [p] } : { type: "other" };
  }
  if (SHELL_TOOLS.has(toolName)) {
    const c = str(input.command);
    return c ? { type: "command", command: c } : { type: "other" };
  }
  return { type: "other" };
}

export const claudeCode: HarnessAdapter = {
  id: "claude-code",
  displayName: "Claude Code",
  cli: { command: "claude", versionArgs: ["--version"], envVar: "AGENTCREW_CLAUDE_BIN" },
  hooksFile: ".claude/settings.json",

  plan(ir, cfg, read, layout) {
    const files: PlannedFile[] = [];
    for (const role of ir.roles.filter((r) => r.mode === "subagent")) {
      files.push({ path: `.claude/agents/${role.name}.md`, content: agentFile(role, cfg), ownership: "owned" });
    }
    for (const skill of ir.skills) {
      for (const [rel, content] of Object.entries(skill.files)) {
        files.push({ path: `.claude/skills/${skill.name}/${rel}`, content, ownership: "owned" });
      }
    }
    const settingsPath = layout.claudeSettings;
    const settings = parseJsonObject(read(settingsPath), settingsPath);
    const hooks = mergeHookTable(settings.hooks, hookTable(cfg));
    if (Object.keys(hooks).length) settings.hooks = hooks;
    else delete settings.hooks;
    files.push({ path: settingsPath, content: `${JSON.stringify(settings, null, 2)}\n`, ownership: "merged" });

    // Claude Code reads AGENTS.md natively only when there is no CLAUDE.md; an explicit import works everywhere.
    // It reads ./CLAUDE.md, .claude/CLAUDE.md and CLAUDE.local.md together, and imports are relative to the file.
    const target = posix.relative(posix.dirname(layout.claude), layout.agents);
    files.push({
      path: layout.claude,
      content: upsertManagedBlock(read(layout.claude), `@${target}`, "top"),
      ownership: "merged",
    });
    return files;
  },

  parseHook(hook, input, fallbackCwd): HookEvent {
    const base = { sessionId: str(input.session_id), cwd: str(input.cwd) ?? fallbackCwd };
    const toolName = str(input.tool_name) ?? "";
    const toolInput = obj(input.tool_input);
    switch (hook) {
      case "session-start":
        return { ...base, kind: "session-start", source: str(input.source) };
      case "pre-tool":
        return { ...base, kind: "pre-tool", action: toolAction(toolName, toolInput) };
      case "post-tool": {
        const command = str(toolInput.command);
        if (str(input.hook_event_name) === "PostToolUseFailure") {
          const error = str(input.error) ?? "";
          const interrupted = input.is_interrupt === true;
          return { ...base, kind: "post-tool", command, failed: !interrupted, exitCode: exitCodeFromText(error), output: error };
        }
        // Plain PostToolUse: Bash results carry no exit code.
        const resp = obj(input.tool_response);
        return { ...base, kind: "post-tool", command, failed: "unknown", output: [str(resp.stdout), str(resp.stderr)].filter(Boolean).join("\n") };
      }
      case "stop":
        return { ...base, kind: "stop", stopHookActive: input.stop_hook_active === true };
    }
  },

  formatHook(hook, result) {
    return formatCommonHookOutput(hook, result, "");
  },

  headless(req) {
    const args = ["-p", "--output-format", "json", "--no-session-persistence"];
    if (req.tools === "edit") {
      args.push("--permission-mode", "acceptEdits");
      if (req.allowShell) args.push("--allowedTools", "Bash,PowerShell");
    } else if (req.tools === "verify") {
      args.push("--permission-mode", "dontAsk", "--tools", "Read,Grep,Glob,Bash,PowerShell", "--allowedTools", "Bash,PowerShell");
    } else {
      args.push("--permission-mode", "dontAsk", "--tools", req.tools === "readonly" ? "Read,Grep,Glob" : "");
    }
    if (req.model && req.model !== "inherit") args.push("--model", req.model);
    if (req.effort) args.push("--effort", req.effort);
    return {
      args,
      finalText(stdout) {
        // --output-format json prints one object: { type: "result", is_error, result, ... }
        let out: Record<string, unknown>;
        try {
          out = obj(JSON.parse(stdout.trim().split("\n").pop() ?? ""));
        } catch {
          return { error: `unexpected output from claude: ${stdout.slice(0, 300)}` };
        }
        const text = str(out.result);
        const u = obj(out.usage);
        const n = (v: unknown) => (typeof v === "number" ? v : 0);
        const usage = {
          tokens_in: n(u.input_tokens) + n(u.cache_creation_input_tokens),
          tokens_cached: n(u.cache_read_input_tokens),
          tokens_out: n(u.output_tokens),
          ...(typeof out.total_cost_usd === "number" ? { cost_usd: out.total_cost_usd } : {}),
        };
        if (out.is_error === true) return { error: text || "claude reported an error", usage };
        return text ? { text, usage } : { error: "claude returned no result", usage };
      },
    };
  },

  notes() {
    return [];
  },
};
