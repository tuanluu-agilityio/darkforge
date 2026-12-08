import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyRights, approvalStatus, lintProjectText, parseRoadmap, parseSpec, specHash, writeApproval } from "../scripts/lib/project.mjs";

const SPEC = `# Spec: Demo

## Requirements

| ID | Requirement | Auto checks | Manual checks |
|---|---|---|---|
| R1 | Add a note | notes_add_test; npm run e2e -- add | looks like the prototype |
| R2 | Delete a note | notes_delete_test | - |
| R3 | Sync | - | - |

## Out of scope

- R3: later, needs a server
- Themes

## Decision rights

- Push and pull requests: Yes
- Auto-merge: no
- Project token budget: 2,500,000
- Spikes during the run: auto
- Never decide alone: public API names, data format
`;

test("parseSpec: requirements, checks, out of scope, rights", () => {
  const s = parseSpec(SPEC);
  assert.deepEqual(s.requirements.map((r) => [r.id, r.auto, r.manual]), [
    ["R1", ["notes_add_test", "npm run e2e -- add"], ["looks like the prototype"]],
    ["R2", ["notes_delete_test"], []],
    ["R3", [], []],
  ]);
  assert.deepEqual(s.outOfScope, ["R3"]);
  assert.deepEqual(s.rights, { push: true, autoMerge: false, budget: 2500000, spikes: "auto", never: ["public API names", "data format"] });
  assert.deepEqual(s.rightsErrors, []);
});

test("parseSpec: the same with CRLF line endings", () => {
  assert.deepEqual(parseSpec(SPEC.replace(/\n/g, "\r\n")), parseSpec(SPEC));
});

test("parseSpec: an escaped pipe stays inside its check", () => {
  const s = parseSpec(SPEC.replace("npm run e2e -- add", "npm run e2e \\| grep ok"));
  assert.deepEqual(s.requirements[0].auto, ["notes_add_test", "npm run e2e | grep ok"]);
  assert.deepEqual(s.requirements[0].manual, ["looks like the prototype"]);
});

test("parseSpec: unreadable or missing rights are null and named, never guessed", () => {
  const s = parseSpec(SPEC.replace("Yes", "maybe").replace("2,500,000", "12k").replace("- Spikes during the run: auto\n", ""));
  assert.deepEqual([s.rights.push, s.rights.budget, s.rights.spikes], [null, null, null]);
  assert.equal(s.rightsErrors.length, 3);
  assert.ok(s.rightsErrors[0].includes("Push and pull requests") && s.rightsErrors[0].includes("yes, no"));
});

test("parseSpec: a right given twice, or a blank or missing never-decide list, is an error; none is an answer", () => {
  const twice = parseSpec(SPEC.replace("- Auto-merge: no\n", "- Auto-merge: no\n- Auto-merge: yes\n"));
  assert.equal(twice.rights.autoMerge, null);
  assert.equal(twice.rightsErrors.length, 1);
  const line = "- Never decide alone: public API names, data format\n";
  for (const l of ["", "- Never decide alone:\n"]) {
    const s = parseSpec(SPEC.replace(line, l));
    assert.equal(s.rightsErrors.length, 1);
    assert.ok(s.rightsErrors[0].includes('"Never decide alone"'));
  }
  const none = parseSpec(SPEC.replace(line, "- Never decide alone: none\n"));
  assert.deepEqual([none.rights.never, none.rightsErrors], [[], []]);
});

const ROADMAP = `# Roadmap: Demo

## Phase 1: Notes

Goal: a user can add and delete notes
Scope: R1, R2
Depends: none
Blocked by: none
Estimate: 150_000

Acceptance:
- notes_add_test
- notes_delete_test

## Phase 3: Export

Scope: R4
Depends: Phase 1, spike S1
Blocked by: Q-02
`;

