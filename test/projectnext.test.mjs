import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { projectStep } from "../scripts/lib/projectnext.mjs";

const phase = (n, depends, blockedBy = "none") =>
  `## Phase ${n}: Name ${n}\n\nGoal: g\nScope: R${n}\nDepends: ${depends}\nBlocked by: ${blockedBy}\nEstimate: 1000\n\nAcceptance:\n- check ${n}\n`;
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
  put("docs/spec.md", "# Spec\n");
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
  assert.deepEqual(step(t, { roadmap, rows: { P1R2: "done" } }), { kind: "plan", phase: 2 });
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
  assert.deepEqual(step(t, { rows: { ...BUILT1, P1R: "auto-merge pending", P3R: "done" } }), { kind: "waiting-merge", ids: ["P1R"] });
});

test("all phases reviewed gives done; a roadmap without phases is an error, not done", (t) => {
  assert.deepEqual(step(t, { rows: { P1R: "changes required", P1R2: "done", P2R: "done", P3R: "done" } }), { kind: "done" });
  assert.throws(() => step(t, { roadmap: [] }), /docs\/roadmap\.md/);
});

test("a task depending on an archived task is picked", (t) => {
  const rows = { P1: "done", P1R: "done", P2: "done" };
  assert.deepEqual(step(t, { rows, archive: { 1: { "001": "done", "002": "done" } } }), { kind: "task", phase: 2, id: "003" });
  // A copy that came back from before its PR merged.
  const stale = { ...rows, "001": "auto-merge pending" };
  assert.deepEqual(step(t, { rows: stale, archive: { 1: { "001": "done", "002": "done" } } }), { kind: "task", phase: 2, id: "003" });
});
