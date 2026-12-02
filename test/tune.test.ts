import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { checkProposal, decide, listProposals, type Proposal, propose, saveProposal, tune } from "../src/commands/tune.js";
import { loadConfig } from "../src/core/config.js";
import { cleanHarnessEnv, fakeClis, type FakeRule, git, makeProject, script } from "./helpers.js";

const read = (root: string, p: string) => readFileSync(join(root, p), "utf8");
const HOOKS = { hooksCommand: "node x.js" };

beforeEach(cleanHarnessEnv);
afterEach(() => vi.unstubAllEnvs());

const TASK = "# Add work\n\n## Task\nExport a `work` constant from work.js.\n\n## Checklist\n1. work.js exports `work`\n2. `work` is 2\n";
const SKILL = { path: ".crew/skills/magic/SKILL.md", content: "---\nname: magic\ndescription: How to write work.js\n---\nExport work = 2.\n" };

function projectWithExam(): string {
  const root = makeProject();
  mkdirSync(join(root, "evals/golden"), { recursive: true });
  writeFileSync(join(root, "evals/golden/add-work.md"), TASK);
  git(root, "add", "-A");
  git(root, "commit", "-qm", "exam");
  return root;
}

// The team with the magic skill writes work = 2 and passes both items; without it, work = 1 and one item.
const exam: FakeRule[] = [
  { match: "Export a `work`", edit: true, if_file: ".claude/skills/magic/SKILL.md", write: { "work.js": "export const work = 2;\n" } },
  { match: "Export a `work`", edit: true, write: { "work.js": "export const work = 1;\n" } },
  { match: "+export const work = 2", answer: { items: [{ n: 1, pass: true, evidence: "work.js:1" }, { n: 2, pass: true, evidence: "work.js:1" }], note: "all good" } },
  { match: "# Headless grading", answer: { items: [{ n: 1, pass: true, evidence: "work.js:1" }, { n: 2, pass: false, evidence: "work is 1" }], note: "half" } },
];

describe("proposal rules", () => {
  it("allows team files only, and never a change to the exam", () => {
    const root = makeProject();
    const cfg = loadConfig(root);
    const conf = read(root, "crew.config.yaml");
    expect(checkProposal(root, cfg, [SKILL, { path: ".crew/roles/worker.md", content: "x" }, { path: "team/lessons.md", content: "x" }])).toEqual([]);
    expect(checkProposal(root, cfg, [{ path: "evals/golden/a.md", content: "x" }, { path: "src/app.js", content: "x" }, { path: ".crew/roles/../../x.md", content: "x" }, { path: ".crew/roles/grader.md", content: "x" }])).toHaveLength(4);
    // A proposal never widens what agents may do without a human.
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("headless:\n", "headless:\n  codex_sandbox: danger-full-access\n") }])[0]).toContain("changes the exam");
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("parallel: 3", "parallel: 2") }])).toEqual([]);
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: conf.replace("max_cost_increase: 0.1", "max_cost_increase: 5") }])[0]).toContain("changes the exam");
    expect(checkProposal(root, cfg, [{ path: "crew.config.yaml", content: `${conf}\nproof: []\n`.replace(/^proof:\n(\s+- .*\n)+/m, "") }])[0]).toMatch(/changes the exam|Cannot parse|proof/);
  });

  it("keeps a change only if the score goes up within the cost limit", () => {
    const s = (score: number, tokens: number) => ({ evals: [], tasks: 2, graded: 2, score, tokens });
    expect(decide(s(5, 1000), s(7, 1050), 0.1)).toMatchObject({ decision: "keep", token_change: 0.05 });
    expect(decide(s(5, 1000), s(7, 1200), 0.1)).toMatchObject({ decision: "drop", reason: expect.stringContaining("+20 %") });
    expect(decide(s(5, 1000), s(5, 500), 0.1).decision).toBe("drop");
    expect(decide(s(5, 1000), { ...s(9, 1000), graded: 1 }, 0.1).reason).toContain("Not comparable");
  });
});

describe("agentcrew propose + tune", { timeout: 180_000 }, () => {
  it("writes one proposal, A/B-tests it on the exam, keeps it and applies it", async () => {
    const root = projectWithExam();
    const cli = fakeClis();
    script([
      { match: "# Weekly tuning proposal", answer: { title: "Add a magic skill", problem: "Item 2 fails: work is 1.", change: "A skill that says work is 2.", expected: "Exam score up.", files: [SKILL] } },
      ...exam,
    ]);
    const cfg = loadConfig(root);
    const p = await propose(root, cfg, { now: new Date("2026-12-07T06:00:00Z") });
    expect(p).toMatchObject({ status: "written", proposal: { id: "2026-12-07-add-a-magic-skill", status: "pending", files: [SKILL] } });
    expect(cli.prompt("claude")).toContain("## Scoreboard");
    expect(cli.prompt("claude")).toContain("## .crew/roles/lead.md");
    expect(read(root, "team/proposals/2026-12-07-add-a-magic-skill.md")).toContain("+Export work = 2.");
    expect(existsSync(join(root, SKILL.path))).toBe(false);

    // One change at a time.
    expect((await propose(root, cfg)).status).toBe("refused");

    const r = await tune(root, cfg, { ...HOOKS, now: new Date("2026-12-07T07:00:00Z") });
    expect(r.ab).toMatchObject({ decision: "keep", baseline: { score: 5 }, proposal: { score: 10 }, token_change: 0 });
    expect(r.applied).toBe(true);
    expect(read(root, SKILL.path)).toBe(SKILL.content);
    expect(existsSync(join(root, ".claude/skills/magic/SKILL.md"))).toBe(true);
    expect(read(root, "team/changelog.md")).toMatch(/tune: Add a magic skill\. The score went up \(5 → 10\).*Revert: delete \.crew\/skills\/magic\/SKILL\.md, then agentcrew sync\./);
    expect(read(root, "team/scoreboard.md")).toContain("| 2026-W50 · tune 2026-12-07-add-a-magic-skill: proposal (keep) | 10/10 (1/1)");
    expect(listProposals(root, cfg)[0]).toMatchObject({ status: "kept", applied: true });
    expect(read(root, "team/proposals/2026-12-07-add-a-magic-skill.md")).toContain("Decision: **keep**");

    // A kept change settles for a week before the next proposal.
    expect((await propose(root, cfg, { now: new Date("2026-12-09T06:00:00Z") })).status).toBe("refused");
  });

  it("drops a proposal that does not raise the score, and changes nothing", async () => {
    const root = projectWithExam();
    fakeClis();
    script(exam);
    const cfg = loadConfig(root);
    const p: Proposal = {
      id: "2026-12-07-reword-worker",
      date: "2026-12-07T06:00:00Z",
      base: "HEAD",
      title: "Reword the worker",
      problem: "p",
      change: "c",
      expected: "e",
      files: [{ path: ".crew/roles/worker.md", content: "You are a careful worker.\n" }],
      before: {},
      proposer: { harness: "claude-code" },
      status: "pending",
    };
    saveProposal(root, cfg, p);
    const worker = read(root, ".crew/roles/worker.md");
    const r = await tune(root, cfg, HOOKS);
    expect(r.ab).toMatchObject({ decision: "drop", reason: expect.stringContaining("did not go up (5 → 5") });
    expect(r.applied).toBe(false);
    expect(read(root, ".crew/roles/worker.md")).toBe(worker);
    expect(listProposals(root, cfg)[0]!.status).toBe("dropped");
  });
});
