import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { lintMemory } from "../scripts/lib/memory.mjs";
import {
  addAutoDecision, addQuestion, answerQuestion, appendBacklog, appendDecisions, ensureQuestions, openQuestions, recordTaskDone, setDecisionVerdict,
} from "../scripts/lib/runmemory.mjs";

const PLAN = "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n| 001 | One | none | low |\n| 002 | Two | 001 | low |\n";
const NOW = new Date("2026-12-01T10:00:00Z");

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df runmem "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "rm" } } });
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), PLAN);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), "| P1 | task/P1-plan | orchestrator | - | done | - |\n");
  return root;
}
const mb = (root, f) => fs.readFileSync(path.join(root, "memory-bank", f), "utf8");

test("recordTaskDone row matches next-task format and sets Next", (t) => {
  const root = project(t);
  recordTaskDone(root, { id: "001", branch: "task/001-one", agent: "builder", models: "sonnet", status: "done", where: "Task 001 merged: sum works." });
  assert.ok(mb(root, "progress.md").includes("| 001 | task/001-one | builder | sonnet | done | - |\n"));
  const a = mb(root, "activeContext.md");
  assert.match(a, /## Where we are\n\nTask 001 merged: sum works\.\n/);
  assert.match(a, /## Next\n\ntask 002\n/);
  assert.equal(lintMemory(root).ok, true, lintMemory(root).problems.join("\n"));
});

test("recordTaskDone replaces an existing row and passes skipped to Next", (t) => {
  const root = project(t);
  recordTaskDone(root, { id: "001", branch: "task/001-one", agent: "builder", models: "sonnet", status: "auto-merge pending", where: "x" });
  recordTaskDone(root, { id: "001", branch: "task/001-one", agent: "builder", models: "sonnet, opus", status: "done", where: "y", skipped: ["002"] });
  const rows = mb(root, "progress.md").split("\n").filter((l) => l.startsWith("| 001 "));
  assert.deepEqual(rows, ["| 001 | task/001-one | builder | sonnet, opus | done | - |"]);
  assert.match(mb(root, "activeContext.md"), /## Next\n\nnone\n/);
});

test("addQuestion numbers Q-03 after Q-01,Q-02", (t) => {
  const root = project(t);
  assert.equal(addQuestion(root, { text: "Format?", blocks: "001", condition: "owner picks CSV or JSON" }, NOW), "Q-01");
  assert.equal(addQuestion(root, { text: "Name?", blocks: "002", condition: "a name" }, NOW), "Q-02");
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-11-30 | Answer to Q-05: x | owner |\n");
  assert.equal(addQuestion(root, { text: "Port?", blocks: "002", condition: "a port" }, NOW), "Q-06");
  const a = mb(root, "activeContext.md");
  assert.match(a, /\| ID \| Question \| Blocks \|\n\|---\|---\|---\|\n\| Q-01 \| Format\?; continue when: owner picks CSV or JSON \| 001 \|/);
  assert.doesNotMatch(a, /^None\.$/m);
  assert.deepEqual(openQuestions(root).map((q) => q.id), ["Q-01", "Q-02", "Q-06"]);
  assert.equal(lintMemory(root).ok, true, lintMemory(root).problems.join("\n"));
});

test("answerQuestion removes the row and lint passes", (t) => {
  const root = project(t);
  addQuestion(root, { text: "Format?", blocks: "001", condition: "pick" }, NOW);
  const d = answerQuestion(root, "Q-01", "CSV, comma separated", NOW);
  assert.equal(d, "D-001");
  assert.doesNotMatch(mb(root, "activeContext.md"), /\| Q-01 \|/);
  assert.ok(mb(root, "decisions.md").includes("| D-001 | 2026-12-01 | Answer to Q-01: CSV, comma separated | owner |"));
  assert.equal(lintMemory(root).ok, true, lintMemory(root).problems.join("\n"));
  assert.throws(() => answerQuestion(root, "Q-09", "x", NOW), /Q-09 is not open/);
});

test("addAutoDecision and setDecisionVerdict", (t) => {
  const root = project(t);
  const id = addAutoDecision(root, { task: "002", choice: "message 'value required'", reason: "matches validators", alternatives: "'missing'", assumptions: "English" }, NOW);
  assert.equal(id, "D-001");
  assert.match(mb(root, "decisions.md"), /\| D-001 \| 2026-12-01 \| \(auto, pending owner\) message 'value required'\. Reason: matches validators\. Alternatives: 'missing'\. Assumptions: English \| 002 \|/);
  setDecisionVerdict(root, "D-001", "reject", "use 'missing value' | please");
  assert.match(mb(root, "decisions.md"), /\(auto, rejected: use 'missing value' \/ please\) message/);
  const id2 = addAutoDecision(root, { task: "002", choice: "B", reason: "r", alternatives: "-", assumptions: "-" }, NOW);
  setDecisionVerdict(root, id2, "approve");
  assert.match(mb(root, "decisions.md"), /\| D-002 \| 2026-12-01 \| \(auto, confirmed\) B/);
  assert.throws(() => setDecisionVerdict(root, "D-009", "approve"), /D-009 is not a pending automatic decision/);
});

test("pipes in text never break the table", (t) => {
  const root = project(t);
  appendDecisions(root, "001", ["a | b"], NOW);
  assert.ok(mb(root, "decisions.md").includes("| D-001 | 2026-12-01 | a / b | 001 |"));
});

test("appendBacklog adds list lines", (t) => {
  const root = project(t);
  appendBacklog(root, ["src/a.ts:3 trailing space (should-fix, 001)"]);
  assert.match(mb(root, "backlog.md"), /\n- src\/a\.ts:3 trailing space \(should-fix, 001\)\n$/);
});

test("activeContext stays under 60 lines", (t) => {
  const root = project(t);
  for (let i = 0; i < 30; i++) addQuestion(root, { text: `q${i}`, blocks: "001", condition: "c" }, NOW);
  recordTaskDone(root, { id: "001", branch: "b", agent: "builder", models: "m", status: "done", where: "w" });
  const lines = mb(root, "activeContext.md").replace(/\n$/, "").split("\n").length;
  assert.ok(lines <= 60, `${lines} lines`);
});

test("recordTaskDone keeps the run's open questions on the branch it writes", (t) => {
  const root = project(t);
  recordTaskDone(root, {
    id: "001", branch: "b", agent: "builder", models: "m", status: "done", where: "w",
    questions: [{ id: "Q-04", text: "Format?; continue when: pick", blocks: "002" }],
  });
  assert.match(mb(root, "activeContext.md"), /\| Q-04 \| Format\?; continue when: pick \| 002 \|/);
});

const DECISIONS_HEAD = "| ID | Date | Decision | Source |\n|---|---|---|---|\n";
function archive(root, text) {
  fs.mkdirSync(path.join(root, "memory-bank", "archive"), { recursive: true });
  fs.writeFileSync(path.join(root, "memory-bank", "archive", "phase-1.md"), text);
}

test("new Q and D numbers count the archive", (t) => {
  const root = project(t);
  archive(root, `# Phase 1\n\n${DECISIONS_HEAD}| D-014 | 2026-12-01 | Answer to Q-07: x | 001 |\n`);
  assert.equal(addQuestion(root, { text: "Port?", blocks: "002", condition: "a port" }, NOW), "Q-08");
  assert.equal(answerQuestion(root, "Q-08", "80", NOW), "D-015");
  assert.deepEqual(appendDecisions(root, "002", ["a", "b"], NOW), ["D-016", "D-017"]);
});

test("a question answered in an archived decision is answered; one a chief log names is not", (t) => {
  const root = project(t);
  for (const x of ["A?", "B?"]) addQuestion(root, { text: x, blocks: "002", condition: "c" }, NOW);
  archive(root, `# Phase 1\n\n${DECISIONS_HEAD}| D-001 | 2026-12-01 | As Q-01 says: x | 001 |\n\n## Phase 1\n\n- Q-02 waits on the owner\n`);
  assert.match(lintMemory(root).problems.join("\n"), /Q-01 .*memory-bank\/archive/);
  ensureQuestions(root);
  assert.deepEqual(openQuestions(root).map((q) => q.id), ["Q-02"]);
  assert.equal(lintMemory(root).ok, true, lintMemory(root).problems.join("\n"));
});

test("an automatic decision that mentions a question does not answer it, in decisions.md or archived", (t) => {
  const root = project(t);
  for (const x of ["A?", "B?", "C?"]) addQuestion(root, { text: x, blocks: "002", condition: "c" }, NOW);
  for (const choice of ["not Q-01", "Q-01 aside", "Q-01 later"]) addAutoDecision(root, { task: "P1", choice, reason: "r", alternatives: "-", assumptions: "-" }, NOW);
  setDecisionVerdict(root, "D-002", "approve");
  setDecisionVerdict(root, "D-003", "reject", "see Q-01");
  archive(root, `# Phase 1\n\n${DECISIONS_HEAD}| D-010 | 2026-12-01 | (auto, confirmed) Q-02 aside | 001 |\n`);
  assert.deepEqual(lintMemory(root).problems, []);
  ensureQuestions(root);
  assert.deepEqual(openQuestions(root).map((q) => q.id), ["Q-01", "Q-02", "Q-03"]);
  // A row written by hand closes one as before.
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-011 | 2026-12-01 | As Q-03 asks: x | 001 |\n");
  assert.match(lintMemory(root).problems.join("\n"), /Q-03 .*decisions\.md/);
  ensureQuestions(root);
  assert.deepEqual(openQuestions(root).map((q) => q.id), ["Q-01", "Q-02"]);
});
