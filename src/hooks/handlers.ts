import { resolve } from "node:path";
import type { Config } from "../core/config.js";
import { toPosixRelative } from "../core/fsutil.js";
import { isGitRepo, workingTreeFingerprint, workingTreeStatus } from "../core/git.js";
import { protectedBy } from "../core/glob.js";
import { openSince, readLedger, worthLearning } from "../core/ledger.js";
import { appendFailure, readLessons, recentLessons } from "../core/memory.js";
import { tailLines } from "../core/proc.js";
import { formatProofFailure, runProofs } from "../core/proof.js";
import { readStopState, STATE_DIR, writeStopState } from "../core/state.js";
import type { HookEvent, HookResult } from "./types.js";

export interface HookContext {
  root: string;
  config: Config;
  harness: string;
}

/**
 * Paths agentcrew itself writes (hooks, reviews, runs, exams, tuning); they must not count as "the agent changed
 * something", so a session that only ran `agentcrew eval` does not trigger the proofs, and the critic never reviews them.
 */
export function runtimePaths(cfg: Config): string[] {
  const m = cfg.memory.dir;
  return [`${STATE_DIR}/`, ".claude/worktrees/", `${m}/failures.jsonl`, `${m}/reviews.jsonl`, `${m}/history.jsonl`, `${m}/runs/`, `${m}/proposals/`, `${m}/scoreboard.md`, `${cfg.eval.results_dir.replace(/\/+$/, "")}/`];
}

/** One line for the human when there is something to learn from, at the start of a new session only. */
function learnReminder(ctx: HookContext, source: string | undefined): HookResult {
  if (source && source !== "startup") return {};
  const now = new Date();
  const { remarks, repeated } = worthLearning(readLedger(ctx.root, ctx.config, openSince(ctx.root, ctx.config, now), now));
  if (!remarks && !repeated) return {};
  const what = [remarks ? `${remarks} critic remark(s)` : "", repeated ? `${repeated} repeated error(s)` : ""].filter(Boolean).join(" and ");
  return { userMessage: `agentcrew: ${what} to learn from. Type ${ctx.harness === "codex" ? "$learn" : "/learn"} when you have a minute.` };
}

export function onSessionStart(ctx: HookContext, ev: Extract<HookEvent, { kind: "session-start" }>): HookResult {
  const opt = ctx.config.hooks.inject_lessons;
  if (!opt.enabled) return {};
  const reminder = learnReminder(ctx, ev.source);
  const lessons = readLessons(ctx.root, ctx.config.memory.dir);
  const recent = recentLessons(lessons, opt.max);
  if (recent.length === 0) return reminder;
  const lines = recent.map((l) => `- ${l.date ? `[${l.date}] ` : ""}${l.text}`);
  const shown = recent.length < lessons.active.length ? ` (${recent.length} most recent of ${lessons.active.length})` : "";
  return {
    ...reminder,
    context: [
      `Team lessons from ${ctx.config.memory.dir}/lessons.md${shown}. They come from past mistakes on this project; follow them:`,
      ...lines,
    ].join("\n"),
  };
}

function matchBlockedCommand(command: string, rules: readonly string[]): string | undefined {
  const normalized = command.replace(/\s+/g, " ");
  return rules.find((rule) => {
    const re = /^\/(.+)\/([a-z]*)$/.exec(rule);
    if (re) {
      try {
        return new RegExp(re[1]!, re[2]).test(command);
      } catch {
        return false;
      }
    }
    return normalized.includes(rule);
  });
}

export function onPreTool(ctx: HookContext, ev: Extract<HookEvent, { kind: "pre-tool" }>): HookResult {
  if (!ctx.config.hooks.guardrails.enabled) return {};
  const g = ctx.config.guardrails;
  if (ev.action.type === "edit") {
    for (const p of ev.action.paths) {
      const rel = toPosixRelative(ctx.root, resolve(ev.cwd, p)); // a Codex patch names files from the folder it runs in
      const hit = protectedBy(rel, g.protected_paths);
      if (hit) return { deny: `agentcrew guardrail: '${rel}' is protected (matches '${hit}' in .crew/config.yaml guardrails.protected_paths). Do not edit it; ask the human if it really must change.` };
    }
  } else if (ev.action.type === "command") {
    const hit = matchBlockedCommand(ev.action.command, g.blocked_commands);
    if (hit) return { deny: `agentcrew guardrail: commands matching '${hit}' are not allowed for agents (crew.config guardrails.blocked_commands). Leave this step to the human.` };
  }
  return {};
}

export function onPostTool(ctx: HookContext, ev: Extract<HookEvent, { kind: "post-tool" }>): HookResult {
  const opt = ctx.config.hooks.log_failures;
  if (!opt.enabled || !ev.command) return {};
  const viaPattern = ev.failed === "unknown" && ev.probableFailure !== undefined && opt.heuristic;
  if (ev.failed !== true && !viaPattern) return {};
  appendFailure(ctx.root, ctx.config.memory.dir, {
    ts: new Date().toISOString(),
    harness: ctx.harness,
    session_id: ev.sessionId,
    command: ev.command,
    exit_code: ev.exitCode,
    detection: viaPattern ? `output-pattern: ${ev.probableFailure}` : "exit-code",
    output_tail: tailLines(ev.output, 20).slice(-2000),
  });
  return {};
}

export async function onStop(ctx: HookContext, ev: Extract<HookEvent, { kind: "stop" }>): Promise<HookResult> {
  const opt = ctx.config.hooks.verify_before_stop;
  if (!opt.enabled || ctx.config.proof.length === 0) return {};

  const ignore = runtimePaths(ctx.config);
  const git = isGitRepo(ctx.root);
  if (opt.only_when_dirty && git && workingTreeStatus(ctx.root, ignore) === "") return {};

  const state = readStopState(ctx.root);
  const fingerprint = git ? workingTreeFingerprint(ctx.root, ignore) : undefined;
  if (fingerprint && state.lastGreen === fingerprint) return {};

  const key = ev.sessionId ?? "default";
  const attempts = state.sessions[key]?.attempts ?? 0;
  if (attempts >= opt.max_attempts) {
    delete state.sessions[key];
    writeStopState(ctx.root, state);
    return { userMessage: `agentcrew: proofs still failing after ${opt.max_attempts} attempts — handing back to you.` };
  }

  const results = await runProofs(ctx.config.proof, { cwd: ctx.root, budgetMs: opt.timeout_s * 1000, tailLines: opt.tail_lines });
  if (results.every((r) => r.ok)) {
    delete state.sessions[key];
    if (fingerprint) state.lastGreen = fingerprint;
    writeStopState(ctx.root, state);
    return {};
  }

  state.sessions[key] = { attempts: attempts + 1, updatedAt: new Date().toISOString() };
  writeStopState(ctx.root, state);
  return {
    block: [
      `agentcrew: not done yet — a proof command fails (attempt ${attempts + 1}/${opt.max_attempts}).`,
      `Fix the cause (do not weaken or skip tests), then finish again. If you are blocked, say so explicitly and mark the item "not verified".`,
      "",
      formatProofFailure(results),
    ].join("\n"),
  };
}
