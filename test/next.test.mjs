import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { falseReview, nextTask, phaseTask, progressRows, unknownDeps } from "../scripts/lib/next.mjs";
import { phasePlans } from "../scripts/lib/dashboard.mjs";
import { main } from "../scripts/darkforge.mjs";

const PLAN =
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n" +
  "| 001 | One | none | low |\n| 002 | Two | 001 | low |\n| 003 | Three | - | low |\n| 004 | Four | 002 | low |\n\n## Exit checklist\n";

/** rows: { id: status } for progress.md; P1 plan row is added unless plan === false. */
function project(t, { rows = {}, plan = true, waiting = "", planFile = PLAN } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df next "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "next" } } });
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  if (planFile) fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), planFile);
  const all = plan ? { P1: "done", ...rows } : rows;
  const lines = Object.entries(all).map(([id, s]) => `| ${id} | task/${id}-x | builder | sonnet | ${s} | - |`);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), lines.join("\n") + (lines.length ? "\n" : ""));
  if (waiting) {
    const f = path.join(root, "memory-bank", "activeContext.md");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("## Waiting on owner\n", `## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n${waiting}\n`));
  }
  return root;
}

test("first task in table order", (t) => {
  assert.deepEqual(nextTask(project(t)), { kind: "task", id: "001" });
});

test("dependency not done is skipped over", (t) => {
  assert.deepEqual(nextTask(project(t, { rows: { "001": "done" } })), { kind: "task", id: "002" });
  assert.deepEqual(nextTask(project(t), { skipped: ["001"] }), { kind: "task", id: "003" });
});

test("auto-merge pending is not done", (t) => {
  const root = project(t, { rows: { "001": "auto-merge pending", "003": "done" } });
  assert.deepEqual(nextTask(root), { kind: "waiting-merge", ids: ["001"] });
});

test("the tasks an active run skipped are left out, also while it waits for the usage limit", (t) => {
  const root = project(t);
  for (const [status, id] of [["running", "003"], ["stopping", "003"], ["waiting", "003"], ["stopped", "001"]]) {
    fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ status, skipped: [{ task: "001" }] }));
    assert.equal(nextTask(root).id, id, status);
  }
});

test("skipped task and dependents excluded", (t) => {
  const root = project(t, { rows: { "001": "done", "003": "done" } });
  assert.deepEqual(nextTask(root, { skipped: ["002"] }), { kind: "none", skipped: ["002"] });
});

test("waiting-on-owner row blocks", (t) => {
  const root = project(t, { waiting: "| Q-01 | Which format? | 001 |" });
  assert.deepEqual(nextTask(root), { kind: "task", id: "003" });
});

test("all done gives phase-review", (t) => {
  const root = project(t, { rows: { "001": "done", "002": "done", "003": "done", "004": "done" } });
  assert.deepEqual(nextTask(root), { kind: "phase-review", phase: 1 });
});

test("reviewed phase moves on to plan", (t) => {
  const root = project(t, { rows: { "001": "done", "002": "done", "003": "done", "004": "done", P1R: "done" } });
  assert.deepEqual(nextTask(root), { kind: "plan" });
});

test("no plan gives plan", (t) => {
  assert.deepEqual(nextTask(project(t, { planFile: null })), { kind: "plan" });
  assert.deepEqual(nextTask(project(t, { plan: false })), { kind: "plan" });
});

test("cli prints task 001", async (t) => {
  const root = project(t);
  let out = "";
  const code = await main(["task", "next"], { cwd: root, stdout: (s) => (out += s), stderr: () => {} });
  assert.equal(code, 0);
  assert.equal(out, "task 001\n");
});

test("cli prints waiting-merge and phase-review forms", async (t) => {
  const run = async (root) => {
    let out = "";
    await main(["task", "next"], { cwd: root, stdout: (s) => (out += s), stderr: () => {} });
    return out;
  };
  assert.equal(await run(project(t, { rows: { "001": "auto-merge pending", "003": "done" } })), "waiting-merge 001\n");
  assert.equal(await run(project(t, { rows: { "001": "done", "002": "done", "003": "done", "004": "done" } })), "phase-review P1\n");
});

test("final #5: a second phase review (P1R2) counts as reviewed", (t) => {
  const root = project(t, { rows: { "001": "done", "002": "done", "003": "done", "004": "done", P1R2: "done" } });
  assert.deepEqual(nextTask(root), { kind: "plan" });
});

// A Depends cell holding anything but task ids (darkrec, 2026-12-05: "004, spike S1") used to make the task
// unrunnable without a word.
const ODD_PLAN =
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n" +
  "| 001 | One | none | low |\n| 002 | Two | 001, spike S1 | low |\n| 003 | Three | 002 | low |\n| 004 | Four | spike S2 | low |\n";

test("a dependency that is not a task id is named when nothing can run", (t) => {
  const root = project(t, { rows: { "001": "done" }, planFile: ODD_PLAN });
  assert.deepEqual(nextTask(root), {
    kind: "none",
    skipped: [],
    unknownDeps: [
      { task: "002", deps: ["spike", "S1"], file: "docs/plans/phase-1-core.md" },
      { task: "004", deps: ["spike", "S2"], file: "docs/plans/phase-1-core.md" },
    ],
  });
  assert.deepEqual(unknownDeps(root), nextTask(root).unknownDeps);
});

