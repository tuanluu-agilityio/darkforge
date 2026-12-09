# Project Engine Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `darkforge run --all` takes an approved project and, phase after phase, plans it, builds its tasks, reviews and verifies it, and goes on until the roadmap is done or only the owner can help.

**Architecture:** Node picks the next step from the roadmap (`projectnext.mjs`) and runs it. Task steps use the existing `doTask`. Phase steps live in a new `projectrun.mjs`, which gets the engine's helpers as one `ctx` object, so `run.mjs` gains only the loop, the waits and the hooks. Model sessions return text in fixed shapes (`report.mjs`); Node writes every memory-bank record (`projectmemory.mjs`).

**Tech Stack:** Node >= 18, ES modules, `node --test`, no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-08-whole-project-run-design.md` §§ 5.1 to 5.3, 5.5, 5.7, 5.8, 6 and the findings in § 7 (delivery step 3 of § 9).

Tasks 1 to 8 give a working `--all`. Tasks 9 to 12 make it fit for long unattended runs. Do not release before Task 12.

## Global Constraints

- `df run`, `df run --once` and the manual skills keep their behaviour, except Task 1 (bug fix) and Task 9 (spec § 5.5 changes every run mode).
- A run never changes `docs/spec.md`. An owner's answer goes to `memory-bank/decisions.md`.
- Node checks every verdict it can: a chief's `CONTINUE` never overrides a failed check or an open blocking defect.
- One phase step or task at a time. Per-phase state is keyed by phase number in `run.phases`.
- Every session is a `claude -p` process through `runSession`. Models: chief `run.chiefModel || routing.high.reviewer.model`; manager, plan checker, phase reviewer `routing.high.reviewer.model`; verifier `routing.low.implementer.model`.
- Prompts name files and sections; only reports and check results are pasted into a prompt.
- Bounds: `memory-bank/chief.md` 80 lines, a handoff 40 lines.
- New `run` fields: `chiefModel` `""`, `waitOnLimit` `true`, `mergeWaitMinutes` `60`, `maxPhaseReviews` `3`.
- Work on branch `feat/project-engine`; never commit on `main`.

Changes to the design, all marked [call] there (Task 12 writes them into the spec):
- The chief reports its log, brief and handoff; Node writes them. The only file a chief may edit is `docs/roadmap.md`.
- A `task/RM<nn>-roadmap` branch is merged only when the roadmap changed. Otherwise it is dropped and the log goes with the phase's plan branch. This saves a gate run and a PR per phase.
- With auto-merge, a whole-project run waits for each PR before it goes on.
- The verifier's list comes from the spec's auto checks (locked by the approval), not from the roadmap's Acceptance lines.
- A plain stop at `run.projectBudgetTokens` comes now, so an approved limit is never ignored. Projection stays in delivery step 5.

Not in this plan: `run.spikes: "auto"` (an unknown becomes a question, as with `"ask"`), lessons, routing notes and `docs/project-report.md` (with cost, step 5), change requests (4), webhook and dashboard controls (6).

## Review Focus

1. PR flow, a task set aside with a question, then another task merges: the run goes on and no record is lost (Task 1).
2. The engine dies at any point of a phase step: the next `--all` continues that step and repeats no merged work (Task 11).
3. A session writes outside its allowed paths or makes a commit: Node undoes it and keeps a copy (Task 6).
4. A later phase's task depends on a task whose `progress.md` row was archived: it still counts as done, and Q and D numbers are never reused (Task 3).
5. A verifier leaves a check out, or reports one twice with different results: the check counts as failed (Task 5).

## File Structure

| File | Responsibility |
|---|---|
| `scripts/lib/basesync.mjs` (new) | Merge one base into a branch with the memory-bank rule |
| `scripts/lib/projectnext.mjs` (new) | Pick the next step from roadmap and progress |
| `scripts/lib/projectmemory.mjs` (new) | Chief log, handoff, archive, phase rows |
| `scripts/lib/projectrun.mjs` (new) | Chief, planning and review steps; their system texts |
| `scripts/lib/project.mjs` | Restructure check, rights fix |
| `scripts/lib/report.mjs` | Parsers for manager, chief and verifier reports |
| `scripts/lib/run.mjs` | `--all` loop, allowed-path sessions, waits, security pass |

---

### Task 1: A PR-flow run survives records written on the local base

Reproduced on `main`, 2026-12-08: PR flow, task 001 blocked (Q-01 committed on local `main`), task 002 merged by PR, then `finish refused after the merge started; fix by hand: fatal: Not possible to fast-forward`.

**Files:**
- Create: `scripts/lib/basesync.mjs`, `test/helpers/hub.mjs`
- Modify: `scripts/lib/task.mjs` (`cleanupAfterMerge`), `scripts/lib/run.mjs` (`updateFromBase`, `doTask`)
- Test: `test/run-pr.test.mjs` (new)

**Interfaces:**
- Produces:
  - `mergeMemory(root, ref): boolean`: the body of today's `updateFromBase`, for any ref. On conflict `memory-bank/` takes `ref`'s side, `decisions.md` and `backlog.md` keep both sides' lines, anything else aborts and returns false.
  - `syncBase(root, remote, base): { ok, message }`: on the local base. `pull --ff-only`; if that fails and the local-only commits (`git diff --name-only <remote>/<base>...HEAD`) touch only `memory-bank/` and `docs/`, `mergeMemory(root, "<remote>/<base>")`; otherwise the pull's error.
  - `carryLocal(root, remote, base): boolean`: on a new branch. Merges the local base into it when the local base is ahead of `<remote>/<base>`, so its records reach the remote with the next PR.
  - `hub(t, options): { root, log }` in the test helper: a working repository, a bare remote, and a fake `gh` set with `setRunner` that merges in a second clone. Options: `squash`, `queuePolls` (the PR reads as not merged for that many lookups), and the config and files of the project.

- [ ] **Step 1: Write the failing tests**

```js
test("PR flow: a question on the local base does not stop the run and reaches the remote", async (t) => {
  const { root } = hub(t, { tasks: ["001", "002", "003"] }); // no dependencies between them
  const s = sessions((o) => (o.task === "001" && o.step === "implement" ? { reportText: "BLOCKED: need a key" } : {}));
  const r = await runEngine(root, {}, deps(s));
  assert.equal(r.reason, "nothing runnable");
  assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["002", "003"]);
  assert.match(git(root, "show", "origin/main:memory-bank/activeContext.md"), /\| Q-01 \|/);
});
test("PR flow with squash merges: the same", ...); // same assertions, { squash: true }
test("syncBase leaves the owner's own unpushed code commit alone", ...); // ok false, HEAD unchanged, no merge in progress
```

- [ ] **Step 2: Run** `node --test test/run-pr.test.mjs`. Expected: the first two FAIL with `Not possible to fast-forward`.
- [ ] **Step 3: Implement.** `cleanupAfterMerge` uses `syncBase`. `doTask` calls `carryLocal` after a fresh `beginTask` (not in local mode); a false result sets the task aside as `updateFromBase` does today.
- [ ] **Step 4: Run** `node --test test/run-pr.test.mjs test/run.test.mjs test/task.test.mjs test/flow.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `fix: a PR-flow run goes on after a question was recorded on the local base`

