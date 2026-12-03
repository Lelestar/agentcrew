import { type Config } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { loadGoldenTasks } from "../core/golden.js";
import { readJsonl, type ReviewEntry, reviewsPath } from "../core/memory.js";
import { join } from "node:path";
import { readRuns } from "./eval.js";
import { lessonStats } from "./lessons.js";
import { listProposals } from "./tune.js";

const DAY = 86_400_000;

interface BoardRow {
  week: string;
  score: string;
  rounds: string;
  cost: string;
  human: string;
}

/** Exams of the team as it was or became: a proposal the exam dropped never was the team. */
function boardRows(markdown: string): BoardRow[] {
  return markdown.split(/\r?\n/).flatMap((line) => {
    const c = line.split("|").map((x) => x.trim());
    const week = /^\d{4}-W\d\d/.exec(c[1] ?? "")?.[0];
    if (!week || c.length < 7 || c[2] === "—" || c[1]!.endsWith("proposal (drop)")) return [];
    return [{ week, score: c[2]!, rounds: c[3]!, cost: c[4]!, human: c[5]! }];
  });
}

/** The two-minute weekly read: numbers from the team's own files, no model call. */
export function weekly(root: string, cfg: Config, now = new Date()): string {
  const within = (ts: unknown, from: number, to = 0) => {
    const age = typeof ts === "string" ? (now.getTime() - Date.parse(ts)) / DAY : Number.NaN;
    return age >= to && age < from;
  };
  const out: string[] = [];

  const rows = boardRows(readText(join(root, cfg.memory.dir, "scoreboard.md")) ?? "");
  const last = rows.at(-1);
  const prev = last && rows.filter((r) => r.week < last.week).at(-1);
  const was = (x?: string) => (prev ? ` (${prev.week}: ${x})` : "");
  if (last) {
    out.push(`Exam: ${last.score} in ${last.week}${was(prev?.score)}`);
    out.push(`Rounds to ACCEPT: ${last.rounds}${was(prev?.rounds)}. Cost per task: ${last.cost}${was(prev?.cost)}`);
  } else out.push("Exam: none yet");

  const reviews = readJsonl<ReviewEntry>(reviewsPath(root, cfg.memory.dir)).filter((r) => r.source === "model");
  const count = (from: number, to: number) => {
    const xs = reviews.filter((r) => within(r.ts, from, to));
    return `${xs.length}, ${xs.filter((r) => r.verdict === "REJECT").length} rejected`;
  };
  out.push(`Reviews in the last 7 days: ${count(7, 0)} (the 7 days before: ${count(14, 7)})`);

  // The role whose agents failed most in team runs; without one, the role the latest proposal blames.
  const proposals = listProposals(root, cfg);
  const steps = new Map<string, { failed: number; all: number }>();
  for (const run of readRuns(root, cfg).filter((r) => within(r.date, 30))) {
    for (const s of run.steps ?? []) {
      const n = steps.get(s.role) ?? { failed: 0, all: 0 };
      steps.set(s.role, { failed: n.failed + (s.ok ? 0 : 1), all: n.all + 1 });
    }
  }
  const worst = [...steps].filter(([, n]) => n.failed).sort(([, a], [, b]) => b.failed / b.all - a.failed / a.all)[0];
  const blamed = proposals.filter((p) => p.role && within(p.date, 30)).at(-1);
  out.push(
    worst
      ? `Weakest role: ${worst[0]}, ${worst[1].failed} of ${worst[1].all} agent runs failed in 30 days`
      : `Weakest role: ${blamed ? `${blamed.role}, according to proposal ${blamed.id}` : "no evidence in 30 days"}`,
  );

  const gain = (p: (typeof proposals)[number]) => (p.ab?.proposal.score ?? 0) - (p.ab?.baseline.score ?? 0);
  const best = proposals.filter((p) => p.status === "kept" && p.ab).sort((a, b) => gain(b) - gain(a))[0];
  out.push(`Best kept change: ${best ? `${best.title} (${best.ab!.baseline.score} → ${best.ab!.proposal.score})` : "none yet"}`);

  const cutoff = new Date(now.getTime() - 30 * DAY).toISOString().slice(0, 10);
  const lessons = lessonStats(root, cfg);
  const unused = lessons.filter((l) => !l.lastSeen || l.lastSeen < cutoff);
  out.push(`Lessons not relevant for 30 days: ${unused.length} of ${lessons.length}${unused.length ? `, e.g. "${unused[0]!.text}"` : ""}`);

  const pending = proposals.find((p) => p.status === "pending");
  const settling = proposals.find((p) => p.status === "kept" && within(p.ab?.date ?? p.date, cfg.loops.tuning.min_days_between));
  let next = "'agentcrew propose' for this week's one change";
  if (!loadGoldenTasks(root, cfg).length) next = `write golden tasks in ${cfg.eval.dir}/`;
  else if (!last) next = "'agentcrew eval' for a first score";
  else if (pending) next = `read proposal ${pending.id}, then 'agentcrew tune' or 'agentcrew propose --reject'`;
  else if (settling) next = `nothing, '${settling.title}' was kept less than ${cfg.loops.tuning.min_days_between} days ago`;
  out.push(`Next: ${next}`);
  return out.join("\n");
}
