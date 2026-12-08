// Stands in for `claude` / `codex` in tests. Records what it was given and answers with $FAKE_ANSWER
// (or, for a session that may edit files, writes $FAKE_AGENT_WRITE and answers $FAKE_ANSWER_EDIT).
// $FAKE_SCRIPT (JSON array) scripts several agents: the first rule whose `match` is in the prompt (and whose
// `edit`, if given, matches the session, and whose `if_file` / `unless_file` exists / does not exist) answers
// `answer` and writes the files in `write` (path → content).
import { execFileSync } from "node:child_process";
import { appendFileSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const log = process.env.FAKE_LOG_DIR;
const kind = args[0] === "exec" ? "codex" : "claude";
// The grader also runs in workspace-write, to run commands, but it must answer with JSON.
const edit = args.includes("acceptEdits") || (args.includes("workspace-write") && !args.includes("--output-schema"));
const key = edit ? `${kind}-edit` : kind;
const rules = process.env.FAKE_SCRIPT ? JSON.parse(process.env.FAKE_SCRIPT) : [];
const rule = rules.find(
  (r) => prompt.includes(r.match) && (r.edit === undefined || r.edit === edit) && (!r.if_file || existsSync(r.if_file)) && (!r.unless_file || !existsSync(r.unless_file)),
);
if (log) {
  writeFileSync(join(log, `${key}-prompt.txt`), prompt);
  const seen = { evals: existsSync(".crew/evals/golden"), hooks: existsSync(".claude/settings.local.json") ? "local" : existsSync(".claude/settings.json") ? "shared" : null, lessons: existsSync(".crew/team/lessons.md") ? readFileSync(".crew/team/lessons.md", "utf8") : null };
  writeFileSync(join(log, `${key}-call.json`), JSON.stringify({ args, nested: process.env.AGENTCREW_NESTED ?? null, cwd: process.cwd(), seen }));
  appendFileSync(join(log, "calls.txt"), `${key}\n`);
  appendFileSync(join(log, "calls.jsonl"), `${JSON.stringify({ key, rule: rule?.match ?? null, cwd: process.cwd(), prompt, seen })}\n`);
}
if (process.env.FAKE_EXIT) {
  process.stderr.write("fake failure: not logged in\n");
  process.exit(Number(process.env.FAKE_EXIT));
}
let answer = process.env.FAKE_ANSWER ?? "{}";
if (rule) {
  for (const [path, content] of Object.entries(rule.write ?? {})) {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  answer = typeof rule.answer === "string" ? rule.answer : JSON.stringify(rule.answer ?? (edit ? "done" : {}));
} else if (edit) {
  if (process.env.FAKE_AGENT_WRITE) writeFileSync(process.env.FAKE_AGENT_WRITE, "export const work = 1;\n");
  if (process.env.FAKE_AGENT_WORKTREE) {
    // Like Claude Code for a subagent with isolation: worktree, under the *main* checkout.
    const common = execFileSync("git", ["rev-parse", "--path-format=absolute", "--git-common-dir"], { encoding: "utf8" }).trim();
    const name = process.env.FAKE_AGENT_WORKTREE;
    execFileSync("git", ["worktree", "add", "-q", "-b", `worktree-${name}`, join(common, "..", ".claude", "worktrees", name), "HEAD"]);
  }
  answer = process.env.FAKE_ANSWER_EDIT ?? "done";
}
if (kind === "codex") {
  const schema = args.includes("--output-schema") ? args[args.indexOf("--output-schema") + 1] : undefined;
  if (log && schema && existsSync(schema)) copyFileSync(schema, join(log, "codex-schema.json"));
  writeFileSync(args[args.indexOf("-o") + 1], answer);
  process.stdout.write(`${JSON.stringify({ type: "turn.completed", usage: { input_tokens: 3000, cached_input_tokens: 1000, output_tokens: 100, reasoning_output_tokens: 50 } })}\n`);
} else {
  const result = { type: "result", subtype: "success", is_error: false, result: answer, total_cost_usd: 0.5, usage: { input_tokens: 10, cache_read_input_tokens: 990, output_tokens: 200 } };
  process.stdout.write(`${JSON.stringify(result)}\n`);
}