### Task 2: Config fields, rights fix, restructure check

**Files:**
- Modify: `scripts/lib/config.mjs`, `scripts/lib/project.mjs`, `docs/config.md`
- Test: `test/config.test.mjs`, `test/project.test.mjs`

**Interfaces:**
- Produces:
  - The four `run` fields of Global Constraints, with a row each in `docs/config.md` (meanings from spec § 5.13).
  - `parseSpec`: a "Never decide alone" value that ends with a comma, or is followed by an indented line that is not a list item, is unreadable (`rightsErrors`).
  - `restructureProblems(oldRoadmap: string, newRoadmap: string, spec: string, planned: number[]): string[]`: `lintProjectText` problems, then:
    - `phase <n> is planned or built; its Scope may not change` (also when it is gone)
    - `phase number <n> was used before; a new phase takes the next free number` (a new number not above every old and planned one)
    - `acceptance check "<text>" was dropped`

- [ ] **Step 1: Write the failing tests**: defaults of the four fields; both wrapped forms give one error naming "Never decide alone"; `restructureProblems` returns `[]` for an unchanged roadmap, for a reorder of unplanned phases, and for a split whose new phase takes the next number; one case per message above; a dropped requirement gives the lint message.
- [ ] **Step 2: Run** `node --test test/config.test.mjs test/project.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: project run config, restructure check; a wrapped never-decide list is refused`

