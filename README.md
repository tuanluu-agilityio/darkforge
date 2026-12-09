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
   - **Unattended:** open the live dashboard and press **Next task** or **Whole phase**, or run `darkforge run` in a terminal. Each task runs in fresh `claude -p` sessions per role, and the run ends with a summary.
4. `/darkforge:phase-review`: close the phase.
5. `/darkforge:status` at any time: where you are, what is next, and the token ledger.

After `/darkforge:plan-project` and your approval, `darkforge run --all` in a terminal does steps 2 to 4 for every phase of the roadmap: a chief session decides at each phase start and end, a manager session plans the phase from the real code, the tasks run as above, and a phase reviewer and a verifier check the phase before the run goes on. It stops when the roadmap is done or a question needs you, and by default waits when the usage limit is reached. See [Running a whole project](docs/user-guide.md#running-a-whole-project).

The skills end with the command for the live dashboard, already written out. To open it yourself, run this in a separate terminal in the project folder (Ctrl+C stops it):

```
node "<plugin dir>/scripts/darkforge.mjs" dashboard --watch --open
```

`dashboard --open`, without `--watch`, writes a read-only snapshot instead.

Read the [user guide](docs/user-guide.md), the [config reference](docs/config.md) and a [worked example](docs/example-dark-clipboard.md).

## Workflow

Each phase is planned once, built one task at a time and closed by a whole-phase review. `/darkforge:status` and the dashboard are read-only views and can be used at any point. The live dashboard can also start and stop runs.

```mermaid
flowchart TD
    init["/darkforge:init<br/>interview, config, memory bank"] --> plan
    plan["/darkforge:plan-phase<br/>grill, optional prototype or spike,<br/>phase plan, task packages"] --> build
    build{"build the tasks"} -->|step by step| next["/darkforge:next-task<br/>one task per session"]
    build -->|unattended| run["dashboard: Next task / Whole phase<br/>or darkforge run"]
    next -->|more tasks| build
    run -->|set aside or stopped| build
    next -->|all tasks merged| review
    run -->|phase done| review
    review["/darkforge:phase-review<br/>whole-phase review, exit checklist"] -->|next phase| plan
```

### One task

Both ways run the same steps. Node does the mechanical ones: `task begin` and `task finish` in `next-task`, and the run engine when unattended.

```mermaid
flowchart LR
    begin["Begin<br/>task branch, agent and<br/>model by risk"] --> impl
    impl["Implement<br/>builder / scaffolder / specialist,<br/>test-first"] --> rev
    impl -.->|open question| decide["Decide<br/>safe, reversible: auto<br/>else set aside"]
    decide -.-> impl
    rev["Review<br/>a different agent,<br/>read-only"] -->|changes required| fix["Fix ×N<br/>same implementer"]
    fix --> rev
    rev -->|approved| finish["Finish<br/>memory bank, gate on the<br/>merge commit, merge, ledger"]
    finish -->|gate fails| fix
```

- The model comes from `routing.<risk>` in `.darkforge/config.json`; a task that touches a `riskAreas` path is always `high`. Banned models are blocked by a hook.
- After `escalation.raiseAfterFixRounds` fix rounds the model is raised one tier; after `escalation.askOwnerAfterFixRounds` the owner is asked.
- Decide runs only in unattended runs with `run.autonomy` `"decide-safe"`. Its decisions are recorded as `D-NNN (auto, pending owner)`, and you approve or reject them on the dashboard. A question that is not safe to decide becomes `Q-NN`, and the task waits for you.
- `should-fix` review items do not block; they go to `memory-bank/backlog.md`.
- The phase review is done by `security-reviewer` at the `high` reviewer model. Each `blocking` defect becomes a new fix task in the phase; the review is recorded as `changes required` and the phase is reviewed again once the fix tasks are merged.

### The dashboard

<!-- Screenshots: a made-up demo project; retake with `node scripts/dev/readme-shots.mjs` (Node 22+, Chrome or Edge). -->
The page reads top to bottom, as one flow. Below, a run is reviewing task T23 in round 2, and an automatic decision waits for the owner:

![The live dashboard: run controls, phase rail, task pipeline, and the Waiting on you and Next step cards](docs/images/dashboard.png)

- **Phase rail:** the plan, each task and the phase review. The running task glows, and turns amber when it has gone quiet.
- **Task pipeline:** Implement → Review → Finish for the current task. Decide and Fix appear only when they happen.
- **Cards:** the questions and automatic decisions waiting on you, which you answer in place, and the next step, with the command to copy.
- **Details:** hover any node or step for a tooltip, or click it for a drawer with its acceptance, tests, tokens and timeline. Everything else sits in the collapsed sections at the bottom.

![The detail drawer for a task: status, route, acceptance, tests, tokens by step and ledger records](docs/images/dashboard-drawer.png)

The live server listens on `127.0.0.1` only, and its URL carries a secret token that is new on every start. See [Dashboard](docs/user-guide.md#dashboard) and [Running a phase unattended](docs/user-guide.md#running-a-phase-unattended).

## Credits

- [superpowers](https://github.com/obra/superpowers) by Jesse Vincent (MIT) inspired the skill-driven workflow. darkforge uses it when installed and works without it.
- The one-question-at-a-time `grill` skill is based on the grill-me idea by Matt Pocock (MIT).
- The process comes from Dark Clipboard, a project by Tuan Luu.

No text from these projects is copied here.

## License

MIT. See [LICENSE](LICENSE).
