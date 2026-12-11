# HUD Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the dashboard with the approved six-tab HUD (Overview, Tasks, Approvals, Sessions, Tokens, Project), drawn from real data, with live handoff beams and a whole-project run button.

**Architecture:** Node writes the few events that do not exist yet (session start and end, gate, handoffs) to the run's event log. A new collector module derives the HUD's data from those events, the ledger and the project files, and `collect()` returns it. `templates/dashboard.html` is rewritten as one self-contained page (fonts inlined at render time), patched in place on each SSE update.

**Tech Stack:** Node >= 18 (ESM, `node --test`), vanilla HTML/CSS/JS and inline SVG, no dependencies, no build step.

**Spec:** `docs/superpowers/specs/2026-12-10-hud-dashboard-design.md`. Style rules: `docs/superpowers/notes/2026-12-10-hud-style-reference.md`. Visual reference to port (throwaway mockup, not product code): `.superpowers/brainstorm/32270-1796909270/content/dashboard-v8-tabs.html`.

## Global Constraints

- `templates/dashboard.html` stays one file used by the static and the live page; placeholders `/*DARKFORGE_DATA*/null` and `/*DARKFORGE_LIVE*/false` keep working; one `</script>` in the rendered page.
- No dependencies, no build step, no network at runtime. Fonts are WOFF2 data URIs, Latin + Vietnamese subsets, weights 400–600.
- CSP: meta and server CSP gain `font-src data:` and nothing else.
- Every project value reaches the page as text (`textContent`) or through `esc()`; never as markup.
- Static snapshot: no `EventSource`, no controls, no motion (no `anim` class on `body`).
- Desktop only: 1440×900 stage scaled to the window width, never above 1:1; below 1100px window width the panels stack in one column.
- Colours: base `#05080c`, panel `#0f1e28`, accent `#3fd8f0` / light `#a8f2ff` / muted `#2a6f82`, amber `#ffb547` only for "needs the owner" or "near a limit", red `#ff4d3d` only for failure or high risk.
- The chief is shown as `D.R.A.C.O.` (full name "Delegating Run Authority & Chief Orchestrator"); internal names (`chief`, `run.chiefModel`, `memory-bank/chief.md`) do not change.
- Bilingual EN/VI through the page's text table, default from `project.ownerLanguage`.
- A panel whose data is absent is hidden; a panel with present but empty data says so in one line.
- Live updates patch the DOM in place: animations, scroll, an open detail and focus survive.
- Run the full suite with `npm test` before every commit.

## Review Focus

1. **A run log written before this change** (no `session-start`, no `sessionKey`, no handoff lines): every tab renders, Sessions falls back to grouping by task, step and role. Test in Task 3.
2. **A long whole-project run log** (tens of thousands of lines): `collect()` stays bounded: at most 60 handoffs, 200 transcript lines a session, 50 sessions, and the log is read once per collect. Test in Task 3.
3. **Markup in project text** (a task title, roadmap phase name, chief log line, question, tool target containing `<img src=x onerror=…>`): shown as text on every tab. Test in Task 12.
4. **An SSE update while the owner types an answer** in a `Q-NN` box or a decision note: the text, the caret and focus stay. Test in Task 7.
5. **A background tab left for hours, then shown again**: beams already drawn are not replayed and at most 6 new ones animate; the rest only appear in the feed. Test in Task 8.

---

## File Structure

