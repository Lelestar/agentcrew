import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const HARNESS_IDS = ["claude-code", "codex"] as const;
export type HarnessId = (typeof HARNESS_IDS)[number];

/** Where the config lives. The files at the project root are the layout before 0.13, still read. */
export const CONFIG_FILES = [".crew/config.yaml", ".crew/config.yml", ".crew/config.json", "crew.config.yaml", "crew.config.yml", "crew.config.json"] as const;
export const CONFIG_FILE = ".crew/config.yaml";

/** How agents are told to call agentcrew. Hooks take a faster way to the same program, see LAUNCHER. */
export const DEFAULT_HOOK_COMMAND = "npx --no-install agentcrew";

const HarnessIdSchema = z.enum(HARNESS_IDS);
const EffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);
export type Effort = z.infer<typeof EffortSchema>;

const ModelAliasSchema = z
  .object({
    "claude-code": z.string().min(1).optional().describe("Claude Code model: opus, sonnet, haiku, fable, inherit or a full model id."),
    codex: z.string().min(1).optional().describe("Codex model id. Omit to inherit the session model."),
    effort: EffortSchema.optional().describe("Reasoning effort. Mapped to each harness (max → xhigh on Codex)."),
  })
  .strict();

const RoleSchema = z
  .object({
    enabled: z.boolean().default(true),
    description: z.string().optional().describe("Overrides the description from the role's prompt file."),
    mode: z
      .enum(["main", "subagent", "headless"])
      .optional()
      .describe(
        "main = instructions for the main session (written into AGENTS.md); subagent = generated as a native subagent; headless = used only by `agentcrew run`, no native file. Default: main for 'lead', headless for 'router', subagent otherwise.",
      ),
    model: z.string().optional().describe("Key of an entry in `models`."),
    access: z
      .enum(["edit", "readonly", "memory-only"])
      .default("edit")
      .describe("edit = full tools; readonly = read + run commands, no file edits; memory-only = may only edit the team memory files."),
    harness: z
      .enum(["same", "other", ...HARNESS_IDS])
      .default("same")
      .describe("Which provider should run this role. 'other' = the provider that is not the lead's (cross-model review)."),
    isolation: z.enum(["none", "worktree"]).default("none"),
    parallel: z.number().int().positive().optional().describe("Max instances in parallel (`agentcrew run`)."),
    max_files: z.number().int().positive().optional().describe("Max files this role may edit per task (stated in its contract)."),
  })
  .strict();
export type RoleConfig = z.infer<typeof RoleSchema>;

const ProofCommandSchema = z.union([
  z.string().min(1),
  z
    .object({
      run: z.string().min(1).describe("Default command (all OSes)."),
      windows: z.string().optional(),
      macos: z.string().optional(),
      linux: z.string().optional(),
      name: z.string().optional(),
    })
    .strict(),
]);
export type ProofCommand = z.infer<typeof ProofCommandSchema>;

const DEFAULT_MODELS = {
  strong: { "claude-code": "opus", effort: "high" },
  quick: { "claude-code": "opus", effort: "low" },
  mid: { "claude-code": "sonnet", effort: "medium" },
  cheap: { "claude-code": "haiku", effort: "low" },
} as const;

const DEFAULT_ROLES = {
  router: { mode: "headless", model: "quick", access: "readonly" },
  lead: { mode: "main", model: "strong", access: "edit", max_files: 1 },
  worker: { model: "mid", access: "edit", isolation: "worktree", parallel: 3 },
  critic: { model: "strong", access: "readonly", harness: "other" },
  scribe: { model: "cheap", access: "memory-only" },
  grader: { model: "strong", access: "readonly", harness: "other" },
} as const;

