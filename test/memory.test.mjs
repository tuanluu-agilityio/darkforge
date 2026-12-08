import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { lintMemory } from "../scripts/lib/memory.mjs";
import { main } from "../scripts/darkforge.mjs";

const GOOD = "# Active\n\n## Where we are\nx\n\n## Next\ny\n\n## Waiting on owner\n- Q-12 something\n\n## Other\nz\n";

function project({ active = GOOD, decisions, progress, task } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge memory "));
  fs.mkdirSync(path.join(dir, ".darkforge"));
  fs.writeFileSync(path.join(dir, ".darkforge", "config.json"), JSON.stringify({ schemaVersion: 1 }));
  if (task) fs.writeFileSync(path.join(dir, ".darkforge", "state.json"), JSON.stringify({ task, phase: null }));
  const mb = path.join(dir, "memory-bank");
  fs.mkdirSync(mb);
  if (active !== null) fs.writeFileSync(path.join(mb, "activeContext.md"), active);
  if (decisions !== undefined) fs.writeFileSync(path.join(mb, "decisions.md"), decisions);
  if (progress !== undefined) fs.writeFileSync(path.join(mb, "progress.md"), progress);
  return dir;
}

test("clean fixture passes", () => {
  const dir = project({ decisions: "D-1 about Q-120\n", progress: "| 10 | done |\n", task: "10" });
  assert.deepEqual(lintMemory(dir), { ok: true, problems: [] });
});

test("rule 1: missing activeContext", () => {
  const r = lintMemory(project({ active: null }));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /memory-bank\/activeContext\.md: .*missing/);
});

test("rule 1: line count boundary (60 ok, 61 fails, trailing newline not counted)", () => {
  const head = "## Where we are\n## Next\n## Waiting on owner\n";
  const fill = (n) => Array.from({ length: n - 3 }, () => "l").join("\n");
  assert.equal(lintMemory(project({ active: head + fill(60) + "\n" })).ok, true);
  const r = lintMemory(project({ active: head + fill(61) + "\n" }));
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, ["memory-bank/activeContext.md: 61 lines (max 60)"]);
});

test("rule 2: missing headings", () => {
  const r = lintMemory(project({ active: "## Where we are   \n## Next\n" }));
  assert.equal(r.ok, false);
  assert.equal(r.problems.length, 1);
  assert.match(r.problems[0], /activeContext\.md.*## Waiting on owner/);
  assert.equal(lintMemory(project({ active: "  ## Next\n## Where we are\n## Waiting on owner\n" })).problems.length, 1);
});

test("rule 3: stale question id", () => {
  const dir = project({ decisions: "Answered Q-12: yes\n" });
  const r = lintMemory(dir);
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /activeContext\.md.*Q-12.*decisions\.md/);
});

test("rule 3: whole word only, section bounded, missing decisions passes", () => {
  assert.equal(lintMemory(project({ decisions: "Q-123 and XQ-12 and Q-12x\n" })).ok, true);
  const outside = "## Where we are\nQ-12\n## Next\n## Waiting on owner\n- none\n";
  assert.equal(lintMemory(project({ active: outside, decisions: "Q-12\n" })).ok, true);
  assert.equal(lintMemory(project({})).ok, true);
});

test("rule 4: task row required, prefix is exact", () => {
  let r = lintMemory(project({ task: "10", progress: "| 101 | x |\n" }));
  assert.equal(r.ok, false);
  assert.match(r.problems[0], /progress\.md.*10/);
  assert.equal(lintMemory(project({ task: "10", progress: "  | 10\n" })).ok, true);
  assert.equal(lintMemory(project({ task: "10", progress: "| 10| x\n" })).ok, true);
  r = lintMemory(project({ task: "10" }));
  assert.match(r.problems[0], /progress\.md.*missing/);
  assert.equal(lintMemory(project({})).ok, true);
});

test("rule 5: a Depends cell of an open task may hold only task ids", () => {
  const plan = (deps) =>
    `# Phase 1: Core

## Tasks

| Task | Title | Depends | Risk |
|---|---|---|---|
| 001 | One | none | low |
| 002 | Two | ${deps} | low |
`;
  const withPlan = (deps, progress) => {
    const dir = project({ progress });
    fs.mkdirSync(path.join(dir, "docs", "plans"), { recursive: true });
    fs.writeFileSync(path.join(dir, "docs", "plans", "phase-1-core.md"), plan(deps));
    return dir;
  };
  const r = lintMemory(withPlan("001, spike S1"));
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    'docs/plans/phase-1-core.md: task 002 depends on "spike", "S1", which are not task ids; the Depends column takes task ids or "none" (rule 5)',
  ]);
  assert.equal(lintMemory(withPlan("001")).ok, true);
  assert.equal(lintMemory(withPlan("-")).ok, true);
  // A task already done is history: its cell no longer blocks anything.
  assert.equal(lintMemory(withPlan("001, spike S1", "| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n| 002 | task/002-x | builder | sonnet | done | - |\n")).ok, true);
});

// Rule 6: the record the phase-review skill used to write (a review "done" while a fix task is open).
const HEAD6 = "| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n";
const row = (id, status) => `| ${id} | task/${id}-x | builder | sonnet | ${status} | - |\n`;
const PLAN6 = "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n| 001 | One | none | low |\n| 002 | Two | 001 | low |\n";
function planned(progress) {
  const dir = project({ progress: HEAD6 + progress });
  fs.mkdirSync(path.join(dir, "docs", "plans"), { recursive: true });
  fs.writeFileSync(path.join(dir, "docs", "plans", "phase-1-core.md"), PLAN6);
  return dir;
}

test("rule 6: a done review over an open task is refused", () => {
  const r = lintMemory(planned(row("P1", "done") + row("001", "done") + row("P1R", "done")));
  assert.equal(r.ok, false);
  assert.deepEqual(r.problems, [
    'docs/plans/phase-1-core.md: phase 1 has open tasks (002) but review P1R is recorded as done; record a review that found blocking defects as "changes required" in memory-bank/progress.md, or mark the tasks done if they are (rule 6)',
  ]);
});

test("rule 6 does not fire: all tasks done, failed review, or no review row", () => {
  for (const progress of [
    row("P1", "done") + row("001", "done") + row("002", "done") + row("P1R", "done"),
    row("P1", "done") + row("001", "done") + row("P1R", "changes required"),
    row("P1", "done") + row("001", "done"),
  ]) {
    assert.deepEqual(lintMemory(planned(progress)).problems, []);
  }
});

test("CLI: memory lint", async () => {
  const run = async (dir, args = ["lint"]) => {
    let out = "", err = "";
    const code = await main(["memory", ...args], { cwd: dir, stdout: (s) => (out += s), stderr: (s) => (err += s) });
    return { code, out, err };
  };
  let r = await run(project());
  assert.deepEqual([r.code, r.out], [0, "memory: ok\n"]);
  r = await run(project({ decisions: "Q-12\n" }));
  assert.equal(r.code, 1);
  assert.match(r.out, /Q-12/);
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge memory "));
  r = await run(bare);
  assert.equal(r.code, 1);
  assert.match(r.err, /darkforge/);
  assert.equal((await run(bare, ["bogus"])).code, 1);
});
