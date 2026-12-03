import { createHash } from "node:crypto";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS } from "../adapters/index.js";
import type { PlannedFile } from "../adapters/types.js";
import type { Config } from "../core/config.js";
import { normalizeEol, readText, writeText } from "../core/fsutil.js";
import { CREW_DIR, loadTeam } from "../core/roles.js";
import { agentsMdBlock, GENERATED_NOTE, upsertManagedBlock, withoutHooks } from "./common.js";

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
  const files: PlannedFile[] = [
    { path: "AGENTS.md", content: upsertManagedBlock(read("AGENTS.md"), agentsMdBlock(ir, cfg), "top"), ownership: "merged" },
  ];
  for (const h of cfg.harnesses) files.push(...ADAPTERS[h].plan(ir, cfg, read));
  for (const a of Object.values(ADAPTERS)) if (!cfg.harnesses.includes(a.id)) files.push(...withoutHooks(a.hooksFile, read(a.hooksFile)));
  const seen = new Set<string>();
  for (const f of files) {
    if (seen.has(f.path)) throw new Error(`Two generators want to write ${f.path}`);
    seen.add(f.path);
  }
  return files;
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
      const theirs = f.ownership === "owned" && !(f.path in manifest.files) && !current.includes(GENERATED_NOTE);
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
