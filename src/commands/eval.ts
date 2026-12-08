import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Usage } from "../adapters/types.js";
import { type Config, ConfigError, HARNESS_IDS, type HarnessId, loadConfig, resolveRoleHarness, roleMode } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { diffForReview, requireGitRepo } from "../core/git.js";
import { type GoldenTask, loadGoldenTasks } from "../core/golden.js";
import { headlessEdit, roleModel, runAgent, runHeadless, selfCommand } from "../core/headless.js";
import { changelogPath, readJsonl, type ReviewEntry, reviewsPath } from "../core/memory.js";
import { formatProofFailure, type ProofResult, runProofs } from "../core/proof.js";
import { loadTeam } from "../core/roles.js";
import { createTeamWorktree, freezeWorktree, removeTeamWorktree, type TeamFile, type TeamWorktree } from "../core/worktree.js";
import { runtimePaths } from "../hooks/handlers.js";
import { Budget, newRunReport, type RunKind, type RunReport, type RunStatus, runGraph } from "./run.js";

/** Why a checklist item failed, in one word: all the proposer of team changes gets to know about it. */
export const CAUSES = ["none", "missing", "wrong", "untested", "out-of-scope", "unverifiable"] as const;

export interface ItemResult {
  n: number;
  item: string;
  pass: boolean;
  evidence: string;
  cause?: (typeof CAUSES)[number];
}

export interface TaskResult {
  task: string;
  title: string;
  /** done = the agent finished and was graded; agent-error = it failed or timed out (what it did is still graded). */
  status: "done" | "agent-error" | "grader-error" | "setup-error" | "invalid";
  error?: string;
  harness: HarnessId;
  model?: string;
  duration_s?: number;
  usage?: Usage;
  proofs_ok?: boolean;
  /** Reviews the team ran during the task, and the REJECTs before the first ACCEPT. */
  reviews?: number;
  rejects_before_accept?: number | null;
  grader?: HarnessId;
  score?: number;
  items?: ItemResult[];
  note?: string;
  worktree?: string;
  /** With --runner: how the graph went. */
  runner?: { kind?: RunKind; status: RunStatus; briefs: number; agents: number };
}

export interface EvalRun {
  id: string;
  label?: string;
  date: string;
  week: string;
  harness: HarnessId;
  tasks: TaskResult[];
  /** Per-task averages. tokens = new input + output; tokens_cached = input read from the prompt cache. */
  summary: { tasks: number; graded: number; score?: number; rounds?: number; cost_usd?: number; tokens?: number; tokens_cached?: number };
}

export interface EvalOptions {
  tasks?: string[];
  harness?: string;
  label?: string;
  keep?: boolean;
  /** Tasks at the same time. Default: eval.parallel. */
  parallel?: number;
  now?: Date;
  /** Command the eval worktrees' hooks call. Default: this agentcrew, run by node. */
  hooksCommand?: string;
  /** Run the whole team graph (agentcrew run) instead of one lead session. */
  runner?: boolean;
  /** Team files changed for this run only (agentcrew tune). The exam itself (tasks, grader, proofs) stays the project's. */
  overlay?: readonly TeamFile[];
  /** Add a row to the scoreboard (default true). */
  scoreboard?: boolean;
  onProgress?: (line: string) => void;
}

const GradeSchema = z.object({
  items: z.array(z.object({ n: z.number().int(), pass: z.boolean(), evidence: z.string(), cause: z.enum(CAUSES).optional().catch(undefined) })),
  note: z.string(),
});
type Grade = z.infer<typeof GradeSchema>;

export const GRADE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["items", "note"],
  properties: {
    items: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["n", "pass", "evidence", "cause"],
        properties: { n: { type: "integer" }, pass: { type: "boolean" }, evidence: { type: "string" }, cause: { type: "string", enum: [...CAUSES] } },
      },
    },
    note: { type: "string" },
  },
};

