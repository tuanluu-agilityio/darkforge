import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { finishTask } from "../scripts/lib/flow.mjs";
import { readState, writeState } from "../scripts/lib/state.mjs";
import { startTask } from "../scripts/lib/task.mjs";
import { applyRights, approvalStatus, approveProject, lintProjectText, parseRoadmap, parseSpec, restructureProblems, specHash, writeApproval } from "../scripts/lib/project.mjs";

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

test("parseSpec: a never-decide list that wraps is one error, not a short list", () => {
  const line = "- Never decide alone: public API names, data format\n";
  for (const wrapped of ["- Never decide alone: public API names,\n  data format\n", "- Never decide alone: public API names,\n", "- Never decide alone: public API names\n  and data format\n"]) {
    const s = parseSpec(SPEC.replace(line, wrapped));
    assert.equal(s.rightsErrors.length, 1);
    assert.ok(s.rightsErrors[0].includes('"Never decide alone"'));
  }
  const nested = parseSpec(SPEC.replace(line, line + "  - sub item\n"));
  assert.deepEqual(nested.rights.never, ["public API names", "data format"]);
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

const git = (root, ...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
const ACTIVE = "# Active context\n\n## Where we are\n\nOld text.\n\n## Next\n\nplan\n\n## Waiting on owner\n\nNone.\n";
const PROGRESS = "# Progress\n\n| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n";

/** tmpProject as a committed git repository on main, with a memory bank and a passing gate. */
function gitProject(t, spec = GOOD_SPEC, roadmap = GOOD_ROADMAP, gitConfig = {}) {
  const root = tmpProject(t, spec, roadmap, {
    gate: { command: { windows: "echo ALL CHECKS PASSED", unix: "echo ALL CHECKS PASSED" } },
    git: { remote: null, baseBranch: "main", ...gitConfig },
  });
  fs.mkdirSync(path.join(root, "memory-bank"));
  fs.writeFileSync(path.join(root, "memory-bank", "activeContext.md"), ACTIVE);
  fs.writeFileSync(path.join(root, "memory-bank", "progress.md"), PROGRESS);
  fs.writeFileSync(path.join(root, ".gitignore"), ".darkforge/state.json\n.darkforge/gate.json\n.darkforge/*.tmp\n");
  git(root, "init", "-q", "--template=", "-b", "main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"], ["core.autocrlf", "false"]]) git(root, "config", k, v);
  commitAll(root, "init");
  return root;
}
const commitAll = (root, message) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
};

/** Fake start/finish that record their calls. */
function fakes() {
  const calls = [];
  return {
    calls,
    deps: {
      start: (_root, id, slug) => (calls.push(`start ${id} ${slug}`), { ok: true, message: "started" }),
      finish: (_root, id, { title }) => (calls.push(`finish ${id} ${title}`), { ok: true, message: "merged" }),
      now: () => new Date("2026-12-08T10:00:00Z"),
    },
  };
}

/** approveProject must refuse with `message`, call nothing and leave the repository as it was. */
function refuses(root, message) {
  const { calls, deps } = fakes();
  const before = [git(root, "status", "--porcelain"), git(root, "rev-parse", "HEAD"), git(root, "branch", "--list")];
  const approval = path.join(root, ".darkforge", "approval.json");
  const had = fs.existsSync(approval);
  const r = approveProject(root, deps);
  assert.equal(r.ok, false);
  assert.match(r.message, message);
  assert.deepEqual(calls, []);
  assert.equal(fs.existsSync(approval), had);
  assert.deepEqual([git(root, "status", "--porcelain"), git(root, "rev-parse", "HEAD"), git(root, "branch", "--list")], before);
}

test("approveProject refuses without both documents", (t) => {
  const root = gitProject(t);
  fs.rmSync(path.join(root, "docs", "roadmap.md"));
  refuses(root, /^refused: docs\/spec\.md and docs\/roadmap\.md are needed; run \/darkforge:plan-project$/);
});

