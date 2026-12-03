import { z } from "zod";
import type { Usage } from "../adapters/types.js";
import { type Config, ConfigError, detectCurrentHarness, HARNESS_IDS, type HarnessId, resolveRoleHarness } from "../core/config.js";
import { diffForReview, git, requireGitRepo, restoreTree, type ReviewDiff, snapshotTree } from "../core/git.js";
import { roleModel, runHeadless } from "../core/headless.js";
import { appendReview, readLessons } from "../core/memory.js";
import { formatProofFailure, type ProofResult, runProofs } from "../core/proof.js";
import { loadTeam } from "../core/roles.js";
import { type LastReject, readLastReject, writeLastReject } from "../core/state.js";
import { runtimePaths } from "../hooks/handlers.js";

const IssueSchema = z.object({
  file: z.string(),
  line: z.number().int().nullable(),
  problem: z.string(),
  fix: z.string(),
});
export type ReviewIssue = z.infer<typeof IssueSchema>;

const AnswerSchema = z.object({
  verdict: z.enum(["ACCEPT", "REJECT"]),
  summary: z.string(),
  issues: z.array(IssueSchema),
  lesson: z.string().nullable(),
  lessons_relevant: z.array(z.number().int()),
});
type Answer = z.infer<typeof AnswerSchema>;

/** Same shape as AnswerSchema, in the strict form Codex `--output-schema` requires. */
export const REVIEW_JSON_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "summary", "issues", "lesson", "lessons_relevant"],
  properties: {
    verdict: { type: "string", enum: ["ACCEPT", "REJECT"] },
    summary: { type: "string" },
    issues: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["file", "line", "problem", "fix"],
        properties: {
          file: { type: "string" },
          line: { type: ["integer", "null"] },
          problem: { type: "string" },
          fix: { type: "string" },
        },
      },
    },
    lesson: { type: ["string", "null"] },
    lessons_relevant: { type: "array", items: { type: "integer" } },
  },
};

export interface ReviewOptions {
  /** Harness that runs the review. Default: from the role's `harness` setting. */
  via?: string;
  /** Review the changes since this git revision (default HEAD: the uncommitted work). */
  base?: string;
  skipProof?: boolean;
  /** What was asked for (the request, the briefs with their "done means"): the reviewer checks the change against it. */
  request?: string;
  /** `root` is a throwaway copy: the reviewer may run commands there. Files it changes are put back. */
  throwaway?: boolean;
  env?: NodeJS.ProcessEnv;
}

export interface ReviewReport {
  verdict: "ACCEPT" | "REJECT" | "NOTHING" | "ERROR";
  source: "model" | "proof" | "none";
  reviewer?: HarnessId;
  model?: string;
  summary: string;
  issues: ReviewIssue[];
  /** REJECTs in a row on this change, this one included. */
  round?: number;
  lesson?: string;
  proofs: ProofResult[];
  error?: string;
  /** What the reviewer CLI consumed (absent when no model was called). */
  usage?: Usage;
  durationMs?: number;
}

function pickReviewer(cfg: Config, roleName: string, via: string | undefined, env: NodeJS.ProcessEnv): { reviewer: HarnessId; from?: HarnessId } {
  const from = detectCurrentHarness(env);
  if (via) {
    if (!(HARNESS_IDS as readonly string[]).includes(via)) throw new ConfigError(`--via: unknown harness '${via}' (expected ${HARNESS_IDS.join(" or ")})`);
    return { reviewer: via as HarnessId, from };
  }
  // From a plain terminal, assume the lead wrote the code.
  return { reviewer: resolveRoleHarness(cfg.roles[roleName]!, cfg, from ?? cfg.lead_harness), from };
}