/** ISO-8601 week, e.g. 2026-W49. */
export function isoWeek(d: Date): string {
  const t = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
  const day = t.getUTCDay() || 7;
  t.setUTCDate(t.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(t.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((t.getTime() - yearStart.getTime()) / 86_400_000 + 1) / 7);
  return `${t.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

export function agentPrompt(task: GoldenTask): string {
  return [
    task.prompt,
    "",
    "---",
    "You are working without a human: nobody will answer questions, so make reasonable choices and note them.",
    "Do the whole task following AGENTS.md (proof, review, team memory). Do not push or publish anything.",
    "When you are done, reply with a short summary of what you changed and how you checked it.",
  ].join("\n");
}

export function gradePrompt(rolePrompt: string, task: GoldenTask, ctx: { proofs: ProofResult[]; diff: string; truncated: boolean; agentSummary?: string; canRun?: boolean }): string {
  const out = [rolePrompt.trim(), "", "---", "", "# Headless grading (agentcrew eval)", ""];
  out.push("These instructions replace any other answer format above. Do not modify any file.");
  if (ctx.canRun) out.push("- You are in a throwaway copy of the project: run commands when an item is about behaviour, instead of guessing from the code.");
  out.push("- Grade each checklist item below: `pass` only if you verified it in the code, the diff or the proof results. An item you cannot verify fails.");
  out.push("- `evidence`: `file:line` or the output that shows it, in one sentence.");
  out.push('- `cause`: why the item fails: "missing" (not done), "wrong" (done, but it does not work), "untested", "out-of-scope" (touched what it must not), "unverifiable". "none" when it passes.');
  out.push("- `note`: one sentence on the overall result.");
  out.push("", `## Task: ${task.title}`, task.prompt, "", "## Checklist");
  task.checklist.forEach((c, i) => out.push(`${i + 1}. ${c}`));
  out.push("", "## Proof commands (run by agentcrew after the agent finished)");
  if (!ctx.proofs.length) out.push("(none configured)");
  else out.push(ctx.proofs.every((p) => p.ok) ? `All pass: ${ctx.proofs.map((p) => `\`${p.command}\``).join(", ")}` : formatProofFailure(ctx.proofs));
  if (ctx.agentSummary) out.push("", "## The agent's own summary (a claim, not evidence)", ctx.agentSummary.slice(0, 3000));
  out.push("", "## The agent's changes", ctx.truncated ? "The diff is cut: read the files yourself for the rest." : "", "```diff", ctx.diff, "```");
  out.push("", "## Answer", "Reply with one JSON object and nothing else:", '{"items": [{"n": 1, "pass": true, "evidence": "...", "cause": "none"}], "note": "..."}');
  return out.join("\n");
}

function leadRole(cfg: Config): string | undefined {
  return Object.entries(cfg.roles).find(([name, r]) => r.enabled && roleMode(name, r) === "main")?.[0];
}

/** REJECTs before the first ACCEPT (null when the team never got an ACCEPT). */
function reviewRounds(entries: ReviewEntry[]): { reviews: number; rejects: number | null } {
  const firstAccept = entries.findIndex((e) => e.verdict === "ACCEPT");
  return { reviews: entries.length, rejects: firstAccept === -1 ? null : entries.slice(0, firstAccept).filter((e) => e.verdict === "REJECT").length };
}

async function runTask(root: string, cfg: Config, task: GoldenTask, harness: HarnessId, opts: EvalOptions): Promise<TaskResult> {
  const result: TaskResult = { task: task.name, title: task.title, status: "done", harness };
  if (task.problems.length) return { ...result, status: "invalid", error: task.problems.join("; ") };

  let wt: TeamWorktree;
  let team: Config;
  try {
    wt = createTeamWorktree(root, cfg, { base: task.base, hooksCommand: opts.hooksCommand ?? selfCommand(), purpose: "eval", overlay: opts.overlay });
  } catch (e) {
    return { ...result, status: "setup-error", error: (e as Error).message };
  }
  try {
    // The team under test is the one in the worktree (current team, plus a proposal's changes).
    try {
      team = loadConfig(wt.dir);
    } catch (e) {
      return { ...result, status: "setup-error", error: `team config: ${(e as Error).message}` };
    }
    const lead = leadRole(team);
    const { model } = lead ? roleModel(team, lead, harness) : {};
    if (model) result.model = model;
    const r = await workAndGrade(root, cfg, team, task, wt, result, opts);
    return opts.keep ? { ...r, worktree: wt.dir } : r;
  } catch (e) {
    // One task that cannot run must not cost the results of the others.
    return { ...result, status: "setup-error", error: (e as Error).message };
  } finally {
    const left = opts.keep ? undefined : removeTeamWorktree(root, wt);
    if (left) opts.onProgress?.(`  could not delete ${left} (still in use by a program the agent started?)`);
  }
}

/** `cfg` is the project's (the exam: grader, proofs); `team` is the team under test (agents, models, setup). */
async function workAndGrade(root: string, cfg: Config, team: Config, task: GoldenTask, wt: TeamWorktree, result: TaskResult, opts: EvalOptions): Promise<TaskResult> {
  const { harness, model } = result;
  const lead = leadRole(team);
  const effort = lead ? roleModel(team, lead, harness).effort : undefined;

  // 0. Dependencies, then freeze: the agent's work is exactly the diff from this commit.
  const setup = task.setup ?? team.headless.setup;
  if (setup.length) {
    opts.onProgress?.(`  setup: ${setup.length} command(s)`);
    const s = await runProofs(setup, { cwd: wt.dir, budgetMs: 20 * 60_000, tailLines: 20 });
    if (s.some((r) => !r.ok)) return { ...result, status: "setup-error", error: `setup failed:\n${formatProofFailure(s)}` };
  }
  const setupCommit = freezeWorktree(wt);

  // 1. The team does the task, with its hooks, in the throwaway worktree: one lead session, or the whole graph.
  const timeoutMin = task.timeoutMin ?? cfg.eval.timeout_min;
  let agentSummary: string | undefined;
  if (opts.runner) {
    const report = newRunReport(`eval-${task.name}`, task.prompt, harness, new Date());
    const started = Date.now();
    await runGraph({ cfg: team, wt, task: task.prompt, lead: harness, budget: new Budget(timeoutMin, team.run.max_tokens, started), report, workerDirs: [], onProgress: (l) => opts.onProgress?.(`  ${l}`) });
    result.runner = { kind: report.kind, status: report.status, briefs: report.briefs.length, agents: report.steps.length };
    Object.assign(result, { duration_s: Math.round((Date.now() - started) / 1000), usage: report.usage });
    if (report.status === "error" || report.status === "budget") Object.assign(result, { status: "agent-error", error: report.error });
    agentSummary = [report.plan?.summary, ...report.briefs.map((b) => b.report && `${b.id}: ${b.report}`)].filter(Boolean).join("\n\n") || undefined;
  } else {
    opts.onProgress?.(`  agent: ${harness}${model ? ` (${model})` : ""} working…`);
    const agent = await runAgent(team, harness, { cwd: wt.dir, prompt: agentPrompt(task), model, effort, ...headlessEdit(team) }, timeoutMin * 60_000, { nested: false });
    Object.assign(result, { duration_s: Math.round(agent.durationMs / 1000), ...(agent.usage ? { usage: agent.usage } : {}) });
    if (agent.ok) agentSummary = agent.value;
    else Object.assign(result, { status: "agent-error", error: agent.error });
  }

  // 2. Facts: what changed (before the proofs, which may leave artifacts), the proofs, the team's own reviews.
  const diff = diffForReview(wt.dir, { base: setupCommit, ignore: runtimePaths(cfg), maxBytes: cfg.review.max_diff_kb * 1024 });
  const v = cfg.hooks.verify_before_stop;
  const proof = task.proof ?? cfg.proof;
  const proofs = proof.length ? await runProofs(proof, { cwd: wt.dir, budgetMs: v.timeout_s * 1000, tailLines: v.tail_lines }) : [];
  const rounds = reviewRounds(readJsonl<ReviewEntry>(reviewsPath(wt.dir, team.memory.dir)).filter((e) => e.source === "model"));
  Object.assign(result, { proofs_ok: proofs.every((p) => p.ok), reviews: rounds.reviews, rejects_before_accept: rounds.rejects });

  // 3. The grader, on the other provider by default.
  const graderRole = cfg.roles.grader?.enabled ? "grader" : undefined;
  const grader = graderRole ? resolveRoleHarness(cfg.roles[graderRole]!, cfg, harness) : harness;
  result.grader = grader;
  if (!diff.files.length) {
    return { ...result, score: 0, items: task.checklist.map((item, i) => ({ n: i + 1, item, pass: false, evidence: "no changes" })), note: "The agent changed nothing." };
  }
  opts.onProgress?.(`  grader: ${grader}…`);
  const rolePrompt = graderRole ? (loadTeam(root, cfg).roles.find((r) => r.name === graderRole)?.prompt ?? "") : "You are the grader.";
  const g = graderRole ? roleModel(cfg, graderRole, grader) : {};
  const canRun = cfg.headless.allow_shell;
  const graded = await runHeadless<Grade>(
    cfg,
    grader,
    {
      cwd: wt.dir,
      prompt: gradePrompt(rolePrompt, task, { proofs, diff: diff.text, truncated: diff.truncated, agentSummary, canRun }),
      model: g.model,
      effort: g.effort,
      schema: GRADE_JSON_SCHEMA,
      tools: canRun ? "verify" : "readonly",
      fullAccess: cfg.headless.codex_sandbox === "danger-full-access",
    },
    (x) => GradeSchema.parse(x),
    cfg.review.timeout_s * 1000,
  );
  if (!graded.ok) return { ...result, status: "grader-error", error: [result.error, `grader: ${graded.error}`].filter(Boolean).join("\n") };
  const byN = new Map(graded.value.items.map((i) => [i.n, i]));
  const items: ItemResult[] = task.checklist.map((item, i) => {
    const g = byN.get(i + 1);
    return { n: i + 1, item, pass: g?.pass === true, evidence: g?.evidence ?? "not graded", ...(g?.cause ? { cause: g.cause } : {}) };
  });
  // Work that leaves the proofs red is not done, whatever the checklist says: that counts as one more failed item.
  const red = proofs.find((p) => !p.ok);
  if (red) items.push({ n: items.length + 1, item: "The proof commands pass", pass: false, evidence: `\`${red.command}\` ${red.timedOut ? "timed out" : `failed with exit code ${red.code}`}`, cause: "wrong" });
  const score = Math.round((100 * items.filter((i) => i.pass).length) / items.length) / 10;
  return { ...result, score, items, note: graded.value.note };
}

