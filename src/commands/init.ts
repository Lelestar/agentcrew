import { existsSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { CONFIG_FILE, CONFIG_FILES, loadConfig } from "../core/config.js";
import { readText, writeText } from "../core/fsutil.js";
import { selfCommand } from "../core/headless.js";
import { TEMPLATES_DIR } from "../core/roles.js";
import { STATE_DIR } from "../core/state.js";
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
  if (/[\/]_npx[\/]/.test(self)) result.notes.push("agentcrew runs from npx's cache, which gets cleaned: install it globally (npm i -g https://github.com/Lelestar/agentcrew/releases/latest/download/agentcrew.tgz), then run 'agentcrew init --local' again.");
  return text.replace(DEFAULT_COMMAND_LINE, (_m, indent: string) => `${indent}command: '${self}'   # local mode: the agentcrew of this machine`);
}

export function init(root: string, opts: InitOptions = {}): InitResult {
  const result: InitResult = { created: [], skipped: [], notes: [], proof: detectProof(root) };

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