export function reviewPrompt(rolePrompt: string, ctx: { proofs: ProofResult[]; skipped: boolean; lessons: string[]; diff: ReviewDiff; request?: string; previous?: LastReject; canRun?: boolean }): string {
  const request = ctx.request?.trim();
  const out: string[] = [rolePrompt.trim(), "", "---", "", "# Headless review (agentcrew review)", ""];
  out.push("These instructions replace any other answer format above.");
  if (ctx.skipped) out.push("- The proof commands were not run for this review.");
  else if (ctx.proofs.length) out.push(`- agentcrew already ran the proof commands and they pass (${ctx.proofs.map((p) => `\`${p.command}\``).join(", ")}). Do not run them again.`);
  else out.push("- No proof commands are configured: judge from the code alone and say so in the summary.");
  out.push("- Review the change below. You may read any file of the project to check it. Do not modify anything.");
  if (ctx.canRun) out.push("- You are in a throwaway copy of the project: when reading does not settle whether something works, run it.");
  if (request) {
    out.push(
      "- Check it against the request below: go through every part and every \"done means\" item. A missing or half-done part is a REJECT, and so is a change to a file the request neither names nor needs.",
    );
  } else out.push("- The request behind this change was not given: judge the change on its own.");
  out.push(
    "- REJECT only for real problems: a bug on inputs the code can realistically get, a requirement not met, missing or weakened tests, a claim the code does not support. Read the request as its author most likely meant it, and ask for each problem: would they send the work back for this? If not, put it in the summary and ACCEPT.",
  );
  out.push(
    "- Not reasons to reject: a test that checks the right behaviour with another input than the request's example, style preferences, and edge cases outside the realistic input range (extreme numeric values, writing systems the request does not mention, hypothetical misuse) unless the change is about them. Mention those in the summary instead.",
  );
  out.push(
    "- On REJECT, list the issues with `file`, `line` (or null) and the expected result as `fix`, and give one reusable `lesson` that would have prevented the main issue. On ACCEPT, `issues` is [] and `lesson` is null.",
  );
  if (ctx.previous) {
    out.push(
      "- You already rejected an earlier version of this change (see \"Your previous review\"). Check first that each of its points is fixed. Then look for problems the fixes brought in. Anything else you let pass last time is a reason to reject only if it is a bug or a missing requirement. If that review is about another change, ignore it.",
    );
  }
  if (ctx.lessons.length) {
    out.push("- `lessons_relevant`: the numbers of the team lessons below that apply to this change, whether it follows or breaks them ([] if none).");
    out.push("", "## Team lessons");
    ctx.lessons.forEach((l, i) => out.push(`${i + 1}. ${l}`));
  } else {
    out.push("- `lessons_relevant`: [] (the team has no lessons yet).");
  }
  out.push("", "## Answer", "Reply with one JSON object and nothing else:");
  out.push('{"verdict": "ACCEPT" | "REJECT", "summary": "one or two sentences", "issues": [{"file": "path", "line": 12, "problem": "...", "fix": "..."}], "lesson": "rule" | null, "lessons_relevant": [1, 3]}');
  if (request) out.push("", "## Request", request);
  if (ctx.previous) {
    out.push("", "## Your previous review: REJECT", ctx.previous.summary);
    ctx.previous.issues.forEach((i, n) => out.push(`${n + 1}. ${i.file}${i.line ? `:${i.line}` : ""} — ${i.problem} Expected: ${i.fix}`));
  }
  out.push("", `## Change (vs ${ctx.diff.base}; files: ${ctx.diff.files.join(", ")})`);
  if (ctx.diff.truncated) out.push("The diff is cut: read the listed files yourself for the rest.");
  out.push("```diff", ctx.diff.text, "```");
  return out.join("\n");
}

