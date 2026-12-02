// Stands in for `claude` / `codex` in tests. Records what it was given, answers with $FAKE_ANSWER.
import { appendFileSync, copyFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const args = process.argv.slice(2);
const prompt = readFileSync(0, "utf8");
const log = process.env.FAKE_LOG_DIR;
const kind = args[0] === "exec" ? "codex" : "claude";
if (log) {
  writeFileSync(join(log, `${kind}-prompt.txt`), prompt);
  writeFileSync(join(log, `${kind}-call.json`), JSON.stringify({ args, nested: process.env.AGENTCREW_NESTED ?? null }));
  appendFileSync(join(log, "calls.txt"), `${kind}\n`);
}
const answer = process.env.FAKE_ANSWER ?? "{}";
if (process.env.FAKE_EXIT) {
  process.stderr.write("fake failure: not logged in\n");
  process.exit(Number(process.env.FAKE_EXIT));
}
if (kind === "codex") {
  const schema = args[args.indexOf("--output-schema") + 1];
  if (log && schema && existsSync(schema)) copyFileSync(schema, join(log, "codex-schema.json"));
  writeFileSync(args[args.indexOf("-o") + 1], answer);
  process.stdout.write("codex progress output\n");
} else {
  process.stdout.write(`${JSON.stringify({ type: "result", subtype: "success", is_error: false, result: answer })}\n`);
}
