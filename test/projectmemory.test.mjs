import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { lintMemory } from "../scripts/lib/memory.mjs";
import { progressRows } from "../scripts/lib/next.mjs";
import { addAutoDecision, addQuestion, answerQuestion, sectionLines } from "../scripts/lib/runmemory.mjs";
import { appendChiefLog, archivePhase, recordStep, tickChecklist, writeHandoff } from "../scripts/lib/projectmemory.mjs";

const NOW = new Date("2026-12-08T10:00:00Z");
const plan = (n, ids) =>
  `# Phase ${n}: P${n}\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n${ids.map((i) => `| ${i} | T${i} | none | low |`).join("\n")}\n\n## Exit checklist\n\n- [ ] All tasks merged\n- [ ] Quality gate passes\n- [ ] Memory bank updated\n- [ ] Owner has seen the demo\n`;

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df projmem "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "pm" } } });
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), plan(1, ["001", "002", "003"]));
  return root;
}
const mbPath = (root, f) => path.join(root, "memory-bank", f);
const mb = (root, f) => fs.readFileSync(mbPath(root, f), "utf8");
const lines = (s) => s.replace(/\n$/, "").split("\n");
const reviewed = (root, ns) => fs.appendFileSync(mbPath(root, "progress.md"), ns.map((n) => `| P${n}R | task/P${n}R | reviewer | opus | done | - |
`).join(""));
const ok = (root) => assert.equal(lintMemory(root).ok, true, lintMemory(root).problems.join("\n"));

