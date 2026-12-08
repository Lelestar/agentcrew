import type { Config, Effort, HarnessId } from "../core/config.js";
import type { TeamIR } from "../core/roles.js";
import type { HookEvent, HookName, HookResult } from "../hooks/types.js";

/** A file the adapter wants on disk. `merge` files are computed from the current content. */
export interface PlannedFile {
  path: string; // posix, relative to project root
  content: string;
  /** owned = fully generated (tracked in the manifest, removable); merged = we only manage a part of it. */
  ownership: "owned" | "merged";
}

/** Where the instruction files go: in local mode, files the project already commits are left alone. */
export interface Layout {
  /** The team contract for Codex: AGENTS.md, or AGENTS.override.md (a copy of the project's, plus ours). */
  agents: string;
  /** The file Claude Code reads that imports the contract: .claude/CLAUDE.md, or CLAUDE.local.md. */
  claude: string;
  /** Claude Code's hooks: .claude/settings.json, or .claude/settings.local.json in local mode. */
  claudeSettings: string;
}

export interface HookOutput {
  stdout: string;
  exitCode: number;
}

export interface HarnessAdapter {
  id: HarnessId;
  displayName: string;
  /** Files to generate. `read` returns the current content of a project file (for merges). */
  plan(ir: TeamIR, cfg: Config, read: (path: string) => string | undefined, layout: Layout): PlannedFile[];
  parseHook(hook: HookName, input: Record<string, unknown>, fallbackCwd: string): HookEvent;
  formatHook(hook: HookName, result: HookResult): HookOutput;
  /**
   * CLI binary looked up on PATH, and the args that print its version. Overrides, strongest first:
   * env var `envVar` (one machine), then `binaries.<id>` in .crew/config.yaml (whole team). See resolveBinary().
   */
  cli: { command: string; versionArgs: string[]; envVar: string };
  /** The project file that holds its hooks. */
  hooksFile: string;
  /** How to run one prompt headless (agentcrew review / close) and read the final answer. */
  headless(req: HeadlessRequest): HeadlessInvocation;
  /** Extra setup notes shown by doctor. */
  notes(cfg: Config): string[];
}

export interface HeadlessRequest {
  cwd: string;
  /** Sent on stdin. */
  prompt: string;
  model?: string;
  effort?: Effort;
  /** JSON Schema of the final answer, OpenAI "strict" style: every property required, no extra properties. Omit for free text. */
  schema?: Record<string, unknown>;
  /**
   * none = no tools at all; readonly = may read the project (Codex: read-only sandbox);
   * verify = readonly, plus shell commands to check things. Only for throwaway copies: a command can write files.
   * edit = works on the project like a normal session (Claude Code: edits accepted; Codex: workspace-write sandbox).
   */
  tools: "none" | "readonly" | "verify" | "edit";
  /** edit only: allow shell commands without asking (Claude Code; Codex runs them in its sandbox anyway). */
  allowShell?: boolean;
  /** edit and verify, Codex: no sandbox at all (danger-full-access). */
  fullAccess?: boolean;
  /** Codex: load the project's hooks even though the folder is not a trusted project (eval worktrees). */
  trustProjectHooks?: boolean;
  /** Private scratch folder for files the CLI needs (schema, last message). */
  tmpDir: string;
}

export interface HeadlessInvocation {
  args: string[];
  /** The final answer once the CLI has exited, or an error message. */
  finalText(stdout: string): { text?: string; error?: string; usage?: Usage };
}

/**
 * What a headless run consumed. Input read from the prompt cache is counted apart: it is most of an agent's input
 * and is billed (and counted against subscription limits) far below new input.
 */
export interface Usage {
  /** New input tokens (Claude: including cache writes). */
  tokens_in: number;
  /** Input tokens read from the prompt cache. */
  tokens_cached: number;
  /** Output tokens, reasoning included. */
  tokens_out: number;
  /** Claude Code's estimate at API prices, also when the session runs on a subscription. Codex: from `prices` in the config. */
  cost_usd?: number;
  /** New input + output tokens that `cost_usd` does not cover, because the model has no known price. */
  unpriced?: number;
}
