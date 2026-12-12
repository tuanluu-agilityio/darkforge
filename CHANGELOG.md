# Changelog

## [Unreleased]

### Fixed

- The dashboard's 5-hour and 7-day usage windows showed the last reading of this project's own run, however old, so they could differ a lot from the plan's real use (other projects' runs, or a window that had already reset). Every `darkforge run` now also writes its latest reading to `~/.darkforge/quota.json`, and the dashboard of any project shows the newest reading it knows, also with no run in the project. Each window shows its reset time (the 7-day one too), the panel says when and in which project the reading was taken, and a window past its reset shows "waiting for a new reading" instead of its old number.

## [0.13.0] - 2026-12-12

### Added

- Dashboard full screen: **⛶** in the top bar, or the key `F`, switches the browser to full screen and back.

### Changed

- The dashboard's 1440×900 stage now scales to fill the window in both width and height, centred, also above 1:1 on a large screen. Before, it scaled to the window width only, never above 1:1, so a short window cut off the bottom panels.

## [0.12.0] - 2026-12-11

### Added

- Effort in routing: `routing.<risk>.implementer.effort` and `.reviewer.effort` (`low`, `medium`, `high`, `xhigh`, `max`). Defaults (implementer/reviewer): `low` risk `medium`/`medium`, `medium` risk `medium`/`high`, `high` risk `high`/`high`; a failed fix round raises the implementer from there. `darkforge run` passes it as `--effort`, `next-task` as the Agent call's `effort`; `task begin` prints it; the ledger (run sessions), the run summary and the dashboard show `model/effort`. The escalated security review uses `routing.high.reviewer.effort`.
- Each `darkforge run` session is told its limits in its system prompt: start time, deadline in local clock time, and the dollar cap when `run.sessionMaxUsd` is set. A session that may edit is told to commit tested work before the deadline; a read-only reviewer is told to report before it.
- A new dashboard with six tabs: Overview, Tasks, Approvals, Sessions, Tokens and Project. The Overview's core ring shows the phase's tasks, the agents and a beam for every handoff between them, live; around it are limits, the phase chain, the task pulse, spend, agents, activity, Waiting on you and the next step. Sessions lists every session of a run with its model/effort, limits, tokens, cost, tool calls and a 60-minute timeline. Project shows the roadmap, the approval, the chief's log and the whole-project run. The chief is shown as D.R.A.C.O. ("Delegating Run Authority & Chief Orchestrator"). Accent colours in the gear, keys `1` to `6` for the tabs, panels stacked in one column below 1100px. See the user guide, "Dashboard".
- The live dashboard can start a whole-project run: **▶▶▶ Project** (action `run-project`, body `{ budget?, allowPush? }`) starts `darkforge run --all`. It is shown only with an approved spec that matches and no run active or waiting to restart; the server refuses otherwise, with the reason.
- Config field `dashboard.address` (default `""`, at most 24 characters): added to the dashboard's greeting, e.g. "Good evening, sir".
- `darkforge run` and `run --all` write more to the run's event log (`.darkforge/runs/<run-id>.jsonl`): `session-start` and `session-end` per session (role, model, effort, deadline, dollar cap; how it ended), `gate` when Node's gate starts, passes or fails, and `handoff` lines between agents. Tool and result lines carry the session's key.
- The dashboard's fonts (Chakra Petch, JetBrains Mono, Saira Semi Condensed; Latin and Vietnamese) are bundled into the page under the SIL Open Font License 1.1 (`templates/fonts/OFL.txt`); the page still makes no network request.

### Changed

- The dashboard is replaced by the six-tab one above. Everything the old page showed has a place in it: the phase rail is the ring's outer arc and the phase chain, the task pipeline is the task pulse, the drawers are the task detail and the Project roadmap, the collapsed sections are the Tasks, Sessions, Tokens and Approvals tabs, and the run result is shown in Waiting on you until the next run starts. A stalled run, and a run waiting for a usage window, are named next to the run id in the top bar.
- A dollar figure with no priced record now shows `?` instead of `$0.00`.
- Escalation raises the implementer's effort first, in the same session, after `escalation.raiseAfterFixRounds` failed rounds; one round later it raises the model, keeping the effort. `escalation.askOwnerAfterFixRounds` now defaults to `4` (was `3`), so the model step is kept. The same setting also gives a phase plan one more fix round in `run --all`.
- The gate runs once per implementer round, before the review: in `darkforge run` Node runs it, in `next-task` the main session runs `df gate`. A failing gate goes straight to a fix round with no review; reviewers get the result and no longer run the gate (a phase review still does). `task finish` still gates the merge commit.

