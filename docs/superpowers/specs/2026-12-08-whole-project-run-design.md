# Whole-project run: approve once, run every phase

Status: approved by the owner, 2026-12-08. Requirements closed with the owner on 2026-12-08 (23 points). First of three specs agreed that day; the other two (new dashboard; always-on Windows host with remote access) come later and are out of scope here.

Marks: **[owner]** = decided by the owner. **[call]** = the writer's call, open to correction. **[decided]** = settled while delivery step 3 was built (plan `docs/superpowers/plans/2026-12-08-project-engine.md`, 2026-12-08 to 2026-12-09); `R<n>` names the ruling in that build's ledger. Where the text below and a **[decided]** note differ, the note holds.

## 1. Why

darkforge runs one phase unattended. `df run` stops with "phase done" both when a phase's tasks are finished and when the next phase has no plan (`scripts/lib/run.mjs`, main loop). Phase review and phase planning exist only as interactive skills, so the owner returns at every phase boundary to review, answer the next round of requirement questions and start again.

The owner wants to spend that attention once: darkforge clarifies the need in as much detail as it can, the owner approves, and darkforge builds every phase without asking. **[owner]**

## 2. Goals, non-goals, anti-goals

Goals:
- One interactive planning stage for the whole project, ending in one approval of a detailed spec, a roadmap and a prototype. **[owner]**
- After approval, one command runs every phase: plan the phase from the real code, run its tasks, review and verify it, go on. **[owner]**
- A chief agent manages one manager per phase and reads only what it needs (the owner first pictured this as "nine dragons"; on 2026-12-10 the owner named the chief **D.R.A.C.O.**, Delegating Run Authority & Chief Orchestrator, since there is one chief, not many). **[owner]** The chief: understands the goal and sets done criteria; splits work and manages dependencies; decides and integrates; checks results end to end; watches efficiency, token cost and security at project level. **[owner]**
- Cost per task and per phase does not grow with the size of the project (§6).
- The owner can change their mind mid-run through the chief, approving only the change. **[owner]**

Non-goals:
- Running phases or tasks in parallel. One at a time; the design must not block adding it later. **[owner]**
- The new dashboard (spec 2) and the always-on host and remote access (spec 3). This spec adds to the current dashboard only what the run needs (§5.11).
- Starting or planning a project from the dashboard. Today and in this spec that happens in a Claude Code session; spec 2 takes it up, and §4.1 keeps the interview in a form a dashboard can drive later. **[call]**
- Removing the per-phase flow: `/darkforge:plan-phase`, `/darkforge:next-task`, `/darkforge:phase-review` and `df run` for one phase stay. **[call]**

Anti-goals (a failure even if it works):
- A run that changes, drops or adds a requirement (`R#`) or its acceptance without the owner.
- A later phase built on a phase whose review or acceptance did not pass.
- A chief that judges its own work: evidence comes from other agents.
- Task packages with guessed interfaces.
- A webhook that carries code, file contents or question text off the machine.
- A long-lived session whose context grows with the project.

## 3. Approaches

Planning depth before approval:
- A. Every phase plan and task package up front. Packages for later phases would guess interfaces that do not exist yet.
- **B. Approve spec, roadmap and prototype; plan each phase when it is reached. [owner]**
- C. As B with phase 1 planned before approval. Not chosen.