test("approveProject refuses inconsistent documents and names the problems", (t) => {
  refuses(gitProject(t, GOOD_SPEC, ROADMAP), /^refused: the project documents are not consistent:\n.*phase 3 depends on "spike S1"/);
});

test("approveProject refuses unreadable decision rights and names the line", (t) => {
  refuses(gitProject(t, GOOD_SPEC.replace("2,500,000", "12k")), /^refused:\nDecision rights: "Project token budget" is missing or not readable/);
});

test("approveProject refuses a dirty tree and a branch other than the base", (t) => {
  const root = gitProject(t);
  fs.writeFileSync(path.join(root, "stray.txt"), "x");
  refuses(root, /^refused: approve runs on a clean main branch \(current: main\)/);
  fs.rmSync(path.join(root, "stray.txt"));
  git(root, "switch", "-q", "-c", "other");
  refuses(root, /^refused: approve runs on a clean main branch \(current: other\)/);
});

test("approveProject refuses when git ignores the approval file", (t) => {
  const root = gitProject(t);
  fs.appendFileSync(path.join(root, ".gitignore"), ".darkforge/\n");
  commitAll(root, "ignore");
  refuses(root, /^refused: git ignores \.darkforge\/approval\.json/);
});

test("approveProject refuses when the local base differs from the remote base the branch starts from", (t) => {
  const root = gitProject(t, GOOD_SPEC, GOOD_ROADMAP, { remote: "origin" });
  const bare = fs.mkdtempSync(path.join(os.tmpdir(), "df remote "));
  t.after(() => fs.rmSync(bare, { recursive: true, force: true, maxRetries: 5 }));
  git(bare, "init", "-q", "--bare");
  git(root, "remote", "add", "origin", bare);
  git(root, "push", "-q", "origin", "main");
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "\nedited\n");
  commitAll(root, "unpushed spec");
  refuses(root, /^refused: main and origin\/main differ/);
  git(root, "push", "-q", "origin", "main");
  assert.equal(approveProject(root, fakes().deps).ok, true);
});

test("approveProject writes approval, permissions and memory rows between start and finish", (t) => {
  const root = gitProject(t);
  const { calls, deps } = fakes();
  const r = approveProject(root, deps);
  assert.equal(r.ok, true, r.message);
  assert.deepEqual(calls, ["start P0A approve", "finish P0A Project approval"]);
  assert.equal(approvalStatus(root).state, "valid");
  const c = JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "config.json"), "utf8"));
  assert.deepEqual([c.run.allowPush, c.run.projectBudgetTokens, c.run.spikes, c.git.autoMerge, c.git.remote], [true, 2500000, "auto", false, null]);
  assert.ok(fs.readFileSync(path.join(root, "memory-bank", "progress.md"), "utf8").endsWith("| P0A | task/P0A-approve | darkforge | - | done | - |\n"));
  const active = fs.readFileSync(path.join(root, "memory-bank", "activeContext.md"), "utf8");
  assert.ok(active.includes("Project approved (A1) on 2026-12-08. 2 phases, 4 requirements."));
  assert.ok(!active.includes("Old text."));
  assert.equal(git(root, "log", "-1", "--format=%s"), "docs: project approval A1");
  assert.deepEqual(git(root, "show", "--name-only", "--format=", "HEAD").split("\n"), [".darkforge/approval.json", ".darkforge/config.json"]);
});

test("approveProject returns a failing start or finish as its own failure", (t) => {
  const root = gitProject(t);
  const { deps } = fakes();
  assert.deepEqual(approveProject(root, { ...deps, start: () => ({ ok: false, message: "task P0A already exists" }) }), { ok: false, message: "task P0A already exists" });
  assert.equal(approvalStatus(root).state, "none");
  const r = approveProject(root, { ...deps, finish: () => ({ ok: false, message: "gate failed" }) });
  assert.equal(r.ok, false);
  assert.match(r.message, /^gate failed\n.*darkforge task finish P0A --title "Project approval"/);
});

