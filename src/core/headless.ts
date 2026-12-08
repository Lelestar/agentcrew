import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { getAdapter, resolveBinary } from "../adapters/index.js";
import type { HeadlessRequest, Usage } from "../adapters/types.js";
import type { Config, Effort, HarnessId } from "./config.js";
import { findExecutable, runCli, tailLines } from "./proc.js";

/** Set for the reviewer and scribe CLIs agentcrew starts: agentcrew hooks inside them skip everything but the guardrails. */
export const NESTED_ENV = "AGENTCREW_NESTED";

export type HeadlessOutcome<T> =
  | { ok: true; value: T; harness: HarnessId; model?: string; usage?: Usage; durationMs: number }
  | { ok: false; error: string; harness: HarnessId; model?: string; usage?: Usage; durationMs: number };

/** The model and effort a role uses on a harness (undefined model = the CLI's default). */
export function roleModel(cfg: Config, roleName: string, harness: HarnessId): { model?: string; effort?: Effort } {
  const alias = cfg.roles[roleName]?.model;
  const m = alias ? cfg.models[alias] : undefined;
  return { model: m?.[harness], effort: m?.effort };
}

/** Adds what a run cost when its CLI does not say (Codex), from `prices`; tokens without a price are counted apart. */
export function priceUsage(cfg: Config, model: string | undefined, u: Usage | undefined): Usage | undefined {
  if (!u || u.cost_usd !== undefined) return u;
  const p = model ? cfg.prices[model] : undefined;
  if (!p) return { ...u, unpriced: u.tokens_in + u.tokens_out };
  return { ...u, cost_usd: Math.round((u.tokens_in * p.input + u.tokens_cached * p.cached + u.tokens_out * p.output) / 100) / 10_000 };
}

/** Pulls a JSON object out of a model answer (bare JSON, a ```json fence, or prose around one object). */
export function extractJson(text: string): unknown {
  const t = text.trim();
  const fenced = /```(?:json)?\s*\n([\s\S]*?)\n```/.exec(t)?.[1];
  for (const candidate of [t, fenced]) {
    if (!candidate) continue;
    try {
      return JSON.parse(candidate);
    } catch {
      /* try the next form */
    }
  }
  const start = t.indexOf("{");
  const end = t.lastIndexOf("}");
  if (start !== -1 && end > start) return JSON.parse(t.slice(start, end + 1));
  throw new Error("no JSON object in the answer");
}

/**
 * Runs one prompt on a harness CLI in headless mode and returns its final text.
 * Never throws: failures (CLI missing, not logged in, timeout) come back as { ok: false }.
 * `nested` (default true) marks the CLI as started by agentcrew, so the team hooks inside it stay quiet;
 * eval runs pass false because they measure the team with its hooks.
 */
