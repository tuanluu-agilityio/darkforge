import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { projectStep, waitingPhases } from "../scripts/lib/projectnext.mjs";

const phase = (n, depends, blockedBy = "none") =>
  `## Phase ${n}: Name ${n}\n\nGoal: g\nScope: R${n}\nDepends: ${depends}\nBlocked by: ${blockedBy}\nEstimate: 1000\n\nAcceptance:\n- check ${n}\n`;
const SPEC = `# Spec\n\n## Requirements\n\n| ID | Requirement | Auto checks | Manual checks |\n|---|---|---|---|\n${[1, 2, 3].map((n) => `| R${n} | r | check ${n} | - |\n`).join("")}`;
const ROADMAP = [phase(1, "none"), phase(2, "1"), phase(3, "none")];
const PLANS = { 1: ["001 none", "002 001"], 2: ["003 001"], 3: ["004 none"] };
const PROGRESS = "| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n";
const row = ([id, status]) => `| ${id} | task/${id}-x | builder | sonnet | ${status} | 10 |\n`;

/** rows: progress.md { id: status }; plans: { phase: ["id depends"] }; questions: rows of "Waiting on owner". */
function project(t, { rows = {}, plans = PLANS, roadmap = ROADMAP, questions = [], notes = "", archive = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df projectnext "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "pn" } } });
  const put = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  };
  put("docs/spec.md", SPEC);
  put("docs/roadmap.md", `# Roadmap: pn\n\n${roadmap.join("\n")}`);
  for (const [n, tasks] of Object.entries(plans)) {
    const table = tasks.map((x) => x.split(" ")).map(([id, deps]) => `| ${id} | T | ${deps} | low |\n`).join("");
    put(`docs/plans/phase-${n}-x.md`, `# Phase ${n}: x\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n${table}`);
  }
  put("memory-bank/progress.md", PROGRESS + Object.entries(rows).map(row).join(""));
  for (const [n, done] of Object.entries(archive)) put(`memory-bank/archive/phase-${n}.md`, `# Phase ${n}\n\n${PROGRESS}${Object.entries(done).map(row).join("")}`);
  const table = questions.length ? `| ID | Question | Blocks |\n|---|---|---|\n${questions.join("\n")}\n` : "";
  put("memory-bank/activeContext.md", `# Active\n\n## Where we are\n\nx\n\n## Next\n\ny\n\n## Waiting on owner\n\n${notes}${table}`);
  return root;
}
const step = (t, o, opts) => projectStep(project(t, o), opts);
const ALL = { P1: "done", "001": "done", "002": "done", P2: "done", "003": "done", P3: "done", "004": "done", P1R: "done", P2R: "done", P3R: "done" };
const BUILT1 = { P1: "done", "001": "done", "002": "done" };

test("nothing planned: plan the first phase", (t) => {
  assert.deepEqual(step(t, { plans: {} }), { kind: "plan", phase: 1 });
  // A plan file whose P1 row is not done is not approved yet; a P1 row without tasks is no plan.
  assert.deepEqual(step(t), { kind: "plan", phase: 1 });
  assert.deepEqual(step(t, { plans: { 1: [] }, rows: { P1: "done" } }), { kind: "plan", phase: 1 });
});

test("a planned phase gives its tasks, then its review", (t) => {
  assert.deepEqual(step(t, { rows: { P1: "done" } }), { kind: "task", phase: 1, id: "001" });
  assert.deepEqual(step(t, { rows: { P1: "done", "001": "done" } }), { kind: "task", phase: 1, id: "002" });
  assert.deepEqual(step(t, { rows: BUILT1 }), { kind: "review", phase: 1, id: "P1R" });
});

test("after a failed review: the fix task, then the next review number", (t) => {
  const plans = { ...PLANS, 1: [...PLANS[1], "005 none"] };
  const rows = { ...BUILT1, P1R: "changes required" };
  assert.deepEqual(step(t, { plans, rows }), { kind: "task", phase: 1, id: "005" });
  assert.deepEqual(step(t, { plans, rows: { ...rows, "005": "done" } }), { kind: "review", phase: 1, id: "P1R2" });
  assert.deepEqual(step(t, { rows: { ...rows, P1R2: "changes required" } }), { kind: "review", phase: 1, id: "P1R3" });
});

test("order is the file's, not the number's; Depends must be reviewed", (t) => {
  const roadmap = [phase(2, "1"), phase(3, "none"), phase(1, "none")];
  assert.deepEqual(step(t, { roadmap }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { roadmap, rows: { ...BUILT1, P1R2: "done", P3R: "done", "004": "done" } }), { kind: "plan", phase: 2 });
});

test("a phase whose open tasks are blocked or set aside gives way to an independent one", (t) => {
  assert.deepEqual(step(t, { rows: { P1: "done" }, questions: ["| Q-01 | Key? | 001 |"] }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { rows: { P1: "done" } }, { skipped: ["001"] }), { kind: "plan", phase: 3 });
});

test("Blocked by: an open question skips the phase, an answered one does not", (t) => {
  const roadmap = [phase(1, "none", "Q-02"), phase(2, "1"), phase(3, "none")];
  assert.deepEqual(step(t, { roadmap, questions: ["| Q-02 | Which? | - |"] }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { roadmap, notes: "- Q-02: which?\n" }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { roadmap, questions: ["| Q-01 | Other? | - |"] }), { kind: "plan", phase: 1 });
});

test("P<N> in the Blocks column skips the phase, in the question's text it does not", (t) => {
  assert.deepEqual(step(t, { rows: BUILT1, questions: ["| Q-01 | Go on? | P1 |"] }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { questions: ["| Q-01 | Go on? | P2, P1 |"] }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { questions: ["| Q-01 | Is P1 fine? | P10 |"] }), { kind: "plan", phase: 1 });
});

