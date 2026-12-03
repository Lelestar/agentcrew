import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { type Config, ConfigError, findConfigFile, HARNESS_IDS, type HarnessId, loadConfig, parseConfig, resolveRoleHarness } from "../core/config.js";
import { loadGoldenTasks } from "../core/golden.js";
import { readText } from "../core/fsutil.js";
import type { Usage } from "../adapters/types.js";
import { git, mergeText, requireGitRepo, statusEntries } from "../core/git.js";
import { roleModel, runHeadless, selfCommand } from "../core/headless.js";
import { appendChangelog, changelogPath, editLessons, type FailureEntry, failuresPath, type Lesson, parseLessons, readJsonl, type ReviewEntry, reviewsPath } from "../core/memory.js";
import { CREW_DIR, loadTeam } from "../core/roles.js";
import { createTeamWorktree, removeTeamWorktree, type TeamFile } from "../core/worktree.js";
import { applyChanges, computeChanges, planAll } from "../generate/sync.js";
import { addScoreboardRow, type EvalRun, isoWeek, runEval, summarize, type TaskResult } from "./eval.js";
import type { RunReport } from "./run.js";

/** dropped = the exam said no; rejected = you said no before the exam; reverted = kept, then undone. */
export type ProposalStatus = "pending" | "kept" | "dropped" | "rejected" | "reverted";

export interface AbSide {
  evals: string[];
  tasks: number;
  graded: number;
  score?: number;
  tokens?: number;
  tokens_cached?: number;
  cost_usd?: number;
  /** Tokens per task that `cost_usd` does not cover. */
  unpriced?: number;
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
  /** The same for the known cost in dollars. */
  cost_change?: number;
  /** How often luck alone would give such a gain (0.28 = 28 %). */
  luck?: number;
  /** Tasks left out because one side could not be graded. */
  skipped?: string[];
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
  /** The role it should help, and the golden tasks that should score higher. */
  role?: string;
  tasks?: string[];
  files: TeamFile[];
  /** Each file as the proposal changed it (null = did not exist), to merge it with later edits. */
  original?: Record<string, string | null>;
  /** Once applied: what was on disk before and what was written, to undo it. */
  replaced?: Record<string, string | null>;
  proposer: { harness: HarnessId | "human"; model?: string };
  status: ProposalStatus;
  ab?: AbResult;
  applied?: boolean;
}

const AnswerSchema = z.object({
  title: z.string(),
  problem: z.string(),
  change: z.string(),
  expected: z.string(),
  role: z.string().default(""),
  tasks: z.array(z.string()).default([]),
  files: z.array(z.object({ path: z.string().min(1), content: z.string() })).max(3),
});
type Answer = z.infer<typeof AnswerSchema>;

export const PROPOSAL_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["title", "problem", "change", "expected", "role", "tasks", "files"],
  properties: {
    title: { type: "string" },
    problem: { type: "string" },
    change: { type: "string" },
    expected: { type: "string" },
    role: { type: "string" },
    tasks: { type: "array", items: { type: "string" } },
    files: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["path", "content"], properties: { path: { type: "string" }, content: { type: "string" } } },
    },
  },
};

const lf = (s: string) => s.replace(/\r\n/g, "\n");
/** A team file on disk, null when it does not exist. */
const onDisk = (root: string, path: string): string | null => {
  const text = readText(join(root, path));
  return text === undefined ? null : lf(text);
};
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
 * what agents may do without a human (sandbox, shell, hooks), so a proposal can never widen it, the model that
 * grades, and whatever decides on which provider the grader and the critic run.
 */
