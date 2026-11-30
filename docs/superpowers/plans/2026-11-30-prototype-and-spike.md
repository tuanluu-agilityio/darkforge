# Prototype and Spike Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `plan-phase` gains an optional UI prototype (before the phase plan) and an optional technical spike (before task packages), and prototype/spike code can never be merged through a plan branch.

**Architecture:** One mechanical guard in `scripts/lib/task.mjs` (plan branches may change only docs); one new agent `prototyper` mapped to the `implement` ledger phase; one new model-only skill `prototype` (modes `ui`, `spike`) loaded by `plan-phase`; small edits to `grill`, `plan-phase`, `task-package-writing` and both reviewer agents. `next-task` is not touched.

**Tech Stack:** Node >= 18 ESM, `node --test`, no dependencies; Markdown skills and agents.

**Spec:** `docs/superpowers/specs/2026-11-30-prototype-and-spike-design.md`

## Global Constraints

- Node >= 18, no dependencies, `node --test`; Windows, macOS, Linux.
- Skill files: at most 4600 bytes, must contain `ownerLanguage`, no forbidden words (`fable`, `dark clipboard`, `darkshot`, `clipboard`) — `test/skills.test.mjs`.
- Agent files: at most 2560 bytes (lower-cased), no forbidden words (above plus `cargo`) — `test/agents.test.mjs`.
- Plugin files are written in English.
- `next-task`, `builder`, gate and ledger phases stay unchanged (no new ledger phase).
- Version after this plan: `0.6.0`.

## Review Focus

1. A plan branch whose diff has a path that merely starts with `docs` (`docs-old/x`, `docsx.md`) must be refused, not allowed — Task 1 test `plan branch: lookalike prefixes are refused`.
2. `constraintsPath` written as `./rules/c.md` or `rules\c.md` (Windows) must still match git's `rules/c.md` — Task 1 test `plan branch: constraintsPath is normalised`.
3. A task whose slug happens to be `plan` (`task/12-plan`) or the phase review (`task/P3R-review`) must not get the plan guard — Task 1 test `plan guard applies only to task/P<N>-plan`.
4. A spike's worktree left behind makes the tree dirty and `task finish` refuse; the skill must remove worktree and branch right after Findings — Task 3 test `prototype skill: spike cleanup and access`.
5. Prototype skill size: both modes plus coverage check must fit 4600 bytes — Task 3 size test (existing loop) covers it.

---

### Task 1: Plan-branch guard in `task finish`/`task merge`

**Files:**
- Modify: `scripts/lib/task.mjs` (`checkPreconditions`, new exported helper)
- Test: `test/task.test.mjs`

**Interfaces:**
- Produces: `export function planBranchViolations(changed: string[], constraintsPath: string): string[]` in `scripts/lib/task.mjs` — returns the changed paths not allowed on a plan branch, in input order, empty strings ignored.
- Allowed: path starts with `docs/` or `memory-bank/`, or equals the normalised `constraintsPath` (backslashes → `/`, leading `./` removed).
- A branch is a plan branch when `id` matches `/^P\d+$/` and the branch is exactly `task/${id}-plan`.
- Refusal message: `refused: a plan branch may change only docs/, memory-bank/ and <constraintsPath>; also changed: <p1>, <p2>` (`<constraintsPath>` normalised).

- [ ] **Step 1: Write the failing tests** in `test/task.test.mjs` (import `planBranchViolations`). Use the existing `project()` / `fake()` helpers; for branch, override `"git branch --show-current"`.

```js
test("planBranchViolations: docs, memory-bank and constraintsPath allowed", () => {
  assert.deepEqual(planBranchViolations(["docs/plans/phase-3-x.md", "docs/prototypes/phase-3/index.html", "memory-bank/progress.md", "rules/c.md", ""], "rules/c.md"), []);
  assert.deepEqual(planBranchViolations(["src/a.js", "docs/x.md", "package.json"], "docs/plans/constraints.md"), ["src/a.js", "package.json"]);
});
test("plan branch: lookalike prefixes are refused", () => {
  assert.deepEqual(planBranchViolations(["docs-old/x", "docsx.md", "memory-bankx/a"], "docs/plans/constraints.md"), ["docs-old/x", "docsx.md", "memory-bankx/a"]);
});
test("plan branch: constraintsPath is normalised", () => {
  assert.deepEqual(planBranchViolations(["rules/c.md"], "./rules/c.md"), []);
  assert.deepEqual(planBranchViolations(["rules/c.md"], "rules\\c.md"), []);
});
test("merge refused: plan branch changes a non-doc file", () => {
  const root = project({ remote: null, baseBranch: "main" }, { task: "P3" });
  const f = fake({
    "git branch --show-current": { stdout: "task/P3-plan\n" },
    "git diff --name-only main...HEAD": { stdout: MB_DIFF },   // includes src/a.rs
  });
  const r = mergeTask(root, "P3", { title: "Phase 3 plan" });
  assert.equal(r.ok, false);
  assert.match(r.message, /a plan branch may change only docs\/, memory-bank\/ and docs\/plans\/constraints\.md; also changed: src\/a\.rs/);
  assert.ok(!f.lines().some((l) => l.startsWith("git merge") || l.startsWith("git switch")));
});
test("merge: plan branch with docs only merges", () => {
  // same setup, diff = "docs/plans/phase-3-x.md\ndocs/spikes/P3-api.md\nmemory-bank/activeContext.md\nmemory-bank/progress.md\n"
  // expect r.ok === true and a "git merge --no-ff task/P3-plan ..." line
});
test("plan guard applies only to task/P<N>-plan", () => {
  // for [["12","task/12-plan"],["P3R","task/P3R-review"]] with MB_DIFF (has src/a.rs): mergeTask(...).ok === true
});
```

