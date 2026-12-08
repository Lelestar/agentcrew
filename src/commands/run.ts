import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Usage } from "../adapters/types.js";
import { type Config, ConfigError, findConfigFile, HARNESS_IDS, type HarnessId, resolveRoleHarness, roleMode } from "../core/config.js";
import { git, gitPaths, requireGitRepo, snapshotTree, statusEntries, untrackedFiles } from "../core/git.js";
import { expandBraces, matchesGlob, protectedBy } from "../core/glob.js";
import { addUsage, type HeadlessOutcome, headlessEdit, missingCli, roleModel, runAgent, runHeadless, selfCommand } from "../core/headless.js";
import { readLessons, recentLessons } from "../core/memory.js";
import { formatProofFailure, runProofs } from "../core/proof.js";
import { CREW_DIR, loadTeam } from "../core/roles.js";
import { addSiblingWorktree, AGENTCREW_IDENTITY, createTeamWorktree, freezeWorktree, removeTeamWorktree, type TeamWorktree } from "../core/worktree.js";
import { runtimePaths } from "../hooks/handlers.js";
import { close } from "./close.js";
import { review, type ReviewIssue, type ReviewReport } from "./review.js";

export const RUN_KINDS = ["question", "fix", "feature"] as const;
export type RunKind = (typeof RUN_KINDS)[number];

/** answered/planned/accepted end well; needs-human, budget and no-changes hand over to the human; error = could not run. */
export type RunStatus = "answered" | "planned" | "accepted" | "needs-human" | "budget" | "no-changes" | "error";

const RouteSchema = z.object({ kind: z.enum(RUN_KINDS), reason: z.string() });
export const ROUTE_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["kind", "reason"],
  properties: { kind: { type: "string", enum: [...RUN_KINDS] }, reason: { type: "string" } },
};

const BriefSchema = z.object({
  id: z.string().min(1),
  title: z.string().min(1),
  goal: z.string().min(1),
  owns: z.array(z.string().min(1)).min(1),
  must_not_touch: z.array(z.string()),
  done_means: z.array(z.string()),
});
export type Brief = z.infer<typeof BriefSchema>;
const PlanSchema = z.object({ summary: z.string(), briefs: z.array(BriefSchema).min(1) });
type Plan = z.infer<typeof PlanSchema>;

const strArray = { type: "array", items: { type: "string" } };
export const PLAN_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["summary", "briefs"],
  properties: {
    summary: { type: "string" },
    briefs: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "goal", "owns", "must_not_touch", "done_means"],
        properties: { id: { type: "string" }, title: { type: "string" }, goal: { type: "string" }, owns: strArray, must_not_touch: strArray, done_means: strArray },
      },
    },
  },
};

export interface RunStep {
  role: string;
  step: string;
  harness: HarnessId;
  model?: string;
  ok: boolean;
  duration_s: number;
  usage?: Usage;
  error?: string;
}

export interface BriefResult {
  id: string;
  title: string;
  /** conflict = its commit did not apply on top of the earlier briefs (the lead integrates it). */
  status: "done" | "agent-error" | "no-changes" | "conflict" | "skipped";
  files: string[];
  /** Files the worker changed outside the ones it owns: taken out of its commit and handed to the lead. */
  dropped: string[];
  commit?: string;
  /** The worker's own final message (a claim, not evidence). */
  report?: string;
  error?: string;
}

export interface RunReview {
  round: number;
  verdict: ReviewReport["verdict"];
  reviewer?: HarnessId;
  summary: string;
  issues: ReviewIssue[];
  lesson?: string;
  error?: string;
}

export interface RunReport {
  id: string;
  task: string;
  date: string;
  /** Harness of the lead; workers and critic follow their roles' `harness`. */
  harness: HarnessId;
  kind?: RunKind;
  route_reason?: string;
  status: RunStatus;
  answer?: string;
  plan?: Plan;
  briefs: BriefResult[];
  reviews: RunReview[];
  steps: RunStep[];
  usage: Usage;
  duration_s: number;
  /** Where the work starts from: a commit of the project's files at the start, or HEAD when nothing was uncommitted. */
  base?: string;
  uncommitted?: boolean;
  /** The files the team changed, and its work as one commit on top of `base` (refs/crew/<id>). */
  files?: string[];
  result?: string;
  /** Accepted work applied to the project's files, not committed. */
  applied?: boolean;
  /** Otherwise the branch that holds it. */
  branch?: string;
  close?: { status: string; added: string[]; retired: string[]; error?: string };
  notes: string[];
  error?: string;
  worktree?: string;
}

/** Time and token budget of one run, checked before every agent starts. */
export class Budget {
  private readonly deadline: number;
  constructor(
    private readonly minutes: number,
    private readonly maxTokens?: number,
    start = Date.now(),
  ) {
    this.deadline = start + minutes * 60_000;
  }
  remainingMs(): number {
    return this.deadline - Date.now();
  }
  /** Why no further agent may start, or undefined. */
  exhausted(used: Usage): string | undefined {
    if (this.remainingMs() < 60_000) return `the time budget of ${this.minutes} min is used up`;
    if (this.maxTokens && used.tokens_in + used.tokens_out >= this.maxTokens) return `the token budget of ${this.maxTokens} tokens is used up`;
    return undefined;
  }
}