export const ConfigSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1),
    harnesses: z.array(HarnessIdSchema).min(1).default(["claude-code", "codex"]).describe("Harnesses to generate native config for."),
    lead_harness: HarnessIdSchema.default("claude-code").describe("Harness where the lead (main session) usually runs."),
    local: z
      .boolean()
      .default(false)
      .describe("Keep agentcrew out of git: its files are listed in .git/info/exclude, and files the project already commits are left alone (CLAUDE.local.md, .claude/settings.local.json, AGENTS.override.md)."),
    models: z.record(z.string(), ModelAliasSchema).default(DEFAULT_MODELS).describe("Model aliases → real models per harness."),
    roles: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/, "role names: lowercase letters, digits, dashes"), RoleSchema).default(DEFAULT_ROLES as never),
    proof: z.array(ProofCommandSchema).default([]).describe("Commands that prove the work is done. Run by the Stop hook."),
    prices: z
      .record(
        z.string(),
        z.object({ input: z.number().nonnegative(), cached: z.number().nonnegative().default(0), output: z.number().nonnegative() }).strict(),
      )
      .default({})
      .describe("USD per million tokens, by model id. Needed for Codex models, which report no cost: without it, `tune` can only compare their tokens."),
    binaries: z
      .object({ "claude-code": z.string().min(1).optional(), codex: z.string().min(1).optional() })
      .strict()
      .prefault({})
      .describe(
        "Command or path of each harness CLI when it is not on PATH. Default: 'claude' / 'codex' from PATH. A per-machine override wins: AGENTCREW_CLAUDE_BIN / AGENTCREW_CODEX_BIN.",
      ),
    hooks: z
      .object({
        command: z
          .string()
          .default(DEFAULT_HOOK_COMMAND)
          .describe("How harnesses invoke agentcrew. With the default, hooks start the project's agentcrew with node directly, without the npx start-up time."),
        command_windows: z
          .string()
          .optional()
          .describe(
            "Windows variant for harnesses that run hooks in PowerShell (Codex). Default: `command` with npx/npm/pnpm/yarn/bunx replaced by their .cmd shim, which the default PowerShell execution policy allows.",
          ),
        inject_lessons: z.object({ enabled: z.boolean().default(true), max: z.number().int().positive().default(12) }).strict().prefault({}),
        log_failures: z
          .object({
            enabled: z.boolean().default(true),
            heuristic: z
              .boolean()
              .default(true)
              .describe("When the harness gives no exit code (Codex), log commands whose output looks like a failure (npm error, Traceback, error TS…)."),
          })
          .strict()
          .prefault({}),
        verify_before_stop: z
          .object({
            enabled: z.boolean().default(true),
            max_attempts: z.number().int().positive().default(3),
            timeout_s: z.number().int().positive().default(300),
            only_when_dirty: z.boolean().default(true).describe("Skip when the git tree is clean."),
            tail_lines: z.number().int().positive().default(40),
          })
          .strict()
          .prefault({}),
        guardrails: z.object({ enabled: z.boolean().default(true) }).strict().prefault({}),
      })
      .strict()
      .prefault({}),
    memory: z
      .object({
        dir: z.string().default(".crew/team"),
        max_active_lessons: z.number().int().positive().default(40),
        max_new_per_run: z.number().int().positive().default(5),
        retire_after_days: z.number().int().positive().default(30),
      })
      .strict()
      .prefault({}),
    review: z
      .object({
        role: z.string().default("critic").describe("Role whose prompt and model `agentcrew review` uses."),
        run_proofs: z.boolean().default(true).describe("Run the proof commands first. A red proof is a REJECT without calling a model."),
        timeout_s: z.number().int().positive().default(480).describe("Time limit for the reviewer CLI."),
        max_diff_kb: z.number().int().positive().default(200).describe("Larger diffs are cut; the reviewer reads the files itself."),
      })
      .strict()
      .prefault({}),
    close: z
      .object({
        role: z.string().default("scribe").describe("Role whose prompt and model `agentcrew close` uses."),
        timeout_s: z.number().int().positive().default(300).describe("Time limit for the scribe CLI."),
        since_days: z.number().int().positive().default(7).describe("Without an earlier close on this machine, look back this many days."),
      })
      .strict()
      .prefault({}),
    headless: z
      .object({
        setup: z.array(ProofCommandSchema).default([]).describe("Commands run in each fresh worktree before an agent starts, e.g. installing dependencies."),
        allow_shell: z.boolean().default(true).describe("Let agents run shell commands without asking (Claude Code). They work in throwaway worktrees."),
        trust_codex_hooks: z
          .boolean()
          .default(true)
          .describe("Load the project's Codex hooks in the worktrees, which Codex does not know as trusted projects. Without it, Codex agents run without the team hooks."),
        codex_sandbox: z
          .enum(["workspace-write", "danger-full-access"])
          .default("workspace-write")
          .describe(
            "Sandbox of Codex agents. In workspace-write, they cannot run `agentcrew review` themselves (no network; on Windows no child processes), and nobody can approve an escape. danger-full-access lifts that, on the whole machine.",
          ),
      })
      .strict()
      .prefault({})
      .describe("Agents that agentcrew starts itself, without a human: `run` and `eval`."),
    run: z
      .object({
        timeout_min: z.number().positive().default(60).describe("Time budget of one `agentcrew run`. When it runs out, the run stops and hands over to you."),
        max_tokens: z.number().int().positive().optional().describe("Token budget of one run (new input + output, all agents). No limit by default."),
        max_briefs: z.number().int().positive().default(5).describe("Most briefs the lead may write for one feature."),
        close: z.boolean().default(true).describe("Run the scribe pass (`agentcrew close`) at the end of each run."),
        branch_prefix: z.string().default("crew/").describe("The run's result is committed on a new branch <prefix><run id>."),
      })
      .strict()
      .prefault({}),
    eval: z
      .object({
        dir: z.string().default(".crew/evals/golden").describe("Folder of the golden tasks (one markdown file each; README.md and files starting with _ are skipped)."),
        results_dir: z.string().default(".crew/evals/results").describe("Where `agentcrew eval` writes one JSON report per run."),
        timeout_min: z.number().positive().default(30).describe("Time limit for the team on one task."),
        parallel: z.number().int().positive().default(1).describe("Golden tasks run at the same time. Faster, but their proof commands must be able to run side by side (ports, databases)."),
      })
      .strict()
      .prefault({}),
    loops: z
      .object({
        fix_rounds: z.number().int().nonnegative().default(2),
        tuning: z
          .object({
            max_cost_increase: z
              .number()
              .nonnegative()
              .default(0.1)
              .describe("A proposal is kept only if the exam score goes up and the cost per task grows by at most this share (0.1 = 10 %)."),
            min_saving: z
              .number()
              .positive()
              .max(1)
              .default(0.2)
              .describe("A proposal that raises no score is still kept if it cuts the cost per task by at least this share, with no task scoring lower over at least 10 comparisons (0.2 = 20 %). 1 = never."),
            max_luck: z
              .number()
              .positive()
              .max(1)
              .default(0.1)
              .describe("A higher score counts only if luck alone would give such a gain at most this often (0.1 = 1 time in 10). 1 = any higher score counts."),
            role: z.string().default("lead").describe("Role whose prompt and model write the proposal (`agentcrew propose`)."),
            timeout_s: z.number().int().positive().default(900).describe("Time limit for writing a proposal."),
            repeat: z.number().int().positive().default(1).describe("Runs of the exam per side in `agentcrew tune`. More runs, less noise, more cost."),
            runner: z.boolean().default(false).describe("Score both sides with the whole team graph (`eval --runner`) instead of one lead session."),
            min_days_between: z.number().int().nonnegative().default(7).describe("One change at a time: `propose` refuses while a proposal from the last N days is pending or kept."),
          })
          .strict()
          .prefault({})
          .describe("The weekly tuning loop: `agentcrew propose`, then `agentcrew tune`."),
      })
      .strict()
      .prefault({}),
    guardrails: z
      .object({
        protected_paths: z
          .array(z.string())
          .default([".crew/evals/**", ".crew/team/scoreboard.md", ".crew/team/runs/**", ".crew/team/proposals/**", ".env*"])
          .describe("Globs agents may not edit (enforced on edit tools; best effort)."),
        blocked_commands: z
          .array(z.string())
          .default(["git push", "npm publish"])
          .describe("Shell commands to refuse. Plain text = substring match; /…/ = regex."),
        never: z
          .array(z.string())
          .default(["delete or skip tests", "loosen assertions to make tests pass", "deploy"])
          .describe("Extra rules written into AGENTS.md (not enforced by hooks)."),
      })
      .strict()
      .prefault({}),
  })
  .strict()
  .superRefine((cfg, ctx) => {
    if (!cfg.harnesses.includes(cfg.lead_harness)) {
      ctx.addIssue({ code: "custom", path: ["lead_harness"], message: `lead_harness '${cfg.lead_harness}' must be listed in harnesses` });
    }
    for (const [name, role] of Object.entries(cfg.roles)) {
      if (role.model && !(role.model in cfg.models)) {
        ctx.addIssue({ code: "custom", path: ["roles", name, "model"], message: `unknown model alias '${role.model}' (define it under models)` });
      }
    }
  });

