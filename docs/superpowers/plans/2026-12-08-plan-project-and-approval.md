# Plan-Project and Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** The owner plans a whole project once in a Claude Code session (`/darkforge:plan-project`): a detailed interview produces `docs/spec.md`, `docs/roadmap.md` and a prototype or walkthrough, and `darkforge project approve` records an approval that later steps of the run can check.

**Architecture:** A new module `scripts/lib/project.mjs` parses the spec and roadmap (fixed, machine-readable shapes given by two new templates), lints them, and owns the approval file. `darkforge memory lint` calls the project lint when both documents exist. Approval is written by Node on its own planning branch `task/P0A-approve` and merged through the existing `finishTask`. Skills (`grill` project mode, `prototype` project scope, new `plan-project`) drive the interview; nothing in the run engine changes in this plan.

**Tech Stack:** Node >= 18, ES modules, `node --test`, `node:crypto` for SHA-256, no dependencies. Skills are Markdown, at most 4600 bytes each (`test/skills.test.mjs`).

**Spec:** `docs/superpowers/specs/2026-12-08-whole-project-run-design.md` § 4 (delivery step 2 of § 9). Plan 1 (`2026-12-08-phase-review-status-fix.md`) is merged or in review; this plan branches from it.

## Global Constraints

- Paths: `docs/spec.md`, `docs/roadmap.md`, `.darkforge/approval.json`, prototype under `docs/prototypes/project/`.
- Requirement ids are `R<digits>` (`R1`, `R12`). Phase numbers are identities: given once, never reused; order comes from `Depends`, then from section order in the roadmap.
- Every `R#` has at least one `auto` acceptance check; `manual` checks are allowed and never block.
- Every `R#` is in exactly one roadmap phase's Scope, or listed under the spec's `## Out of scope`.
- Approval locks the spec only: `approval.json` holds the SHA-256 of `docs/spec.md` with CRLF normalised to LF (the same file must hash the same on Windows and Unix checkouts).
- Planning branch ids: `P0` (branch `task/P0-plan`) and `P0A` (branch `task/P0A-approve`). On `P0A` only, the plan-branch guard also allows `.darkforge/approval.json` and `.darkforge/config.json`. Those two files are written by Node, never by a model session.
- New config fields: `run.projectBudgetTokens` (number, default `0`), `run.spikes` (`"ask"` | `"auto"`, default `"ask"`). No other new field in this plan.
- The per-phase flow keeps working unchanged in a project with no `docs/spec.md`.
- Skill files: English, mention `ownerLanguage`, at most 4600 bytes, none of the forbidden words in `test/skills.test.mjs`.
- Work on branch `feat/plan-project`; never commit on `main`.

## Review Focus

1. A spec edited after approval, including only a line-ending change: status must say `changed` for real edits and stay `valid` for CRLF/LF differences (Task 4 tests).
2. A requirement id that appears twice in the spec table, or in two phases, or in a phase and under Out of scope: lint names the id and both places (Task 2 tests).
3. Roadmap `Depends` naming a phase that does not exist, itself, or forming a cycle of length 2 or more: lint names the phases (Task 2 tests).
4. `project approve` when something is wrong (no spec, lint problems, dirty tree, not on the base branch, already approved and unchanged): refuses before creating a branch and changes nothing (Task 5 tests).
5. A spec whose `## Decision rights` lacks a line or has an unreadable value (budget `12k`, push `maybe`): approve refuses and names the line; it never guesses a permission (Task 4 tests).

---

### Task 1: Templates and parsers for spec and roadmap

**Files:**
- Create: `templates/spec.md`, `templates/roadmap.md`
- Create: `scripts/lib/project.mjs`
- Test: `test/project.test.mjs`