- [ ] **Step 2: Run** `node --test test/task.test.mjs` — Expected: the new tests FAIL (`planBranchViolations` is not exported); existing tests pass.

- [ ] **Step 3: Implement** `planBranchViolations` and call it in `checkPreconditions` right after the memory-bank check, reusing the `changed` list (no extra git call, so `PRECHECKS` sequences stay as they are). Read `constraintsPath` with `loadConfig(root)` (default `docs/plans/constraints.md` comes from config defaults).

- [ ] **Step 4: Run** `node --test` — Expected: all tests PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/task.mjs test/task.test.mjs
git commit -m "feat(task): plan branches may change only docs, memory bank and constraints"
```

---

### Task 2: `prototyper` agent, ledger phase, reviewer check

**Files:**
- Create: `agents/prototyper.md`
- Modify: `scripts/lib/guard.mjs:111` (`PHASE_OF`), `agents/reviewer.md`, `agents/security-reviewer.md`
- Test: `test/agents.test.mjs`, `test/guard.test.mjs`

**Interfaces:**
- Produces: agent `darkforge:prototyper` (frontmatter `name: prototyper`, `model: sonnet`, no `tools:` line = all tools); `dispatchPhase({ subagent_type: "darkforge:prototyper" }) === "implement"`.

- [ ] **Step 1: Write the failing tests**
  - `test/agents.test.mjs`: add `'prototyper'` to `NAMES`; rename `'all six agent files exist'` to `'all seven agent files exist'`; new test `prototyper: throwaway rules` asserting the file text contains each of: `no tests`, `no gate`, `docs/prototypes/`, `Requirements to show`, `Assumptions`, `Not shown`, `## Access`, `stop rule`, `never create, switch, merge or push branches`.
  - Same file: test `reviewers: prototype code is never shipped` asserting `reviewer.md` and `security-reviewer.md` each contain `docs/prototypes/`.
  - `test/guard.test.mjs`: in `dispatchPhase` test add `"prototyper"` to the implementer loop.

- [ ] **Step 2: Run** `node --test test/agents.test.mjs test/guard.test.mjs` — Expected: FAIL (file missing, phase null).