- Create `scripts/lib/runevents.mjs`: append and read run event lines; event shapes and checks for `session-start`, `session-end`, `gate`, `handoff`.
- Modify `scripts/lib/session.mjs`: `runSession` writes `session-start` / `session-end` and tags every line with `sessionKey`.
- Modify `scripts/lib/run.mjs`, `scripts/lib/projectrun.mjs`: write gate and handoff events at the moments of spec §5.5.
- Create `scripts/lib/dashboard-hud.mjs`: pure derivations for the HUD (`handoffs`, `runSessions`, `effortRaises`, `projectBudget`, `projectPlan`, `byTaskKind`).
- Modify `scripts/lib/dashboard.mjs`: `collect()` returns the new fields; `render()` inlines fonts.
- Modify `scripts/lib/dashboard-server.mjs`: `run-project` action, watched files, CSP.
- Modify `scripts/lib/config.mjs`: `dashboard.address`.
- Create `templates/dashboard-fonts.css` (generated once, `@font-face` rules with data URIs) and `templates/fonts/OFL.txt` (licences of Chakra Petch, JetBrains Mono, Saira Semi Condensed).
- Create `scripts/dev/build-fonts.mjs`: development-only script that produced `dashboard-fonts.css` (documents the source files and subsets; not run by the plugin).
- Rewrite `templates/dashboard.html`.
- Modify `scripts/dev/demo-project.mjs`, `scripts/dev/readme-shots.mjs`, `test/helpers/dashboard-scenarios.mjs`: demo data and screenshots for the six tabs.
- Tests: create `test/runevents.test.mjs`, `test/dashboard-hud.test.mjs`, `test/dashboard-template.test.mjs`; modify `test/session.test.mjs`, `test/run.test.mjs`, `test/project-run.test.mjs`, `test/dashboard.test.mjs`, `test/dashboard-server.test.mjs`, `test/config.test.mjs`.
- Docs: `README.md`, `docs/user-guide.md`, `docs/config.md`, `CHANGELOG.md`, `docs/images/dashboard.png`, `docs/testing/e2e-checklist.md`.

---

### Task 1: Run event module and session events

**Files:**
- Create: `scripts/lib/runevents.mjs`
- Modify: `scripts/lib/session.mjs` (`toEvents` base, `runSession`)
- Test: `test/runevents.test.mjs`, `test/session.test.mjs`

**Interfaces:**
- Produces:
  - `HANDOFF_KINDS = ["code", "gate", "fix", "owner", "handoff", "chief"]`
  - `SESSION_EXITS = ["report", "timeout", "limit", "auth", "stopped", "crashed", "cap"]`
  - `appendRunEvent(root: string, runId: string, event: object): void`: adds `at` (ISO) when missing, appends one JSON line to `.darkforge/runs/<runId>.jsonl`; throws on a run id not matching `/^[A-Za-z0-9-]+$/`.
  - `handoffEvent({ from, to, kind, label, task }): object`: returns `{ kind: "handoff", id, from, to, hk: kind, label, task }`; `from`/`to` match `/^[a-z-]+$/` or `/^task:[A-Za-z0-9-]+$/`; `hk` in `HANDOFF_KINDS`; `label` single line, cut to 80 characters; `id` = first 12 hex of sha256 of `at|from|to|label|task`. Throws on bad values.
  - `gateEvent({ task, state, head }): object`: `{ kind: "gate", task, state: "start" | "pass" | "fail", head: <7 hex or null> }`.
  - `readRunEvents(root: string, runId: string, { maxLines = 20000 } = {}): object[]`: parsed lines, junk dropped, only the last `maxLines` lines kept.
  - Session lines: `session-start` `{ sessionKey, task, step, round, role, agent, model, effort, startedAt, deadline, maxUsd }`, `session-end` `{ sessionKey, endedAt, exit }`; every `init`, `tool`, `result`, `quota`, `status` line of a session carries `sessionKey`.

- [ ] **Step 1: Write failing tests in `test/runevents.test.mjs`**

```js
test("handoffEvent: shape, id, label cut to one line of 80", () => {
  const e = handoffEvent({ from: "reviewer", to: "implementer", kind: "fix", label: "2 findings\nsecond line" + "x".repeat(200), task: "T23" });
  assert.equal(e.kind, "handoff"); assert.equal(e.hk, "fix"); assert.equal(e.label.includes("\n"), false);
  assert.ok(e.label.length <= 80); assert.match(e.id, /^[0-9a-f]{12}$/);
});
test("handoffEvent refuses unknown kinds and node names", () => {
  assert.throws(() => handoffEvent({ from: "Reviewer!", to: "owner", kind: "fix", label: "x", task: "T1" }));
  assert.throws(() => handoffEvent({ from: "reviewer", to: "owner", kind: "party", label: "x", task: "T1" }));
});
test("appendRunEvent + readRunEvents round-trip; junk lines dropped; tail kept", (t) => {
  // write 5 events and one junk line; readRunEvents returns 5; with maxLines 2 returns the last 2
});
test("appendRunEvent refuses a run id with a slash", (t) => {
  assert.throws(() => appendRunEvent(root, "../x", { kind: "gate" }));
});
```

