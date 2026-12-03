import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { type Config, ConfigError } from "../core/config.js";
import { readText } from "../core/fsutil.js";
import { ledgerText, openSince, readLedger } from "../core/ledger.js";
import { appendChangelog, editLessons, lessonsPath, readLessons, recordLessons, writeLessons } from "../core/memory.js";
import { readLastClose, STATE_DIR, writeLastClose } from "../core/state.js";
import { pickLessons } from "./close.js";

/** The agent writes the accepted lessons there: no shell has to carry their quotes. */
export const LEARN_FILE = `${STATE_DIR}/learn.json`;

const AcceptedSchema = z.object({
  until: z.string().optional(),
  add: z.array(z.object({ rule: z.string(), from: z.enum(["correction", "critic", "failure"]) })).default([]),
  retire: z.array(z.number().int()).default([]),
});

/** `agentcrew learn`: what the agent needs to propose lessons. Calls no model and changes no lesson. */
export function learnBrief(root: string, cfg: Config, now = new Date()): string {
  mkdirSync(join(root, STATE_DIR), { recursive: true }); // for the agent's LEARN_FILE
  const active = readLessons(root, cfg.memory.dir).active.map((l) => l.text);
  return [
    "# Lessons to propose to the human",
    `- At most ${cfg.memory.max_new_per_run} new lessons, each specific and checkable: when <situation>, do <action>, because <evidence>.`,
    "- Sources: what the human corrected in this conversation (once is enough), and mistakes below seen at least twice, at least once among the new entries. Skip typos and environment problems.",
    "- Prefer sharpening an active lesson: retire it and add the better wording.",
    "",
    ...ledgerText(active, readLedger(root, cfg, openSince(root, cfg, now), now)),
    "",
    "# Once the human has answered",
    `Write \`${LEARN_FILE}\` with only what they accepted (\`retire\`: numbers of active lessons), then run \`${cfg.hooks.command} learn --apply\`:`,
    `{"until": "${now.toISOString()}", "add": [{"rule": "...", "from": "correction" | "critic" | "failure"}], "retire": []}`,
    "If they accepted nothing, do the same with empty lists: these entries are then not proposed again.",
  ].join("\n");
}

/** `agentcrew learn --apply`: records the lessons the human accepted. */
export function learnApply(root: string, cfg: Config, now = new Date()): string {
  const file = join(root, LEARN_FILE);
  let accepted: z.infer<typeof AcceptedSchema>;
  try {
    accepted = AcceptedSchema.parse(JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
  } catch (e) {
    throw new ConfigError(`learn --apply: ${LEARN_FILE} is missing or not in the expected form (run 'agentcrew learn' to see it): ${(e as Error).message}`);
  }
  const active = readLessons(root, cfg.memory.dir).active.map((l) => l.text);
  const { added, retired } = pickLessons(active, accepted.add.map((l) => l.rule), accepted.retire, cfg.memory.max_new_per_run);
  const date = now.toISOString().slice(0, 10);
  const out: string[] = [];
  if (added.length || retired.length) {
    const text = readText(lessonsPath(root, cfg.memory.dir)) ?? "# Team lessons\n\n## Active\n\n## Retired\n";
    writeLessons(root, cfg.memory.dir, editLessons(text, { add: added.map((t) => ({ date, text: t })), retire: retired }));
    const id = recordLessons(root, cfg.memory.dir, "learn", { added, retired }, now);
    // Lessons from the human's corrections count as such on the scoreboard.
    const corrections = pickLessons(active, accepted.add.filter((l) => l.from === "correction").map((l) => l.rule), [], cfg.memory.max_new_per_run).added.filter((l) => added.includes(l)).length;
    const others = added.length - corrections;
    if (corrections) appendChangelog(root, cfg.memory.dir, `${date} human: +${corrections} lesson(s), through learn. Revert: agentcrew revert ${id}`);
    if (others || retired.length) appendChangelog(root, cfg.memory.dir, `${date} learn: +${others} lesson(s), retired ${retired.length}. Revert: agentcrew revert ${id}`);
    out.push(...added.map((l) => `  + ${l}`), ...retired.map((l) => `  - ${l}`), `Written to ${cfg.memory.dir}/lessons.md. Undo with 'agentcrew revert ${id}'.`);
  } else out.push("No change to the lessons.");
  const until = Math.min(Date.parse(accepted.until ?? "") || now.getTime(), now.getTime());
  if (!(until <= Date.parse(readLastClose(root) ?? ""))) writeLastClose(root, new Date(until).toISOString());
  rmSync(file, { force: true });
  const total = active.length - retired.length + added.length;
  if (total > cfg.memory.max_active_lessons) out.push(`! ${total} active lessons, over the cap of ${cfg.memory.max_active_lessons}: run 'agentcrew lessons retire'.`);
  return out.join("\n");
}