### Task 3: The next step of a project

**Files:**
- Create: `scripts/lib/projectnext.mjs`
- Modify: `scripts/lib/next.mjs`, `scripts/lib/runmemory.mjs`, `scripts/lib/dashboard.mjs`
- Test: `test/projectnext.test.mjs` (new), `test/next.test.mjs`, `test/runmemory.test.mjs`

**Interfaces:**
- Produces:
  - `next.mjs`: `progressRows(root)` exported; it also reads the rows of `memory-bank/archive/phase-*.md`, and a row in `progress.md` wins. The dashboard uses it for task status and tokens. `phaseTask(root, plan, { skipped }): { kind: "task", id } | { kind: "all-done" } | { kind: "waiting-merge", ids } | { kind: "none" }`, taken out of `nextTask`, which keeps its results.
  - `runmemory.mjs`: new Q and D numbers count the archive too, and a question answered in an archived decision counts as answered.
  - `projectStep(root, { skipped = [] } = {})`, returning one of `{ kind: "plan", phase }`, `{ kind: "task", phase, id }`, `{ kind: "review", phase, id }` (`id` is `P<N>R`, or `P<N>R<k>` after earlier reviews), `{ kind: "waiting-merge", ids }`, `{ kind: "none", waiting: string[] }` (open question ids), `{ kind: "done" }`.

Rule: take roadmap phases in file order. Skip a phase that is reviewed (a `P<N>R*` row is `done`), has a Depends not reviewed, has a `Blocked by` question open under "Waiting on owner", or is named as `P<N>` in the Blocks column of an open question. The first remaining phase that can do something gives the step. A phase whose open tasks are all set aside or blocked gives way to the next one. `waiting-merge` is returned only when nothing else can run.

- [ ] **Step 1: Write the failing tests**, on a roadmap of phases 1, 2 (depends 1) and 3 (depends none): nothing planned gives plan 1; `P1` done gives its first task; all its tasks done gives review `P1R`; `P1R` `changes required` with an open fix task gives that task, and with none open gives review `P1R2`; phase 1's task blocked by Q-01 gives plan 3; `Blocked by: Q-02` open skips the phase and answered does not; everything blocked gives `none` with the ids; all reviewed gives `done`. Archive (Review Focus 4): with 001 only in `archive/phase-1.md`, a phase 2 task depending on 001 is picked, `unknownDeps` is empty, `falseReview(root, "P1R")` is null, and with the highest D and Q ids only in the archive the next ids are one higher.
- [ ] **Step 2: Run** `node --test test/projectnext.test.mjs test/next.test.mjs test/runmemory.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `test/dashboard.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: pick the next step of a project from its roadmap`

### Task 4: Memory-bank writers for phases

**Files:**
- Create: `scripts/lib/projectmemory.mjs`
- Test: `test/projectmemory.test.mjs` (new)

**Interfaces:**
- Consumes: `setSection` (`runmemory.mjs`), `phasePlans` (`dashboard.mjs`).
- Produces:
  - `recordStep(root, { id, branch, agent, model, status, where }): void`: the `progress.md` row (replaced when the id has one) and `## Where we are`.
  - `appendChiefLog(root, phase, lines: string[]): void`: adds under `## Phase <n>` in `memory-bank/chief.md` (created with the title `# Chief log`). When the file passes 80 lines, the oldest entries move to `archive/phase-<n>.md`.
  - `writeHandoff(root, phase, text): void`: replaces `## After phase <n>` in `systemPatterns.md`; at most 40 lines; heading marks at the start of a line are removed, so the section cannot end early.
  - `archivePhase(root, phase): void`: moves the phase's task rows from `progress.md`, its decision rows (Source is one of its task ids or `P<n>`), and `chief.md` sections older than the last two phases, to `memory-bank/archive/phase-<n>.md`. Tables keep their header there. Stays: `P<n>` and `P<n>R*` rows, owner decisions, and decisions marked `(auto, pending owner)`. A second call changes nothing.
  - `tickChecklist(root, phase, evidence): void`: ticks the three template items of the plan's exit checklist, with ` (<evidence>)`; other items stay open.