/** Shared state of one graph run, in a frozen team worktree (the integration worktree). */
export interface GraphContext {
  cfg: Config;
  wt: TeamWorktree;
  task: string;
  /** Harness of the lead. */
  lead: HarnessId;
  /** Skip the router. */
  kind?: RunKind;
  /** Stop after the plan. */
  planOnly?: boolean;
  budget: Budget;
  report: RunReport;
  /** Sibling worktrees the workers used (their team memory is collected at the end). */
  workerDirs: string[];
  onProgress?: (line: string) => void;
}

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const firstLine = (s: string) => s.trim().split(/\r?\n/)[0]!.replace(/^#+\s*/, "").trim();

const isGlob = (p: string) => /[*?]/.test(p);
const ownedPatterns = (owns: readonly string[]) => owns.flatMap((raw) => expandBraces(raw.replace(/\\/g, "/").replace(/^\.\//, "")));

/** Whether `file` falls under one of a brief's `owns` entries (glob, file or folder). */
export function ownsFile(owns: readonly string[], file: string): boolean {
  const f = file.replace(/\\/g, "/").replace(/^\.\//, "");
  return ownedPatterns(owns).some((p) => {
    if (isGlob(p)) return matchesGlob(f, p.endsWith("/") ? `${p}**` : p);
    return f === p || f.startsWith(p.endsWith("/") ? p : `${p}/`);
  });
}

/** Briefs whose `owns` share a literal path (workers would edit the same file in parallel). */
export function overlappingBriefs(briefs: readonly Brief[]): [string, string][] {
  const out: [string, string][] = [];
  for (let i = 0; i < briefs.length; i++) {
    for (let j = i + 1; j < briefs.length; j++) {
      const a = briefs[i]!;
      const b = briefs[j]!;
      const literal = (x: Brief, y: Brief) => ownedPatterns(x.owns).some((p) => !isGlob(p) && ownsFile(y.owns, p));
      if (literal(a, b) || literal(b, a)) out.push([a.id, b.id]);
    }
  }
  return out;
}

/** Brief ids as short unique slugs, so they can name worktrees and commits. */
export function normalizeBriefs(briefs: readonly Brief[]): Brief[] {
  const seen = new Set<string>();
  return briefs.map((b, i) => {
    let id = b.id.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 24) || `brief-${i + 1}`;
    while (seen.has(id)) id = `${id}-${i + 1}`;
    seen.add(id);
    return { ...b, id };
  });
}

// ---------------------------------------------------------------- prompts

const HEADLESS_NOTE = "You are working without a human: nobody will answer questions, so make reasonable choices and say which.";

function lessonsBlock(lessons: readonly string[]): string[] {
  return lessons.length ? ["", "## Team lessons (follow them)", ...lessons.map((l) => `- ${l}`)] : [];
}

export function routePrompt(rolePrompt: string, task: string): string {
  return [
    rolePrompt.trim() || "You are the router.",
    "",
    "---",
    "# Route this request (agentcrew run)",
    "Classify the request below as `question`, `fix` or `feature`. Do not modify any file.",
    "",
    "## Request",
    task,
    "",
    "## Answer",
    'Reply with one JSON object and nothing else: {"kind": "question" | "fix" | "feature", "reason": "one sentence"}',
  ].join("\n");
}

export function questionPrompt(rolePrompt: string, task: string, lessons: readonly string[]): string {
  return [
    rolePrompt.trim(),
    "",
    "---",
    "# Question (agentcrew run)",
    "Answer the question below from the code of this repository. Do not modify any file.",
    "Cite `file:line` for every claim, and mark what you could not check as **not verified**.",
    ...lessonsBlock(lessons),
    "",
    "## Question",
    task,
  ].join("\n");
}

export function planPrompt(rolePrompt: string, task: string, ctx: { lessons: readonly string[]; maxBriefs: number; proof: readonly string[] }): string {
  return [
    rolePrompt.trim(),
    "",
    "---",
    "# Plan this feature (agentcrew run)",
    "These instructions replace any other answer format above. Read the code you need; do not modify any file.",
    `Write between 1 and ${ctx.maxBriefs} briefs, one per worker. Workers start from the same code, run in parallel and never see each other's work:`,
    "- `owns`: the files or folders (globs allowed) the worker may change. Briefs must not share a file. Put a change several parts need (a shared type, an index, a registry) in the one brief that owns it, and describe it precisely in the other briefs' goals.",
    "- `must_not_touch`: files the worker must leave alone, even if tempting.",
    "- `done_means`: checks the critic can verify from the diff (behaviour, tests, docs). Every brief must leave the proof commands green on its own.",
    "- `goal`: everything the worker needs, as for a new teammate: what to change, where, and the expected behaviour. Name the tests to add.",
    "- `id`: a short slug; `title`: one line.",
    "Prefer fewer, larger briefs over many small ones: one brief is fine for a contained change.",
    ctx.proof.length ? `Proof commands: ${ctx.proof.map((p) => `\`${p}\``).join(", ")}.` : "No proof commands are configured.",
    ...lessonsBlock(ctx.lessons),
    "",
    "## Feature",
    task,
    "",
    "## Answer",
    'Reply with one JSON object and nothing else: {"summary": "the plan in two sentences", "briefs": [{"id": "...", "title": "...", "goal": "...", "owns": ["src/a.ts"], "must_not_touch": [], "done_means": ["..."]}]}',
  ].join("\n");
}

function briefBlock(b: Brief): string[] {
  const list = (xs: readonly string[]) => (xs.length ? xs.map((x) => `- ${x}`) : ["- (none)"]);
  return [`## Brief ${b.id}: ${b.title}`, "", "### Goal", b.goal, "", "### Owns (the only files you may change)", ...list(b.owns), "", "### Must not touch", ...list(b.must_not_touch), "", "### Done means", ...list(b.done_means)];
}

export function workerPrompt(rolePrompt: string, brief: Brief, task: string): string {
  return [
    rolePrompt.trim(),
    "",
    "---",
    "# Your brief (agentcrew run)",
    HEADLESS_NOTE,
    "Other workers change other files at the same time: do not change files outside \"Owns\"; such changes are dropped. If your brief cannot be done without them, do what you can and say exactly what is missing.",
    "Do not commit, push or publish. When you are done, reply with what changed (`file:line`), the proof output and anything not verified.",
    "",
    ...briefBlock(brief),
    "",
    "## The whole request, for context only",
    task,
  ].join("\n");
}

export function integratePrompt(rolePrompt: string, task: string, ctx: { maxFiles?: number; conflicts: BriefResult[]; dropped: { brief: BriefResult; diff: string }[] }): string {
  const out = [
    rolePrompt.trim(),
    "",
    "---",
    "# Integrate the workers' changes (agentcrew run)",
    HEADLESS_NOTE,
    "The workers' briefs are done and their commits are applied here, except for the points below. Make the combined change complete and the proof commands green.",
    ctx.maxFiles ? `Edit as few files as possible: your contract allows ${ctx.maxFiles} file(s). Do not commit, push or publish.` : "Do not commit, push or publish.",
    "Reply with what you changed (`file:line`) and anything not verified.",
  ];
  for (const c of ctx.conflicts) out.push("", `## Brief ${c.id} (${c.title}) did not apply`, `Its commit ${c.commit} conflicts with an earlier brief. See it with \`git show ${c.commit}\` and bring in what is still needed.`);
  for (const d of ctx.dropped) {
    out.push("", `## Brief ${d.brief.id} (${d.brief.title}) changed files it does not own`, `These changes were taken out: ${d.brief.dropped.join(", ")}. Apply what the feature needs.`, "```diff", clip(d.diff, 20_000), "```");
    if (d.brief.report) out.push("The worker said:", clip(d.brief.report, 2000));
  }
  out.push("", "## The request", task);
  return out.join("\n");
}

export function fixPrompt(rolePrompt: string, ctx: { brief?: Brief; issues: readonly ReviewIssue[]; review: RunReview; proofOutput?: string; task: string; maxFiles?: number }): string {
  const out = [
    rolePrompt.trim(),
    "",
    "---",
    `# Fix round after a REJECT (agentcrew run, review ${ctx.review.round})`,
    HEADLESS_NOTE,
    `The critic (${ctx.review.reviewer ?? "reviewer"}) rejected the combined change: ${ctx.review.summary}`,
    "Fix the points below. Never weaken, skip or delete a test to get green. Do not commit, push or publish.",
    ctx.brief ? "Stay inside the files your brief owns." : ctx.maxFiles ? `Edit as few files as possible: your contract allows ${ctx.maxFiles} file(s).` : "",
    "Reply with what you changed (`file:line`) and the proof output.",
    "",
    "## Fixes",
  ];
  ctx.issues.forEach((i, n) => out.push(`${n + 1}. ${i.file}${i.line ? `:${i.line}` : ""}: ${i.problem}`, `   expected: ${i.fix}`));
  if (ctx.proofOutput) out.push("", "## Output of the proof commands", "```", ctx.proofOutput, "```");
  if (ctx.review.lesson) out.push("", `LESSON from the critic: ${ctx.review.lesson}`);
  if (ctx.brief) out.push("", ...briefBlock(ctx.brief));
  out.push("", "## The whole request, for context", ctx.task);
  return out.filter((l, i, a) => !(l === "" && a[i - 1] === "")).join("\n");
}

// ---------------------------------------------------------------- the graph

function roleName(cfg: Config, wanted: "lead" | "router" | "worker"): string | undefined {
  if (wanted === "lead") return Object.entries(cfg.roles).find(([n, r]) => r.enabled && roleMode(n, r) === "main")?.[0];
  return cfg.roles[wanted]?.enabled ? wanted : undefined;
}

class Graph {
  private readonly prompts: Map<string, string>;
  private readonly lessons: string[];
  /** What each worker changed outside its files, before it was taken out (for the lead). */
  private readonly droppedDiffs = new Map<string, string>();
  /** Work an agent did not finish, by brief id ("" = the lead). While any is left, the run cannot end as accepted. */
  private readonly unfinished = new Map<string, string>();
  readonly dir: string;
  readonly base: string;

  constructor(private readonly ctx: GraphContext) {
    this.dir = ctx.wt.dir;
    if (!ctx.wt.setupCommit) throw new Error("the worktree must be frozen before the team starts");
    this.base = ctx.wt.setupCommit;
    this.prompts = new Map(loadTeam(this.dir, ctx.cfg).roles.map((r) => [r.name, r.prompt]));
    this.lessons = recentLessons(readLessons(this.dir, ctx.cfg.memory.dir), ctx.cfg.hooks.inject_lessons.max).map((l) => l.text);
  }

  private get cfg(): Config {
    return this.ctx.cfg;
  }
  private get report(): RunReport {
    return this.ctx.report;
  }
  private progress(line: string): void {
    this.ctx.onProgress?.(line);
  }
  private prompt(role: string | undefined): string {
    return (role && this.prompts.get(role)) ?? "";
  }
  private harnessOf(role: string | undefined): HarnessId {
    const r = role ? this.cfg.roles[role] : undefined;
    return r ? resolveRoleHarness(r, this.cfg, this.ctx.lead) : this.ctx.lead;
  }

  private record(role: string, step: string, out: HeadlessOutcome<unknown>): void {
    this.report.steps.push({
      role,
      step,
      harness: out.harness,
      ...(out.model ? { model: out.model } : {}),
      ok: out.ok,
      duration_s: Math.round(out.durationMs / 1000),
      ...(out.usage ? { usage: out.usage } : {}),
      ...(out.ok ? {} : { error: out.error }),
    });
    addUsage(this.report.usage, out.usage);
  }

  /** Why the run must stop now (budget), recorded on the report. */
  private stopped(): boolean {
    const why = this.ctx.budget.exhausted(this.report.usage);
    if (!why) return false;
    this.report.status = "budget";
    this.report.error = `Stopped: ${why}.`;
    return true;
  }

  private budgetStop(): boolean {
    return this.report.status === "budget";
  }

  private timeout(): number {
    return Math.max(60_000, this.ctx.budget.remainingMs());
  }

  private async ask<T>(role: string | undefined, step: string, prompt: string, parse: (v: unknown) => T, schema: Record<string, unknown>, effort?: "low"): Promise<HeadlessOutcome<T>> {
    const harness = this.harnessOf(role);
    const m = role ? roleModel(this.cfg, role, harness) : {};
    const out = await runHeadless<T>(this.cfg, harness, { cwd: this.dir, prompt, model: m.model, effort: effort ?? m.effort, schema, tools: "readonly" }, parse, this.timeout());
    this.record(role ?? "lead", step, out);
    return out;
  }

  /** An agent that edits files in `cwd`, with the team hooks (lessons, guardrails, failure ledger, proof on stop). */
  private async work(role: string | undefined, step: string, cwd: string, prompt: string, harness = this.harnessOf(role)): Promise<HeadlessOutcome<string>> {
    const m = role ? roleModel(this.cfg, role, harness) : {};
    this.progress(`  ${step}: ${harness}${m.model ? ` (${m.model})` : ""}…`);
    const out = await runAgent(this.cfg, harness, { cwd, prompt, model: m.model, effort: m.effort, ...headlessEdit(this.cfg) }, this.timeout(), { nested: false });
    this.record(role ?? "lead", step, out);
    return out;
  }

  async run(): Promise<void> {
    const leadRole = roleName(this.cfg, "lead");

    // 1. Router: question, small fix or feature.
    let kind = this.ctx.kind;
    if (!kind) {
      if (this.stopped()) return;
      const router = roleName(this.cfg, "router");
      this.progress(`route: ${this.harnessOf(router ?? leadRole)}…`);
      const r = await this.ask(router ?? leadRole, "route", routePrompt(this.prompt(router), this.ctx.task), (v) => RouteSchema.parse(v), ROUTE_JSON_SCHEMA, router ? undefined : "low");
      if (!r.ok) return this.fail(`The router could not run: ${r.error}`);
      kind = r.value.kind;
      this.report.route_reason = r.value.reason;
    }
    this.report.kind = kind;
    this.progress(`  → ${kind}${this.report.route_reason ? `: ${this.report.route_reason}` : ""}`);

    // 2. Question: the lead answers, nothing changes.
    if (kind === "question") {
      if (this.stopped()) return;
      const harness = this.harnessOf(leadRole);
      const m = leadRole ? roleModel(this.cfg, leadRole, harness) : {};
      this.progress(`answer: ${harness}…`);
      const a = await runAgent(this.cfg, harness, { cwd: this.dir, prompt: questionPrompt(this.prompt(leadRole), this.ctx.task, this.lessons), model: m.model, effort: m.effort, tools: "readonly" }, this.timeout());
      this.record(leadRole ?? "lead", "answer", a);
      if (!a.ok) return this.fail(`The lead could not answer: ${a.error}`);
      this.report.status = "answered";
      this.report.answer = a.value;
      return;
    }

    // 3. Briefs: the lead plans a feature; a small fix goes to one worker without a lead.
    let briefs: Brief[];
    if (kind === "fix") {
      briefs = [{ id: "fix", title: firstLine(this.ctx.task), goal: this.ctx.task, owns: ["**"], must_not_touch: [], done_means: ["The request is done and the proof commands pass."] }];
    } else {
      if (this.stopped()) return;
      this.progress(`plan: ${this.harnessOf(leadRole)}…`);
      const proof = this.cfg.proof.map((p) => (typeof p === "string" ? p : p.run));
      const p = await this.ask(leadRole, "plan", planPrompt(this.prompt(leadRole), this.ctx.task, { lessons: this.lessons, maxBriefs: this.cfg.run.max_briefs, proof }), (v) => PlanSchema.parse(v), PLAN_JSON_SCHEMA);
      if (!p.ok) return this.fail(`The lead could not plan: ${p.error}`);
      briefs = normalizeBriefs(p.value.briefs);
      if (briefs.length > this.cfg.run.max_briefs) {
        this.report.notes.push(`The lead wrote ${briefs.length} briefs; only the first ${this.cfg.run.max_briefs} (run.max_briefs) were run.`);
        briefs = briefs.slice(0, this.cfg.run.max_briefs);
      }
      for (const [a, b] of overlappingBriefs(briefs)) this.report.notes.push(`Briefs ${a} and ${b} own the same files: expect a conflict for the lead to integrate.`);
      this.report.plan = { summary: p.value.summary, briefs };
      this.progress(`  → ${briefs.length} brief(s): ${briefs.map((b) => b.id).join(", ")}`);
    }
    if (this.ctx.planOnly) {
      this.report.status = "planned";
      return;
    }

    // The critic comes last: better to know now that it cannot run.
    const missing = missingCli(this.cfg, resolveRoleHarness(this.cfg.roles[this.cfg.review.role]!, this.cfg, this.harnessOf(roleName(this.cfg, "worker"))));
    if (missing) return this.fail(`The critic cannot run, so no work was started: ${missing}`);

    // 4. Workers, in parallel, each in its own worktree (a small fix works in place).
    const results = await this.runWorkers(briefs, kind === "fix");
    this.report.briefs = results;
    for (const r of results) if (r.status === "agent-error") this.unfinished.set(r.id, `the worker of brief ${r.id} failed (${clip((r.error ?? "").replace(/\s+/g, " ").trim(), 300)})`);
    if (results.every((r) => r.status === "agent-error" && !r.files.length && !r.dropped.length)) {
      if (this.stopped()) return;
      return this.fail(`Nothing was done: ${[...this.unfinished.values()].join("; ")}.`);
    }

    // 5. Join, then the lead integrates what did not apply cleanly. Out of budget, the finished briefs are still joined.
    if (kind === "feature") await this.join(results);
    if (this.budgetStop()) return;

    // 6. Critic on the other provider; REJECT → the owners fix, at most loops.fix_rounds rounds, then the human.
    await this.reviewLoop(briefs);
  }

  private fail(error: string): void {
    this.report.status = "error";
    this.report.error = error;
  }

  private async runWorkers(briefs: Brief[], inPlace: boolean): Promise<BriefResult[]> {
    const worker = roleName(this.cfg, "worker");
    const limit = inPlace ? 1 : Math.max(1, this.cfg.roles[worker ?? ""]?.parallel ?? 3);
    const results: BriefResult[] = new Array(briefs.length);
    let next = 0;
    const lane = async () => {
      while (next < briefs.length) {
        const i = next++;
        const brief = briefs[i]!;
        if (this.stopped()) {
          results[i] = { id: brief.id, title: brief.title, status: "skipped", files: [], dropped: [], error: this.report.error };
          continue;
        }
        results[i] = await this.runWorker(worker, brief, inPlace);
      }
    };
    await Promise.all(Array.from({ length: Math.min(limit, briefs.length) }, lane));
    if (results.some((r) => r.status === "skipped")) this.report.status = "budget";
    return results;
  }

  private async runWorker(worker: string | undefined, brief: Brief, inPlace: boolean): Promise<BriefResult> {
    const result: BriefResult = { id: brief.id, title: brief.title, status: "done", files: [], dropped: [] };
    let dir = this.dir;
    if (!inPlace) {
      try {
        dir = addSiblingWorktree(this.ctx.wt, `w-${brief.id}`);
        this.ctx.workerDirs.push(dir);
        const setup = this.cfg.headless.setup;
        if (setup.length) {
          const s = await runProofs(setup, { cwd: dir, budgetMs: 20 * 60_000, tailLines: 20 });
          if (s.some((r) => !r.ok)) return { ...result, status: "agent-error", error: `setup failed:\n${formatProofFailure(s)}` };
        }
      } catch (e) {
        return { ...result, status: "agent-error", error: (e as Error).message };
      }
    }
    const prompt = workerPrompt(this.prompt(worker), brief, this.ctx.task);
    let out = await this.work(worker, `worker ${brief.id}`, dir, prompt);
    // A CLI can fail for a passing reason (network, rate limit): one more try, which continues from what is there.
    if (!out.ok && !this.ctx.budget.exhausted(this.report.usage)) out = await this.work(worker, `worker ${brief.id} (second try)`, dir, prompt);
    if (out.ok) result.report = clip(out.value, 4000);
    else Object.assign(result, { status: "agent-error", error: out.error });

    const files = changedFiles(dir, this.base, this.cfg);
    if (!files.length) return { ...result, status: out.ok ? "no-changes" : "agent-error" };
    if (!inPlace) {
      result.dropped = files.filter((f) => !ownsFile(brief.owns, f));
      if (result.dropped.length) {
        git(dir, ["add", "--intent-to-add", "--", ...result.dropped]); // so new files show in the diff
        this.droppedDiffs.set(brief.id, git(dir, ["diff", this.base, "--no-color", "--", ...result.dropped]).out);
        revertFiles(dir, this.base, result.dropped);
      }
    }
    result.files = files.filter((f) => !result.dropped.includes(f));
    if (!inPlace) result.commit = commitAll(dir, this.cfg, `${brief.id}: ${brief.title}`);
    return result;
  }

  private async join(results: BriefResult[]): Promise<void> {
    for (const r of results) {
      if (!r.commit) continue;
      const pick = git(this.dir, [...AGENTCREW_IDENTITY, "cherry-pick", r.commit]);
      if (!pick.ok) {
        git(this.dir, ["cherry-pick", "--abort"]);
        r.status = "conflict";
      }
    }
    const conflicts = results.filter((r) => r.status === "conflict");
    const dropped = results.filter((r) => r.dropped.length).map((brief) => ({ brief, diff: this.droppedDiffs.get(brief.id) ?? "" }));
    if (!conflicts.length && !dropped.length) return;
    if (this.stopped()) return;
    const lead = roleName(this.cfg, "lead");
    const maxFiles = lead ? this.cfg.roles[lead]?.max_files : undefined;
    const out = await this.work(lead, "integrate", this.dir, integratePrompt(this.prompt(lead), this.ctx.task, { maxFiles, conflicts, dropped }));
    if (!out.ok) this.unfinished.set("", "the lead failed while integrating the briefs");
    commitAll(this.dir, this.cfg, "integration");
  }

  /** What the critic checks the change against: the request, the briefs' "done means", and who did not finish. */
  private reviewRequest(): string {
    const out = [this.ctx.task.trim()];
    for (const b of this.report.plan?.briefs ?? []) {
      out.push("", `### Part ${b.id}: ${b.title}`, b.goal, `Files: ${b.owns.join(", ")}`, "Done means:", ...b.done_means.map((d) => `- ${d}`));
    }
    if (this.report.plan) out.push("", "The lead may have changed a few other files to bring the parts together.");
    if (this.unfinished.size) out.push("", `Check these closely: ${[...this.unfinished.values()].join("; ")}.`);
    return out.join("\n");
  }

  private async reviewLoop(briefs: Brief[]): Promise<void> {
    const cfg = this.cfg;
    const worker = roleName(cfg, "worker");
    const lead = roleName(cfg, "lead");
    const writer = this.harnessOf(worker);
    const criticRole = cfg.roles[cfg.review.role]!;
    const critic = resolveRoleHarness(criticRole, cfg, writer);
    for (let round = 1; ; round++) {
      if (this.stopped()) return;
      this.progress(`review ${round}: ${critic}…`);
      const r = await review(this.dir, cfg, { via: critic, base: this.base, env: {}, request: this.reviewRequest(), throwaway: true });
      if (r.source === "model") {
        this.report.steps.push({
          role: cfg.review.role,
          step: `review ${round}`,
          harness: r.reviewer ?? critic,
          ...(r.model ? { model: r.model } : {}),
          ok: r.verdict !== "ERROR",
          duration_s: Math.round((r.durationMs ?? 0) / 1000),
          ...(r.usage ? { usage: r.usage } : {}),
        });
        addUsage(this.report.usage, r.usage);
      }
      const rr: RunReview = { round, verdict: r.verdict, ...(r.reviewer ? { reviewer: r.reviewer } : {}), summary: firstLine(r.summary), issues: r.issues, ...(r.lesson ? { lesson: r.lesson } : {}), ...(r.error ? { error: r.error } : {}) };
      this.report.reviews.push(rr);
      this.progress(`  → ${r.verdict}${r.issues.length ? ` (${r.issues.length} fix(es))` : ""}`);
      if (r.verdict === "NOTHING") {
        this.report.status = "no-changes";
        return;
      }
      if (r.verdict === "ERROR") return this.fail(`The review could not run: ${r.error ?? r.summary}`);
      if (r.verdict === "ACCEPT") {
        this.report.status = this.unfinished.size ? "needs-human" : "accepted";
        if (this.unfinished.size) this.report.error = `The critic accepted the change, but ${[...this.unfinished.values()].join("; ")}: check that nothing is missing.`;
        return;
      }
      if (round > cfg.loops.fix_rounds) {
        this.report.status = "needs-human";
        this.report.error = `Still rejected after ${cfg.loops.fix_rounds} fix round(s): over to you.`;
        return;
      }
      // Each fix goes to the worker that owns the file; the rest (proofs, files nobody owns) to the lead.
      const groups = new Map<string, ReviewIssue[]>();
      for (const issue of r.issues.length ? r.issues : [{ file: "(review)", line: null, problem: r.summary, fix: "address the critic's summary" }]) {
        const owner = briefs.find((b) => ownsFile(b.owns, issue.file))?.id ?? "";
        groups.set(owner, [...(groups.get(owner) ?? []), issue]);
      }
      // A brief whose worker failed gets its turn too, even if the critic named none of its files.
      for (const id of this.unfinished.keys()) {
        if (id) groups.set(id, [...(groups.get(id) ?? []), { file: "(brief)", line: null, problem: "the worker stopped before finishing this brief", fix: 'every "done means" item of the brief' }]);
      }
      for (const [owner, issues] of groups) {
        if (this.stopped()) return;
        const brief = briefs.find((b) => b.id === owner);
        const role = brief ? worker : lead;
        const maxFiles = brief ? undefined : lead ? cfg.roles[lead]?.max_files : undefined;
        const out = await this.work(role, brief ? `fix ${round} ${brief.id}` : `fix ${round} lead`, this.dir, fixPrompt(this.prompt(role), { brief, issues, review: rr, ...(r.source === "proof" ? { proofOutput: formatProofFailure(r.proofs) } : {}), task: this.ctx.task, maxFiles }));
        if (out.ok) this.unfinished.delete(owner);
      }
      commitAll(this.dir, cfg, `fix round ${round}`);
    }
  }
}

/** Runs the team graph on a frozen team worktree. Fills `ctx.report`; never throws for agent failures. */
export async function runGraph(ctx: GraphContext): Promise<void> {
  await new Graph(ctx).run();
}

// ---------------------------------------------------------------- git helpers

function excludes(cfg: Config): string[] {
  return runtimePaths(cfg).map((p) => `:(exclude)${p}`);
}

/** Files changed since `base` (committed or not), without agentcrew's runtime files. */
export function changedFiles(dir: string, base: string, cfg: Config): string[] {
  // --no-renames: a moved file counts as its old and its new path, so a worker cannot take a file it does not own.
  const tracked = gitPaths(dir, ["diff", "--name-only", "--no-renames", "-z", base, "--", ".", ...excludes(cfg)]);
  return [...new Set([...tracked, ...untrackedFiles(dir, excludes(cfg))])];
}

function revertFiles(dir: string, base: string, files: readonly string[]): void {
  for (const f of files) {
    if (git(dir, ["cat-file", "-e", `${base}:${f}`]).ok) git(dir, ["checkout", base, "--", f]);
    else rmSync(join(dir, f), { force: true });
  }
}

/** Commits all changes but agentcrew's runtime files. Returns the commit, or undefined when there was nothing. */
export function commitAll(dir: string, cfg: Config, message: string): string | undefined {
  git(dir, ["add", "-A", "--", ".", ...excludes(cfg)]);
  if (git(dir, ["diff", "--cached", "--quiet"]).ok) return undefined;
  const c = git(dir, [...AGENTCREW_IDENTITY, "commit", "-q", "--no-verify", "-m", `agentcrew: ${message}`]);
  if (!c.ok) throw new Error(`git commit failed: ${c.err}`);
  return git(dir, ["rev-parse", "HEAD"]).out.trim();
}

// ---------------------------------------------------------------- agentcrew run

export interface RunOptions {
  harness?: string;
  kind?: string;
  planOnly?: boolean;
  keep?: boolean;
  /** Leave the result on a branch, even when accepted: the project's files are not touched. */
  branch?: boolean;
  now?: Date;
  /** Command the worktrees' hooks call. Default: this agentcrew, run by node. */
  hooksCommand?: string;
  onProgress?: (line: string) => void;
}

function runId(root: string, cfg: Config, now: Date, task: string): string {
  const stamp = now.toISOString().slice(0, 16).replace(/[-:]/g, "").replace("T", "-");
  const slug = firstLine(task).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32).replace(/-+$/, "") || "task";
  const stem = `${stamp}-${slug}`;
  let id = stem;
  for (let n = 2; git(root, ["rev-parse", "--verify", "--quiet", `refs/heads/${cfg.run.branch_prefix}${id}`]).ok || git(root, ["rev-parse", "--verify", "--quiet", `refs/crew/${id}`]).ok || existsSync(runReportPath(root, cfg, id)); n++) id = `${stem}-${n}`;
  return id;
}

export const runReportPath = (root: string, cfg: Config, id: string) => join(root, cfg.memory.dir, "runs", `${id}.json`);

/** Team memory written in the worktrees (failed commands, reviews) goes back to the project's files. */
function collectMemory(root: string, cfg: Config, dirs: readonly string[]): void {
  for (const f of ["failures.jsonl", "reviews.jsonl"]) {
    const target = join(root, cfg.memory.dir, f);
    for (const d of dirs) {
      const p = join(d, cfg.memory.dir, f);
      const text = existsSync(p) ? readFileSync(p, "utf8").trim() : "";
      if (!text) continue;
      mkdirSync(dirname(target), { recursive: true });
      const prev = existsSync(target) ? readFileSync(target, "utf8") : "";
      appendFileSync(target, `${prev && !prev.endsWith("\n") ? "\n" : ""}${text}\n`);
    }
  }
}

/** Results of earlier runs kept under refs/crew/, newest first, so an applied run can still be found. */
export const KEPT_RESULTS = 20;

/**
 * The starting point of a run: the project as it is, uncommitted changes and new files included (not ignored ones),
 * as a commit on top of HEAD that no branch points to. HEAD itself when nothing changed.
 */
export function startingPoint(root: string, id: string): { commit: string; uncommitted: boolean } {
  const head = git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]).out.trim();
  if (!head) throw new Error("agentcrew run needs a first commit in the repository.");
  const tree = snapshotTree(root);
  if (!tree || tree === git(root, ["rev-parse", "HEAD^{tree}"]).out.trim()) return { commit: head, uncommitted: false };
  const c = git(root, [...AGENTCREW_IDENTITY, "commit-tree", tree, "-p", head, "-m", `agentcrew run ${id}: your files at the start, uncommitted changes included`]);
  if (!c.ok) throw new Error(`git commit-tree failed: ${c.err}`);
  return { commit: c.out.trim(), uncommitted: true };
}

