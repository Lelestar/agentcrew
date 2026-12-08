import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { parse as parseYaml } from "yaml";
import { CONFIG_FILE, CONFIG_FILES, loadConfig } from "../core/config.js";
import { readText, writeText } from "../core/fsutil.js";
import { selfCommand } from "../core/headless.js";
import { CREW_DIR, DEFAULTS_DIR, TEMPLATES_DIR } from "../core/roles.js";
import { STATE_DIR } from "../core/state.js";
import { BLOCK_BEGIN, BLOCK_END } from "../generate/common.js";
import { updateLocalExclude } from "../generate/sync.js";

/** Best-effort guess of the project's proof commands. */
export function detectProof(root: string): string[] {
  const pkgText = readText(join(root, "package.json"));
  if (pkgText) {
    let scripts: Record<string, string> = {};
    try {
      scripts = (JSON.parse(pkgText) as { scripts?: Record<string, string> }).scripts ?? {};
    } catch {
      /* ignore */
    }
    const pm = existsSync(join(root, "pnpm-lock.yaml")) ? "pnpm" : existsSync(join(root, "yarn.lock")) ? "yarn" : existsSync(join(root, "bun.lockb")) || existsSync(join(root, "bun.lock")) ? "bun" : "npm";
    const run = (s: string) => (pm === "npm" ? (s === "test" ? "npm test" : `npm run ${s}`) : `${pm} ${s === "test" ? "test" : `run ${s}`}`);
    const out: string[] = [];
    for (const s of ["typecheck", "lint", "test"]) {
      if (scripts[s] && !/no test specified/.test(scripts[s]!)) out.push(run(s));
    }
    return out;
  }
  if (existsSync(join(root, "Cargo.toml"))) return ["cargo test"];
  if (existsSync(join(root, "go.mod"))) return ["go vet ./...", "go test ./..."];
  if (existsSync(join(root, "pyproject.toml")) || existsSync(join(root, "pytest.ini"))) return ["python -m pytest -q"];
  return [];
}

/** Best-effort guess of how to install dependencies in a fresh checkout (used by eval worktrees). */
export function detectSetup(root: string): string[] {
  const has = (f: string) => existsSync(join(root, f));
  if (has("pnpm-lock.yaml")) return ["pnpm install --frozen-lockfile"];
  if (has("yarn.lock")) return ["yarn install --frozen-lockfile"];
  if (has("bun.lockb") || has("bun.lock")) return ["bun install"];
  if (has("package-lock.json")) return ["npm ci"];
  if (has("package.json")) return ["npm install"];
  return [];
}

export interface InitResult {
  created: string[];
  skipped: string[];
  /** Moves and deletions that put a project of an earlier version in the current layout. */
  moved: string[];
  removed: string[];
  notes: string[];
  proof: string[];
}

export interface InitOptions {
  /** Keep agentcrew out of git (config `local: true`). */
  local?: boolean;
}

const LOCAL_LINE = "local: true   # agentcrew stays out of git (.git/info/exclude)";
const DEFAULT_COMMAND_LINE = /^(\s+)command:\s*npx --no-install agentcrew\b.*$/m;

/**
 * Local mode: nothing of agentcrew may land in package.json, so it runs from a global install. Hooks and agents call
 * that one, by its path: no npx, and nothing PowerShell refuses to run.
 */
function localCommand(text: string, result: InitResult): string {
  const self = selfCommand();
  if (/[\/]_npx[\/]/.test(self)) result.notes.push("agentcrew runs from npx's cache, which gets cleaned: install it globally (npm i -g github:Lelestar/agentcrew), then run 'agentcrew init --local' again.");
  return text.replace(DEFAULT_COMMAND_LINE, (_m, indent: string) => `${indent}command: '${self}'   # local mode: the agentcrew of this machine`);
}

