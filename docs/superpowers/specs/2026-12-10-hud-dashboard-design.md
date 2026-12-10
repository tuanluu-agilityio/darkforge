# darkforge: HUD dashboard (spec 2)

Date: 2026-12-10 · Status: approved by the owner 2026-12-10.

Second of the three specs agreed on 2026-12-08 (see `2026-12-08-whole-project-run-design.md`). Marks: **[owner]** the owner decided it; **[call]** my decision, open to change.

## 1. Why

The owner is not happy with the current dashboard (the "flow" redesign of 2026-12-02). They want a page that looks like the assistant's HUD in the Iron Man films: dangerous, hacker-like, mysterious, and still carrying every piece of information the current dashboard shows. Two things matter most:

- At a glance, the owner sees where the project stands. **[owner]**
- The movement between tasks and agents is drawn live: every handoff (a commit to the gate, a gate result to the reviewer, findings back to the builder, a question up to the owner, a handoff from one task to the next) is visible as it happens. **[owner]**

The owner reviewed thirteen style mockups (A–M), then a reference HUD, and approved mockup v8 with six tabs ("Rất hài lòng"). Review artifact: https://claude.ai/artifact/7AF9yfT4rZRwLaoy5kxFwT. Mockup file: `.superpowers/brainstorm/32270-1796909270/content/dashboard-v8-tabs.html` (throwaway, not product code). Style rules: `docs/superpowers/notes/2026-12-10-hud-style-reference.md`.

## 2. Goals, non-goals, anti-goals

Goals
- The v8 look and six tabs (Overview, Tasks, Approvals, Sessions, Tokens, Project), built on real data. **[owner]**
- Information parity: everything the current dashboard shows has a place (§6). **[owner]**
- Live handoffs between agents and tasks, drawn from real events (§5.5). **[owner]**
- A "run the whole project" control (`darkforge run --all`) on the dashboard: the dashboard minimum of spec 1 step 6, built here in the new style instead of twice. **[owner]**
- The chief is shown as **D.R.A.C.O.** (Delegating Run Authority & Chief Orchestrator). **[owner]**

Non-goals **[owner]**
- Planning or starting a project from the dashboard (interview, launcher): in `docs/backlog.md`.
- Phones and tablets: desktop screens only. Small screens belong to spec 3 (remote access).
- Change requests, project cost estimates, webhook (spec 1 steps 4–6, apart from the run button). Their panels appear when those features exist (§5.4).
- Renaming the chief in code, commands or config: D.R.A.C.O. is a display name; `chief`, `run.chiefModel` and `memory-bank/chief.md` stay. **[call]**

Anti-goals (a failure even if it works)
- Losing a piece of information the current dashboard shows.
- Decorative figures or fake motion: every number maps to real data; a beam is drawn only for a real event; a panel with no data is hidden, never filled with samples.
- A static snapshot that looks live (moving ring or beams on a page that does not update).
- A live update that restarts animations, jumps the scroll, closes an open detail or loses focus (as in the 2026-12-02 spec).
- Weakening any current security guarantee: project text shown as text only, the CSPs, one `</script>`, `EventSource` only behind the live flag, the static page with no network, the action allow-list.
- Motion everywhere, or a page that keeps a laptop's CPU busy in a background tab.

## 3. Constraints

- `templates/dashboard.html` stays one self-contained file used by both modes; `render()` and its placeholders (`/*DARKFORGE_DATA*/null`, `/*DARKFORGE_LIVE*/false`, the meta CSP it relaxes) keep working.
- No dependencies, no build step, no external fonts or images. Inline SVG is fine.
- Live data over the existing SSE stream; controls through the existing `POST api/<action>` routes and the allow-list in `dashboard-server.mjs`.
- Bilingual EN/VI through the page's text table, chosen by `project.ownerLanguage`, with the EN/VI switch.
- Node >= 18 for the collectors; current evergreen desktop browsers for the page.
- README, user guide, `docs/config.md` and CHANGELOG change in the same branch (CLAUDE.md).

## 4. Approaches