- [ ] **Step 1: Write the failing tests**: one per function with the values above, including a 60-line handoff with `## ` lines, a 100-line chief log, a pending automatic decision that stays, the repeated `archivePhase`, and `lintMemory` ok after all of them.
- [ ] **Step 2: Run** `node --test test/projectmemory.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: memory-bank writers for project phases`

### Task 5: Report parsers

**Files:**
- Modify: `scripts/lib/report.mjs`
- Test: `test/report.test.mjs`

**Interfaces:**
- Produces:
  - `parseManager(text): { kind: "planned" | "question" | "blocked" | "unknown", detail: string, assumptions: string[] }`, first line `PLANNED:`, `QUESTION:` or `BLOCKED:`; the list after `Assumptions:`.
  - `parseChief(text, allowed: string[]): { kind: string, detail: string, brief: string, log: string[], handoff: string, defects: string[] }`. `allowed` holds the first-line words valid at that moment (`GO`, `RESTRUCTURE`, `NEEDS OWNER`; `CONTINUE`, `FIX`, `NEEDS OWNER`); `kind` is that word, else `"unknown"`. Sections `## Brief`, `## Log`, `## Handoff`, `## Defects`.
  - `parseChecks(text, keys: string[]): { passed: string[], failed: Array<{ key: string, why: string }> }`, from lines `CHECK <key> PASS|FAIL|NOT RUN - <evidence>`. A missing key fails with `not reported`; a key with two different results fails with `reported twice`; unknown keys are ignored.

- [ ] **Step 1: Write the failing tests**: each first line, also as `**GO**`; a word not in `allowed` is `unknown`; missing sections are empty; checks `R1.1 PASS`, `R2.1 FAIL - exit 1`, `R2.2 NOT RUN - no Docker`, a missing `R3.1`, and `R4.1` both PASS and FAIL give one passed and four failed with those reasons.
- [ ] **Step 2: Run** `node --test test/report.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement**, reusing `firstLine` and `listAfter`.
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: parse manager, chief and verifier reports`

### Task 6: `--all`: the loop, allowed-path sessions, waiting for merges

**Files:**
- Modify: `scripts/lib/run.mjs`, `scripts/lib/task.mjs`
- Create: `scripts/lib/projectrun.mjs` (the factory; its two steps are filled in by Tasks 7 and 8)
- Test: `test/project-run.test.mjs` (new), `test/run-pr.test.mjs`

