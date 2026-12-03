import { getAdapter } from "../adapters/index.js";
import type { HookOutput } from "../adapters/types.js";
import { loadConfig } from "../core/config.js";
import { findProjectRoot } from "../core/fsutil.js";
import { NESTED_ENV } from "../core/headless.js";
import { onPostTool, onPreTool, onSessionStart, onStop } from "./handlers.js";
import { HOOK_NAMES, type HookName, type HookResult } from "./types.js";

/**
 * Entry point used by harness hooks: `agentcrew hook <name> --harness <id>`, JSON on stdin.
 * A hook must never break the user's session: on internal errors it logs to stderr and lets the action proceed
 * (exit code 1 is "non-blocking error" for both Claude Code and Codex).
 */
export async function runHook(name: string, harnessId: string, stdin: string, env: { cwd: string; projectDir?: string }): Promise<HookOutput & { stderr?: string }> {
  if (!HOOK_NAMES.includes(name as HookName)) {
    return { stdout: "", exitCode: 1, stderr: `agentcrew: unknown hook '${name}' (expected ${HOOK_NAMES.join(", ")})` };
  }
  const hook = name as HookName;
  try {
    const adapter = getAdapter(harnessId);
    let input: Record<string, unknown> = {};
    if (stdin.trim()) {
      const parsed: unknown = JSON.parse(stdin);
      if (parsed && typeof parsed === "object") input = parsed as Record<string, unknown>;
    }
    // Inside a CLI started by agentcrew (review, close) only the guardrails apply: the lessons are already in its
    // prompt, and its Stop must not re-run the proofs of the session that started it.
    if (process.env[NESTED_ENV] && hook !== "pre-tool") return adapter.formatHook(hook, {});
    const event = adapter.parseHook(hook, input, env.cwd);
    const root = findProjectRoot(event.cwd) ?? (env.projectDir ? findProjectRoot(env.projectDir) : undefined);
    if (!root) return adapter.formatHook(hook, {}); // not an agentcrew project: do nothing
    const ctx = { root, config: loadConfig(root), harness: adapter.id };

    let result: HookResult = {};
    switch (event.kind) {
      case "session-start":
        result = onSessionStart(ctx, event);
        break;
      case "pre-tool":
        result = onPreTool(ctx, event);
        break;
      case "post-tool":
        result = onPostTool(ctx, event);
        break;
      case "stop":
        result = await onStop(ctx, event);
        break;
    }
    return adapter.formatHook(hook, result);
  } catch (e) {
    return { stdout: "", exitCode: 1, stderr: `agentcrew hook ${hook} failed: ${(e as Error).message}` };
  }
}

export async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}