1. **Rewrite the one template file, extend `collect()` (chosen).** The page is rebuilt in `templates/dashboard.html` as today: one file, inline CSS and script, fonts as data URIs. `collect()` gains the derived fields the new panels need; Node writes the few events that do not exist yet. Keeps the static snapshot, the CSP and the tests' approach. **[call; the owner handed me the how]**
2. Split the page into files served by the live server (CSS, JS, fonts). Easier to edit, but the static snapshot would no longer be one file, and the server would serve more paths. Rejected.
3. A component framework with a build step. Rejected by the no-dependency, no-build constraint.

## 5. Design

### 5.1 Look

The rules in `docs/superpowers/notes/2026-12-10-hud-style-reference.md` apply, as mockup v8 shows them:
- Navy base about `#05080c` with a faint 56px grid; panels `#0f1e28` at about 88% over the base; one accent (cyan `#3fd8f0`, light `#a8f2ff`, muted `#2a6f82`); amber `#ffb547` only for "needs the owner" or "near a limit"; red `#ff4d3d` only for failure or high risk.
- Panels cut 45° at the top-right and bottom-left (14px), buttons and chips 5–6px; 1px lines; glow only on small lines and LEDs; corner brackets on the stage. No rounded cards, no shadows, no scanlines or glitch.
- Type: Chakra Petch (labels, titles, buttons, uppercase with tracking), JetBrains Mono (numbers, tabular figures), Saira Semi Condensed (sentences). Bundled as WOFF2 data URIs, Latin and Vietnamese subsets, weights 400–600 only. **[call]** Text the owner must read is at least 12px at 1:1 scale; micro labels may be smaller.
- Accent palettes cyan (default), blue, ember, ice, chosen in the gear menu and kept in the browser's `localStorage` (a display preference only; the page works without it).
- Greeting on the Overview: "Good morning / afternoon / evening" by local time, followed by `dashboard.address` when set (§5.8). **[call]**

### 5.2 Stage and layout

- A fixed 1440×900 stage scaled to the window width (never above 1:1). **[owner: desktop only]**
- Below a window width of 1100px the tab's panels leave their absolute places and stack in one column, in reading order, at full width; the ring shrinks to fit. **[call]**
- Top bar: brand, project name, run id and the number of live sessions; six tabs; run controls; gear; EN/VI; clock. Tabs route on the hash (`#overview`, `#tasks`, `#approvals`, `#sessions`, `#tokens`, `#project`); keys `1`–`6` switch tabs when focus is not in a text field.
- A detail opened by a click (a task, a session, a decision) stays open across live updates.

### 5.3 Tabs

Panel positions follow v8; the builder may adjust them for real content. "Data" names the `collect()` field (existing unless marked **new**).

**Overview**

| Panel | Shows | Data |
|---|---|---|
| Greeting | the one-line state: phase, tasks merged of total, the running task and step, how many items need the owner | `phases`, `current`, `state`, `run.current`, `questions`, `run.autoDecisions` |
| Core ring | centre: tasks merged / total of the current phase, the running task and step, "N need you"; outer arc: the phase's tasks (done, running, queued); rim: the agents of the running task, with D.R.A.C.O.; beams for handoffs (§5.5) | as above, `handoffs` **new** |
| Limits | run budget (spent / budget, tokens), the running session's deadline and dollar cap, usage windows 5-hour and 7-day with reset time, project budget in tokens (`run.projectBudgetTokens`, when set) | `run.spent`, `run.budget`, `runSessions` (the live one), `run.quota`, `projectBudget` **new** |
| Phase chain | each task of the current phase: id, title, implementer `model/effort`, state, effort raise mark | the phase `phases.find(p => p.n === current)` (`current` is a phase number), `run.tasks`, `effortRaises` **new** |
| Task pulse | the running task's steps (implement, gate, review rN, fix, finish) with model/effort and times; tokens per minute line; fix rounds of the escalation limit; effort raises in the phase; handoff and gate counts | `run.current`, `flow`, `ledger.timeline`, `handoffs` |
| Spend | tokens and cost of the current phase, a small line over time, cost by model | `ledger`, `cost` |
| Agents | each role of the run with `model/effort`, working or idle, what it does now (last tool and target) | `runSessions` **new** |
| Activity | the last handoffs and run events as sentences | `handoffs`, `run.activity` |
| Waiting on you | `D-NN` auto decisions pending approval (approve/reject, note), `Q-NN` questions (answer box or link to Approvals), a run stopped and why, the failure banner | `run.autoDecisions`, `questions`, `run.status`, `run.reason` |
| Next step | when nothing runs: where we are, next, the command to copy | `where`, `next`, `nextTask` |

