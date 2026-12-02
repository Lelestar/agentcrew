import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type Config, ConfigError, findConfigFile, HARNESS_IDS, type HarnessId, parseConfig, resolveRoleHarness } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { git, requireGitRepo } from "../core/git.js";
import { roleModel, runHeadless } from "../core/headless.js";
import { appendChangelog, changelogPath, type FailureEntry, failuresPath, readJsonl, type ReviewEntry, reviewsPath } from "../core/memory.js";
import { CREW_DIR, loadTeam } from "../core/roles.js";
import type { TeamFile } from "../core/worktree.js";
import { applyChanges, computeChanges, planAll } from "../generate/sync.js";
import { addScoreboardRow, type EvalRun, isoWeek, runEval, summarize, type TaskResult } from "./eval.js";
import type { RunReport } from "./run.js";

export type ProposalStatus = "pending" | "kept" | "dropped";

export interface AbSide {
  evals: string[];
  tasks: number;
  graded: number;
  score?: number;
  tokens?: number;
  tokens_cached?: number;
  cost_usd?: number;
}

export interface AbResult {
  date: string;
  harness: HarnessId;
  runner: boolean;
  repeat: number;
  baseline: AbSide;
  proposal: AbSide;
  /** Proposal tokens per task over baseline's, minus one (0.08 = 8 % more). */
  token_change?: number;
  decision: "keep" | "drop";
  reason: string;
}

export interface Proposal {
  id: string;
  date: string;
  /** HEAD when the proposal was written. */
  base: string;
  title: string;
  problem: string;
  change: string;
  expected: string;
  files: TeamFile[];
  /** sha1 of each file as the proposer saw it ("" = did not exist), to notice later edits. */
  before: Record<string, string>;
  proposer: { harness: HarnessId; model?: string };
  status: ProposalStatus;
  ab?: AbResult;
  applied?: boolean;
}

const AnswerSchema = z.object({
  title: z.string(),
  problem: z.string(),
  change: z.string(),
  expected: z.string(),
  files: z.array(z.object({ path: z.string().min(1), content: z.string() })).max(3),
});
type Answer = z.infer<typeof AnswerSchema>;

export const PROPOSAL_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "problem", "change", "expected", "files"],
  properties: {
    title: { type: "string" },
    problem: { type: "string" },
    change: { type: "string" },
    expected: { type: "string" },
    files: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } },
    },
  },
};