test("recordStep adds a row, replaces it by id (keeping tokens) and sets Where we are", (t) => {
  const root = project(t);
  recordStep(root, { id: "P1", branch: "task/P1-plan", agent: "manager", model: "opus", status: "done", where: "Phase 1 planned." });
  fs.writeFileSync(mbPath(root, "progress.md"), mb(root, "progress.md").replace("| P1 | task/P1-plan | manager | opus | done | - |", "| P1 | task/P1-plan | manager | opus | done | 1200 |"));
  recordStep(root, { id: "P1", branch: "task/P1-plan", agent: "manager", model: "opus, sonnet", status: "done", where: "Plan | checked." });
  const rows = mb(root, "progress.md").split("\n").filter((l) => l.startsWith("| P1 "));
  assert.deepEqual(rows, ["| P1 | task/P1-plan | manager | opus, sonnet | done | 1200 |"]);
  assert.match(mb(root, "activeContext.md"), /## Where we are\n\nPlan \/ checked\.\n/);
  assert.equal(progressRows(root).get("P1").status, "done");
  ok(root);
});

test("recordStep creates missing progress.md and keeps CRLF", (t) => {
  const root = project(t);
  fs.rmSync(mbPath(root, "progress.md"));
  recordStep(root, { id: "P1", branch: "b", agent: "a", model: "m", status: "done", where: "w" });
  assert.equal(progressRows(root).get("P1").status, "done");
  const p = mbPath(root, "progress.md");
  fs.writeFileSync(p, fs.readFileSync(p, "utf8").replace(/\n/g, "\r\n"));
  recordStep(root, { id: "P2", branch: "b", agent: "a", model: "m", status: "done", where: "w" });
  const text = fs.readFileSync(p, "utf8");
  assert.ok(!/[^\r]\n/.test(text), "every line ending is CRLF");
  assert.ok(text.includes("| P2 |"));
});

test("appendChiefLog creates chief.md and adds under the phase heading", (t) => {
  const root = project(t);
  fs.rmSync(mbPath(root, "chief.md"), { force: true });
  appendChiefLog(root, 1, ["- start", "### sneaky heading"]);
  appendChiefLog(root, 2, ["- two"]);
  appendChiefLog(root, 1, ["- more"]);
  assert.equal(mb(root, "chief.md"), "# Chief log\n\n## Phase 1\n\n- start\nsneaky heading\n- more\n\n## Phase 2\n\n- two\n");
  ok(root);
});

test("appendChiefLog keeps chief.md within 80 lines and moves the oldest entries to the archive", (t) => {
  const root = project(t);
  appendChiefLog(root, 1, Array.from({ length: 30 }, (_, i) => `- p1 e${i}`));
  appendChiefLog(root, 2, Array.from({ length: 60 }, (_, i) => `- p2 e${i}`));
  const text = mb(root, "chief.md");
  assert.ok(lines(text).length <= 80, `${lines(text).length} lines`);
  assert.equal(lines(text)[0], "# Chief log");
  assert.ok(text.includes("- p2 e59") && !text.includes("- p1 e0\n"));
  const arch = mb(root, "archive/phase-2.md");
  assert.match(arch, /### Phase 1\n\n- p1 e0\n- p1 e1\n/);
  const all = `${arch}\n${text}`.split("\n").filter((l) => /^- p\d e\d+$/.test(l));
  assert.equal(all.length, 90, "nothing lost");
  assert.equal(new Set(all).size, 90, "nothing twice");
  ok(root);
});

test("appendChiefLog: a single phase over the bound loses its oldest entries to the archive", (t) => {
  const root = project(t);
  appendChiefLog(root, 3, Array.from({ length: 100 }, (_, i) => `- e${i}`));
  const text = mb(root, "chief.md");
  assert.ok(lines(text).length <= 80);
  assert.ok(text.startsWith("# Chief log\n\n## Phase 3\n\n"));
  assert.ok(text.includes("- e99") && !text.includes("- e0\n"));
  const moved = mb(root, "archive/phase-3.md").split("\n").filter((l) => /^- e\d+$/.test(l));
  assert.equal(moved[0], "- e0");
  assert.equal(moved.length + text.split("\n").filter((l) => /^- e\d+$/.test(l)).length, 100);
  ok(root);
});

test("writeHandoff replaces its section, strips heading marks and keeps 40 lines", (t) => {
  const root = project(t);
  fs.appendFileSync(mbPath(root, "systemPatterns.md"), "\n## Other\n\nkeep me\n");
  writeHandoff(root, 1, "old\nold");
  const long = Array.from({ length: 60 }, (_, i) => (i % 5 === 0 ? `## Heading ${i}` : `line ${i}`)).join("\n");
  writeHandoff(root, 1, long);
  const text = mb(root, "systemPatterns.md");
  assert.equal(text.match(/^## After phase 1$/gm).length, 1);
  assert.ok(!text.includes("old\n"));
  const sec = sectionLines(text, "## After phase 1");
  assert.ok(sec.length + 1 <= 40, `${sec.length + 1} lines`);
  assert.ok(sec.every((l) => !/^#/.test(l)));
  assert.ok(sec.includes("Heading 0") && sec.includes("line 1") && !sec.includes("line 59"));
  assert.ok(text.includes("## Other\n\nkeep me\n\n## After phase 1\n"));
  writeHandoff(root, 2, "short\n\n\nend");
  assert.match(mb(root, "systemPatterns.md"), /## After phase 2\n\nshort\n\nend\n/);
  ok(root);
});

test("writeHandoff creates a missing systemPatterns.md", (t) => {
  const root = project(t);
  fs.rmSync(mbPath(root, "systemPatterns.md"));
  writeHandoff(root, 1, "text");
  assert.equal(mb(root, "systemPatterns.md"), "## After phase 1\n\ntext\n");
});

function archiveProject(t) {
  const root = project(t);
  fs.appendFileSync(
    mbPath(root, "progress.md"),
    [
      "| P1 | task/P1-plan | manager | opus | done | - |",
      "| 001 | task/001-a | builder | sonnet | done | - |",
      "| 002 | task/002-b | builder | sonnet | done | - |",
      "| 003 | task/003-c | builder | sonnet | auto-merge pending | - |",
      "| P1R | task/P1R-review | reviewer | opus | done | - |",
      "",
    ].join("\n"),
  );
  addQuestion(root, { text: "Fmt?", blocks: "003", condition: "pick" }, NOW);
  answerQuestion(root, "Q-01", "CSV", NOW);
  const d = mbPath(root, "decisions.md");
  fs.appendFileSync(d, "| D-002 | 2026-12-02 | chose A | 001 |\n| D-003 | 2026-12-02 | phase wide | P1 |\n| D-004 | 2026-12-03 | other phase | 009 |\n");
  addAutoDecision(root, { task: "002", choice: "B", reason: "r", alternatives: "a", assumptions: "s" }, NOW);
  return root;
}

test("archivePhase moves done rows and decisions, keeps the rest, and progressRows and ids still work", (t) => {
  const root = archiveProject(t);
  const before = progressRows(root);
  archivePhase(root, 1);
  const prog = mb(root, "progress.md");
  assert.ok(prog.includes("| P1 |") && prog.includes("| P1R |") && prog.includes("| 003 |"));
  assert.ok(!prog.includes("| 001 |") && !prog.includes("| 002 |"));
  const dec = mb(root, "decisions.md");
  assert.ok(dec.includes("| D-001 |") && dec.includes("| D-004 |"), "owner answer and other phase stay");
  assert.ok(dec.includes("(auto, pending owner)"), "pending auto decision stays");
  assert.ok(!dec.includes("| D-002 |") && !dec.includes("| D-003 |"));
  const arch = mb(root, "archive/phase-1.md");
  assert.match(arch, /## Progress\n\n\| Task \| Branch \| Agent \| Model \| Status \| Tokens \|\n\|---\|---\|---\|---\|---\|---\|\n\| 001 \|/);
  assert.match(arch, /## Decisions\n\n\| ID \| Date \| Decision \| Source \|\n\|---\|---\|---\|---\|\n\| D-002 \|/);
  assert.deepEqual([...progressRows(root)].map(([id, r]) => [id, r.status]).sort(), [...before].map(([id, r]) => [id, r.status]).sort());
  assert.equal(addQuestion(root, { text: "Next?", blocks: "003", condition: "x" }, NOW), "Q-02");
  addAutoDecision(root, { task: "003", choice: "C", reason: "r", alternatives: "a", assumptions: "s" }, NOW);
  assert.match(mb(root, "decisions.md"), /\| D-006 \|/);
  ok(root);
});

test("archivePhase twice changes nothing; a follow-up task is appended once it is done", (t) => {
  const root = archiveProject(t);
  archivePhase(root, 1);
  const snap = () => ["progress.md", "decisions.md", "archive/phase-1.md"].map((f) => mb(root, f));
  const first = snap();
  archivePhase(root, 1);
  assert.deepEqual(snap(), first);
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), plan(1, ["001", "002", "003", "004"]));
  fs.appendFileSync(mbPath(root, "progress.md"), "| 004 | task/004-d | builder | sonnet | pending | - |\n");
  archivePhase(root, 1);
  assert.deepEqual(snap().slice(1), first.slice(1), "004 is not done");
  const p = mbPath(root, "progress.md");
  fs.writeFileSync(p, mb(root, "progress.md").replace("| pending |", "| done |").replace("auto-merge pending", "done"));
  archivePhase(root, 1);
  const arch = mb(root, "archive/phase-1.md");
  for (const id of ["001", "002", "003", "004"]) assert.equal(arch.split("\n").filter((l) => l.startsWith(`| ${id} |`)).length, 1, id);
  const again = snap();
  archivePhase(root, 1);
  assert.deepEqual(snap(), again);
  assert.equal(progressRows(root).get("004").status, "done");
  ok(root);
});

test("archivePhase moves chief sections older than the last two phases", (t) => {
  const root = project(t);
  for (const n of [1, 2, 3, 4]) appendChiefLog(root, n, [`- note ${n}`]);
  reviewed(root, [1, 2, 3]);
  archivePhase(root, 4);
  const chief = mb(root, "chief.md");
  assert.equal(chief, "# Chief log\n\n## Phase 3\n\n- note 3\n\n## Phase 4\n\n- note 4\n");
  const arch = mb(root, "archive/phase-4.md");
  assert.match(arch, /## Chief log\n\n### Phase 1\n\n- note 1\n\n### Phase 2\n\n- note 2\n/);
  archivePhase(root, 4);
  assert.equal(mb(root, "archive/phase-4.md"), arch);
  ok(root);
});

test("archivePhase without files or plan does not throw", (t) => {
  const root = project(t);
  fs.rmSync(mbPath(root, "decisions.md"));
  fs.rmSync(mbPath(root, "progress.md"));
  archivePhase(root, 7);
  archivePhase(root, 1);
  assert.ok(!fs.existsSync(mbPath(root, "archive")));
});

test("archivePhase keeps CRLF files CRLF", (t) => {
  const root = archiveProject(t);
  const p = mbPath(root, "progress.md");
  fs.writeFileSync(p, mb(root, "progress.md").replace(/\n/g, "\r\n"));
  archivePhase(root, 1);
  assert.ok(!/[^\r]\n/.test(fs.readFileSync(p, "utf8")));
});

test("tickChecklist ticks the three template items with the evidence", (t) => {
  const root = project(t);
  tickChecklist(root, 1, "gate run 12, 3 Dec");
  const text = fs.readFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), "utf8");
  assert.match(text, /- \[x\] All tasks merged \(gate run 12, 3 Dec\)\n- \[x\] Quality gate passes \(gate run 12, 3 Dec\)\n- \[x\] Memory bank updated \(gate run 12, 3 Dec\)\n- \[ \] Owner has seen the demo\n/);
  tickChecklist(root, 1, "again");
  assert.equal(fs.readFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), "utf8"), text);
  tickChecklist(root, 9, "no plan");
});

const chiefPhases = (root) => [...mb(root, "chief.md").matchAll(/^## Phase (\d+)$/gm)].map((m) => Number(m[1]));
function chiefWith(root, ns) {
  for (const n of ns) appendChiefLog(root, n, [`- note ${n}`]);
}

test("archivePhase goes by review order: 2 reviewed after 3, and a phase 9 between", (t) => {
  const root = project(t);
  chiefWith(root, [1, 2, 3, 9, 4]);
  reviewed(root, [1, 3, 9]);
  archivePhase(root, 2); // reviewed order 1, 3, 9, 2: keeps 9 and 2
  assert.deepEqual(chiefPhases(root), [2, 9, 4]);
  assert.ok(mb(root, "archive/phase-2.md").includes("### Phase 1\n\n- note 1\n\n### Phase 3\n\n- note 3\n"));
  ok(root);
});

test("archivePhase of a phase reviewed first leaves open phases' logs", (t) => {
  const root = project(t);
  chiefWith(root, [1, 3, 9]);
  archivePhase(root, 9);
  assert.deepEqual(chiefPhases(root), [1, 3, 9]);
  assert.ok(!fs.existsSync(mbPath(root, "archive/phase-9.md")));
  reviewed(root, [5]);
  archivePhase(root, 5);
  assert.deepEqual(chiefPhases(root), [1, 3, 9]);
});

test("appendChiefLog overflow takes reviewed phases first, then open ones, the current phase last", (t) => {
  const root = project(t);
  chiefWith(root, [1, 2]);
  appendChiefLog(root, 2, Array.from({ length: 30 }, (_, i) => `- p2 e${i}`));
  reviewed(root, [2]);
  appendChiefLog(root, 3, Array.from({ length: 60 }, (_, i) => `- p3 e${i}`));
  const text = mb(root, "chief.md");
  assert.ok(lines(text).length <= 80);
  assert.ok(text.includes("- note 1\n"), "open phase 1 is untouched while a reviewed phase has lines");
  assert.ok(!text.includes("- note 2\n") && !text.includes("- p2 e21\n") && text.includes("- p2 e22\n"), "the 23 oldest lines of reviewed phase 2 went first");
  assert.ok(text.includes("- p3 e59"));
  appendChiefLog(root, 3, Array.from({ length: 60 }, (_, i) => `- p3 f${i}`));
  const after = mb(root, "chief.md");
  assert.ok(lines(after).length <= 80);
  assert.ok(!after.includes("- note 1\n") && after.includes("- p3 f59"), "then the open phase, before the current one's lines");
  assert.equal(lines(after).length, 79);
  assert.ok(!after.includes("- p2 e29\n") && !after.includes("- p3 e44\n") && after.includes("- p3 e45\n"), "phase 2 and 1 gone, then the 45 oldest of the current phase");
});

test("writeHandoff and chief log drop fences and comment marks; a cut ends with (cut)", (t) => {
  const root = project(t);
  const body = ["intro", "```js", ...Array.from({ length: 60 }, (_, i) => `code ${i}`), "<!-- open", "more"].join("\n");
  writeHandoff(root, 1, body);
  fs.appendFileSync(mbPath(root, "systemPatterns.md"), "\n## Later\n\nkept\n");
  const text = mb(root, "systemPatterns.md");
  assert.ok(!/```|~~~|<!--|-->/.test(text));
  const sec = sectionLines(text, "## After phase 1");
  assert.equal(sec.filter((l) => l.trim()).at(-1), "(cut)");
  assert.ok(sec.length + 1 <= 40);
  assert.ok(text.includes("## Later\n\nkept\n"));
  writeHandoff(root, 2, "~~~\nshort <!-- c --> text\n~~~");
  const two = sectionLines(mb(root, "systemPatterns.md"), "## After phase 2").join("\n");
  assert.ok(two.includes("short  c  text") && !two.includes("(cut)"));
  appendChiefLog(root, 1, ["```", "a <!-- b", "~~~ x"]);
  assert.equal(mb(root, "chief.md"), "# Chief log\n\n## Phase 1\n\na  b\n");
  ok(root);
});

test("recordStep sanitises the id and inserts the row after the table", (t) => {
  const root = project(t);
  fs.appendFileSync(mbPath(root, "progress.md"), "\nNotes after the table.\n");
  recordStep(root, { id: "P|1", branch: "b", agent: "a", model: "m", status: "done", where: "w" });
  const text = mb(root, "progress.md");
  assert.ok(text.includes("| P/1 | b | a | m | done | - |\n\nNotes after the table.\n"));
  recordStep(root, { id: "P|1", branch: "b", agent: "a", model: "m", status: "done", where: "w" });
  assert.equal(mb(root, "progress.md"), text);
});

test("archivePhase of an earlier reviewed phase keeps the real review order", (t) => {
  const root = project(t);
  chiefWith(root, [1, 2, 3]);
  reviewed(root, [1, 2, 3]);
  archivePhase(root, 1); // a late follow-up of phase 1: 2 and 3 are still the last two reviewed
  assert.deepEqual(chiefPhases(root), [2, 3]);
  const arch = mb(root, "archive/phase-1.md");
  assert.ok(arch.includes("- note 1\n") && !arch.includes("- note 2"));
  ok(root);
});