/**
 * Hands the team's work over: one commit on top of the starting point (the diff from the frozen team setup, so the
 * setup itself never lands there), kept under refs/crew/<id>. Accepted work is then applied to the project's files,
 * not committed, unless they changed meanwhile in the same places; otherwise the commit goes on a new branch.
 */
function deliver(ctx: GraphContext, root: string, id: string, toBranch: boolean): void {
  const { cfg, wt, report } = ctx;
  const dir = wt.dir;
  commitAll(dir, cfg, "remaining work");
  const ex = excludes(cfg);
  const files = gitPaths(dir, ["diff", "--name-only", "-z", wt.setupCommit!, "HEAD", "--", ".", ...ex]);
  if (!files.length) {
    if (report.status === "accepted") report.status = "no-changes";
    return;
  }
  // The hook guards edits, but a shell command can get around it.
  const guarded = files.filter((f) => protectedBy(f, cfg.guardrails.protected_paths));
  if (guarded.length) {
    if (report.status === "accepted") report.status = "needs-human";
    report.error = [report.error, `The team changed protected files: ${guarded.join(", ")}. Check them before you take the work.`].filter(Boolean).join("\n");
  }
  // Git writes the patch itself: files that are not UTF-8 would not survive a trip through a JS string.
  const patchFile = join(dirname(dir), "result.patch");
  const patch = git(dir, ["diff", "--binary", "--no-color", "--no-ext-diff", "--no-textconv", `--output=${patchFile}`, wt.setupCommit!, "HEAD", "--", ".", ...ex]);
  if (!patch.ok) throw new Error(`git diff failed: ${patch.err}`);
  const co = git(dir, ["checkout", "-q", "-f", "--detach", wt.baseCommit]);
  if (!co.ok) throw new Error(`git checkout failed: ${co.err}`);
  const apply = git(dir, ["apply", "--cached", "--binary", "--whitespace=nowarn", patchFile]);
  if (!apply.ok) throw new Error(`could not apply the team's work on its starting point: ${apply.err}`);

  const title = firstLine(ctx.task).slice(0, 72);
  const last = report.reviews.at(-1);
  const body = [
    report.status === "accepted" ? title : `WIP: ${title}`,
    "",
    ...(report.plan ? [report.plan.summary, "", ...report.plan.briefs.map((b) => `- ${b.id}: ${b.title}`), ""] : []),
    `agentcrew run ${id}: ${report.kind}, ${report.briefs.length} brief(s), ${report.reviews.length} review(s)${last ? `, last ${last.verdict}${last.reviewer ? ` by ${last.reviewer}` : ""}` : ""}.`,
    ...(report.status === "accepted" ? [] : [`Not accepted: ${report.error ?? report.status}`]),
  ].join("\n");
  const msgFile = join(dirname(dir), "commit-message.txt");
  writeFileSync(msgFile, `${body}\n`);
  const ident = git(dir, ["config", "user.email"]).out.trim() ? [] : AGENTCREW_IDENTITY;
  const commit = git(dir, [...ident, "commit", "-q", "--no-verify", "-F", msgFile]);
  if (!commit.ok) throw new Error(`git commit failed: ${commit.err}`);
  git(dir, ["reset", "-q", "--hard"]); // the patch only went to the index: bring the files along, for --keep
  const result = git(dir, ["rev-parse", "HEAD"]).out.trim();
  const backup = `refs/crew/${id}`;
  git(root, ["update-ref", backup, result]);
  pruneResults(root);
  Object.assign(report, { base: wt.baseCommit.slice(0, 12), files, result: backup });

  if (report.status === "accepted" && !toBranch) {
    // The same patch on the project's files: they are the starting point, plus what changed during the run.
    if (git(root, ["apply", "--check", "--binary", patchFile]).ok && git(root, ["apply", "--binary", "--whitespace=nowarn", patchFile]).ok) {
      report.applied = true;
      return;
    }
    report.notes.push("Not applied to your files: they changed during the run in the same places.");
  }
  const branch = `${cfg.run.branch_prefix}${id}`;
  const b = git(root, ["branch", branch, result]);
  if (!b.ok) throw new Error(`git branch ${branch} failed: ${b.err}`);
  report.branch = branch;
}

