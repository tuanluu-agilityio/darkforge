# darkforge user guide

## What it is

darkforge is a Claude Code plugin that runs a project the way a careful lead would: work is split into phases and small task packages, each task is built by one agent on its own branch, reviewed by a different agent, checked by the project's quality gate, and merged through a pull request. Models are chosen per task by risk, and every subagent call names its model. A memory bank keeps the current state short, so each session starts cheaply, and a token ledger shows where tokens went.

The mechanical parts (branches, gate, merge, ledger, lint) are a Node CLI (`scripts/darkforge.mjs`). The judgment parts are skills the main session follows. Hooks enforce the model policy and record token use.

## Requirements

- Claude Code 2.1.330 or newer (tested), with plugin support and the `Agent` tool (the hooks match on that tool name). Older builds may not run exec-form hooks, and the guard then never runs.
- Node.js 18 or newer on `PATH`. No `npm install`: the plugin has no dependencies.
- `git`.
- `gh`, authenticated, for the pull-request flow. Without it, set `git.prFlow` to `false` or `git.remote` to `null` and tasks merge locally. With `prFlow: false` and a remote set, `task merge` pulls the base branch (`--ff-only`) before the merge and pushes it after, so the next task starts from the merged code; with `remote: null` nothing is pulled or pushed.
- CI checks: in the pull-request flow, darkforge waits on the checks GitHub marks as required (branch protection). List the names you expect in `git.requiredChecks`: if GitHub reports no checks at all and that list is non-empty, the merge is refused. Mark these checks as required in branch protection.
- Windows, macOS or Linux.

## Install

```
/plugin marketplace add tuanluu-agilityio/darkforge
/plugin install darkforge@darkforge
```

Restart Claude Code if it asks. `node "<plugin dir>/scripts/darkforge.mjs" doctor` checks Node, git and gh.

## First run

Open the repository (new or existing) and run `/darkforge:init`. It checks the environment, then asks one question at a time, each with the reason: owner language, project name, stack and gate commands, constraints, risk areas, model policy, git and CI, superpowers. "Not decided yet" is fine: it becomes an open question `Q-NN` in `memory-bank/activeContext.md`.

It writes `.darkforge/config.json`, `memory-bank/`, the constraints file, a marked block in `CLAUDE.md`, and gate skeletons `scripts/check.ps1`/`check.sh` if you want them. Existing files are never overwritten; re-running init changes only the config and the marked block. At the end you can save your policy answers (banned models, routing, language) to `~/.darkforge/defaults.json` to pre-fill the next project's init.

## Daily flow

