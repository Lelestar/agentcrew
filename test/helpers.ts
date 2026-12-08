import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, vi } from "vitest";
import { init } from "../src/commands/init.js";
import { loadConfig } from "../src/core/config.js";
import { applyChanges, computeChanges, planAll } from "../src/generate/sync.js";

export interface FakeCall {
  args: string[];
  nested: string | null;
  cwd: string;
  seen: { evals: boolean; hooks: "local" | "shared" | null; lessons: string | null };
}

/**
 * Fake `claude` and `codex` executables (a .cmd shim on Windows, like npm installs), see fake-cli.mjs.
 * Calls are keyed "claude" / "codex", or "claude-edit" / "codex-edit" for sessions allowed to edit files.
 */
export function fakeClis() {
  const dir = tempDir();
  const log = tempDir();
  const win = process.platform === "win32";
  const script = fileURLToPath(new URL("./fake-cli.mjs", import.meta.url));
  for (const name of ["claude", "codex"]) {
    const bin = join(dir, win ? `${name}.cmd` : name);
    writeFileSync(bin, win ? `@node "${script}" %*\r\n` : `#!/bin/sh\nexec node "${script}" "$@"\n`);
    if (!win) chmodSync(bin, 0o755);
    vi.stubEnv(name === "claude" ? "AGENTCREW_CLAUDE_BIN" : "AGENTCREW_CODEX_BIN", bin);
  }
  vi.stubEnv("FAKE_LOG_DIR", log);
  const read = (f: string) => readFileSync(join(log, f), "utf8");
  return {
    log,
    calls: (): string[] => (existsSync(join(log, "calls.txt")) ? read("calls.txt").trim().split("\n").filter(Boolean) : []),
    call: (k: string) => JSON.parse(read(`${k}-call.json`)) as FakeCall,
    prompt: (k: string) => read(`${k}-prompt.txt`),
    /** Every call in order, with the FAKE_SCRIPT rule that answered it. */
    history: (): { key: string; rule: string | null; cwd: string; prompt: string; seen: FakeCall["seen"] }[] =>
      existsSync(join(log, "calls.jsonl")) ? read("calls.jsonl").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [],
  };
}

/** The JSON the fake reviewer / scribe / grader answers with. */
export const answer = (a: object) => vi.stubEnv("FAKE_ANSWER", JSON.stringify(a));

export interface FakeRule {
  match: string;
  edit?: boolean;
  if_file?: string;
  unless_file?: string;
  answer?: unknown;
  write?: Record<string, string>;
}

/** Scripts several fake agents at once (see fake-cli.mjs). */
export const script = (rules: FakeRule[]) => vi.stubEnv("FAKE_SCRIPT", JSON.stringify(rules));

/** Tests may run inside Claude Code or Codex: never let the real session leak into harness detection or hooks. */
export function cleanHarnessEnv(): void {
  for (const k of ["CLAUDECODE", "CODEX_THREAD_ID", "CODEX_SESSION_ID", "AGENTCREW_NESTED", "FAKE_EXIT", "FAKE_AGENT_WRITE", "FAKE_ANSWER_EDIT", "FAKE_AGENT_WORKTREE", "FAKE_SCRIPT"]) vi.stubEnv(k, undefined);
}

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true, maxRetries: 3 });
});

export function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "agentcrew-test-"));
  dirs.push(d);
  return d;
}

export function git(cwd: string, ...args: string[]): void {
  const r = spawnSync("git", ["-c", "user.email=t@example.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`git ${args.join(" ")}: ${r.stderr}`);
}

/** A git project whose `npm test` fails while `fail.flag` exists. Initialised and synced. */
export function makeProject(opts: { git?: boolean } = {}): string {
  const root = tempDir();
  writeFileSync(
    join(root, "package.json"),
    JSON.stringify({ name: "demo", private: true, scripts: { test: "node -e \"process.exit(require('fs').existsSync('fail.flag') ? 1 : 0)\"" } }),
  );
  init(root);
  sync(root);
  if (opts.git !== false) {
    git(root, "init", "-q");
    git(root, "add", "-A");
    git(root, "commit", "-qm", "init");
  }
  return root;
}

export function sync(root: string) {
  const cfg = loadConfig(root);
  const planned = planAll(root, cfg);
  const changes = computeChanges(root, planned);
  applyChanges(root, planned, changes);
  return changes;
}

/** Writes a project file, creating its folders: agentcrew creates the team memory only on first use. */
export function put(root: string, rel: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), content);
}
