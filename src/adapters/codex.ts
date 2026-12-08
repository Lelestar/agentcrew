import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { stringify as toToml } from "smol-toml";
import type { Config, Effort } from "../core/config.js";
import type { RoleIR } from "../core/roles.js";
import type { HookEvent, ToolAction } from "../hooks/types.js";
import { accessRules, delegatedPrompt, GENERATED_NOTE, type HookTable, hookCommand, mergeHookTable, parseJsonObject, windowsHookCommand } from "../generate/common.js";
import { exitCodeFromText, failureSignal, formatCommonHookOutput, obj, str } from "./shared.js";
import type { HarnessAdapter, PlannedFile, Usage } from "./types.js";

const EFFORT: Record<Effort, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" };

/** TOML value; multi-line text uses a literal block string when possible (readable, no escaping). */
function tomlString(s: string): string {
  if (s.includes("\n") && !s.includes("'''")) return `'''\n${s}\n'''`;
  return toToml({ v: s }).replace(/^v = /, "").trim();
}

function agentToml(role: RoleIR, cfg: Config): string {
  const delegated = delegatedPrompt(role, cfg, "codex");
  const instructions: string[] = [delegated ?? role.prompt];
  const rules = accessRules(role, cfg);
  if (role.config.isolation === "worktree") rules.push("Only touch the files your brief assigns to you; other workers may be editing the rest.");
  if (rules.length) instructions.push("", "## Constraints", ...rules.map((r) => `- ${r}`));
  const lines = [
    `# ${GENERATED_NOTE}`,
    `name = ${tomlString(role.name)}`,
    `description = ${tomlString(role.description)}`,
  ];
  const model = role.model.codex;
  if (model) lines.push(`model = ${tomlString(model)}`);
  const effort = delegated ? "low" : role.effort; // a delegated role only runs a command and reports its output
  if (effort) lines.push(`model_reasoning_effort = ${tomlString(EFFORT[effort])}`);
  lines.push(`developer_instructions = ${tomlString(instructions.join("\n").trim())}`);
  return `${lines.join("\n")}\n`;
}

function hookTable(cfg: Config): HookTable {
  const h = cfg.hooks;
  const cmd = (name: Parameters<typeof hookCommand>[1], statusMessage: string, timeout?: number) => ({
    type: "command" as const,
    command: hookCommand(cfg, name, "codex"),
    ...((w) => (w ? { commandWindows: w } : {}))(windowsHookCommand(cfg, name, "codex")),
    ...(statusMessage ? { statusMessage: `agentcrew: ${statusMessage}` } : {}),
    ...(timeout ? { timeout } : {}),
  });
  const t: HookTable = {};
  if (h.inject_lessons.enabled) t.SessionStart = [{ matcher: "startup|resume|clear|compact", hooks: [cmd("session-start", "loading team lessons", 30)] }];
  if (h.guardrails.enabled) t.PreToolUse = [{ matcher: "Bash|apply_patch", hooks: [cmd("pre-tool", "", 30)] }];
  if (h.log_failures.enabled) t.PostToolUse = [{ matcher: "Bash", hooks: [cmd("post-tool", "", 30)] }];
  if (h.verify_before_stop.enabled && cfg.proof.length) t.Stop = [{ hooks: [cmd("stop", "running proof commands", h.verify_before_stop.timeout_s + 60)] }];
  return t;
}

/** Files touched by an apply_patch envelope ("*** Update File: path", "*** Add File:", "*** Delete File:", "*** Move to:"). */
export function patchPaths(patch: string): string[] {
  const paths = new Set<string>();
  for (const m of patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$|^\*\*\* Move to: (.+)$/gm)) {
    paths.add((m[1] ?? m[2]!).trim());
  }
  return [...paths];
}

function commandText(v: unknown): string | undefined {
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.join(" ");
  return undefined;
}

function toolAction(toolName: string, input: Record<string, unknown>): ToolAction {
  if (toolName === "apply_patch") {
    const patch = str(input.command) ?? str(input.patch) ?? str(input.input) ?? "";
    const paths = patchPaths(patch);
    return paths.length ? { type: "edit", paths } : { type: "other" };
  }
  if (toolName === "Bash") {
    const c = commandText(input.command) ?? commandText(input.cmd);
    return c ? { type: "command", command: c } : { type: "other" };
  }
  return { type: "other" };
}

/**
 * Codex (observed with codex-cli 0.167, Windows) passes Bash tool_response as the plain output string,
 * with no exit code. Detection order: explicit numeric fields, "Exit code: N" text, then output patterns
 * (reported as `probableFailure`, used only if the config allows heuristics).
 */
