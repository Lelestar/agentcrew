import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Local, git-ignored runtime state (per-session counters). */
export const STATE_DIR = ".crew/.state";

interface StopState {
  sessions: Record<string, { attempts: number; updatedAt: string }>;
  lastGreen?: string;
}

const file = (root: string) => join(root, STATE_DIR, "stop.json");

export function readStopState(root: string): StopState {
  try {
    if (existsSync(file(root))) return JSON.parse(readFileSync(file(root), "utf8")) as StopState;
  } catch {
    /* corrupt state is reset */
  }
  return { sessions: {} };
}

export function writeStopState(root: string, state: StopState): void {
  // Drop sessions untouched for 7 days so the file stays small.
  const cutoff = Date.now() - 7 * 24 * 3600_000;
  for (const [id, s] of Object.entries(state.sessions)) {
    if (Date.parse(s.updatedAt) < cutoff) delete state.sessions[id];
  }
  mkdirSync(join(root, STATE_DIR), { recursive: true });
  const tmp = `${file(root)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2));
  renameSync(tmp, file(root));
}

const closeFile = (root: string) => join(root, STATE_DIR, "close.json");

/** When `agentcrew close` last ran on this machine. */
export function readLastClose(root: string): string | undefined {
  try {
    const v = JSON.parse(readFileSync(closeFile(root), "utf8")) as { lastClose?: unknown };
    return typeof v.lastClose === "string" ? v.lastClose : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastClose(root: string, ts: string): void {
  mkdirSync(join(root, STATE_DIR), { recursive: true });
  writeFileSync(closeFile(root), JSON.stringify({ lastClose: ts }, null, 2));
}