**Interfaces:**
- Consumes: `section(text, heading)` and `tableRows(lines)` from `scripts/lib/dashboard.mjs` (already exported; `tableRows` returns objects keyed by lowercased header cells).
- Produces (all exported from `scripts/lib/project.mjs`):
  - `SPEC_PATH = "docs/spec.md"`, `ROADMAP_PATH = "docs/roadmap.md"`.
  - `parseSpec(text): { requirements: Array<{ id: string, text: string, auto: string[], manual: string[] }>, outOfScope: string[], rights: { push: boolean|null, autoMerge: boolean|null, budget: number|null, spikes: "ask"|"auto"|null, never: string[] }, rightsErrors: string[] }`.
  - `parseRoadmap(text): Array<{ n: number, name: string, scope: string[], depends: number[], dependsRaw: string[], blockedBy: string[], estimate: number|null, acceptance: string[] }>`, in file order.
  - `readProject(root): { spec, roadmap } | null` (null when either file is missing), where `spec`/`roadmap` are the parse results.

Shapes the templates fix (the parsers read exactly these):

`docs/spec.md`:
```markdown
# Spec: <project>

## Outcome
## Users
## Requirements

| ID | Requirement | Auto checks | Manual checks |
|---|---|---|---|
| R1 | <what the user can do> | <test name or command; several separated by "; "> | <what a person checks; "-" for none> |

## Flows
## Data
## Non-functional
## Security sketch
## Out of scope

- R9: <why>

## Decision rights

- Push and pull requests: no
- Auto-merge: no
- Project token budget: 0
- Spikes during the run: ask
- Never decide alone: <comma-separated list, or none>

## Walkthrough
## Open questions
```

`docs/roadmap.md`:
```markdown
# Roadmap: <project>

## Phase 1: <name>

Goal: <observable>
Scope: R1, R2
Depends: none
Blocked by: none
Estimate: 150000

Acceptance:
- <auto check of R1>

Risk notes: <risk areas, security surfaces>
```

Parsing rules: cells and values are trimmed; `-`, `none` and empty mean no value; check cells split on `;`; `Out of scope` ids are every `R<digits>` at the start of a list item; `Scope` splits on commas and spaces; `Depends` gives `dependsRaw` (tokens as written, minus none) and `depends` (the tokens that are whole numbers, optionally written `Phase 2` or `P2`); `Estimate` is digits with optional `_` or `,` separators, else `null`. Rights: `yes`/`no` (any case) for the two booleans; budget is digits (separators allowed); spikes is `ask` or `auto`; a missing line or any other value leaves the field `null` and adds `Decision rights: "<label>" is missing or not readable (<allowed values>)` to `rightsErrors`.

- [ ] **Step 1: Write the failing tests** (`test/project.test.mjs`)

```js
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

test("parseSpec: unreadable or missing rights are null and named, never guessed", () => {
  const s = parseSpec(SPEC.replace("Yes", "maybe").replace("2,500,000", "12k").replace("- Spikes during the run: auto\n", ""));
  assert.deepEqual([s.rights.push, s.rights.budget, s.rights.spikes], [null, null, null]);
  assert.equal(s.rightsErrors.length, 3);
  assert.ok(s.rightsErrors[0].includes("Push and pull requests") && s.rightsErrors[0].includes("yes, no"));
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
  assert.deepEqual(parseRoadmap(ROADMAP), [
    { n: 1, name: "Notes", scope: ["R1", "R2"], depends: [], dependsRaw: [], blockedBy: [], estimate: 150000, acceptance: ["notes_add_test", "notes_delete_test"] },
    { n: 3, name: "Export", scope: ["R4"], depends: [1], dependsRaw: ["Phase 1", "spike S1"], blockedBy: ["Q-02"], estimate: null, acceptance: [] },
  ]);
});

test("templates parse to an example with no rights errors", () => {
  const read = (n) => fs.readFileSync(new URL(`../templates/${n}`, import.meta.url), "utf8");
  assert.deepEqual(parseSpec(read("spec.md")).rightsErrors, []);
  assert.equal(parseSpec(read("spec.md")).requirements.length, 1);
  assert.equal(parseRoadmap(read("roadmap.md")).length, 1);
});
```

