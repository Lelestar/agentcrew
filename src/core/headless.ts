import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAdapter, resolveBinary } from "../adapters/index.js";
import type { HeadlessRequest } from "../adapters/types.js";
import type { Config, Effort, HarnessId } from "./config.js";
import { findExecutable, runCli, tailLines } from "./proc.js";

/** Set for every CLI agentcrew starts: agentcrew hooks inside it skip everything but the guardrails. */
export const NESTED_ENV = "AGENTCREW_NESTED";

export type HeadlessOutcome<T> = { ok: true; value: T; harness: HarnessId; model?: string } | { ok: false; error: string; harness: HarnessId; model?: string };

/** The model and effort a role uses on a harness (undefined model = the CLI's default). */
export function roleModel(cfg: Config, roleName: string, harness: HarnessId): { model?: string; effort?: Effort } {
  const alias = cfg.roles[roleName]?.model;
  const m = alias ? cfg.models[alias] : undefined;
  return { model: m?.[harness], effort: m?.effort };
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
 * Runs one prompt on a harness CLI in headless mode and validates the JSON answer.
 * Never throws: failures (CLI missing, not logged in, timeout, bad answer) come back as { ok: false }.
 */
export async function runHeadless<T>(
  cfg: Config,
  harness: HarnessId,
  req: Omit<HeadlessRequest, "tmpDir">,
  validate: (v: unknown) => T,
  timeoutMs: number,
): Promise<HeadlessOutcome<T>> {
  const adapter = getAdapter(harness);
  const bin = resolveBinary(adapter, cfg);
  const fail = (error: string): HeadlessOutcome<T> => ({ ok: false, error, harness, model: req.model });
  const exe = findExecutable(bin.command);
  if (!exe) {
    return fail(`${adapter.displayName} CLI not found ('${bin.command}' from ${bin.source}). Install it, or set binaries.${harness} in crew.config.yaml or ${adapter.cli.envVar}.`);
  }
  const tmpDir = mkdtempSync(join(tmpdir(), "agentcrew-"));
  try {
    const inv = adapter.headless({ ...req, tmpDir });
    const r = await runCli(exe, inv.args, { cwd: req.cwd, input: req.prompt, timeoutMs, env: { [NESTED_ENV]: "1" } });
    if (r.spawnError) return fail(`cannot start ${exe}: ${r.spawnError}`);
    if (r.timedOut) return fail(`${adapter.displayName} did not answer within ${Math.round(timeoutMs / 1000)} s`);
    const final = inv.finalText(r.stdout);
    if (!final.text) {
      const detail = tailLines(r.stderr || r.stdout, 15);
      return fail(`${final.error ?? "no answer"} (exit code ${r.code})${detail ? `\n${detail}` : ""}`);
    }
    let value: unknown;
    try {
      value = extractJson(final.text);
    } catch (e) {
      return fail(`${adapter.displayName} did not answer with JSON (${(e as Error).message}):\n${final.text.slice(0, 1000)}`);
    }
    try {
      return { ok: true, value: validate(value), harness, model: req.model };
    } catch (e) {
      return fail(`${adapter.displayName} answered with unexpected JSON: ${(e as Error).message}`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