Who coordinates:
- One main chat session looping over the skills. Its context grows with every task.
- Node alone (the first draft of this spec). No judgment at project level.
- **A model chief in short fresh sessions at fixed moments, a model manager per phase, Node for the mechanics. [owner's picture; the session shape is a call]**

## 4. Before approval: `/darkforge:plan-project`

A new user-invocable skill, on planning branch `task/P0-plan` (`df task start P0 plan`), merged like a phase plan. The session running it acts as the chief for this stage.

### 4.1 Interview (`grill`, new `project` mode)

Rules as today (one question per message, why it matters, options with a recommendation first, repo before owner, `Q-NN` for "not decided yet"). The stop rule changes: it ends only when every item below is answered by the owner, answered by the repo, or recorded as a `Q-NN`.

1. Users and outcome; how the outcome is observed.
2. Each main flow step by step, with its error and empty cases.
3. Data: what is stored, where, for how long, what is sensitive, what delete does.
4. Non-functional, as far as it applies: performance limits, platforms, offline, accessibility, localisation.
5. Scope: in, explicitly out, "not now" (to `memory-bank/backlog.md`).
6. Constraints and risk areas.
7. Security sketch: assets to protect, trust boundaries, inputs from outside.
8. Acceptance: for each requirement at least one **automated** check (a named test or a command whose result is pass or fail). The interview does not close a requirement without one. Checks only a person can make ("looks like the prototype", "feels smooth") are recorded too, marked `manual`. **[owner]**
9. Decision rights and permissions (§4.5).
10. Unknowns nobody has verified (external API, performance, library, platform): spike candidates (§4.4).

Each answer is written to `docs/spec.md` as it is given (the section it belongs to), so the interview can stop and continue in another session, and later be driven from a dashboard.

### 4.2 Spec and roadmap

`docs/spec.md` (template `templates/spec.md`): Outcome; Users; Requirements `R1`, `R2`, ... each with its acceptance checks (`auto`: at least one; `manual`: any number); Flows; Data; Non-functional; Security sketch; Out of scope; Decision rights; Walkthrough (§4.3, when there are no screens); Open questions.

`docs/roadmap.md` (template `templates/roadmap.md`): one section per phase, `## Phase N: <name>`, with Goal (observable), Scope (`R#` ids), Acceptance (the checks of those `R#`), Depends (phase numbers or `none`), Risk notes, Blocked by (`Q-NN` or `none`), Estimate (tokens). `Depends` must be exact: it is what a later parallel mode will use.

`df memory lint` gains: every `R#` of the spec is in exactly one phase's Scope or under the spec's Out of scope; every `R#` has at least one `auto` acceptance check; phase dependencies have no cycle.

Phase numbers are identities, not order **[call]**: a number is given once and never reused or changed. Order comes from `Depends`, then from the order of the sections in the roadmap file. `nextTask` in project mode picks the first roadmap section whose phase is not reviewed and whose Depends are all reviewed. An existing project with phases already built: the roadmap lists only phases still to do, numbered after the highest existing phase plan.

### 4.3 Prototype **[owner]**

Always part of what is approved.
- With screens: the `prototype` skill, `ui` mode, the brief covering the flows of the whole roadmap, under `docs/prototypes/project/`, using the spec's `R#` ids. The owner confirms each assumption as today.
- Without screens (CLI, library, service): the spec's `## Walkthrough` gives, for each flow, sample commands or API calls with the expected output, including failures. Written, not built.

### 4.4 Spikes before approval **[call]**

Unknowns that decide the roadmap's shape are spiked now with the `prototype` skill, `spike` mode (owner's yes per spike, as today). An unknown the owner chooses not to spike becomes a `Q-NN` or a risk note on the phases it touches.

### 4.5 Decision rights and permissions

Asked in the interview, written to the spec's `## Decision rights`:
- What the run may decide alone. Default: the decide-safe rule (undoable by changing code, inside the phase goal, no missing permission, backed by the repo).
- What it must never decide alone: the owner's list (for example public API names, data formats, anything visible in the prototype).
- Push and pull requests, auto-merge.
- Project token budget.
- Spikes during the run: `auto` or `ask` (§5.3).
- Webhook: wanted or not (the address itself is never written to the repo, §5.10).

### 4.6 Approval

The skill shows a summary (phases, `R#` count, open questions, permissions, files to open) and asks with `AskUserQuestion`. On yes it commits the documents and runs `df task finish P0 --title "Project plan"`.

Then `df project approve`, run by Node on its own branch `task/P0A-approve` and merged through the normal finish:
- writes `.darkforge/approval.json`: `{ id, approvedAt, files: { "docs/spec.md": <sha256> }, changes: [] }`;
- copies the permissions of `## Decision rights` into `.darkforge/config.json` (`run.allowPush`, `git.autoMerge`, `run.projectBudgetTokens`, `run.spikes`).