(`dependsRaw` keeps a multi-word entry as one token: `Depends` splits on commas only, `Scope` on commas and spaces.)

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/project.test.mjs`
Expected: FAIL (module not found).

- [ ] **Step 3: Write the two templates and `parseSpec`, `parseRoadmap`, `readProject`** per the Interfaces block and the parsing rules. Templates use the shapes above with the placeholder text shown; the spec template keeps every heading of spec § 4.2.

- [ ] **Step 4: Run**

Run: `node --test test/project.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add templates/spec.md templates/roadmap.md scripts/lib/project.mjs test/project.test.mjs
git commit -m "feat: spec and roadmap templates and parsers"
```

### Task 2: Project lint, wired into `memory lint`

**Files:**
- Modify: `scripts/lib/project.mjs`
- Modify: `scripts/lib/memory.mjs` (`lintMemory`, after rule 6)
- Test: `test/project.test.mjs`, `test/memory.test.mjs`

**Interfaces:**
- Consumes: `parseSpec`, `parseRoadmap`, `readProject` (Task 1).
- Produces: `lintProject(root): string[]` (problems, empty when there is no spec or no roadmap), and `lintProjectText(specText, roadmapText): string[]` (the same on strings, for tests). `lintMemory` appends each problem with the suffix ` (rule 7)`.

Problems, exact wording (ids and phases in the order found):
- `docs/spec.md: requirement <id> is listed twice`
- `docs/spec.md: requirement <id> has no auto acceptance check; every requirement needs at least one test or command`
- `docs/roadmap.md: requirement <id> is in no phase and not under "Out of scope" in docs/spec.md`
- `docs/roadmap.md: requirement <id> is in phase <a> and phase <b>; a requirement belongs to one phase`
- `docs/roadmap.md: requirement <id> is in phase <n> and under "Out of scope" in docs/spec.md`
- `docs/roadmap.md: phase <n> scope names <id>, which docs/spec.md does not define`
- `docs/roadmap.md: phase <n> is defined twice`
- `docs/roadmap.md: phase <n> depends on "<token>", which is not a phase of this roadmap` (also for itself)
- `docs/roadmap.md: phases <a> -> <b> -> <a> depend on each other`
An out-of-scope requirement needs no auto check.

- [ ] **Step 1: Write the failing tests**

In `test/project.test.mjs`, reusing `SPEC` and `ROADMAP` from Task 1 as the base and editing them per case:

```js
import { lintProjectText } from "../scripts/lib/project.mjs";
const GOOD_ROADMAP = ROADMAP.replace("Scope: R4", "Scope: R4").replace("Depends: Phase 1, spike S1", "Depends: Phase 1");
const GOOD_SPEC = SPEC.replace("| R3 | Sync | - | - |", "| R3 | Sync | - | - |\n| R4 | Export | export_test | - |");

test("lintProjectText: a consistent spec and roadmap have no problems", () => {
  assert.deepEqual(lintProjectText(GOOD_SPEC, GOOD_ROADMAP), []);
});

