# darkforge

A Claude Code plugin that runs an AI-first project: phase plans and small task packages, risk-based model routing, an independent review for every task, a quality gate, pull-request merges, a short memory bank and a token ledger.

## Why

Long AI sessions drift and get expensive: they re-read whole specs, pick models by habit, review their own work and forget what was decided. darkforge keeps each session small and checkable:

- every task is built by one agent on its own branch and reviewed by a different one;
- the model for each task comes from the project's routing by risk, is always explicit, and banned models are blocked by a hook;
- the gate must pass on the exact commit that merges;
- the memory bank holds only the current state, so a new session reads two short files;
- the mechanical steps (branch, memory-bank commit, lint, gate, merge) are two CLI commands, `task begin` and `task finish`, so the main session's model calls go to judgment;
- the ledger shows tokens per task, per model and orchestrator vs subagents.

The main session is where most tokens go: in the first measured end-to-end run it used 85% of them. With `task begin` / `task finish` one task's main-session model calls fell from 21 to 8 in a re-run on the same project (one measurement; details in [docs/testing/e2e-checklist.md](docs/testing/e2e-checklist.md)). Run one task per session: see [keeping token use down](docs/user-guide.md#keeping-token-use-down).

No npm dependencies, no network access except `git` and `gh` (`dashboard --watch` only listens on `127.0.0.1`), no telemetry.

## Install

```
/plugin marketplace add tuanluu-agilityio/darkforge
/plugin install darkforge@darkforge
```

## Requirements

- Claude Code 2.1.330 or newer (tested), with plugin support; older builds may not run exec-form hooks, and the guard then never runs
- Node.js 18 or newer
- `git`; `gh` for the pull-request flow
- Windows, macOS or Linux

## Quick start

1. `/darkforge:init` in your repository: answer the interview (one question at a time).
2. `/darkforge:plan-phase`: plan the first phase and its task packages. For a larger project, run `/darkforge:plan-project` first: one interview gives a spec, a roadmap and a prototype you approve once.
3. Build the tasks, in one of two ways:
   - **Step by step:** `/darkforge:next-task` runs one task end to end in this session; then `/clear` and repeat.
   - **Unattended:** open the live dashboard and press **Next** (one task) or **Phase** (the whole phase), or run `darkforge run` in a terminal. Each task runs in fresh `claude -p` sessions per role, and the run ends with a summary. With an approved project plan, **Project** on the dashboard (or `darkforge run --all`) runs every phase.
4. `/darkforge:phase-review`: close the phase.
5. `/darkforge:status` at any time: where you are, what is next, and the token ledger.