test("parseRoadmap: phases in file order with scope, depends, blocked by, estimate, acceptance", () => {
  const want = [
    { n: 1, name: "Notes", scope: ["R1", "R2"], depends: [], dependsRaw: [], blockedBy: [], estimate: 150000, acceptance: ["notes_add_test", "notes_delete_test"] },
    { n: 3, name: "Export", scope: ["R4"], depends: [1], dependsRaw: ["Phase 1", "spike S1"], blockedBy: ["Q-02"], estimate: null, acceptance: [] },
  ];
  assert.deepEqual(parseRoadmap(ROADMAP), want);
  assert.deepEqual(parseRoadmap(ROADMAP.replace(/\n/g, "\r\n")), want);
});

test("templates parse to an example with no rights errors", () => {
  const read = (n) => fs.readFileSync(new URL(`../templates/${n}`, import.meta.url), "utf8");
  assert.deepEqual(parseSpec(read("spec.md")).rightsErrors, []);
  assert.equal(parseSpec(read("spec.md")).requirements.length, 1);
  assert.equal(parseRoadmap(read("roadmap.md")).length, 1);
});

const GOOD_ROADMAP = ROADMAP.replace("Depends: Phase 1, spike S1", "Depends: Phase 1");
const GOOD_SPEC = SPEC.replace("| R3 | Sync | - | - |", "| R3 | Sync | - | - |\n| R4 | Export | export_test | - |");

test("lintProjectText: a consistent spec and roadmap have no problems", () => {
  assert.deepEqual(lintProjectText(GOOD_SPEC, GOOD_ROADMAP), []);
});

test("lintProjectText: each inconsistency is named", () => {
  const p = (spec, roadmap) => lintProjectText(spec, roadmap);
  assert.deepEqual(p(GOOD_SPEC.replace("| R2 | Delete a note | notes_delete_test | - |", "| R2 | Delete a note | - | by eye |"), GOOD_ROADMAP),
    ["docs/spec.md: requirement R2 has no auto acceptance check; every requirement needs at least one test or command"]);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Scope: R1, R2", "Scope: R1")),
    ['docs/roadmap.md: requirement R2 is in no phase and not under "Out of scope" in docs/spec.md']);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Scope: R4", "Scope: R4, R1")),
    ["docs/roadmap.md: requirement R1 is in phase 1 and phase 3; a requirement belongs to one phase"]);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Scope: R4", "Scope: R4, R3")),
    ['docs/roadmap.md: requirement R3 is in phase 3 and under "Out of scope" in docs/spec.md']);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Scope: R4", "Scope: R4, R77")),
    ["docs/roadmap.md: phase 3 scope names R77, which docs/spec.md does not define"]);
  assert.deepEqual(p(GOOD_SPEC, ROADMAP),
    ['docs/roadmap.md: phase 3 depends on "spike S1", which is not a phase of this roadmap']);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Depends: none", "Depends: 3")),
    ["docs/roadmap.md: phases 1 -> 3 -> 1 depend on each other"]);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("Depends: Phase 1", "Depends: 3")),
    ['docs/roadmap.md: phase 3 depends on "3", which is not a phase of this roadmap']);
  assert.deepEqual(p(GOOD_SPEC.replace("| R2 |", "| R1 |"), GOOD_ROADMAP.replace("Scope: R1, R2", "Scope: R1")),
    ["docs/spec.md: requirement R1 is listed twice"]);
  assert.deepEqual(p(GOOD_SPEC, GOOD_ROADMAP.replace("## Phase 3: Export", "## Phase 1: Export").replace("Depends: Phase 1", "Depends: none")),
    ["docs/roadmap.md: phase 1 is defined twice"]);
});

test("lintProjectText: a phase that does not exist and a cycle of three are named once", () => {
  assert.deepEqual(lintProjectText(GOOD_SPEC, GOOD_ROADMAP.replace("Depends: Phase 1", "Depends: P1, 9")),
    ['docs/roadmap.md: phase 3 depends on "9", which is not a phase of this roadmap']);
  const three = GOOD_ROADMAP.replace("Depends: none", "Depends: 3").replace("Depends: Phase 1", "Depends: 2") + "\n## Phase 2: Middle\n\nDepends: 1\n";
  assert.deepEqual(lintProjectText(GOOD_SPEC, three), ["docs/roadmap.md: phases 1 -> 3 -> 2 -> 1 depend on each other"]);
});