export function detectShellFailure(resp: unknown): { failed: boolean | "unknown"; exitCode?: number; output: string; probableFailure?: string } {
  let output: string;
  if (typeof resp === "string") {
    output = resp;
  } else {
    const o = obj(resp);
    output = [str(o.output), str(o.stdout), str(o.stderr), str(o.aggregated_output), str(o.formatted_output)].filter(Boolean).join("\n");
    for (const k of ["exit_code", "exitCode", "status_code"]) {
      if (typeof o[k] === "number") return { failed: o[k] !== 0, exitCode: o[k] as number, output };
    }
  }
  const code = exitCodeFromText(output);
  if (code !== undefined) return { failed: code !== 0, exitCode: code, output };
  return { failed: "unknown", output, probableFailure: failureSignal(output) };
}

/** Token usage and last error from `codex exec --json` events (one JSON object per line). */
export function codexEvents(stdout: string): { usage: Usage; error?: string } {
  const usage: Usage = { tokens_in: 0, tokens_cached: 0, tokens_out: 0 };
  let error: string | undefined;
  for (const line of stdout.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    let e: Record<string, unknown>;
    try {
      e = obj(JSON.parse(line));
    } catch {
      continue;
    }
    if (e.type === "turn.completed") {
      const u = obj(e.usage);
      const n = (v: unknown) => (typeof v === "number" ? v : 0);
      // OpenAI usage: input_tokens includes the cached ones, output_tokens includes reasoning_output_tokens.
      usage.tokens_cached += n(u.cached_input_tokens);
      usage.tokens_in += Math.max(0, n(u.input_tokens) - n(u.cached_input_tokens));
      usage.tokens_out += n(u.output_tokens);
    }
    if (e.type === "error") error = str(e.message) ?? error;
    if (e.type === "turn.failed") error = str(obj(e.error).message) ?? error;
  }
  return { usage, error };
}

export const codex: HarnessAdapter = {
  id: "codex",
  displayName: "Codex",
  cli: { command: "codex", versionArgs: ["--version"], envVar: "AGENTCREW_CODEX_BIN" },
  hooksFile: ".codex/hooks.json",

  plan(ir, cfg, read, _layout) {
    const files: PlannedFile[] = [];
    for (const role of ir.roles.filter((r) => r.mode === "subagent")) {
      files.push({ path: `.codex/agents/${role.name}.toml`, content: agentToml(role, cfg), ownership: "owned" });
    }
    for (const skill of ir.skills) {
      for (const [rel, content] of Object.entries(skill.files)) {
        files.push({ path: `.agents/skills/${skill.name}/${rel}`, content, ownership: "owned" });
      }
    }
    const hooksPath = ".codex/hooks.json";
    const doc = parseJsonObject(read(hooksPath), hooksPath);
    const hooks = mergeHookTable(doc.hooks, hookTable(cfg));
    const next: Record<string, unknown> = { description: doc.description ?? "Hooks managed by agentcrew (.crew/config.yaml).", ...doc, hooks };
    files.push({ path: hooksPath, content: `${JSON.stringify(next, null, 2)}\n`, ownership: "merged" });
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
      case "post-tool":
        return { ...base, kind: "post-tool", command: commandText(toolInput.command) ?? commandText(toolInput.cmd), ...detectShellFailure(input.tool_response) };
      case "stop":
        return { ...base, kind: "stop", stopHookActive: input.stop_hook_active === true };
    }
  },

  formatHook(hook, result) {
    // Codex requires JSON on stdout for some events (e.g. Stop); an empty object means "no decision".
    return formatCommonHookOutput(hook, result, "{}");
  },

  headless(req) {
    const lastFile = join(req.tmpDir, "last-message.txt");
    // "none": Codex has no switch to remove its shell; the prompt says not to use tools and the sandbox is read-only.
    const sandbox = req.tools !== "edit" && req.tools !== "verify" ? "read-only" : req.fullAccess ? "danger-full-access" : "workspace-write";
    const args = ["exec", "--json", "--ephemeral", "--color", "never", "--skip-git-repo-check", "-s", sandbox, "-C", req.cwd, "-o", lastFile];
    if (req.schema) {
      const schemaFile = join(req.tmpDir, "schema.json");
      writeFileSync(schemaFile, JSON.stringify(req.schema), "utf8");
      args.push("--output-schema", schemaFile);
    }
    if (req.trustProjectHooks) args.push("--dangerously-bypass-hook-trust");
    if (req.model && req.model !== "inherit") args.push("-m", req.model);
    if (req.effort) args.push("-c", `model_reasoning_effort=${EFFORT[req.effort]}`);
    args.push("-");
    return {
      args,
      finalText(stdout) {
        const text = existsSync(lastFile) ? readFileSync(lastFile, "utf8").trim() : "";
        const { usage, error } = codexEvents(stdout);
        return text ? { text, usage } : { error: error ?? "codex wrote no final message", usage };
      },
    };
  },

  notes(cfg) {
    const notes = [
      "Codex only loads project hooks (.codex/hooks.json) for trusted projects, and each new or changed hook must be reviewed once with /hooks in the Codex CLI.",
    ];
    if (Object.values(cfg.roles).some((r) => r.access !== "edit")) {
      notes.push("Codex custom agents cannot set their own sandbox: read-only roles are enforced by their instructions and the guardrail hook, not by the sandbox.");
    }
    return notes;
  },
};