const sha1 = (s: string) => createHash("sha1").update(s.replace(/\r\n/g, "\n")).digest("hex");
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n)}…` : s);
const tail = <T>(xs: T[], n: number) => xs.slice(Math.max(0, xs.length - n));

export const proposalsDir = (root: string, cfg: Config) => join(root, cfg.memory.dir, "proposals");

export function listProposals(root: string, cfg: Config): Proposal[] {
  const dir = proposalsDir(root, cfg);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".json"))
    .sort()
    .flatMap((f) => {
      try {
        return [JSON.parse(readFileSync(join(dir, f), "utf8")) as Proposal];
      } catch {
        return [];
      }
    });
}

// ---------------------------------------------------------------- what a proposal may change

function configRel(root: string): string {
  const f = findConfigFile(root);
  return f ? basename(f) : "crew.config.yaml";
}

/** Team files a proposal may change: the config, role prompts, skills, active lessons. Never the exam. */
export function allowedTeamPath(root: string, cfg: Config, path: string): boolean {
  const p = path.replace(/\\/g, "/").replace(/^\.\//, "");
  if (p.includes("..") || p.startsWith("/") || /^[a-z]:/i.test(p)) return false;
  // The grader's prompt is part of the exam, not of the team.
  if (p === `${CREW_DIR}/roles/grader.md`) return false;
  return p === configRel(root) || /^\.crew\/roles\/[a-z][a-z0-9-]*\.md$/.test(p) || p.startsWith(`${CREW_DIR}/skills/`) || p === `${cfg.memory.dir}/lessons.md`;
}

/**
 * Config sections that define the exam or its safety net: a proposal that changes them is refused. That includes
 * what agents may do without a human (sandbox, shell, hooks), so a proposal can never widen it.
 */
const FROZEN: ((c: Config) => unknown)[] = [
  (c) => c.proof,
  (c) => c.eval,
  (c) => c.guardrails,
  (c) => c.loops.tuning,
  (c) => c.memory,
  (c) => c.roles.grader,
  (c) => c.binaries,
  (c) => c.review,
  (c) => c.headless,
  (c) => ({ ...c.hooks, inject_lessons: undefined }),
];

function parseConfigText(text: string, file: string): Config {
  let raw: unknown;
  try {
    raw = file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new ConfigError(`Cannot parse the proposed ${file}: ${(e as Error).message}`);
  }
  return parseConfig(raw ?? {}, `proposed ${file}`);
}

/** Problems that make a proposal unusable (empty = fine). */
export function checkProposal(root: string, cfg: Config, files: readonly TeamFile[]): string[] {
  const problems: string[] = [];
  for (const f of files) if (!allowedTeamPath(root, cfg, f.path)) problems.push(`${f.path}: not a team file a proposal may change`);
  const conf = files.find((f) => f.path.replace(/^\.\//, "") === configRel(root));
  if (conf) {
    try {
      const next = parseConfigText(conf.content, conf.path);
      if (FROZEN.some((sel) => JSON.stringify(sel(next)) !== JSON.stringify(sel(cfg)))) {
        problems.push(`${conf.path}: changes the exam or its safety net (proof, eval, guardrails, review, memory, the grader, hooks, headless or the tuning rules)`);
      }
    } catch (e) {
      problems.push((e as Error).message);
    }
  }
  return problems;
}

// ---------------------------------------------------------------- agentcrew propose

/** What the proposer reads: the scoreboard, recent exams, reviews, failures, runs, past proposals. */
export function evidence(root: string, cfg: Config, now: Date): string {
  const since = now.getTime() - 30 * 86_400_000;
  const recent = (ts: unknown) => typeof ts === "string" && Date.parse(ts) >= since;
  const out: string[] = [];

  const board = (readText(join(root, cfg.memory.dir, "scoreboard.md")) ?? "").split(/\r?\n/).filter((l) => l.startsWith("|"));
  out.push("## Scoreboard (latest rows)", board.length > 2 ? [...board.slice(0, 2), ...tail(board.slice(2), 12)].join("\n") : "(no exam yet)");

  const resultsDir = join(root, cfg.eval.results_dir);
  const evals = existsSync(resultsDir) ? tail(readdirSync(resultsDir).filter((f) => f.endsWith(".json")).sort(), 3) : [];
  out.push("", "## Latest exams (failed checklist items)");
  if (!evals.length) out.push("(none)");
  for (const f of evals) {
    try {
      const run = JSON.parse(readFileSync(join(resultsDir, f), "utf8")) as EvalRun;
      out.push(`- ${run.id}: score ${run.summary.score ?? "—"} (${run.summary.graded}/${run.summary.tasks} graded)`);
      for (const t of run.tasks) {
        const failed = (t.items ?? []).filter((i) => !i.pass);
        if (t.status !== "done" || failed.length) out.push(`  - ${t.task}: ${t.score ?? t.status}${t.note ? ` — ${clip(t.note, 200)}` : ""}`);
        for (const i of failed) out.push(`    ✘ ${clip(i.item, 150)}: ${clip(i.evidence, 200)}`);
      }
    } catch {
      /* unreadable report */
    }
  }

  const rejects = tail(readJsonl<ReviewEntry>(reviewsPath(root, cfg.memory.dir)).filter((r) => recent(r.ts) && r.verdict === "REJECT"), 15);
  out.push("", "## Recent REJECT reviews (30 days)");
  out.push(rejects.length ? rejects.map((r) => `- ${clip(r.summary, 200)}${r.lesson ? ` LESSON: ${clip(r.lesson, 200)}` : ""}`).join("\n") : "(none)");

  const failures = readJsonl<FailureEntry>(failuresPath(root, cfg.memory.dir)).filter((f) => recent(f.ts));
  const counts = new Map<string, number>();
  for (const f of failures) counts.set(clip(f.command, 120), (counts.get(clip(f.command, 120)) ?? 0) + 1);
  out.push("", "## Failed commands (30 days, most frequent)");
  out.push(counts.size ? [...counts].sort((a, b) => b[1] - a[1]).slice(0, 10).map(([c, n]) => `- ${n}× ${c}`).join("\n") : "(none)");

  const runsDir = join(root, cfg.memory.dir, "runs");
  const runs = existsSync(runsDir) ? tail(readdirSync(runsDir).filter((f) => f.endsWith(".json")).sort(), 5) : [];
  out.push("", "## Latest team runs (agentcrew run)");
  if (!runs.length) out.push("(none)");
  for (const f of runs) {
    try {
      const r = JSON.parse(readFileSync(join(runsDir, f), "utf8")) as RunReport;
      out.push(`- ${r.id}: ${r.kind ?? "?"} → ${r.status}, ${r.briefs.length} brief(s), reviews ${r.reviews.map((v) => v.verdict).join(" ") || "none"}, ${r.steps.length} agent runs, ${r.duration_s}s`);
    } catch {
      /* unreadable report */
    }
  }

  const changelog = (readText(changelogPath(root, cfg.memory.dir)) ?? "").split(/\r?\n/).filter((l) => l.startsWith("- "));
  out.push("", "## Team changelog (latest)", changelog.length ? tail(changelog, 10).map((l) => clip(l, 300)).join("\n") : "(empty)");

  const past = listProposals(root, cfg);
  out.push("", "## Earlier proposals");
  out.push(past.length ? tail(past, 10).map((p) => `- ${p.id}: ${p.title} → ${p.status}${p.ab ? ` (${p.ab.reason})` : ""}`).join("\n") : "(none)");
  return out.join("\n");
}

export function proposePrompt(rolePrompt: string, ctx: { evidence: string; teamFiles: TeamFile[]; skills: string[]; configPath: string; memoryDir: string }): string {
  const out = [
    rolePrompt.trim(),
    "",
    "---",
    "",
    "# Weekly tuning proposal (agentcrew propose)",
    "These instructions replace any other answer format above. You improve the team, not the product code. Do not modify any file: agentcrew records your answer.",
    "Propose exactly ONE change to the team setup that should raise the exam score, or keep it and cut the cost. It will be tested: the current team and the changed team both take the golden-task exam, and the change is kept only if the score goes up while tokens per task grow by at most the allowed share.",
    "- Ground it in the evidence below: a failed checklist item, a repeated review lesson, a command that keeps failing, a run that needed many rounds. Say which in `problem`.",
    "- One idea, at most 3 files. Examples: sharpen a role prompt, add or fix a skill, move a role to another model alias or effort, reword or retire lessons, change workers' parallelism or run.max_briefs.",
    `- Only these files: \`${ctx.configPath}\`, \`.crew/roles/<role>.md\`, \`.crew/skills/<name>/…\`, \`${ctx.memoryDir}/lessons.md\`. Never the exam: golden tasks, the grader, proof commands, guardrails, eval, review or tuning settings.`,
    "- `files`: the full new content of each changed file (not a diff). Keep everything you do not mean to change exactly as it is.",
    "- Do not repeat an earlier proposal that was dropped, unless the evidence changed.",
    "- If nothing in the evidence justifies a change, answer with `files: []` and say why in `problem`.",
    "- `expected`: which number should move (score, rounds to ACCEPT, tokens per task) and why.",
    "",
    ctx.evidence,
    "",
    "# Current team files",
  ];
  for (const f of ctx.teamFiles) out.push("", `## ${f.path}`, "```", f.content.trimEnd(), "```");
  if (ctx.skills.length) out.push("", `Skills (read them if needed): ${ctx.skills.join(", ")}`);
  out.push("", "# Answer", "Reply with one JSON object and nothing else:", '{"title": "...", "problem": "...", "change": "...", "expected": "...", "files": [{"path": ".crew/roles/worker.md", "content": "..."}]}');
  return out.join("\n");
}

