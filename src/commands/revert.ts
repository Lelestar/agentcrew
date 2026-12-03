import { type Config, ConfigError } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { appendChangelog, historyPath, type LessonChange, lessonsPath, readJsonl, recordLessons, undoLessons, writeLessons } from "../core/memory.js";
import { listProposals, revertProposal } from "./tune.js";

const changes = (root: string, cfg: Config) => readJsonl<LessonChange>(historyPath(root, cfg.memory.dir));

/** Undoes one change to the team: a pass over the lessons, or a proposal `tune` applied. Later changes are kept. */
export function revert(root: string, cfg: Config, id: string, now = new Date()): string {
  const day = now.toISOString().slice(0, 10);
  const note = (what: string) => appendChangelog(root, cfg.memory.dir, `${day} revert ${id}: ${what}`);
  const proposal = listProposals(root, cfg).find((p) => p.id === id);
  if (proposal) {
    revertProposal(root, cfg, proposal);
    note(proposal.title);
    return `Reverted ${id} in the working tree and synced. Review with 'git diff', then commit.`;
  }
  const all = changes(root, cfg);
  const change = all.find((c) => c.id === id);
  if (!change) throw new ConfigError(`No change '${id}'. 'agentcrew revert' lists them.`);
  if (all.some((c) => c.reverts === id)) throw new ConfigError(`${id} is already reverted.`);
  writeLessons(root, cfg.memory.dir, undoLessons(readText(lessonsPath(root, cfg.memory.dir)) ?? "", change));
  recordLessons(root, cfg.memory.dir, "revert", { added: change.retired, retired: change.added, reverts: id }, now);
  note(`removed ${change.added.length} lesson(s), brought back ${change.retired.length}`);
  return `Reverted ${id}: removed ${change.added.length} lesson(s), brought back ${change.retired.length}.`;
}

export function formatHistory(root: string, cfg: Config): string {
  const all = changes(root, cfg);
  const undone = new Set(all.map((c) => c.reverts));
  const lessons = all.filter((c) => !c.reverts && !undone.has(c.id)).map((c) => ({ ts: c.ts, line: `${c.id}  +${c.added.length} lesson(s), retired ${c.retired.length}` }));
  const proposals = listProposals(root, cfg).filter((p) => p.applied && p.replaced).map((p) => ({ ts: p.ab?.date ?? p.date, line: `${p.id}  ${p.title}` }));
  const rows = [...lessons, ...proposals].sort((a, b) => b.ts.localeCompare(a.ts)).slice(0, 15);
  return rows.length ? ["Latest changes to the team (newest first). Undo one with 'agentcrew revert <id>':", ...rows.map((r) => `  ${r.line}`)].join("\n") : "No change to revert.";
}