export async function runAgent(
  cfg: Config,
  harness: HarnessId,
  req: Omit<HeadlessRequest, "tmpDir">,
  timeoutMs: number,
  opts: { nested?: boolean } = {},
): Promise<HeadlessOutcome<string>> {
  const adapter = getAdapter(harness);
  const bin = resolveBinary(adapter, cfg);
  const started = Date.now();
  const fail = (error: string, usage?: Usage): HeadlessOutcome<string> => ({ ok: false, error, harness, model: req.model, usage, durationMs: Date.now() - started });
  const exe = findExecutable(bin.command);
  if (!exe) return fail(missingCli(cfg, harness)!);
  const tmpDir = mkdtempSync(join(tmpdir(), "agentcrew-"));
  try {
    const inv = adapter.headless({ ...req, tmpDir });
    // Without the marks of the session agentcrew runs in, so the hooks and reviews inside know which harness they are in.
    const env = { CLAUDECODE: undefined, CODEX_THREAD_ID: undefined, CODEX_SESSION_ID: undefined, ...(opts.nested === false ? {} : { [NESTED_ENV]: "1" }) };
    const r = await runCli(exe, inv.args, { cwd: req.cwd, input: req.prompt, timeoutMs, env });
    if (r.spawnError) return fail(`cannot start ${exe}: ${r.spawnError}`);
    const answer = inv.finalText(r.stdout);
    const final = { ...answer, usage: priceUsage(cfg, req.model, answer.usage) };
    if (r.timedOut) return fail(`${adapter.displayName} did not finish within ${Math.round(timeoutMs / 1000)} s`, final.usage);
    if (!final.text) {
      const detail = tailLines(r.stderr || r.stdout, 15);
      return fail(`${final.error ?? "no answer"} (exit code ${r.code})${detail ? `\n${detail}` : ""}`, final.usage);
    }
    return { ok: true, value: final.text, harness, model: req.model, usage: final.usage, durationMs: Date.now() - started };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Why a harness CLI cannot run on this machine (not installed), or undefined. */
export function missingCli(cfg: Config, harness: HarnessId): string | undefined {
  const adapter = getAdapter(harness);
  const bin = resolveBinary(adapter, cfg);
  if (findExecutable(bin.command)) return undefined;
  return `${adapter.displayName} CLI not found ('${bin.command}' from ${bin.source}). Install it, or set binaries.${harness} in .crew/config.yaml or ${adapter.cli.envVar}.`;
}

export function addUsage(total: Usage, u: Usage | undefined): void {
  if (!u) return;
  total.tokens_in += u.tokens_in;
  total.tokens_cached += u.tokens_cached;
  total.tokens_out += u.tokens_out;
  if (u.unpriced) total.unpriced = (total.unpriced ?? 0) + u.unpriced;
  if (u.cost_usd !== undefined) total.cost_usd = Math.round(((total.cost_usd ?? 0) + u.cost_usd) * 10_000) / 10_000;
}

/** Like runAgent, for a JSON answer validated by `validate`. A malformed answer gets one more try. */
export async function runHeadless<T>(
  cfg: Config,
  harness: HarnessId,
  req: Omit<HeadlessRequest, "tmpDir">,
  validate: (v: unknown) => T,
  timeoutMs: number,
): Promise<HeadlessOutcome<T>> {
  const first = await runJson(cfg, harness, req, validate, timeoutMs);
  if (first.ok || !first.malformed) return first;
  const again = await runJson(cfg, harness, req, validate, timeoutMs);
  const usage: Usage = { tokens_in: 0, tokens_cached: 0, tokens_out: 0 };
  addUsage(usage, first.usage);
  addUsage(usage, again.usage);
  return { ...again, durationMs: first.durationMs + again.durationMs, ...(first.usage || again.usage ? { usage } : {}) };
}

async function runJson<T>(
  cfg: Config,
  harness: HarnessId,
  req: Omit<HeadlessRequest, "tmpDir">,
  validate: (v: unknown) => T,
  timeoutMs: number,
): Promise<HeadlessOutcome<T> & { malformed?: boolean }> {
  const r = await runAgent(cfg, harness, req, timeoutMs);
  if (!r.ok) return r;
  const name = getAdapter(harness).displayName;
  let value: unknown;
  try {
    value = extractJson(r.value);
  } catch (e) {
    return { ...r, ok: false, malformed: true, error: `${name} did not answer with JSON (${(e as Error).message}):\n${r.value.slice(0, 1000)}` };
  }
  try {
    return { ...r, value: validate(value) };
  } catch (e) {
    return { ...r, ok: false, malformed: true, error: `${name} answered with unexpected JSON: ${(e as Error).message}` };
  }
}

/** Request fields for an agent that edits files without a human (`run`, `eval`), from `headless` in the config. */
export function headlessEdit(cfg: Config): Pick<HeadlessRequest, "tools" | "allowShell" | "trustProjectHooks" | "fullAccess"> {
  return {
    tools: "edit",
    allowShell: cfg.headless.allow_shell,
    trustProjectHooks: cfg.headless.trust_codex_hooks,
    fullAccess: cfg.headless.codex_sandbox === "danger-full-access",
  };
}

/** How hooks in agentcrew's own worktrees call this agentcrew, so the worktrees need no install of it. */
export function selfCommand(): string {
  const cli = fileURLToPath(new URL("../cli.js", import.meta.url)).replace(/\\/g, "/");
  return `node "${cli}"`;
}
