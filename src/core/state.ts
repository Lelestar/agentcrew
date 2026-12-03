import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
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

/** The critic's last REJECT of a change, for its next review of the same change. */
export interface LastReject {
  /** Commit the change starts from. */
  base: string;
  ts: string;
  /** How many REJECTs in a row. */
  round: number;
  /** What the critic was told the change must do. */
  request?: string;
  summary: string;
  issues: { file: string; line: number | null; problem: string; fix: string }[];
}

const rejectFile = (root: string) => join(root, STATE_DIR, "review.json");

export function readLastReject(root: string, base: string): LastReject | undefined {
  try {
    const v = JSON.parse(readFileSync(rejectFile(root), "utf8")) as LastReject;
    return v.base === base && Array.isArray(v.issues) && Date.parse(v.ts) > Date.now() - 24 * 3600_000 ? v : undefined;
  } catch {
    return undefined;
  }
}

export function writeLastReject(root: string, reject: LastReject | undefined): void {
  if (!reject) return rmSync(rejectFile(root), { force: true });
  mkdirSync(join(root, STATE_DIR), { recursive: true });
  writeFileSync(rejectFile(root), JSON.stringify(reject, null, 2));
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
