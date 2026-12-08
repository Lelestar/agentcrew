import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { ADAPTERS } from "../adapters/index.js";
import type { Layout, PlannedFile } from "../adapters/types.js";
import { git, gitPaths } from "../core/git.js";
import type { Config } from "../core/config.js";
import { normalizeEol, readText, writeText } from "../core/fsutil.js";
import { CREW_DIR, loadTeam } from "../core/roles.js";
import { agentsMdBlock, GENERATED_MARK, GENERATED_NOTE, upsertManagedBlock, withoutHooks } from "./common.js";

export const MANIFEST = `${CREW_DIR}/generated.json`;

interface Manifest {
  generator: string;
  files: Record<string, string>; // path → sha256 of the content we wrote
}

const sha = (s: string) => createHash("sha256").update(normalizeEol(s)).digest("hex");

/** conflict = a file of yours sits where a generated one should go: kept unless forced. */
export type ChangeKind = "create" | "update" | "delete" | "keep-modified" | "conflict";
export interface Change {
  path: string;
  kind: ChangeKind;
  content?: string;
}

/** Everything the current config should produce, across all enabled harnesses. */
export function planAll(root: string, cfg: Config): PlannedFile[] {
  const ir = loadTeam(root, cfg);
  const read = (p: string) => readText(join(root, p));
  const layout = projectLayout(root, cfg);
  const files: PlannedFile[] = [
    layout.agents === "AGENTS.md"
      ? { path: "AGENTS.md", content: upsertManagedBlock(read("AGENTS.md"), agentsMdBlock(ir, cfg), "top"), ownership: "merged" }
      : // Codex reads the override instead of AGENTS.md: the project's file, with the team contract on top.
        {
          path: layout.agents,
          content: `<!-- ${GENERATED_NOTE} Codex reads this file instead of AGENTS.md: a copy of it with the team contract on top. Edit AGENTS.md, then run \`agentcrew sync\`. -->\n${upsertManagedBlock(read("AGENTS.md"), agentsMdBlock(ir, cfg), "top")}`,
          ownership: "owned",
        },
  ];
  for (const h of cfg.harnesses) files.push(...ADAPTERS[h].plan(ir, cfg, read, layout));
  for (const a of Object.values(ADAPTERS)) if (!cfg.harnesses.includes(a.id)) files.push(...withoutHooks(a.hooksFile, read(a.hooksFile)));
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) throw new Error(`Two generators want to write ${f.path}`);
    seen.add(f.path);
  }
  return files;
}

/** Instruction files: the usual ones, or in local mode personal ones where the project already commits a file. */
export function projectLayout(root: string, cfg: Config): Layout {
  if (!cfg.local) return { agents: "AGENTS.md", claude: ".claude/CLAUDE.md", claudeSettings: ".claude/settings.json" };
  const tracked = new Set(gitPaths(root, ["ls-files", "-z", "--", "AGENTS.md", ".claude/CLAUDE.md"]));
  return {
    agents: tracked.has("AGENTS.md") ? "AGENTS.override.md" : "AGENTS.md",
    claude: tracked.has(".claude/CLAUDE.md") ? "CLAUDE.local.md" : ".claude/CLAUDE.md",
    claudeSettings: ".claude/settings.local.json",
  };
}

const EXCLUDE_BEGIN = "# >>> agentcrew (local mode, managed by 'agentcrew sync')";
const EXCLUDE_END = "# <<< agentcrew";

/**
 * Local mode: lists agentcrew's files in .git/info/exclude, the project's own ignore list that is never committed,
 * so they stay out of `git status`. Out of local mode, takes the list out. Returns the generated files git still
 * sees because the project commits them.
 */
export function updateLocalExclude(root: string, cfg: Config, planned: readonly PlannedFile[]): string[] {
  const r = git(root, ["rev-parse", "--git-path", "info/exclude"]);
  const rel = r.ok ? r.out.trim() : "";
  if (!rel) return [];
  const file = resolve(root, rel);
  const text = readText(file) ?? "";
  const [from, to] = [text.indexOf(EXCLUDE_BEGIN), text.indexOf(EXCLUDE_END)];
  const rest = (from >= 0 && to > from ? text.slice(0, from) + text.slice(to + EXCLUDE_END.length) : text).replace(/\n{3,}/g, "\n\n").replace(/\s+$/, "");
  let next = rest ? `${rest}\n` : "";
  if (cfg.local) {
    const paths = [`/${CREW_DIR}/`, "/.claude/worktrees/", ...planned.map((f) => `/${f.path}`)];
    next += `${next ? "\n" : ""}${EXCLUDE_BEGIN}\n${[...new Set(paths)].join("\n")}\n${EXCLUDE_END}\n`;
  }
  if (next !== text) writeText(file, next);
  return cfg.local ? trackedPaths(root, planned) : [];
}

/** Generated files the project commits: in local mode, git still sees agentcrew's changes to them. */
export function trackedPaths(root: string, planned: readonly PlannedFile[]): string[] {
  if (!planned.length) return [];
  const tracked = new Set(gitPaths(root, ["ls-files", "-z", "--", ...planned.map((f) => f.path)]));
  return planned.map((f) => f.path).filter((p) => tracked.has(p));
}

function readManifest(root: string): Manifest {
  const text = readText(join(root, MANIFEST));
  if (!text) return { generator: "agentcrew", files: {} };
  try {
    return JSON.parse(text) as Manifest;
  } catch {
    return { generator: "agentcrew", files: {} };
  }
}

/**
 * Diff between the plan and the disk. Owned files that are no longer planned are deleted unless edited by hand.
 * A file agentcrew did not write (not in the manifest, no generated header) is a conflict, or an update with `force`.
 */
export function computeChanges(root: string, planned: PlannedFile[], opts: { force?: boolean } = {}): Change[] {
  const changes: Change[] = [];
  const manifest = readManifest(root);
  const plannedPaths = new Set(planned.map((f) => f.path));
  for (const f of planned) {
    const current = readText(join(root, f.path));
    if (current === undefined) changes.push({ path: f.path, kind: "create", content: f.content });
    else if (normalizeEol(current) !== normalizeEol(f.content)) {
      const theirs = f.ownership === "owned" && !(f.path in manifest.files) && !current.includes(GENERATED_MARK);
      changes.push(theirs && !opts.force ? { path: f.path, kind: "conflict" } : { path: f.path, kind: "update", content: f.content });
    }
  }
  for (const [path, hash] of Object.entries(manifest.files)) {
    if (plannedPaths.has(path)) continue;
    const current = readText(join(root, path));
    if (current === undefined) continue;
    changes.push({ path, kind: sha(current) === hash ? "delete" : "keep-modified" });
  }
  return changes;
}

export function applyChanges(root: string, planned: PlannedFile[], changes: Change[]): void {
  for (const c of changes) {
    if (c.kind === "create" || c.kind === "update") writeText(join(root, c.path), c.content!);
    else if (c.kind === "delete" && existsSync(join(root, c.path))) rmSync(join(root, c.path));
  }
  const manifest: Manifest = { generator: "agentcrew", files: {} };
  const conflicts = new Set(changes.filter((c) => c.kind === "conflict").map((c) => c.path));
  for (const f of planned.filter((p) => p.ownership === "owned" && !conflicts.has(p.path)).sort((a, b) => a.path.localeCompare(b.path))) {
    manifest.files[f.path] = sha(f.content);
  }
  const text = `${JSON.stringify(manifest, null, 2)}\n`;
  if (normalizeEol(readText(join(root, MANIFEST)) ?? "") !== text) writeText(join(root, MANIFEST), text);
}