test("cli: task next names the unknown dependency instead of a bare none", async (t) => {
  const root = project(t, { rows: { "001": "done" }, planFile: ODD_PLAN });
  let out = "";
  await main(["task", "next"], { cwd: root, stdout: (s) => (out += s), stderr: () => {} });
  assert.equal(
    out,
    'none (task 002 depends on "spike", "S1"; task 004 depends on "spike", "S2": not task ids, so these tasks can never run; fix the Depends column of docs/plans/phase-1-core.md)\n',
  );
});

test("known dependencies are not reported: ids of this plan, of another plan, of progress.md; done tasks are left alone", (t) => {
  const plan =
    "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n" +
    "| 001 | One | legacy stuff | low |\n| 002 | Two | 001, 900, P0 | low |\n| 003 | Three | 002 | low |\n";
  const root = project(t, { rows: { "001": "done", P0: "done" }, planFile: plan });
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-2-more.md"), "# Phase 2: More\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n| 900 | Later | none | low |\n");
  assert.deepEqual(unknownDeps(root), []);
  assert.deepEqual(nextTask(root), { kind: "none", skipped: [] });
});

// A phase review that found blocking defects is recorded as "changes required": the phase stays open.
const PLAN_FIX = PLAN.replace("\n\n## Exit checklist", "\n| 005 | Fix defect | none | low |\n\n## Exit checklist");
const ALL4 = { "001": "done", "002": "done", "003": "done", "004": "done" };

test("a failed review leaves the phase open and its fix task is next", (t) => {
  const root = project(t, { planFile: PLAN_FIX, rows: { ...ALL4, P1R: "changes required" } });
  assert.deepEqual(nextTask(root), { kind: "task", id: "005" });
});

test("fix tasks done after a failed review ask for the review again", (t) => {
  const root = project(t, { planFile: PLAN_FIX, rows: { ...ALL4, "005": "done", P1R: "changes required" } });
  assert.deepEqual(nextTask(root), { kind: "phase-review", phase: 1 });
});

test("a failed review followed by a passed one is reviewed", (t) => {
  const root = project(t, { planFile: PLAN_FIX, rows: { ...ALL4, "005": "done", P1R: "changes required", P1R2: "done" } });
  assert.deepEqual(nextTask(root), { kind: "plan" });
});

test("status case and spacing", (t) => {
  const root = project(t, { planFile: PLAN_FIX, rows: { ...ALL4, P1R: "Changes Required  " } });
  assert.deepEqual(nextTask(root), { kind: "task", id: "005" });
});

test("the old wrong record (review done over an open fix task) hides the fix task", (t) => {
  const root = project(t, { planFile: PLAN_FIX, rows: { ...ALL4, P1R: "done" } });
  assert.deepEqual(nextTask(root), { kind: "plan" });
});

test("phaseTask: the next task of one plan, whatever its phase rows say", (t) => {
  const at = (o, opts) => {
    const root = project(t, { plan: false, ...o });
    return phaseTask(root, phasePlans(root)[0], opts);
  };
  assert.deepEqual(at({}), { kind: "task", id: "001" });
  assert.deepEqual(at({}, { skipped: ["001", "003"] }), { kind: "none" });
  assert.deepEqual(at({ rows: { "001": "auto-merge pending", "003": "done" } }), { kind: "waiting-merge", ids: ["001"] });
  assert.deepEqual(at({ rows: ALL4 }), { kind: "all-done" });
});

// ---------- memory-bank/archive ----------

const PROGRESS_HEAD = "| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n";
const archived = (id, status = "done", tokens = 7) => `| ${id} | task/${id}-x | builder | sonnet | ${status} | ${tokens} |\n`;
function archive(root, n, text) {
  fs.mkdirSync(path.join(root, "memory-bank", "archive"), { recursive: true });
  fs.writeFileSync(path.join(root, "memory-bank", "archive", `phase-${n}.md`), text);
}

test("progressRows reads the progress tables of the archive and nothing else in it", (t) => {
  const root = project(t, { rows: { "009": "done" } });
  archive(
    root, 1,
    `# Phase 1\n\n${PROGRESS_HEAD}${archived("001")}\n| ID | Date | Decision | Source |\n|---|---|---|---|\n| D-001 | 2026-12-01 | x | 001 |\n\n` +
      `## Phase 1\n\n- chief: 003 next\n| 003 | a | b | c | done | 1 |\n\n${PROGRESS_HEAD}${archived("002")}`,
  );
  archive(root, 10, `${PROGRESS_HEAD}${archived("010")}`.replace(/\n/g, "\r\n"));
  const rows = progressRows(root);
  assert.deepEqual([...rows.keys()].sort(), ["001", "002", "009", "010", "P1"]);
  assert.deepEqual(rows.get("001"), { status: "done", tokens: "7", model: "sonnet" });
});

test("a row in progress.md wins over the archive, except a pending one over done", (t) => {
  const root = project(t, { rows: { "001": "changes required", "002": "auto-merge pending" } });
  archive(root, 1, PROGRESS_HEAD + archived("001") + archived("002"));
  assert.equal(progressRows(root).get("001").status, "changes required");
  assert.equal(progressRows(root).get("002").status, "done");
});

test("an archived task is a known, done dependency and no open task of its reviewed phase", (t) => {
  const root = project(t, { rows: { P1R: "done", P2: "done" } });
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-2-more.md"), "# Phase 2: More\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n| 005 | Later | 001, 000 | low |\n");
  // 000 is in no plan: only the archive knows it.
  archive(root, 1, PROGRESS_HEAD + ["000", "001", "002", "003", "004"].map((id) => archived(id)).join(""));
  assert.deepEqual(unknownDeps(root), []);
  assert.equal(falseReview(root, "P1R"), null);
  assert.deepEqual(nextTask(root), { kind: "task", id: "005" });
});
