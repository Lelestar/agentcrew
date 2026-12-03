import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { applyChanges, computeChanges, planAll } from "../generate/sync.js";
import { type Config, findConfigFile, loadConfig } from "./config.js";
import { git } from "./git.js";
import { CREW_DIR } from "./roles.js";
import { STATE_DIR } from "./state.js";

/** A throwaway git worktree outside the project, where agentcrew's own agents work (`run`, `eval`). */
export interface TeamWorktree {
  dir: string;
  /** The revision asked for, and the commit it resolved to. */
  base: string;
  baseCommit: string;
  /** Set by freezeWorktree: the team setup on top of base. Agents' work is the diff from here. */
  setupCommit?: string;
}

/** A team file (config, role, skill, lessons) with its full new content, relative to the project root. */
export interface TeamFile {
  path: string;
  content: string;
}

export const AGENTCREW_IDENTITY = ["-c", "user.name=agentcrew", "-c", "user.email=agentcrew@localhost"];

/**
 * Creates a worktree at `base`, with the *current* team setup on top: crew config, .crew/ and the active
 * lessons are copied from the working tree, the native files are regenerated, and the golden tasks and eval
 * results are removed so no agent reads the checklists. Hooks call `hooksCommand`, so the worktree needs no
 * install of agentcrew.
 */
export function createTeamWorktree(root: string, cfg: Config, opts: { base?: string; hooksCommand: string; purpose: "eval" | "run"; overlay?: readonly TeamFile[] }): TeamWorktree {
  const base = opts.base ?? "HEAD";
  const rev = git(root, ["rev-parse", "--verify", "--quiet", `${base}^{commit}`]);
  if (!rev.ok) throw new Error(`git: unknown revision '${base}'`);
  const baseCommit = rev.out.trim();
  const parent = mkdtempSync(join(tmpdir(), `agentcrew-${opts.purpose}-`));
  const dir = join(parent, basename(root) || "repo");
  const add = git(root, ["worktree", "add", "--detach", dir, baseCommit]);
  if (!add.ok) {
    rmSync(parent, { recursive: true, force: true });
    throw new Error(`git worktree add failed: ${add.err}`);
  }
  const wt: TeamWorktree = { dir, base, baseCommit };
  try {
    // 1. Current team setup over the starting code.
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
    // A proposed team change (agentcrew tune) goes on top of the current team.
    for (const f of opts.overlay ?? []) {
      mkdirSync(dirname(join(dir, f.path)), { recursive: true });
      writeFileSync(join(dir, f.path), f.content);
    }

    // 2. Native files for that setup, with hooks pointing at this agentcrew.
    const wcfg = loadConfig(dir);
    wcfg.hooks.command = opts.hooksCommand;
    delete wcfg.hooks.command_windows;
    const planned = planAll(dir, wcfg);
    applyChanges(dir, planned, computeChanges(dir, planned, { force: true }));
    return wt;
  } catch (e) {
    removeTeamWorktree(root, wt);
    throw e;
  }
}

/**
 * Commits everything in the worktree (team setup, dependency install artifacts that are not ignored),
 * so the agents' work is exactly the diff from the returned commit.
 */
export function freezeWorktree(wt: TeamWorktree): string {
  git(wt.dir, ["add", "-A"]);
  const commit = git(wt.dir, [...AGENTCREW_IDENTITY, "commit", "-q", "--no-verify", "--allow-empty", "-m", "agentcrew: team setup"]);
  if (!commit.ok) throw new Error(`git commit in the worktree failed: ${commit.err}`);
  wt.setupCommit = git(wt.dir, ["rev-parse", "HEAD"]).out.trim();
  return wt.setupCommit;
}

/** Another worktree at the frozen setup commit, next to `wt` (one per parallel worker). */
export function addSiblingWorktree(wt: TeamWorktree, name: string): string {
  if (!wt.setupCommit) throw new Error("freeze the worktree before adding siblings");
  const dir = join(dirname(wt.dir), name.replace(/[^\w.-]+/g, "_"));
  const add = git(wt.dir, ["worktree", "add", "--detach", dir, wt.setupCommit]);
  if (!add.ok) throw new Error(`git worktree add failed: ${add.err}`);
  return dir;
}

/**
 * Worktrees created from the frozen setup during the work: workers' siblings, and the ones Claude Code puts
 * under the main checkout's .claude/worktrees/ for subagents (with a branch). Recognised by descending from
 * the setup commit, so worktrees the user creates meanwhile are never touched.
 */
export function derivedWorktrees(root: string, wt: TeamWorktree): { path: string; branch?: string }[] {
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

/**
 * Removes the worktree and the ones derived from it. A branch checked out in `wt` itself is kept.
 * Never throws: a run's result must not be lost because a program an agent left running still uses the folder
 * (Windows refuses to delete it then). Returns the folder that could not be deleted, if any.
 */
export function removeTeamWorktree(root: string, wt: TeamWorktree): string | undefined {
  for (const d of derivedWorktrees(root, wt)) {
    git(root, ["worktree", "remove", "--force", d.path]);
    if (d.branch) git(root, ["branch", "-D", d.branch]);
  }
  git(root, ["worktree", "remove", "--force", wt.dir]);
  let left: string | undefined;
  try {
    rmSync(dirname(wt.dir), { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  } catch {
    left = dirname(wt.dir);
  }
  git(root, ["worktree", "prune"]);
  return left;
}