test("lintProjectText: a spec with no readable requirement, or an id that is not R<number>, is a problem", () => {
  assert.deepEqual(lintProjectText("# Spec\n", "# Roadmap\n"), ['docs/spec.md: no requirement found in the table under "## Requirements"']);
  assert.deepEqual(lintProjectText(GOOD_SPEC.replace("| R4 |", "| REQ4 |"), GOOD_ROADMAP.replace("Scope: R4", "Scope: REQ4")),
    ['docs/spec.md: requirement id "REQ4" is not R<number>']);
});

/** Temp project with a config, the two documents, and nothing else. */
function tmpProject(t, spec, roadmap, cfg = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df project "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  fs.mkdirSync(path.join(root, ".darkforge"));
  fs.mkdirSync(path.join(root, "docs"));
  fs.writeFileSync(path.join(root, ".darkforge", "config.json"), JSON.stringify({ schemaVersion: 1, ...cfg }, null, 2) + "\n");
  fs.writeFileSync(path.join(root, "docs", "spec.md"), spec);
  fs.writeFileSync(path.join(root, "docs", "roadmap.md"), roadmap);
  return root;
}

test("specHash ignores line endings and nothing else", () => {
  assert.equal(specHash("a\r\nb\r\n"), specHash("a\nb\n"));
  assert.notEqual(specHash("a\nb\n"), specHash("a\nb \n"));
  assert.match(specHash(""), /^[0-9a-f]{64}$/);
});

test("approval: none, valid, changed; a second approval gets the next id", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP);
  assert.equal(approvalStatus(root).state, "none");
  const a = writeApproval(root, new Date("2026-12-08T00:00:00Z"));
  assert.deepEqual([a.id, a.approvedAt, a.changes], ["A1", "2026-12-08T00:00:00.000Z", []]);
  assert.equal(approvalStatus(root).state, "valid");
  const f = path.join(root, "docs", "spec.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(/\n/g, "\r\n"));
  assert.equal(approvalStatus(root).state, "valid");
  fs.appendFileSync(f, "\n- R5 new\n");
  assert.deepEqual([approvalStatus(root).state, approvalStatus(root).changed], ["changed", ["docs/spec.md"]]);
  assert.equal(writeApproval(root).id, "A2");
  fs.rmSync(f);
  assert.deepEqual(approvalStatus(root).changed, ["docs/spec.md"]);
});

test("a second approval keeps the recorded change requests", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP);
  const f = path.join(root, ".darkforge", "approval.json");
  fs.writeFileSync(f, JSON.stringify({ ...writeApproval(root), changes: ["CR01"] }));
  assert.deepEqual(writeApproval(root).changes, ["CR01"]);
  assert.deepEqual(JSON.parse(fs.readFileSync(f, "utf8")).changes, ["CR01"]);
});

test("a damaged approval file, or one that locks no spec, counts as none", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP);
  const f = path.join(root, ".darkforge", "approval.json");
  for (const bad of ["{ not json", "null", '{"id":"A1","approvedAt":"x","files":{},"changes":[]}']) {
    fs.writeFileSync(f, bad);
    assert.equal(approvalStatus(root).state, "none", bad);
  }
});

test("applyRights writes only the four permissions", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP, { project: { name: "demo" }, run: { budgetTokens: 7 } });
  applyRights(root, parseSpec(GOOD_SPEC).rights);
  const c = JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "config.json"), "utf8"));
  assert.deepEqual(c.run, { budgetTokens: 7, allowPush: true, projectBudgetTokens: 2500000, spikes: "auto" });
  assert.deepEqual(c.git, { autoMerge: false });
  assert.equal(c.project.name, "demo");
  assert.deepEqual(Object.keys(c), ["schemaVersion", "project", "run", "git"]);
});