After `/darkforge:plan-project` and your approval, **Project** on the live dashboard, or `darkforge run --all` in a terminal, does steps 2 to 4 for every phase of the roadmap: a chief session decides at each phase start and end, a manager session plans the phase from the real code, the tasks run as above, and a phase reviewer and a verifier check the phase before the run goes on. It stops when the roadmap is done or a question needs you, and by default waits when the usage limit is reached. See [Running a whole project](docs/user-guide.md#running-a-whole-project).

The skills end with the command for the live dashboard, already written out. To open it yourself, run this in a separate terminal in the project folder (Ctrl+C stops it):

```
node "<plugin dir>/scripts/darkforge.mjs" dashboard --watch --open
```

`dashboard --open`, without `--watch`, writes a read-only snapshot instead.

Read the [user guide](docs/user-guide.md), the [config reference](docs/config.md) and a [worked example](docs/example-dark-clipboard.md).

## Workflow

There are two ways to work:

- **Phase by phase:** you plan each phase, build its tasks (step by step or unattended) and close it with a phase review.
- **Whole project:** you plan the project once and approve it, then `darkforge run --all` plans, builds, reviews and verifies every phase without you, and stops only when it needs you.

`/darkforge:status` and the dashboard are read-only views and can be used at any point. The live dashboard can also start and stop runs.

### Phase by phase

Each phase is planned once, built one task at a time and closed by a whole-phase review.

```mermaid
flowchart TD
    init["/darkforge:init<br/>interview, config, memory bank"] --> plan
    plan["/darkforge:plan-phase<br/>grill, optional prototype or spike,<br/>phase plan, task packages"] --> build
    build{"build the tasks"} -->|step by step| next["/darkforge:next-task<br/>one task per session"]
    build -->|unattended| run["dashboard: Next / Phase<br/>or darkforge run"]
    next -->|more tasks| build
    run -->|set aside or stopped| build
    next -->|all tasks merged| review
    run -->|phase done| review
    review["/darkforge:phase-review<br/>whole-phase review, exit checklist"] -->|next phase| plan
```

### Whole project

`/darkforge:plan-project` interviews you once and writes `docs/spec.md` (requirements, acceptance checks and a "Never decide alone" list), `docs/roadmap.md` (phases with their dependencies and token estimates) and an optional prototype. You approve the plan once. After that, `darkforge run --all`, started with **Project** on the live dashboard or from a terminal, runs each phase in fresh `claude -p` sessions (the dashboard shows the chief as D.R.A.C.O.):

```mermaid
flowchart TD
    pp["/darkforge:plan-project<br/>spec, roadmap, prototype"] --> approve["you approve once"]
    approve --> runall["dashboard: Project<br/>or darkforge run --all"]
    runall --> pick{"next phase<br/>whose Depends are reviewed"}
    pick -->|none left| done["project done"]
    pick --> start["Phase start: chief<br/>GO / RESTRUCTURE / NEEDS OWNER"]
    start -->|RESTRUCTURE| pick
    start -->|GO| planning["Planning: manager writes plan and packages,<br/>Node and the plan checker check them"]
    planning --> tasks["Tasks: implement, review,<br/>security review if asked, gate, merge"]
    tasks --> rv["Review: phase reviewer reads the whole phase,<br/>verifier runs the auto acceptance checks"]
    rv --> endp["Phase end: chief<br/>CONTINUE / FIX / NEEDS OWNER"]
    endp -->|passed| pick
    endp -->|not passed: fix tasks| tasks
    start -.->|needs you| q["question Q-NN;<br/>other phases go on"]
    planning -.-> q
    endp -.-> q
    q -.->|you answer, run --all again| runall
```

- **Node decides, the chief advises.** Node picks the next step and handles branches, the gate, merges and the memory bank. A phase passes only when the reviewer reports no blocking defect and every acceptance check passed, whatever the chief says.
- **Sessions stay in their lane.** Read-only sessions cannot change files, and the verifier writes only under `docs/testing/`. When a session changes something it may not change, Node undoes it and keeps a copy.
- **What it decides alone.** With `run.autonomy` `"decide-safe"`, small reversible questions are decided and recorded as `D-NNN (auto, pending owner)` for you to approve or reject. Nothing on the spec's "Never decide alone" list is ever decided automatically; it becomes a question `Q-NN` for you.
- **When it needs you**, the phase is set aside with a question and the run goes on with phases that do not depend on it. When nothing else can run, it stops with `waiting on owner: Q-01, ...`. Answer on the dashboard, then run `darkforge run --all` again: it continues from the open step.
- **Waits:** at a usage limit the run waits for the reset and then continues (`run.waitOnLimit`). With auto-merge it waits for each pull request to merge (`run.mergeWaitMinutes`).
- **Budgets:** `--budget` caps one start. `run.projectBudgetTokens` caps the whole project and stops the run with `project budget reached`.
- **Crash-safe:** after a crash, a kill or a stop, `darkforge run --all` continues the open step and repeats no merged work.

Each reviewed phase gets a section in the run summary: the verdict, the evidence file, the manual checks left for you, and the tokens against the phase's estimate. See [Running a whole project](docs/user-guide.md#running-a-whole-project).

### One task

Both ways run the same steps. Node does the mechanical ones: `task begin` and `task finish` in `next-task`, and the run engine when unattended.

```mermaid
flowchart LR
    begin["Begin<br/>task branch, agent,<br/>model and effort by risk"] --> impl
    impl["Implement<br/>builder / scaffolder / specialist,<br/>test-first"] --> gate
    impl -.->|open question| decide["Decide<br/>safe, reversible: auto<br/>else set aside"]
    decide -.-> impl
    gate{"Gate<br/>run once by Node"} -->|passes| rev
    gate -->|fails| fix
    rev["Review<br/>a different agent,<br/>read-only, gets the gate result"] -->|changes required| fix["Fix ×N<br/>same implementer"]
    fix --> gate
    rev -->|approved| finish["Finish<br/>memory bank, gate on the<br/>merge commit, merge, ledger"]
    finish -->|gate fails| fix
```

- The model and its effort come from `routing.<risk>` in `.darkforge/config.json`; a task that touches a `riskAreas` path is always `high`. Banned models are blocked by a hook.
- Default effort (implementer/reviewer): `low` risk medium/medium, `medium` risk medium/high, `high` risk high/high. Configs written by 0.11.0 get these on their own; entries you changed are kept. See [docs/config.md](docs/config.md).
- The gate runs once after each implementer round, before the review: a failing gate goes straight to a fix round, and the reviewer gets the result instead of running it. `task finish` still gates the merge commit.
- After `escalation.raiseAfterFixRounds` fix rounds the implementer's effort is raised one level, one round later its model one tier; after `escalation.askOwnerAfterFixRounds` (default 4) the owner is asked.
- Each unattended session is told its start time, deadline and dollar cap, so it can commit working code in time; a read-only reviewer is told to report in time.
- A run session's first answer is its report. A session still running a minute after it is stopped, so a late background task can no longer replace the report.
- Decide runs only in unattended runs with `run.autonomy` `"decide-safe"`. Its decisions are recorded as `D-NNN (auto, pending owner)`, and you approve or reject them on the dashboard. A question that is not safe to decide, or that touches the spec's "Never decide alone" list, becomes `Q-NN`, and the task waits for you.
- When the reviewer flags a security risk the task's risk level did not predict (`ESCALATE: security`), a `security-reviewer` session reviews the task once before the merge, in every run mode. Its blocking defects go through the fix rounds.
- `should-fix` review items do not block; they go to `memory-bank/backlog.md`.
- The phase review is done by `security-reviewer` at the `high` reviewer model. Each `blocking` defect becomes a new fix task in the phase; the review is recorded as `changes required` and the phase is reviewed again once the fix tasks are merged. In a whole-project run a verifier also runs the acceptance checks before the phase can pass.

### The dashboard

<!-- Screenshots: a made-up demo project; retake with `node scripts/dev/readme-shots.mjs` (Node 22+, Chrome or Edge). -->
Six tabs, switched with the keys `1` to `6`; the page fills the window, and `F` (or **⛶**) makes it full screen. Below, a whole-project run is reviewing task T23 in round 2, and a decision and a question wait for the owner:

![The live dashboard's Overview: the core ring with the agents and handoff beams, limits, the phase chain, the task pulse, spend, agents, activity and Waiting on you](docs/images/dashboard.png)

- **Overview:** the core ring (tasks of the phase, the agents with D.R.A.C.O., beams for each handoff), limits, the phase chain, the running task's steps, spend, agents, activity, Waiting on you and the next step.
- **Tasks:** the phase's tasks with filters, the dependency map, and the detail of a task: steps, fix history, acceptance, tests, tokens and the command to copy.
- **Approvals:** questions to answer and decisions to approve or reject, run decisions to check, the decision log and the backlog.
- **Sessions:** every session of the run with its model, effort, limits, tokens, cost and tool calls, and a 60-minute timeline.
- **Tokens:** totals, budgets, the plan's usage windows (the newest reading from any project's run, with its time), and tokens and estimated cost by task, model and kind.
- **Project:** D.R.A.C.O. (the chief) with the roadmap, its log, the spec's approval and the whole-project run with its **Project** button.

The live server listens on `127.0.0.1` only, and its URL carries a secret token that is new on every start. See [Dashboard](docs/user-guide.md#dashboard) and [Running a phase unattended](docs/user-guide.md#running-a-phase-unattended).

## Credits

- [superpowers](https://github.com/obra/superpowers) by Jesse Vincent (MIT) inspired the skill-driven workflow. darkforge uses it when installed and works without it.
- The one-question-at-a-time `grill` skill is based on the grill-me idea by Matt Pocock (MIT).
- The process comes from Dark Clipboard, a project by Tuan Luu.

No text from these projects is copied here.

The dashboard bundles the fonts Chakra Petch, JetBrains Mono and Saira Semi Condensed, each under the SIL Open Font License 1.1 (see [templates/fonts/OFL.txt](templates/fonts/OFL.txt)).

## License

MIT. See [LICENSE](LICENSE).
