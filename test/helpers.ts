import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach } from "vitest";
import { init } from "../src/commands/init.js";
import { loadConfig } from "../src/core/config.js";
import { applyChanges, computeChanges, planAll } from "../src/generate/sync.js";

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
