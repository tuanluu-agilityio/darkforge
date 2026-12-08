# Failed Phase Review Status Fix Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A phase review that finds blocking defects is recorded as `changes required`, so its fix tasks are picked next and the phase is reviewed again, instead of the phase silently counting as reviewed.

> Executed 2026-12-08. After the final review, rule 6 was narrowed to the review being recorded (`falseReview(root, id)` instead of `falseReviews(root)`), and the skill records `changes required` only when fix tasks were added.

**Architecture:** `nextTask` already counts a phase as reviewed only when a `P<N>R*` row is exactly `done`; the fault is that the `phase-review` skill always writes `done`. The skill is corrected, `df memory lint` gains a rule that refuses a `done` review row while the phase has open tasks (so `task finish` stops the wrong record), tests pin `nextTask`'s behaviour for the new status, and the dashboard shows it.

**Tech Stack:** Node >= 18, ES modules, `node --test`, no dependencies. Skills are Markdown.

**Spec:** `docs/superpowers/specs/2026-12-08-whole-project-run-design.md` § 5.4 (delivery step 1 of § 9). This is the first of six plans, one per delivery step; each later plan is written when its step is reached.

## Global Constraints

- The new status text is exactly `changes required` (lowercase in comparisons; `progress.md` statuses are compared lowercased).
- A phase is reviewed only when a `P<N>R*` row has status exactly `done`.
- Review ids stay as today: `P<N>R`, then `P<N>R2`, `P<N>R3`, ... chosen by the skill from existing rows and branches.
- No new dependency. No change to `scripts/lib/next.mjs` behaviour for existing statuses.
- Repo files in English. Dashboard strings carry both languages through the existing `V(en, vi)` helper.
- Work on a branch `fix/phase-review-status` from `main`; never commit on `main`.

## Review Focus

1. A `P<N>R` row `changes required` followed by a later `P<N>R2` row `done`: the phase must count as reviewed (Task 1 test "a failed review followed by a passed one is reviewed").
2. Status written with other case or spacing (`Changes Required`, trailing spaces): must behave as `changes required` (Task 1 test "status case and spacing").
3. A review row `done` while a fix task of the same phase is open, the exact wrong record the old skill produced: lint must name the phase, the review id and the open task ids (Task 2 test "rule 6").
4. A project whose reviewed phases have every task done must not trip the new lint rule, including phases with no review row at all (Task 2 test "rule 6 does not fire").
5. An older project where a phase plan gained a task after an honest `done` review (the owner added work by hand): the lint message must say how to fix it, not only that it is wrong (Task 2, message text).

---

### Task 1: Pin `nextTask` for a failed review

**Files:**
- Test: `test/next.test.mjs`
- Modify: `scripts/lib/next.mjs` (only if a test fails)

**Interfaces:**
- Consumes: `nextTask(root, { skipped }?)` from `scripts/lib/next.mjs`; the test file's `project(t, { rows, planFile })` helper and `PLAN` constant.
- Produces: nothing new. Later tasks rely on: a `P<N>R*` row with any status other than `done` leaves the phase unreviewed.

- [ ] **Step 1: Add the tests**

Add a plan with a fix task and four tests to `test/next.test.mjs`:

```js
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
```

- [ ] **Step 2: Run them**

Run: `node --test test/next.test.mjs`
Expected: PASS for all four (they describe behaviour the code already has; they exist so it cannot regress). If any fails, fix `nextTask` so that only an exact lowercase-trimmed `done` on a `P<N>R*` row counts as reviewed, and run again.

- [ ] **Step 3: Commit**

```bash
git add test/next.test.mjs scripts/lib/next.mjs
git commit -m "test: a failed phase review leaves the phase open"
```

### Task 2: Lint rule 6 refuses a `done` review over open tasks

**Files:**
- Modify: `scripts/lib/next.mjs` (export one helper)
- Modify: `scripts/lib/memory.mjs` (`lintMemory`, after rule 5)
- Test: `test/memory.test.mjs`

