# Effort routing, one gate per round, real session limits: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lower the cost per task: route an `effort` with each model and raise it before the model, let Node run the gate once per implementer round instead of every reviewer, and tell each `claude -p` session its real deadline and dollar cap.

**Architecture:** Config gains `routing.<risk>.<role>.effort` plus a load-time migration of 0.11.0 defaults. `models.mjs` gets the effort ladder; `flow.mjs` attaches effort to the package's roles; `session.mjs` passes `--effort` and writes the limits block; `run.mjs` owns the escalation order and the Node gate. Agents, skills and docs follow.

**Tech Stack:** Node 18+ ES modules, `node:test`, no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-10-effort-gate-limits-design.md`

## Global Constraints

- Node 18 or newer; no npm dependencies; tests run with `node --test`.
- Effort values, lowest first: `low`, `medium`, `high`, `xhigh`, `max`.
- Default routing effort: `low`: implementer `medium`, reviewer `medium`; `medium`: `high`/`high`; `high`: `high`/`high`.
- `escalation` defaults: `raiseAfterFixRounds: 2`, `askOwnerAfterFixRounds: 4`.
- Old (0.11.0) routing, used by the migration: `low` builder/sonnet + reviewer/sonnet; `medium` builder/sonnet + reviewer/opus; `high` specialist/sonnet + security-reviewer/opus.
- Labels shown to people: `<model>/<effort>`, or `<model>` alone when effort is unset.
- Chief, manager, phase reviewer, verifier and decider sessions get no effort.
- User-visible text is in English; README rule in `CLAUDE.md` applies (README, `docs/config.md`, `docs/user-guide.md`, CHANGELOG in this branch).
- Commits end with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`.

## Review Focus

1. **Node's pre-review gate must not make `task finish` skip its own work.** `runGate` writes `.darkforge/gate.json`, and `finishTask` treats a fresh pass on HEAD as "already passed" and merges without the memory-bank commit. The Node gate in Task 5 runs with `{ record: false }`; its test asserts that the merged task's `progress.md` row is filled in.
2. **A gate failure before any review exists.** The fix round that follows must give the reviewer the full review prompt, not "Re-check only these defects" with no session to resume (Task 5 test).
3. **Hand-edited configs.** An entry that differs from the old default (for example builder/opus) must not gain `effort` from the deep merge; an entry with its own `effort` keeps it; a bad value is rejected with the dotted path (Task 1 tests).
4. **Resumed runs.** A run stopped after the effort raise resumes at the raised effort, not the routing one: `run.current.effort` is saved with the model (Task 4 test).
5. **A model tier with no higher allowed tier and effort at `max`.** Round 3 has nothing to raise; the round runs as a plain fix round, and the owner is asked after round 4 as usual (Task 4 test).

---

### Task 1: Effort in the config, with the 0.11.0 migration

**Files:**
- Modify: `scripts/lib/config.mjs` (DEFAULT_CONFIG, ENUMS, `validateConfig`)
- Test: `test/config.test.mjs`

**Interfaces:**
- Produces: `export const EFFORTS = ["low", "medium", "high", "xhigh", "max"]` in `config.mjs`; `DEFAULT_CONFIG.routing.<risk>.<role>.effort` as in Global Constraints; `DEFAULT_CONFIG.escalation.askOwnerAfterFixRounds === 4`. `validateConfig(parsed)` returns routing entries whose `effort` is a string from `EFFORTS` or absent.

- [ ] **Step 1: Write the failing tests** in `test/config.test.mjs`:
  - `defaults carry effort and ask after 4`: `DEFAULT_CONFIG.routing.low.implementer.effort === "medium"`, `routing.medium.reviewer.effort === "high"`, `escalation.askOwnerAfterFixRounds === 4`.
  - `a 0.11.0 config gains the new defaults`: validate `{ schemaVersion: 1, routing: <the old routing, no effort>, escalation: { raiseAfterFixRounds: 2, askOwnerAfterFixRounds: 3 } }`. Expect `routing.low.implementer.effort === "medium"`, `routing.high.reviewer.effort === "high"`, `escalation.askOwnerAfterFixRounds === 4`.
  - `an owner's own entry gets no effort`: `routing.low.implementer = { agent: "builder", model: "opus" }` gives `"effort" in config.routing.low.implementer === false`; the other entries still get their defaults.
  - `an own effort is kept`: `{ agent: "builder", model: "opus", effort: "low" }` stays `"low"`.
  - `a bad effort is refused`: `effort: "huge"` gives `ok: false`, and the error contains `routing.low.implementer.effort must be one of "low", "medium", "high", "xhigh", "max"`.
  - `ask after 5 stays 5`: an explicit `askOwnerAfterFixRounds: 5` is kept.

