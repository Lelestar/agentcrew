import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { findConfigFile } from "./config.js";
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

/**
 * Where the team memory lives. A Claude Code subagent in its own worktree (<project>/.claude/worktrees/<name>) writes
 * to the project's: its worktree is thrown away, and the memory with it.
 */
export function memoryRoot(root: string): string {
  const main = /^(.+?)[\\/]\.claude[\\/]worktrees[\\/]/.exec(root)?.[1];
  return main && findConfigFile(main) ? main : root;
}

const SECRETS: [RegExp, string][] = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, "[secret]"],
  [/\b(?:gh[oprsu]_|github_pat_|glpat-|xox[abeoprs]-|sk-|npm_|hf_|AIza)[\w-]{16,}/g, "[secret]"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, "[secret]"],
  [/\beyJ[\w-]{8,}\.[\w-]{8,}(?:\.[\w-]+)?/g, "[secret]"],
  [/(:\/\/[^\s:/@]*:)[^\s@/]+(?=@)/g, "$1[secret]"],
  [/(\b(?:Bearer|Basic)\s+)[\w.~+/=-]{12,}/gi, "$1[secret]"],
  [/((?:password|passwd|secret|token|api[_-]?key|access[_-]?key)["']?\s*[=:]\s*["']?)[^\s"',;]{6,}/gi, "$1[secret]"],
  [/(--(?:password|token|secret|api-key)\s+)[^\s-]\S+/gi, "$1[secret]"],
];

/** Takes credentials out of text that goes into the committed team memory. Best effort. */
export function redact(text: string): string {
  return SECRETS.reduce((t, [re, to]) => t.replace(re, to), text);
}

export function appendFailure(root: string, memoryDir: string, entry: FailureEntry): void {
  appendJsonl(failuresPath(memoryRoot(root), memoryDir), { ...entry, command: redact(entry.command), output_tail: redact(entry.output_tail) });
}

export const reviewsPath = (root: string, memoryDir: string) => join(root, memoryDir, "reviews.jsonl");
export const changelogPath = (root: string, memoryDir: string) => join(root, memoryDir, "changelog.md");

export interface ReviewEntry {
  ts: string;
  /** Harness the review ran on, and the harness that asked for it (when known). */
  reviewer: string;
  requested_from?: string;
  model?: string;
  verdict: "ACCEPT" | "REJECT";
  /** "model" = verdict from the reviewer; "proof" = a proof command failed, no model was called. */
  source: "model" | "proof";
  summary: string;
  issues: number;
  lesson?: string;
  /** Texts of the active lessons the reviewer found relevant to this change (used to retire stale lessons). */
  lessons_relevant: string[];
}

function appendJsonl(path: string, entry: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  appendFileSync(path, `${JSON.stringify(entry)}\n`, "utf8");
}

export function appendReview(root: string, memoryDir: string, entry: ReviewEntry): void {
  appendJsonl(reviewsPath(memoryRoot(root), memoryDir), entry);
}

/** Reads a JSON-lines file, skipping blank and malformed lines. */
export function readJsonl<T>(path: string): T[] {
  const text = readText(path);
  if (!text) return [];
  const out: T[] = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* a hand-edited or truncated line: skip it */
    }
  }
  return out;
}

export function appendChangelog(root: string, memoryDir: string, line: string): void {
  const p = changelogPath(root, memoryDir);
  const text = readText(p) ?? "# Team changelog\n\n<!-- One line per change to the team (roles, prompts, lessons, config), with how to revert it. -->\n";
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, `${text.replace(/\s*$/, "")}\n- ${line}\n`, "utf8");
}

const sameLesson = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();

/**
 * Edits lessons.md in place: appends new lessons at the end of `## Active` and moves retired ones
 * (matched by text, case-insensitive) to the end of `## Retired`, keeping their date. Missing sections are created.
 * Everything else in the file (comments, other sections, spacing) is kept.
 */
