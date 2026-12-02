import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { readText, writeText } from "../core/fsutil.js";
import { STATE_DIR } from "../core/state.js";

export const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates");

/** Template path → project path ("crew/…" is stored without the dot so packaging keeps it). */
const targetPath = (rel: string) => (rel.startsWith("crew/") ? `.${rel}` : rel);

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((e) => {
    const p = join(dir, e);
    return statSync(p).isDirectory() ? walk(p) : [p];
  });
}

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
  proof: string[];
}

export function init(root: string): InitResult {
  const result: InitResult = { created: [], skipped: [], proof: detectProof(root) };
  const proofYaml = result.proof.length
    ? result.proof.map((c) => `  - ${JSON.stringify(c)}`).join("\n")
    : "  []  # e.g. - npm test";
  const setup = detectSetup(root);
  const setupYaml = setup.length ? `[${setup.map((c) => JSON.stringify(c)).join(", ")}]` : "[]";

  const files: Record<string, string> = {};
  for (const abs of walk(TEMPLATES_DIR)) {
    const rel = relative(TEMPLATES_DIR, abs).split(sep).join("/");
    let content = readFileSync(abs, "utf8");
    if (rel === "crew.config.yaml") {
      content = content.replace("{{proof}}", proofYaml).replace("proof:\n  []", "proof: []").replace("{{eval_setup}}", setupYaml);
    }
    files[targetPath(rel)] = content;
  }
  files["team/failures.jsonl"] = "";
  files["team/reviews.jsonl"] = "";
  files["team/proposals/.gitkeep"] = "";

  for (const [path, content] of Object.entries(files)) {
    if (existsSync(join(root, path))) {
      result.skipped.push(path);
      continue;
    }
    writeText(join(root, path), content);
    result.created.push(path);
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