export function init(root: string, opts: InitOptions = {}): InitResult {
  const result: InitResult = { created: [], skipped: [], moved: [], removed: [], notes: [], proof: detectProof(root) };
  migrate(root, result);

  const configPath = join(root, CONFIG_FILE);
  const existing = CONFIG_FILES.map((f) => join(root, f)).find((p) => existsSync(p));
  if (existing) {
    result.skipped.push(relative(root, existing).split(sep).join("/"));
    const text = readFileSync(existing, "utf8");
    if (opts.local && existing.endsWith(".yaml") && !/^local:\s*true\b/m.test(text)) {
      const local = /^local:.*$/m.test(text) ? text.replace(/^local:.*$/m, LOCAL_LINE) : text.replace(/^(version:.*\r?\n)/m, `$1${LOCAL_LINE}\n`);
      writeText(existing, localCommand(local, result));
      result.created.push(`${CONFIG_FILE} (local: true)`);
    } else if (opts.local && !/^\s*"?local"?\s*:\s*true/m.test(text)) result.notes.push(`Set local: true in ${relative(root, existing)} yourself.`);
  } else {
    const proof = result.proof.length ? result.proof.map((c) => `  - ${JSON.stringify(c)}`).join("\n") : "  []  # e.g. - npm test";
    const setup = detectSetup(root);
    const content = readFileSync(join(TEMPLATES_DIR, "config.yaml"), "utf8")
      .replace("{{local}}\n", opts.local ? `${LOCAL_LINE}\n` : "")
      .replace("{{proof}}", proof)
      .replace("proof:\n  []", "proof: []")
      .replace("{{setup}}", setup.length ? `[${setup.map((c) => JSON.stringify(c)).join(", ")}]` : "[]");
    writeText(configPath, opts.local ? localCommand(content, result) : content);
    result.created.push(CONFIG_FILE);
  }

  if (loadConfig(root).local) {
    updateLocalExclude(root, loadConfig(root), []);
    result.created.push(".git/info/exclude (entries)");
    return result;
  }
  // Runtime state, and the worktrees Claude Code keeps for subagents with `isolation: worktree` that changed files.
  const gitignore = readText(join(root, ".gitignore")) ?? "";
  const present = new Set(gitignore.split(/\r?\n/).map((l) => l.trim()));
  const missing = [`${STATE_DIR}/`, ".claude/worktrees/"].filter((e) => !present.has(e));
  if (missing.length) {
    writeText(join(root, ".gitignore"), `${gitignore}${gitignore && !gitignore.endsWith("\n") ? "\n" : ""}# agentcrew runtime state\n${missing.join("\n")}\n`);
    result.created.push(".gitignore (entries)");
  }
  return result;
}

// ---------------------------------------------------------------- layout before 0.13

const LEGACY_PROTECTED = `["evals/**", "team/scoreboard.md", "team/runs/**", "team/proposals/**", ".env*"]`;
const PROTECTED = `[".crew/evals/**", ".crew/team/scoreboard.md", ".crew/team/runs/**", ".crew/team/proposals/**", ".env*"]`;

const hash = (text: string) => createHash("sha256").update(text.replace(/\r\n/g, "\n")).digest("hex").slice(0, 16);

/** Whether `file` is a copy of an agentcrew template (`key` in templates/legacy.json) that nobody edited. */
function untouched(file: string, key: string, current?: string): boolean {
  const text = readText(file);
  if (text === undefined) return false;
  if (current !== undefined && text.replace(/\r\n/g, "\n") === current.replace(/\r\n/g, "\n")) return true;
  const legacy = JSON.parse(readFileSync(join(TEMPLATES_DIR, "legacy.json"), "utf8")) as { files: Record<string, string[]> };
  return legacy.files[key]?.includes(hash(text)) ?? false;
}

