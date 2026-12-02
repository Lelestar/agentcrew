import type { HookName, HookResult } from "../hooks/types.js";
import type { HookOutput } from "./types.js";

export const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
export const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** "Exit code 1\n…" (Claude Code), "Exit code: 1" / "Process exited with code 1" (Codex), etc. */
export function exitCodeFromText(text: string): number | undefined {
  const m = /(?:^|\n)\s*(?:exit code:?|process exited with code)\s*(-?\d+)/i.exec(text);
  return m ? Number(m[1]) : undefined;
}

/**
 * Output patterns that very likely mean a command failed. Only used when the harness gives no exit code
 * (Codex passes the shell output as a plain string). Ordered from most to least specific.
 */
const FAILURE_SIGNALS: [string, RegExp][] = [
  ["npm error", /^npm (?:error|ERR!)/m],
  ["typescript error", /\berror TS\d{3,5}\b/],
  ["python traceback", /^Traceback \(most recent call last\):/m],
  ["command not found", /command not found|is not recognized as (?:an internal or external command|the name of a cmdlet)|CommandNotFoundException/],
  ["git fatal", /^fatal: /m],
  ["test failures", /^\s*(?:FAIL|FAILED)\b|\b[1-9]\d* (?:failed|failing)\b|Tests?:\s+[1-9]\d* failed/m],
  ["uncaught error", /^(?:Uncaught |Unhandled )?(?:[A-Z][a-zA-Z]*)?Error: /m],
  ["build failure", /\bBUILD FAILED\b|\berror\[E\d{4}\]|^error: could not compile/m],
];

export function failureSignal(output: string): string | undefined {
  return FAILURE_SIGNALS.find(([, re]) => re.test(output))?.[0];
}

/**
 * Both harnesses accept the same JSON for the outputs agentcrew needs:
 * SessionStart additionalContext, PreToolUse permissionDecision, Stop decision:block, systemMessage.
 */
export function formatCommonHookOutput(hook: HookName, r: HookResult, emptyOutput: string): HookOutput {
  const out: Record<string, unknown> = {};
  if (hook === "session-start" && r.context) {
    out.hookSpecificOutput = { hookEventName: "SessionStart", additionalContext: r.context };
  }
  if (hook === "pre-tool" && r.deny) {
    out.hookSpecificOutput = { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.deny };
  }
  if (hook === "stop" && r.block) {
    out.decision = "block";
    out.reason = r.block;
  }
  if (r.userMessage) out.systemMessage = r.userMessage;
  return { stdout: Object.keys(out).length ? JSON.stringify(out) : emptyOutput, exitCode: 0 };
}