test("approveProject end to end: approval on the base branch, then a no-op, then A2 after a spec change", (t) => {
  const root = gitProject(t);
  const r = approveProject(root);
  assert.equal(r.ok, true, r.message);
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.ok(git(root, "ls-tree", "-r", "--name-only", "main").includes(".darkforge/approval.json"));
  assert.equal(approvalStatus(root).state, "valid");

  const { calls, deps } = fakes();
  const again = approveProject(root, deps);
  assert.equal(again.ok, true);
  assert.match(again.message, /^already approved \(A1\); nothing to do$/);
  assert.deepEqual(calls, []);

  fs.appendFileSync(path.join(root, "docs", "spec.md"), "\nmore\n");
  commitAll(root, "spec change");
  const second = approveProject(root);
  assert.equal(second.ok, true, second.message);
  assert.deepEqual([approvalStatus(root).state, approvalStatus(root).approval.id], ["valid", "A2"]);
});

test("approveProject on an unmerged approval branch says how to finish it, not that it is approved", (t) => {
  const root = gitProject(t);
  git(root, "switch", "-q", "-c", "task/P0A-approve");
  writeApproval(root);
  commitAll(root, "docs: project approval A1");
  refuses(root, /^refused: approval A1 is not merged into main yet; run darkforge task finish P0A --title "Project approval"/);
});

test("lintProjectText: every phase needs exactly one readable Depends line", () => {
  const want = ['docs/roadmap.md: phase 3 needs exactly one "Depends:" line with phase numbers or none'];
  for (const l of ["", "Depends on: 9\n", "**Depends:** 9\n", "Depends:\n", "Depends: none\nDepends: 1\n"]) {
    assert.deepEqual(lintProjectText(GOOD_SPEC, GOOD_ROADMAP.replace("Depends: Phase 1\n", l)), want, JSON.stringify(l));
  }
});

test("task start P0 continues an unfinished planning branch, with its uncommitted work and a lost state", (t) => {
  const root = gitProject(t);
  assert.equal(startTask(root, "P0", "plan").ok, true);
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "\nanswer 1\n");
  writeState(root, { task: null, phase: null });
  const here = startTask(root, "P0", "plan");
  assert.equal(here.ok, true, here.message);
  assert.match(here.message, /^continued on task\/P0-plan/);
  assert.equal(readState(root).task, "P0");
  assert.match(git(root, "status", "--porcelain"), /docs\/spec\.md/);

  commitAll(root, "interview so far");
  git(root, "switch", "-q", "main");
  writeState(root, { task: null, phase: null });
  const back = startTask(root, "P0", "plan");
  assert.equal(back.ok, true, back.message);
  assert.equal(git(root, "branch", "--show-current"), "task/P0-plan");
  assert.equal(git(root, "log", "-1", "--format=%s"), "interview so far");
});

test("task start P0 starts afresh from the base when the old branch is merged", (t) => {
  const root = gitProject(t);
  startTask(root, "P0", "plan");
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "\nv1\n");
  commitAll(root, "plan 1");
  git(root, "switch", "-q", "main");
  git(root, "merge", "-q", "--no-ff", "-m", "merge", "task/P0-plan");
  const r = startTask(root, "P0", "plan");
  assert.equal(r.ok, true, r.message);
  assert.equal(git(root, "branch", "--show-current"), "task/P0-plan");
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "main"));
});

test("other task ids still refuse an existing branch", (t) => {
  const root = gitProject(t);
  startTask(root, "7", "plan");
  git(root, "switch", "-q", "main");
  assert.match(startTask(root, "7", "plan").message, /^task 7 already exists/);
});

