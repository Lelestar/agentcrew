import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { applyChanges, computeChanges, planAll } from "../generate/sync.js";
import { type Config, findConfigFile, loadConfig } from "./config.js";
import { git } from "./git.js";
import { CREW_DIR } from "./roles.js";
import { STATE_DIR } from "./state.js";

export interface EvalWorktree {
  dir: string;
  base: string;
  /** Set by freezeEvalWorktree. */
  setupCommit?: string;
}

const IDENTITY = ["-c", "user.name=agentcrew", "-c", "user.email=agentcrew@localhost"];

/**
 * Creates a throwaway git worktree (outside the project) at `base`, with the *current* team setup on top:
 * crew config, .crew/ and the active lessons are copied from the working tree, the native files are regenerated,
 * and the golden tasks and eval results are removed so the agent cannot read the checklists.
 * Hooks call `hooksCommand`, so the worktree needs no install of agentcrew.
 */
export function createEvalWorktree(root: string, cfg: Config, opts: { base?: string; hooksCommand: string }): EvalWorktree {
  const base = opts.base ?? "HEAD";
  const rev = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!rev.ok) throw new Error(`git: unknown revision '${base}'`);
  const parent = mkdtempSync(join(tmpdir(), "agentcrew-eval-"));
  const dir = join(parent, basename(root) || "repo");
  const add = git(root, ["worktree", "add", "--detach", dir, rev.out.trim()]);
  if (!add.ok) {
    rmSync(parent, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${add.err}`);
  }
  try {
    // 1. Current team setup over the task's starting code.
    const configFile = findConfigFile(root);
    if (configFile) cpSync(configFile, join(dir, basename(configFile)));
    if (existsSync(join(root, CREW_DIR))) {
      rmSync(join(dir, CREW_DIR), { recursive: true, force: true });
      cpSync(join(root, CREW_DIR), join(dir, CREW_DIR), { recursive: true, filter: (src) => !src.replace(/\\/g, "/").includes(`/${STATE_DIR}`) });
    }
    const lessons = join(root, cfg.memory.dir, "lessons.md");
    mkdirSync(join(dir, cfg.memory.dir), { recursive: true });
    if (existsSync(lessons)) cpSync(lessons, join(dir, cfg.memory.dir, "lessons.md"));
    for (const f of ["failures.jsonl", "reviews.jsonl"]) writeFileSync(join(dir, cfg.memory.dir, f), "");
    for (const d of [cfg.eval.dir, cfg.eval.results_dir]) rmSync(join(dir, d), { recursive: true, force: true });

    // 2. Native files for that setup, with hooks pointing at this agentcrew.
    const wcfg = loadConfig(dir);
    wcfg.hooks.command = opts.hooksCommand;
    const planned = planAll(dir, wcfg);
    applyChanges(dir, planned, computeChanges(dir, planned));
    return { dir, base };
  } catch (e) {
    removeEvalWorktree(root, { dir, base });
    throw e;
  }
}

/**
 * Commits everything in the worktree (team setup, dependency install artifacts that are not ignored),
 * so the agent's work is exactly the diff from the returned commit.
 */
export function freezeEvalWorktree(wt: EvalWorktree): string {
  git(wt.dir, ["add", "-A"]);
  const commit = git(wt.dir, [...IDENTITY, "commit", "-q", "--no-verify", "--allow-empty", "-m", "agentcrew eval: team setup"]);
  if (!commit.ok) throw new Error(`git commit in the eval worktree failed: ${commit.err}`);
  wt.setupCommit = git(wt.dir, ["rev-parse", "HEAD"]).out.trim();
  return wt.setupCommit;
}

/**
 * Worktrees the agent's own tools created during the task (Claude Code puts subagent worktrees under the
 * main checkout's .claude/worktrees/, with a branch). Recognised by descending from the eval's setup commit,
 * so worktrees the user creates meanwhile are never touched.
 */
export function derivedWorktrees(root: string, wt: EvalWorktree): { path: string; branch?: string }[] {
  if (!wt.setupCommit) return [];
  const out: { path: string; branch?: string }[] = [];
  const same = (a: string, b: string) => a.replace(/\\/g, "/").toLowerCase() === b.replace(/\\/g, "/").toLowerCase();
  for (const block of git(root, ["worktree", "list", "--porcelain"]).out.split(/\n\n+/)) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const head = /^HEAD ([0-9a-f]+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
    if (!path || !head || same(path, wt.dir)) continue;
    if (git(root, ["merge-base", "--is-ancestor", wt.setupCommit, head]).ok) out.push({ path, ...(branch ? { branch } : {}) });
  }
  return out;
}

export function removeEvalWorktree(root: string, wt: EvalWorktree): void {
  for (const d of derivedWorktrees(root, wt)) {
    git(root, ["worktree", "remove", "--force", d.path]);
    if (d.branch) git(root, ["branch", "-D", d.branch]);
  }
  git(root, ["worktree", "remove", "--force", wt.dir]);
  rmSync(join(wt.dir, ".."), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  git(root, ["worktree", "prune"]);
}