**Interfaces:**
- Consumes: `phasePlans(root)` from `scripts/lib/dashboard.mjs` (each plan: `{ n, file, tasks: [{ id, deps, ... }] }`); `progressRows` inside `next.mjs`.
- Produces: `falseReviews(root): Array<{ phase: string|number, review: string, open: string[], file: string }>` exported from `scripts/lib/next.mjs`: one entry per phase that has a `P<N>R*` row with status `done` and at least one plan task whose status is not `done`; `review` is the first such row id, `open` the task ids in table order. Used by Task 2 only; the run engine plan (step 3) will reuse it.

- [ ] **Step 1: Write the failing tests**

In `test/memory.test.mjs`, using the file's existing `project(...)` helper extended with a `plan` option that writes `docs/plans/phase-1-core.md` (same table shape as `test/next.test.mjs`'s `PLAN`, tasks 001 and 002):

```js
test("rule 6: a done review over an open task is refused", () => {
  const root = project({ plan: true, progress: row("P1", "done") + row("001", "done") + row("P1R", "done") });
  const r = lintMemory(root);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("phase 1") && p.includes("P1R") && p.includes("002") && p.includes("changes required") && p.includes("(rule 6)")), r.problems.join("\n"));
});

test("rule 6 does not fire: all tasks done, failed review, or no review row", () => {
  for (const progress of [
    row("P1", "done") + row("001", "done") + row("002", "done") + row("P1R", "done"),
    row("P1", "done") + row("001", "done") + row("P1R", "changes required"),
    row("P1", "done") + row("001", "done"),
  ]) {
    assert.deepEqual(lintMemory(project({ plan: true, progress })).problems.filter((p) => p.includes("rule 6")), []);
  }
});
```

`row(id, status)` returns `| ${id} | task/${id}-x | builder | sonnet | ${status} | - |\n` appended under the progress table header.

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/memory.test.mjs`
Expected: the first new test FAILS (no rule 6 problem); the second passes.

- [ ] **Step 3: Implement**

`export function falseReviews(root, plans = phasePlans(root), progress = progressRows(root))` in `scripts/lib/next.mjs`, per the Interfaces block. In `lintMemory`, after the rule 5 loop, push for each entry exactly:

```
${file}: phase ${phase} has open tasks (${open.join(", ")}) but review ${review} is recorded as done; record a review that found blocking defects as "changes required" in memory-bank/progress.md, or mark the tasks done if they are (rule 6)
```

- [ ] **Step 4: Run**

Run: `node --test test/memory.test.mjs test/next.test.mjs`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/next.mjs scripts/lib/memory.mjs test/memory.test.mjs
git commit -m "feat: memory lint refuses a done phase review over open tasks"
```

### Task 3: The `phase-review` skill records a failed review correctly

**Files:**
- Modify: `skills/phase-review/SKILL.md` (steps 2, 4, 6 and the closing line)
- Test: `test/skills.test.mjs`

**Interfaces:**
- Consumes: the status text and rule 6 from Tasks 1 and 2.
- Produces: skill text only.

- [ ] **Step 1: Write the failing test**

```js
test('phase-review: a review with blocking defects is recorded as changes required, not done', () => {
  const t = read('phase-review');
  for (const s of ['changes required', 'review again', 'rule 6']) assert.ok(t.includes(s), `phase-review lacks "${s}"`);
  assert.ok(!/\| <RID> \| task\/<RID>-review \| security-reviewer \| <model> \| done \| - \|/.test(t), 'the progress row template still hard-codes done');
});
```

- [ ] **Step 2: Run to see it fail**

Run: `node --test test/skills.test.mjs`
Expected: FAIL on "changes required".

- [ ] **Step 3: Edit the skill**

- Step 2 (id): say that an earlier review row of any status (`done` or `changes required`) means the next id.
- Step 4 (defects): after the fix tasks are written, state that the phase is not reviewed and that this review is recorded as `changes required`.
- Step 6, the `progress.md` bullet becomes: row `| <RID> | task/<RID>-review | security-reviewer | <model> | <status> | - |` with `<status>` = `done` when the review is `APPROVED` with no blocking defect, `changes required` otherwise; add: `df memory lint` refuses `done` while a task of the phase is open (rule 6).
- Step 6, `activeContext.md` bullet: when blocked, `## Next` = the first fix task, then `/darkforge:phase-review` to review again once the fix tasks are merged.
- Closing line to the owner: when blocked, name the fix tasks and say the phase will be reviewed again after them.
Keep the file's size and style (short imperative lines); do not restate unchanged steps.

