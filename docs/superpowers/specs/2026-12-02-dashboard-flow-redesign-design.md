# darkforge: dashboard flow redesign

Date: 2026-12-02 · Status: approved by owner 2026-12-02

## 1. Why

The owner finds the current dashboard hard to focus on: too many panels of equal weight (figures, run panel, phase cards, task table, detail, next step, questions, tokens, cost, sessions, decisions, backlog) sit side by side, so the eye does not know where to look. Since 0.7.0 the dashboard is also where runs are started and stopped, but that control was added as one more panel.

The owner wants a modern page that reads as a flow, step by step from A to B to C, where what is happening now stands out and moves, and where details appear on hover or click instead of being on screen all the time.

## 2. Goals, non-goals, anti-goals

Goals
- The first screen answers three things at a glance: where the phase is, which step the running task is in (and whether it is moving), and what is waiting on the owner.
- The phase and the running task are drawn as flows: a phase rail and a task pipeline, with the current item highlighted and animated.
- Every other piece of information stays reachable: by hover (short facts), by click (a detail drawer), or in collapsed sections below the flow.
- Live updates change the page in place: animations, scroll, an open drawer and focus survive an update.

Non-goals
- New server routes, new actions or new files written by darkforge. The page uses the data `collect()` returns, plus a few fields derived from files it already reads (5.8).
- Planning from the dashboard.
- A light theme.

Anti-goals (a failure even if it works)
- Moving the old panels back onto the first screen under new styling.
- Motion everywhere. Only the current item moves; everything else is still.
- A live update that restarts animations, jumps the scroll, closes the drawer or loses focus.
- Weakening any current security guarantee: every project value shown as text, the CSPs, the single `</script>`, `EventSource` only behind the live flag, static mode with no network.
- A static page that looks live (moving parts on a snapshot).

## 3. Constraints

- `templates/dashboard.html` stays one self-contained file used by both modes; `render()` and its placeholders (`/*DARKFORGE_DATA*/null`, `/*DARKFORGE_LIVE*/false`, the meta CSP it relaxes) keep working as now.
- No dependencies, no build step, no external fonts or images (CSP `img-src data:` only). Inline SVG is fine.
- Bilingual EN/VI through the existing `T` table and `V()` helper.
- Live data arrives over the existing SSE stream; controls use the existing `POST api/<action>` routes (`run-next`, `run-phase`, `stop`, `answer`, `decision`) with the same bodies.
- Node >= 18 for `collect()`; the page targets current evergreen browsers (it already uses `color-mix`).

## 4. Approaches

