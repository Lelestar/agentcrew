import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { readText } from "./fsutil.js";

/**
 * team/lessons.md format:
 *   ## Active
 *   - [2026-12-02] Lesson text
 *   ## Retired
 *   - [2026-11-01] Old lesson
 * Lines without a date are accepted (date = undefined). File order is kept; newest = last.
 */
export interface Lesson {
  date?: string;
  text: string;
}

export interface Lessons {
  active: Lesson[];
  retired: Lesson[];
}

const LESSON_LINE = /^\s*[-*]\s+(?:\[(\d{4}-\d{2}-\d{2})\]\s*)?(.+?)\s*$/;

export function parseLessons(markdown: string): Lessons {
  const out: Lessons = { active: [], retired: [] };
  let section: keyof Lessons | undefined;
  let inComment = false;
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    if (inComment) {
      if (line.includes("-->")) inComment = false;
      continue;
    }
    if (line.trimStart().startsWith("<!--")) {
      inComment = !line.includes("-->");
      continue;
    }
    const heading = /^##\s+(.+)$/.exec(line);
    if (heading) {
      const h = heading[1]!.trim().toLowerCase();
      section = h.startsWith("active") ? "active" : h.startsWith("retired") ? "retired" : undefined;
      continue;
    }
    if (!section) continue;
    const m = LESSON_LINE.exec(line);
    if (m) out[section].push({ date: m[1], text: m[2]! });
  }
  return out;
}

export const lessonsPath = (root: string, memoryDir: string) => join(root, memoryDir, "lessons.md");
export const failuresPath = (root: string, memoryDir: string) => join(root, memoryDir, "failures.jsonl");

export function readLessons(root: string, memoryDir: string): Lessons {
  const text = readText(lessonsPath(root, memoryDir));
  return text ? parseLessons(text) : { active: [], retired: [] };
}

/** The `max` most recent active lessons (by date when present, else file order), oldest first. */
export function recentLessons(lessons: Lessons, max: number): Lesson[] {
  const indexed = lessons.active.map((l, i) => ({ l, i }));
  indexed.sort((a, b) => (a.l.date ?? "").localeCompare(b.l.date ?? "") || a.i - b.i);
  return indexed.slice(-max).map((x) => x.l);
}

export interface FailureEntry {
  ts: string;
  harness: string;
  session_id?: string;
  command: string;
  exit_code?: number;
  /** How the failure was detected: "exit-code" or "output-pattern: <signal>" (harness gave no exit code). */
  detection: string;
  output_tail: string;
}

export function appendFailure(root: string, memoryDir: string, entry: FailureEntry): void {
  const p = failuresPath(root, memoryDir);
  mkdirSync(dirname(p), { recursive: true });
  appendFileSync(p, `${JSON.stringify(entry)}\n`, "utf8");
}