test("approveProject never reuses an unmerged approval branch; task start continues it", (t) => {
  const root = gitProject(t);
  startTask(root, "P0A", "approve");
  fs.writeFileSync(path.join(root, "docs", "note.md"), "x");
  commitAll(root, "old approval work");
  git(root, "switch", "-q", "main");
  writeState(root, { task: null, phase: null });
  const r = approveProject(root);
  assert.equal(r.ok, false);
  assert.match(r.message, /task P0A already exists[^]*darkforge task start P0A approve/);
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal(approvalStatus(root).state, "none");

  git(root, "switch", "-q", "task/P0A-approve");
  assert.match(finishTask(root, "P0A", { title: "T" }).message, /run task start P0A approve first/);
  assert.equal(startTask(root, "P0A", "approve").ok, true);
  assert.equal(readState(root).task, "P0A");
});

const RS_SPEC = GOOD_SPEC.replace("| R4 | Export | export_test | - |", "| R4 | Export | export_test | - |\n| R5 | Print | print_test | - |");
const RS_OLD = `# Roadmap: Demo

## Phase 1: Notes

Scope: R1, R2
Depends: none

Acceptance:
- notes_add_test
- notes_delete_test

## Phase 2: Export

Scope: R4, R5
Depends: 1

Acceptance:
- export_test
- print_test
`;

test("restructureProblems: unchanged, reordered unplanned phases and a split with the next number are fine", () => {
  assert.deepEqual(restructureProblems(RS_OLD, RS_OLD, RS_SPEC, [1]), []);
  const reordered = RS_OLD.replace("## Phase 1: Notes", "## Phase 1: Notes, renamed").replace("Depends: 1", "Depends: none");
  const swapped = reordered.split("## Phase 2")[1];
  assert.deepEqual(restructureProblems(RS_OLD, "# Roadmap: Demo\n\n## Phase 2" + swapped + "\n" + reordered.split("## Phase 2")[0].replace("# Roadmap: Demo\n\n", ""), RS_SPEC, []), []);
  const split = RS_OLD.replace("Scope: R4, R5", "Scope: R4").replace("- print_test\n", "") + "\n## Phase 3: Print\n\nScope: R5\nDepends: 2\n\nAcceptance:\n- print_test\n";
  assert.deepEqual(restructureProblems(RS_OLD, split, RS_SPEC, [1]), []);
});