export function editLessons(markdown: string, change: { add?: readonly Lesson[]; retire?: readonly string[] }): string {
  const lines = markdown.replace(/\r\n/g, "\n").split("\n");
  const retire = change.retire ?? [];
  const moved: string[] = [];
  const sectionAt = (i: number) => /^##\s+(.+)$/.exec(lines[i]!)?.[1]?.trim().toLowerCase();

  // 1. remove retired lines from Active
  let section: string | undefined;
  for (let i = 0; i < lines.length; i++) {
    const h = sectionAt(i);
    if (h) {
      section = h;
      continue;
    }
    if (!section?.startsWith("active")) continue;
    const m = LESSON_LINE.exec(lines[i]!);
    if (m && retire.some((r) => sameLesson(r, m[2]!))) {
      moved.push(lines[i]!.trim());
      lines.splice(i, 1);
      i--;
    }
  }

  const ensureSection = (name: string) => {
    let idx = lines.findIndex((_, i) => sectionAt(i)?.startsWith(name.toLowerCase()));
    if (idx === -1) {
      while (lines.length && !lines[lines.length - 1]!.trim()) lines.pop();
      lines.push("", `## ${name}`, "");
      idx = lines.length - 2;
    }
    return idx;
  };
  /** Inserts after the last lesson line of the section (or right after its heading). */
  const insertInto = (name: string, newLines: string[]) => {
    if (!newLines.length) return;
    const start = ensureSection(name);
    let at = start + 1;
    for (let i = start + 1; i < lines.length && !sectionAt(i); i++) if (LESSON_LINE.test(lines[i]!) && !lines[i]!.trimStart().startsWith("<!--")) at = i + 1;
    if (at === start + 1 && lines[at] === "") at++; // keep one blank line under the heading
    lines.splice(at, 0, ...newLines);
    const after = at + newLines.length;
    if (after < lines.length && sectionAt(after)) lines.splice(after, 0, "");
  };

  insertInto("Active", (change.add ?? []).map((l) => `- ${l.date ? `[${l.date}] ` : ""}${l.text.replace(/\s+/g, " ").trim()}`));
  insertInto("Retired", moved);
  return lines.join("\n").replace(/\n*$/, "\n");
}

/** One change to the lessons, as recorded in history.jsonl so it can be undone later, even once committed. */
export interface LessonChange {
  id: string;
  ts: string;
  added: string[];
  retired: string[];
  /** Set on the entry that undoes another one. */
  reverts?: string;
}

export const historyPath = (root: string, memoryDir: string) => join(root, memoryDir, "history.jsonl");

/** Records a change to the lessons. Returns its id, for `agentcrew revert <id>`. */
export function recordLessons(root: string, memoryDir: string, by: string, change: { added: string[]; retired: string[]; reverts?: string }, now: Date): string {
  const known = new Set(readJsonl<LessonChange>(historyPath(root, memoryDir)).map((e) => e.id));
  const stem = `${by}-${now.toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")}`;
  let id = stem;
  for (let n = 2; known.has(id); n++) id = `${stem}-${n}`;
  appendJsonl(historyPath(root, memoryDir), { id, ts: now.toISOString(), ...change });
  return id;
}

/** Undoes a change: removes the lessons it added and brings back the ones it retired. Later changes are kept. */
export function undoLessons(markdown: string, change: { added: readonly string[]; retired: readonly string[] }): string {
  const back: Lesson[] = [];
  let section: string | undefined;
  const lines = markdown.replace(/\r\n/g, "\n").split("\n").filter((line) => {
    const heading = /^##\s+(.+)$/.exec(line)?.[1]?.trim().toLowerCase();
    if (heading) section = heading;
    const m = section ? LESSON_LINE.exec(line) : null;
    if (!m) return true;
    if (section!.startsWith("retired") && change.retired.some((t) => sameLesson(t, m[2]!))) {
      back.push({ date: m[1], text: m[2]! });
      return false;
    }
    return !change.added.some((t) => sameLesson(t, m[2]!));
  });
  return editLessons(lines.join("\n"), { add: back });
}

export function writeLessons(root: string, memoryDir: string, markdown: string): void {
  const p = lessonsPath(root, memoryDir);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, markdown, "utf8");
}