**Interfaces:**
- Consumes: `projectStep` (Task 3), `approvalStatus`, `syncBase` and `carryLocal` (Task 1), `hub` (Task 1).
- Produces:
  - CLI `darkforge run --all` (not together with `--once` or `--package-only`: usage error); `opts.all`; `run.mode` `"project"`; `run.phases: Record<string, object>`, kept across runs.
  - New stop reasons: `projectDone: "project done"` (status `done`), `approval: "approval changed"`, `notApproved: "project not approved"`, `waitingOwner: "waiting on owner"` (followed by the question ids), `openStep: "a whole-project step is open; continue with darkforge run --all"`.
  - `session(o)`: new `o.allow: string[]` (paths or prefixes ending in `/`). Afterwards, if HEAD moved, `git reset --mixed` to the old HEAD; then every changed path outside `allow` is undone as for read-only sessions (status read with `-uall`).
  - `openBranch(id, slug): { ok, message }`: switch to the existing local branch, mark it active and merge the base into it, or `startTask` plus `carryLocal`.
  - `finishAndWait(id, title, branch): { ok, message }` (async): `finishTask`. In project mode, when it reports auto-merge enabled or a merge queue, set `current.kind` to `"merge"`, look every 60 s (`deps.sleep`) for a merged PR with this head, up to `run.mergeWaitMinutes`, then switch to the base, sync it and delete the local branch. Time over: `Halt(STOP.waitingMerge)`. Owner requests are handled between looks. `doTask` uses it too and writes the status `done` in project mode, because the row reaches the base only with the merge.
  - `projectSteps(ctx): { planPhase(n, carry), reviewPhase(n, id, carry) }`, both async. `ctx` holds `root`, `config`, `getRun`, `save`, `session`, `checkpoint`, `openBranch`, `finishAndWait`, `askOwner`, `note`, `now`, `git1`, `base`, `localMode`.
  - `askOwner(id, reason, condition)`: today's `skipWithQuestion`, also for phase ids (`P2`).

Loop with `--all`: check the approval (`none` gives `notApproved`, `changed` gives `approval`), then `checkpoint`, follow-ups, `projectStep`, and run the step. A plain run that finds an open step with `current.kind` set stops with `openStep`.

- [ ] **Step 1: Write the failing tests.** `projectRepo(t, { phases, planned })` in the new file builds a real repository with spec, roadmap and approval, plus plans and packages for `planned`.
  - not approved, and spec edited after approval: the two reasons, no session started
  - phase 1 planned with tasks 001 and 002: both run; the next step is the review (`reviewPhase` injected as a fake that records its call)
  - 001 asks and is set aside: the run goes to independent phase 3, and with nothing left stops with `waiting on owner: Q-01`
  - a session with `allow: ["docs/plans/"]` that writes `src/x.js`, edits `docs/spec.md` and commits both next to a plan file: HEAD is back, only the plan file remains, copies are under `.darkforge/runs/<id>/stray/`
  - `hub` with auto-merge and `queuePolls: 2`: the second task starts after the first is on `origin/main`; with the PR never merged, the reason is `waiting for PR merge`
  - `--all --once` prints the usage
- [ ] **Step 2: Run** `node --test test/project-run.test.mjs test/run-pr.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same plus `test/run.test.mjs test/run-resilience.test.mjs test/run-signals.test.mjs`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: darkforge run --all works through the roadmap's tasks`

### Task 7: Phase start and planning

**Files:**
- Modify: `scripts/lib/projectrun.mjs`, `scripts/lib/task.mjs` (the plan-branch guard also covers `RM<digits>` on `task/RM<nn>-roadmap`)
- Test: `test/project-run.test.mjs`, `test/task.test.mjs`

**Interfaces:**
- Consumes: `restructureProblems` (2), writers (4), parsers (5), `ctx` (6).
- Produces: `planPhase(n, carry)`; `planProblems(root, n): string[]` (exactly one plan file for phase n, at least one task, each package found, header valid and allowed by the model policy, no id reused, `lintMemory` ok); `decide(n, question): { choice: string, id: string } | null`.