- [ ] **Step 2: Run** `node --test test/config.test.mjs`. Expected: the new tests FAIL.

- [ ] **Step 3: Implement** in `config.mjs`:
  - Add the defaults.
  - Add an `ENUMS` entry per `routing.<low|medium|high>.<implementer|reviewer>.effort` path.
  - In `validateConfig`, after `merge`, apply the migration from the spec to `config`, reading `parsed`:
    - For a parsed entry that lacks `effort`: when its agent and model equal `OLD_ROUTING`, it keeps the merged default; otherwise `effort` is deleted.
    - A parsed `escalation.askOwnerAfterFixRounds === 3` becomes 4.
  - Keep `OLD_ROUTING` as a module constant with a comment naming 0.11.0.

- [ ] **Step 4: Run** `node --test`. Expected: PASS. Fix any older test that asserts the full DEFAULT_CONFIG or `askOwnerAfterFixRounds: 3`; those numbers changed on purpose.

- [ ] **Step 5: Commit** `feat: effort in routing; 0.11.0 configs gain the new defaults`.

### Task 2: The effort ladder and effort on the package's roles

**Files:**
- Modify: `scripts/lib/models.mjs`, `scripts/lib/flow.mjs` (`checkPackage`, `block`)
- Test: `test/models.test.mjs`, `test/flow.test.mjs`

**Interfaces:**
- Consumes: `EFFORTS` (Task 1).
- Produces:
  - `raiseEffort(effort: string|undefined) -> string|null`: the next level in `EFFORTS`; `null` for `max`, `undefined` or an unknown value.
  - `label({ model, effort }) -> string`: `"sonnet/high"`, or `"sonnet"` when effort is unset.
  - `checkPackage(...)` returns `implementer` and `reviewer` with `effort` copied from `config.routing[h.risk]` (the header names no effort). The state written by `beginTask` carries it.
  - The `task begin` output lines read `implementer: darkforge:builder model sonnet effort medium`, with ` effort <x>` left out when unset; the reviewer line is the same.

- [ ] **Step 1: Write the failing tests:**
  - `models.test.mjs`: `raiseEffort("medium") === "high"`, `raiseEffort("xhigh") === "max"`, `raiseEffort("max") === null`, `raiseEffort(undefined) === null`; `label({model:"opus",effort:"xhigh"}) === "opus/xhigh"`, `label({model:"opus"}) === "opus"`.
  - `flow.test.mjs`: `beginTask` on a `Risk: low` package prints `/implementer: darkforge:builder model sonnet effort medium/`, and `readState(root).implementer.effort === "medium"`.
