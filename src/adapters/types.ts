import type { Config, HarnessId } from "../core/config.js";
import type { TeamIR } from "../core/roles.js";
import type { HookEvent, HookName, HookResult } from "../hooks/types.js";

/** A file the adapter wants on disk. `merge` files are computed from the current content. */
export interface PlannedFile {
  path: string; // posix, relative to project root
  content: string;
  /** owned = fully generated (tracked in the manifest, removable); merged = we only manage a part of it. */
  ownership: "owned" | "merged";
}

export interface HookOutput {
  stdout: string;
  exitCode: number;
}

export interface HarnessAdapter {
  id: HarnessId;
  displayName: string;
  /** Files to generate. `read` returns the current content of a project file (for merges). */
  plan(ir: TeamIR, cfg: Config, read: (path: string) => string | undefined): PlannedFile[];
  parseHook(hook: HookName, input: Record<string, unknown>, fallbackCwd: string): HookEvent;
  formatHook(hook: HookName, result: HookResult): HookOutput;
  /**
   * CLI binary looked up on PATH, and the args that print its version. Overrides, strongest first:
   * env var `envVar` (one machine), then crew.config `binaries.<id>` (whole team). See resolveBinary().
   */
  cli: { command: string; versionArgs: string[]; envVar: string };
  /** Extra setup notes shown by doctor. */
  notes(cfg: Config): string[];
}