export async function review(root: string, cfg: Config, opts: ReviewOptions = {}): Promise<ReviewReport> {
  const env = opts.env ?? process.env;
  const roleName = cfg.review.role;
  if (!cfg.roles[roleName]?.enabled) throw new ConfigError(`review.role is '${roleName}' but crew.config.yaml has no enabled role with that name.`);
  requireGitRepo(root, "agentcrew review (it reviews the uncommitted changes)");

  const diff = diffForReview(root, { base: opts.base, ignore: runtimePaths(cfg), maxBytes: cfg.review.max_diff_kb * 1024 });
  if (!diff.files.length) return { verdict: "NOTHING", source: "none", summary: `No changes to review (vs ${diff.base}).`, issues: [], proofs: [] };

  const { reviewer, from } = pickReviewer(cfg, roleName, opts.via, env);
  const now = () => new Date().toISOString();

  // 1. Proofs first: a red proof is a REJECT, no need to spend a model call on it.
  const skipped = !!opts.skipProof || !cfg.review.run_proofs;
  let proofs: ProofResult[] = [];
  if (!skipped && cfg.proof.length) {
    const v = cfg.hooks.verify_before_stop;
    proofs = await runProofs(cfg.proof, { cwd: root, budgetMs: v.timeout_s * 1000, tailLines: v.tail_lines });
    if (proofs.some((p) => !p.ok)) {
      const issues = proofs
        .filter((p) => !p.ok && !p.skipped)
        .map((p) => ({ file: "(proof)", line: null, problem: `\`${p.command}\` ${p.timedOut ? "timed out" : `failed with exit code ${p.code}`}`, fix: "make it pass" }));
      appendReview(root, cfg.memory.dir, {
        ts: now(),
        reviewer: "proof",
        ...(from ? { requested_from: from } : {}),
        verdict: "REJECT",
        source: "proof",
        summary: issues.map((i) => i.problem).join("; "),
        issues: issues.length,
        lessons_relevant: [],
      });
      return { verdict: "REJECT", source: "proof", summary: `A proof command fails, so the change is not done.\n\n${formatProofFailure(proofs)}`, issues, proofs };
    }
  }

  // 2. The reviewer, on the other provider when the role says so.
  const role = loadTeam(root, cfg).roles.find((r) => r.name === roleName)!;
  const lessons = readLessons(root, cfg.memory.dir).active.slice(-cfg.memory.max_active_lessons).map((l) => l.text);
  const { model, effort } = roleModel(cfg, roleName, reviewer);
  const base = git(root, ["rev-parse", "--verify", "--quiet", `${opts.base ?? "HEAD"}^{commit}`]).out.trim();
  const previous = readLastReject(root, base);
  const before = opts.throwaway && cfg.headless.allow_shell ? snapshotTree(root) : undefined;
  const canRun = !!before;
  const outcome = await runHeadless<Answer>(
    cfg,
    reviewer,
    {
      cwd: root,
      prompt: reviewPrompt(role.prompt, { proofs, skipped, lessons, diff, request: opts.request, previous, canRun }),
      model,
      effort,
      schema: REVIEW_JSON_SCHEMA,
      tools: canRun ? "verify" : "readonly",
      fullAccess: cfg.headless.codex_sandbox === "danger-full-access",
    },
    (v) => AnswerSchema.parse(v),
    cfg.review.timeout_s * 1000,
  );
  const spent = { ...(outcome.usage ? { usage: outcome.usage } : {}), durationMs: outcome.durationMs };
  if (before) {
    try {
      restoreTree(root, before);
    } catch (e) {
      return { verdict: "ERROR", source: "model", reviewer, model, summary: "The reviewer changed files that could not be put back.", issues: [], proofs, error: (e as Error).message, ...spent };
    }
  }
  if (!outcome.ok) return { verdict: "ERROR", source: "model", reviewer, model, summary: "The review could not run.", issues: [], proofs, error: outcome.error, ...spent };

  const a = outcome.value;
  const lesson = a.verdict === "REJECT" && a.lesson?.trim() ? a.lesson.trim() : undefined;
  // Past the last fix round the human took over: what comes next is a new series.
  const round = previous && previous.round <= cfg.loops.fix_rounds ? previous.round + 1 : 1;
  writeLastReject(root, a.verdict === "REJECT" ? { base, ts: now(), round, ...(opts.request ? { request: opts.request } : {}), summary: a.summary, issues: a.issues } : undefined);
  appendReview(root, cfg.memory.dir, {
    ts: now(),
    reviewer,
    ...(from ? { requested_from: from } : {}),
    ...(model ? { model } : {}),
    verdict: a.verdict,
    source: "model",
    summary: a.summary,
    issues: a.verdict === "REJECT" ? a.issues.length : 0,
    ...(lesson ? { lesson } : {}),
    lessons_relevant: [...new Set(a.lessons_relevant)].map((n) => lessons[n - 1]).filter((l): l is string => !!l),
  });
  return { verdict: a.verdict, source: "model", reviewer, model, summary: a.summary, issues: a.verdict === "REJECT" ? a.issues : [], ...(a.verdict === "REJECT" ? { round } : {}), lesson, proofs, ...spent };
}

export function formatReview(r: ReviewReport, cfg: Config, displayName: (h: HarnessId) => string): string {
  const who = r.reviewer ? ` by ${displayName(r.reviewer)}${r.model ? ` (${r.model})` : ""}` : "";
  if (r.verdict === "NOTHING") return `agentcrew review: ${r.summary}`;
  if (r.verdict === "ERROR") {
    return [`agentcrew review: ERROR — ${r.summary}${who ? ` Reviewer:${who}.` : ""}`, r.error ?? "", "No verdict: do not treat the change as reviewed."].join("\n");
  }
  const out = [`agentcrew review${r.source === "proof" ? " (proof)" : who}: ${r.verdict}`, "", r.summary];
  if (r.issues.length) {
    out.push("");
    r.issues.forEach((i, n) => out.push(`${n + 1}. ${i.file}${i.line ? `:${i.line}` : ""} — ${i.problem}`, `   expected: ${i.fix}`));
  }
  if (r.lesson) out.push("", `LESSON: ${r.lesson}`);
  out.push("");
  const max = cfg.loops.fix_rounds;
  if (r.round && r.round > max) out.push(`STOP: still rejected after ${max} fix round(s). Do not fix or review again. Make sure the work is in the project's main checkout (bring it over if it is still in a worker's worktree), then give the human the open points above.`);
  else if (r.round) out.push(`Fix the points above, then run the review again with the same request (fix round ${r.round} of ${max}, then the human decides).`);
  else if (r.verdict === "REJECT") out.push("Make the proof commands pass, then run the review again.");
  out.push(`Recorded in ${cfg.memory.dir}/reviews.jsonl.`);
  return out.join("\n");
}
