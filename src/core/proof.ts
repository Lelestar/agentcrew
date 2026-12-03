import type { ProofCommand } from "./config.js";
import { execShell, tailLines } from "./proc.js";

export interface ProofResult {
  command: string;
  ok: boolean;
  code: number | null;
  timedOut: boolean;
  skipped: boolean;
  tail: string;
}

type Platform = "windows" | "macos" | "linux";

export function currentPlatform(p: NodeJS.Platform = process.platform): Platform {
  return p === "win32" ? "windows" : p === "darwin" ? "macos" : "linux";
}

/** Picks the command for the current OS. */
export function resolveProofCommand(cmd: ProofCommand, platform: Platform = currentPlatform()): string {
  if (typeof cmd === "string") return cmd;
  return cmd[platform] ?? cmd.run;
}

/** How to write a proof command in generated files: the same text whatever OS ran `sync`. */
export function describeProof(cmd: ProofCommand): string {
  if (typeof cmd === "string") return `\`${cmd}\``;
  const names = { windows: "Windows", macos: "macOS", linux: "Linux" } as const;
  const variants = (Object.keys(names) as Platform[]).filter((p) => cmd[p] && cmd[p] !== cmd.run).map((p) => `${names[p]}: \`${cmd[p]}\``);
  return `\`${cmd.run}\`${variants.length ? ` (${variants.join(", ")})` : ""}`;
}

/**
 * Runs proof commands in order within a total time budget.
 * Stops at the first failure (later commands are reported as skipped).
 */
export async function runProofs(
  commands: readonly ProofCommand[],
  opts: { cwd: string; budgetMs: number; tailLines: number },
): Promise<ProofResult[]> {
  const results: ProofResult[] = [];
  const deadline = Date.now() + opts.budgetMs;
  let failed = false;
  for (const c of commands) {
    const command = resolveProofCommand(c);
    const remaining = deadline - Date.now();
    if (failed || remaining <= 0) {
      results.push({ command, ok: false, code: null, timedOut: !failed, skipped: true, tail: "" });
      failed = true;
      continue;
    }
    const r = await execShell(command, { cwd: opts.cwd, timeoutMs: remaining, env: { CI: "1", FORCE_COLOR: "0" } });
    const ok = r.code === 0 && !r.timedOut;
    results.push({ command, ok, code: r.code, timedOut: r.timedOut, skipped: false, tail: tailLines(r.output, opts.tailLines) });
    if (!ok) failed = true;
  }
  return results;
}

export function formatProofFailure(results: readonly ProofResult[]): string {
  return results
    .filter((r) => !r.ok)
    .map((r) => {
      if (r.skipped) return `$ ${r.command}\n(skipped: ${r.timedOut ? "time budget exhausted" : "an earlier proof failed"})`;
      const status = r.timedOut ? "timed out" : `exit code ${r.code}`;
      return `$ ${r.command}  → ${status}\n${r.tail}`;
    })
    .join("\n\n");
}