test("everything blocked gives none with the open questions", (t) => {
  const questions = ["| Q-01 | Key? | 001 |", "| Q-03 | Go on? | P3 |"];
  assert.deepEqual(step(t, { rows: { P1: "done" }, questions }), { kind: "none", waiting: ["Q-01", "Q-03"] });
});

test("waiting-merge only when nothing else can run; a pending plan or review is not started again", (t) => {
  const rows = { P1: "done", "001": "auto-merge pending" };
  assert.deepEqual(step(t, { rows }), { kind: "plan", phase: 3 });
  assert.deepEqual(step(t, { rows: { ...rows, P3: "auto-merge pending" } }), { kind: "waiting-merge", ids: ["001", "P3"] });
  assert.deepEqual(step(t, { rows: { ...BUILT1, P1R: "auto-merge pending", "004": "done", P3R: "done" } }), { kind: "waiting-merge", ids: ["P1R"] });
});

test("all phases reviewed gives done; a roadmap without phases is an error, not done", (t) => {
  assert.deepEqual(step(t, { rows: { ...ALL, P1R: "changes required", P1R2: "done" } }), { kind: "done" });
  assert.throws(() => step(t, { roadmap: [] }), /docs\/roadmap\.md/);
});

test("a task depending on an archived task is picked", (t) => {
  const rows = { P1: "done", P1R: "done", P2: "done" };
  assert.deepEqual(step(t, { rows, archive: { 1: { "001": "done", "002": "done" } } }), { kind: "task", phase: 2, id: "003" });
  // A copy that came back from before its PR merged.
  const stale = { ...rows, "001": "auto-merge pending" };
  assert.deepEqual(step(t, { rows: stale, archive: { 1: { "001": "done", "002": "done" } } }), { kind: "task", phase: 2, id: "003" });
});

test("a roadmap that cannot be read in full is an error, never a step or done", (t) => {
  const p2 = (depends) => [phase(2, "1").replace("Depends: 1\n", depends), phase(1, "none"), phase(3, "none")];
  for (const depends of ["Depends: 1 and 3\n", "Depends: 1 (core)\n", "Depends: 1\nDepends: none\n", ""]) {
    assert.throws(() => step(t, { roadmap: p2(depends) }), /docs\/roadmap\.md: phase 2 /, depends);
  }
  const roadmap = [phase(1, "none"), phase(2, "1").replace("## Phase 2: ", "## Phase 2 - "), phase(3, "none")];
  assert.throws(() => step(t, { roadmap, rows: ALL }), /requirement R2 is in no phase/);
});

test("a question or a skip on a plan or review id blocks the phase", (t) => {
  for (const id of ["P1", "P1R", "P1R2"]) {
    assert.deepEqual(step(t, { rows: BUILT1, questions: [`| Q-01 | Go on? | ${id} |`] }), { kind: "plan", phase: 3 }, id);
    assert.deepEqual(step(t, { rows: BUILT1 }, { skipped: [id] }), { kind: "plan", phase: 3 }, id);
  }
  assert.deepEqual(step(t, { rows: BUILT1 }, { skipped: ["P10R", "P10"] }), { kind: "review", phase: 1, id: "P1R" });
});

test("a follow-up task of a reviewed phase is offered in file order; the phase stays reviewed", (t) => {
  const plans = { ...PLANS, 1: [...PLANS[1], "005 001"] };
  const archive = { 1: { "001": "done", "002": "done" } };
  const rows = { P1: "done", P1R: "done" };
  assert.deepEqual(step(t, { plans, rows, archive }), { kind: "task", phase: 1, id: "005" });
  // Set aside: phase 2, which depends on phase 1, goes on.
  assert.deepEqual(step(t, { plans, rows, archive }, { skipped: ["005"] }), { kind: "plan", phase: 2 });
  assert.deepEqual(step(t, { plans, rows: { ...rows, "005": "done" }, archive }), { kind: "plan", phase: 2 });
});

test("done needs every task of the reviewed phases", (t) => {
  const plans = { ...PLANS, 1: [...PLANS[1], "005 001"] };
  assert.deepEqual(step(t, { plans, rows: ALL }), { kind: "task", phase: 1, id: "005" });
  assert.deepEqual(step(t, { plans, rows: ALL, questions: ["| Q-01 | Key? | 005 |"] }), { kind: "none", waiting: ["Q-01"] });
  assert.deepEqual(step(t, { plans, rows: { ...ALL, "005": "auto-merge pending" } }), { kind: "waiting-merge", ids: ["005"] });
  assert.deepEqual(step(t, { plans, rows: { ...ALL, "005": "done" } }), { kind: "done" });
  // A phase built before the project is not in the roadmap: its open rows are left alone.
  assert.deepEqual(step(t, { plans: { ...PLANS, 9: ["900 none"] }, rows: { ...ALL, P9: "done", P9R: "done" } }), { kind: "done" });
});

test("none names the dependencies that are not task ids", (t) => {
  const plans = { ...PLANS, 1: ["001 S1"] };
  assert.deepEqual(step(t, { plans, rows: { ...ALL, "001": "-", P1R: "changes required" } }), {
    kind: "none", waiting: [], unknownDeps: [{ task: "001", deps: ["S1"], file: "docs/plans/phase-1-x.md" }],
  });
});

test("waitingPhases: the phases that open questions name in Blocks, by plan or review id", (t) => {
  const root = project(t, { questions: ["| Q-01 | P3 is in the text | P1, 004 |", "| Q-02 | a | b | P2R2 |", "| Q-03 | x | 001 |"] });
  assert.deepEqual(waitingPhases(root), [{ n: 1, id: "Q-01" }, { n: 2, id: "Q-02" }]);
});
