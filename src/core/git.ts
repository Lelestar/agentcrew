import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSyncSafe } from "./proc.js";

export function git(cwd: string, args: string[]): { ok: boolean; out: string; err: string; spawnError?: string } {
  const r = spawnSyncSafe("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "", err: (r.stderr ?? "").trim(), ...(r.error ? { spawnError: r.error.message } : {}) };
}

export function isGitRepo(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--is-inside-work-tree"]).out.trim() === "true";
}

/**
 * For commands that need git: throws a clear message when git cannot start at all (not installed, or a sandbox
 * that forbids starting programs, like Codex's on Windows) or when `cwd` is not a repository.
 */
export function requireGitRepo(cwd: string, why: string): void {
  const r = git(cwd, ["rev-parse", "--is-inside-work-tree"]);
  if (r.spawnError) {
    throw new Error(
      `cannot start git (${r.spawnError}). If this runs inside an agent's sandbox, run it outside the sandbox: agentcrew starts git, the proof commands and the harness CLIs.`,
    );
  }
  if (r.out.trim() !== "true") throw new Error(`${why} needs a git repository.`);
}

/** Changes vs HEAD, ignoring paths agentcrew itself writes during a session (state, failure ledger). */
export function workingTreeStatus(cwd: string, ignore: readonly string[] = []): string {
  const r = git(cwd, ["status", "--porcelain", "--untracked-files=all"]);
  return r.out
    .split("\n")
    .filter((l) => l.trim() && !ignore.some((p) => l.slice(3).replace(/"/g, "").startsWith(p)))
    .join("\n");
}

/**
 * Fingerprint of the working tree content (tracked diff + untracked file list).
 * Used to skip re-running proofs when nothing changed since the last green run.
 */
export function workingTreeFingerprint(cwd: string, ignore: readonly string[] = []): string {
  const status = workingTreeStatus(cwd, ignore);
  const excludes = ignore.map((p) => `:(exclude)${p}`);
  const diff = git(cwd, ["diff", "HEAD", "--no-color", "--", ".", ...excludes]);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...excludes])
    .out.split("\n")
    .filter(Boolean);
  const untrackedHashes = untracked.length ? git(cwd, ["hash-object", "--", ...untracked]).out : "";
  return createHash("sha256")
    .update(status)
    .update("\0")
    .update(diff.ok ? diff.out : "")
    .update("\0")
    .update(untrackedHashes)
    .digest("hex");
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface ReviewDiff {
  base: string;
  files: string[];
  text: string;
  truncated: boolean;
}

/**
 * The change to review: tracked changes vs `base` (default HEAD; the empty tree when the repo has no commit yet)
 * plus the content of untracked files. Text is cut at `maxBytes`.
 */
export function diffForReview(cwd: string, opts: { base?: string; ignore?: readonly string[]; maxBytes: number }): ReviewDiff {
  let base = opts.base ?? "HEAD";
  if (!git(cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok) {
    if (opts.base) throw new Error(`git: unknown revision '${opts.base}'`);
    base = EMPTY_TREE;
  }
  const excludes = (opts.ignore ?? []).map((p) => `:(exclude)${p}`);
  const tracked = git(cwd, ["diff", base, "--no-color", "--no-ext-diff", "--", ".", ...excludes]).out;
  const trackedFiles = git(cwd, ["diff", base, "--name-only", "--", ".", ...excludes]).out.split("\n").filter(Boolean);
  const untracked = git(cwd, ["ls-files", "--others", "--exclude-standard", "--", ".", ...excludes]).out.split("\n").filter(Boolean);

  const parts = [tracked.trimEnd()];
  for (const f of untracked) {
    let content: string;
    try {
      const buf = readFileSync(join(cwd, f));
      content = buf.includes(0) ? "(binary file)" : buf.toString("utf8");
    } catch {
      continue;
    }
    parts.push(`--- /dev/null\n+++ b/${f}  (new file)\n${content.replace(/\r\n/g, "\n").split("\n").map((l) => `+${l}`).join("\n")}`);
  }
  let text = parts.filter(Boolean).join("\n");
  const truncated = Buffer.byteLength(text, "utf8") > opts.maxBytes;
  if (truncated) text = `${Buffer.from(text, "utf8").subarray(0, opts.maxBytes).toString("utf8")}\n[… diff cut at ${Math.round(opts.maxBytes / 1024)} KB]`;
  return { base: base === EMPTY_TREE ? "(empty tree)" : base, files: [...trackedFiles, ...untracked], text, truncated };
}