| Command | What it does |
|---|---|
| `/darkforge:plan-project` | Optional, once per project: a detailed interview, then `docs/spec.md`, `docs/roadmap.md` and a prototype or walkthrough, ending in your approval. See [Planning a whole project](#planning-a-whole-project). |
| `/darkforge:plan-phase` | Clarifies requirements, writes `docs/plans/phase-N-*.md` with risk and models per task, stress-tests the plan, writes task packages in `docs/tasks/`, merges them. |
| `/darkforge:next-task` | Runs one task: branch, implementer, independent review, fix rounds, gate, memory bank, merge, short report with token numbers. |
| `/darkforge:phase-review` | When every task of the phase is merged: whole-phase review by an independent agent, gate, exit checklist with evidence. A review with blocking defects is recorded as `changes required`: its fix tasks run next, then the phase is reviewed again. |
| `/darkforge:status` | Read-only: where you are, what is next, open questions, token ledger. |
| `dashboard --watch --open` or `darkforge run` | Runs the next task or the whole phase unattended; see "Running a phase unattended". |
| `darkforge run --all` | After you approved a project plan: plans, builds, reviews and verifies every phase of the roadmap unattended; see "Running a whole project". |

When a session starts in a darkforge project, a three-line brief names the project and the current task.

Inside `next-task`, two CLI commands do the mechanical steps, so the main session spends its model calls on dispatch, review and the memory bank:

- `darkforge task begin <id>` reads the package header (agent, model, branch, reviewer, risk), refuses a task that an open `Q-NN` names or whose models the policy denies, starts or resumes `task/<id>-<slug>`, and prints the implementer, the reviewer and the base ref.
- `darkforge task finish <id> --title "<title>"` fills the task's token total into its `progress.md` row (a `-` in the Tokens cell), commits `memory-bank/` only, runs `memory lint` and the gate, merges, and prints the task's ledger row. It stops at the first failure with that step's output; a failing gate ends with `next: fix round`. A re-run continues where it stopped; if the gate already passed on the current commit (a merge refusal, a merge queue) it changes nothing and goes straight to the merge. It runs only on the task's own branch while that task is active, so it never commits onto the base branch.

`task start` and `task merge` remain for `plan-phase` and `phase-review` and for manual use.

## Prototypes and spikes

`plan-phase` can settle an unknown before it is frozen into the plan or a task package. Both steps are optional, start only after you say yes, and produce documents, never product code.

- **UI prototype**, before the phase plan. Offered when `grill` finds the phase adds or changes screens you have not seen (not offered when a superpowers plan is the input; you can still ask). The `prototyper` agent builds static, clickable HTML under `docs/prototypes/phase-N/` from a brief that numbers the requirements to show (`R1`, `R2`, ...). It lists anything it could not show and every assumption it made (`A1`, ...), also labelled on screen. You confirm or change each assumption; the answers become `## Decisions` in the prototype README and lines in `memory-bank/decisions.md`. A project design-system skill named in the brief is loaded; otherwise a design skill is used if one is installed.
- **Technical spike**, before task packages. Offered for each unknown `grill` plan mode finds (an external API, performance, a library, platform behaviour). The question, why it matters, the access it may use and its stop rule go in `docs/spikes/P<N>-<slug>.md` first. The agent works in a throwaway worktree; real credentials, real data or paid services only if you name them when you agree. Its answer and evidence go under `## Findings`; the worktree and its branch are deleted, and the plan is updated from the findings. An inconclusive spike becomes an open question, not a guess.

Packages may point to a prototype's decisions or a spike's findings, but still state exact requirements and tests; implementers rebuild everything test-first. As a backstop, `task finish` and `task merge` refuse a plan branch (`task/P<N>-plan`) that changes anything outside `docs/`, `memory-bank/` and the constraints file.

## Planning a whole project

`/darkforge:plan-project` plans every phase of a project at the level of requirements, so later phase plans need fewer questions. It is optional: a project without `docs/spec.md` works as before.

You get:
- `docs/spec.md`: outcome, users, requirements (`R1`, `R2`, ...), flows, data, security sketch, what is out of scope and your decision rights. Answers are written down as you give them, so you can stop and continue later.
- `docs/roadmap.md`: the phases, each with its requirements, dependencies and a token estimate (a guess). `/darkforge:plan-phase` takes its input from here.
- A clickable prototype in `docs/prototypes/project/`, or, for a project without screens, a written walkthrough in the spec.

Every requirement needs at least one automated check (a named test or a command). Checks only a person can make are recorded as manual; they never block, and are collected for you to go through later.

**Approval.** After your yes, `darkforge project approve` records the approval in `.darkforge/approval.json` and copies your decision rights (push, auto-merge, project token budget, spikes) into `.darkforge/config.json`, on a branch of its own (`task/P0A-approve`) that it merges. It runs on a clean base branch that matches the remote, and refuses, changing nothing, when the documents contradict each other or a decision right is missing or unreadable.
- Locked: the spec. Any edit except line endings makes the approval invalid. `darkforge project status` prints `none`, `valid` or `changed`, and exits 0 only for `valid`.
- Not locked: the structure of the roadmap, and the permissions copied into the config, which you can edit there.
- To change the spec, run `/darkforge:plan-project` again and approve again.

`darkforge run --all` builds every phase from this one approval and stops when the approval is missing or no longer valid; see [Running a whole project](#running-a-whole-project). You can still plan and run each phase by hand instead.

`darkforge memory lint` checks the two documents (rule 7): every requirement has an automated check and is in exactly one phase or out of scope, and every phase has a `Depends:` line whose phases exist and form no cycle. A `docs/spec.md` of your own, without the `Auto checks` column, is left alone. Rule 6 refuses to record a phase review as `done` while a task of that phase is open; a review that added fix tasks is `changes required`.

## Running a phase unattended

Once a phase is planned, darkforge can run its tasks without you: one task, or every task until the phase is done. Each task runs in fresh model sessions (`claude -p`), so the cost per task does not grow with the number of tasks, and Node (not a model) does the branch, gate, merge, memory bank and ledger. The builder works directly in the checkout; the reviewer is a separate read-only session.

**From the dashboard (recommended).** Run `node "<plugin dir>/scripts/darkforge.mjs" dashboard --watch --open`. The top bar has **▶ Next** (one task), **▶▶ Phase** (every task until the phase is done), **▶▶▶ Project** (only with an approved project plan; see [Running a whole project](#running-a-whole-project)) and **■ Stop**. The gear (⚙) next to them opens a small popover with the token budget for the run and an "allow push for this run" switch; both apply to the next start.

While a run works, the Overview's task pulse shows the running task's steps (implement, gate, decide, review, fix, finish) with their model/effort and times, and the core ring draws a beam for each handoff between the agents (implementer to gate, gate to reviewer, reviewer back with findings, a question to you). The Activity panel lists the handoffs and the latest tool calls (tool and target, or a result line; never file contents); the Sessions tab has every session of the run with its tool calls. When nothing has happened for `run.stallWarnMinutes`, the top bar says `STALLED` next to the run id; while a whole-project run waits for a usage window it says `WAITING UNTIL <time>`. The Limits panel shows the run's tokens against its budget, the running session's deadline and dollar cap, and your plan's 5-hour and 7-day usage with each window's reset time. Usage windows belong to your Claude account, not to one project: every run writes its latest reading to `~/.darkforge/quota.json`, and each project's dashboard shows the newest reading from any project, with the time and project it came from. darkforge learns the usage only from its own sessions, so a window past its reset says "waiting for a new reading" until the next session reports one. Once the run has ended, "Waiting on you" shows its status, reason, tokens and summary until the next run starts. You answer open questions and approve or reject automatic decisions in "Waiting on you" on the Overview or on the Approvals tab. Closing the page does not stop a run.

**From a terminal.** `darkforge run [--once] [--budget <tokens>] [--allow-push] [--no-restart]`, `darkforge run stop [--now]`, `darkforge run status`.

**When a task gets stuck.** The builder stops after 3 approaches that fail for the same requirement and reports `BLOCKED:`, or reports `QUESTION:` when the package leaves a decision open.

1. Failing tests or gate: fix rounds and escalation (effort, then model) as in `next-task`. Node runs the gate after each implementer round, before any review: a failing gate goes straight to the next fix round, and a passing one is handed to the reviewer, who does not run it again. `task finish` still runs the gate on the commit that merges.
2. A question, with `run.autonomy` `"decide-safe"` (the default): a read-only decision session decides it under the run policy (`templates/run-policy.md`), but only when the choice can be undone by changing code, stays inside the phase goal, needs no permission the run lacks and is backed by the repo. In a project with a `docs/spec.md` it also never decides anything on that spec's `Never decide alone` list (see [Planning a whole project](#planning-a-whole-project)); such a question goes to you. The decision is recorded as `D-NNN (auto, pending owner)`; you approve or reject it later. A rejection goes into the task's next fix round, or becomes a follow-up task when the task is already merged.
3. Otherwise the task is set aside: its work is committed on its branch as `wip: blocked (...)`, an open question `Q-NN` is committed on the base branch, and the run continues with tasks that do not depend on it. When you answer, the task resumes from its branch with your answer.
4. When nothing is left to run, the run stops and notifies you.

**Stop reasons.** Phase done, one task done (`--once`), nothing runnable, waiting for a PR merge, stopped by you, budget reached, usage limit, authentication failed, needs push permission, disk full (less than `run.minFreeMb` free on the project's drive, checked before each step). "Nothing runnable" names any dependency that is not a task id, such as `spike S1` in a `Depends` cell: that task can never run until the cell holds only task ids (`darkforge task next` and `darkforge memory lint` name it too). A usage limit or authentication error stops at once; the next run continues the task from its step. (A whole-project run waits for the usage limit instead; see [Running a whole project](#running-a-whole-project).) A session longer than `run.sessionTimeoutMinutes` (default 45) is stopped and the task set aside. Each session is told its limits at the start: when it started, its deadline in clock time and, with `run.sessionMaxUsd`, its dollar cap, so it can commit working code before the deadline.

**When the engine itself fails.** `darkforge run` starts the engine in a child process and watches it. If the engine crashes (an error, a kill from outside, low memory), the error and its stack are printed, `.darkforge/run.json` gets status `crashed` and the reason, and the engine is started again after `run.restartDelaySeconds` (default 45, doubling up to 10 minutes) at most `run.maxRestarts` times in a row (default 5; an engine that worked for 10 minutes before dying starts the count again). The restarted engine continues the same run from its open step, and the tokens already spent still count against the budget. After the last attempt the run stays `crashed` with "gave up after N restarts" and you get a notification. `darkforge run stop` (or **Stop** on the dashboard) also cancels a pending restart. `--no-restart` runs the engine alone: exit code 0 done, 2 stopped, 1 crashed. `darkforge run status` and the dashboard show `stale` with the last heartbeat, never `running`, when run.json says running but the engine is gone; the next `darkforge run` continues that run. A state file that another process holds open for a moment (seen on Windows as `EPERM` on rename) is retried, and a `run.json` write that still fails is reported and repeated at the next step instead of ending the run.

**Permissions.** Run sessions may edit and run commands in the project, but cannot read secret files (`.env*`, keys, credentials, plus `run.denyRead`), push, use `gh`, publish or browse the web (unless `run.allowWeb`). A guard hook backs these rules for indirect reads; it matches text, so it raises the bar but is not a sandbox. Keep `.darkforge/runs/` out of `run.denyRead`: a session reads the long parts of its prompt (lists of checks, defects, reports) from `.darkforge/runs/<run id>/`, and `darkforge doctor` warns about a glob that covers it. Every push needs your permission: `run.allowPush` or the dashboard box. Without it, a project with a PR flow is refused before any model runs, and a project with a remote but no PR flow merges locally and lists the merges to push yourself. Other plugins you have enabled are turned off in run sessions except those in `run.keepPlugins` (default `["darkforge"]`), which saves tokens.

**The summary.** `.darkforge/runs/<run-id>-summary.md` (also on the dashboard) gives, per task, the result, how to try it, the evidence (gate marker and tests), fix rounds, models and tokens; then the automatic decisions, the tasks set aside with the condition to continue, and the stop reason.

**The event log.** `.darkforge/runs/<run-id>.jsonl` has one JSON line per event: each session's start (`session-start`: task, step, round, role, model, effort, deadline and dollar cap) and end (`session-end`, with how it ended: `report`, `timeout`, `limit`, `auth`, `stopped`, `crashed` or `cap`), its tool calls and results (tool and target only), quota readings, the gate's start, pass or fail (`gate`), and the handoffs between agents (`handoff`: from, to, kind and a short label). The dashboard reads it. A log written by an older darkforge still shows; its sessions are grouped by task, step and role.

Settings (`run` in `.darkforge/config.json`; the fields used only by whole-project runs are in [config.md](config.md)): `autonomy` (`"decide-safe"` or `"ask"`), `budgetTokens` (0 = none), `sessionTimeoutMinutes`, `stallWarnMinutes`, `allowPush`, `allowWeb`, `denyRead`, `keepPlugins`, `sessionMaxUsd` (a per-session cap passed to `--max-budget-usd`; 0 = none), `maxRestarts` and `restartDelaySeconds` (restarts after an engine crash; 0 restarts turns them off), `minFreeMb` (stop with "disk full" below this much free space; 0 = no check), `pluginDir` (load darkforge from a directory, for testing a build) and `claudeCommand` (the `claude` executable, if it is not on `PATH` as a program; an npm install that only provides `claude.cmd` needs this on Windows).

## Running a whole project

After you approved a project plan (see [Planning a whole project](#planning-a-whole-project)), `darkforge run --all` builds the roadmap phase by phase without you: it plans each phase when it reaches it, runs its tasks, reviews and verifies it, and goes on to the next one. It stops when the roadmap is done or when only you can help.

**Starting it.** From the live dashboard: **▶▶▶ Project** in the top bar or in the Project tab's run panel, with the gear's budget and allow-push as for the other run buttons. The button is shown only when `darkforge project status` reports an approved spec that still matches, no run is active and no crashed run waits to restart; if one of these changes before you press it, the server refuses with the reason in the message (`the spec is not approved; run /darkforge:plan-project`, `the spec changed since its approval; approve it again`, `a run is already active`, `a crashed run is waiting to restart; stop it first`). From a terminal: `darkforge run --all [--budget <tokens>] [--allow-push] [--no-restart]`. **Stop** stops it like any other run. `--all` cannot be combined with `--once`. Before it starts, and again before every step and every chief session, the run checks the approval: without one it stops with `project not approved`, after an edit of `docs/spec.md` with `approval changed`. Everything in "Running a phase unattended" holds too: the permissions, the budget for one start (`--budget`, `run.budgetTokens`), restarts after a crash and the summary.

**Who does what.** Every role is a separate `claude -p` session that starts fresh, so no session's context grows with the project. Files link them.

| Role | What it does | Model |
|---|---|---|
| Chief | Judges at project level at fixed moments: the start of a phase, a question from a phase, the end of a phase. Writes no code and no plans. | `run.chiefModel`, by default the model of `routing.high.reviewer` |
| Phase manager | Writes the plan and the task packages of one phase, and later its fix tasks. One session per phase, resumed within the phase. | `routing.high.reviewer` |
| Plan checker | Checks the phase plan against the roadmap. Read-only. | `routing.high.reviewer` |
| Implementer, reviewer, decider | As in a phase run. | As in a phase run |
| Phase reviewer | Reviews the whole phase, agent `security-reviewer`. Read-only. | `routing.high.reviewer` |
| Verifier | Runs the acceptance checks and records their output, agent `verifier`. Writes only under `docs/testing/`. | `routing.low.implementer` |

Node, not a model, picks the next step, handles branches, the gate, merges and the memory bank, and checks every verdict it can. The chief only reports: Node writes its log to `memory-bank/chief.md` (at most 80 lines; older entries move to the archive) and its handoff to `memory-bank/systemPatterns.md`. The only file the chief may edit is `docs/roadmap.md`. When a session changes a file it may not change, or makes a commit, Node undoes it and keeps a copy under `.darkforge/runs/<run id>/stray/`.

**The order of phases.** The next phase is the first roadmap section that is not reviewed and whose `Depends` phases are all reviewed. Phase numbers are names, not an order.

**One phase, step by step.**

1. *Phase start*, on a branch `task/RM<nn>-roadmap`. The chief reads the roadmap, its log, the handoffs of the phases already reviewed and the tokens each used against its Estimate. It answers:
   - `GO phase N`, with a brief for the manager. The roadmap branch is dropped; the chief's log goes in with the phase plan.
   - `RESTRUCTURE`: it changed `docs/roadmap.md`. It may split, merge and reorder phases that have no plan yet and change their `Depends` and Estimate; every requirement and every acceptance check must stay. Node keeps the change only when `docs/spec.md` is unchanged and the roadmap still passes its checks; then the branch is merged and the run picks the next phase from the new roadmap. The phase start that follows may only answer `GO` or `NEEDS OWNER`. A change Node refuses is undone (a copy stays under `.darkforge/runs/<run id>/`) and you are asked.
   - `NEEDS OWNER`: you get a question.
2. *Planning*, on `task/P<N>-plan`. The manager writes the phase plan and its packages, and only those. A question it has goes to the chief (see "What it decides alone"). Node then checks the plan (one plan file, every package found, models allowed by the policy, no task id used before, `memory lint`), and the plan checker reads it. Problems go back to the manager. After `escalation.askOwnerAfterFixRounds` rounds the chief decides how to fix them, the manager gets one last round, and after that you are asked. The approved plan is merged.
3. *Tasks*, one at a time, as in a phase run, with the security review a reviewer asks for (see "Model policy and model-guard").
4. *Review*, on `task/P<N>R-review` (a second review is `P<N>R2`, and so on). The phase reviewer reviews every task of the phase together. Then the verifier runs the `auto` acceptance checks that `docs/spec.md` gives for the requirements of this phase, and those of every phase reviewed before, so a later phase cannot quietly break an earlier one. It writes the raw output to `docs/testing/phase-N-acceptance.md`. A check counts as failed when it fails, cannot run on this machine (`NOT RUN`), is missing from the report, or is reported twice with different results. A verifier that changed files outside `docs/testing/` is told so and runs the checks again; if it does it a second time, its checks count as failed. Any new file the checks leave outside `docs/testing/` that git does not ignore counts as such a change, so let your checks write their output (coverage, build output, logs) only to paths in `.gitignore`. A phase without any `auto` check in its Scope is not reviewed: you get a question.
5. *Phase end*. The chief gets the reviewer's report, the check results, the tokens against the Estimate, the fix rounds per task, the security notes of the task reviewers and the dependency files that changed. It answers `CONTINUE` (with a handoff of at most 40 lines for later phases), `FIX` (with the defects) or `NEEDS OWNER`. Node decides: the phase passes only when the reviewer has no blocking defect and every check passed, whatever the chief says.
   - Passed: the phase's exit checklist is ticked, the handoff is written under `## After phase N` in `memory-bank/systemPatterns.md`, the review row is `done`, the phase's rows in `progress.md` and `decisions.md` move to `memory-bank/archive/phase-N.md`, the branch is merged and you get a notification `phase N reviewed`.
   - Not passed: the manager writes one fix task per defect, the review row is `changes required`, and the branch is merged. The fix tasks run next, then the phase is reviewed again. After `run.maxPhaseReviews` reviews that did not pass (default 3, counted since you were last asked about the phase), you get a question instead.
   - The reviewer's should-fix lines go to `memory-bank/backlog.md`.

Checks only a person can make (`manual`) never hold a phase up. The run summary has a section per reviewed phase: the verdict, the evidence file, the manual checks of its requirements ("for you to check"), the automatic decisions waiting for you, and the tokens against the Estimate.

**What it decides alone.** With `run.autonomy` `"decide-safe"`:
- A task's question goes to the decider, as in a phase run. It never decides anything on the `Never decide alone` list of `docs/spec.md`; such a question goes to you as a `Q-NN`.
- A phase's question (from the manager, or plans that stay unapproved after the fix rounds) goes to the chief, under the same rule. It makes at most 3 such decisions per phase; the fourth question goes to you, and the count starts again after it.
- Every automatic decision is recorded as `D-NNN (auto, pending owner)` for you to approve or reject later. A rejected decision of a phase that is still being planned goes back to its manager.

With `"ask"` every question goes to you. `run.spikes: "auto"` has no effect yet: an unknown that needs a spike becomes a question, as with `"ask"`. A run never changes `docs/spec.md`: your answers go to `memory-bank/decisions.md`.

**When it stops for you.** A task or phase that needs you is set aside with a question `Q-NN` under "Waiting on owner" in `memory-bank/activeContext.md`. The run goes on with the tasks and phases that do not depend on it, and stops with `waiting on owner: Q-01, ...` when nothing else can run. Answer in the "Waiting on you" card of the live dashboard; the answer is recorded as `Answer to Q-NN: ...` in `memory-bank/decisions.md`. Then run `darkforge run --all` again: the phase or task goes on from its open step, with your answer in the prompt.

**Waiting instead of stopping.** A whole-project run waits in two cases:
- *A usage limit*, when `run.waitOnLimit` is `true` (the default). A session that hits your plan's usage limit sets the run to `waiting`; `darkforge run status` and the dashboard show `waiting until <time>`. The run waits until one minute after the reset time it knows: the one the refused session reported, else the latest reset of a 5-hour or 7-day window that is used up. A reset more than 8 days ahead is ignored. Without a reset time it waits 30 minutes, then 60, doubling up to 5 hours. After a wait that did not help, the next one is at least as long as that doubling gives. Then it starts the same session again (resumed when it can be, with a note to continue from what is on the branch). The waits for one session add up to 8 days at most; after that the run stops with `usage limit`. You get a notification when the first wait for a session starts, and again, with the session's error, at the second wait without a known reset time. While it waits, **Stop** works and your answers are taken in. If the checked-out branch or commit changes during the wait, the run stops with `usage limit: the checkout changed while the run waited; ...`: check the checkout, then start `darkforge run --all` again. Without `--all`, or with `run.waitOnLimit` `false`, a usage limit stops the run as before.
- *A pull request*, when it merges later (auto-merge or a merge queue). The run looks every minute, for at most `run.mergeWaitMinutes` (default 60), and goes on only once the PR has merged. Time over: it stops with `waiting for PR merge`, and the next `darkforge run --all` waits on.

**The project budget.** With `run.projectBudgetTokens` above 0, the run stops with `project budget reached` when the tokens the ledger recorded since the first `--all` start after the approval reach it. The count goes on across stops, restarts and waits, and includes plain runs and your own sessions in this project in between; its starting point is kept as `projectSpentStart` in `.darkforge/run.json`. A new approval does not reset it. Raise the value in `.darkforge/config.json` to go on.

**Other stops.** `project done` when every phase is reviewed. `the roadmap cannot be used: ...` and `memory lint fails on <branch>: ...` name a problem in the documents to fix by hand. A plain `darkforge run` that finds a whole-project step open stops with `a whole-project step is open; continue with darkforge run --all`. After a crash or a stop, `darkforge run --all` continues the open step (chief, planning, review, verification, merge or a task) and repeats no merged work.

## Dashboard

`node "<plugin dir>/scripts/darkforge.mjs" dashboard --open` (or ask `/darkforge:status` for a visual view) writes one read-only HTML page and opens it. The page is a 1440×900 stage scaled to fill the window, width and height, and centred, so the whole dashboard is on screen at any size; below a window width of 1100px its panels stack in one column. **⛶** in the top bar, or the key `F`, switches the browser to full screen and back (`Esc` also leaves it). It has six tabs, switched by click, by the address (`#overview` … `#project`) or with the keys `1` to `6`. A panel whose data does not exist yet (no run, no project budget, no usage window) is hidden; one whose data is empty says so in one line. Amber marks what needs you or is near a limit, red a failure or a high risk.

The chief of a whole-project run is shown as **D.R.A.C.O.** ("Delegating Run Authority & Chief Orchestrator"); the config and files still call it the chief (`run.chiefModel`, `memory-bank/chief.md`).

- **Top bar.** The project name, the run id (with `STALLED` or `WAITING UNTIL <time>` when that applies) and the number of live sessions, the six tabs, and on the live page the run controls: **▶ Next**, **▶▶ Phase**, **▶▶▶ Project** and **■ Stop**. The gear (⚙) holds the token budget and the allow-push switch for the next start, and the accent colour (cyan, blue, ember or ice, kept in this browser). Then EN/VI and the clock with the live or snapshot state. The footer has the plugin version, when the page was generated and, live, the last update.
- **Overview.** A greeting with the state in one line (`dashboard.address` is added to the greeting when set). The core ring: in the centre the tasks merged of the current phase, the running task and step, and how many items need you; on the outer arc the phase's tasks (merged, running, queued, blocked or skipped); on the rim the agents, with D.R.A.C.O., the running one lit. Each handoff between agents is a beam: accent for code and gate, red for a fix, amber for a question to you. Around it: Limits (run budget, the session's deadline and dollar cap, the 5-hour and 7-day usage windows, the project budget), the Phase chain (each task with its implementer model/effort, state and an `effort↑` mark when a fix round raised it, then the phase review), the Task pulse (the running task's steps, tokens per minute, fix rounds, effort raises, handoff and gate counts), Spend (tokens and cost of the phase, by model), Agents (each role of the run, working or idle, and its last tool call), Activity (handoffs and tool calls as sentences), Waiting on you, and, when nothing runs, the Next step (where we are, what is next, and the commands to copy).
- **Tasks.** Phase chips (a phase not planned yet says its plan is written when the phase is reached), state filters (running, merged, merge pending, queued, blocked, skipped), a dependency map, and the table: task, title, state, risk, implementer, reviewer, dependencies, fix rounds and tokens. Click a row (or Enter on it) for the task's detail: its steps with times, the fix history with each round's reason, acceptance, tests, effort and model raises, recent events, tokens by step, ledger records and the command to copy. The phase line gives the phase review state and `/darkforge:phase-review` until it is reviewed.
- **Approvals.** Everything waiting on you: questions `Q-NN` with an answer box, automatic decisions `D-NN` with approve, reject and an optional note, and what you answered today. Below: run decisions already approved or kept, to check after the fact; the decision log (`memory-bank/decisions.md`, last entries); the backlog (`memory-bank/backlog.md`).
- **Sessions.** The run's sessions, newest first: role, task, step and round, model/effort, live or how it ended (report, timeout, limit, auth, stopped, crashed, cap), duration and tokens. The selected session's card (start, deadline, dollar cap, input, output, cache read and cache write tokens, cost) and transcript (tool and target per call, with failed calls marked; at most 200 lines). A timeline of the last 60 minutes has one lane per role, a bar per session, marks for the gate and arrows for handoffs. The ledger's session ids and the tasks each ran (as for `next-task` work, with a warning when one session ran several tasks) fill the tab without a run, and sit beside the timeline with one.
- **Tokens.** Totals (all tokens, cost, the current phase, the run against its budget, the project budget, the cache hit rate); by task with input, output, cache read and cache write; by model; by kind; over time; the usage windows; and notes (the price date, unpriced records, price overrides).
- **Project.** Shown when the project has `docs/spec.md` or `docs/roadmap.md`, else a note on `/darkforge:plan-project`. A ring with D.R.A.C.O. in the centre (phases reviewed of total, its last verdict) and one node per roadmap phase (reviewed, running, waiting, active, blocked or pending). Panels: the roadmap (each phase's requirements, dependencies, blockers and estimate), the D.R.A.C.O. log (`memory-bank/chief.md`), the spec and its approval (approved and matching, changed since approval, or not approved), where we are and next, and the whole-project run (phases reviewed, tasks merged, elapsed time, budget) with its **Project** button.

On the live page every update is patched into the page in place: an open detail, a selected session, the scroll position and text you are typing stay. Beams are drawn only for new handoffs, at most 6 at a time; the rest appear in Activity. Motion (the ring, beams and pulses) is used only on the live page, pauses while the tab is hidden and is switched off when your system asks for reduced motion; the static page does not animate and has no controls.

The dashboard also shows an estimated cost in US dollars: on the Overview's Spend panel, and on the Tokens tab per task, model and kind, with the cost of each token kind (input, output, cache write, cache read). It is computed from the ledger at API list prices (the date is shown on the page), so it is an estimate, not a bill: subscription plans, discounts and batch pricing are not reflected. Records with an unknown model or without usage are not priced; they still count in the token figures, and a row that has some of them shows `+?` next to its price, or `?` alone when none of its records is priced. Old records with a cache write that is not split into 5-minute and 1-hour are counted as 1-hour. To correct or add a price, put `prices` in `.darkforge/config.json`, keyed by model (USD per million tokens, all five fields required):

```json
{ "prices": { "opus-5-5": { "input": 4, "output": 20, "cacheWrite5m": 5, "cacheWrite1h": 8, "cacheRead": 0.2 } } }
```

Only model ids of the form `<family>-<version>` (for example `claude-opus-5-5`) can be priced; older ids such as `claude-3-5-sonnet-…` cannot. An invalid entry is ignored and reported in the page's note.

- It reads only the project's files (config, `.darkforge/state.json`, `memory-bank/`, `docs/plans/phase-*.md`, `.darkforge/ledger.jsonl`, `.darkforge/run.json` and the run's event log under `.darkforge/runs/`, `docs/spec.md`, `docs/roadmap.md`, `.darkforge/approval.json`) and writes only the page.
- The page goes to the OS temp directory (one file per project), so the working tree never changes; `--out <file.html>` writes it elsewhere.
- The static page makes no network requests (its fonts and data are inline) and runs no code from your files: every value is shown as text.
- `dashboard --watch [--open] [--port <n>]` serves the same page live instead of writing a file: the running step, round, handoffs, sessions, questions waiting on you, and tokens per finished agent update within about a second, without losing the task you selected. The server listens on `127.0.0.1` only (this computer), the URL contains a secret token that is new on every start (`dashboard: http://127.0.0.1:<port>/<token>/`), and it stops on Ctrl+C. The live page can also start and stop unattended runs (a task, a phase or the whole project), answer questions and approve or reject automatic decisions (see "Running a phase unattended"): it accepts only a fixed list of actions, only from its own page (same token, Host and Origin, JSON body up to 16 KB), and never runs a command built from what it receives. `--watch` cannot be combined with `--out`; a busy `--port` is an error.
- Without `--watch`, run the command again to refresh the page. "Tasks per session" needs ledger records with a session id, which darkforge records from this version on.

## Keeping token use down

The first live end-to-end run (`docs/testing/e2e-checklist.md`, run A) measured where tokens go: the main session (the one you type in) used 85% of them, the subagents 15%, and 93% of all tokens were cache reads. Each model call of the main session re-reads its whole context, so its cost is roughly the number of calls times the context size.

- **One task per session.** `next-task` ends by asking you to start a fresh session (`/clear`) before the next task; the memory bank carries everything the next one needs. Running several tasks in one session makes every later call re-read the earlier tasks.
- **The main session's model is your session model.** Subagents always use their routed models, but the orchestration itself runs on whatever `/model` is set. A cheaper session model lowers the cost of the largest share; the routed implementers and reviewers are not affected.
- **Keep the memory bank short.** `activeContext.md` stays under 60 lines (lint rule) and is read at every start.

## Superpowers (optional)

darkforge works without other plugins. With `superpowers: "auto"` (default) and the [superpowers](https://github.com/obra/superpowers) plugin installed:

- `plan-phase` uses a plan in `docs/superpowers/plans/` for the phase as its requirements input instead of interviewing you.
- Implementer agents load superpowers' test-driven-development skill when it is available.

Set `superpowers` to `"off"` to ignore it.

## Model policy and model-guard

`routing` maps each risk level (`low`, `medium`, `high`) to an implementer and a reviewer, each with an agent and a model. Areas in `riskAreas` always count as high risk. A lower-risk task whose diff touches a security surface (untrusted input, permissions, secrets, shell or SQL, a new dependency) is flagged by its reviewer with `ESCALATE: security`, and `next-task` adds a security-only pass by the `security-reviewer` at the `high` reviewer model. `darkforge run` runs the same pass in every mode (`--once`, a whole phase, `--all`): once the general review approves, a read-only `security-reviewer` session reviews the branch, and its blocking defects go through fix rounds that this session checks again. The pass runs once per task, and not when the task's own reviewer is already the `security-reviewer`. Its should-fix lines go to `memory-bank/backlog.md`. If a reviewer asks for security again after code changed following the pass, the run does not start a second pass: it writes `security review suggested by the reviewer, for code changed after the first one: ...` to the backlog for you to act on. Each role runs at its routing `effort` as well as its model. After `escalation.raiseAfterFixRounds` failed fix rounds the implementer's effort goes up one level (`low`, `medium`, `high`, `xhigh`, `max`) in the same session; one round later it moves up one model tier, keeping the effort; after `escalation.askOwnerAfterFixRounds` (default 4) the session stops and asks you. With no effort left to raise, the model is raised at once. By default high-risk tasks use a `specialist` on Sonnet (half the per-token cost of Opus) with the Opus `security-reviewer`; escalation raises the implementer when fixes fail. Projects set up with `darkforge init` before this default changed have `specialist/opus` written in their config and keep it; set `routing.high.implementer.model` to `"sonnet"` to adopt the new default.

The model-guard hook checks every `Agent` call in a darkforge project:

- a model in `models.banned` is denied for any agent, including built-in agents and other plugins;
- a darkforge agent call without `model` is denied (`models.requireExplicit`: `"darkforge"` default, `"all"`, `"off"`);
- a model below `models.floors` for that agent is denied;
- forks are exempt from the explicit-model rule.

A denial names the rule and the fix. Outside a darkforge project every hook does nothing.

## Configuration

All fields, types and defaults: [config.md](config.md).

## Known limits

Model guard:

- An `Agent` call without `model` to a non-darkforge agent inherits the session model, which the hook cannot see. If the session itself runs a banned model, switch the session model (`/model`); the hook cannot stop that case.
- Hooks need a Claude Code version that names the subagent tool `Agent` in hook input.

Token ledger (`hooks/ledger.mjs`, `darkforge ledger report`) is best effort:

- Hook inputs carry no model. The model of a record is the `message.model` of the last transcript line that has one; it is `null` when no counted line has a model.
- `agent` is the SubagentStop `agent_type`; it is `null` when Claude Code sends an empty string (internal agents such as prompt suggestions in a session run without `--agent`).
- The transcript is written asynchronously and may lag the conversation when Stop fires. Lines not yet written are counted at the next Stop, so the last turn of a session may be missed.
- Lines that share a `message.id` (one API response logged per content block) count once. A response whose lines straddle two Stop (or two SubagentStop) events is counted at the first one; its later lines are skipped, so a few final output tokens may be missed.
- Sidechain lines are counted: a subagent transcript (SubagentStop `agent_transcript_path`) marks every line `isSidechain: true`, and a main transcript has none, so nothing is counted twice.
- `tokens` includes cache reads, which are billed far cheaper than other input; each record also stores `usage` (input, output, cache write, cache read), and the report prints the grand-total breakdown.
- Read offsets are kept per transcript in `.darkforge/offsets/`, so a resumed subagent is counted only for its new lines.
- Task and phase come from `.darkforge/state.json` at the moment the hook runs; set the phase with `darkforge ledger phase <implement|review|fix|orchestrator>`. The model-guard hook also sets it when it allows a darkforge dispatch during a task (builder, specialist, scaffolder: `implement`; reviewer, security-reviewer: `review`); fix rounds go through `SendMessage`, which the hook does not see, so `next-task` sets `fix` and `review` itself. A subagent that finishes after the phase changed is recorded under the new phase.
- Orchestrator tokens are recorded when the main session's turn ends (Stop). The first recorded Stop after `task merge` is attributed to the task just merged; later ones with no active task go to `(no task)`.
- `.darkforge/ledger.jsonl` is local and git-ignored (init adds it to `.gitignore`), so it never blocks a branch switch. `next-task` copies each task's token total into its `memory-bank/progress.md` row, so the committed history keeps the numbers.
- Claude Code runs SubagentStop for the built-in web-fetch subagent only from managed settings, so plugin hooks do not record its tokens.

Process:

- Memory lint rule 3 treats any mention of a `Q-NN` in `memory-bank/decisions.md` as its answer, so a question still listed under "## Waiting on owner" fails the lint: mention open questions in `decisions.md` only once answered.
- With a merge queue, `task merge` stops while the PR waits in the queue and the task stays active; run it again once GitHub shows the PR merged, and it only switches to the base branch, pulls and deletes the task branch.
- The end-to-end run of the skills (init, plan-phase, next-task, phase-review in a live session) is manual; see [testing/e2e-checklist.md](testing/e2e-checklist.md). CI runs the scripts and hooks, including an end-to-end run of the CLI and hooks in a real git repository (`test/e2e-cli.test.mjs`).