const kTok = (n: number) => `${n < 10_000 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;

/** "45k tok + 420k cached · ~$0.49 API": tokens first, since a subscription is not billed per token at API prices. */
export function usageText(u: { cost_usd?: number; tokens?: number; cached?: number }): string {
  const parts: string[] = [];
  if (u.tokens !== undefined) parts.push(`${kTok(u.tokens)} tok${u.cached ? ` + ${kTok(u.cached)} cached` : ""}`);
  if (u.cost_usd !== undefined) parts.push(`~$${u.cost_usd.toFixed(2)} API`);
  return parts.join(" · ");
}

const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : undefined);

export function summarize(tasks: TaskResult[]): EvalRun["summary"] {
  const graded = tasks.filter((t) => t.score !== undefined);
  const costs = tasks.map((t) => t.usage?.cost_usd).filter((c): c is number => c !== undefined);
  const used = tasks.flatMap((t) => (t.usage ? [t.usage] : []));
  // Never accepted: every review was a REJECT, and they all count.
  const rounds = tasks.map((t) => t.rejects_before_accept ?? (t.reviews ? t.reviews : undefined)).filter((r): r is number => typeof r === "number");
  const r1 = (x?: number) => (x === undefined ? undefined : Math.round(x * 10) / 10);
  return {
    tasks: tasks.length,
    graded: graded.length,
    score: r1(avg(graded.map((t) => t.score!))),
    rounds: r1(avg(rounds)),
    cost_usd: costs.length ? Math.round(avg(costs)! * 100) / 100 : undefined,
    tokens: used.length ? Math.round(avg(used.map((u) => u.tokens_in + u.tokens_out))!) : undefined,
    tokens_cached: used.length ? Math.round(avg(used.map((u) => u.tokens_cached))!) : undefined,
  };
}

/** Lessons added and retired in the 7 days before `now`, from the changelog lines written by close / lessons retire. */
export function lessonChurn(changelog: string, now: Date): { added: number; retired: number } {
  const from = new Date(now.getTime() - 7 * 86_400_000).toISOString().slice(0, 10);
  let added = 0;
  let retired = 0;
  for (const line of changelog.split(/\r?\n/)) {
    const m = /^-\s+(\d{4}-\d{2}-\d{2})\s+(?:close|learn|lessons|human)\b/.exec(line);
    if (!m || m[1]! < from) continue;
    added += Number(/\+(\d+) lesson/.exec(line)?.[1] ?? 0);
    retired += Number(/retired (\d+)/.exec(line)?.[1] ?? 0);
  }
  return { added, retired };
}

/**
 * Times the human had to step in over the 7 days before `now`: lessons they added (`agentcrew lessons add`,
 * "human:" lines in the changelog) and team runs handed back to them (needs-human or out of budget).
 */
export function humanCorrections(changelog: string, runs: readonly { date?: string; status?: string }[], now: Date): number {
  const from = now.getTime() - 7 * 86_400_000;
  const fromDay = new Date(from).toISOString().slice(0, 10);
  let n = 0;
  for (const line of changelog.split(/\r?\n/)) {
    const m = /^-\s+(\d{4}-\d{2}-\d{2})\s+human:\s+\+(\d+) lesson/.exec(line);
    if (m && m[1]! >= fromDay) n += Number(m[2]);
  }
  for (const r of runs) {
    const t = typeof r.date === "string" ? Date.parse(r.date) : Number.NaN;
    if (t >= from && t <= now.getTime() && (r.status === "needs-human" || r.status === "budget")) n++;
  }
  return n;
}

export function readRuns(root: string, cfg: Config): Partial<RunReport>[] {
  const dir = join(root, cfg.memory.dir, "runs");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(dir, f), "utf8")) as Partial<RunReport>];
      } catch {
        return [];
      }
    });
}

export function scoreboardRow(run: EvalRun, churn: { added: number; retired: number }, human?: number): string {
  const s = run.summary;
  const cost = usageText({ cost_usd: s.cost_usd, tokens: s.tokens, cached: s.tokens_cached }) || "—";
  const cells = [
    `${run.week}${run.label ? ` · ${run.label}` : ""}`,
    s.score === undefined ? "—" : `${s.score}/10 (${s.graded}/${s.tasks})`,
    s.rounds === undefined ? "—" : String(s.rounds),
    cost,
    human === undefined ? "—" : String(human),
    `+${churn.added} / −${churn.retired}`,
  ];
  return `| ${cells.join(" | ")} |`;
}

/** Appends a row to the scoreboard table (creating the table if the file has none). */
export function appendScoreboardRow(markdown: string | undefined, row: string): string {
  const header = "| Week | Exam score | Rounds to ACCEPT | Cost / task | Human corrections | Lessons +/- |\n|------|-----------:|-----------------:|------------:|------------------:|------------:|";
  const text = (markdown ?? "# Scoreboard\n\n<!-- Written by `agentcrew eval`. Agents must not edit this file. -->\n").replace(/\r\n/g, "\n").replace(/\s*$/, "\n");
  const lines = text.split("\n");
  let last = -1;
  lines.forEach((l, i) => {
    if (l.startsWith("|")) last = i;
  });
  if (last === -1) return `${text}\n${header}\n${row}\n`;
  lines.splice(last + 1, 0, row);
  return lines.join("\n");
}

export async function runEval(root: string, cfg: Config, opts: EvalOptions = {}): Promise<EvalRun> {
  requireGitRepo(root, "agentcrew eval (each task runs in a git worktree)");
  if (opts.harness && !(HARNESS_IDS as readonly string[]).includes(opts.harness)) throw new ConfigError(`--harness: unknown harness '${opts.harness}'`);
  const harness = (opts.harness as HarnessId | undefined) ?? cfg.lead_harness;
  let tasks = loadGoldenTasks(root, cfg);
  if (opts.tasks?.length) {
    const unknown = opts.tasks.filter((t) => !tasks.some((x) => x.name === t));
    if (unknown.length) throw new ConfigError(`Unknown golden task(s): ${unknown.join(", ")} (see '${cfg.eval.dir}/').`);
    tasks = tasks.filter((t) => opts.tasks!.includes(t.name));
  }
  if (!tasks.length) throw new ConfigError(`No golden tasks in ${cfg.eval.dir}/. Ask for one in the chat (skill write-golden-task), see docs/eval.md.`);

  const now = opts.now ?? new Date();
  const stem = `${now.toISOString().slice(0, 19).replace(/:/g, "-")}${opts.label ? `-${opts.label.replace(/[^\w.-]+/g, "_")}` : ""}`;
  const done: TaskResult[] = []; // by task, with holes while several run at once
  const resultsDir = join(root, cfg.eval.results_dir);
  let id: string | undefined;
  // Saved after every task, so an interrupted exam keeps what it already paid for.
  const save = (): EvalRun => {
    if (!id) {
      // Two runs in the same second (or with the same label) must not overwrite each other's report.
      id = stem;
      for (let n = 2; existsSync(join(resultsDir, `${id}.json`)); n++) id = `${stem}-${n}`;
    }
    const results = done.filter(Boolean);
    const run: EvalRun = { id, ...(opts.label ? { label: opts.label } : {}), date: now.toISOString(), week: isoWeek(now), harness, tasks: results, summary: summarize(results) };
    mkdirSync(resultsDir, { recursive: true });
    writeFileSync(join(resultsDir, `${id}.json`), `${JSON.stringify(run, null, 2)}\n`);
    return run;
  };
  let run!: EvalRun;
  const parallel = Math.min(opts.parallel ?? cfg.eval.parallel, tasks.length);
  const queue = tasks.entries(); // shared: each lane takes the next task
  const lane = async () => {
    for (const [i, task] of queue) {
      const say = (l: string) => opts.onProgress?.(parallel > 1 ? `${task.name}: ${l.trim()}` : l);
      opts.onProgress?.(`[${i + 1}/${tasks.length}] ${task.name}`);
      const r = await runTask(root, cfg, task, harness, { ...opts, onProgress: say });
      say(`  → ${r.score !== undefined ? `${r.score}/10` : r.status}${r.error ? ` (${r.error.split("\n")[0]})` : ""}`);
      done[i] = r;
      run = save();
    }
  };
  await Promise.all(Array.from({ length: parallel }, lane));
  if (opts.scoreboard !== false) addScoreboardRow(root, cfg, run);
  return run;
}

export function addScoreboardRow(root: string, cfg: Config, run: EvalRun): void {
  const board = join(root, cfg.memory.dir, "scoreboard.md");
  const changelog = readText(changelogPath(root, cfg.memory.dir)) ?? "";
  const when = new Date(run.date);
  const row = scoreboardRow(run, lessonChurn(changelog, when), humanCorrections(changelog, readRuns(root, cfg), when));
  mkdirSync(dirname(board), { recursive: true });
  writeFileSync(board, appendScoreboardRow(readText(board), row));
}

export function formatEval(run: EvalRun, cfg: Config): string {
  const out = [`agentcrew eval ${run.id} (team on ${run.harness})`, ""];
  for (const t of run.tasks) {
    const head = t.score !== undefined ? `${t.score}/10` : t.status.toUpperCase();
    const extra = [
      t.duration_s !== undefined ? `${t.duration_s}s` : "",
      t.usage ? usageText({ cost_usd: t.usage.cost_usd, tokens: t.usage.tokens_in + t.usage.tokens_out, cached: t.usage.tokens_cached }) : "",
      t.reviews ? `${t.reviews} review(s)` : "",
      t.proofs_ok === false ? "proof RED" : "",
    ].filter(Boolean);
    out.push(`- ${t.task}: ${head}${extra.length ? `  (${extra.join(", ")})` : ""}`);
    for (const i of t.items?.filter((x) => !x.pass) ?? []) out.push(`    ✘ ${i.n}. ${i.item} — ${i.evidence}`);
    if (t.note) out.push(`    ${t.note}`);
    if (t.error) out.push(`    ${t.error.split("\n").slice(0, 4).join("\n    ")}`);
    if (t.worktree) out.push(`    worktree kept: ${t.worktree}`);
  }
  const s = run.summary;
  out.push("", `Score ${s.score ?? "—"}/10 over ${s.graded}/${s.tasks} graded task(s).`);
  out.push(`Report: ${cfg.eval.results_dir}/${run.id}.json · row added to ${cfg.memory.dir}/scoreboard.md`);
  return out.join("\n");
}

export function formatTaskList(tasks: GoldenTask[], cfg: Config): string {
  if (!tasks.length) return `No golden tasks in ${cfg.eval.dir}/ yet: ask for one in the chat (skill write-golden-task).`;
  return tasks
    .map((t) => {
      const meta = [`${t.checklist.length} item(s)`, t.base ? `base ${t.base}` : "", t.timeoutMin ? `${t.timeoutMin} min` : ""].filter(Boolean).join(", ");
      return `${t.problems.length ? "✘" : "✔"} ${t.name} — ${t.title} (${meta})${t.problems.map((p) => `\n    ${p}`).join("")}`;
    })
    .join("\n");
}