function teamFiles(root: string, cfg: Config): { files: TeamFile[]; skills: string[] } {
  const files: TeamFile[] = [];
  const conf = findConfigFile(root);
  if (conf) files.push({ path: basename(conf), content: readFileSync(conf, "utf8") });
  const rolesDir = join(root, CREW_DIR, "roles");
  if (existsSync(rolesDir)) for (const f of readdirSync(rolesDir).filter((x) => x.endsWith(".md")).sort()) files.push({ path: `${CREW_DIR}/roles/${f}`, content: readFileSync(join(rolesDir, f), "utf8") });
  const lessons = join(root, cfg.memory.dir, "lessons.md");
  if (existsSync(lessons)) files.push({ path: `${cfg.memory.dir}/lessons.md`, content: readFileSync(lessons, "utf8") });
  const skillsDir = join(root, CREW_DIR, "skills");
  const skills = existsSync(skillsDir) ? readdirSync(skillsDir).filter((d) => existsSync(join(skillsDir, d, "SKILL.md"))).map((d) => `${CREW_DIR}/skills/${d}/SKILL.md`) : [];
  return { files, skills };
}

export interface ProposeOptions {
  via?: string;
  force?: boolean;
  now?: Date;
}

export interface ProposeReport {
  status: "written" | "nothing" | "refused" | "error";
  proposal?: Proposal;
  message: string;
}

