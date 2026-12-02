/** Harness-independent hook events, produced by each adapter from the harness's stdin JSON. */

export type HookName = "session-start" | "pre-tool" | "post-tool" | "stop";
export const HOOK_NAMES: readonly HookName[] = ["session-start", "pre-tool", "post-tool", "stop"];

interface Base {
  sessionId?: string;
  cwd: string;
}

export type HookEvent =
  | (Base & { kind: "session-start"; source?: string })
  | (Base & { kind: "pre-tool"; action: ToolAction })
  | (Base & {
      kind: "post-tool";
      command?: string;
      /** "unknown" when the harness gives no exit code. */
      failed: boolean | "unknown";
      exitCode?: number;
      output: string;
      /** When failed is "unknown": the output pattern that suggests a failure, if any. */
      probableFailure?: string;
    })
  | (Base & { kind: "stop"; stopHookActive: boolean });

export type ToolAction =
  | { type: "edit"; paths: string[] }
  | { type: "command"; command: string }
  | { type: "other" };

/** What the shared logic decided; adapters turn it into each harness's output format. */
export interface HookResult {
  /** Extra context for the model (session start). */
  context?: string;
  /** Refuse the tool call (pre-tool) with this reason. */
  deny?: string;
  /** Do not let the agent stop; the reason becomes its next instruction (stop). */
  block?: string;
  /** Message shown to the user, not the model. */
  userMessage?: string;
}