Flow:
1. **Chief, phase start.** Open `task/RM<nn>-roadmap`; session `step: "chief"`, `allow: ["docs/roadmap.md"]`. Prompt: `Phase start: phase <n>.`, the files to read (`docs/roadmap.md`, `memory-bank/chief.md`, the `## After phase` sections of `memory-bank/systemPatterns.md`), tokens per reviewed phase against its Estimate, and the owner's answer if there is one.
   - `GO`: undo roadmap edits, drop the branch, keep brief and log in `run.phases[n]`.
   - `RESTRUCTURE`: `restructureProblems` is empty and the spec unchanged: log, record, merge, return to the loop. Otherwise discard the edit and ask the owner, naming the first problem. After one restructure the next phase start accepts only `GO` and `NEEDS OWNER`.
   - An unreadable report is asked for once more in the same session; after that it counts as `NEEDS OWNER`. This holds for every session in Tasks 7 and 8.
2. **Manager** on `task/P<n>-plan`: `allow: ["docs/plans/", "docs/tasks/"]`, session id kept in `run.phases[n].manager`. System text: the one quoted in spec § 7 (findings, unknown 1), plus "keep the phase to about 8 tasks; list what you assumed after `Assumptions:`". Prompt: `Plan phase <n>.`, the chief's brief, and the owner's answer if there is one.
3. **Question or blocked:** `decide` runs a read-only chief session with the existing `DECIDER` text plus "Never decide anything on the list `Never decide alone` in docs/spec.md." `DECIDED` is recorded with `addAutoDecision`, and the manager is resumed with the decision's id. `NEEDS OWNER`, `run.autonomy: "ask"`, or a fourth question: `askOwner("P<n>", ...)`.
4. **Check:** `planProblems` first; then the plan checker (read-only, format of a review report) with the manager's assumptions in the prompt. It checks the points of spec § 5.3 and the assumptions against the never-decide list. Problems go back to the manager. After `escalation.askOwnerAfterFixRounds` rounds: `decide`, one last round, then the owner.
5. **Record:** commit `docs/plans docs/tasks`, `appendChiefLog`, `recordStep` (`P<n>`, `done`), `finishAndWait`.

- [ ] **Step 1: Write the failing tests** (the fake session writes plan files where a real manager would):
  - steps in order: `chief`, `manager`, `plan-check`, `implement 001`; `P1` is done on the base; `chief.md` holds the log; no RM branch is left
  - the never-decide question: `NEEDS OWNER` gives a Q-NN with Blocks `P1` and phase 3 is planned instead; after `answer Q-01` the next run continues on `task/P1-plan` with the answer in the prompt, and `docs/spec.md` is unchanged
  - `DECIDED`: a `D-` row marked `(auto, pending owner)`, and the manager resumed with its session id
  - a package with a banned model goes back to the manager before any checker session
  - the checker never approves: rounds as configured, one `decide`, one last round, then a question
  - a valid restructure (phase 2 split) is merged and the loop goes on; one that drops R2 is discarded and asked, and the roadmap on the base is unchanged
  - an unreadable chief report twice gives a question
  - the guard refuses `src/a.js` on `task/RM01-roadmap`
- [ ] **Step 2: Run** `node --test test/project-run.test.mjs test/task.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: a whole-project run plans each phase when it reaches it`

### Task 8: Phase review, verification and phase end

**Files:**
- Modify: `scripts/lib/projectrun.mjs`, `scripts/lib/run.mjs` (`writeSummary`)
- Test: `test/project-run.test.mjs`

**Interfaces:**
- Consumes: as Task 7; `parseReviewReport`, `parseChecks`.
- Produces: `reviewPhase(n, id, carry)`; `phaseChecks(root, n): Array<{ key: string, check: string }>`: the spec's auto checks for the Scope of phase n and of every reviewed phase, with keys `R<id>.<k>` counted from 1; `run.phases[n].result` for the summary.