- [ ] **Step 2: Run** `node --test test/models.test.mjs test/flow.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** both functions in `models.mjs`, and the effort copy and output line in `flow.mjs`.
- [ ] **Step 4: Run** `node --test`. Expected: PASS. Update the expected `task begin` text in `test/e2e-cli.test.mjs` and `test/run.test.mjs` if they match it exactly.
- [ ] **Step 5: Commit** `feat: effort ladder; task begin names the effort`.

### Task 3: Sessions take `--effort`, know their limits, and the ledger records effort

**Files:**
- Modify: `scripts/lib/session.mjs` (`sessionArgs`, `runSession`), `scripts/lib/ledger.mjs` (`appendRecord`, `recordStop`)
- Test: `test/session.test.mjs`, `test/ledger.test.mjs`

**Interfaces:**
- Produces:
  - `sessionArgs({ ..., effort })`: adds `"--effort", effort` right after `--model <m>` when `effort` is a non-empty string. `--disallowedTools` stays last.
  - `limitsText({ start: Date, timeoutMinutes: number, maxUsd: number }) -> string`, exported from `session.mjs`. The text:
    ```
    ## Limits of this session
    Started: <start>. Deadline: <start + timeout>. Budget: $<maxUsd>.
    Use what the task needs. Commit work that passes its tests before the deadline.
    ```
    - Times are local clock time with offset, `YYYY-MM-DD HH:MM +hh:mm`.
    - The `Budget:` sentence is left out when `maxUsd` is 0.
    - The block is `""` when `timeoutMinutes` is 0 and `maxUsd` is 0.
  - `runSession` opts gain `effort?: string`, passed to `sessionArgs`. The system file is `${body}\n\n${policy}` followed by `\n\n${limitsText(...)}` when non-empty. `start` is `deps.now()` and `timeoutMinutes` is `opts.timeoutMs / 60000` when given, else `config.run.sessionTimeoutMinutes`. The env gains `DARKFORGE_RUN_EFFORT` when effort is set.
  - The ledger record gains an optional `effort` field. `recordStop` sets it from `env.DARKFORGE_RUN_EFFORT` (accepted only if it is in `EFFORTS`) for run sessions. The `report()` grouping by model is unchanged.

- [ ] **Step 1: Write the failing tests:**
  - `sessionArgs with effort`: the args contain `"--model", "sonnet", "--effort", "high"` in sequence. Without effort, the existing exact-args test still passes.
  - `limitsText`: with `start` 2026-12-10T07:00:00Z, `timeoutMinutes` 45 and `maxUsd` 8, the text includes `Deadline:`, the deadline 45 minutes after the start in the same format as `Started:`, and `Budget: $8.`. With `maxUsd` 0 there is no `Budget`. With both 0 the result is `""`.
  - `runSession writes the limits into the system file`: use the existing fake spawn pattern in `session.test.mjs` and read the `.system.md` it wrote. It ends with the limits block.
  - `ledger.test.mjs`: `recordStop` with `DARKFORGE_RUN_PHASE=implement`, `DARKFORGE_RUN_AGENT=builder` and `DARKFORGE_RUN_EFFORT=high` writes a record with `effort: "high"`. With `DARKFORGE_RUN_EFFORT=bogus` the record has no `effort`.
- [ ] **Step 2: Run** `node --test test/session.test.mjs test/ledger.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces.
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: sessions get --effort and their real limits; ledger keeps effort`.

### Task 4: Escalation order in the run engine (effort, then model, then owner)

**Files:**
- Modify: `scripts/lib/run.mjs` (task loop: `impl`, `general`, `security`, `fixRound`, `writeSummary`)
- Modify: `scripts/lib/dashboard-flow.mjs` (`runImpl` and roles carry effort; labels via `label`)
- Test: `test/run.test.mjs`, `test/dashboard-flow.test.mjs`

**Interfaces:**
- Consumes: `raiseEffort`, `label`, `raiseTier` (Task 2); `runSession` `effort` (Task 3); state `implementer.effort` / `reviewer.effort` (Task 2).
- Produces:
  - Every implement, fix and review session call passes `effort`:
    - implementer: `impl.effort`;
    - general reviewer: `rev.effort`;
    - security reviewer: `config.routing.high.reviewer.effort`.
  - `run.current.effort` is saved with `run.current.model`, and a resumed run restores both.
  - Each `fixes[]` entry gains `effort` and `raised: "effort" | "model" | false`.
  - `models` in the run and summary hold labels (`sonnet/medium`, `sonnet/high`, `opus/high`).
  - Ladder in `fixRound`, with `raise = raiseAfterFixRounds`:
    - round `raise + 1`: if `raiseEffort(impl.effort)` is not null, set it and **resume** the implementer session. Otherwise raise the model with a fresh session, as today.
    - round `raise + 2`: raise the model (fresh session, keeping the effort) if the model was not raised yet.
    - round `raise + 3` or later: the specialist switch as today, keeping the effort.
    - The owner check `round > askOwnerAfterFixRounds` is unchanged.

- [ ] **Step 1: Write the failing tests** in `run.test.mjs`. Add `effort` to the `calls.push` record in `sessions()`.
  - Replace `escalates model after raiseAfterFixRounds` with `escalates effort, then model`. With review always `CHANGES`, the fix calls give `[model, effort, resumed]` = `[["sonnet","medium",true],["sonnet","medium",true],["sonnet","high",true],["opus","high",false]]`, and the reason is `nothing runnable`.
  - `fix rounds exhausted` still asks with `Q-01`, now after 4 fix rounds.
  - `effort at max raises the model at round 3`: config `routing.low.implementer.effort: "max"` gives round 3 `["opus","max",false]` and round 4 `["opus","max",true]`.
  - `nothing left to raise`: `models.tiers: ["sonnet"]` with effort `max` keeps `sonnet/max` for 4 rounds, then `Q-01`.
  - `a resumed run keeps the raised effort`: stop the run after round 3 (the existing stop-request pattern), run again, and the next fix call has effort `high`.
  - `reviewers get their effort`: the first review call has effort `medium` (low risk); an `ESCALATE: security` path gives the security review call `routing.high.reviewer.effort`.
  - `summary shows model/effort`: `readRun(root).tasks[0].models` includes `"sonnet/medium"`.
  - `dashboard-flow.test.mjs`: with `current.model: "opus"` and `current.effort: "high"`, the fix step's `who` has `effort: "high"`.
- [ ] **Step 2: Run** `node --test test/run.test.mjs test/dashboard-flow.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Implement** the ladder and the effort plumbing. Where the dashboard page prints a step's model (`templates/dashboard.html`), print `label(who)` instead.
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: run raises effort before the model; owner asked after 4 rounds`.

### Task 5: Node runs the gate once per implementer round; reviewers stop running it

**Files:**
- Modify: `scripts/lib/gate.mjs` (`runGate` option `record`), `scripts/lib/run.mjs` (after each implementer `DONE`; review prompts), `scripts/lib/report.mjs` (if it needs the gate line anywhere)
- Modify: `agents/reviewer.md`, `agents/security-reviewer.md`, `agents/specialist.md` (step 11 wording only if it names the gate)
- Test: `test/gate.test.mjs`, `test/run.test.mjs`, `test/agents.test.mjs`, `test/report.test.mjs`

**Interfaces:**
- Consumes: nothing new.
- Produces:
  - `runGate(root, { record?: boolean = true })`: with `record: false`, `.darkforge/gate.json` is neither written nor changed.
  - In `run.mjs`, after every `settle()` that returns DONE (the first implementation and each fix round), Node calls `runGate(root, { record: false })`:
    - **fail:** the last 20 lines of its output go to `fixRound` as the defect lines (counted as a round), and no review session runs for that round;
    - **pass:** the review prompt is `Review branch <branch> against <pkg>. Base ref: <base>. The gate passed on <sha>: <marker line>. Do not run it again.` The re-check prompt is `Re-check only these defects and the commits after <prevHead>. The gate passed on <sha>.` followed by the defect lines.
    - A fix round whose reviewer has no session yet uses the full review prompt.
    - The security prompts drop "and run the gate once"/"; run the gate once" and say the gate passed on `<sha>`.
  - Agents:
    - `reviewer.md`: method step 3 becomes "The orchestrator gives the gate result for the HEAD you review; do not run the gate." The report's last line about the gate is removed.
    - `security-reviewer.md`: the same.
    - Builder and specialist keep their own gate step.

- [ ] **Step 1: Write the failing tests:**
  - `gate.test.mjs`: `runGate(root, { record: false })` on a passing gate leaves no `.darkforge/gate.json`, and `gateFresh(root) === false`.
  - `run.test.mjs`:
    - `gate failure before review goes straight to a fix round`. The gate script fails while an untracked `fail.flag` exists (add `fail.flag` to `.gitignore` in the fixture); the implement fake writes it and the fix fake removes it. Expected sessions: `["implement 001","fix 001","review 001"]`. The fix prompt contains the gate's failing line. The review prompt starts with `Review branch task/001-one` (full prompt, no session to resume). `rounds === 1`.
    - `review prompts carry the gate result`: the first review prompt matches `/The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\. Do not run it again\./`, and no review prompt contains `run the gate once`.
    - `finish still records the task after a Node gate`: after a normal `once` run, `progress.md` has the 001 row as `done` with a token cell, and the finish message did not say `gate: already passed`.
    - Update `one fix round then approved` for the new re-check prompt.
  - `agents.test.mjs`: `reviewer.md` and `security-reviewer.md` do not contain `darkforge.mjs" gate`; `builder.md` still does.
  - `report.test.mjs`: an `APPROVED` report with no gate line parses as approved with `blocking: []`.