/** Keeps the newest KEPT_RESULTS results under refs/crew/. */
function pruneResults(root: string): void {
  const refs = git(root, ["for-each-ref", "--sort=-creatordate", "--format=%(refname)", "refs/crew/"]).out.split("\n").filter(Boolean);
  for (const r of refs.slice(KEPT_RESULTS)) git(root, ["update-ref", "-d", r]);
}

/** An empty report, filled in by runGraph. */
export function newRunReport(id: string, task: string, harness: HarnessId, now: Date): RunReport {
  return { id, task, date: now.toISOString(), harness, status: "error", briefs: [], reviews: [], steps: [], usage: { tokens_in: 0, tokens_cached: 0, tokens_out: 0 }, duration_s: 0, notes: [] };
}

export async function run(root: string, cfg: Config, task: string, opts: RunOptions = {}): Promise<RunReport> {
  requireGitRepo(root, "agentcrew run");
  task = task.trim();
  if (!task) throw new ConfigError("agentcrew run: give the task as text or with --file.");
  const lead = opts.harness ?? cfg.lead_harness;
  if (!(HARNESS_IDS as readonly string[]).includes(lead)) throw new ConfigError(`--harness: unknown harness '${lead}' (expected ${HARNESS_IDS.join(" or ")})`);
  if (opts.kind && !(RUN_KINDS as readonly string[]).includes(opts.kind)) throw new ConfigError(`--kind: expected ${RUN_KINDS.join(", ")}`);
  if (!roleName(cfg, "lead")) throw new ConfigError("agentcrew run needs an enabled role with mode: main (the lead).");
  if (!roleName(cfg, "worker")) throw new ConfigError("agentcrew run needs an enabled 'worker' role.");
  if (!cfg.roles[cfg.review.role]?.enabled) throw new ConfigError(`review.role is '${cfg.review.role}' but the config has no enabled role with that name.`);

  const now = opts.now ?? new Date();
  const started = Date.now();
  const id = runId(root, cfg, now, task);
  const report = newRunReport(id, task, lead as HarnessId, now);

  let wt: TeamWorktree | undefined;
  let keep = !!opts.keep;
  const ctx = { workerDirs: [] as string[] } as Partial<GraphContext> & { workerDirs: string[] };
  try {
    opts.onProgress?.(`agentcrew run ${id}`);
    const start = startingPoint(root, id);
    if (start.uncommitted) report.uncommitted = true;
    wt = createTeamWorktree(root, cfg, { base: start.commit, hooksCommand: opts.hooksCommand ?? selfCommand(), purpose: "run" });
    if (cfg.headless.setup.length) {
      opts.onProgress?.(`setup: ${cfg.headless.setup.length} command(s)`);
      const s = await runProofs(cfg.headless.setup, { cwd: wt.dir, budgetMs: 20 * 60_000, tailLines: 20 });
      if (s.some((r) => !r.ok)) throw new Error(`setup failed:\n${formatProofFailure(s)}`);
    }
    freezeWorktree(wt);
    Object.assign(ctx, {
      cfg,
      wt,
      task,
      lead: lead as HarnessId,
      kind: opts.kind as RunKind | undefined,
      planOnly: opts.planOnly,
      budget: new Budget(cfg.run.timeout_min, cfg.run.max_tokens, started),
      report,
      onProgress: opts.onProgress,
    });
    await runGraph(ctx as GraphContext);
    collectMemory(root, cfg, [wt.dir, ...ctx.workerDirs]);
    if (["accepted", "needs-human", "budget", "error"].includes(report.status) && report.kind && report.kind !== "question") {
      deliver(ctx as GraphContext, root, id, !!opts.branch);
    }
  } catch (e) {
    report.status = "error";
    report.error = [report.error, (e as Error).message].filter(Boolean).join("\n");
    keep = keep || !!wt?.setupCommit;
  } finally {
    if (wt) {
      if (keep) report.worktree = wt.dir;
      else {
        const left = removeTeamWorktree(root, wt);
        if (left) report.notes.push(`Could not delete ${left} (still in use by a program an agent started?). Delete it later.`);
      }
    }
  }

  // The scribe closes the run: failures and the critic's lessons become team lessons.
  if (cfg.run.close && report.kind && report.kind !== "question" && report.status !== "planned" && cfg.roles[cfg.close.role]?.enabled) {
    opts.onProgress?.("close: scribe…");
    try {
      const c = await close(root, cfg);
      report.close = { status: c.status, added: c.added, retired: c.retired, ...(c.error ? { error: c.error } : {}) };
    } catch (e) {
      report.close = { status: "error", added: [], retired: [], error: (e as Error).message };
    }
  }

  report.duration_s = Math.round((Date.now() - started) / 1000);
  const file = runReportPath(root, cfg, id);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
  return report;
}

