import { existsSync } from "node:fs";
import { join } from "node:path";
import { ADAPTERS, resolveBinary } from "../adapters/index.js";
import { type Config, CONFIG_FILES, loadConfig } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { isGitRepo } from "../core/git.js";
import { probe } from "../core/proc.js";
import { runProofs } from "../core/proof.js";
import { computeChanges, planAll, projectLayout, trackedPaths } from "../generate/sync.js";

export interface Check {
  status: "ok" | "warn" | "fail";
  label: string;
  detail?: string;
}

/** Runs every proof command once, as the Stop hook would: a proof that is red or slow now blocks every "done". */
export async function checkProofs(root: string, cfg: Config): Promise<Check[]> {
  const v = cfg.hooks.verify_before_stop;
  const results = await runProofs(cfg.proof, { cwd: root, budgetMs: v.timeout_s * 1000, tailLines: v.tail_lines });
  return results.map((r) => {
    if (r.ok) return { status: "ok", label: `proof passes: ${r.command}` };
    if (r.skipped) return { status: "warn", label: `proof not run: ${r.command}`, detail: "an earlier one failed" };
    return { status: "fail", label: `proof ${r.timedOut ? `exceeds ${v.timeout_s} s` : `fails with exit code ${r.code}`}: ${r.command}`, detail: r.tail.trim().replace(/\n/g, "\n    ") };
  });
}

export function doctor(root: string): Check[] {
  const checks: Check[] = [];
  const major = Number(process.versions.node.split(".")[0]);
  checks.push({ status: major >= 22 ? "ok" : "fail", label: `Node ${process.versions.node}`, detail: major >= 22 ? undefined : "agentcrew needs Node 22+" });

  const git = probe("git", ["--version"]);
  checks.push(git.ok ? { status: "ok", label: git.stdout } : { status: "warn", label: "git not found", detail: "the Stop hook cannot tell whether anything changed" });
  if (git.ok && !isGitRepo(root)) checks.push({ status: "warn", label: "not a git repository", detail: "proofs will run on every stop" });

  let cfg: Config;
  try {
    cfg = loadConfig(root);
    checks.push({ status: "ok", label: "config valid" });
  } catch (e) {
    checks.push({ status: "fail", label: "config", detail: (e as Error).message });
    return checks;
  }

  if (cfg.proof.length === 0) checks.push({ status: "warn", label: "no proof commands", detail: "the Stop hook has nothing to verify (.crew/config.yaml → proof)" });

  try {
    const all = computeChanges(root, planAll(root, cfg));
    const conflicts = all.filter((c) => c.kind === "conflict").map((c) => c.path);
    if (conflicts.length) checks.push({ status: "warn", label: "your own files are in the way of generated ones", detail: `${conflicts.join(", ")}: rename them, or let 'agentcrew sync --force' replace them` });
    const changes = all.filter((c) => c.kind !== "keep-modified" && c.kind !== "conflict");
    checks.push(
      changes.length
        ? { status: "warn", label: "generated files out of date", detail: `${changes.length} file(s) differ — run 'agentcrew sync'` }
        : { status: "ok", label: "generated files up to date" },
    );
  } catch (e) {
    checks.push({ status: "fail", label: "sync plan", detail: (e as Error).message });
  }

  const hookBin = cfg.hooks.command.split(/\s+/);
  const self = probe(hookBin[0]!, [...hookBin.slice(1), "--version"], root);
  checks.push(
    self.ok
      ? { status: "ok", label: `hook command works: '${cfg.hooks.command}' → ${self.stdout}` }
      : { status: "fail", label: `hook command fails: '${cfg.hooks.command}'`, detail: "install agentcrew in the project (npm i -D agentcrew) or globally and set hooks.command: agentcrew" },
  );

  for (const id of cfg.harnesses) {
    const a = ADAPTERS[id];
    const bin = resolveBinary(a, cfg);
    const v = probe(bin.command, a.cli.versionArgs, root);
    checks.push(
      v.ok
        ? { status: "ok", label: `${a.displayName}: ${v.stdout.split("\n")[0]}${bin.source === "PATH" ? "" : ` (from ${bin.source})`}` }
        : {
            status: "warn",
            label: `${a.displayName} CLI not found ('${bin.command}' from ${bin.source})`,
            detail: `Generated files and hooks do not need it (the harness runs them). Needed later for cross-model review. Just installed? Open a new terminal. Not on PATH? Set ${a.cli.envVar} or binaries.${a.id} in crew.config.yaml.`,
          },
    );
    for (const n of a.notes(cfg)) checks.push({ status: "warn", label: `${a.displayName}`, detail: n });
  }

  const layout = projectLayout(root, cfg);
  if (cfg.harnesses.includes("claude-code")) {
    const claudeMd = readText(join(root, layout.claude)) ?? "";
    if (!/^@(\.\.\/)?AGENTS(\.override)?\.md\s*$/m.test(claudeMd)) checks.push({ status: "warn", label: `${layout.claude} does not import the team contract`, detail: "run 'agentcrew sync'" });
  }
  if (CONFIG_FILES.slice(3).some((f) => existsSync(join(root, f)))) {
    checks.push({ status: "warn", label: "layout of agentcrew 0.12 or earlier", detail: "run 'agentcrew init' to move the config, the team memory and the exam into .crew/" });
  }
  if (cfg.local) {
    const seen = trackedPaths(root, planAll(root, cfg));
    checks.push(
      seen.length
        ? { status: "warn", label: "local mode", detail: `the project commits ${seen.join(", ")}: agentcrew's changes to it show in git status` }
        : { status: "ok", label: "local mode: agentcrew's files are out of git" },
    );
  }
  return checks;
}
