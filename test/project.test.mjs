import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { parseSpec, parseRoadmap } from "../scripts/lib/project.mjs";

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
