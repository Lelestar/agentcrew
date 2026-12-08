import type { Config, HarnessId } from "../core/config.js";
import { claudeCode } from "./claude-code.js";
import { codex } from "./codex.js";
import type { HarnessAdapter } from "./types.js";

export const ADAPTERS: Record<HarnessId, HarnessAdapter> = {
  "claude-code": claudeCode,
  codex,
};

/** The command used to run a harness CLI: env var override, then `binaries` in .crew/config.yaml, then the PATH name. */
export function resolveBinary(adapter: HarnessAdapter, cfg: Config, env: NodeJS.ProcessEnv = process.env): { command: string; source: string } {
  const fromEnv = env[adapter.cli.envVar]?.trim();
  if (fromEnv) return { command: fromEnv, source: adapter.cli.envVar };
  const fromConfig = cfg.binaries[adapter.id];
  if (fromConfig) return { command: fromConfig, source: `binaries.${adapter.id}` };
  return { command: adapter.cli.command, source: "PATH" };
}

export function getAdapter(id: string): HarnessAdapter {
  const a = (ADAPTERS as Record<string, HarnessAdapter | undefined>)[id];
  if (!a) throw new Error(`Unknown harness '${id}'. Known: ${Object.keys(ADAPTERS).join(", ")}`);
  return a;
}