- [ ] **Step 2: Run** the four test files. Expected: FAIL.
- [ ] **Step 3: Implement** as in Interfaces. `APPROVED` in the `sessions()` fake may drop its gate line; keep both forms parsing.
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: Node runs the gate once per round; reviewers no longer run it`.

### Task 6: Interactive mode (skills)

**Files:**
- Modify: `skills/model-routing/SKILL.md`, `skills/next-task/SKILL.md`
- Test: `test/skills.test.mjs`

**Interfaces:**
- Consumes: the `task begin` output line format (Task 2), `df gate` (exists; exit 0 means pass).
- Produces:
  - **model-routing.** Pick and Dispatch set both `model` and `effort` on the Agent call from `routing.<risk>.<role>`; when the entry has no effort, the call has no `effort`. Escalate follows the ladder of Task 4:
    - round `raise+1`: a fresh implementer dispatch at the raised effort, because `SendMessage` cannot change effort;
    - round `raise+2`: raise the model;
    - after `askOwnerAfterFixRounds`: ask the owner.
    - The security escalation dispatch carries `routing.high.reviewer.effort` and no longer says "run the gate once".
  - **next-task.**
    - Step 3: after the implementer reports DONE, run `df gate`.
      - Exit 1: its output is the defect list for a fix round (Step 4), with no review.
      - Exit 0: dispatch the reviewer with `... Base ref: <base>. The gate passed on <sha>. Do not run it again.`
    - Step 4's re-check message drops "run the gate once" and says the gate passed on the new HEAD after `df gate`.
    - The `progress.md` row and the final report name models as `model/effort`.

- [ ] **Step 1: Write the failing tests** in `test/skills.test.mjs`:
  - neither SKILL.md contains `run the gate once`;
  - `model-routing` mentions `effort` in Dispatch and in Escalate;
  - `next-task` contains `df gate` and `Do not run it again`.
- [ ] **Step 2: Run** `node --test test/skills.test.mjs`. Expected: FAIL.
- [ ] **Step 3: Edit** both skills; keep their current length and style (short numbered sections).
- [ ] **Step 4: Run** `node --test`. Expected: PASS.
- [ ] **Step 5: Commit** `feat: interactive tasks route effort and let the orchestrator run the gate`.

### Task 7: Docs and changelog

**Files:**
- Modify: `README.md`, `docs/config.md`, `docs/user-guide.md`, `CHANGELOG.md`

- [ ] **Step 1: README.**
  - In the "One task" diagram and bullets:
    - Begin names model and effort;
    - Node gate after Implement, with a failing gate going to Fix;
    - the review no longer runs the gate.
  - Escalation bullet: "after `raiseAfterFixRounds` rounds the effort is raised one level, then the model one tier; after `askOwnerAfterFixRounds` (default 4) the owner is asked."
- [ ] **Step 2: `docs/config.md`:**
  - `routing.<risk>.<role>.effort`: values, defaults, and that no value means the model default;
  - the new `askOwnerAfterFixRounds` default;
  - the migration rule for 0.11.0 configs, and how to opt out (write your own values).
- [ ] **Step 3: `docs/user-guide.md`:** the escalation order; the session limits block; the gate run by Node.
- [ ] **Step 4: `CHANGELOG.md`, under `## Unreleased`:**
  - Added: effort routing, session limits.
  - Changed: escalation order, `askOwnerAfterFixRounds` default 3 → 4, reviewers no longer run the gate.
  - Migration: 0.11.0 default entries gain effort, and `3` is read as `4`; an owner who wants the old behavior writes `askOwnerAfterFixRounds: 3` together with routing entries that differ from the old defaults, or sets effort explicitly.
