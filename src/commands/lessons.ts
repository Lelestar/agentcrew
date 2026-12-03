import { type Config, ConfigError } from "../core/config.js";
import { appendChangelog, editLessons, type Lesson, lessonsPath, readJsonl, readLessons, recordLessons, type ReviewEntry, reviewsPath, writeLessons } from "../core/memory.js";
import { readText } from "../core/fsutil.js";

export interface LessonStat extends Lesson {
  /** Latest of: the lesson's date, the last review that found it relevant. YYYY-MM-DD, or undefined if neither. */
  lastSeen?: string;
  /** How many reviews found it relevant. */
  hits: number;
}

const day = (iso: string) => iso.slice(0, 10);
const key = (s: string) => s.trim().toLowerCase();

export function lessonStats(root: string, cfg: Config): LessonStat[] {
  const reviews = readJsonl<ReviewEntry>(reviewsPath(root, cfg.memory.dir));
  return readLessons(root, cfg.memory.dir).active.map((l) => {
    const hits = reviews.filter((r) => Array.isArray(r.lessons_relevant) && r.lessons_relevant.some((t) => key(t) === key(l.text)));
    const seen = [l.date, ...hits.map((r) => (typeof r.ts === "string" ? day(r.ts) : undefined))].filter((d): d is string => !!d).sort();
    return { ...l, lastSeen: seen.at(-1), hits: hits.length };
  });
}

export interface RetirePlan {
  stale: LessonStat[];
  overCap: LessonStat[];
}

/**
 * Lessons to retire: those not seen for `retire_after_days` (by date or by a review that found them relevant),
 * then the least recently seen ones while more than `max_active_lessons` remain. Undated lessons that no review
 * ever cited are only retired by the cap.
 */
export function planRetire(stats: readonly LessonStat[], cfg: Config, today = new Date()): RetirePlan {
  const cutoff = day(new Date(today.getTime() - cfg.memory.retire_after_days * 86_400_000).toISOString());
  const stale = stats.filter((s) => s.lastSeen !== undefined && s.lastSeen < cutoff);
  const remaining = stats.filter((s) => !stale.includes(s));
  const excess = remaining.length - cfg.memory.max_active_lessons;
  const overCap = excess > 0 ? [...remaining].sort((a, b) => (a.lastSeen ?? "").localeCompare(b.lastSeen ?? "")).slice(0, excess) : [];
  return { stale, overCap };
}

export function retireLessons(root: string, cfg: Config, plan: RetirePlan, today = new Date()): number {
  const all = [...plan.stale, ...plan.overCap];
  if (!all.length) return 0;
  const text = readText(lessonsPath(root, cfg.memory.dir)) ?? "";
  writeLessons(root, cfg.memory.dir, editLessons(text, { retire: all.map((l) => l.text) }));
  const id = recordLessons(root, cfg.memory.dir, "retire", { added: [], retired: all.map((l) => l.text) }, today);
  const reasons = [
    plan.stale.length ? `${plan.stale.length} not relevant for ${cfg.memory.retire_after_days}+ days` : "",
    plan.overCap.length ? `${plan.overCap.length} over the cap of ${cfg.memory.max_active_lessons}` : "",
  ].filter(Boolean);
  appendChangelog(
    root,
    cfg.memory.dir,
    `${day(today.toISOString())} lessons retire: retired ${all.length} (${reasons.join(", ")}). Revert: agentcrew revert ${id}`,
  );
  return all.length;
}

export function formatStats(stats: readonly LessonStat[]): string {
  if (!stats.length) return "No active lessons.";
  return stats.map((s) => `- ${s.date ? `[${s.date}] ` : ""}${s.text}\n    relevant in ${s.hits} review(s), last seen ${s.lastSeen ?? "never"}`).join("\n");
}

/**
 * A lesson from a human correction (the article's /learn): the rule goes straight to the active lessons,
 * and the changelog line counts as a human correction on the scoreboard.
 */
export function addLesson(root: string, cfg: Config, rule: string, today = new Date()): string {
  const text = rule.replace(/^[-*]\s*/, "").replace(/\s+/g, " ").trim();
  if (!text) throw new ConfigError('lessons add: give the rule, e.g. agentcrew lessons add "Run the migrations before the tests."');
  if (readLessons(root, cfg.memory.dir).active.some((l) => key(l.text) === key(text))) throw new ConfigError("This lesson is already active.");
  const date = day(today.toISOString());
  const md = readText(lessonsPath(root, cfg.memory.dir)) ?? "# Team lessons\n\n## Active\n\n## Retired\n";
  writeLessons(root, cfg.memory.dir, editLessons(md, { add: [{ date, text }] }));
  const id = recordLessons(root, cfg.memory.dir, "human", { added: [text], retired: [] }, today);
  appendChangelog(root, cfg.memory.dir, `${date} human: +1 lesson(s). ${text} Revert: agentcrew revert ${id}`);
  return text;
}