- [ ] **Step 3: Implement**
  - `PHASE_OF` gains `prototyper: "implement"`.
  - `agents/prototyper.md` per spec §5.5 and the UI rules of §5.2: throwaway (no tests, no gate, no product-code commits; never create, switch, merge or push branches; never dispatch subagents). UI mode: write only under the named `docs/prototypes/phase-N/`; static HTML/CSS/JS, invented data, no network, no build step; every flow clickable; empty/loading/error states; skills in order (brief's `## Skills` required — stop if missing; else a general UI/design skill if present, a charting skill for charts; else these rules); cover every `R#`; record each open point as `A<n>` and label it on screen; report `R# → file / screen` table, `Not shown` with reasons, `Assumptions`, skills used. Spike mode: work only in the worktree or temporary directory; use only what the spike file's `## Access` allows (otherwise local or public stand-ins, said in the report); answer the `## Question`; obey the stop rule (at most 3 approaches); report answer, evidence with real command output, recommended interface/limits/values, at most ~30 lines of snippets, risks. Keep ≤ 2560 bytes.
  - `reviewer.md` and `security-reviewer.md` step 4: add "product code does not import, ship or copy files from `docs/prototypes/` or spike snippets without the package's tests covering them".

- [ ] **Step 4: Run** `node --test` — Expected: all PASS (including size budgets).

- [ ] **Step 5: Commit**

```bash
git add agents scripts/lib/guard.mjs test/agents.test.mjs test/guard.test.mjs
git commit -m "feat(agents): prototyper agent for throwaway prototypes and spikes"
```

---

### Task 3: `prototype` skill and planning skill changes

**Files:**
- Create: `skills/prototype/SKILL.md`
- Modify: `skills/plan-phase/SKILL.md`, `skills/grill/SKILL.md`, `skills/task-package-writing/SKILL.md`
- Test: `test/skills.test.mjs`

**Interfaces:**
- Consumes: agent `darkforge:prototyper` (Task 2); plan-branch guard (Task 1) as the backstop the skill names.
- Produces: skill `prototype` (`user-invocable: false`), modes `ui` and `spike`; files `docs/prototypes/phase-N/README.md` (sections `## Requirements to show`, `## Sample data`, `## Out of scope`, optional `## Skills`, later `## Decisions`) and `docs/spikes/P<N>-<slug>.md` (sections `## Question`, `## Why`, `## Access`, `## Stop rule`, later `## Findings`).

- [ ] **Step 1: Write the failing tests** in `test/skills.test.mjs`:
  - `MODEL_ONLY` gains `'prototype'`; rename `'exactly the eight skills exist'` → `'exactly the nine skills exist'`.
  - `prototype skill: ui brief and coverage` — text contains `Requirements to show`, `Sample data`, `Out of scope`, `## Skills`, `routing.low.implementer.model`, `Not shown`, `Assumptions`, `does not count`, `3 owner rounds`, `## Decisions`, `AskUserQuestion`.
  - `prototype skill: spike cleanup and access` — contains `## Question`, `## Why`, `## Access`, `## Stop rule`, `## Findings`, `isolation: "worktree"`, `git worktree remove --force`, `git branch -D`, `Q-NN`, `never merged`.
  - `plan-phase: optional prototype and spike` — contains `prototype` skill name with `ui` and `spike`, `superpowers plan` rule (prototype not offered), and the staging line contains `docs/prototypes` and `docs/spikes`.
  - `grill: UI and unknowns checks` — requirements mode contains `UI prototype recommended`; plan mode contains `6. Unknowns`.
  - `task-package-writing: prototype is reference` — contains `docs/prototypes/` and `never "match the prototype"`.

- [ ] **Step 2: Run** `node --test test/skills.test.mjs` — Expected: FAIL.

- [ ] **Step 3: Write the skills**
  - `skills/prototype/SKILL.md`: spec §5.2 (UI) and §5.3 (spike) as orchestrator steps; owner consent via `AskUserQuestion` naming agent, model and (spike) the `## Access` line; spike model `routing.<risk>.implementer.model` (highest risk of the tasks it informs); fallback temp directory outside the repo when worktree isolation is unavailable; inconclusive → `Q-NN`, raise risk, or separate discovery phase (owner's choice); after findings, update the phase plan. Under 4600 bytes.
  - `plan-phase`: after `grill` requirements (step 2): if the summary says `UI prototype recommended: yes`, offer it and load `prototype` in `ui` mode; with a superpowers plan as input do not offer it (owner may ask; on conflict the owner decides before step 3). After step 4: for each unknown `grill` lists, offer a spike, load `prototype` in `spike` mode, update the plan. Step 6 staging: `git add docs/plans docs/tasks docs/prototypes docs/spikes`; note that `task finish` refuses non-doc files on the plan branch. Stay under 4600 bytes.
  - `grill`: requirements item `6. UI`; summary ends with `UI prototype recommended: yes/no` and one reason. Plan mode check `6. Unknowns` per spec §5.4; end list includes spike candidates with their question.
  - `task-package-writing`: Read first may cite `docs/prototypes/phase-N/README.md § Decisions` and `docs/spikes/P<N>-<slug>.md § Findings`; rule: a prototype is a visual reference, the package states exact requirements and tests, never "match the prototype", no code copied from prototypes or spikes.

- [ ] **Step 4: Run** `node --test` — Expected: all PASS (sizes included).

- [ ] **Step 5: Commit**

```bash
git add skills test/skills.test.mjs
git commit -m "feat(skills): optional UI prototype and technical spike in plan-phase"
```

---

### Task 4: Docs and release 0.6.0

**Files:**
- Modify: `docs/user-guide.md` (new `## Prototypes and spikes` after `## Daily flow`), `CHANGELOG.md`, `README.md` only if it lists skills or agents, `.claude-plugin/plugin.json`, `package.json`, `site/index.html:541` (`v0.5.0` → `v0.6.0`), `test/smoke.test.mjs:9,12`

- [ ] **Step 1: Update the failing test first**: `test/smoke.test.mjs` expects `0.6.0` (title and assertion). Run `node --test test/smoke.test.mjs` — Expected: FAIL.
- [ ] **Step 2: Bump** `version` to `0.6.0` in `plugin.json` and `package.json`, and the site fact. Run — Expected: PASS.
- [ ] **Step 3: User guide** section: when a UI prototype is offered and what it produces (approved files under `docs/prototypes/phase-N/`, decisions); when a spike runs (an unknown `grill` finds), the owner's consent and access, Findings in `docs/spikes/`, code never kept; the plan-branch rule. ≤ 25 lines. If `README.md` lists skills/agents, add `prototype` / `prototyper`.
- [ ] **Step 4: CHANGELOG** `## [0.6.0] - <release date>` with Added (prototype skill, prototyper agent, grill checks) and Changed (`task finish`/`task merge` refuse a `task/P<N>-plan` branch that changes files outside `docs/`, `memory-bank/` and `constraintsPath`).
- [ ] **Step 5: Run** `node --test` — Expected: all PASS.
- [ ] **Step 6: Commit**

```bash
git add docs/user-guide.md CHANGELOG.md README.md .claude-plugin/plugin.json package.json site/index.html test/smoke.test.mjs
git commit -m "release: 0.6.0"
```