- [ ] **Step 5: Run** `node --test` (docs tests, if any, check links). Expected: PASS.
- [ ] **Step 6: Commit** `docs: effort routing, Node gate and session limits`.

### Task 8: Measure before and after (done by Claude, reported to the owner before merge)

**Files:**
- Create: `docs/testing/2026-12-effort-gate-limits-measurement.md`

- [ ] **Step 1: Set up a fixture.** Make a fresh fixture repository under the OS temp directory: one small Node project with a passing `node --test` gate. Write one phase plan with three tasks (risk `low`, `low`, `medium`) and their packages. Include one task whose package makes a first-attempt defect likely: an edge case named in Acceptance but not in Tests. No remote (local mode). Set `run.sessionMaxUsd` to 5.
- [ ] **Step 2: Baseline.** Copy the fixture. Install darkforge at `main` (0.11.0) via `run.pluginDir`, and run `node <plugin>/scripts/darkforge.mjs run` (whole phase). Record from the ledger and the run summary:
  - tokens per task and in total;
  - fix rounds;
  - raises (model and effort);
  - timeouts;
  - finish-gate failures;
  - wall time.
- [ ] **Step 3: Branch.** Run the same on a second copy with this branch.
- [ ] **Step 4: Write the measurement file:** a table of both runs, the raw numbers, and the verdict per change (effort, Node gate, limits). Note the noise: one run each, same model versions.
- [ ] **Step 5: Report to the owner.** If a change made things worse (cost up, or fix rounds or finish-gate failures up), revert that change's commits and rerun only the affected tests, as the spec allows. Commit the measurement file: `docs: measurement for effort, gate and limits`.