export async function propose(root: string, cfg: Config, opts: ProposeOptions = {}): Promise<ProposeReport> {
  requireGitRepo(root, "agentcrew propose");
  const now = opts.now ?? new Date();
  const t = cfg.loops.tuning;
  if (!cfg.roles[t.role]?.enabled) throw new ConfigError(`loops.tuning.role is '${t.role}' but crew.config.yaml has no enabled role with that name.`);

  // One change at a time: test the pending proposal first, and let a kept one settle.
  if (!opts.force) {
    const past = listProposals(root, cfg);
    const pending = past.find((p) => p.status === "pending");
    if (pending) return { status: "refused", proposal: pending, message: `Proposal ${pending.id} is not tested yet: run 'agentcrew tune' first (or --force).` };
    const kept = past.filter((p) => p.status === "kept" && now.getTime() - Date.parse(p.ab?.date ?? p.date) < t.min_days_between * 86_400_000).at(-1);
    if (kept) return { status: "refused", proposal: kept, message: `Proposal ${kept.id} was kept less than ${t.min_days_between} days ago: one change at a time (or --force).` };
  }

  let harness: HarnessId;
  if (opts.via) {
    if (!(HARNESS_IDS as readonly string[]).includes(opts.via)) throw new ConfigError(`--via: unknown harness '${opts.via}'`);
    harness = opts.via as HarnessId;
  } else harness = resolveRoleHarness(cfg.roles[t.role]!, cfg, cfg.lead_harness);
  const { model, effort } = roleModel(cfg, t.role, harness);
  const role = loadTeam(root, cfg).roles.find((r) => r.name === t.role)!;
  const { files: current, skills } = teamFiles(root, cfg);
  const prompt = proposePrompt(role.prompt, { evidence: evidence(root, cfg, now), teamFiles: current, skills, configPath: configRel(root), memoryDir: cfg.memory.dir });
  const out = await runHeadless<Answer>(cfg, harness, { cwd: root, prompt, model, effort, schema: PROPOSAL_JSON_SCHEMA, tools: "readonly" }, (v) => AnswerSchema.parse(v), t.timeout_s * 1000);
  if (!out.ok) return { status: "error", message: `The proposer could not run: ${out.error}` };

  const a = out.value;
  const files = a.files.map((f) => ({ path: f.path.replace(/\\/g, "/").replace(/^\.\//, ""), content: f.content.endsWith("\n") ? f.content : `${f.content}\n` }));
  const changed = files.filter((f) => (readText(join(root, f.path)) ?? "").replace(/\r\n/g, "\n") !== f.content.replace(/\r\n/g, "\n"));
  if (!changed.length) return { status: "nothing", message: `No change proposed: ${a.problem}` };
  const problems = checkProposal(root, cfg, changed);
  if (problems.length) return { status: "error", message: `The proposal was refused:\n${problems.map((p) => `- ${p}`).join("\n")}` };

  const slug = a.title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "change";
  let id = `${now.toISOString().slice(0, 10)}-${slug}`;
  for (let n = 2; existsSync(join(proposalsDir(root, cfg), `${id}.json`)); n++) id = `${now.toISOString().slice(0, 10)}-${slug}-${n}`;
  const proposal: Proposal = {
    id,
    date: now.toISOString(),
    base: git(root, ["rev-parse", "HEAD"]).out.trim(),
    title: a.title,
    problem: a.problem,
    change: a.change,
    expected: a.expected,
    files: changed,
    before: Object.fromEntries(changed.map((f) => [f.path, existsSync(join(root, f.path)) ? sha1(readFileSync(join(root, f.path), "utf8")) : ""])),
    proposer: { harness, ...(model ? { model } : {}) },
    status: "pending",
  };
  saveProposal(root, cfg, proposal);
  return { status: "written", proposal, message: `Proposal written: ${cfg.memory.dir}/proposals/${id}.md. Test it with 'agentcrew tune'.` };
}

/** Writes <id>.json (for agentcrew) and <id>.md (for people, with the diff and the A/B result). */
export function saveProposal(root: string, cfg: Config, p: Proposal): void {
  const dir = proposalsDir(root, cfg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${p.id}.json`), `${JSON.stringify(p, null, 2)}\n`);
  writeFileSync(join(dir, `${p.id}.md`), proposalMarkdown(root, p));
}

function fileDiff(root: string, f: TeamFile): string {
  const a = (readText(join(root, f.path)) ?? "").replace(/\r\n/g, "\n").split("\n");
  const b = f.content.replace(/\r\n/g, "\n").split("\n");
  // Small line diff (team files are short): common prefix and suffix, the middle as -/+.
  let s = 0;
  while (s < a.length && s < b.length && a[s] === b[s]) s++;
  let e = 0;
  while (e < a.length - s && e < b.length - s && a[a.length - 1 - e] === b[b.length - 1 - e]) e++;
  const ctx = 2;
  const out = [`--- ${f.path}`, `+++ ${f.path} (proposed)`, `@@ line ${Math.max(1, s - ctx + 1)} @@`];
  for (const l of a.slice(Math.max(0, s - ctx), s)) out.push(` ${l}`);
  for (const l of a.slice(s, a.length - e)) out.push(`-${l}`);
  for (const l of b.slice(s, b.length - e)) out.push(`+${l}`);
  for (const l of a.slice(a.length - e, a.length - e + ctx)) out.push(` ${l}`);
  return out.join("\n");
}

export function proposalMarkdown(root: string, p: Proposal): string {
  const out = [
    `# Proposal: ${p.title}`,
    "",
    `- Date: ${p.date.slice(0, 10)}, by ${p.proposer.harness}${p.proposer.model ? ` (${p.proposer.model})` : ""}`,
    `- Status: **${p.status}**${p.applied ? " (applied to the working tree, not committed)" : ""}`,
    "",
    "## Problem",
    p.problem,
    "",
    "## Change",
    p.change,
    "",
    "## Expected effect",
    p.expected,
  ];
  if (p.ab) {
    const side = (s: AbSide) => `${s.score ?? "—"}/10 (${s.graded}/${s.tasks} graded), ${s.tokens !== undefined ? `${Math.round(s.tokens / 1000)}k tok/task` : "no token count"}${s.cost_usd !== undefined ? `, ~$${s.cost_usd.toFixed(2)} API/task` : ""}`;
    out.push(
      "",
      "## A/B test",
      `${p.ab.date.slice(0, 10)}, team on ${p.ab.harness}${p.ab.runner ? " (whole graph)" : ""}, ${p.ab.repeat} run(s) per side.`,
      "",
      `- Baseline: ${side(p.ab.baseline)}`,
      `- Proposal: ${side(p.ab.proposal)}`,
      `- Decision: **${p.ab.decision}**. ${p.ab.reason}`,
    );
  }
  out.push("", "## Files", "", "```diff", ...p.files.map((f) => fileDiff(root, f)), "```", "");
  return out.join("\n");
}

// ---------------------------------------------------------------- agentcrew tune

export interface TuneOptions {
  id?: string;
  harness?: string;
  tasks?: string[];
  repeat?: number;
  runner?: boolean;
  /** Test and record, but do not apply a kept proposal. */
  noApply?: boolean;
  now?: Date;
  hooksCommand?: string;
  onProgress?: (line: string) => void;
}

export interface TuneReport {
  proposal: Proposal;
  ab: AbResult;
  applied: boolean;
  notes: string[];
}

function side(runs: EvalRun[]): AbSide & { all: TaskResult[] } {
  const all = runs.flatMap((r) => r.tasks);
  const s = summarize(all);
  return {
    evals: runs.map((r) => r.id),
    tasks: all.length,
    graded: s.graded,
    ...(s.score !== undefined ? { score: s.score } : {}),
    ...(s.tokens !== undefined ? { tokens: s.tokens } : {}),
    ...(s.tokens_cached !== undefined ? { tokens_cached: s.tokens_cached } : {}),
    ...(s.cost_usd !== undefined ? { cost_usd: s.cost_usd } : {}),
    all,
  };
}

/** The rule of the method: keep only if the score goes up and the cost per task grows by at most `maxIncrease`. */
export function decide(base: AbSide, prop: AbSide, maxIncrease: number): { decision: "keep" | "drop"; reason: string; token_change?: number } {
  if (base.score === undefined || prop.score === undefined) return { decision: "drop", reason: "One side has no graded task, so there is nothing to compare." };
  if (base.graded !== prop.graded) return { decision: "drop", reason: `Not comparable: ${base.graded} graded task(s) on the baseline, ${prop.graded} on the proposal.` };
  const tokenChange = base.tokens && prop.tokens !== undefined ? Math.round((prop.tokens / base.tokens - 1) * 1000) / 1000 : undefined;
  const pct = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)} %`;
  const cost = tokenChange === undefined ? "" : `, tokens per task ${pct(tokenChange)}`;
  if (prop.score <= base.score) return { decision: "drop", reason: `The score did not go up (${base.score} → ${prop.score}${cost}).`, token_change: tokenChange };
  if (tokenChange !== undefined && tokenChange > maxIncrease) {
    return { decision: "drop", reason: `The score went up (${base.score} → ${prop.score}) but tokens per task grew ${pct(tokenChange)}, over the ${pct(maxIncrease)} allowed.`, token_change: tokenChange };
  }
  return { decision: "keep", reason: `The score went up (${base.score} → ${prop.score})${cost}.`, token_change: tokenChange };
}

export async function tune(root: string, cfg: Config, opts: TuneOptions = {}): Promise<TuneReport> {
  requireGitRepo(root, "agentcrew tune");
  const all = listProposals(root, cfg);
  const proposal = opts.id ? all.find((p) => p.id === opts.id) : all.filter((p) => p.status === "pending").at(-1);
  if (!proposal) throw new ConfigError(opts.id ? `No proposal '${opts.id}' in ${cfg.memory.dir}/proposals/.` : "No pending proposal: write one with 'agentcrew propose'.");
  if (proposal.applied) throw new ConfigError(`Proposal ${proposal.id} is already applied to the team.`);
  const problems = checkProposal(root, cfg, proposal.files);
  if (problems.length) throw new ConfigError(`Proposal ${proposal.id} cannot be tested:\n${problems.map((p) => `- ${p}`).join("\n")}`);

  const t = cfg.loops.tuning;
  const now = opts.now ?? new Date();
  const repeat = opts.repeat ?? t.repeat;
  const runner = opts.runner ?? t.runner;
  const notes: string[] = [];
  const edited = proposal.files.filter((f) => (existsSync(join(root, f.path)) ? sha1(readFileSync(join(root, f.path), "utf8")) : "") !== proposal.before[f.path]).map((f) => f.path);
  if (edited.length) notes.push(`Changed since the proposal was written: ${edited.join(", ")}. The proposal replaces them as a whole.`);

  const common = { tasks: opts.tasks, harness: opts.harness, runner, hooksCommand: opts.hooksCommand, scoreboard: false, now };
  const baseRuns: EvalRun[] = [];
  const propRuns: EvalRun[] = [];
  for (let i = 1; i <= repeat; i++) {
    const n = repeat > 1 ? ` (${i}/${repeat})` : "";
    opts.onProgress?.(`baseline${n}: the current team`);
    baseRuns.push(await runEval(root, cfg, { ...common, label: `tune-${proposal.id}-baseline`, onProgress: (l) => opts.onProgress?.(`  ${l}`) }));
    opts.onProgress?.(`proposal${n}: ${proposal.title}`);
    propRuns.push(await runEval(root, cfg, { ...common, label: `tune-${proposal.id}-proposal`, overlay: proposal.files, onProgress: (l) => opts.onProgress?.(`  ${l}`) }));
  }
  const { all: baseTasks, ...baseline } = side(baseRuns);
  const { all: propTasks, ...prop } = side(propRuns);
  const verdict = decide(baseline, prop, t.max_cost_increase);
  const harness = baseRuns[0]!.harness;
  const ab: AbResult = { date: now.toISOString(), harness, runner, repeat, baseline, proposal: prop, ...(verdict.token_change !== undefined ? { token_change: verdict.token_change } : {}), decision: verdict.decision, reason: verdict.reason };

  // One scoreboard row per side, over all repeats.
  for (const [label, tasks] of [
    [`tune ${proposal.id}: baseline`, baseTasks],
    [`tune ${proposal.id}: proposal (${verdict.decision})`, propTasks],
  ] as const) {
    addScoreboardRow(root, cfg, { id: label, label, date: now.toISOString(), week: isoWeek(now), harness, tasks: [...tasks], summary: summarize([...tasks]) });
  }

  proposal.ab = ab;
  proposal.status = verdict.decision === "keep" ? "kept" : "dropped";
  let applied = false;
  if (verdict.decision === "keep" && !opts.noApply) {
    applyProposal(root, cfg, proposal);
    applied = true;
    proposal.applied = true;
  }
  saveProposal(root, cfg, proposal);
  return { proposal, ab, applied, notes };
}

/**
 * Writes a kept proposal into the working tree, regenerates the native files and records the change with
 * its revert in the team changelog. Nothing is committed: the human reviews `git diff` and commits.
 */
export function applyProposal(root: string, cfg: Config, p: Proposal): void {
  for (const f of p.files) {
    mkdirSync(dirname(join(root, f.path)), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
  }
  const next = parseConfigText(readFileSync(findConfigFile(root)!, "utf8"), configRel(root));
  const planned = planAll(root, next);
  applyChanges(root, planned, computeChanges(root, planned));
  const base = p.base.slice(0, 12);
  const existed = p.files.filter((f) => p.before[f.path]).map((f) => f.path);
  const created = p.files.filter((f) => !p.before[f.path]).map((f) => f.path);
  const revert = [existed.length ? `git checkout ${base} -- ${existed.join(" ")}` : "", created.length ? `delete ${created.join(" ")}` : "", "agentcrew sync"].filter(Boolean).join(", then ");
  appendChangelog(root, cfg.memory.dir, `${p.ab?.date.slice(0, 10) ?? p.date.slice(0, 10)} tune: ${p.title}. ${p.ab?.reason ?? ""} Proposal: ${cfg.memory.dir}/proposals/${p.id}.md. Revert: ${revert}.`);
}

// ---------------------------------------------------------------- output

export function formatPropose(r: ProposeReport): string {
  if (r.status !== "written" || !r.proposal) return `agentcrew propose: ${r.message}`;
  const p = r.proposal;
  return [`agentcrew propose: ${p.title}`, "", `Problem: ${p.problem}`, `Change: ${p.change}`, `Expected: ${p.expected}`, `Files: ${p.files.map((f) => f.path).join(", ")}`, "", r.message].join("\n");
}

export function formatTune(r: TuneReport, cfg: Config): string {
  const s = (x: AbSide) => `${x.score ?? "—"}/10 (${x.graded}/${x.tasks})${x.tokens !== undefined ? ` · ${Math.round(x.tokens / 1000)}k tok/task` : ""}${x.cost_usd !== undefined ? ` · ~$${x.cost_usd.toFixed(2)} API` : ""}`;
  const out = [
    `agentcrew tune ${r.proposal.id}: ${r.ab.decision.toUpperCase()}`,
    "",
    `Baseline: ${s(r.ab.baseline)}`,
    `Proposal: ${s(r.ab.proposal)}`,
    r.ab.reason,
  ];
  for (const n of r.notes) out.push(`Note: ${n}`);
  out.push("");
  if (r.applied) out.push(`Applied to the working tree and synced; recorded in ${cfg.memory.dir}/changelog.md. Review with 'git diff', then commit.`);
  else if (r.ab.decision === "keep") out.push(`Not applied (--no-apply). Apply it later with 'agentcrew tune ${r.proposal.id} --apply'.`);
  else out.push("Nothing changed in the team.");
  out.push(`Details: ${cfg.memory.dir}/proposals/${r.proposal.id}.md`);
  return out.join("\n");
}

/** Lines to run the weekly loop from the OS scheduler. agentcrew does not schedule anything itself. */
export function scheduleHint(root: string, cfg: Config): string {
  const cmd = cfg.hooks.command;
  // tune runs even when propose writes nothing: a proposal left untested by an earlier run gets its test then.
  return [
    "# Weekly tuning: one proposal, then its A/B test. The machine needs the harness CLIs logged in,",
    "# and cron's PATH must reach node, npx and the CLIs (set PATH= at the top of the crontab if not).",
    "",
    "# Linux / macOS (crontab -e): Mondays at 06:00",
    `0 6 * * 1 cd "${root}" && { ${cmd} propose; ${cmd} tune; }`,
    "",
    "# Windows (Task Scheduler), from a terminal:",
    `schtasks /Create /SC WEEKLY /D MON /ST 06:00 /TN agentcrew-tune /TR "cmd /c cd /d \\"${root}\\" && (${cmd} propose & ${cmd} tune)"`,
  ].join("\n");
}

/** Applies a proposal that was kept by `tune --no-apply`. */
export function applyKept(root: string, cfg: Config, id: string): Proposal {
  const p = listProposals(root, cfg).find((x) => x.id === id);
  if (!p) throw new ConfigError(`No proposal '${id}' in ${cfg.memory.dir}/proposals/.`);
  if (p.status !== "kept") throw new ConfigError(`Proposal ${id} is ${p.status}: only a kept proposal can be applied.`);
  if (p.applied) throw new ConfigError(`Proposal ${id} is already applied.`);
  applyProposal(root, cfg, p);
  p.applied = true;
  saveProposal(root, cfg, p);
  return p;
}