export type Config = z.infer<typeof ConfigSchema>;

export class ConfigError extends Error {}

export function parseConfig(raw: unknown, source = "config"): Config {
  // Your own `models` with the default roles: those still need the default aliases.
  if (raw && typeof raw === "object" && "models" in raw && raw.models && typeof raw.models === "object" && !("roles" in raw)) {
    raw = { ...raw, models: { ...DEFAULT_MODELS, ...raw.models } };
  }
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    const lines = result.error.issues.map((i) => `  - ${i.path.join(".") || "(root)"}: ${i.message}`);
    throw new ConfigError(`Invalid ${source}:\n${lines.join("\n")}`);
  }
  return result.data;
}

export function findConfigFile(root: string): string | undefined {
  for (const f of CONFIG_FILES) {
    const p = join(root, f);
    if (existsSync(p)) return p;
  }
  return undefined;
}

export function loadConfig(root: string): Config {
  const file = findConfigFile(root);
  if (!file) throw new ConfigError(`No ${CONFIG_FILE} found in ${root}. Run 'agentcrew init'.`);
  const text = readFileSync(file, "utf8");
  let raw: unknown;
  try {
    raw = file.endsWith(".json") ? JSON.parse(text) : parseYaml(text);
  } catch (e) {
    throw new ConfigError(`Cannot parse ${file}: ${(e as Error).message}`);
  }
  return parseConfig(raw ?? {}, file);
}

/** Role mode with its default applied. */
export type RoleMode = "main" | "subagent" | "headless";

export function roleMode(name: string, role: RoleConfig): RoleMode {
  return role.mode ?? (name === "lead" ? "main" : name === "router" ? "headless" : "subagent");
}

/**
 * Harness of the session that runs agentcrew, from the variables each harness sets for its shell commands
 * (Codex: CODEX_THREAD_ID; Claude Code: CLAUDECODE=1). Undefined when run from a plain terminal.
 */
export function detectCurrentHarness(env: NodeJS.ProcessEnv = process.env): HarnessId | undefined {
  if (env.CODEX_THREAD_ID || env.CODEX_SESSION_ID) return "codex";
  if (env.CLAUDECODE === "1") return "claude-code";
  return undefined;
}

/**
 * Resolves which harness should run a role, given the harness the session runs in.
 * 'other' means "a provider different from the one doing the work", so the review is cross-model.
 */
export function resolveRoleHarness(role: RoleConfig, cfg: Config, current: HarnessId): HarnessId {
  if (role.harness === "same") return current;
  if (role.harness === "other") return cfg.harnesses.find((h) => h !== current) ?? current;
  return role.harness;
}