function walk(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

/** Deletes empty folders under `dir`, and `dir` itself when empty. */
function pruneEmpty(dir: string): void {
  if (!existsSync(dir) || !statSync(dir).isDirectory()) return;
  for (const e of readdirSync(dir)) pruneEmpty(join(dir, e));
  if (!readdirSync(dir).length) rmdirSync(dir);
}

function move(root: string, from: string, to: string, result: InitResult): boolean {
  const [a, b] = [join(root, from), join(root, to)];
  if (!existsSync(a)) return false;
  if (existsSync(b)) {
    result.notes.push(`Both ${from} and ${to} exist: move what you need from ${from} yourself.`);
    return false;
  }
  mkdirSync(dirname(b), { recursive: true });
  renameSync(a, b);
  result.moved.push(`${from} → ${to}`);
  return true;
}

/**
 * Projects set up by agentcrew before 0.13 kept the config, the team memory and the exam at the root, and a copy
 * of every built-in role and skill under .crew/. Moves them into .crew/ and drops the copies nobody edited.
 */
function migrate(root: string, result: InitResult): void {
  const legacy = ["crew.config.yaml", "crew.config.yml", "crew.config.json"].find((f) => existsSync(join(root, f)));
  if (!legacy || CONFIG_FILES.slice(0, 3).some((f) => existsSync(join(root, f)))) return;
  const ext = legacy.slice(legacy.lastIndexOf("."));
  const text = readFileSync(join(root, legacy), "utf8");
  let raw: { memory?: { dir?: string }; eval?: { dir?: string; results_dir?: string } } = {};
  try {
    raw = ((ext === ".json" ? JSON.parse(text) : parseYaml(text)) ?? {}) as typeof raw;
  } catch {
    result.notes.push(`${legacy} does not parse: not moved. Fix it, then run 'agentcrew init' again.`);
    return;
  }
  let next = text.replace("$schema=./node_modules/", "$schema=../node_modules/");

  const memoryDir = raw.memory?.dir;
  if (memoryDir === undefined || memoryDir === "team") {
    if (move(root, "team", ".crew/team", result) || !existsSync(join(root, "team"))) next = next.replace(/^([ \t]+)dir:[ \t]*["']?team["']?[ \t]*(#.*)?\r?\n/m, "");
  } else result.notes.push(`memory.dir is '${memoryDir}': the team memory stays there.`);
  if (raw.eval?.dir === undefined) move(root, "evals/golden", ".crew/evals/golden", result);
  else result.notes.push(`eval.dir is '${raw.eval.dir}': the golden tasks stay there.`);
  if (raw.eval?.results_dir === undefined) move(root, "evals/results", ".crew/evals/results", result);
  if (next.includes(LEGACY_PROTECTED)) next = next.replace(LEGACY_PROTECTED, PROTECTED);
  else if (/team\/|evals\//.test(next)) result.notes.push(`Check guardrails.protected_paths in ${CONFIG_FILE}: the team memory is now in .crew/team/ and the exam in .crew/evals/.`);

  mkdirSync(join(root, CREW_DIR), { recursive: true });
  writeText(join(root, `${CREW_DIR}/config${ext}`), next);
  rmSync(join(root, legacy));
  result.moved.push(`${legacy} → ${CREW_DIR}/config${ext}`);

  // Copies of the built-in roles and skills, and the empty memory files: agentcrew has its own.
  const drop = (abs: string) => {
    rmSync(abs);
    result.removed.push(relative(root, abs).split(sep).join("/"));
  };
  for (const kind of ["roles", "skills"]) {
    for (const abs of walk(join(root, CREW_DIR, kind))) {
      const key = relative(join(root, CREW_DIR), abs).split(sep).join("/");
      if (untouched(abs, key, readText(join(DEFAULTS_DIR, key)))) drop(abs);
    }
    pruneEmpty(join(root, CREW_DIR, kind));
  }
  const team = join(root, CREW_DIR, "team");
  for (const f of ["lessons.md", "changelog.md", "scoreboard.md"]) if (untouched(join(team, f), `team/${f}`)) drop(join(team, f));
  for (const f of ["failures.jsonl", "reviews.jsonl", "proposals/.gitkeep"]) if (readText(join(team, f)) === "") drop(join(team, f));
  pruneEmpty(team);
  const readme = join(root, CREW_DIR, "evals/golden/README.md");
  if (untouched(readme, "evals/golden/README.md")) drop(readme);
  pruneEmpty(join(root, CREW_DIR, "evals"));
  pruneEmpty(join(root, "evals"));

  // CLAUDE.md now lives in .claude/: take the old import out of the root one.
  const claude = readText(join(root, "CLAUDE.md"));
  const [start, end] = claude === undefined ? [-1, -1] : [claude.indexOf(BLOCK_BEGIN), claude.indexOf(BLOCK_END)];
  if (claude !== undefined && start !== -1 && end > start) {
    const rest = `${claude.slice(0, start)}${claude.slice(end + BLOCK_END.length)}`.replace(/^\s+/, "");
    if (rest.trim()) writeText(join(root, "CLAUDE.md"), rest);
    else rmSync(join(root, "CLAUDE.md"));
    result.removed.push(rest.trim() ? "CLAUDE.md (agentcrew's import, now in .claude/CLAUDE.md)" : "CLAUDE.md (now .claude/CLAUDE.md)");
  }
}
