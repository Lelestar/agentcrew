import { z } from "zod";
import { type Config, ConfigError, detectCurrentHarness, HARNESS_IDS, type HarnessId, resolveRoleHarness } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { roleModel, runHeadless } from "../core/headless.js";
import {
  appendChangelog,
  editLessons,
  type FailureEntry,
  failuresPath,
  lessonsPath,
  readJsonl,
  readLessons,
  recordLessons,
  type ReviewEntry,
  reviewsPath,
  writeLessons,
} from "../core/memory.js";
import { loadTeam } from "../core/roles.js";
import { readLastClose, writeLastClose } from "../core/state.js";

const AnswerSchema = z.object({
  add: z.array(z.string()),
  retire: z.array(z.number().int()),
  notes: z.string(),
});
type Answer = z.infer<typeof AnswerSchema>;

export const CLOSE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["add", "retire", "notes"],
  properties: {
    add: { type: "array", items: { type: "string" } },
    retire: { type: "array", items: { type: "integer" } },
    notes: { type: "string" },
  },
};

export interface CloseOptions {
  /** ISO date or timestamp: only look at failures and reviews after it. Default: the last close on this machine. */
  since?: string;
  dryRun?: boolean;
  via?: string;
  env?: NodeJS.ProcessEnv;
  now?: Date;
}

export interface CloseReport {
  status: "nothing" | "applied" | "dry-run" | "error";
  since: string;
  scribe?: HarnessId;
  model?: string;
  inputs: { failures: number; reviewLessons: number };
  added: string[];
  retired: string[];
  notes?: string;
  warning?: string;
  error?: string;
}

/** How far back the scribe counts repeats: a mistake made once per session would never be seen twice otherwise. */
const REPEAT_DAYS = 30;

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);

export function closePrompt(rolePrompt: string, ctx: { active: string[]; failures: FailureEntry[]; reviews: ReviewEntry[]; earlier?: { failures: FailureEntry[]; reviews: ReviewEntry[] }; maxNew: number }): string {
  const out = [rolePrompt.trim(), "", "---", "", "# Headless scribe pass (agentcrew close)", ""];
  out.push("These instructions replace any other output format above. Do not edit any file: agentcrew applies your answer.");
  out.push(`- \`add\`: at most ${ctx.maxNew} new lessons, each one specific and checkable, in the form: when <situation>, do <action>, because <evidence>. Write the rule only (no date, no bullet).`);
  out.push('- Add a lesson only for a mistake seen at least twice below, and at least once among the new entries. "Earlier entries" are there to count repeats. Skip typos and environment problems.');
  out.push("- Prefer sharpening an existing lesson: retire it and add the better wording. Never add a near-duplicate of an active lesson.");
  out.push("- `retire`: numbers of active lessons that are wrong, superseded, duplicated or contradicted by a new one ([] if none).");
  out.push("- `notes`: one line on what you changed and why (or why nothing).");
  out.push("", "## Active lessons");
  if (ctx.active.length) ctx.active.forEach((l, i) => out.push(`${i + 1}. ${l}`));
  else out.push("(none yet)");
  const reviewLine = (r: ReviewEntry) => `- ${r.ts.slice(0, 10)} ${r.reviewer}: LESSON: ${r.lesson} (review: ${clip(r.summary, 200)})`;
  out.push("", "## New reviewer lessons (from REJECT reviews)");
  if (ctx.reviews.length) out.push(...ctx.reviews.map(reviewLine));
  else out.push("(none)");
  out.push("", "## New failed commands (from the failure ledger)");
  if (ctx.failures.length) {
    for (const f of ctx.failures) out.push(`- ${f.ts.slice(0, 16)} [${f.harness}] \`${clip(f.command, 200)}\` (${f.detection}): ${clip(f.output_tail.replace(/\s+/g, " "), 300)}`);
  } else {
    out.push("(none)");
  }
  const old = ctx.earlier;
  if (old && old.failures.length + old.reviews.length) {
    out.push("", `## Earlier entries (last ${REPEAT_DAYS} days, already closed)`, ...old.reviews.map(reviewLine));
    for (const f of old.failures) out.push(`- ${f.ts.slice(0, 10)} \`${clip(f.command, 120)}\`: ${clip(f.output_tail.replace(/\s+/g, " "), 120)}`);
  }
  out.push("", "## Answer", 'Reply with one JSON object and nothing else: {"add": ["rule"], "retire": [2], "notes": "..."}');
  return out.join("\n");
}