const FROZEN: ((c: Config) => unknown)[] = [
  (c) => c.proof,
  (c) => c.eval,
  (c) => c.guardrails,
  (c) => c.loops.tuning,
  (c) => c.memory,
  (c) => c.roles.grader,
  (c) => c.models[c.roles.grader?.model ?? ""],
  (c) => [c.harnesses, c.lead_harness],
  (c) => [c.roles[c.review.role]?.enabled, c.roles[c.review.role]?.harness, c.roles[c.review.role]?.access],
  (c) => c.prices,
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

/** Roles that change model, where one of the two models has no known cost: equal tokens could hide a much higher bill. */
function blindModelSwaps(cfg: Config, next: Config): string[] {
  const seat = (c: Config, name: string) => {
    const role = c.roles[name];
    if (!role?.enabled) return undefined;
    const harness = resolveRoleHarness(role, c, c.lead_harness);
    const { model } = roleModel(c, name, harness);
    return { key: `${harness}:${model ?? ""}`, blind: harness === "codex" && !(model && c.prices[model]) };
  };
  return Object.keys(next.roles).filter((name) => {
    if (name === cfg.close.role) return false; // not part of the exam
    const [a, b] = [seat(cfg, name), seat(next, name)];
    return !!a && !!b && a.key !== b.key && (a.blind || b.blind);
  });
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
        problems.push(`${conf.path}: changes the exam or its safety net (proof, eval, guardrails, review, memory, the grader or its model, the critic's provider, hooks, headless, prices or the tuning rules)`);
      }
      const blind = blindModelSwaps(cfg, next);
      if (blind.length) problems.push(`${conf.path}: moves ${blind.join(", ")} to or from a Codex model without a known price, so its cost cannot be compared. Pin the models and give their price under 'prices'`);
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
  // Never the items themselves: a team change written from the checklist would teach the answers, not better work.
  out.push("", "## Latest exams (where points were lost)");
  if (!evals.length) out.push("(none)");
  for (const f of evals) {
    try {
      const run = JSON.parse(readFileSync(join(resultsDir, f), "utf8")) as EvalRun;
      out.push(`- ${run.id}: score ${run.summary.score ?? "—"} (${run.summary.graded}/${run.summary.tasks} graded)`);
      for (const t of run.tasks) {
        const failed = (t.items ?? []).filter((i) => !i.pass);
        if (t.status !== "done" || failed.length) {
          const why = failed.map((i) => `${i.n}${i.cause && i.cause !== "none" ? ` (${i.cause})` : ""}`).join(", ");
          out.push(`  - ${t.task}: ${t.score ?? t.status}${why ? `, failed items ${why}` : ""}`);
        }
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
    "Propose exactly ONE change to the team setup that should raise the exam score or, if the team already passes nearly everything, do the same work for clearly less. It will be tested: the current team and the changed team both take the golden-task exam, and the change is kept only if the score clearly goes up while the cost per task grows by at most the allowed share, or if no task scores lower and the cost clearly drops.",
    "- You see where the exam loses points and why in one word, never its checklists. Improve how the team works in general, not its answers to these tasks.",
    "- The exam's grader keeps its model: to change the model or effort of a role that shares its alias, add another alias under `models` and point the role to it.",
    "- Ground it in the evidence below: a kind of failure that repeats in the exam, a repeated review lesson, a command that keeps failing, a run that needed many rounds. Say which in `problem`.",
    "- Find the weakest role first: the one behind the most failed items and REJECTs. Aim the change at it and name it in `role`.",
    "- One idea, at most 3 files. Examples: sharpen a role prompt, add or fix a skill, move a role to another model alias or effort, reword or retire lessons, change workers' parallelism or run.max_briefs.",
    `- Only these files: \`${ctx.configPath}\`, \`.crew/roles/<role>.md\`, \`.crew/skills/<name>/…\`, \`${ctx.memoryDir}/lessons.md\`. Never the exam: golden tasks, the grader, proof commands, guardrails, eval, review or tuning settings.`,
    "- `files`: the full new content of each changed file (not a diff). Keep everything you do not mean to change exactly as it is.",
    "- Do not repeat an earlier proposal that was dropped, unless the evidence changed.",
    "- If nothing in the evidence justifies a change, answer with `files: []` and say why in `problem`.",
    "- `expected`: which number should move (score, rounds to ACCEPT, tokens per task) and why. `tasks`: the golden tasks that should score higher, by name ([] when the change is about cost).",
    "",
    ctx.evidence,
    "",
    "# Current team files",
  ];
  for (const f of ctx.teamFiles) out.push("", `## ${f.path}`, "```", f.content.trimEnd(), "```");
  if (ctx.skills.length) out.push("", `Skills (read them if needed): ${ctx.skills.join(", ")}`);
  out.push("", "# Answer", "Reply with one JSON object and nothing else:", '{"title": "...", "problem": "...", "change": "...", "expected": "...", "role": "worker", "tasks": ["task-name"], "files": [{"path": ".crew/roles/worker.md", "content": "..."}]}');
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
  hooksCommand?: string;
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

  const busy = opts.force ? undefined : tooSoon(root, cfg, now);
  if (busy) return busy;

  let harness: HarnessId;
  if (opts.via) {
    if (!(HARNESS_IDS as readonly string[]).includes(opts.via)) throw new ConfigError(`--via: unknown harness '${opts.via}'`);
    harness = opts.via as HarnessId;
  } else harness = resolveRoleHarness(cfg.roles[t.role]!, cfg, cfg.lead_harness);
  const { model, effort } = roleModel(cfg, t.role, harness);
  const role = loadTeam(root, cfg).roles.find((r) => r.name === t.role)!;
  const { files: current, skills } = teamFiles(root, cfg);
  const prompt = proposePrompt(role.prompt, { evidence: evidence(root, cfg, now), teamFiles: current, skills, configPath: configRel(root), memoryDir: cfg.memory.dir });
  // The proposer reads a copy of the project without the exam.
  const wt = createTeamWorktree(root, cfg, { hooksCommand: opts.hooksCommand ?? selfCommand(), purpose: "propose" });
  const out = await runHeadless<Answer>(cfg, harness, { cwd: wt.dir, prompt, model, effort, schema: PROPOSAL_JSON_SCHEMA, tools: "readonly" }, (v) => AnswerSchema.parse(v), t.timeout_s * 1000).finally(() => removeTeamWorktree(root, wt));
  if (!out.ok) return { status: "error", message: `The proposer could not run: ${out.error}` };

  const a = out.value;
  const files = a.files.map((f) => ({ path: f.path.replace(/\\/g, "/").replace(/^\.\//, ""), content: f.content.endsWith("\n") ? f.content : `${f.content}\n` }));
  const changed = files.filter((f) => (readText(join(root, f.path)) ?? "").replace(/\r\n/g, "\n") !== f.content.replace(/\r\n/g, "\n"));
  if (!changed.length) return { status: "nothing", message: `No change proposed: ${a.problem}` };
  const problems = checkProposal(root, cfg, changed);
  if (problems.length) return { status: "error", message: `The proposal was refused:\n${problems.map((p) => `- ${p}`).join("\n")}` };

  const proposal: Proposal = {
    id: newProposalId(root, cfg, a.title, now),
    date: now.toISOString(),
    base: git(root, ["rev-parse", "HEAD"]).out.trim(),
    title: a.title,
    problem: a.problem,
    change: a.change,
    expected: a.expected,
    ...(a.role ? { role: a.role } : {}),
    ...(a.tasks.length ? { tasks: a.tasks } : {}),
    files: changed,
    original: Object.fromEntries(changed.map((f) => [f.path, onDisk(root, f.path)])),
    proposer: { harness, ...(model ? { model } : {}) },
    status: "pending",
  };
  saveProposal(root, cfg, proposal);
  return { status: "written", proposal, message: `Proposal written: ${cfg.memory.dir}/proposals/${proposal.id}.md. Read it, then test it with 'agentcrew tune' or turn it down with 'agentcrew propose --reject'.` };
}

/** One change at a time: test the pending proposal first, and let a kept one settle. */
function tooSoon(root: string, cfg: Config, now: Date): ProposeReport | undefined {
  const past = listProposals(root, cfg);
  const days = cfg.loops.tuning.min_days_between;
  const pending = past.find((p) => p.status === "pending");
  if (pending) return { status: "refused", proposal: pending, message: `Proposal ${pending.id} is not tested yet: run 'agentcrew tune' first (or --force).` };
  const kept = past.filter((p) => p.status === "kept" && now.getTime() - Date.parse(p.ab?.date ?? p.date) < days * 86_400_000).at(-1);
  if (kept) return { status: "refused", proposal: kept, message: `Proposal ${kept.id} was kept less than ${days} days ago: one change at a time (or --force).` };
  return undefined;
}

function newProposalId(root: string, cfg: Config, title: string, now: Date): string {
  const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "change";
  let id = `${now.toISOString().slice(0, 10)}-${slug}`;
  for (let n = 2; existsSync(join(proposalsDir(root, cfg), `${id}.json`)); n++) id = `${now.toISOString().slice(0, 10)}-${slug}-${n}`;
  return id;
}

/**
 * A proposal from the human: their uncommitted edits to the team files (not the lessons, which change on their own).
 * The edits move into the proposal, so the current team stays the baseline; `tune` puts them back if they win.
 */
export function proposeMine(root: string, cfg: Config, title: string, opts: { force?: boolean; now?: Date } = {}): ProposeReport {
  requireGitRepo(root, "agentcrew propose --mine");
  const now = opts.now ?? new Date();
  if (!title.trim()) throw new ConfigError('propose --mine: say what the change is, e.g. agentcrew propose --mine "Lead at xhigh".');
  const busy = opts.force ? undefined : tooSoon(root, cfg, now);
  if (busy) return busy;

  const committed = (path: string): string | null => {
    const r = git(root, ["show", `HEAD:./${path}`]);
    return r.ok ? lf(r.out) : null;
  };
  const config = configRel(root);
  const before = committed(config);
  if (before === null) throw new ConfigError(`${config} is not committed yet: commit the current team first, then edit it.`);
  const paths = [...new Set(statusEntries(root).flatMap((e) => e.paths))].filter((p) => allowedTeamPath(root, cfg, p) && p !== `${cfg.memory.dir}/lessons.md`);
  const changed = paths.filter((p) => onDisk(root, p) !== committed(p));
  if (!changed.length) return { status: "nothing", message: `No uncommitted change to the team (${config}, ${CREW_DIR}/roles/, ${CREW_DIR}/skills/). Edit it, then run this again.` };
  const gone = changed.filter((p) => onDisk(root, p) === null);
  if (gone.length) throw new ConfigError(`${gone.join(", ")}: a proposal cannot delete files. Disable the role or empty the skill instead.`);
  const files = changed.map((path) => ({ path, content: onDisk(root, path)! }));
  // Compared with the committed config: the one on disk already has the change.
  const problems = checkProposal(root, parseConfigText(before, config), files);
  if (problems.length) return { status: "error", message: `This cannot be tested as a proposal, and your files are as you left them:\n${problems.map((p) => `- ${p}`).join("\n")}` };

  const proposal: Proposal = {
    id: newProposalId(root, cfg, title, now),
    date: now.toISOString(),
    base: git(root, ["rev-parse", "HEAD"]).out.trim(),
    title: title.trim(),
    problem: "An idea of the human.",
    change: `See the diff of ${changed.join(", ")}.`,
    expected: "A higher exam score, or the same work for less.",
    files,
    original: Object.fromEntries(changed.map((p) => [p, committed(p)])),
    proposer: { harness: "human" },
    status: "pending",
  };
  saveProposal(root, cfg, proposal); // before anything is put back: from here on the edits are safe
  for (const [path, text] of Object.entries(proposal.original!)) {
    git(root, ["--literal-pathspecs", "restore", "--staged", "--", path]); // fails for a file git does not know: nothing to unstage
    if (text === null) rmSync(join(root, path), { force: true });
    else writeFileSync(join(root, path), text);
  }
  resync(root);
  return {
    status: "written",
    proposal,
    message: `Your edits moved to ${cfg.memory.dir}/proposals/${proposal.id}.md and the team is back to the committed one. 'agentcrew tune' compares the two and puts your edits back if they win.`,
  };
}

/** You read the proposal and do not want it: no exam is spent on it, and the next `propose` may write another one. */
export function rejectProposal(root: string, cfg: Config, id?: string, now = new Date()): Proposal {
  const p = listProposals(root, cfg).filter((x) => x.status === "pending" && (!id || x.id === id)).at(-1);
  if (!p) throw new ConfigError(id ? `No pending proposal '${id}'.` : "No pending proposal.");
  p.status = "rejected";
  saveProposal(root, cfg, p);
  appendChangelog(root, cfg.memory.dir, `${now.toISOString().slice(0, 10)} tune: ${p.title}. Rejected by the human before the exam. Proposal: ${cfg.memory.dir}/proposals/${p.id}.md.`);
  return p;
}

/** Writes <id>.json (for agentcrew) and <id>.md (for people, with the diff and the A/B result). */
export function saveProposal(root: string, cfg: Config, p: Proposal): void {
  const dir = proposalsDir(root, cfg);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, `${p.id}.json`), `${JSON.stringify(p, null, 2)}\n`);
  writeFileSync(join(dir, `${p.id}.md`), proposalMarkdown(root, p));
}

function fileDiff(root: string, f: TeamFile, original?: string | null): string {
  const a = (original === undefined ? (onDisk(root, f.path) ?? "") : (original ?? "")).split("\n");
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
    ...(p.role ? [`- Role it should help: ${p.role}`] : []),
    ...(p.tasks?.length ? [`- Golden tasks that should score higher: ${p.tasks.join(", ")}`] : []),
  ];
  if (p.ab) {
    const { baseline, proposal } = p.ab;
    const side = (s: AbSide) => `${s.score ?? "—"}/10 (${s.graded}/${s.tasks} graded), ${s.tokens !== undefined ? `${Math.round(s.tokens / 1000)}k tok/task` : "no token count"}${s.cost_usd !== undefined ? `, ~$${s.cost_usd.toFixed(2)} API/task` : ""}`;
    out.push(
      "",
      "## A/B test",
      `${p.ab.date.slice(0, 10)}, team on ${p.ab.harness}${p.ab.runner ? " (whole graph)" : ""}, ${p.ab.repeat} run(s) per side.`,
      "",
      `- Baseline: ${side(baseline)}`,
      `- Proposal: ${side(proposal)}`,
      ...(p.ab.skipped?.length ? [`- Left out (not graded on both sides): ${p.ab.skipped.join(", ")}`] : []),
      `- Decision: **${p.ab.decision}**. ${p.ab.reason}`,
    );
  }
  out.push("", "## Files", "", "```diff", ...p.files.map((f) => fileDiff(root, f, p.original?.[f.path])), "```", "");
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

/**
 * The same tasks on both sides. A task one side could not grade says nothing about the change and is left out,
 * except when the proposed team could not even start: that is the proposal's doing and scores 0.
 */
export function comparePairs(runs: readonly { baseline: EvalRun; proposal: EvalRun }[]): { baseline: AbSide; proposal: AbSide; gains: number[]; savings: number[]; skipped: string[] } {
  const pairs: { b: TaskResult; p: TaskResult; scores: [number, number] }[] = [];
  const skipped: string[] = [];
  for (const run of runs) {
    for (const b of run.baseline.tasks) {
      const p = run.proposal.tasks.find((t) => t.task === b.task);
      const score = p?.score ?? (p?.status === "setup-error" ? 0 : undefined);
      if (!p || b.score === undefined || score === undefined) skipped.push(b.task);
      else pairs.push({ b, p, scores: [b.score, score] });
    }
  }
  // Same for the cost: a run that timed out reports none, and must not make its side look cheaper.
  const paid = pairs.filter((x) => x.b.usage && x.p.usage);
  const avg = (xs: number[]) => xs.reduce((a, x) => a + x, 0) / xs.length;
  const priced = paid.every((x) => [x.b.usage!, x.p.usage!].every((u) => u.cost_usd !== undefined && !u.unpriced));
  const spent = (u: Usage) => (priced ? u.cost_usd! : u.tokens_in + u.tokens_out);
  const side = (key: "b" | "p", evals: string[], tasks: number): AbSide => {
    const used = paid.map((x) => x[key].usage!);
    const unpriced = used.length ? Math.round(avg(used.map((u) => u.unpriced ?? 0))) : 0;
    return {
      evals,
      tasks,
      graded: pairs.length,
      ...(pairs.length ? { score: Math.round(avg(pairs.map((x) => x.scores[key === "b" ? 0 : 1])) * 10) / 10 } : {}),
      ...(used.length ? { tokens: Math.round(avg(used.map((u) => u.tokens_in + u.tokens_out))), tokens_cached: Math.round(avg(used.map((u) => u.tokens_cached))) } : {}),
      ...(used.some((u) => u.cost_usd !== undefined) ? { cost_usd: Math.round(avg(used.map((u) => u.cost_usd ?? 0)) * 10_000) / 10_000 } : {}),
      ...(unpriced ? { unpriced } : {}),
    };
  };
  const count = (key: "baseline" | "proposal") => runs.reduce((n, r) => n + r[key].tasks.length, 0);
  return {
    baseline: side("b", runs.map((r) => r.baseline.id), count("baseline")),
    proposal: side("p", runs.map((r) => r.proposal.id), count("proposal")),
    gains: pairs.map((x) => x.scores[1] - x.scores[0]),
    savings: paid.map((x) => (spent(x.b.usage!) ? 1 - spent(x.p.usage!) / spent(x.b.usage!) : 0)),
    skipped: [...new Set(skipped)],
  };
}

/**
 * How often luck alone gives at least this total gain: if the change did nothing, each task's difference could as
 * well have gone the other way (exact sign-flip test on the paired tasks).
 */
export function luckOf(gains: readonly number[]): number {
  const steps = gains.map((g) => Math.round(g * 10));
  const observed = steps.reduce((a, b) => a + b, 0);
  let odds = new Map<number, number>([[0, 1]]);
  for (const s of steps) {
    const next = new Map<number, number>();
    for (const [sum, p] of odds) for (const v of [sum + s, sum - s]) next.set(v, (next.get(v) ?? 0) + p / 2);
    odds = next;
  }
  let p = 0;
  for (const [sum, x] of odds) if (sum >= observed) p += x;
  return Math.round(p * 1000) / 1000;
}

/** Fewer comparisons than this cannot show that a cheaper team is as good. */
const MIN_PAIRS_FOR_SAVING = 10;

/**
 * The rule of the method: keep only if the score goes up and the cost per task grows by at most `maxIncrease`.
 * One addition, for a team that already passes everything: the same work for clearly less, with no task scoring lower.
 * "Goes up" must be more than luck. The cost is in dollars when every model has a known price; otherwise neither
 * the tokens nor the known part of the cost may grow more than allowed.
 */
export function decide(
  base: AbSide,
  prop: AbSide,
  gains: readonly number[],
  rule: { maxIncrease: number; maxLuck: number; minSaving: number },
  savings: readonly number[] = [],
): { decision: "keep" | "drop"; reason: string; token_change?: number; cost_change?: number; luck?: number } {
  if (base.score === undefined || prop.score === undefined) return { decision: "drop", reason: "No task was graded on both sides, so there is nothing to compare." };
  const growth = (a?: number, b?: number) => (a && b !== undefined ? Math.round((b / a - 1) * 1000) / 1000 : undefined);
  const token_change = growth(base.tokens, prop.tokens);
  const cost_change = growth(base.cost_usd, prop.cost_usd);
  const luck = luckOf(gains);
  const numbers = { ...(token_change !== undefined ? { token_change } : {}), ...(cost_change !== undefined ? { cost_change } : {}), luck };

  const pct = (x: number) => `${x >= 0 ? "+" : ""}${Math.round(x * 100)} %`;
  const changes = [token_change !== undefined ? `tokens per task ${pct(token_change)}` : "", cost_change !== undefined ? `cost per task ${pct(cost_change)}` : ""].filter(Boolean);
  const also = changes.length ? `, ${changes.join(", ")}` : "";
  const scores = `${base.score} → ${prop.score}`;
  const total = gains.reduce((a, b) => a + b, 0);
  const allPriced = cost_change !== undefined && !base.unpriced && !prop.unpriced;
  const change = allPriced ? cost_change : token_change;
  // Without prices, neither the cached tokens nor the known part of the cost may hide what the new tokens save.
  const hidden = !allPriced && ((prop.tokens_cached ?? 0) > (base.tokens_cached ?? 0) || (cost_change ?? 0) > 0);
  const proven = savings.length >= MIN_PAIRS_FOR_SAVING && luckOf(savings.map((s) => s * 10)) <= rule.maxLuck;
  if (rule.minSaving < 1 && change !== undefined && change <= -rule.minSaving && !hidden && proven && gains.every((g) => g > -0.001)) {
    return { decision: "keep", reason: `No task scored lower (${scores}) and it costs less${also}.`, ...numbers };
  }
  if (total <= 0.001) return { decision: "drop", reason: `The score did not go up (${scores}${also}).`, ...numbers };

  const over = [
    ...(cost_change !== undefined && cost_change > rule.maxIncrease ? [`the cost per task grew ${pct(cost_change)}`] : []),
    ...(!allPriced && token_change !== undefined && token_change > rule.maxIncrease ? [`tokens per task grew ${pct(token_change)}`] : []),
  ];
  if (over.length) return { decision: "drop", reason: `The score went up (${scores}) but ${over.join(" and ")}, over the ${pct(rule.maxIncrease)} allowed.`, ...numbers };
  if (luck > rule.maxLuck) {
    return {
      decision: "drop",
      reason: `The score went up (${scores}), but luck alone gives such a gain ${Math.round(luck * 100)} % of the time (limit ${Math.round(rule.maxLuck * 100)} %). More runs (--repeat) or more golden tasks give a clearer answer.`,
      ...numbers,
    };
  }
  return { decision: "keep", reason: `The score went up (${scores})${also}.`, ...numbers };
}

/** The proposal on top of the team files as they are now. Throws when both changed the same lines. */
function rebaseFiles(root: string, cfg: Config, p: Proposal): void {
  const original = p.original ?? Object.fromEntries(p.files.map((f) => [f.path, onDisk(root, f.path)])); // written by 0.5
  const clash: string[] = [];
  const files = p.files.map((f) => {
    const [now, was] = [onDisk(root, f.path), original[f.path] ?? null];
    if (now === was) return f;
    const merged = mergeFile(cfg, f.path, now, was, f.content);
    if (typeof merged !== "string") clash.push(f.path);
    return { path: f.path, content: typeof merged === "string" ? merged : f.content };
  });
  if (clash.length) {
    throw new ConfigError(`${clash.join(", ")} changed since proposal ${p.id} was written, in the same place. Turn it down with 'agentcrew propose --reject' and write a new one.`);
  }
  p.files = files;
  p.original = Object.fromEntries(files.map((f) => [f.path, onDisk(root, f.path)]));
}

/** What `next` changed from `base`, on top of `current`. null = the file does not exist; undefined = conflict. */
function mergeFile(cfg: Config, path: string, current: string | null, base: string | null, next: string | null): string | null | undefined {
  if (current === base || current === next) return next;
  if (current === null || base === null || next === null) return undefined;
  const merged = mergeText(current, base, next);
  if (merged !== undefined || path !== `${cfg.memory.dir}/lessons.md`) return merged;
  // Lessons are a list: two additions at the end are no conflict.
  const [b, n, c] = [base, next, current].map((t) => parseLessons(t).active) as [Lesson[], Lesson[], Lesson[]];
  const has = (list: Lesson[], l: Lesson) => list.some((x) => x.text.trim().toLowerCase() === l.text.trim().toLowerCase());
  return editLessons(current, { add: n.filter((l) => !has(b, l) && !has(c, l)), retire: b.filter((l) => !has(n, l)).map((l) => l.text) });
}

export async function tune(root: string, cfg: Config, opts: TuneOptions = {}): Promise<TuneReport> {
  requireGitRepo(root, "agentcrew tune");
  const all = listProposals(root, cfg);
  const proposal = opts.id ? all.find((p) => p.id === opts.id) : all.filter((p) => p.status === "pending").at(-1);
  if (!proposal) throw new ConfigError(opts.id ? `No proposal '${opts.id}' in ${cfg.memory.dir}/proposals/.` : "No pending proposal: write one with 'agentcrew propose'.");
  if (proposal.applied) throw new ConfigError(`Proposal ${proposal.id} is already applied to the team.`);
  rebaseFiles(root, cfg, proposal);
  const problems = checkProposal(root, cfg, proposal.files);
  if (problems.length) throw new ConfigError(`Proposal ${proposal.id} cannot be tested:\n${problems.map((p) => `- ${p}`).join("\n")}`);

  const t = cfg.loops.tuning;
  const now = opts.now ?? new Date();
  const repeat = opts.repeat ?? t.repeat;
  const runner = opts.runner ?? t.runner;
  const notes: string[] = [];
  // With n paired tasks, even a gain on every one of them comes from luck 1 time in 2^n: say so before spending two exams.
  const tasks = opts.tasks?.length ?? loadGoldenTasks(root, cfg).filter((x) => !x.problems.length).length;
  if (tasks && 0.5 ** (tasks * repeat) > t.max_luck) {
    const enough = Math.ceil(Math.log2(1 / t.max_luck) / tasks);
    throw new ConfigError(`${tasks} golden task(s) × ${repeat} run(s) cannot tell a better team from luck. Add golden tasks, or use --repeat ${enough}.`);
  }

  const common = { tasks: opts.tasks, harness: opts.harness, runner, hooksCommand: opts.hooksCommand, scoreboard: false, now };
  const runs: { baseline: EvalRun; proposal: EvalRun }[] = [];
  for (let i = 1; i <= repeat; i++) {
    const n = repeat > 1 ? ` (${i}/${repeat})` : "";
    const onProgress = (l: string) => opts.onProgress?.(`  ${l}`);
    const runBaseline = () => {
      opts.onProgress?.(`baseline${n}: the current team`);
      return runEval(root, cfg, { ...common, label: `tune-${proposal.id}-baseline`, onProgress });
    };
    const runProposal = () => {
      opts.onProgress?.(`proposal${n}: ${proposal.title}`);
      return runEval(root, cfg, { ...common, label: `tune-${proposal.id}-proposal`, overlay: proposal.files, onProgress });
    };
    // Every other time the proposal goes first, so neither side always gets the fresher cache or rate limit.
    if (i % 2) {
      const baseline = await runBaseline();
      runs.push({ baseline, proposal: await runProposal() });
    } else {
      const changed = await runProposal();
      runs.push({ baseline: await runBaseline(), proposal: changed });
    }
  }
  const { baseline, proposal: prop, gains, savings, skipped } = comparePairs(runs);
  const verdict = decide(baseline, prop, gains, { maxIncrease: t.max_cost_increase, maxLuck: t.max_luck, minSaving: t.min_saving }, savings);
  const harness = runs[0]!.baseline.harness;
  const ab: AbResult = { date: now.toISOString(), harness, runner, repeat, baseline, proposal: prop, ...(skipped.length ? { skipped } : {}), ...verdict };

  // One scoreboard row per side, over all repeats.
  for (const [label, tasks] of [
    [`tune ${proposal.id}: baseline`, runs.flatMap((r) => r.baseline.tasks)],
    [`tune ${proposal.id}: proposal (${verdict.decision})`, runs.flatMap((r) => r.proposal.tasks)],
  ] as const) {
    addScoreboardRow(root, cfg, { id: label, label, date: now.toISOString(), week: isoWeek(now), harness, tasks, summary: summarize(tasks) });
  }

  proposal.ab = ab;
  proposal.status = verdict.decision === "keep" ? "kept" : "dropped";
  let applied = false;
  saveProposal(root, cfg, proposal); // the exams are paid for: keep their result whatever happens next
  if (verdict.decision === "keep" && !opts.noApply) {
    try {
      applyProposal(root, proposal);
      applied = true;
    } catch (e) {
      notes.push(`Kept, but not applied: ${(e as Error).message}`);
    }
  }
  if (!applied) {
    const what = verdict.decision === "keep" ? "Kept, not applied yet" : "Dropped";
    appendChangelog(root, cfg.memory.dir, `${now.toISOString().slice(0, 10)} tune: ${proposal.title}. ${what}. ${verdict.reason} Proposal: ${cfg.memory.dir}/proposals/${proposal.id}.md.`);
  }
  saveProposal(root, cfg, proposal);
  return { proposal, ab, applied, notes };
}

function resync(root: string): void {
  const planned = planAll(root, loadConfig(root));
  applyChanges(root, planned, computeChanges(root, planned));
}

/**
 * Writes a kept proposal into the working tree, on top of what changed there since, regenerates the native files
 * and records the change with its revert in the team changelog. Nothing is committed: the human reviews `git diff`.
 */
export function applyProposal(root: string, p: Proposal): void {
  const cfg = loadConfig(root); // as it is now: an exam takes hours
  rebaseFiles(root, cfg, p);
  const problems = checkProposal(root, cfg, p.files);
  if (problems.length) throw new ConfigError(problems.join("; "));
  p.replaced = Object.fromEntries(p.files.map((f) => [f.path, onDisk(root, f.path)]));
  for (const f of p.files) {
    mkdirSync(dirname(join(root, f.path)), { recursive: true });
    writeFileSync(join(root, f.path), f.content);
  }
  p.applied = true;
  resync(root);
  appendChangelog(root, cfg.memory.dir, `${p.ab?.date.slice(0, 10) ?? p.date.slice(0, 10)} tune: ${p.title}. ${p.ab?.reason ?? ""} Proposal: ${cfg.memory.dir}/proposals/${p.id}.md. Revert: agentcrew revert ${p.id}`);
}

/** Takes an applied proposal back out of the team files, keeping what changed there since. */
export function revertProposal(root: string, cfg: Config, p: Proposal): void {
  if (!p.applied) throw new ConfigError(`Proposal ${p.id} is not applied.`);
  if (!p.replaced) throw new ConfigError(`Proposal ${p.id} was applied by an older agentcrew: undo it with git, see ${cfg.memory.dir}/changelog.md.`);
  const back = p.files.map((f) => ({ path: f.path, content: mergeFile(cfg, f.path, onDisk(root, f.path), f.content, p.replaced![f.path] ?? null) }));
  const clash = back.filter((f) => f.content === undefined).map((f) => f.path);
  if (clash.length) throw new ConfigError(`${clash.join(", ")} changed since, in the same place: undo it by hand, from the diff in ${cfg.memory.dir}/proposals/${p.id}.md.`);
  for (const f of back) {
    if (f.content === null) rmSync(join(root, f.path), { force: true });
    else writeFileSync(join(root, f.path), f.content!);
  }
  p.applied = false;
  p.status = "reverted";
  saveProposal(root, cfg, p);
  resync(root);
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
  else if (r.ab.decision === "keep") out.push(`Not applied. Apply it later with 'agentcrew tune ${r.proposal.id} --apply'.`);
  else out.push("Nothing changed in the team.");
  out.push(`Details: ${cfg.memory.dir}/proposals/${r.proposal.id}.md`);
  return out.join("\n");
}

/** Lines to run the weekly loop from the OS scheduler. agentcrew does not schedule anything itself. */
export function scheduleHint(root: string, cfg: Config): string {
  const cmd = cfg.hooks.command;
  const ps = (s: string) => `'${s.replace(/'/g, "''")}'`;
  return [
    "# Weekly tuning: a proposal every Monday at 06:00. Read it in two minutes, then run 'agentcrew tune' to test it,",
    "# or 'agentcrew propose --reject'. The exam and the change to the team wait for you.",
    "# The machine needs the harness CLIs logged in.",
    "",
    "# Linux / macOS (crontab -e). cron's PATH must reach node, npx and the CLIs (set PATH= at the top if not):",
    `0 6 * * 1 cd "${root}" && ${cmd} propose`,
    "",
    "# Windows, from PowerShell:",
    `Register-ScheduledTask -TaskName agentcrew-propose -Trigger (New-ScheduledTaskTrigger -Weekly -DaysOfWeek Monday -At 06:00) -Action (New-ScheduledTaskAction -Execute cmd.exe -Argument ${ps(`/c ${cmd} propose`)} -WorkingDirectory ${ps(root)})`,
  ].join("\n");
}

/** Applies a proposal that was kept by `tune --no-apply`. */
export function applyKept(root: string, cfg: Config, id: string): Proposal {
  const p = listProposals(root, cfg).find((x) => x.id === id);
  if (!p) throw new ConfigError(`No proposal '${id}' in ${cfg.memory.dir}/proposals/.`);
  if (p.status !== "kept") throw new ConfigError(`Proposal ${id} is ${p.status}: only a kept proposal can be applied.`);
  if (p.applied) throw new ConfigError(`Proposal ${id} is already applied.`);
  applyProposal(root, p);
  saveProposal(root, cfg, p);
  return p;
}