// ---------------------------------------------------------------- output

const kTok = (n: number) => `${n < 10_000 ? (n / 1000).toFixed(1) : Math.round(n / 1000)}k`;

export function formatRun(r: RunReport, cfg: Config): string {
  const out = [`agentcrew run ${r.id}: ${r.status.toUpperCase()}${r.kind ? ` (${r.kind})` : ""}`];
  if (r.route_reason) out.push(`Route: ${r.route_reason}`);
  if (r.answer) out.push("", r.answer.trim());
  if (r.plan) {
    out.push("", `Plan: ${r.plan.summary}`);
    for (const b of r.plan.briefs) {
      const res = r.briefs.find((x) => x.id === b.id);
      out.push(`- ${b.id}: ${b.title}${res ? `  [${res.status}${res.files.length ? `, ${res.files.length} file(s)` : ""}${res.dropped.length ? `, dropped ${res.dropped.join(" ")}` : ""}]` : ""}`);
      if (!res) out.push(`    owns: ${b.owns.join(", ")}`);
    }
  } else if (r.briefs.length) {
    for (const b of r.briefs) out.push(`- ${b.id}: ${b.status}${b.files.length ? `, ${b.files.length} file(s)` : ""}`);
  }
  for (const v of r.reviews) {
    out.push(`Review ${v.round}${v.reviewer ? ` (${v.reviewer})` : ""}: ${v.verdict}. ${v.summary}`);
    v.issues.forEach((i, n) => out.push(`    ${n + 1}. ${i.file}${i.line ? `:${i.line}` : ""}: ${i.problem}`));
  }
  if (r.error) out.push("", r.error);
  for (const n of r.notes) out.push(`Note: ${n}`);
  const u = r.usage;
  out.push("", `${r.duration_s}s · ${kTok(u.tokens_in + u.tokens_out)} tok + ${kTok(u.tokens_cached)} cached${u.cost_usd !== undefined ? ` · ~$${u.cost_usd.toFixed(2)} API` : ""} · ${r.steps.length} agent run(s)`);
  const files = r.files ?? [];
  const n = `${files.slice(0, 10).join(", ")}${files.length > 10 ? `, and ${files.length - 10} more` : ""}`;
  if (r.applied) {
    out.push(`Applied to your files, not committed: ${n}.`);
    out.push(`  Review with 'git status' and 'git diff'${r.uncommitted ? " (your own uncommitted changes show there too)" : ""}, then commit. Kept as ${r.result}.`);
  } else if (r.branch) {
    out.push(`Result on branch ${r.branch}, on top of ${r.uncommitted ? `your files as they were at the start (${r.base})` : r.base}: ${n}.`);
    out.push(`  See it:  git diff ${r.base} ${r.branch}`);
    out.push(`  Take it: ${r.uncommitted ? "commit your own changes first, then " : ""}git cherry-pick ${r.branch}`);
  }
  if (r.worktree) out.push(`Worktree kept: ${r.worktree}`);
  if (r.close) out.push(`Scribe: ${r.close.status}${r.close.added.length ? `, +${r.close.added.length} lesson(s)` : ""}${r.close.retired.length ? `, retired ${r.close.retired.length}` : ""}${r.close.error ? ` (${r.close.error})` : ""}`);
  out.push(`Report: ${cfg.memory.dir}/runs/${r.id}.json`);
  return out.join("\n");
}
