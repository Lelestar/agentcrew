import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import { type Config, type Effort, type HarnessId, type RoleConfig, type RoleMode, roleMode } from "./config.js";
import { describeProof } from "./proof.js";

export const CREW_DIR = ".crew";

export const TEMPLATES_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "templates");
/** The roles and skills agentcrew ships. A file of the same name under .crew/ replaces one. */
export const DEFAULTS_DIR = join(TEMPLATES_DIR, "crew");

/** The prompt file of a role: the project's under .crew/roles/, else agentcrew's own. */
export function roleFile(root: string, name: string): { path: string; own: boolean } | undefined {
  const own = join(root, CREW_DIR, "roles", `${name}.md`);
  if (existsSync(own)) return { path: own, own: true };
  const builtin = join(DEFAULTS_DIR, "roles", `${name}.md`);
  return existsSync(builtin) ? { path: builtin, own: false } : undefined;
}

/** Skill folders by name: agentcrew's, then the project's .crew/skills/, which replace them by name. */
export function skillDirs(root: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const base of [join(DEFAULTS_DIR, "skills"), join(root, CREW_DIR, "skills")]) {
    if (!existsSync(base)) continue;
    for (const name of readdirSync(base).sort()) {
      const dir = join(base, name);
      if (statSync(dir).isDirectory() && existsSync(join(dir, "SKILL.md"))) out.set(name, dir);
    }
  }
  return new Map([...out].sort(([a], [b]) => a.localeCompare(b)));
}

export interface RoleIR {
  name: string;
  description: string;
  prompt: string;
  mode: RoleMode;
  config: RoleConfig;
  /** Model per harness (undefined = inherit) and effort, resolved from the alias. */
  model: Partial<Record<HarnessId, string>>;
  effort?: Effort;
}

export interface SkillIR {
  name: string;
  /** Files of the skill folder, posix path relative to the skill folder → content. */
  files: Record<string, string>;
}

export interface TeamIR {
  roles: RoleIR[];
  skills: SkillIR[];
}

export function splitFrontmatter(text: string): { data: Record<string, unknown>; body: string } {
  const t = text.replace(/\r\n/g, "\n");
  const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(t);
  if (!m) return { data: {}, body: t };
  const data = parseYaml(m[1]!) as unknown;
  return { data: data && typeof data === "object" ? (data as Record<string, unknown>) : {}, body: m[2]! };
}

/** Replaces {{placeholders}} in role prompts with values from the config. */
export function renderTemplate(text: string, cfg: Config): string {
  const vars: Record<string, string> = {
    proof: cfg.proof.length ? cfg.proof.map(describeProof).join(", ") : "(no proof commands configured — see .crew/config.yaml)",
    fix_rounds: String(cfg.loops.fix_rounds),
    memory_dir: cfg.memory.dir,
    golden_dir: cfg.eval.dir,
    agentcrew: cfg.hooks.command,
    run_timeout: String(cfg.run.timeout_min),
    max_new_lessons: String(cfg.memory.max_new_per_run),
    max_active_lessons: String(cfg.memory.max_active_lessons),
  };
  return text.replace(/\{\{\s*([a-z_]+)\s*\}\}/g, (all, k: string) => vars[k] ?? all);
}

function listFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const p = join(dir, entry);
    if (statSync(p).isDirectory()) out.push(...listFiles(p));
    else out.push(p);
  }
  return out;
}

export function loadTeam(root: string, cfg: Config): TeamIR {
  const roles: RoleIR[] = [];
  for (const [name, rc] of Object.entries(cfg.roles)) {
    if (!rc.enabled) continue;
    const file = roleFile(root, name);
    const { data, body } = file ? splitFrontmatter(readFileSync(file.path, "utf8")) : { data: {}, body: "" };
    const alias = rc.model ? cfg.models[rc.model] : undefined;
    roles.push({
      name,
      description: rc.description ?? (typeof data.description === "string" ? data.description : `${name} role`),
      prompt: renderTemplate(body.trim(), cfg),
      mode: roleMode(name, rc),
      config: rc,
      model: { "claude-code": alias?.["claude-code"], codex: alias?.codex },
      effort: alias?.effort,
    });
  }

  const skills: SkillIR[] = [];
  for (const [name, dir] of skillDirs(root)) {
    const files: Record<string, string> = {};
    for (const f of listFiles(dir)) {
      const text = readFileSync(f, "utf8"); // skills are text (markdown, scripts); binary assets are not supported yet
      files[relative(dir, f).split(sep).join("/")] = f.endsWith(".md") ? renderTemplate(text, cfg) : text;
    }
    skills.push({ name, files });
  }
  return { roles, skills };
}