Layout (owner's choice, from mockups):
- **A. Horizontal two-level flow (chosen).** A phase rail on top, the running task's pipeline below it, then two cards: "Waiting on you" and "Next step".
- B. Vertical task timeline with a live activity feed beside it. Good for watching an agent work, but the phase-level flow is less clear.
- C. Kanban lanes, one per step. Shows the whole phase but makes the running task less prominent.

Where the rest goes (owner's choice):
- **1. One page with a detail drawer (chosen).** Clicking a rail node or a pipeline step slides a drawer in from the right; the flow stays visible behind it. Summary sections (tokens, sessions, decisions, backlog, task list) are collapsed rows below the flow.
- 2. Separate tabs (Flow, Tasks, Tokens, Log). Cleaner, but the flow disappears while reading details.

How it is built (owner's choice):
- **Rewrite `templates/dashboard.html` in place (chosen).** Same data contract plus a few derived fields; one source; existing tests keep their intent.
- Keep the old page behind a `--classic` flag. Rejected: two views of the same data to maintain, and the owner wants the old layout gone.
- A framework or build step (Preact, Svelte). Rejected: breaks "no dependencies" and the single-file static mode for a page that does not need it.

## 5. Design

### 5.1 First screen

```
darkforge  [Phase 3 ▾]  ● Live 14:32        [▶ Next task] [▶▶ Whole phase] [■ Stop] [⚙]  EN|VI
 ✓Plan ━━ ✓T3.1 ┅┅▶ ●T3.2 ── ○T3.3 ── ○T3.4 ── ○Phase review          ← phase rail
 2/4 tasks · 1.24M tokens · ≈$3.10                                    ← one quiet line
 T3.2 · Dashboard POST actions · 18 min
 [✓ Implement] ━━▶ [● Review · round 2] ──▶ [ Finish ]                ← task pipeline
       ╰ ✓ Decide (1)         ⟲ Fix ×1                                ← detours, only when they happened
 ↳ reading scripts/lib/dashboard-server.mjs                           ← latest activity
 [ Waiting on you · 1 ]   [ Next step ]
 ▸ Tokens & cost   ▸ All tasks   ▸ Sessions   ▸ Decisions   ▸ Backlog  ← collapsed
```

### 5.2 Header

- Brand, project name, a phase switcher (button showing the selected phase; opens a small list of all phases with their status) that replaces the phase cards, live indicator (as now), language toggle.
- The phase switcher changes only the rail and the quiet line under it. The pipeline and cards always follow the running task, or the engine's next task. A live update does not move the owner's selection; when the owner has not picked a phase, the selection follows the current phase. (Builder check, my call.)
- Live mode only: run controls. "Next task" and "Whole phase" are the primary buttons when no run is going; "Stop" is enabled only while a run is going (same rule as now). Budget and "allow push for this run" move into a small settings popover (⚙) next to them and are sent with the start request as now. The control message (`#ctlMsg` today) shows as a short toast.
- The old figures row is removed; its useful numbers become the one quiet line under the rail.

### 5.3 Phase rail

- Nodes in order: "Plan", each task of the selected phase in plan order, "Phase review".
- Node states from current data: done (green, check), running (accent, glowing), merge pending (amber), blocked (red), to do (hollow). "Plan" is done once the phase plan exists; "Phase review" is done when `p.reviewed`.
- The segment from the last done node to the running one flows (moving dashes); other segments are solid (done) or plain (to come).
- Hover on a node: task id and title, status, risk, implementer → reviewer, tokens and cost, blockers. Click: opens the drawer for it (5.6).
- Many tasks: the rail scrolls horizontally; the running node is kept in view.

### 5.4 Task pipeline

The engine does not move in a straight line: there is no real "begin" step, Decide is a detour from Implement and back, and Fix loops with Review. The pipeline therefore never marks as done a step that did not happen. (Owner's choice, 2026-12-02, over six fixed boxes with "skipped" marks.)

- Main line, three steps: **Implement → Review → Finish**.
- Detours appear only when they happened, attached to their main step, with a count:
  - **Decide** hangs under Implement ("✓ Decide (1)"; current and glowing while a decide session runs). Implement is current again after a decide.
  - **Fix** is a loop marker between Review and Fix ("⟲ Fix ×N"); while a fix session runs, the marker is the current item and glows. Review shows "round N" when N > 0.
- Which task: `run.current.task` during a run, else `state.task`. With neither, the pipeline shows dimmed the task the engine would run next (5.8), with "Next task" as the main call to action in live mode, or the command to copy in static mode.
- Current item: `run.current.step` during a run (`implement`, `decide`, `review`, `fix`, `finish`). Without a run, from `state.phase`: `implement`, `review`, `fix` map to their items; `orchestrator` keeps the last finished item done and makes its outgoing connector flow, labelled "main session" (it is also what `merge()` writes, so Finish is current when the review has passed). Builder's call within that rule.
- Step `package` (engine writing a follow-up task package, `task: null`): the pipeline is replaced by one line, "writing a follow-up package for decision D-x", glowing as the current item.
- Done items show their start time when known; the current one shows elapsed time. Times and durations of Review and Fix are those of the current round. Each item shows its agent and model (from `state.implementer`/`state.reviewer` or `run.current.model`).
- Stall (`run.stalled`): the current item turns amber, stops glowing and shows "no activity for N min".
- Under the pipeline, one line with the latest activity of the current task ("↳ Read …", "↳ Bash …", status first line). A new line fades in.
- Hover on an item: agent, model, start, duration, and tokens where the ledger has them (`ledger.byTask[id]` has `implement`, `review`, `fix`, `orchestrator`; Decide and Finish count as `orchestrator` and say so). Click: the drawer for that item (its activity).

### 5.5 Cards: "Waiting on you" and "Next step"

- "Waiting on you": count in the heading, warning colour when non-zero. Lists, in this order: questions asked in Claude Code now (`state.waiting`), pending automatic decisions of the run (with note, Approve, Reject in live mode), open owner questions from `activeContext.md` (with an answer field and Answer in live mode). Same actions and bodies as today. Empty: "Nothing is waiting on you."
- "Next step": the `## Next` text and the command to copy (`/clear` then the suggested skill, same rule as today).
- When a run has ended, a third card shows its result (status, reason, end time, tokens) and opens the run summary in the drawer. It stays until the next run starts or the owner dismisses it; the dismissal is remembered in the browser per run id (`localStorage`), nothing is written on disk. (Builder check, my call.)

### 5.6 Detail drawer

- Slides in from the right over about 40% of the width (full width on small screens). One drawer at a time; Esc, the close button or a click outside close it; focus moves into it on open and back to what opened it on close. `role="dialog"`, labelled by its heading.
- Task drawer: id, title, status; route (risk, implementer → reviewer); acceptance; tests; depends on / blocked by; tokens by step as one stacked bar with cost; a timeline of the task's ledger records (time, step, model, tokens).
- Step drawer (current task): that item's activity events (time, tool, target, result), newest first, from the current task's last 40 events (5.8); when older events were cut, the drawer says so.
- Plan node: phase title, plan file, task count. Phase review node: reviewed or not, and what to run.
- Run drawer: run id, status and reason, elapsed, spent / budget, quota, local mode, skipped tasks, all automatic decisions, the summary text.
- An open drawer stays open across live updates and shows the new data; if its subject disappears, it closes.

### 5.7 Collapsed sections

Native `<details>` rows below the cards, closed by default, each with a one-line summary in its heading:
- Tokens & cost: by-task stacked bars, by model, who spent them, cost by token kind, and the existing notes (best effort, list prices date, unpriced records, cache-write assumption, Haiku note, warnings, live note).
- All tasks: the task table with the status filters, for scanning the whole phase; clicking a row opens the task drawer.
- Sessions: tasks per session and the "start a fresh session" warning.
- Decisions, Backlog: as today.
Open/closed state is kept across live updates.

### 5.8 Data added in `collect()`

Derived only from files already read; strings and numbers only, as today.
- `run.current.steps`: for the current task, from all events in the run's event file (not only the last 30): per item (`implement`, `decide`, `review`, `fix`, `finish`) the start time of its latest occurrence and how many times it ran; and the current round.
- `run.current.events`: the last 40 activity events of the current task, plus whether older ones were cut.
- `run.current.last`: the latest activity event of the current task.
- `run.endedAt`: passed through (today it is folded into `elapsedMs`), for the result card.
- `nextTask`: the task the engine would run next (`nextTask()` in `scripts/lib/next.mjs`, same skip rules as the run), so the dimmed pipeline and the "Next task" button always agree.
- `ledger.timeline[taskId]`: up to the last 20 ledger records of each task: `{ at, phase, model, total }`.
Exact field names are the builder's call.

### 5.9 Motion and rendering

- CSS only: glow on the current node and step, moving dashes on the flowing connector, fade-in of the new activity line, a short transition when a step turns done. Nothing else animates.
- `prefers-reduced-motion: reduce`: no animation; the current item is marked by colour and outline only.
- Static mode: same layout, no motion, a "snapshot taken at hh:mm" label instead of the live indicator, no controls (as now).
- Live updates do not rebuild the flow with `innerHTML`: rail nodes, pipeline steps and cards are keyed elements whose classes and text are updated, so running animations, focus and the drawer survive. Lists inside collapsed sections and the drawer may re-render. Unchanged payloads still skip the render.

### 5.10 Layout and access

- Dark theme and palette as today; system fonts; more space and fewer borders.
- Below about 760 px: the rail scrolls, the pipeline becomes a vertical list, cards stack, the drawer is full width.
- Rail nodes and steps are buttons (keyboard reachable, visible focus); the current step has `aria-current="step"`; hover content is also on focus and in the drawer, never hover-only.

### 5.11 Security (unchanged)

- Every project value goes through `esc()` or `textContent`. No new routes, no new request bodies. Meta CSPs, the single `</script>`, `EventSource` only inside `if(LIVE)`, static `connect-src 'none'` all stay.

## 6. Tests (`node --test`)

- Kept as they are: `render()` escaping and the single `</script>`, no network URLs, live flag, CSP per mode, `EventSource` only in the live block, unchanged payloads skip the render, focus kept after an update, a closed stream says to restart, CLI and server tests.
- Tests that match the old template's code text (waiting questions through `esc`, the cost headline and total-row patterns, the money format, note wording) are rewritten against the new template with the same intent: questions escaped, unpriced marked "+?", empty ledger shows a dash, same note wording.
- New: `collect()` gives per-item start, count and round from a run event file with more than 40 events (decide detour, review/fix loop); the last 40 events of the current task with the cut flag; `endedAt`; `nextTask` equal to what `nextTask()` returns; the per-task ledger timeline capped at 20. The template has a `prefers-reduced-motion` rule; static mode has no animation class on the flow.

## 7. Docs

- `docs/user-guide.md` Dashboard section: the new layout (rail, pipeline, cards, drawer, collapsed sections), where the run controls and settings are.
- `CHANGELOG.md` entry.

## 8. Left to the builder

- DOM structure, CSS and JS organisation inside the template; how keyed in-place updates are done.
- Exact wording, icons, spacing, animation timing.
- Field names for 5.8.
- Phase switcher and settings popover details within 5.2.