- [ ] **Step 2: Write failing tests in `test/session.test.mjs`** with the existing fake `spawnStream`: one session writes exactly one `session-start` before its first stream line and one `session-end` with `exit: "report"`; every other line it wrote has the same `sessionKey`; a timed-out session ends with `exit: "timeout"`, a limit hit with `"limit"`, an auth error with `"auth"`, a spawn error with `"crashed"`; `session-start` carries `effort`, `deadline` (start + `sessionTimeoutMinutes`), `maxUsd` (`run.sessionMaxUsd`, `0` when unset).

- [ ] **Step 3: Run them to see them fail**

Run: `node --test test/runevents.test.mjs test/session.test.mjs`
Expected: FAIL (module missing, no session-start lines).

- [ ] **Step 4: Implement `scripts/lib/runevents.mjs`, then in `session.mjs`**: `sessionKey` is the existing `name` (`${step}-${role}-${Date.now()}`); add it to `ctx` so `toEvents` puts it in `base`; write `session-start` before `spawn`, and `session-end` in a `finally` with the exit derived from the result (`report` when finished, `timeout`, `limit`, `auth`, `cap` when the result's error says the dollar cap was reached, `stopped` when killed by a stop, `crashed` on a thrown error). `runSession` gains optional `opts.round` for the start line.

- [ ] **Step 5: Run the tests to see them pass**

Run: `node --test test/runevents.test.mjs test/session.test.mjs`
Expected: PASS. Then `npm test`: PASS.

- [ ] **Step 6: Commit**

```bash
git add scripts/lib/runevents.mjs scripts/lib/session.mjs test/runevents.test.mjs test/session.test.mjs
git commit -m "feat: run sessions log their start, end and key"
```

---

### Task 2: Gate and handoff events in the run engines

**Files:**
- Modify: `scripts/lib/run.mjs` (`nodeGate`, the implement, review, fix, decide and finish steps), `scripts/lib/projectrun.mjs` (chief, manager, plan check, phase review, verifier)
- Test: `test/run.test.mjs`, `test/project-run.test.mjs`

**Interfaces:**
- Consumes: `appendRunEvent`, `handoffEvent`, `gateEvent` (Task 1).
- Produces: event lines, node names used by the page: `chief`, `manager`, `plan-checker`, `implementer`, `gate`, `reviewer`, `security-reviewer`, `decider`, `owner`, `memory`, `phase-reviewer`, `verifier`, and `task:<id>`.

Moments (one line each; `label` texts as given):

| Moment | Event |
|---|---|
| `nodeGate` starts / ends | `gate` start; `gate` pass or fail with head |
| implementer or fix report taken, gate about to run | handoff `implementer → gate`, `code`, `commit <sha7>` |
| gate pass, review starts | `gate → reviewer`, `gate`, `PASS` |
| gate fail | `gate → implementer`, `fix`, `gate failed` |
| review approved | `reviewer → task:<id>`, `code`, `approved` |
| review with blocking findings | `reviewer → implementer`, `fix`, `<n> findings` |
| security escalation | `reviewer → security-reviewer`, `code`, `security review` |
| a question goes to decide | `<asker> → decider`, `chief`, `question` |
| decider decides / asks the owner | `decider → implementer`, `chief`, `decided D-<n>` / `decider → owner`, `owner`, `Q-<n>` or `D-<n>` |
| task merged; the next task it unblocks | `task:<id> → task:<next>`, `handoff`, `merged` (one per unblocked task in the phase plan) |
| Node writes the memory bank after a task | `implementer → memory`, `chief`, `memory` |
| chief verdict (`--all`) | `chief → manager` `GO phase <n>` / `chief → memory` `RESTRUCTURE` / `chief → owner` `NEEDS OWNER` (`owner` kind) |
| manager's plan to the checker, checker verdict | `manager → plan-checker` `plan phase <n>`; `plan-checker → manager` `approved` or `<n> problems` (`fix`) |
| phase review / verifier result | `phase-reviewer → chief` `phase <n> reviewed` or `<n> blocking` (`fix`); `verifier → chief` `<passed>/<total> checks` |

- [ ] **Step 1: Write failing tests** in `test/run.test.mjs` with the existing fake sessions: a task that passes the gate and is approved first time writes, in order, `gate start`, `gate pass`, handoffs `implementer→gate`, `gate→reviewer`, `reviewer→task:T1`, `task:T1→task:T2` (the scenario's T2 depends on T1); a task whose review blocks once writes `reviewer→implementer` with label `2 findings` and a second gate pair; a failing gate writes `gate fail` and `gate→implementer`. In `test/project-run.test.mjs`: a GO writes `chief→manager` `GO phase 1`; NEEDS OWNER writes `chief→owner` with kind `owner`.

- [ ] **Step 2: Run them to see them fail**

Run: `node --test test/run.test.mjs test/project-run.test.mjs`
Expected: FAIL on the missing lines.

- [ ] **Step 3: Implement**: call `appendRunEvent(root, run.id, …)` at each moment above. A failure to write an event is caught and ignored (events are display data; they never stop a run).

- [ ] **Step 4: Run the tests to see them pass**, then `npm test`.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/run.mjs scripts/lib/projectrun.mjs test/run.test.mjs test/project-run.test.mjs
git commit -m "feat: run engines log gate runs and handoffs"
```

---

### Task 3: HUD collectors

**Files:**
- Create: `scripts/lib/dashboard-hud.mjs`
- Modify: `scripts/lib/dashboard.mjs` (`runInfo` reads events once via `readRunEvents`; `collect()` adds fields; `ledgerSummary` adds `byTaskKind`)
- Test: `test/dashboard-hud.test.mjs`, `test/dashboard.test.mjs`

**Interfaces:**
- Consumes: `readRunEvents` (Task 1); `readRecords` (ledger); `parseRoadmap`, `approvalStatus`, `SPEC_PATH`, `ROADMAP_PATH` (`project.mjs`).
- Produces (all fields strings, finite numbers, booleans, null or arrays of those; untrusted input reduced as `collect()` does today):
  - `handoffsFrom(events: object[], records: object[], state: object): Handoff[]`, `Handoff = { id, at, from, to, kind, label, task }`, newest last, at most 60. With no handoff events, derived from the ledger: for each task, a change of `phase` between consecutive records gives `implement→review`: `implementer→reviewer` `code` `review`; `review→fix`: `reviewer→implementer` `fix` `fix`; `fix→review`: `implementer→reviewer` `code` `review`; ids from the record's `at|task|phase`.
  - `runSessionsFrom(events: object[], records: object[], now: Date): RunSession[]`, `RunSession = { key, task, step, round, role, agent, model, effort, startedAt, deadline, maxUsd, endedAt, exit, live, tools: [{ at, tool, target, ok }], usage: { input, output, cacheRead, cacheWrite }, usd }`, newest first, at most 50, `tools` at most 200 (newest kept). Logs without `session-start`: one entry per run of consecutive lines with the same `task|step|role`, `key` = `legacy-<n>`, unknown fields null.
  - `effortRaisesFrom(run: object | null): { task, from, to, round }[]` from `run.current.raisedEffort` and `run.tasks[].fixes[].raised`.
  - `projectBudget(config, records): { budget, spent } | null`: null when `run.projectBudgetTokens` is 0.
  - `projectPlanInfo(root): { roadmap: [{ n, name, scope, depends, blockedBy, estimate }], approval: "none" | "valid" | "changed", approvedAt, chiefLog: string[] (last 40 lines of memory-bank/chief.md) } | null`: null when neither `docs/spec.md` nor `docs/roadmap.md` exists.
  - `ledger.byTaskKind: { [task]: { input, output, cacheRead, cacheWrite } }` from `usage` of each record (finite numbers only).
  - `collect()` returns, besides today's fields: `handoffs`, `runSessions`, `effortRaises`, `projectBudget`, `projectPlan`, `dashboard: { address }`.

- [ ] **Step 1: Write failing tests in `test/dashboard-hud.test.mjs`**: events with three sessions give three `RunSession`s with the right `exit`, `live` only for the one without `session-end`, tools at most 200; a legacy log (no session lines) gives grouped sessions with `key` `legacy-1`…; 100 handoff lines give the last 60; no handoff lines plus ledger records `implement, review, fix, review` for T1 give three derived handoffs; a 60 000-line log collects with every array within its cap (Review Focus 2); `projectPlanInfo` on a fixture roadmap gives phases and `approval: "none"`; a roadmap phase named `<img src=x>` comes back as that literal string; `projectBudget` null at 0.

- [ ] **Step 2: Run them to see them fail**: `node --test test/dashboard-hud.test.mjs` → FAIL (module missing).

- [ ] **Step 3: Implement `dashboard-hud.mjs` and wire `collect()`**; `runInfo` uses `readRunEvents` once and passes the same array to the HUD functions.

- [ ] **Step 4: Run** `node --test test/dashboard-hud.test.mjs test/dashboard.test.mjs` → PASS; `npm test` → PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/dashboard-hud.mjs scripts/lib/dashboard.mjs test/dashboard-hud.test.mjs test/dashboard.test.mjs
git commit -m "feat: dashboard collects handoffs, run sessions and project plan"
```

---

### Task 4: Server: run-project, watched files, CSP

**Files:**
- Modify: `scripts/lib/dashboard-server.mjs` (`ACTIONS`, `act`, `signature`, `WATCHED`, `CSP`)
- Test: `test/dashboard-server.test.mjs`

**Interfaces:**
- Consumes: `approvalStatus` (`project.mjs`), existing `runLock`, `restartPending`, `readRun`.
- Produces: action `run-project`, body keys `["budget", "allowPush"]`, same checks as `run-phase`; starts `["run", "--all", ...budget, ...allowPush]`. Refusals (409, message shown by the page): `"the spec is not approved; run /darkforge:plan-project"` (state `none`), `"the spec changed since its approval; approve it again"` (state `changed`), `"a run is already active"`, `"a crashed run is waiting to restart; stop it first"`.

- [ ] **Step 1: Write failing tests**: `run-project` with an approved fixture starts the engine with `["run","--all"]`, and with `{budget: 500000, allowPush: true}` with `["run","--all","--budget","500000","--allow-push"]`; each refusal above returns 409 with its message; an extra body key is refused 400; changing `docs/roadmap.md`, `docs/spec.md` or `.darkforge/approval.json` changes `signature()`; the CSP header contains `font-src data:`.

- [ ] **Step 2: Run** `node --test test/dashboard-server.test.mjs` → FAIL.

- [ ] **Step 3: Implement**: add the three files to `signature()` and `["docs"]` to `WATCHED` (watch events filtered to those two file names); add `font-src data:` to `CSP`.

- [ ] **Step 4: Run** the test file → PASS; `npm test` → PASS.

- [ ] **Step 5: Commit**

```bash
git add scripts/lib/dashboard-server.mjs test/dashboard-server.test.mjs
git commit -m "feat: dashboard can start a whole-project run"
```

---

### Task 5: Config `dashboard.address`

**Files:**
- Modify: `scripts/lib/config.mjs` (`DEFAULT_CONFIG.dashboard = { address: "" }`, validation)
- Modify: `docs/config.md`
- Test: `test/config.test.mjs`

**Interfaces:**
- Produces: `config.dashboard.address: string` (default `""`), at most 24 characters, no control characters. Invalid values follow `validateConfig`'s existing convention for a wrong field (an error naming `dashboard.address`), which is how the config treats every other field. (The spec said "ignored with a warning"; the repo's rule wins, as the spec defers to "as other fields are".)

- [ ] **Step 1: Write failing tests**: default is `""`; `"sir"` loads; 25 characters and a newline are refused with a message containing `dashboard.address`.
- [ ] **Step 2: Run** `node --test test/config.test.mjs` → FAIL.
- [ ] **Step 3: Implement**; add the field to `docs/config.md` with its default, limit and the greeting it changes.
- [ ] **Step 4: Run** → PASS; `npm test` → PASS.
- [ ] **Step 5: Commit**

```bash
git add scripts/lib/config.mjs docs/config.md test/config.test.mjs
git commit -m "feat: dashboard.address for the greeting"
```

---

### Task 6: Bundled fonts

**Files:**
- Create: `scripts/dev/build-fonts.mjs`, `templates/dashboard-fonts.css`, `templates/fonts/OFL.txt`
- Modify: `scripts/lib/dashboard.mjs` (`render()` replaces `/*DARKFORGE_FONTS*/` with the CSS file's contents)
- Test: `test/dashboard.test.mjs`

**Interfaces:**
- Produces: placeholder `/*DARKFORGE_FONTS*/` inside the template's `<style>`; families `"Chakra Petch"` (500, 600), `"JetBrains Mono"` (400, 500), `"Saira Semi Condensed"` (400, 500), each `src: url(data:font/woff2;base64,…) format("woff2")`, `unicode-range` covering Latin and Vietnamese.

The font files come from each family's official repository (Google Fonts). **Downloading them needs the owner's permission: ask before this task starts, naming the files and their source.** The subsetting tool is the builder's choice, run once by hand; `build-fonts.mjs` records the inputs, the subset ranges and the command, and is not used by the plugin.

- [ ] **Step 1: Write failing tests**: the rendered page contains six `@font-face` rules with `data:font/woff2;base64,`; no `http` URL appears in any `@font-face`; the rendered page is under 1 048 576 bytes for the fixture project; the template without the placeholder makes `render()` throw `dashboard template has no fonts placeholder`.
- [ ] **Step 2: Run** `node --test test/dashboard.test.mjs` → FAIL.
- [ ] **Step 3: Produce the CSS and licence file; implement the replacement** (fonts inserted before the data, like the live flag, so project text cannot inject a placeholder).
- [ ] **Step 4: Run** → PASS; `npm test` → PASS.
- [ ] **Step 5: Commit**

```bash
git add scripts/dev/build-fonts.mjs templates/dashboard-fonts.css templates/fonts/OFL.txt scripts/lib/dashboard.mjs test/dashboard.test.mjs
git commit -m "feat: dashboard fonts bundled as data URIs"
```

---

### Task 7: Template frame

**Files:**
- Rewrite: `templates/dashboard.html` (frame only; tab bodies arrive in Tasks 8–11, each showing "—" until then)
- Create: `test/dashboard-template.test.mjs`
- Modify: `test/dashboard.test.mjs` (remove the tests that grep the old page's DOM, listed below)

**Interfaces:**
- Consumes: `collect()` fields (Task 3), `/*DARKFORGE_FONTS*/` (Task 6), actions (Task 4).
- Produces, for Tasks 8–11:
  - `<section class="view" id="v-overview|v-tasks|v-approvals|v-sessions|v-tokens|v-project">` inside `#st` (the 1440×900 stage).
  - JS helpers: `esc(s)`, `T(key)` (EN/VI table), `pn({x,y,w,h,t,tag,id,bid,cls})` panel markup with the chamfer and header, `patch(el, html)` that replaces children only when the HTML differs and keeps focused inputs (`data-key` on keyed cards), `post(action, body)` returning the server's `{ok, message}` and showing it in `#toast`, `segBar(fraction, n, warn)`, `ring(svg, opts)` (bands, centre text, rim nodes, outer arc; returns `{ beam(from, to, kind, label), setCentre(a, b) }`).
  - `body.anim` only when `LIVE`; every `animation:` rule is scoped under `body.anim`; `@media (prefers-reduced-motion: reduce)` and `document.hidden` stop motion.
  - Routing on `location.hash` (`overview` default), keys `1`–`6` outside text fields; gear with budget, allow-push, palette (`localStorage` key `darkforge.accent`, try/catch); EN/VI switch; clock; greeting `Good morning|afternoon|evening` + `, <address>` when set.
  - Below 1100px window width: `#st` gets class `stack`; panels become static blocks in DOM order, one column.

Old tests to delete (the guarantees move to `test/dashboard-template.test.mjs` in the new page's terms): the ones at `test/dashboard.test.mjs` named "template: sections are closed by default…", "template: drawer is a labelled dialog…", "template: run result card dismissal…", "template: gone waiting rows leave…", "template: the card row class…", "template: Plan and Phase review are rail node kinds…", "template: a shown tooltip is refilled…", "template: the fix loop shows why…", "template: the review node has a failed state…", "rail and pipeline render from flow, escaped", "motion: every animation rule is scoped under body.anim…", "static render has no controls", "static render keeps controls out", "template: cost figures carry the unpriced marker…". Keep every test of `collect()`, `render()`, CSP and escaping.

- [ ] **Step 1: Write failing tests in `test/dashboard-template.test.mjs`**:

```js
test("static page: no EventSource outside if(LIVE), no controls, no body.anim", ...)
test("every animation rule is under body.anim; reduced motion turns it off", ...)
test("six views and six tabs with hashes overview..project", ...)
test("project text goes through esc() or textContent: no raw ${d.…} in innerHTML templates", ...) // scan the script for innerHTML template literals whose ${} do not start with esc( or a known numeric formatter
test("patch keeps a focused keyed input: same data-key node survives an update", ...) // run the page script in node:vm with a minimal DOM stub: type into the Q-01 box, apply a new DATA, assert value and document.activeElement unchanged (Review Focus 4)
test("greeting uses dashboard.address escaped", ...)
test("the meta CSP has font-src data:", ...)
```

- [ ] **Step 2: Run** `node --test test/dashboard-template.test.mjs` → FAIL.
- [ ] **Step 3: Implement the frame**, porting look and helpers from the mockup (`dashboard-v8-tabs.html`) but driven by `DATA`; live updates call one `update(DATA)` that patches each view.
- [ ] **Step 4: Run** the new and the kept dashboard tests → PASS; `npm test` → PASS.
- [ ] **Step 5: Commit**

```bash
git add templates/dashboard.html test/dashboard-template.test.mjs test/dashboard.test.mjs
git commit -m "feat: HUD dashboard frame, tabs and live patching"
```

---

### Task 8: Overview tab

**Files:**
- Modify: `templates/dashboard.html` (`renderOverview(d)`)
- Test: `test/dashboard-template.test.mjs`

**Interfaces:**
- Consumes: frame helpers (Task 7); `phases`, `current`, `state`, `run`, `flow`, `questions`, `handoffs`, `runSessions`, `effortRaises`, `projectBudget`, `ledger`, `cost`, `where`, `next`, `nextTask`, `dashboard.address`.
- Produces: panels of spec §5.3 Overview: greeting, ring (centre: merged/total of the phase with `n === current`, running task and step, "N need you"; outer arc: the phase's tasks; rim: `chief` shown as `D.R.A.C.O.`, `manager`, `implementer` (label from `run.current.agent`, e.g. `BUILDER`), `gate`, `reviewer`, `decider`, `owner`, `memory`), Limits, Phase chain, Task pulse, Spend, Agents, Activity, Waiting on you (with approve/reject and answer posting through `post()`), Next step. Beam colours by handoff kind: `code`/`gate`/`handoff`/`chief` accent shades, `fix` red, `owner` amber. Connector lines from the ring to the side panels.
- Beams: a `Set` of drawn handoff ids; on each update only ids not in the set animate, newest last, at most 6 (`MAX_BEAMS = 6`); the rest are marked drawn without animation. On first load nothing replays (all current ids are marked drawn).

- [ ] **Step 1: Write failing tests** (vm harness from Task 7): first render with 10 handoffs animates 0 beams; an update adding 9 new handoffs animates 6 and marks 9 drawn (Review Focus 5); a static render draws no beams; Limits hidden when `run` is null and `projectBudget` null; Waiting on you shows "Nothing needs you." when empty; `D.R.A.C.O.` appears as the chief's node label.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Run** → PASS; `npm test` → PASS.
- [ ] **Step 5: Commit** `git commit -m "feat: HUD overview with live handoff beams"` (template and test file).

---

### Task 9: Tasks and Approvals tabs

**Files:**
- Modify: `templates/dashboard.html` (`renderTasks(d)`, `renderApprovals(d)`)
- Test: `test/dashboard-template.test.mjs`

**Interfaces:**
- Consumes: `phases` (tasks with status, risk, implementer, reviewer, deps, acceptance, tests, blockedBy), `run.tasks`, `run.current`, `ledger.byTask`, `effortRaises`, `questions`, `run.autoDecisions`, `decisions`, `backlog`, `nextTask`.
- Produces: Tasks: phase chips, state filters, dependency map (SVG, arcs for non-adjacent deps), the table, the detail of the selected task (selection kept across updates by task id). Approvals: Waiting on you (`D-NN` approve/reject with note, `Q-NN` answer box, keyed by id), run decisions, decision log, backlog; the change-request panel is not rendered (no data source yet).

- [ ] **Step 1: Write failing tests**: a phase with no tasks says the plan is written when the phase is reached; selecting T2 then updating keeps T2 selected; the answer box posts `{ q: "Q-01", text }` to `answer`; reject posts `{ id, verdict: "reject", note }` to `decision`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; `npm test`.
- [ ] **Step 5: Commit** `git commit -m "feat: HUD tasks and approvals tabs"`.

---

### Task 10: Sessions and Tokens tabs

**Files:**
- Modify: `templates/dashboard.html` (`renderSessions(d)`, `renderTokens(d)`)
- Test: `test/dashboard-template.test.mjs`

**Interfaces:**
- Consumes: `runSessions`, `ledger.sessions` (manual mode), `handoffs`, `run.quota`, `run.spent`, `run.budget`, `projectBudget`, `ledger` (`byTask`, `byModel`, `kinds`, `total`, `cacheRead`, `timeline`, `byTaskKind`), `cost` (all fields shown by today's "Tokens & cost" section, including `unpriced`, `overridden`, `warnings`, `asOf`).
- Produces: Sessions: list (selection kept by `key`), transcript (tool, target, ok; new lines appended, scroll kept unless at the bottom), session card (model/effort, start, deadline, dollar cap, usage, cost, exit), 60-minute timeline (lanes by role, bars, gate marks from `gate` handoffs, arrows from handoffs). Tokens: totals, by task with the four kinds, by model, by kind, over time, usage windows, price date and unpriced note.

- [ ] **Step 1: Write failing tests**: a legacy session list (keys `legacy-n`) renders without card fields; manual mode (no run) shows `ledger.sessions`; unpriced tokens show the marker and the note; usage windows hidden when `run.quota` is null.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; `npm test`.
- [ ] **Step 5: Commit** `git commit -m "feat: HUD sessions and tokens tabs"`.

---

### Task 11: Project tab and the run-project button

**Files:**
- Modify: `templates/dashboard.html` (`renderProject(d)`, top bar `▶▶▶ PROJECT`)
- Test: `test/dashboard-template.test.mjs`

**Interfaces:**
- Consumes: `projectPlan`, `phases`, `run` (mode `project`, `status`, `waitUntil`), `projectBudget`, `where`, `next`; action `run-project` (Task 4).
- Produces: title `D.R.A.C.O.` with its full name; ring with D.R.A.C.O. in the centre (phases reviewed / total, last verdict from the chief log) and one rim node per roadmap phase (state from `phases` and `run`); panels Roadmap, D.R.A.C.O. log, Spec and approval, Where we are · next, Whole-project run. The run button is shown only in the live page when `projectPlan.approval === "valid"`, no run is active and no restart is pending; it posts `{ budget, allowPush }` from the gear.

- [ ] **Step 1: Write failing tests**: `projectPlan` null shows the plan-project note and hides the button; `approval: "changed"` hides the button and shows "changed since approval"; a valid approval in the live page shows the button and posting sends `run-project`.
- [ ] **Step 2: Run** → FAIL. **Step 3: Implement.** **Step 4: Run** → PASS; `npm test`.
- [ ] **Step 5: Commit** `git commit -m "feat: HUD project tab and whole-project run button"`.

---

### Task 12: Parity, visual check, docs

**Files:**
- Modify: `test/helpers/dashboard-scenarios.mjs` (scenario `hud-full`: every field of spec §6 filled, with markup in titles, questions, roadmap names, chief log and a tool target), `scripts/dev/demo-project.mjs` (handoffs, sessions, roadmap, approval), `scripts/dev/readme-shots.mjs` (one PNG per tab at 1440×900 and the Overview at 1000×800, into a temp folder; `docs/images/dashboard.png` = Overview)
- Modify: `README.md`, `docs/user-guide.md`, `CHANGELOG.md`, `docs/testing/e2e-checklist.md`, `docs/images/dashboard.png` (remove `docs/images/dashboard-drawer.png` and its README reference)
- Test: `test/dashboard-template.test.mjs`

- [ ] **Step 1: Write the failing parity test**: render `hud-full` in the vm harness and, for each row of spec §6, assert its sample text is in the page's text content; assert each markup sample appears as text and no element `img` exists (Review Focus 3).
- [ ] **Step 2: Run** → FAIL until the scenario exists; add it; **Run** → PASS.
- [ ] **Step 3: Screenshots**: `node scripts/dev/readme-shots.mjs`; look at every tab at both widths: no overlap, no clipped labels, amber only on owner items. Attach them to the pull request.
- [ ] **Step 4: Docs**: README dashboard section (six tabs in one line each, the run-project button in the unattended path, new screenshot); user guide dashboard chapter per tab, D.R.A.C.O. as the chief's display name; CHANGELOG under Unreleased (Added: HUD dashboard, run-project action, `dashboard.address`, session and handoff events; Changed: dashboard replaced); e2e checklist: live run with beams, approvals, run-project, static snapshot still.
- [ ] **Step 5: Run** `npm test` → PASS.
- [ ] **Step 6: Commit**

```bash
git add test scripts/dev README.md docs CHANGELOG.md
git commit -m "docs: HUD dashboard in README, user guide and changelog"
```