test("lintProjectText: each inconsistency is named", () => {
  const p = (spec, roadmap) => lintProjectText(spec, roadmap);
  assert.deepEqual(p(GOOD_SPEC.replace("| R2 | Delete a note | notes_delete_test | - |", "| R2 | Delete a note | - | by eye |"), GOOD_ROADMAP),
    ["docs/spec.md: requirement R2 has no auto acceptance check; every requirement needs at least one test or command"]);
  assert.deepEqual(p(GOOD_SPEC + "", GOOD_ROADMAP.replace("Scope: R1, R2", "Scope: R1")),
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
});
```

In `test/memory.test.mjs`: one test that a project with a spec lacking an auto check for `R1` and a matching roadmap makes `lintMemory(dir).problems` contain exactly that problem with ` (rule 7)` appended, and one that a project with no `docs/spec.md` has no rule 7 problem.

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/project.test.mjs test/memory.test.mjs`
Expected: FAIL (`lintProjectText` is not exported; no rule 7).

- [ ] **Step 3: Implement** `lintProjectText`, `lintProject` and the `lintMemory` call. Cycle detection: depth-first over `depends`, reporting each cycle once, starting from its lowest phase number.

- [ ] **Step 4: Run**

Run: `node --test test/project.test.mjs test/memory.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/project.mjs scripts/lib/memory.mjs test/project.test.mjs test/memory.test.mjs
git commit -m "feat: lint spec and roadmap consistency (memory lint rule 7)"
```

### Task 3: Config fields

**Files:**
- Modify: `scripts/lib/config.mjs` (`DEFAULT_CONFIG.run`, `ENUMS`)
- Modify: `docs/config.md` (the `run` table)
- Test: `test/config.test.mjs`

**Interfaces:**
- Produces: `config.run.projectBudgetTokens: number` (default `0`), `config.run.spikes: "ask" | "auto"` (default `"ask"`).

- [ ] **Step 1: Write the failing test**

```js
test("run.projectBudgetTokens and run.spikes: defaults and validation", () => {
  assert.equal(DEFAULT_CONFIG.run.projectBudgetTokens, 0);
  assert.equal(DEFAULT_CONFIG.run.spikes, "ask");
  const bad = load({ run: { spikes: "always", projectBudgetTokens: "many" } });
  assert.equal(bad.ok, false);
  assert.ok(/run\.spikes must be one of "ask", "auto"/.test(bad.error));
  assert.ok(/run\.projectBudgetTokens/.test(bad.error));
  assert.equal(load({ run: { spikes: "auto", projectBudgetTokens: 5 } }).config.run.spikes, "auto");
});
```

(`load(obj)` stands for the file's existing way of writing a config to a temp project and calling `loadConfig`; use the helper that is there.)

- [ ] **Step 2: Run** `node --test test/config.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Add the two defaults and the enum; add two rows to `docs/config.md`** with the meanings from spec § 5.13.
- [ ] **Step 4: Run** `node --test test/config.test.mjs` — Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add scripts/lib/config.mjs docs/config.md test/config.test.mjs
git commit -m "feat: run.projectBudgetTokens and run.spikes"
```

### Task 4: Approval file and status

**Files:**
- Modify: `scripts/lib/project.mjs`
- Test: `test/project.test.mjs`

**Interfaces:**
- Consumes: `readProject`, `lintProject`, `SPEC_PATH`.
- Produces:
  - `APPROVAL_PATH = ".darkforge/approval.json"`.
  - `specHash(text): string` — SHA-256 hex of the text with `\r\n` replaced by `\n`.
  - `readApproval(root): { id: string, approvedAt: string, files: Record<string,string>, changes: string[] } | null` (null when missing or not valid JSON of that shape).
  - `approvalStatus(root): { state: "none" | "valid" | "changed", approval, changed: string[] }` — `changed` lists the paths whose hash differs or that are missing.
  - `writeApproval(root, now = new Date()): approval` — writes the file with `id` `A1` (or `A<n+1>` when an approval exists), `approvedAt` ISO time, `files: { "docs/spec.md": specHash(...) }`, `changes` carried over; JSON with 2-space indent and a trailing newline.
  - `rightsToConfig(rights): { run: { allowPush, projectBudgetTokens, spikes }, git: { autoMerge } }`.
  - `applyRights(root, rights): void` — merges that patch into `.darkforge/config.json`, keeping every other field and the file's key order.

- [ ] **Step 1: Write the failing tests**

```js
test("specHash ignores line endings and nothing else", () => {
  assert.equal(specHash("a\r\nb\r\n"), specHash("a\nb\n"));
  assert.notEqual(specHash("a\nb\n"), specHash("a\nb \n"));
  assert.match(specHash(""), /^[0-9a-f]{64}$/);
});

test("approval: none, valid, changed; a second approval gets the next id", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP); // writes .darkforge/config.json, docs/spec.md, docs/roadmap.md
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

test("a damaged approval file counts as none", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP);
  fs.writeFileSync(path.join(root, ".darkforge", "approval.json"), "{ not json");
  assert.equal(approvalStatus(root).state, "none");
});

test("applyRights writes only the four permissions", (t) => {
  const root = tmpProject(t, GOOD_SPEC, GOOD_ROADMAP, { project: { name: "demo" }, run: { budgetTokens: 7 } });
  applyRights(root, parseSpec(GOOD_SPEC).rights);
  const c = JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "config.json"), "utf8"));
  assert.deepEqual(c.run, { budgetTokens: 7, allowPush: true, projectBudgetTokens: 2500000, spikes: "auto" });
  assert.deepEqual(c.git, { autoMerge: false });
  assert.equal(c.project.name, "demo");
});
```

- [ ] **Step 2: Run** `node --test test/project.test.mjs` — Expected: FAIL (functions not exported).
- [ ] **Step 3: Implement** the functions of the Interfaces block. Write files through `scripts/lib/atomic.mjs`'s atomic write if it exports one that fits; otherwise `fs.writeFileSync`.
- [ ] **Step 4: Run** `node --test test/project.test.mjs` — Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add scripts/lib/project.mjs test/project.test.mjs
git commit -m "feat: project approval file, status and permissions"
```

### Task 5: `darkforge project approve` and `project status`

**Files:**
- Modify: `scripts/lib/project.mjs` (`approveProject`, `projectCommand`)
- Modify: `scripts/lib/task.mjs` (plan-branch guard)
- Modify: `scripts/darkforge.mjs` (register `project`)
- Test: `test/project.test.mjs`, `test/task.test.mjs`, `test/cli.test.mjs`

**Interfaces:**
- Consumes: `startTask(root, id, slug, { noPush })` from `task.mjs`; `finishTask(root, id, { title, noPush })` from `flow.mjs` (returns `{ ok, message }`); `writeApproval`, `applyRights`, `approvalStatus`, `lintProject`, `readProject` (Tasks 1, 2, 4).
- Produces:
  - `task.mjs`: `planBranchViolations(changed, constraintsPath, extra = [])` — paths in `extra` are also allowed; the guard in the pre-merge check applies to `P<digits>` on `task/<id>-plan` as today, and to id `P0A` on `task/P0A-approve` with `extra = [".darkforge/approval.json", ".darkforge/config.json"]`.
  - `approveProject(root, deps = {}): { ok: boolean, message: string }`; `deps.start`, `deps.finish`, `deps.now` default to the real ones (tests inject fakes).
  - `projectCommand(args, ctx): Promise<number>` — `approve` (exit 0 on ok, 1 otherwise, message on stdout or stderr) and `status` (prints `approval: none`, `approval: valid (<id>, <approvedAt>)` or `approval: changed (<paths>)`; exit 0 only for valid). Anything else prints `usage: darkforge project approve | status` and returns 1.

`approveProject` order, refusing with the first failure and changing nothing before step 6:
1. `docs/spec.md` and `docs/roadmap.md` exist — else `refused: docs/spec.md and docs/roadmap.md are needed; run /darkforge:plan-project`.
2. `lintProject(root)` is empty — else `refused: the project documents are not consistent:` plus the problems.
3. `parseSpec(...).rightsErrors` is empty — else `refused:` plus the errors.
4. `approvalStatus(root).state !== "valid"` — else `already approved (<id>); nothing to do` with `ok: true`.
5. Current branch is `git.baseBranch` and `git status --porcelain` is empty — else `refused: approve runs on a clean <base> branch (current: <branch>)`.
6. `start(root, "P0A", "approve")`; `writeApproval`; `applyRights`; append `| P0A | task/P0A-approve | darkforge | - | done | - |` to `memory-bank/progress.md`; replace the body of `## Where we are` in `memory-bank/activeContext.md` with `Project approved (<id>) on <date>. <n> phases, <m> requirements.`; `git add` the two `.darkforge/` files and commit `docs: project approval <id>`; `finish(root, "P0A", { title: "Project approval" })`. A failing `finish` returns its message with `ok: false` (the branch stays for the owner to fix and re-run `darkforge task finish P0A --title "Project approval"`).

- [ ] **Step 1: Write the failing tests**

`test/task.test.mjs`:
```js
test("planBranchViolations: extra paths are allowed only when passed", () => {
  const changed = [".darkforge/approval.json", ".darkforge/config.json", "memory-bank/progress.md", ".darkforge/state.json"];
  assert.deepEqual(planBranchViolations(changed, "docs/plans/constraints.md"), [".darkforge/approval.json", ".darkforge/config.json", ".darkforge/state.json"]);
  assert.deepEqual(planBranchViolations(changed, "docs/plans/constraints.md", [".darkforge/approval.json", ".darkforge/config.json"]), [".darkforge/state.json"]);
});
```
plus, next to the existing end-to-end plan-branch test in that file (`idProject` helper): a `P0A` branch `task/P0A-approve` that changes `src/a.js` is refused with `a plan branch may change only`, and one that changes only `.darkforge/approval.json` and the memory files passes the guard.

`test/project.test.mjs`, with a real git repository made by the file's `tmpProject` (git init, base branch `main`, `git.remote: null`, everything committed) and fake `start`/`finish` that record their calls and return `{ ok: true, message: "merged" }`:
```js
test("approveProject refuses, in order, and changes nothing", (t) => { /* five cases of the list above; after each: no .darkforge/approval.json, start not called */ });
test("approveProject writes approval, permissions and memory rows between start and finish", (t) => {
  /* calls === ["start P0A approve", "finish P0A Project approval"]; approval.json state valid; config has the rights;
     progress.md ends with the P0A row; activeContext says "Project approved (A1)"; HEAD commit subject "docs: project approval A1" */
});
test("approveProject on an approved, unchanged project is a no-op", (t) => { /* ok true, message starts "already approved (A1)", start not called */ });
```
Write each case out in full in the test file; the comments above state the assertions.

`test/cli.test.mjs`: `darkforge project` with no sub-command prints the usage line and returns 1; `project status` in a project with no approval prints `approval: none\n` and returns 1.

- [ ] **Step 2: Run** `node --test test/project.test.mjs test/task.test.mjs test/cli.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Implement** the guard change, `approveProject`, `projectCommand`, and the registry entry `project: projectCommand` in `scripts/darkforge.mjs`.
- [ ] **Step 4: Run** the three files — Expected: PASS. Then one real run without fakes in a temp repository (in the test file, `git.remote: null`, a gate command that prints the success marker): `approveProject(root)` ends with `ok: true`, the base branch has `.darkforge/approval.json`, and `approvalStatus(root).state === "valid"`.
- [ ] **Step 5: Commit**

```bash
git add scripts/lib/project.mjs scripts/lib/task.mjs scripts/darkforge.mjs test/project.test.mjs test/task.test.mjs test/cli.test.mjs
git commit -m "feat: darkforge project approve and status"
```

### Task 6: `grill` project mode

**Files:**
- Modify: `skills/grill/SKILL.md`
- Test: `test/skills.test.mjs`

**Interfaces:**
- Consumes: spec headings and the Requirements table shape of Task 1.
- Produces: a `## Project mode` section that `plan-project` (Task 8) loads by name.

- [ ] **Step 1: Write the failing test**

```js
test('grill: project mode covers the whole project and writes answers as it goes', () => {
  const t = read('grill');
  for (const s of ['## Project mode', 'docs/spec.md', 'at least one automated check', '`manual`', 'Decision rights', 'Security sketch', 'spike candidate', 'as it is given'])
    assert.ok(t.includes(s), `grill lacks "${s}"`);
});
```

- [ ] **Step 2: Run** `node --test test/skills.test.mjs` — Expected: FAIL on `## Project mode`.
- [ ] **Step 3: Add `## Project mode`** to the skill: the ten coverage items of spec § 4.1, in that order, one line each; the stop rule ("ends only when every item is answered by the owner, answered by the repo, or recorded as a `Q-NN`"); "write each answer into its section of `docs/spec.md` as it is given, so the interview can stop and continue"; requirements go into the table as `R<n>` rows with at least one automated check each, person-only checks marked `manual`; the five `Decision rights` lines with their allowed values. The file must stay within 4600 bytes: it is 3079 now; tighten existing wording if needed without removing a rule.
- [ ] **Step 4: Run** `node --test test/skills.test.mjs` — Expected: PASS (size and forbidden-word checks included).
- [ ] **Step 5: Commit**

```bash
git add skills/grill/SKILL.md test/skills.test.mjs
git commit -m "feat: grill project mode"
```

### Task 7: Prototype for the whole roadmap, and the walkthrough

**Files:**
- Modify: `skills/prototype/SKILL.md` (`ui mode`)
- Test: `test/skills.test.mjs`

- [ ] **Step 1: Write the failing test**

```js
test('prototype: ui mode can cover the whole project', () => {
  const t = read('prototype');
  for (const s of ['docs/prototypes/project/', 'docs/spec.md', '## Walkthrough']) assert.ok(t.includes(s), `prototype lacks "${s}"`);
});
```

- [ ] **Step 2: Run** `node --test test/skills.test.mjs` — Expected: FAIL.
- [ ] **Step 3: Edit `ui mode`**: called from `plan-project`, the brief goes to `docs/prototypes/project/README.md`, its `R#` are the spec's requirement ids (not renumbered) and it covers the flows of every roadmap phase; the work happens on `task/P0-plan`. Add: a project with no screens gets no HTML; instead the caller writes the spec's `## Walkthrough` (per flow: sample commands or API calls with expected output, failures included; written, not executed). The file is 4035 bytes: tighten wording to stay within 4600.
- [ ] **Step 4: Run** `node --test test/skills.test.mjs` — Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add skills/prototype/SKILL.md test/skills.test.mjs
git commit -m "feat: prototype covers the whole roadmap; walkthrough for projects without screens"
```

### Task 8: The `plan-project` skill

**Files:**
- Create: `skills/plan-project/SKILL.md`
- Modify: `skills/plan-phase/SKILL.md` (step 1, input)
- Modify: `test/skills.test.mjs` (`USER` list, the "exactly the nine skills" test name and count)
- Test: `test/skills.test.mjs`

**Interfaces:**
- Consumes: `grill` `## Project mode` (Task 6), `prototype` `ui`/`spike` modes (Task 7), `df project approve` / `df project status` (Task 5), `df task start P0 plan`, `df task finish P0 --title "Project plan"`, `df memory lint` rule 7 (Task 2), templates (Task 1).

- [ ] **Step 1: Write the failing tests**

Add `'plan-project'` to `USER`, rename the count test to "exactly the ten skills exist", and add:

```js
test('plan-project: interview, documents, prototype, spikes, approval, in that order', () => {
  const t = read('plan-project');
  const order = ['df task start P0 plan', 'project mode', 'templates/spec.md', 'templates/roadmap.md', 'docs/prototypes/project/', 'spike', 'df memory lint', 'AskUserQuestion', 'df task finish P0 --title "Project plan"', 'df project approve'];
  let at = -1;
  for (const s of order) { const i = t.indexOf(s, at + 1); assert.ok(i > at, `plan-project lacks "${s}" after the previous step`); at = i; }
  for (const s of ['never `git add -A`', 'exactly one phase', 'Estimate', 'df run --all']) assert.ok(t.includes(s), `plan-project lacks "${s}"`);
});

test('plan-phase: a roadmap section is the input when the project has a roadmap', () => {
  assert.ok(read('plan-phase').includes('docs/roadmap.md'));
});
```

- [ ] **Step 2: Run** `node --test test/skills.test.mjs` — Expected: FAIL (skill missing).
- [ ] **Step 3: Write the skill** (frontmatter `name: plan-project`, a description saying when to use it, `user-invocable: true`; same opening conventions as `plan-phase`: the `df` alias, `ownerLanguage`, "you plan; you do not write product code"). Steps:
  1. Context: memory bank, constraints, existing `docs/spec.md` (a re-run asks only what the owner wants to change), existing phase plans (roadmap lists only phases still to do, numbered after the highest).
  2. Branch: `df task start P0 plan` (stash rule for `docs/superpowers/` as in `plan-phase`).
  3. Interview: copy `templates/spec.md` to `docs/spec.md` if missing; load `grill` in project mode.
  4. Roadmap: copy `templates/roadmap.md`; one section per phase with Goal, Scope, Depends, Blocked by, Estimate, Acceptance, Risk notes; every requirement in exactly one phase or under Out of scope; Depends exact; Estimate from task count and risk (a stated guess, corrected during the run).
  5. Prototype: screens -> `prototype` skill, ui mode, brief at `docs/prototypes/project/`; no screens -> write `## Walkthrough`.
  6. Spikes: for each unknown from the interview that decides the roadmap's shape, offer a spike (`prototype` skill, spike mode); unspiked unknowns become `Q-NN` or risk notes with the phases they block.
  7. Check: `df memory lint` must print `memory: ok`; fix what it names.
  8. Approval: show the summary (phases, requirement count, open questions, permissions, files to open) and ask with `AskUserQuestion`. On no: change what the owner names and ask again.
  9. Record and merge: memory-bank rows as `plan-phase` step 6 with id `P0`; stage only `docs/spec.md docs/roadmap.md docs/prototypes docs/spikes` (never `git add -A` or `.`); commit `docs: project plan`; `df task finish P0 --title "Project plan"`; then `df project approve`.
  10. Tell the owner: what was approved, open questions and the phases they block, and that `df run --all` (a later release) or `/darkforge:plan-phase` for the first phase is next.
  Within 4600 bytes.
  `plan-phase` step 1: add one sentence: when `docs/roadmap.md` exists, the input for phase N is its `## Phase N` section and the requirements it names in `docs/spec.md`; ask the owner only what those do not settle. Keep the file within 4600 bytes (4139 now).
- [ ] **Step 4: Run** `node --test test/skills.test.mjs` — Expected: PASS.
- [ ] **Step 5: Commit**

```bash
git add skills/plan-project/SKILL.md skills/plan-phase/SKILL.md test/skills.test.mjs
git commit -m "feat: plan-project skill"
```

### Task 9: Docs

**Files:**
- Modify: `docs/user-guide.md` (commands table; new section "Planning a whole project" after the planning section; `memory lint` rule 7 and rule 6 where rules are described)
- Modify: `README.md` (workflow list), `CHANGELOG.md` (`## [Unreleased]` → `### Added`)
- Modify: `docs/testing/e2e-checklist.md` (a manual run of `/darkforge:plan-project` on the demo project: interview, lint, approval, `project status`)
- Modify: any test that pins the skills or commands listed in the docs (run the suite to find them)

- [ ] **Step 1: Write the sections.** The user guide section states: what the owner gets (spec, roadmap, prototype or walkthrough), that every requirement needs an automated check and manual ones are collected for later, what approval locks (the spec) and what it does not (roadmap structure, the numeric permissions in the config), how to change the spec later (edit through `/darkforge:plan-project`, approve again), and that running every phase unattended comes in a later release.
- [ ] **Step 2: Run the whole suite**

Run: `node --test`
Expected: PASS, with the same two platform skips as before.

- [ ] **Step 3: Commit**

```bash
git add docs/user-guide.md README.md CHANGELOG.md docs/testing/e2e-checklist.md
git commit -m "docs: planning a whole project"
```
