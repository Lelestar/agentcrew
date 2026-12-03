import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config, ProofCommand } from "./config.js";
import { splitFrontmatter } from "./roles.js";

/**
 * A golden task: evals/golden/<name>.md
 *
 *   ---
 *   base: v1.4.0          # optional: git revision the task starts from (default HEAD)
 *   setup: [npm ci]       # optional: replaces headless.setup for this task
 *   proof: [npm test]     # optional: replaces the project's proof commands, for code too old for them
 *   timeout_min: 20       # optional
 *   ---
 *   # Title
 *   ## Task          what a human would ask (required)
 *   ## Context       optional
 *   ## Checklist     numbered, gradable items (required; never shown to the agent)
 *   ## Out of scope  optional
 */
export interface GoldenTask {
  name: string;
  file: string;
  title: string;
  /** Everything but the checklist: what the agent is given. */
  prompt: string;
  checklist: string[];
  base?: string;
  setup?: ProofCommand[];
  proof?: ProofCommand[];
  timeoutMin?: number;
  /** Format problems; a task with problems is not run. */
  problems: string[];
}

const ITEM = /^\s*(\d+)[.)]\s+(.+?)\s*$/;

export function parseGoldenTask(name: string, file: string, text: string): GoldenTask {
  const { data, body } = splitFrontmatter(text);
  const problems: string[] = [];
  let title = name;
  const sections: { heading: string; lines: string[] }[] = [];
  for (const line of body.split("\n")) {
    const h1 = /^#\s+(.+)$/.exec(line);
    const h2 = /^##\s+(.+)$/.exec(line);
    if (h1 && !sections.length) title = h1[1]!.trim();
    else if (h2) sections.push({ heading: h2[1]!.trim(), lines: [] });
    else sections.at(-1)?.lines.push(line);
  }
  const find = (h: string) => sections.find((s) => s.heading.toLowerCase() === h);
  const task = find("task");
  if (!task || !task.lines.join("").trim()) problems.push("missing or empty '## Task' section");
  const checklistSection = find("checklist");
  const checklist = (checklistSection?.lines ?? []).map((l) => ITEM.exec(l)?.[2]).filter((x): x is string => !!x);
  if (!checklist.length) problems.push("missing '## Checklist' with numbered items (1. …)");

  const base = data.base === undefined ? undefined : String(data.base);
  const commands = (key: "setup" | "proof"): ProofCommand[] | undefined => {
    if (data[key] === undefined) return undefined;
    const raw = Array.isArray(data[key]) ? data[key] : [data[key]];
    if (raw.every((s) => typeof s === "string" || (s && typeof s === "object" && typeof (s as { run?: unknown }).run === "string"))) return raw as ProofCommand[];
    problems.push(`'${key}' must be a command or a list of commands`);
    return undefined;
  };
  const setup = commands("setup");
  const proof = commands("proof");
  let timeoutMin: number | undefined;
  if (data.timeout_min !== undefined) {
    if (typeof data.timeout_min === "number" && data.timeout_min > 0) timeoutMin = data.timeout_min;
    else problems.push("'timeout_min' must be a positive number");
  }

  const prompt = [`# ${title}`, ...sections.filter((s) => s !== checklistSection).map((s) => `## ${s.heading}\n${s.lines.join("\n").trim()}`)].join("\n\n");
  return { name, file, title, prompt, checklist, base, setup, proof, timeoutMin, problems };
}

export function loadGoldenTasks(root: string, cfg: Config): GoldenTask[] {
  const dir = join(root, cfg.eval.dir);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md") && f.toLowerCase() !== "readme.md" && !f.startsWith("_"))
    .sort()
    .map((f) => parseGoldenTask(f.slice(0, -3), `${cfg.eval.dir}/${f}`, readFileSync(join(dir, f), "utf8")));
}
