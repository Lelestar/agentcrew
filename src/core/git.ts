import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSyncSafe } from "./proc.js";

/**
 * Settings of the user's git config that would change what agentcrew reads or make a commit wait for a passphrase.
 * noprefix/mnemonicPrefix: patches must have a/ and b/ prefixes, or `git apply` puts files in the wrong folder.
 */
const NEUTRAL_CONFIG = ["core.quotepath=off", "diff.noprefix=false", "diff.mnemonicPrefix=false", "commit.gpgsign=false"].flatMap((c) => ["-c", c]);

export function git(cwd: string, args: string[], env?: NodeJS.ProcessEnv): { ok: boolean; out: string; err: string; spawnError?: string } {
  const r = spawnSyncSafe("git", [...NEUTRAL_CONFIG, ...args], { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024, ...(env ? { env: { ...process.env, ...env } } : {}) });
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

/** File names printed by a git command run with `-z` (git quotes and escapes unusual names without it). */
export function gitPaths(cwd: string, args: string[]): string[] {
  return git(cwd, args).out.split("\0").filter(Boolean);
}

/** Untracked files that are not ignored. */
export function untrackedFiles(cwd: string, pathspec: readonly string[] = []): string[] {
  return gitPaths(cwd, ["ls-files", "-z", "--others", "--exclude-standard", "--", ".", ...pathspec]);
}

export interface StatusEntry {
  /** Two-letter status, e.g. " M", "??", "R ". */
  code: string;
  /** Path, and for a rename or copy also the path it came from. */
  paths: string[];
}

/** Where `cwd` is inside its git repository: "" at the root, else "packages/app/". */
export const repoPrefix = (cwd: string): string => git(cwd, ["rev-parse", "--show-prefix"]).out.trim();

export function statusEntries(cwd: string): StatusEntry[] {
  const tokens = gitPaths(cwd, ["status", "--porcelain", "-z", "--untracked-files=all", "--", "."]);
  // git status names files from the root of the repository, the project may be a subfolder of it.
  const prefix = tokens.length ? repoPrefix(cwd) : "";
  const local = (p: string) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p);
  const out: StatusEntry[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i]!.slice(0, 2);
    const paths = [local(tokens[i]!.slice(3))];
    if (/[RC]/.test(code) && i + 1 < tokens.length) paths.push(local(tokens[++i]!));
    out.push({ code, paths });
  }
  return out;
}

/** Changes vs HEAD, ignoring paths agentcrew itself writes during a session (state, failure ledger). */
export function workingTreeStatus(cwd: string, ignore: readonly string[] = []): string {
  return statusEntries(cwd)
    .filter((e) => !e.paths.every((f) => ignore.some((p) => f.startsWith(p))))
    .map((e) => `${e.code} ${e.paths.join(" <- ")}`)
    .join("\n");
}

/**
 * Fingerprint of the working tree content (tracked diff + untracked files).
 * Used to skip re-running proofs when nothing changed since the last green run.
 */
export function workingTreeFingerprint(cwd: string, ignore: readonly string[] = []): string {
  const status = workingTreeStatus(cwd, ignore);
  const excludes = ignore.map((p) => `:(exclude)${p}`);
  const diff = git(cwd, ["diff", "HEAD", "--no-color", "--", ".", ...excludes]);
  const hash = createHash("sha256")
    .update(status)
    .update("\0")
    .update(diff.ok ? diff.out : "");
  for (const f of untrackedFiles(cwd, excludes)) {
    hash.update(`\0${f}\0`);
    try {
      hash.update(readFileSync(join(cwd, f)));
    } catch {
      /* a nested repository, or a file deleted meanwhile: its name is enough */
    }
  }
  return hash.digest("hex");
}

/** The files of a repository (untracked ones too, ignored ones not) as a git tree, without touching its index. */
export function snapshotTree(root: string): string | undefined {
  const dir = mkdtempSync(join(tmpdir(), "agentcrew-index-"));
  const env = { GIT_INDEX_FILE: join(dir, "index") };
  try {
    git(root, ["read-tree", "HEAD"], env); // fails without a commit: the index then starts empty
    if (!git(root, ["add", "-A"], env).ok) return undefined;
    return git(root, ["write-tree"], env).out.trim() || undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Puts the files back as they were in `tree` (from snapshotTree). Returns the files that had changed. */
export function restoreTree(root: string, tree: string): string[] {
  const now = snapshotTree(root);
  if (!now) throw new Error("git could not read the files");
  if (now === tree) return [];
  const changed = gitPaths(root, ["diff", "--name-only", "--no-renames", "-z", tree, now]);
  const before = new Set(gitPaths(root, ["ls-tree", "-r", "--name-only", "-z", tree]));
  for (const f of changed) {
    if (!before.has(f)) rmSync(join(root, f), { force: true, maxRetries: 3 });
    else if (!git(root, ["--literal-pathspecs", "restore", `--source=${tree}`, "--worktree", "--", f]).ok) throw new Error(`git could not restore ${f}`);
  }
  return changed;
}

/**
 * Three-way merge of a small text file: what `next` changed from `base`, applied to `current`.
 * Undefined when both changed the same lines.
 */
export function mergeText(current: string, base: string, next: string): string | undefined {
  const [c, b, n] = [current, base, next].map((s) => s.replace(/\r\n/g, "\n")) as [string, string, string];
  if (c === b || c === n) return n;
  if (n === b) return c;
  const dir = mkdtempSync(join(tmpdir(), "agentcrew-merge-"));
  try {
    for (const [name, text] of [["current", c], ["base", b], ["next", n]] as const) writeFileSync(join(dir, name), text);
    const r = git(dir, ["merge-file", "-p", "current", "base", "next"]);
    return r.ok ? r.out : undefined;
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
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
 * With a `base` that has moved on (a branch), the change starts where this work forked from it.
 */
export function diffForReview(cwd: string, opts: { base?: string; ignore?: readonly string[]; maxBytes: number }): ReviewDiff {
  let base = opts.base ?? "HEAD";
  if (!git(cwd, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]).ok) {
    if (opts.base) throw new Error(`git: unknown revision '${opts.base}'`);
    base = EMPTY_TREE;
  }
  const label = base === EMPTY_TREE ? "(empty tree)" : base;
  if (opts.base) base = git(cwd, ["merge-base", base, "HEAD"]).out.trim() || base;
  const excludes = (opts.ignore ?? []).map((p) => `:(exclude)${p}`);
  const tracked = git(cwd, ["diff", base, "--relative", "--no-color", "--no-ext-diff", "--", ".", ...excludes]).out;
  const trackedFiles = gitPaths(cwd, ["diff", base, "--relative", "--name-only", "-z", "--", ".", ...excludes]);
  const untracked = untrackedFiles(cwd, excludes);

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
  return { base: label, files: [...trackedFiles, ...untracked], text, truncated };
}
