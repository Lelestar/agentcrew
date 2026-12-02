import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";

function git(cwd: string, args: string[]): { ok: boolean; out: string } {
  const r = spawnSync("git", args, { cwd, encoding: "utf8", windowsHide: true, maxBuffer: 64 * 1024 * 1024 });
  return { ok: r.status === 0, out: r.stdout ?? "" };
}

export function isGitRepo(cwd: string): boolean {
  return git(cwd, ["rev-parse", "--is-inside-work-tree"]).out.trim() === "true";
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