**Tasks**: phase chips (reviewed, running, planned); filter chips by state; dependency map; the table of today (task, title, state, risk, implementer, reviewer, deps, rounds, tokens); the detail of the selected task: steps with times, fix history, acceptance, tests, escalation state, recent events, tokens by step, the command to copy. A phase with no plan yet says so.

**Approvals**: everything waiting on the owner (`D-NN` with approve/reject and note, `Q-NN` with the answer box, answered today); run decisions the owner checks after the fact (`run.autoDecisions` already approved or kept, with reject still possible where the engine allows it today); decision log (`decisions.md`, last entries); backlog (`memory-bank/backlog.md`). The change-request panel is hidden until change requests exist.

**Sessions**: the run's sessions (`runSessions` **new**, §5.5a), newest first (role, task, step and round, `model/effort`, live or ended, duration, tokens); the selected session's transcript (tool and target per call, result ok or failed, from the run's event log, at most 200 lines a session); its card (model/effort, start, deadline, dollar cap, input, output, cache read, cache write, cost, exit reason); a timeline of the last 60 minutes with one lane per role, bars for sessions, marks for Node's gate runs and arrows for handoffs. For manual `next-task` work, the sessions of the ledger (`ledger.sessions`) as today.

**Tokens**: totals (all tokens, cost, current phase, current run of its budget, project budget in tokens, cache hit rate); by task with input, output, cache read and cache write (**new** aggregate `ledger.byTaskKind`: today the ledger splits a task by phase only and the cost by token kind only for the whole project); by model; by kind; over time; usage windows; the price table date and overrides; unpriced tokens. Everything the current "Tokens & cost" section shows.

**Project**: shown when the project has `docs/spec.md` or `docs/roadmap.md`, else a short note on `/darkforge:plan-project`. Title "D.R.A.C.O." with its full name. Core ring: D.R.A.C.O. in the centre (phases reviewed / total, its last verdict), one node per roadmap phase on the rim (reviewed, running, planned, blocked, waiting). Panels: roadmap (phases, their requirements, dependencies, checks when known); D.R.A.C.O. log (`memory-bank/chief.md`, last entries); spec and approval (`df project status`: approved, hash matches or not); where we are and next; the whole-project run (phases reviewed, tasks merged, elapsed, budget, `waiting until <time>`), with the run button (§5.6). **New** collector: `projectPlan` (roadmap sections, approval status from `df project status`, chief log lines), read from files the engine already writes. The existing `project` field (the project name) keeps its name.

### 5.4 Panels without data

A panel whose data is absent is hidden and the layout closes the gap: no change requests yet, no project budget, no usage-window data yet, no run ever. A panel whose data is present but empty says so in one line ("Nothing needs you."). This is how the features of spec 1 steps 4–6 appear later without a redesign. **[owner: option A]**

### 5.5 Live handoffs

A **handoff** is one agent or Node handing something to another: `{ id, at, from, to, kind, label, task }`. `kind` decides the colour: `code` and `gate` (accent), `fix` (red), `owner` (amber), `handoff` between tasks (accent, light), `chief` (accent, muted).

Sources, in order of preference:
1. **`darkforge run` events.** Node writes them to the run's event log (`.darkforge/runs/<run>.jsonl`) as `kind: "handoff"` lines at the moments it already knows: a session's report taken (implementer to Node), the gate started and its result (Node to reviewer, or to the implementer on failure), review verdict (reviewer to implementer with findings, or to finish), decide (to decider; decider to owner as `Q-NN`, or back to the task), merge (task to the next task it unblocks), memory written, and in `--all` the chief's verdicts (chief to manager, chief to owner), the manager's plan to the plan checker, phase review and verifier results. **New** in `run.mjs` and `projectrun.mjs`; one line each, no model text beyond the existing redacted first line. The gate gets events of its own (start, pass, fail) because it runs in Node and has none today.
2. **Manual mode** (`next-task` in Claude Code, no run): `collect()` derives handoffs from the ledger (phase changes of a task: implement to review, review to fix) and from `state.json`. Fewer and later than in a run; the page draws the same beams.

`collect()` returns the last 60 handoffs (`handoffs` **new**).

### 5.5a Session events

Today the event log has no session start or end, and effort, deadline and dollar cap exist only in the environment and the system prompt (`session.mjs`). Node therefore writes two more lines per `darkforge run` session **[call]**:
- `kind: "session-start"`: `{ sessionKey, task, step, round, role, agent, model, effort, startedAt, deadline, maxUsd }`, written before the process starts (`sessionKey` is Node's own id for the session, since Claude's `session_id` arrives later in `init`).
- `kind: "session-end"`: `{ sessionKey, endedAt, exit }` where `exit` is one of `report`, `timeout`, `limit`, `auth`, `stopped`, `crashed`, `cap`.

Tool and result lines carry `sessionKey` from then on. `collect()` builds `runSessions` (**new**, distinct from `ledger.sessions`, which stays for manual work) from these lines plus the ledger's usage for the same session. Tool and target lines are written by `session.mjs` from the session's stream, filtered by `toolTarget` as today; they are not authored by Node. Effort raises (`effortRaises` **new**) come from `run.current.raisedEffort` and `fixes[].raised`; in manual mode there is no raise data and the mark is not shown. The page keeps the ids it has drawn and animates only new ones, so an SSE update never replays old beams. The static snapshot draws none.

### 5.6 Controls

- Allow-list gains `run-project`, body `{ budget?, allowPush? }` (same checks as `run-phase`), which starts `darkforge run --all [--budget <tokens>] [--allow-push]` like `run-phase` starts `darkforge run`. `budget` is the run's token budget (`--budget`), as for the other run buttons; the project budget stays `run.projectBudgetTokens` in the config. **[owner: option A; budget meaning a call]**
- The server refuses it, with the reason shown in the toast, when `df project status` does not report an approved spec that matches, when a run is active, or when a crashed run waits to restart (as `run-phase` does today). The button is hidden in those cases.
- The live server's change signature and file watchers also cover `docs/spec.md`, `docs/roadmap.md` and `.darkforge/approval.json`, so the Project tab and the button's state stay current. Read-only, as for the files watched today. **[call]**
- Existing actions keep their routes and bodies: `run-next`, `run-phase`, `stop`, `answer`, `decision`.
- Gear: budget and allow-push as today, plus the accent palette.
- Every control is disabled while its request is in flight and reports the server's reply; nothing is sent in the static snapshot.

### 5.7 Motion and performance

- Only these move: the ring's bands (slow, 30–140 s per turn), beams, the running item's pulse, live counters, the activity line. Everything else is still. **[call]**
- Animations use CSS and `requestAnimationFrame`; at most 6 beams at once (the rest are shown in the feed only); motion pauses when `document.hidden`; with `prefers-reduced-motion` the ring stands still and beams become a short highlight of the two nodes.
- Live updates patch the DOM in place (as in the 2026-12-02 design): no full re-render, so animations, scroll, open details and focus survive.

### 5.8 Config

- New optional `dashboard.address` (string, at most 24 characters, default `""`): appended to the greeting, for example `"sir"`. Unknown or invalid values are ignored with a config warning, as other fields are. **[call]**
- No other config change.

### 5.9 Security and the CSP

- All project text is set as text or escaped before it joins markup, as today; handoff labels and transcript targets come from Node's redacted events.
- The meta CSP and the server's CSP gain `font-src data:` for the bundled fonts; nothing else is relaxed.
- `run-project` is one more fixed action: the server builds the command from the action name and the checked body, never from request text.
- The transcript keeps the redaction rules of today's event log: tool name and target only (filtered by `toolTarget`), no file contents, no model text beyond the existing redacted first line of a result.

## 6. Information parity

Every element of the current dashboard and where it lives now.

| Current dashboard | New place |
|---|---|
| Project name, phase picker | top bar; phase chips on Tasks |
| Live / snapshot label, last update | top bar clock and footer "updated" |
| Run controls (next task, whole phase, stop, gear: budget, allow push) | top bar; gear |
| Failure banner | Overview, Waiting on you (red) |
| Phase rail (plan, tasks, phase review) | Overview outer arc and Phase chain; Tasks phase chips |
| Running task pipeline (implement, decide, review, fix, finish; fix why; activity line) | Overview Task pulse and Activity; Tasks detail |
| Next-task command to copy | Overview Next step; Tasks detail |
| Waiting on you (Q-NN, D-NN with approve/reject) | Overview Waiting on you; Approvals |
| Next step (where we are, next, `/clear`, next command) | Overview Next step; Project "where we are · next" |
| Run result card (summary, details, dismiss) | Overview Waiting on you when a run ended; Sessions card |
| Tokens & cost (ledger bars, by model, by kind, cost kinds, ledger note) | Tokens tab |
| All tasks table with filters | Tasks tab |
| Sessions | Sessions tab |
| Decisions | Approvals decision log |
| Backlog | Approvals backlog |
| Drawer details (task, phase review command) | Tasks detail; Project roadmap |
| Footer (plugin version, generated at) | footer |
| Quota (5-hour, 7-day, reset), stalled run warning, waiting until | Overview Limits; Tokens usage windows; top bar |
| Skipped tasks, follow-ups of a run | Tasks (state chips) and Waiting on you |

A test checks this table: a fixture with every field filled renders each item's text somewhere in the page (§7).

## 7. Testing

- `collect()` additions (`handoffs`, `runSessions`, `effortRaises`, `projectBudget`, `projectPlan`, `ledger.byTaskKind`): unit tests on fixtures, including absent and malformed files (every field reduced to strings, numbers or null as today).
- Handoff and session events: `run.mjs` and `projectrun.mjs` tests assert the event lines at each moment of §5.5, that the gate writes start and result events, and that every session writes `session-start` and one `session-end` with its exit.
- Server: `run-project` accepted and refused (no approval, hash mismatch, a run active, a crashed run waiting to restart, bad body); the new watched files change the signature; CSP headers include `font-src data:` and nothing else new.
- Render: placeholders, one `</script>`, the static page has no `EventSource` and no animation class on the ring; `dashboard.address` escaped.
- Parity: the fixture of §6 renders every listed item.
- Visual: headless screenshots of every tab at 1440×900 and at 1000×800 (stacked), from `test/helpers/dashboard-scenarios.mjs`, checked by eye and attached to the pull request. A manual check on the demo project is added to `docs/testing/e2e-checklist.md` (live run, beams, approvals, run-project).
- Size: the rendered page with fonts stays under 1 MB.

## 8. Docs

- `README.md`: the dashboard section and its screenshot (`docs/images/dashboard.png`, new image of the Overview), the six tabs in one line each, the run-project button in Quick start's unattended path.
- `docs/user-guide.md`: the dashboard chapter rewritten per tab; D.R.A.C.O. named as the chief's display name.
- `docs/config.md`: `dashboard.address`.
- `CHANGELOG.md`: under Unreleased.

## 9. Delivery

One branch, `feat/hud-dashboard`, in steps that each leave a working dashboard **[call]**:
1. Data: the new `collect()` fields and Node's handoff, gate and session events, with tests.
2. Page frame: stage, tabs, look, fonts, Overview.
3. Tasks, Approvals, Sessions, Tokens, Project.
4. `run-project` action and `dashboard.address`.
5. Parity and visual checks, docs.

## 10. Left to the builder

- Exact panel sizes and positions within the v8 composition, as real content needs.
- Wording of labels and sentences in EN and VI.
- How `collect()` splits into modules.
- The font subsetting tool used once to produce the data URIs (not a runtime dependency), and its licence notes in the repo (all three fonts are SIL Open Font License).