### Fixed

- A `darkforge run` task is no longer set aside with `the implementer report was unreadable` when its session leaves a background command running. When that command ended, Claude started one more turn, and the run took that turn's text as the report. Now the first result is the report, and a session still running a minute after it is stopped; that exit counts as a clean one.

### Migration

- A config written by 0.11.0 has its routing spelled out without `effort`. An entry still equal to the 0.11.0 default (same agent and model) gets the new default effort; an entry you changed gets none. In a config that names no `effort` anywhere, `askOwnerAfterFixRounds: 3` is read as `4`. To keep the old behaviour, write `effort` into your routing entries and `askOwnerAfterFixRounds: 3`: both are then kept.

## [0.11.0] - 2026-12-09

### Added

- `/darkforge:plan-project`: plan a whole project once. A detailed interview (`grill` project mode) writes `docs/spec.md` and `docs/roadmap.md`, with a prototype of every flow or, without screens, a written walkthrough. `plan-phase` uses the roadmap as its input when there is one.
- `darkforge project approve` records the owner's approval of the spec (`.darkforge/approval.json`) and copies the decision rights into the config; `darkforge project status` says whether the approval still matches the spec.
- `darkforge memory lint` rule 7: the spec and the roadmap agree (every requirement has an automated check and one phase, dependencies exist and have no cycle).
- Config fields `run.projectBudgetTokens` and `run.spikes`, written by `project approve`.
- `darkforge run --all` runs an approved project phase by phase, unattended. For each phase a chief session decides at the start (`GO`, `RESTRUCTURE` of the roadmap within its rights, or `NEEDS OWNER`), a manager session writes the plan and packages from the real code and a plan checker reads them, the tasks run as in `darkforge run`, then a phase reviewer (`security-reviewer`) and a verifier (the spec's `auto` checks of this phase and every phase reviewed before) check the phase, and the chief judges its end. Node checks every verdict it can: a phase passes only with no blocking defect and every check passed. A failed review gets fix tasks and a new review, at most `run.maxPhaseReviews` times before the owner is asked. Node writes the chief's log (`memory-bank/chief.md`), the handoff of each phase (`## After phase N` in `systemPatterns.md`) and archives a reviewed phase's rows in `memory-bank/archive/phase-N.md`. A phase or task that needs the owner gets a `Q-NN`; independent work goes on, and the run stops with `waiting on owner` when nothing else can run. It starts from the terminal; the dashboard shows it but has no button for it yet. See the user guide, "Running a whole project".
- Whole-project runs wait instead of stopping. With `run.waitOnLimit` (default `true`; only with `--all`) a session that hits the usage limit sets the run to `waiting` (`run status` and the dashboard show `waiting until <time>`) until one minute after the known reset time, or, without one, 30 minutes doubling up to 5 hours; a reset more than 8 days ahead is ignored and the waits for one session end after 8 days. Then the same session starts again. The owner is notified when a wait starts; the run stops if the checkout changes during the wait. A pull request that merges later (auto-merge, merge queue) is waited for, looking every minute, for at most `run.mergeWaitMinutes` (default 60).
- `run.projectBudgetTokens` is enforced by `--all`: the ledger's tokens since the first `--all` start after the approval, plain runs in between included, stop the run with `project budget reached`.
- Config fields `run.chiefModel`, `run.waitOnLimit`, `run.mergeWaitMinutes` and `run.maxPhaseReviews`. `run.spikes: "auto"` has no effect yet: an unknown becomes a question, as with `"ask"`. Keep `.darkforge/runs/` out of `run.denyRead`: run sessions read the long parts of their prompts from `.darkforge/runs/<run id>/`.

### Changed

- `darkforge run`, in every mode, now runs the security review a task reviewer asks for with `ESCALATE: security`: once the general review approves, a read-only `security-reviewer` session reviews the branch and its blocking defects go through fix rounds it checks again. Once per task; should-fix lines go to `memory-bank/backlog.md`. A second escalation after code changed following the pass is written to the backlog instead. Before, the run only wrote `security review suggested by the reviewer` to the backlog.
- In a project with `docs/spec.md`, the decider of a task's question (every run mode) never decides anything on the spec's `Never decide alone` list: such a question goes to the owner as a `Q-NN`.
- `grill` and `prototype` put the ids a question blocks in the Blocks cell of its row under `## Waiting on owner`; `next-task` notes that `task begin` reads only that cell.

### Fixed

- `df run` with auto-merge: after a pull request is set to merge later, the run goes back to the base branch and syncs it, so an answer or a record is no longer committed on the task branch.
- `df run` in PR flow no longer stops with `Not possible to fast-forward` after a question or an owner's answer was committed on the local base. Such records go to the remote with the next task's pull request, with merge and with squash merges. Your own unpushed code commits on the base are neither published nor merged; the pull's error still names them.
- A phase review that found blocking defects was recorded as `done`, so the phase counted as reviewed and its fix tasks were never picked. `phase-review` now records such a review as `changes required`; the fix tasks run next and the phase is reviewed again (`P<N>R2`, ...). `darkforge memory lint` refuses to record the review being finished as `done` while a task of its phase is open (rule 6), and the dashboard marks the review node "Changes required".
- Run sessions (every `darkforge run` mode) now get `CLAUDE_PLUGIN_ROOT`, the darkforge the engine runs from, in their environment and in the agent text. Before, the agents' `darkforge gate` command failed there, and a reviewer could improvise another gate or run the gate of a different installed darkforge version.
- The owner question of a chief's `NEEDS OWNER` in `darkforge run --all` keeps the options and the reason written on the lines below its first line; before, the question ended at `Options:`. The same holds for a decider's `NEEDS OWNER`.
- `darkforge doctor` warns when a `run.denyRead` glob covers `.darkforge/runs/`, where run sessions read the long parts of their prompts; with such a glob they report `BLOCKED`.

## [0.10.0] - 2026-12-05

### Added

- Security review reaches tasks whose risk was rated too low. The `reviewer` checks a short security list when the diff touches untrusted input, authentication or permissions, secrets, file paths, shell or SQL commands, deserialization or a new dependency, and puts `ESCALATE: security` on the second line of its report; `next-task` then dispatches the `security-reviewer` for a security-only pass once the review is approved (`model-routing` § Security escalation). An unattended run (`df run`) does not dispatch that pass: it writes `security review suggested by the reviewer: ... (task NNN)` to `memory-bank/backlog.md`, where the dashboard's backlog shows it, and the owner decides.
- `builder`, `specialist` and `scaffolder` carry a security rule: validate untrusted input, never join it into shell, SQL or file paths, keep secrets out of logs, errors and commits, enforce permissions at the data.
- The `security-reviewer` checklist also covers injection, deserialization, authentication and sessions, crypto, requests to user-supplied URLs and new dependencies; the phase review prompt asks for a cross-task security sweep.

### Fixed

- A review report that starts with `APPROVED` and lists a blocking defect (`file:line ... blocking`) no longer counts as an approval. In an unattended run the reviewer is asked once, in the same session, to restate its verdict; a report that still contradicts itself sends the task to a fix round with those defects.
- The gate skeletons `scripts/check.ps1` and `scripts/check.sh` fail with `GATE_NOT_CONFIGURED` until every placeholder step is replaced; they used to print the success marker without running anything. `df run` stops with `gate not configured: ...` before the first session when the gate command is empty or its script still has a placeholder step. Skeletons written by an earlier `init` are not changed: check that yours runs real commands.
- `task merge` with `git.requiredChecks` set no longer merges at once when GitHub answers "no required checks" (no branch protection): it waits for every check of the pull request and merges only when they pass. With `git.requiredChecks` empty nothing changes.
- Files a read-only session (review, decide) leaves in the working tree are no longer deleted: they are moved to `.darkforge/runs/<run id>/stray/`, and a tracked file is copied there before it is restored. A file the owner created or edited in an editor while the session ran is therefore kept. The run summary names the folder.

### Changed

- Agent file size budget raised from 2560 to 2816 bytes to make room for the security rule.

## [0.9.0] - 2026-12-05

### Fixed

- Unattended runs on Windows no longer die on `EPERM: operation not permitted, rename ... run.json` (or `state.json`). Replacing a state file fails for a moment while another process has it open (a dashboard or hook reading it, antivirus); the rename is now retried with a short backoff on `EPERM`, `EBUSY` and `EACCES`, and the temp file is removed when it still fails. A `run.json` write that still fails is reported and written again at the next step; it no longer ends the run.
- Temp files of state writes (`.darkforge/*.tmp`) no longer make the working tree dirty: `init` git-ignores them, a run adds the pattern to `.git/info/exclude` in projects set up earlier, the gate's clean-tree check skips them, and a run removes those left by dead processes when it starts. Before, a leftover temp file made `task finish` refuse ("gate has not passed on this commit with a clean tree").
- The `wip: blocked` commit of a task set aside never stages anything under `.darkforge/` (it used to commit a leftover temp file).
- `run status` and the dashboard no longer show `running` for a run whose engine is gone: they show `stale` with the last heartbeat, or `crashed` with the reason.
- An engine error is printed with its stack and recorded in `run.json` (status `crashed`, the reason), also when it happens outside the engine's own call chain. Before, the run could end with only `Node.js v24...` on screen and `running` in `run.json`.
- A stop between the implementer and the review (budget, owner, full drive) continues with the review; it used to run the implementer again.
- A `Depends` cell holding anything but task ids (for example `004, spike S1`) is named: `task next` prints `none (task 005 depends on "spike", "S1": ...)`, a run stops with `nothing runnable: ...`, and `memory lint` (so also `task finish` of the plan branch) refuses it. Before, the task could never run and nothing said why.

- A file a read-only session (review, decide) leaves in the working tree no longer sets an approved task aside: the run removes the untracked paths that session created and restores the tracked files it changed, leaves alone anything that was dirty before it, and lists what it cleaned in the run summary. Reviewers are told to write scratch output to the OS temp directory. Before, a reviewer's `gate013.log` in the repository root made `task finish` refuse and was committed in `wip: blocked`.
- `task finish` / `task merge` name the files that make the tree dirty (`refused: the working tree is not clean ...: ?? gate013.log; commit or remove it, then re-run`).

### Added

- `darkforge run` restarts a crashed engine by itself: the engine runs in a child process, and after a crash it is started again after `run.restartDelaySeconds` (default 45, doubling up to 10 minutes), at most `run.maxRestarts` times in a row (default 5). The run continues under the same id from its open step, with the tokens already spent counted against the budget. `run stop` and the dashboard's Stop cancel a pending restart; `--no-restart` runs the engine alone.
- Dashboard: the fix loop says why it ran. Under the task pipeline, a line gives the latest round, its model and the first blocking line it was sent to fix; the `Fix ×N` chip shows `↑ <model>` once the implementer was raised and `→ Review` while it runs; its tooltip lists every round. A merged or set-aside task's fix rounds and their reasons stay in its tooltip and detail drawer. The run records each round in `run.json` (`current.fixes`, and `fixes` on each task).
- Stop reason `disk full`: free space on the project's drive is checked before each step, and the run stops with a clear reason below `run.minFreeMb` (default 500; 0 = no check).

### Changed

- An engine error ends the run with status `crashed` (was `stopped` with reason `error: ...`); only an error after the merge started, which needs the owner, still ends `stopped`. A crashed run is continued by the next `darkforge run` under the same run id, like a stale one.
- Exit codes of `darkforge run`: 0 done, 2 stopped, 1 crashed after the restarts were used up (or refused to start).

### Known issues

- `dashboard --watch` reads `run.json` and `state.json` each time they change; on Windows that is enough to make a rename fail (reproduced: about one rename in four fails against a process that reads the file in a loop). The retry covers it; whether the dashboard was the reader in the reported crashes is not proven.
- A session that changes `.darkforge/config.json` or leaves an untracked file under `.darkforge/` and is then set aside leaves that change in the working tree, where the next task refuses to start on it.

## [0.8.0] - 2026-12-03

### Changed

- Dashboard redesigned as a step-by-step flow, read top to bottom, so the current work stands out:
  - Header: a phase switcher. On the live page it also has the run controls (Next task, Whole phase, Stop) and a ⚙ popover for the token budget and the allow-push switch.
  - Phase rail: the plan, each task and the phase review. The running task glows, and turns amber when its session goes quiet.
  - Quiet line under the rail: tasks done, plus tokens and estimated cost, marked "(whole project)". It ends with a run chip that opens the run's details (budget, plan quota, tasks set aside, automatic decisions, summary), during a run and after it.
  - Task pipeline: Implement → Review → Finish for the current task, with each step's agent, model and time. A Decide detour and a `Fix ×N` loop appear only when they happen. One line shows the latest activity, and "Run going · choosing the next task" shows between tasks.
  - Cards: "Waiting on you", where you answer questions and approve or reject automatic decisions in place, and the text you type survives live updates. "Next step" gives the command to copy. After a run ends, a result card appears and can be dismissed.
  - Detail drawer: opens from any rail node, pipeline step, run chip or task row. It shows acceptance, tests, tokens by step, the ledger timeline and a step's recent events, and closes with Esc, ✕ or a backdrop click (20% backdrop).
  - Collapsed sections: Tokens and cost, All tasks, Sessions, Decisions and Backlog.
  - Motion only on the live page, and off when the system asks for reduced motion.
- The dashboard button "Run phase" is now "Whole phase". Step names stay in English in both languages.
- Skills end with a pasteable command for the live dashboard, with the plugin path written out: after `init`, after a phase plan, on every `status`, and after each `next-task`.
- README: two ways to build tasks (step by step, or unattended), a one-task flow with Decide and Fix, and dashboard screenshots.

### Added

- Dashboard data: `nextTask`, a flow model (`scripts/lib/dashboard-flow.mjs`), per-task ledger timelines, and per-step times and recent events of a run.
- `scripts/dev/readme-shots.mjs` retakes the README screenshots from a made-up demo project. It is development only and needs Node 22+ and Chrome or Edge.

## [0.7.0] - 2026-12-01

### Added

- Unattended runs: `darkforge run [--once] [--budget <tokens>] [--allow-push]`, `run stop [--now]`, `run status`. Node orchestrates each task (branch, gate, merge, memory bank, ledger); models run in fresh `claude -p` sessions per role: the builder works directly, the reviewer is a separate read-only session, plus fix and decision sessions. State in `.darkforge/run.json`; one run at a time; a stopped or crashed run continues the open task from its step.
- Blocked tasks: builders report `DONE`, `BLOCKED:` or `QUESTION:` and stop after 3 failed approaches. With `run.autonomy` `"decide-safe"` a read-only decision session settles reversible, in-scope questions the repo backs, recorded as `D-NNN (auto, pending owner)`; anything else sets the task aside (work committed as `wip` on its branch, `Q-NN` committed on the base) and the run continues with independent tasks.
- Stop conditions: budget, usage limit, authentication error, session timeout, owner stop, nothing runnable, waiting for a PR merge. Desktop notification when a run stops; a summary per run in `.darkforge/runs/`.
- Live dashboard controls: Run next task, Run phase, Stop, budget, allow push, answer questions, approve or reject automatic decisions (a rejection becomes a fix round, or a follow-up task written by a package-writer session). A live view of the run: step, fix round, model, the last actions of the active session (tool and target only, secrets redacted), tokens and plan quota use, stall warning.
- `darkforge task next`: the single "next task" rule, used by `next-task` and by runs.
- Run policy (`templates/run-policy.md`) appended to every run session; `run` settings in `.darkforge/config.json`.
- Run sessions cannot read secret files, push, use `gh`, publish or browse (settings deny rules plus a guard hook); other plugins are turned off in them except `run.keepPlugins`.

### Changed

- The token ledger records a run session under its phase and agent (`kind: "run"`).
- `task begin` resumes a task whose branch exists while no task is active (a task set aside by a run).
- The dashboard's live server accepts an allow-listed set of POST actions from its own page; the static page stays read-only.

### Known issues

- The run budget counts recorded tokens, about 90% of which are cache reads, and is checked between sessions, so one session can overshoot it. Claude Code's built-in plugins still load in run sessions.
- A manual `/darkforge:next-task` that resumes a task set aside by a run does not merge the base branch into it first (a run does).
- Two very quick clicks on Run can start two engines; a crash between a follow-up package being written and committed can write it twice.

## [0.6.0] - 2026-11-30

### Added

- Optional UI prototype in `plan-phase`, before the phase plan: a new `prototype` skill (`ui` mode) and `prototyper` agent build static, clickable HTML under `docs/prototypes/phase-N/` from numbered requirements; the agent reports what it could not show and every assumption it made (also labelled on screen), and the owner's answers become decisions.
- Optional technical spike in `plan-phase`, before task packages (`prototype` skill, `spike` mode): one question per unknown, owner-approved access, a stop rule, work in a throwaway worktree, findings in `docs/spikes/P<N>-<slug>.md`; the worktree and branch are removed afterwards.
- `grill`: requirements mode ends with `UI prototype recommended: yes/no`; plan mode check 6 lists unknowns as spike candidates instead of guessing.
- `task-package-writing` may cite prototype decisions and spike findings; packages still state exact requirements and tests. `reviewer` and `security-reviewer` check that product code does not use prototype files or spike snippets without tests.

### Changed

- `task finish` / `task merge` refuse a plan branch (`task/P<N>-plan`) that changes files outside `docs/`, `memory-bank/` and the configured `constraintsPath`, naming them. The merge-precondition diff now uses `--no-renames`, so a rename shows both paths.

### Known issues

- On a plan branch, a doc whose name git quotes (non-ASCII with `core.quotePath` on) or a `Docs/` path is refused; an absolute or `../` `constraintsPath` never matches. The guard errs toward refusing.

## [0.5.0] - 2026-11-27

### Added

- The dashboard shows estimated cost at API list prices: a total, a price per task, model and spender, and cost by token kind. Unpriced records (unknown model or no usage) are flagged with `+?`, not counted as free. `prices` in `.darkforge/config.json` overrides the built-in table.
- Ledger records now carry `usage.cacheWrite5m` and `usage.cacheWrite1h` (5-minute and 1-hour cache writes); `cacheWrite` is still the total.

### Changed

- High-risk tasks now default to a Sonnet implementer (`specialist/sonnet`, was `specialist/opus`); the `security-reviewer` stays on Opus. New projects (`darkforge init` from this version on) get `specialist/sonnet`. Projects set up with `darkforge init` before this version keep `specialist/opus`, because init wrote the full routing into their config; to adopt the new default, set `routing.high.implementer.model` to `"sonnet"` in `.darkforge/config.json` (and in `~/.darkforge/defaults.json` if saved there). Hand-written configs without that key pick it up automatically.

### Known issues

- Costs are estimates at API list prices as of 2026-11-27: subscription plans, discounts, Batch API, fast mode, data residency and Haiku 5.5's long-prompt price are not modelled.
- Cache writes recorded before this version have no 5-minute/1-hour split and are priced as 1-hour writes.
- A record whose model changed mid-window is priced at its last model.
- Only `<family>-<version>` model ids (e.g. `claude-opus-5-5`) can be priced; older ids such as `claude-3-5-sonnet-…` show as unpriced.

## [0.4.0] - 2026-11-27

### Added

- `darkforge dashboard --watch [--open] [--port <n>]`: serves the dashboard live on `127.0.0.1` (secret token in the URL, read-only, no CORS). The page shows the running step, fix round, questions waiting on the owner and tokens per finished agent, and updates within about a second of a change without losing the selection, scroll or focus. `--open` opens a private redirect file, so the token never appears in process arguments. Stop it with Ctrl+C.
- `.darkforge/state.json` records the running step: `since`, `implementer` and `reviewer` (agent and model), and the fix `round`. `task begin`, `ledger phase fix` and the model-guard hook write them.
- New `ask-watch` hook (PreToolUse/PostToolUse on `AskUserQuestion`) records the questions the session is asking the owner as `waiting`; the Stop hook clears them. `next-task` now asks the owner with `AskUserQuestion`.
- The static dashboard shows the same running-step fields as a snapshot.

### Known issues

- `dashboard --watch --open` has been tested on Windows only.
- Token counts arrive when each agent finishes, not while it runs.
- Reloading the live page while a project file is broken shows a plain error page; an open tab keeps the last good data with a banner.
- Two `--watch --open` runs on the same project share one launcher file name.

## [0.3.0] - 2026-11-26

### Added

- `darkforge dashboard [--out <file>] [--open]`: one read-only HTML page of the project (phases, tasks with status and blocking questions, task details, next step, open questions, tokens by task, model and orchestrator vs subagents, tasks per session, decisions, backlog), built from the project's files. Written to the OS temp dir by default, so the working tree never changes; no network requests; every value shown as text. `/darkforge:status` offers it for a visual view.
- Ledger records carry the Claude Code `session` id, so the dashboard can show when one session ran several tasks.

### Known issues

- The dashboard's tasks-per-session panel needs ledger records with a session id, recorded from this version on.
- `dashboard --open` on Windows may not open a path that contains a comma (it fails safely; the path is printed).
- End-to-end checklist run B (with superpowers) has not been done yet; token ledger is best effort.

## [0.2.0] - 2026-11-26

### Changed

- `next-task` hands its mechanical steps to two new CLI commands, so the main session makes fewer model calls. Re-measured on the run-A fixture (one run per task, `docs/testing/e2e-checklist.md`): main-session calls for task 001 went from 21 to 8, orchestrator tokens fell 66% (task 001) and 43% (task 002), and session cost fell 29% and 20%. Run A of the end-to-end checklist measured the main session at 85% of all tokens, with 21 model calls for one task, 12 of them mechanical.
  - `darkforge task begin <id>` reads the package header, refuses a task an open question names or whose models the policy denies, starts or resumes the branch and prints implementer, reviewer and base ref. The `model-routing` skill is loaded only for escalation.
  - `darkforge task finish <id> --title` fills the token total into `progress.md`, commits `memory-bank/` only, runs memory lint and the gate, merges and prints the ledger row; it stops at the first failure and a re-run continues.
- The model-guard hook sets the ledger phase when it allows a darkforge implementer (`implement`) or reviewer (`review`) dispatch during a task.
- `plan-phase` and `phase-review` close with `task finish`.
- `next-task` ends by asking for a fresh session (`/clear`) before the next task.

### Added

- User guide: "Keeping token use down", with the measured split and what drives it.

### Known issues

- Only `next-task` was re-measured under 0.2.0; `plan-phase` and `phase-review` were not.
- End-to-end checklist run B (with superpowers) has not been done yet.
- Token ledger is best effort; see Known limits in the user guide.

## [0.1.1] - 2026-11-26

### Fixed

- `next-task` marked a task `auto-merge pending` whenever `git.autoMerge` was true, even with a local merge (`git.prFlow: false` or `git.remote: null`); the next task then stopped. Only the pull-request flow sets it now.
- `task merge` reported a PR as merged as soon as `gh pr merge` succeeded; with a merge queue the PR was only queued. It now checks that the PR is `MERGED` and otherwise stops with the task still active. Re-running it after the merge only does the local cleanup, and only when a merged PR's head is the current commit and the tree is clean; an older merged PR for a reused branch name never skips the checks.
- `task merge` deleted the local task branch with `git branch -d`, which fails after a squash or rebase merge; it uses `-D` once GitHub reports the PR merged.
- The CLI ended with `process.exit()`, which can cut output written to a pipe; it sets the exit code instead.
- Local merges (`git.prFlow: false` or `git.remote: null`) left every merged task branch behind; `task merge` now deletes it with `git branch -d`, after the push when a remote is set (the branch tracks the remote base); a failure is reported and the merge stands.
- `init` could apply the answers before the owner saw the summary; the skill now waits for the owner's OK.
- Config: elements of `models.tiers`, `models.banned`, `riskAreas`, `git.requiredChecks` and values of `models.floors` must be strings; a `__proto__` key in the file is ignored instead of changing an object's prototype; routing and floors ignore inherited property names.

### Added

- `test/e2e-cli.test.mjs`: an end-to-end run of the CLI and hooks as real processes in a real git repository (init, session brief, task start, model guard, ledger, memory lint, gate, local merge, ledger report), run by CI on every platform.
- `docs/testing/e2e-checklist.md`: run A results (Windows, headless live session) and its ledger report; the phase-review item names the security-reviewer, as the skill does.

### Known issues

- End-to-end checklist run B (with superpowers) has not been done yet; run A passed on Windows (`docs/testing/e2e-checklist.md`).
- Token ledger is best effort; see Known limits in the user guide.

## [0.1.0] - 2026-11-23

### Added

- Skills: `init`, `plan-phase`, `next-task`, `phase-review`, `status` (slash commands) and `grill`, `task-package-writing`, `model-routing` (used by the others).
- Agents: builder, specialist, reviewer, security-reviewer, scaffolder, verifier.
- CLI `scripts/darkforge.mjs`: `doctor`, `init apply|defaults`, `gate`, `memory lint`, `ledger phase|report`, `task start|merge`.
- Hooks: model-guard (PreToolUse on `Agent`), token ledger (SubagentStop, Stop), session brief (SessionStart).
- Templates for the project layer: memory bank, constraints, phase plan, task package, `CLAUDE.md` block, gate skeletons.
- Docs: user guide, config reference, worked example, end-to-end checklist.
- CI: `node --test` on Windows, macOS and Linux with Node 18 and 22.

### Known issues

- The manual end-to-end run (`docs/testing/e2e-checklist.md`) has not been done yet for this release.
- Token ledger is best effort; see Known limits in the user guide.