The config is the working copy of those permissions and is not hash-locked: after approval the owner changes them by editing the config (or `df project budget <tokens>`, or the dashboard's gear), without a change request. What stays locked in the spec is the requirements, their acceptance and the "never decide alone" list. **[call]**

Branch ids `P0A` and `CR<nn>` (§5.9; `CR01`, letters and digits only, to fit today's id rule) are planning branches: the plan-branch guard is extended to them and, for them only, also allows those two `.darkforge/` files, which Node writes, never a model session. **[call]**

The approval locks the spec, not the roadmap's structure: the chief may restructure the roadmap (§5.2). The approval is valid while the hash matches `docs/spec.md` on the base branch. `df project status` prints it.

## 5. After approval: `df run --all`

### 5.1 Roles

| Role | What | Session | Model |
|---|---|---|---|
| Engine (Node) | Branch, gate, merge, memory bank, ledger, waits, restarts, notifications | - | - |
| Chief | Project-level judgment at fixed moments (§5.2) | Fresh each time; may edit only `docs/roadmap.md` (§5.2) | `run.chiefModel` (default: `routing.high.reviewer.model`) |
| Phase manager (a "dragon") | Plans one phase, writes its packages and its fix tasks | One per phase, resumed within the phase | `routing.high.reviewer.model` |
| Plan checker | Checks a phase plan against its roadmap section | Fresh, read-only | `routing.high.reviewer.model` |
| Implementer, reviewer, decider | As today, per task | As today | As today |
| Phase reviewer | Cross-task review of a phase | Fresh, read-only | `routing.high.reviewer.model` |
| Verifier | Runs acceptance checks, records evidence | Fresh, agent `verifier`; writes only under `docs/testing/` | `routing.low.implementer.model` |

### 5.2 The chief

The chief never runs continuously. Each call is a fresh session that reads `memory-bank/chief.md` (its log, at most 80 lines, older entries archived per phase) and the inputs named below, and nothing else unless it searches for it.

| Moment | Input | Output (first line) |
|---|---|---|
| Phase start | Roadmap, handoffs of reviewed phases (§6), ledger totals | `GO phase N` with a brief for the manager, or `RESTRUCTURE` (roadmap edited), or `NEEDS OWNER` |
| Phase-level question (manager, plan checker limit, spike inconclusive) | The question, the spec sections it names | `DECIDED` / `NEEDS OWNER` |
| Phase end | Phase reviewer's report, verifier's evidence file, ledger numbers of the phase (tokens against Estimate, fix rounds per task, models) | `CONTINUE`, `FIX` (defect list) or `NEEDS OWNER`; plus handoff, lessons, routing notes |
| Change request (§5.9) | The request, spec, roadmap | Impact file and the proposed edit |
| Project end | All acceptance evidence, ledger | Final report (§5.12) |

Rights **[owner]**: the chief may split, merge and reorder phases and change their Depends and Estimate, as long as every `R#` and every acceptance check stays as approved and stays placed. Changing, dropping or adding a requirement needs the owner. Every roadmap change is logged in `chief.md` with its reason. Node enforces it: after a chief session the roadmap lint (§4.2) must pass and the spec hash must be unchanged, or the edit is discarded and the run asks the owner.

The chief may restructure only phases that have no plan file yet; a phase that is planned or part-built keeps its Scope (changing it is a change request). A split gives the new phase the next free number.

The chief reports its log, its brief and its handoff in its report (sections `## Log`, `## Brief`, `## Handoff`); Node writes them. **[decided]** The only file a chief session may edit is `docs/roadmap.md`, and only at phase start; a phase-end chief is read-only. Anything else a chief session changes or commits is undone by Node, with a copy under `.darkforge/runs/<run id>/stray/`. Node writes the log to `memory-bank/chief.md` (at most 80 lines; past that the oldest entries move to `memory-bank/archive/phase-N.md`) and the handoff to `memory-bank/systemPatterns.md`.

Where the writes land: at phase end, on the open review branch. At phase start Node first opens a roadmap branch `task/RM<nn>-roadmap` (a planning branch, docs and memory-bank only). **[decided]** That branch is merged through the normal finish only when the chief's `RESTRUCTURE` passed Node's checks; the run then picks the next phase from the new roadmap. On `GO` the branch is dropped, any roadmap edit undone, and the log and brief are kept in `run.phases[n]`; the log is written with the phase's plan branch. This saves a gate run and a PR per phase. A `RESTRUCTURE` that Node refuses is undone (a copy of the edit is kept under `.darkforge/runs/<run id>/`) and the phase gets a `Q-NN`. The brief for the manager travels in the manager's prompt.

After a restructure the next phase start may answer only `GO` or `NEEDS OWNER`; the flag is kept on the run, not on a phase, because the next start may be another phase, and a `GO` clears it. **[decided, R3]** An open question in `Blocked by` stays with each of its `R#` through a restructure, also in a split, and a phase that an open question under "Waiting on owner" blocks keeps its Scope; Node checks both. **[decided, R14, R16]**

Task-level questions stay with the existing decider (cheaper, and it has the task context). Its rule gains: the choice is not on the spec's "never decide alone" list. **[decided]** Built: in every run mode, when `docs/spec.md` exists, the task decider gets the same rule text as the chief's phase-level decide (one shared constant); a choice on the list is answered `NEEDS OWNER` and becomes a `Q-NN`. As at phase level, the rule is in the session's system text; Node does not match decisions against the list, since its items are free text.

Phase-level questions (a manager's `QUESTION:` or `BLOCKED:`, a plan still not approved after the fix rounds, a fix-task question at phase end) go to a read-only chief session with the decider's rule plus "never decide anything on the list `Never decide alone`". A `DECIDED` is recorded as `D-NNN (auto, pending owner)` and the manager is resumed with its id. With `run.autonomy: "ask"`, a `NEEDS OWNER`, or a fourth question of the same phase since its last owner question, the phase gets a `Q-NN`. **[decided]**

### 5.3 A phase, step by step

```
chief: phase start            -> GO, with a brief
Node: task start P<N> plan
manager: plan + packages      -> PLANNED | QUESTION | BLOCKED
plan checker                  -> APPROVED | CHANGES REQUIRED (back to the manager)
Node: record, finish P<N>
tasks, one by one             (unchanged engine; security escalation §5.5)
Node: task start P<N>R review
phase reviewer                -> report
verifier                      -> docs/testing/phase-N-acceptance.md
chief: phase end              -> CONTINUE | FIX | NEEDS OWNER
Node: handoff, archive, finish P<N>R, notify
```

Manager. Non-interactive variant of `plan-phase` steps 3 to 5: writes `docs/plans/phase-N-<slug>.md` and the packages, runs the `grill` plan-mode checklist on its own plan. Follows the chief's brief and the routing notes in `chief.md` when it fills the model columns (the policy check of `task begin` still applies). Unknowns: with `run.spikes: "auto"` the engine runs one spike session per unknown (role `prototyper`, in a worktree made and removed by Node) and resumes the manager with the findings; the limits ("network and package installs only; never credentials, real user data or paid services") are instructions on top of the existing run permissions, not a new permission profile, and `run.allowWeb` is not overridden. **[call]** With `"ask"`, or an inconclusive spike, the question goes to the chief and, failing that, becomes a `Q-NN`. **[decided]** Spike sessions are not in delivery step 3: with `run.spikes: "auto"` too, an unknown is reported by the manager as a question and handled as with `"ask"`. The manager may write only this phase's plan and packages under `docs/plans/` and `docs/tasks/`; Node checks it. **[decided, R14]** A phase whose plan branch exists and already had its `GO` continues with the manager; the chief is not asked again. **[decided, R13]**

Plan checker. Every `R#` in the phase's Scope has a task and a named test; nothing outside the Scope; acceptance matches the roadmap; no package names an interface that neither exists in the code nor is produced by an earlier task. At most `escalation.askOwnerAfterFixRounds` rounds, then the chief. **[decided]** Before the checker runs, Node checks the plan itself (one plan file for the phase, at least one task, every package found, its header valid and allowed by the model policy, no task id used before, `memory lint`), and the checker gets the manager's `Assumptions:` to compare with the never-decide list. After the rounds the chief decides how to fix, the manager gets one last round, then the owner is asked.

Phase reviewer. Today's `phase-review` prompt, agent `security-reviewer`. **[decided, R19]** A report that starts with `APPROVED` but uses the word "blocking" is asked about once in the same session; if it still does, those lines count as blocking defects.

Verifier. Runs the Acceptance checks of this phase and of every phase reviewed before it (so a later phase cannot quietly break an earlier one), and records raw output. **[decided]** The list comes from the spec's `auto` checks of the `R#` in each phase's Scope (locked by the approval), with keys `R<id>.<k>`, not from the roadmap's Acceptance lines. A check left out of the report, or reported twice with different results, counts as failed. Evidence goes to `docs/testing/phase-N-acceptance.md`, removed before each run of the verifier. A verifier session whose changes outside `docs/testing/` Node undid is asked once to run the checks again; the second time its checks count as failed, with the changed paths as the defect. **[decided, R18]** A phase with no `auto` check in its Scope is not reviewed; it gets a `Q-NN`. It runs only `auto` checks. An `auto` check that cannot run on this machine is recorded as "not run" with the reason and counts as failed. `manual` checks never block a phase **[owner]**: Node lists them, with how to try each, in the phase's section of the run summary and in the final report, for the owner to check when they can; a problem the owner finds comes back as a change request (§5.9).

Phase end. `CONTINUE` only when the reviewer approved and every `auto` acceptance check passed; Node checks both in the reports and refuses a `CONTINUE` that contradicts them. `FIX`: the manager (same session) writes one fix task per defect into the phase plan; the review row is recorded with status `changes required`; the loop runs the fix tasks and reviews again under the next review id (`P<N>R2`, ...). After `run.maxPhaseReviews` (default 3) the phase is blocked with a `Q-NN`. **[decided]** Defects are the chief's `## Defects`, the reviewer's blocking lines and the failed checks; `CONTINUE` with any of them counts as `FIX`. The reviews are counted since the owner was last asked about the phase. A `FIX` or `NEEDS OWNER` review is merged with its `changes required` row before the question is asked. Should-fix lines go to the backlog.

### 5.4 Fix to the existing flow (delivered first)

Today the `phase-review` skill records the review row as `done` even when the phase is blocked by defects, and `nextTask` reads any `P<N>R*` row with `done` as "phase reviewed", so the fix tasks it just added are never picked. (Found by reading `skills/phase-review/SKILL.md` and `scripts/lib/next.mjs`; to be reproduced in a test first.) Change: a failed review is recorded as `changes required`; `nextTask` counts a phase as reviewed only on `done`; the skill and `df memory lint` accept the new status. This changes the manual flow too, as a bug fix.

### 5.5 Security

- A reviewer's `ESCALATE: security` now does, in every run mode, what `model-routing` § Security escalation says: after the general review is approved, a `security-reviewer` session reviews the branch and its blocking defects go through fix rounds. Once per task. **[decided, R20]** Not when the task's own reviewer is already `security-reviewer`. The security session re-checks its own fix rounds, and also an owner's rejection that arrived during the pass. Anything later keeps "once per task": a new escalation after code changed following the pass becomes a backlog line, and the phase-end chief is told whether the security review ran, was approved, or saw code change after it.
- At phase end the chief's input includes the escalations of the phase and the dependencies added (diff of the manifest and lock files Node finds); the chief names any it wants reviewed as `FIX` items.

### 5.6 Cost

- Each roadmap phase has an Estimate. At phase end the chief compares it with the ledger, corrects the Estimates of later phases, and writes routing notes (for example "low-risk tasks passed without fix rounds: keep the lowest allowed model"; "storage tasks needed three rounds: start one tier higher"), always inside `models.banned`, `models.floors` and `routing`.
- `--budget` and `run.budgetTokens` keep their meaning in `--all`: a cap for one invocation. `run.projectBudgetTokens` is the cap for the project.
- `run.projectBudgetTokens` counts from the first `--all` start after the approval and carries across stops, restarts and waits (stored in `.darkforge/project.json`, local). A change-request approval does not reset it. When spent plus the remaining Estimates exceed it, or it is reached, the run stops and asks; the owner raises the limit to go on. **[call]**
  - **[decided]** A plain stop when the limit is reached comes now, in delivery step 3, so an approved limit is never ignored; the projection from the remaining Estimates stays in delivery step 5. The run stops with `project budget reached` at the next checkpoint. The start is kept as `projectSpentStart` (the ledger total at the first `--all` start) in `.darkforge/run.json`, which every run keeps, not in `.darkforge/project.json`. **[R4]** The count is the ledger's total since then, so plain runs (and the owner's own sessions) between `--all` runs count too: it is the project's cap. **[R22]** It is not reset by a new approval.
- Lessons: a defect class reviewers raised in two or more tasks of the phase becomes one line under `## Lessons` in `systemPatterns.md` (at most 20 lines; the chief replaces the weakest). Managers cite that section in packages' "Read first".

### 5.7 When work is blocked

- A task set aside with a `Q-NN` leaves its phase unreviewed. The run finishes the tasks that do not depend on it, then moves to a roadmap phase none of whose Depends is unreviewed, if there is one; otherwise it stops "waiting on owner".
- The same holds for a phase blocked at planning, at review, or by `Blocked by`, and for any `NEEDS OWNER` from the chief: the phase gets a `Q-NN`, independent phases go on, and the run stops only when nothing is runnable. **[call]**
- Approval no longer valid (checked before each chief session): stop "approval changed".
- Existing stop reasons stay. Answering the `Q-NN` and starting the run again continues from the open step.
- **[decided, R8]** Open tasks of a phase that was already reviewed (for example a follow-up from a rejected decision) are run; the phase is not reviewed again. Later phases' verifiers re-run its checks.
- **[decided, R15, R17]** A decision row marked `(auto` never counts as the answer to a question; any other row that names it does. When the engine records a builder's decision, it writes a `Q-NN` in its text as `question NN`, so the row cannot close that question.
- **[decided]** New stop reasons: `project done`, `waiting on owner: <Q ids>`, `project not approved`, `approval changed`, `project budget reached`, `the roadmap cannot be used: <first lint problem>`, `memory lint fails on <branch>: ...`, and for a plain `df run` that finds a whole-project step open, `a whole-project step is open; continue with darkforge run --all`.

### 5.8 Waiting instead of stopping (`--all` only)

- Usage limit, with `run.waitOnLimit` (default true): status `waiting` until the reset time the session reported, otherwise retry after 30 minutes, doubling up to 5 hours; then the open step continues. Stop works while waiting; the supervisor treats `waiting` as alive.
  - **[decided, R21]** The wait ends one minute after the reset time: the refused session's own, else the latest reset of a used-up window (5-hour or 7-day) from the last quota event seen. A reset more than 8 days ahead is ignored. After a wait that did not help, the next is at least as long as the doubling gives. The waits of one session call add up to at most 8 days; then the run stops with `usage limit`. A session that finished (exit code 0, no error) is used even when a limit event came with it. The owner is notified when the first wait of a session starts, and again, with the session's error, at its second wait without a reset time. Owner requests are handled every 5 s. If the checked-out branch or commit changed during the wait, the run stops (`usage limit: the checkout changed while the run waited; ...`). The same session is then started again: resumed when possible, else new, and a session that may write is told "An earlier session stopped at a usage limit; continue from what is on the branch." Without `--all`, or with `waitOnLimit: false`, a limit stops the run as before.
- PR not merged yet: poll every 60 s up to `run.mergeWaitMinutes` (default 60), then stop with today's reason. **[decided]** With auto-merge or a merge queue, a whole-project run waits for each PR (task, plan, roadmap change or review) before it goes on; the wait is kept in `run.current` (`kind: "merge"`), so the next `--all` continues it.

### 5.9 Change requests **[owner]**

The owner files one from the dashboard ("Change request", free text) or with `/darkforge:plan-project` in a session. While a run is active the skill only records the text as a request file for the engine (the engine owns the checkout; no interview, no edits). With no run active the skill clarifies the change with the owner interactively and then writes the same request. The run does not stop at once. The chief cannot ask back: an unclear request is written up with the chief's reading and its assumptions listed first in the CR file, and the owner's approve or reject is the clarification. **[call]**

1. At the next checkpoint between tasks the engine calls the chief. It writes `docs/changes/CR<nn>.md` (what changes in which `R#` and acceptance; phases affected; open tasks to drop or rewrite; token difference; what stays valid) and the edited spec and roadmap, on branch `task/CR<nn>-change`. Nothing is merged.
2. The owner is notified. Meanwhile the run works only on phases and tasks the CR file lists as not affected.
3. Approve (dashboard, or `df project approve --change CR<nn>`): Node merges the branch, updates `approval.json` (new spec hash, `changes` gains the CR id) and continues. Affected phases that are planned but not reviewed go back to their manager to rewrite or drop the open tasks named, then through the plan checker; tasks already merged stay. Reviewed phases are never reopened: work they need becomes tasks of the running phase or a new phase.
4. Reject: the branch is deleted and the CR file kept on the base with the verdict.

### 5.10 Notifications

Desktop notification and dashboard as today, plus an optional webhook **[owner]**. Events: owner needed, change request ready, phase reviewed, budget, project done, run crashed for good.
- The address may itself be a secret, so it is read from the environment variable `DARKFORGE_WEBHOOK` or from `.darkforge/local.json` (git-ignored), never from the committed config.
- One HTTPS POST, JSON `{ "text": "<project>: <event> - <stop reason or phase> [<Q-NN | CR<nn>>]" }`. No question text, file names, code or tokens of any kind. A failed post is logged and not retried more than twice.

### 5.11 Commands, state, dashboard

- `df run --all [--budget <tokens>] [--allow-push]`; `df project approve [--change CR<nn>]`; `df project status`. `df run` and `df run --once` unchanged.
  - **[decided, R6]** Plain runs (`df run`, `df run --once`) did change, as bug fixes or by this spec: with auto-merge, after a PR is set to merge later the run goes back to the base branch and syncs it, so no record is committed on the task branch (R6); the security pass on `ESCALATE: security` runs in every mode (§5.5); in a project with `docs/spec.md` the task decider never decides anything on the `Never decide alone` list (§5.2); a plain run that finds a whole-project step open stops with `a whole-project step is open; continue with darkforge run --all` (§5.7); and the tokens of plain runs between `--all` runs count toward `run.projectBudgetTokens` (§5.6, R22).
- `run.json`: `mode: "project"`, `current.kind` (`chief` | `plan` | `task` | `phase-review` | `verify`), `current.phase`, the manager's session id per phase. **[decided]** As built: `current.kind` is `roadmap` (step `chief`), `plan` (steps `manager`, `check`, `finish`), `review` (steps `review`, `verify`, `end`, `fix`, `finish`) or `merge`; a task step has no `kind`, as before. Finished results (the reviewer's report, the check results, the verdict) are kept in `run.current`, so a restart does not pay for them again. The manager's session id is `run.phases[n].manager`.
- **[decided]** Until the dashboard step (§9 step 6) `--all` starts from the terminal only; the dashboard shows the run, its `waiting until <time>`, and answers questions. All per-phase state is keyed by phase number, with no "the current phase" global, so two phases could later be open at once. A stopped or crashed run continues the open step as it does for tasks.
- Dashboard, minimum for this spec: a "Whole project" start; a row of phase chips from the roadmap (planned, running, reviewed, blocked, waiting); the waiting state; change request entry and approve/reject; all through the existing allow-list. The visual redesign is spec 2.

### 5.12 Reports

At each reviewed phase the run summary gains a section: how to try it, acceptance evidence, automatic decisions still pending, tokens against Estimate. **[decided]** As built in step 3 the section gives the verdict, the evidence file, the `manual` checks of the phase's requirements ("for you to check"), the automatic decisions still pending and the tokens against Estimate; "how to try it" and `docs/project-report.md` come with step 5. The run does not wait for the owner to read it. At project end the chief writes `docs/project-report.md`: each `R#` with its evidence, how to try the result, pending automatic decisions, roadmap changes made, actual cost.

### 5.13 Configuration (new fields under `run`)

| Field | Default | Meaning |
|---|---|---|
| `chiefModel` | "" (= `routing.high.reviewer.model`) | Model of chief sessions |
| `projectBudgetTokens` | 0 | Limit for the project since approval; 0 = none |
| `waitOnLimit` | true | Wait for the usage limit to reset |
| `mergeWaitMinutes` | 60 | How long to wait for a PR to merge |
| `maxPhaseReviews` | 3 | Reviews per phase before asking the owner |
| `spikes` | "ask" | `"auto"`: the run may spike unknowns while planning |

## 6. Keeping context small

1. Every row of §5.1 is a separate `claude -p` process. None sees another's conversation; files link them.
2. Sessions are pointed at sections: a manager gets its roadmap section and reads the spec by `R#`; packages keep the 4 KB aim. **[decided]** A long part of a prompt (a check list, defects, a report, decisions) longer than 3,000 characters is cut to its first 1,500 in the prompt and written whole to `.darkforge/runs/<run id>/`, which the session reads: a prompt is a command-line argument, and Windows takes about 32,000 characters. `run.denyRead` must therefore not cover `.darkforge/runs/`.
3. Upward reports are bounded. At phase end the chief reports, and Node writes, a handoff of at most 40 lines to `systemPatterns.md` under `## After phase N`: what exists, the interfaces later phases may use (exact names), conventions. The next chief call and the next manager read handoffs, not earlier plans and packages.
4. Node archives at each reviewed phase: that phase's `progress.md` and `decisions.md` rows move to `memory-bank/archive/phase-N.md`, leaving the `P<N>` and `P<N>R*` rows `nextTask` reads; `chief.md` entries older than the last two phases move there too; `activeContext.md` keeps its 60 lines.

A manager is the one session that lives for a whole phase, but it is resumed only to answer about its own plan and to write fix tasks; it does not see task transcripts. Its size is bounded by the phase, and the chief's phase-start brief should keep phases to a size one manager can hold (a guide of about 8 tasks; larger phases are split by the chief). **[call]**

## 7. Unknowns to verify first

1. Whether a `claude -p` session follows `plan-phase`, `grill` (plan mode) and `task-package-writing` reliably with nobody to ask, or needs its own system text. Spike: plan one phase of the demo project (`scripts/dev/demo-project.mjs`) and compare with an interactive plan.
2. Whether the reset time is present in the session stream when a limit is hit, on the current Claude Code version.
3. Whether the engine can make and remove a spike worktree on Windows without leaving locked files.

Findings so far (2026-12-08):
- Unknown 2, partly answered from the code and a captured stream (`test/fixtures/stream/approved.jsonl`): every session emits a `rate_limit_event` whose `unifiedWindows.five_hour` and `.seven_day` each carry `resetsAt` (epoch seconds), and `scripts/lib/session.mjs` already parses the event. The live run of 2026-12-09 (Claude Code 2.1.340, see "Live run findings") confirmed this shape in all 10 sessions, with `status: "allowed"`. Still not seen: the event of a rejected session, and whether it carries `unifiedWindows`. Consequence for § 5.8: the engine keeps the last reset times it saw per window and waits for the window that is exhausted, so it does not depend on the rejected event carrying one.
- Unknown 3, answered by a throwaway test on Windows 11 (git worktree add, files and nested directories written, `git worktree remove --force`, three rounds): works and leaves nothing. When a process still has the worktree as its working directory, the removal reports `Permission denied`, git forgets the worktree but the directory stays. Consequence for § 5.3: the engine stops the spike session's process tree first (`killPid`), then removes the worktree, then deletes a leftover directory with retries, and runs `git worktree prune`.
- Unknown 1, answered yes for a small phase (one run, Opus, Claude Code 2.1.339, through `runSession` with the repo as `run.pluginDir`). Project: a notes CLI in a temp directory with real phase 1 code, a spec and a roadmap; phase 2 was delete and export, with the export format left open on purpose and "file formats the user sees" on the "never decide alone" list. Not compared with an interactive plan, and not tried on a large phase or an existing codebase.
  - The session loaded four skills (the `Skill` tool works although it is not in the allow list of `runSettings`), read the code, reported `QUESTION:` about the format with options, and wrote nothing. Resumed with the answer, it reported `PLANNED:` with a plan and two packages (2.8 and 4.0 KB). Interfaces matched the real code, the acceptance tests kept their exact names, risk and models followed the config, `memory lint` passed and `task next` picked the first task. Only `docs/plans` and `docs/tasks` changed.
  - Cost: 2.6 minutes, about 250,000 tokens in all, of which 195,000 were cache reads and 8,700 output.
  - The manager needs its own short system text, not new skills: "do steps 3 to 5 of `plan-phase`; where a skill says to ask the owner, settle it from the repo or report it; never change the spec or the roadmap; never decide anything on the never-decide list; write only under `docs/plans` and `docs/tasks`; run no git command that changes anything and no `darkforge task` command; first line `PLANNED:`, `QUESTION:` or `BLOCKED:`".
  - Consequence for § 5.3 and § 5.7: the session suggested writing the answer into `docs/spec.md`, which would end the approval. An answer goes to `memory-bank/decisions.md` and the manager is resumed with its id; only a change of a requirement is a change request.
  - Consequence for the plan checker: the manager lists its assumptions (here: two error messages the spec does not word). The checker compares them with the never-decide list.

### Live run findings

2026-12-09, branch `feat/project-engine` at 43bd585, Claude Code 2.1.340 on Windows 11, node 24.20. 10 real sessions through the real engine (`runSession`, and `runEngine(root, { all: true })` for the chief start, GO, phase review, verifier and chief end) on three temporary notes-CLI projects: 1.17 USD (a resumed session's `total_cost_usd` includes the session it resumes, so the reported sum was 1.51), 877k tokens (739k of them cache reads), about 12 minutes. No push, no `gh`.

Confirmed:
- Every reader read every report as the session meant it: the chief at phase start (`NEEDS OWNER`, and after the owner's answer `GO phase 1` with brief and log), the phase reviewer (`APPROVED`, 0 blocking, 3 should-fix), the verifier (3 of 3 `CHECK ... PASS`, evidence file written and committed, nothing else changed), the chief at phase end (`FIX` with one defect and its log), and the task security review the engine starts after `ESCALATE: security` (`CHANGES REQUIRED` with one located blocking line).
- Limit events: every session streams `rate_limit_event` with `status`, `resetsAt` in epoch seconds, `rateLimitType` and `unifiedWindows.five_hour` / `.seven_day` with `utilization`, `resetsAt` and `status`. `toEvents` turns them into the run's `quota` as `limitwait.mjs` expects.
- Resume after a kill: a session killed with `killPid` after its first tool results ends with code 1 and no report, but its session id is known from the init event; resumed with `--resume` and the engine's retry prompt, it kept its whole context and reported `DONE`.
- Reading `.darkforge/runs/`: a chief whose prompt part was cut to a file under `.darkforge/runs/<run id>/` read the file and used its last line. With `run.denyRead: [".darkforge/**"]` the read is refused and the session reports `BLOCKED`, as the docs warn.

Not seen: a rejected limit event (`status: "rejected"`), a `CONTINUE` with a handoff at phase end, a `RESTRUCTURE`.

Deviations and their fixes:
- D1. `CLAUDE_PLUGIN_ROOT` was not set in run sessions, so the gate command of every agent body failed; one reviewer ran the project's gate command instead, another found and ran the gate of the installed plugin 0.10.0. Plain `darkforge run` had the same gap, since every run mode starts its sessions through `runSession`. Fix: `runSession` sets `CLAUDE_PLUGIN_ROOT` to the plugin root the engine runs from (two folders above `scripts/lib/session.mjs`) for every session, and the agent body written to the system file has `${CLAUDE_PLUGIN_ROOT}` replaced by that path, so a PowerShell command, which does not expand the variable, works too.
- D2. The chief put the options of its `NEEDS OWNER` question on the lines below the first, and only the first line reached the owner (`... Options:` and nothing). Fix: `parseChief` keeps, for `NEEDS OWNER`, the lines below the first up to the next heading or report word; `parseDecision` does the same for a decider's `NEEDS OWNER`. The question keeps its 1,000-character cap. The chief's system texts at phase start and end now say that the options and the reason go on the lines directly below, before any heading.
- D3. `I found no blocking defects.` followed by more text on the same line was asked about again (one paid resume of the opus reviewer). Fix: a line also says there is nothing blocking when one of its sentences is a clear negation (`no blocking defects`, `found no blocking ...`, `nothing blocking`, `none are blocking`) and no other sentence of the line has the word. `No blocking defects, but R1 is open to all` and `Nothing here is blocking.` are still asked about.
- D4. The sentence `All defects below are should-fix; none stops the merge.` became a should-fix item, on its way to the backlog. Fix: a should-fix item is a list item or a line that names its place (`file:line`).
- D5. Nothing warned about a `run.denyRead` glob that covers `.darkforge/runs/`. Fix: `darkforge doctor` warns for each such glob, as it does for a `models.banned` entry that would block almost every model; `validateConfig` has no warnings, only errors that stop every command.
- D6. The phase end prompt said `Tokens: 328403, estimate 60000` after three review sessions, because ledger tokens include cache reads. An Estimate is compared with the ledger and, in delivery step 5, added to it for the project budget, so it counts the same tokens; the count stays. Fix: the chief's prompts at phase start and end say that the figures are all tokens the ledger counts, cache reads included, and that an Estimate counts the same; `plan-project` says so where it asks for an Estimate.

## 8. Testing

- With the fake `runSession` of `test/run.test.mjs`: project loop over a two-phase roadmap; chief `RESTRUCTURE` accepted and rejected by the lint; manager question decided and refused; plan-checker rounds; phase end `FIX` then `CONTINUE`; review limit; blocked phase with an independent phase going on; approval changed; budget projection; limit wait and resume; merge wait; crash and resume in every `current.kind`.
- The §5.4 bug reproduced, then fixed.
- `df project approve/status`, roadmap lint, handoff and archive writers, change-request life cycle (approve, reject, affected and unaffected work), webhook payload (nothing but the one line; address never logged).
- Dashboard actions and their validation; skills tests for the new skill and `grill` mode.
- Manual end-to-end on the demo project, added to `docs/testing/e2e-checklist.md`.

## 9. Delivery

One spec, delivered in steps that each work alone **[call]**:
1. The §5.4 fix.
2. `plan-project`: templates, `grill` project mode, prototype for the roadmap, approval.
3. Engine: chief, manager, plan checker, phase reviewer, verifier, handoff and archive, blocking rules, security escalation, waits.
4. Change requests.
5. Cost: estimates, project budget, routing notes, lessons.
6. Webhook and the dashboard minimum.
Docs (user guide, `docs/config.md`, README, CHANGELOG) with each step.

## 10. Left to the builder

- Wording of system texts and report formats, following the parsers in `scripts/lib/report.mjs`.
- Module layout (the project loop may live outside `run.mjs`).
- Dashboard visuals for the additions, in the current style.
- Version numbers per delivery step.