test("restructureProblems: a planned phase keeps its Scope, whatever the order", () => {
  const said = "phase 1 is planned or built; its Scope may not change";
  const moved = RS_OLD.replace("Scope: R1, R2", "Scope: R1").replace("Scope: R4, R5", "Scope: R4, R5, R2");
  assert.deepEqual(restructureProblems(RS_OLD, moved, RS_SPEC, [1]), [said]);
  assert.deepEqual(restructureProblems(RS_OLD, moved, RS_SPEC, []), []);
  assert.deepEqual(restructureProblems(RS_OLD, RS_OLD.replace("Scope: R1, R2", "Scope: R2,R1"), RS_SPEC, [1]), []);
  const gone = RS_OLD.replace(/## Phase 1[\s\S]*?## Phase 2/, "## Phase 2").replace("Scope: R4, R5", "Scope: R1, R2, R4, R5");
  assert.ok(restructureProblems(RS_OLD, gone, RS_SPEC, [1]).includes(said));
  assert.ok(!restructureProblems(RS_OLD, gone, RS_SPEC, []).includes(said));
});

test("restructureProblems: a number used before is not reused", () => {
  const said = (n) => `phase number ${n} was used before; a new phase takes the next free number`;
  const withPhase = (n) => RS_OLD.replace("Scope: R4, R5", "Scope: R4") + `
## Phase ${n}: Print

Scope: R5
Depends: 2

Acceptance:
- print_test
`;
  assert.deepEqual(restructureProblems(RS_OLD, withPhase(3), RS_SPEC, []), []);
  assert.deepEqual(restructureProblems(RS_OLD, withPhase(7), RS_SPEC, []), []);
  // 3 was planned once, so it stays used although the old roadmap no longer lists it
  assert.deepEqual(restructureProblems(RS_OLD, withPhase(3), RS_SPEC, [3]), [said(3)]);
});

test("restructureProblems: a dropped or reworded acceptance check is named; a moved one is not", () => {
  const dropped = (text) => `acceptance check "${text}" was dropped`;
  assert.deepEqual(restructureProblems(RS_OLD, RS_OLD.replace("- print_test\n", ""), RS_SPEC, []), [dropped("print_test")]);
  assert.deepEqual(restructureProblems(RS_OLD, RS_OLD.replace("- print_test", "- print_test works"), RS_SPEC, []), [dropped("print_test")]);
  const moved = RS_OLD.replace("Scope: R1, R2", "Scope: R1, R2, R5").replace("Scope: R4, R5", "Scope: R4")
    .replace("- notes_delete_test\n", "- notes_delete_test\n- print_test\n").replace(/- export_test\n- print_test\n$/, "- export_test\n");
  assert.deepEqual(restructureProblems(RS_OLD, moved, RS_SPEC, []), []);
});

test("restructureProblems: a dropped requirement gives the lint message", () => {
  const dropped = RS_OLD.replace("Scope: R4, R5", "Scope: R4");
  assert.deepEqual(restructureProblems(RS_OLD, dropped, RS_SPEC, []), ['docs/roadmap.md: requirement R5 is in no phase and not under "Out of scope" in docs/spec.md']);
});

test("restructureProblems: an open question goes on blocking the requirements it covers", () => {
  const old = RS_OLD.replace("Depends: 1\n", "Depends: 1\nBlocked by: Q-05, Q-06\n");
  const open = ["Q-05"];
  const said = (n) => `phase ${n} must stay blocked by Q-05`;
  const drop = old.replace("Blocked by: Q-05, Q-06\n", "");
  assert.deepEqual(restructureProblems(old, drop, RS_SPEC, [], open), [said(2)]);
  assert.deepEqual(restructureProblems(old, drop, RS_SPEC, [], []), []);
  assert.deepEqual(restructureProblems(old, drop, RS_SPEC, []), []);
  // Q-06 is answered; Q-05 has to go with both halves of a split.
  const split = (blocked) =>
    old.replace("Q-05, Q-06", "Q-05").replace("Scope: R4, R5", "Scope: R4").replace("- print_test\n", "") + `\n## Phase 3: Print\n\nScope: R5\nDepends: 2\nBlocked by: ${blocked}\n\nAcceptance:\n- print_test\n`;
  assert.deepEqual(restructureProblems(old, split("Q-05"), RS_SPEC, [], open), []);
  assert.deepEqual(restructureProblems(old, split("none"), RS_SPEC, [], open), [said(3)]);
  // A requirement that moves to a phase without the block.
  const moved = old.replace("Scope: R1, R2", "Scope: R1, R2, R5").replace("Scope: R4, R5", "Scope: R4");
  assert.deepEqual(restructureProblems(old, moved, RS_SPEC, [], open), [said(1)]);
});

test("restructureProblems: a phase that an open question waits on keeps its Scope and stays", () => {
  const waiting = [{ n: 2, id: "Q-01" }];
  const said = "phase 2 waits on Q-01; its Scope may not change";
  const moved = RS_OLD.replace("Scope: R1, R2", "Scope: R1, R2, R5").replace("Scope: R4, R5", "Scope: R4");
  const gone = RS_OLD.replace("Scope: R1, R2", "Scope: R1, R2, R4, R5").replace(/## Phase 2[^]*?Acceptance:\n/, "");
  for (const next of [moved, gone]) {
    assert.deepEqual(restructureProblems(RS_OLD, next, RS_SPEC, [], [], waiting), [said]);
    assert.deepEqual(restructureProblems(RS_OLD, next, RS_SPEC, []), []);
  }
  assert.deepEqual(restructureProblems(RS_OLD, RS_OLD.replace("Depends: 1", "Depends: none"), RS_SPEC, [], [], waiting), []);
});