Flow on `task/<id>-review`:
1. **Phase reviewer:** agent `security-reviewer`, read-only, the prompt of `skills/phase-review` step 3 with `<base>` = the commit that landed `P<n>-plan`. Timed out twice: ask the owner.
2. **Verifier:** agent `verifier`, `allow: ["docs/testing/"]`. Prompt: the list of keys and checks, "record raw output in docs/testing/phase-<n>-acceptance.md", "nobody can be asked: a check that cannot run here is NOT RUN", and the `CHECK` line format.
3. **Chief, phase end:** read-only. Prompt: the reviewer's report, the check results, tokens against Estimate, fix rounds per task, security escalations, the manifest and lock files changed in the phase, and the format (`## Handoff` of at most 40 lines: what exists, exact interface names, conventions).
4. **Verdict by Node:** defects = the chief's `## Defects`, the reviewer's blocking lines and the failed checks. `CONTINUE` with any reviewer defect or failed check counts as `FIX`.
   - `CONTINUE`: `tickChecklist`, `writeHandoff`, `appendChiefLog`, row `done`, `archivePhase`, `finishAndWait`, then notify `phase <n> reviewed`.
   - `FIX`: the manager is resumed ("one fix task per defect: a row in the plan and a package"); `planProblems` is empty and at least one task is open, otherwise one retry and then the owner; row `changes required`; merge; the loop runs the fix tasks.
   - `NEEDS OWNER`, or `FIX` in review number `run.maxPhaseReviews` since the last owner answer: row `changes required`, merge, then `askOwner` with Blocks `P<n>`.
   - Should-fix lines go to the backlog.
5. **Summary:** one section per phase: verdict, the evidence file, manual checks of its requirements ("for you to check"), decisions still pending, tokens against Estimate.

- [ ] **Step 1: Write the failing tests**:
  - a two-phase project runs to `project done`; both review rows are `done`; phase 2's verifier prompt holds phase 1's checks; the handoff and the archive exist; `memory lint` is ok
  - `FIX` then `CONTINUE`: rows `P1R` `changes required` and `P1R2` `done`, with the fix task merged in between
  - `CONTINUE` with a failed check, and `CONTINUE` over a blocking line, are both treated as `FIX`
  - three failing reviews give a question with Blocks `P1`; phase 3 goes on; after an answer phase 1 is reviewed again
  - a verifier that edits `src/` or a test: the change is undone
  - the summary lists the manual check of R1
- [ ] **Step 2: Run** `node --test test/project-run.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: a whole-project run reviews and verifies each phase`

### Task 9: Security review on escalation, in every run mode

**Files:**
- Modify: `scripts/lib/run.mjs` (`doTask`)
- Test: `test/run.test.mjs` (the test that expects `security review suggested by the reviewer` in the backlog changes)

Once the general review approves and `current.escalate` is set, run one read-only session with agent `security-reviewer`, model `routing.high.reviewer.model` and the prompt of `skills/model-routing` § Security escalation. Its blocking lines go through `fixRound`, with this session as the re-checker. Once per task; not when the task's reviewer is already `security-reviewer`. Should-fix lines go to the backlog. `current.security` (`"open"` or `"done"`) lets a restarted run continue.

- [ ] **Step 1: Write the failing tests**: escalate then approve gives steps implement, review, review (agent `security-reviewer`) and a merge with no backlog line; a blocking security defect gives a fix and then a re-check by the security session; no second pass after a later escalate line; no pass for a `security-reviewer` task; a limit stop during the pass, then a restart, runs the security review and does not implement again.
- [ ] **Step 2: Run** `node --test test/run.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: unattended runs dispatch the security review a reviewer asks for`

### Task 10: Wait for the usage limit

**Files:**
- Modify: `scripts/lib/session.mjs` (quota event), `scripts/lib/run.mjs`, `scripts/lib/runfile.mjs`, `scripts/lib/next.mjs`, `scripts/lib/dashboard.mjs`, `scripts/lib/dashboard-flow.mjs`, `templates/dashboard.html`
- Test: `test/session.test.mjs`, `test/project-run.test.mjs`, `test/run-resilience.test.mjs`, `test/dashboard.test.mjs`

