import type { Config } from "./config.js";
import { type FailureEntry, failuresPath, readJsonl, type ReviewEntry, reviewsPath } from "./memory.js";
import { readLastClose } from "./state.js";

/** How far back repeats count: a mistake made once per session would never be seen twice otherwise. */
export const REPEAT_DAYS = 30;

export interface Ledger {
  failures: FailureEntry[];
  /** REJECT reviews that came with a lesson. */
  reviews: ReviewEntry[];
  /** Entries handled before, to count repeats. */
  earlier: { failures: FailureEntry[]; reviews: ReviewEntry[] };
}

/** From when on failures and reviews were not turned into lessons yet. */
export const openSince = (root: string, cfg: Config, now: Date): string => readLastClose(root) ?? new Date(now.getTime() - cfg.close.since_days * 86_400_000).toISOString();

export function readLedger(root: string, cfg: Config, since: string, now: Date): Ledger {
  const sinceMs = Date.parse(since);
  const after = (e: { ts: unknown }) => typeof e.ts === "string" && Date.parse(e.ts) > sinceMs;
  const before = (e: { ts: unknown }) => typeof e.ts === "string" && Date.parse(e.ts) <= sinceMs && Date.parse(e.ts) > now.getTime() - REPEAT_DAYS * 86_400_000;
  const failures = readJsonl<FailureEntry>(failuresPath(root, cfg.memory.dir));
  const reviews = readJsonl<ReviewEntry>(reviewsPath(root, cfg.memory.dir)).filter((r) => r.verdict === "REJECT" && r.lesson);
  return {
    failures: failures.filter(after).slice(-40),
    reviews: reviews.filter(after),
    earlier: { failures: failures.filter(before).slice(-40), reviews: reviews.filter(before).slice(-20) },
  };
}

/** What is worth a reminder: critic remarks, and commands that failed at least twice. Single failures are everyday work. */
export function worthLearning(l: Ledger): { remarks: number; repeated: number } {
  const all = [...l.failures, ...l.earlier.failures].map((f) => f.command);
  const repeated = new Set(l.failures.map((f) => f.command).filter((c) => all.filter((x) => x === c).length > 1));
  return { remarks: l.reviews.length, repeated: repeated.size };
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function ledgerText(active: readonly string[], l: Ledger): string[] {
  const reviewLine = (r: ReviewEntry) => `- ${r.ts.slice(0, 10)} ${r.reviewer}: LESSON: ${r.lesson} (review: ${clip(r.summary, 200)})`;
  const out = ["## Active lessons", ...(active.length ? active.map((t, i) => `${i + 1}. ${t}`) : ["(none yet)"])];
  out.push("", "## New reviewer lessons (from REJECT reviews)", ...(l.reviews.length ? l.reviews.map(reviewLine) : ["(none)"]));
  out.push("", "## New failed commands (from the failure ledger)");
  out.push(...(l.failures.length ? l.failures.map((f) => `- ${f.ts.slice(0, 16)} [${f.harness}] \`${clip(f.command, 200)}\` (${f.detection}): ${clip(f.output_tail.replace(/\s+/g, " "), 300)}`) : ["(none)"]));
  if (l.earlier.failures.length + l.earlier.reviews.length) {
    out.push("", `## Earlier entries (last ${REPEAT_DAYS} days, already handled)`, ...l.earlier.reviews.map(reviewLine));
    for (const f of l.earlier.failures) out.push(`- ${f.ts.slice(0, 10)} \`${clip(f.command, 120)}\`: ${clip(f.output_tail.replace(/\s+/g, " "), 120)}`);
  }
  return out;
}