- [ ] **Step 4: Run**

Run: `node --test test/skills.test.mjs`
Expected: PASS, including the existing skills tests (size and required-phrase checks).

- [ ] **Step 5: Commit**

```bash
git add skills/phase-review/SKILL.md test/skills.test.mjs
git commit -m "fix: phase-review records a failed review as changes required"
```

### Task 4: Dashboard shows a failed review

**Files:**
- Modify: `scripts/lib/dashboard.mjs` (`collect`, where `p.reviewed` is set)
- Modify: `templates/dashboard.html` (`kindStatus`, the review node's tooltip text near `/darkforge:phase-review`, the review drawer text)
- Test: `test/dashboard.test.mjs`

**Interfaces:**
- Consumes: `collect(root)` and its `phases[]` entries (`reviewed: boolean` today).
- Produces: each phase gains `review: "done" | "changes required" | "none"`: `done` when any `P<N>R*` row is `done`; else `changes required` when any `P<N>R*` row has that status; else `none`. `reviewed` stays (`review === "done"`).

- [ ] **Step 1: Write the failing tests**

Using the file's `project(t)` helper, with `progress.md` rows appended for phase 1:

```js
test("collect: a failed phase review is reported, a later passed one wins", (t) => {
  const root = project(t);
  const add = (id, s) => fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), `| ${id} | task/${id}-review | security-reviewer | opus | ${s} | - |\n`);
  assert.equal(collect(root).phases[0].review, "none");
  add("P1R", "changes required");
  const p = collect(root).phases[0];
  assert.equal(p.review, "changes required");
  assert.equal(p.reviewed, false);
  add("P1R2", "done");
  assert.equal(collect(root).phases[0].review, "done");
});

test("template: the review node has a failed state in both languages", () => {
  const tpl = TPL();
  assert.ok(tpl.includes('"changes required"'));
  assert.ok(tpl.includes("Changes required") && tpl.includes("Cần sửa"));
});
```

(If the helper's phase is not numbered 1 or its plan row differs, adapt the ids to the fixture; the assertions stay.)

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/dashboard.test.mjs`
Expected: FAIL (`review` is undefined; template lacks the strings).

- [ ] **Step 3: Implement**

`collect`: compute `p.review` per the Interfaces block. Template: `kindStatus` returns `"blocked"` for the review node when `p.review === "changes required"` (the existing `.node.blocked` style); its tooltip and drawer read `V("Changes required · fix tasks added; review again after them","Cần sửa · đã thêm task sửa; review lại sau khi xong")`.

- [ ] **Step 4: Run the whole suite**

Run: `node --test`
Expected: PASS, no test skipped that ran before.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/dashboard.mjs templates/dashboard.html test/dashboard.test.mjs
git commit -m "feat: dashboard shows a phase review that requires changes"
```

### Task 5: Docs

**Files:**
- Modify: `CHANGELOG.md` (`## [Unreleased]`, under `### Fixed`)
- Modify: `docs/user-guide.md` (the `/darkforge:phase-review` table row; the `memory lint` description if it lists rules)
- Modify: `README.md` (the line "Each `blocking` defect becomes a new fix task in the phase.")
- Modify: `docs/backlog.md` (drop the `(T11)` line only if this change makes it untrue; otherwise leave it)

- [ ] **Step 1: Write the entries**

CHANGELOG, exact text:

```
- A phase review that found blocking defects was recorded as `done`, so the phase counted as reviewed and its fix tasks were never picked. `phase-review` now records such a review as `changes required`; the fix tasks run next and the phase is reviewed again (`P<N>R2`, ...). `darkforge memory lint` refuses a `done` review while a task of the phase is open (rule 6), and the dashboard marks the review node "Changes required".
```

User guide and README: one sentence each saying the same in the surrounding style.

- [ ] **Step 2: Verify**

Run: `node --test`
Expected: PASS (docs tests, if any, included).

- [ ] **Step 3: Commit**

```bash
git add CHANGELOG.md docs/user-guide.md README.md docs/backlog.md
git commit -m "docs: failed phase review status"
```