export async function close(root: string, cfg: Config, opts: CloseOptions = {}): Promise<CloseReport> {
  const now = opts.now ?? new Date();
  const roleName = cfg.close.role;
  if (!cfg.roles[roleName]?.enabled) throw new ConfigError(`close.role is '${roleName}' but crew.config.yaml has no enabled role with that name.`);
  const pendingFrom = readLastClose(root) ?? new Date(now.getTime() - cfg.close.since_days * 86_400_000).toISOString();
  const sinceInput = opts.since ?? pendingFrom;
  const sinceMs = Date.parse(sinceInput);
  if (Number.isNaN(sinceMs)) throw new ConfigError(`--since: not a date: '${sinceInput}'`);
  const since = new Date(sinceMs).toISOString();
  // A pass that starts later than the last close leaves entries unread: the next close must still see them.
  const markClosed = () => {
    if (!(sinceMs > Date.parse(pendingFrom))) writeLastClose(root, now.toISOString());
  };
  const after = (ts: unknown) => typeof ts === "string" && Date.parse(ts) > sinceMs;
  const before = (ts: unknown) => typeof ts === "string" && Date.parse(ts) <= sinceMs && Date.parse(ts) > now.getTime() - REPEAT_DAYS * 86_400_000;

  const allFailures = readJsonl<FailureEntry>(failuresPath(root, cfg.memory.dir));
  const allReviews = readJsonl<ReviewEntry>(reviewsPath(root, cfg.memory.dir)).filter((r) => r.verdict === "REJECT" && r.lesson);
  const failures = allFailures.filter((f) => after(f.ts)).slice(-40);
  const reviews = allReviews.filter((r) => after(r.ts));
  const earlier = { failures: allFailures.filter((f) => before(f.ts)).slice(-40), reviews: allReviews.filter((r) => before(r.ts)).slice(-20) };
  const report: CloseReport = { status: "nothing", since, inputs: { failures: failures.length, reviewLessons: reviews.length }, added: [], retired: [] };
  if (!failures.length && !reviews.length) {
    if (!opts.dryRun) markClosed();
    return report;
  }

  if (opts.via && !(HARNESS_IDS as readonly string[]).includes(opts.via)) throw new ConfigError(`--via: unknown harness '${opts.via}' (expected ${HARNESS_IDS.join(" or ")})`);
  const from = detectCurrentHarness(opts.env ?? process.env);
  const scribe = (opts.via as HarnessId | undefined) ?? resolveRoleHarness(cfg.roles[roleName]!, cfg, from ?? cfg.lead_harness);
  const { model, effort } = roleModel(cfg, roleName, scribe);
  const role = loadTeam(root, cfg).roles.find((r) => r.name === roleName)!;
  const active = readLessons(root, cfg.memory.dir).active.map((l) => l.text);
  const outcome = await runHeadless<Answer>(
    cfg,
    scribe,
    { cwd: root, prompt: closePrompt(role.prompt, { active, failures, reviews, earlier, maxNew: cfg.memory.max_new_per_run }), model, effort, schema: CLOSE_JSON_SCHEMA, tools: "none" },
    (v) => AnswerSchema.parse(v),
    cfg.close.timeout_s * 1000,
  );
  Object.assign(report, { scribe, model });
  if (!outcome.ok) return { ...report, status: "error", error: outcome.error };

  const a = outcome.value;
  const known = new Set(active.map((l) => l.trim().toLowerCase()));
  const added = [...new Set(a.add.map((l) => l.replace(/^[-*]\s*/, "").replace(/\s+/g, " ").trim()))]
    .filter((l) => l && !known.has(l.toLowerCase()))
    .slice(0, cfg.memory.max_new_per_run);
  const retired = [...new Set(a.retire)].map((n) => active[n - 1]).filter((l): l is string => !!l);
  Object.assign(report, { added, retired, notes: a.notes });
  const after_ = active.length - retired.length + added.length;
  if (after_ > cfg.memory.max_active_lessons) {
    report.warning = `${after_} active lessons, over the cap of ${cfg.memory.max_active_lessons}: run 'agentcrew lessons retire'.`;
  }
  if (opts.dryRun) return { ...report, status: "dry-run" };

  const date = now.toISOString().slice(0, 10);
  let revert = "";
  if (added.length || retired.length) {
    revert = ` Revert: agentcrew revert ${recordLessons(root, cfg.memory.dir, "close", { added, retired }, now)}`;
    const text = readText(lessonsPath(root, cfg.memory.dir)) ?? "# Team lessons\n\n## Active\n\n## Retired\n";
    writeLessons(root, cfg.memory.dir, editLessons(text, { add: added.map((t) => ({ date, text: t })), retire: retired }));
  }
  appendChangelog(
    root,
    cfg.memory.dir,
    `${date} close (scribe on ${scribe}): +${added.length} lesson(s), retired ${retired.length}. ${a.notes.replace(/\s+/g, " ").trim()}${revert}`,
  );
  markClosed();
  return { ...report, status: "applied" };
}

export function formatClose(r: CloseReport, cfg: Config): string {
  const head = `agentcrew close: since ${r.since.slice(0, 16).replace("T", " ")}, ${r.inputs.failures} failed command(s), ${r.inputs.reviewLessons} reviewer lesson(s).`;
  if (r.status === "nothing") return `${head}\nNothing to learn from.`;
  if (r.status === "error") return `${head}\nERROR — the scribe could not run on ${r.scribe}:\n${r.error}`;
  const out = [head, `Scribe: ${r.scribe}${r.model ? ` (${r.model})` : ""}. ${r.notes ?? ""}`.trim()];
  for (const l of r.added) out.push(`  + ${l}`);
  for (const l of r.retired) out.push(`  - ${l}`);
  if (!r.added.length && !r.retired.length) out.push("  (no change to the lessons)");
  if (r.warning) out.push(`! ${r.warning}`);
  out.push(
    r.status === "dry-run"
      ? "Dry run: nothing written."
      : `Written to ${cfg.memory.dir}/lessons.md and ${cfg.memory.dir}/changelog.md. Review with 'git diff ${cfg.memory.dir}/' and keep or revert.`,
  );
  return out.join("\n");
}
