#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { doctor } from "./commands/doctor.js";
import { init } from "./commands/init.js";
import { ConfigError, loadConfig } from "./core/config.js";
import { findProjectRoot } from "./core/fsutil.js";
import { applyChanges, computeChanges, planAll } from "./generate/sync.js";
import { readStdin, runHook } from "./hooks/run.js";

const VERSION = (JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")) as { version: string }).version;

const HELP = `agentcrew ${VERSION} — define an agent team once, run it in Claude Code, Codex and more.

Usage:
  agentcrew init                 Scaffold crew.config.yaml, .crew/, team/ and evals/ (never overwrites)
  agentcrew sync [--check]       Generate native files for each harness (--check: exit 1 if out of date)
  agentcrew doctor               Check the environment and the generated files
  agentcrew hook <name> --harness <claude-code|codex>
                                 Hook entry point (called by the harnesses, JSON on stdin)

Options:
  -C, --cwd <dir>   Run as if started in <dir>
  -v, --version     Print the version
  -h, --help        Show this help
`;

function projectRoot(cwd: string): string {
  const root = findProjectRoot(cwd);
  if (!root) throw new ConfigError(`No crew.config.yaml found in ${cwd} or its parents. Run 'agentcrew init' first.`);
  return root;
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      cwd: { type: "string", short: "C" },
      check: { type: "boolean" },
      harness: { type: "string" },
      version: { type: "boolean", short: "v" },
      help: { type: "boolean", short: "h" },
    },
  });
  const cwd = resolve(values.cwd ?? process.cwd());
  const [command, ...rest] = positionals;

  if (values.version) {
    console.log(VERSION);
    return 0;
  }
  if (values.help || !command) {
    console.log(HELP);
    return command || values.help ? 0 : 1;
  }

  switch (command) {
    case "init": {
      const r = init(cwd);
      for (const f of r.created) console.log(`  + ${f}`);
      for (const f of r.skipped) console.log(`  = ${f} (exists, kept)`);
      console.log(r.proof.length ? `\nDetected proof commands: ${r.proof.join(", ")}` : "\nNo proof commands detected: add them under `proof:` in crew.config.yaml.");
      console.log("Next: review crew.config.yaml and .crew/roles/, then run 'agentcrew sync'.");
      return 0;
    }
    case "sync": {
      const root = projectRoot(cwd);
      const cfg = loadConfig(root);
      const planned = planAll(root, cfg);
      const changes = computeChanges(root, planned);
      const symbol = { create: "+", update: "~", delete: "-", "keep-modified": "!" } as const;
      for (const c of changes) {
        const note = c.kind === "keep-modified" ? " (no longer generated but edited by hand — kept, delete it yourself)" : "";
        console.log(`  ${symbol[c.kind]} ${c.path}${note}`);
      }
      const pending = changes.filter((c) => c.kind !== "keep-modified");
      if (values.check) {
        console.log(pending.length ? `\n${pending.length} file(s) out of date. Run 'agentcrew sync'.` : "Up to date.");
        return pending.length ? 1 : 0;
      }
      applyChanges(root, planned, changes);
      console.log(pending.length ? `\nSynced ${pending.length} file(s) for ${cfg.harnesses.join(", ")}.` : "Already up to date.");
      return 0;
    }
    case "doctor": {
      const root = findProjectRoot(cwd) ?? cwd;
      const checks = doctor(root);
      const icon = { ok: "✔", warn: "!", fail: "✘" } as const;
      for (const c of checks) console.log(`${icon[c.status]} ${c.label}${c.detail ? `\n    ${c.detail}` : ""}`);
      return checks.some((c) => c.status === "fail") ? 1 : 0;
    }
    case "hook": {
      const name = rest[0] ?? "";
      if (!values.harness) {
        console.error("agentcrew hook: --harness is required");
        return 1;
      }
      const out = await runHook(name, values.harness, await readStdin(), { cwd, projectDir: process.env.CLAUDE_PROJECT_DIR });
      if (out.stdout) process.stdout.write(out.stdout);
      if (out.stderr) process.stderr.write(`${out.stderr}\n`);
      return out.exitCode;
    }
    default:
      console.error(`Unknown command '${command}'.\n`);
      console.log(HELP);
      return 1;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    process.exitCode = code;
  },
  (e: unknown) => {
    console.error(e instanceof ConfigError ? e.message : e);
    process.exitCode = 1;
  },
);