**Interfaces:**
- Produces:
  - `quota.windows: { fiveHour: { used, resetsAt } | null, sevenDay: ... | null }`, `resetsAt` in epoch seconds.
  - `limitWait(quota, nowMs, attempt): number` (ms): a rejected quota's own future `resetsAt`, else the latest future reset of a window with `used >= 0.99`, each plus 60 s; else 30 minutes doubled per attempt, at most 5 hours.
  - `runfile.mjs`: `isActive` exported, true for `running`, `stopping` and `waiting`; it replaces the copies in `next.mjs`, `run.mjs`, the dashboard modules and the page.

With `--all` and `run.waitOnLimit`, a limit inside `session` sets the status `waiting` with `run.waitUntil`, handles owner requests every 5 s (`deps.sleep`), then issues the same session again, with "An earlier session stopped at a usage limit; continue from what is on the branch." before a prompt that may write. Other modes stop as today. `run status` and the dashboard show `waiting until <time>`.

- [ ] **Step 1: Write the failing tests**: `limitWait` for each rule; a limit in `implement` and in `chief`, then a normal end with the wait recorded; a stop request while waiting ends with `stopped by owner`; a crash while waiting is restarted by `superviseRun`; `runLock` is held while waiting; `waitOnLimit: false` and a plain run stop with `usage limit`.
- [ ] **Step 2: Run** the four files. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: a whole-project run waits for the usage limit to reset`

### Task 11: Resume at every step; project budget

**Files:**
- Modify: `scripts/lib/run.mjs`, `scripts/lib/projectrun.mjs`
- Test: `test/project-run.test.mjs`

**Interfaces:**
- `run.current` for phase steps: `{ kind: "roadmap" | "plan" | "review" | "merge", phase, task: <branch id>, step, ... }`, with `step` one of `chief`; `manager`, `check`, `finish`; `review`, `verify`, `end`, `fix`, `finish`. Finished results are kept in it (the reviewer's report, the check results, the verdict), so a restart does not pay for them again. An interrupted `roadmap` step discards roadmap edits and asks the chief again. An interrupted `merge` goes on waiting.
- `run.projectSpentStart`: the ledger total at the first `--all` start, kept in `run.json` across runs. When `run.projectBudgetTokens > 0` and the tokens since then reach it: `Halt("project budget reached")`. Raising the config value lets the next run go on.

- [ ] **Step 1: Write the failing tests**: one table-driven test that throws once at each step above, starts the engine again, and asserts that the run id is kept, the first session afterwards is the interrupted one (for `finish` and `merge` none), no finished session is repeated, and the project ends `project done` with each task merged once; a project budget reached over two runs stops the second, and a raised value lets a third go on.
- [ ] **Step 2: Run** `node --test test/project-run.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** the same. Expected: PASS.
- [ ] **Step 5: Commit** `feat: a whole-project run resumes at any step and stops at the project budget`

### Task 12: Docs and a live run

**Files:**
- Modify: `docs/user-guide.md` (new section "Running a whole project"; correct "comes in a later release" and the security backlog line), `docs/config.md`, `README.md`, `CHANGELOG.md`, `skills/plan-project/SKILL.md` (step 10), `docs/testing/e2e-checklist.md`, the spec (the design changes listed above, and the live findings)

- [ ] **Step 1: Write the docs**: what the run does per phase, what it decides alone, when it stops, how to answer and continue, what waits and for how long, that `run.spikes: "auto"` has no effect yet, and that `--all` starts from the terminal until the dashboard step.
- [ ] **Step 2: Run the whole suite:** `node --test`. Expected: PASS with the two platform skips.
- [ ] **Step 3: Live run, after the owner's yes (it costs tokens):** a temp notes CLI with two small phases and one never-decide question, `sessionMaxUsd` 8, `--budget 3000000`. Expected: `waiting on owner: Q-01`, then after the answer `project done`. Record time, tokens per role and every deviation in the spec § 7; fix what breaks, test first.
- [ ] **Step 4: Commit** `docs: running a whole project`
