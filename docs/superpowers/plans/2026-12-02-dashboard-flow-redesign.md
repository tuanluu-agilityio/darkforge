# Dashboard flow redesign Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the panel-heavy dashboard with a flow page: phase rail, task pipeline (Implement → Review → Finish with Decide/Fix detours), two cards, a detail drawer and collapsed sections.

**Architecture:** `collect()` gains a few derived fields and one computed view model, `flow`, built by a new pure module `scripts/lib/dashboard-flow.mjs`, so the pipeline's state logic is tested in Node. `templates/dashboard.html` is rewritten in three passes (first screen, cards and drawer, collapsed sections), each leaving the suite green; the page only paints `flow` and the existing data, updating keyed elements in place on live updates.

**Tech Stack:** Node >= 18 ESM, `node --test`, one self-contained HTML template (vanilla JS/CSS), no dependencies.

**Spec:** `docs/superpowers/specs/2026-12-02-dashboard-flow-redesign-design.md`

## Global Constraints

- No dependencies, no build step, no external fonts or images; CSP `img-src data:` only; inline SVG allowed.
- `templates/dashboard.html` stays one file for both modes; keep the placeholders `/*DARKFORGE_LIVE*/false` and `/*DARKFORGE_DATA*/null`, the static meta CSP line `render()` relaxes, `let DATA=/*DARKFORGE_DATA*/null;` immediately followed by a newline and `const $=` (a test regex reads `DATA=(.*);\nconst \$=`).
- Every project value reaches the DOM through `esc()` or `textContent`. Exactly one `</script>` in the page. `EventSource` appears only inside the `if(LIVE){…}` block.
- Keep one-line helper definitions `const esc=…;`, `const k=…;`, `const fmtUsd=…;` (a test extracts `const fmtUsd=[^\n]*;` and evaluates it). `DATA.cost` is read once (`cost=DATA.cost`) and then only through a guard.
- Bilingual EN/VI through `T`, `L()`, `V()`; `DATA.ownerLanguage` is the default.
- Same POST routes and bodies: `run-next`, `run-phase`, `stop` (`{budget?, allowPush?}` for starts), `answer` (`{q, text}`), `decision` (`{id, verdict, note?}`).
- Only the current item moves. All `animation` rules are scoped under `body.anim`; `anim` is set only when `LIVE`; `@media (prefers-reduced-motion: reduce)` disables them.
- Live updates never rebuild the rail, pipeline or cards with a wholesale `innerHTML` when only their state changed; open drawer, open `<details>`, scroll, focus and text typed in inputs survive an update.
- Below 760 px: rail scrolls, pipeline vertical, cards stacked, drawer full width.

## Review Focus

1. **An answer half-typed in "Waiting on you" when an SSE update arrives** — the text and focus must stay. Pinned in Task 4 (keyed cards, browser check step).
2. **Malformed or foreign run data** (events without `at`, unknown `step`, events of another task, a resumed task starting at `review`, `run.json` with no `current`) — `flowModel` returns a sane model and never throws. Pinned in Task 2 tests.
3. **A phase with many tasks or very long titles/targets** — the rail scrolls with the current node in view; text truncates with the full value in the tooltip and drawer. Pinned in Task 3 browser check (scenario `many`).
4. **Old ledger data** (`at: "x"`, no `session`, no `usage`) — the timeline keeps file order and the page shows "—" for an invalid time instead of `Invalid Date`. Pinned in Task 1 test and Task 4 template helper.
5. **Keyboard-only use** — rail nodes and items are buttons, hover facts also show on focus, Esc closes the drawer and focus returns to the opener. Pinned in Task 4 browser check.

---

## File structure

- Create `scripts/lib/dashboard-flow.mjs` — `flowModel(input)`: pure, data in, view model out.
- Modify `scripts/lib/dashboard.mjs` — `runInfo` (current-task steps/events/last, `endedAt`), `ledgerSummary` (`timeline`), `collect` (`nextTask`, `flow`).
- Create `test/helpers/dashboard-scenarios.mjs` — builds temp projects in named states; used by tests and the browser checks.
- Create `test/dashboard-flow.test.mjs` — `flowModel` unit tests.
- Modify `test/dashboard.test.mjs` — new `collect` tests; rewrite tests pinned to old template code.
- Rewrite `templates/dashboard.html` (Tasks 3–5).
- Modify `docs/user-guide.md`, `CHANGELOG.md`.

---

### Task 1: Scenario helper and new collected data

**Files:**
- Create: `test/helpers/dashboard-scenarios.mjs`
- Modify: `scripts/lib/dashboard.mjs` (`ledgerSummary` ~84-120, `runInfo` ~197-242, `collect` ~244-310)
- Test: `test/dashboard.test.mjs`

**Interfaces:**
- Produces:
  - `scenario(root: string, name: "idle"|"next"|"manual-review"|"manual-orch"|"run-review2"|"run-decide"|"run-package"|"run-stalled"|"run-ended"|"many"): void` — `root` must already have had `applyInit`; writes a phase plan, progress, activeContext, ledger, state, run files for that state (details in Step 1).
  - `collect(root).run.endedAt: string|null`
  - `collect(root).run.current` gains `agent: string|null`, `steps: { [item]: { at: string|null, count: number } }` (items among `implement`, `decide`, `review`, `fix`, `finish`), `events: Activity[]` (≤ 40, oldest first, same shape as `run.activity` entries), `eventsCut: boolean`, `last: Activity|null`.
  - `collect(root).run.followUp: string|null` — `run.followUps[0].id` when present.
  - `collect(root).run.lastStep: string|null` — `step` of the last event in the run file.
  - `collect(root).ledger.timeline: { [taskId]: { at: string, phase: string, model: string, total: number }[] }` — last 20 per task, file order.
  - `collect(root).nextTask: object|null` — `nextTask(root)` from `scripts/lib/next.mjs`, or `null` if it throws.

- [ ] **Step 1: Write `test/helpers/dashboard-scenarios.mjs`**

One exported `scenario(root, name)`. Every scenario writes `docs/plans/phase-3-run-engine.md` with tasks `T31 run.json schema`, `T32 Dashboard POST actions`, `T33 Stop reasons`, `T34 Notifications` (deps chain T31←T32←T33←T34, risk low/medium/high/low, `builder/sonnet`→`reviewer/opus`), a `P3` done row in `progress.md` and `T31` done. Then per name:
- `idle`: no plan file, no progress rows (fresh project).
- `next`: as above, no state task, no run.
- `manual-review`: `writeState(root, { task: "T32", phase: "review", round: 0, implementer: {agent:"builder",model:"sonnet"}, reviewer: {agent:"reviewer",model:"opus"} })`, ledger records for T32 `implement` then `review`.
- `manual-orch`: like `manual-review` but `phase: "orchestrator"` and the ledger's last non-orchestrator record for T32 is `review`.
- `run-review2`: `run.json` `{ id:"r1", status:"running", pid: process.pid, heartbeat: now, startedAt: now-18min, current:{task:"T32", step:"review", round:2, model:"opus", agent:"reviewer"}, skipped:[], autoDecisions:[] }`; `runs/r1.jsonl` events for T32 in order: implement ×3, review ×2, fix ×2, review ×2, fix ×2, review ×45 (tool/result alternating, `at` increasing by 10 s, targets like `scripts/lib/x.mjs`).
- `run-decide`: current `{task:"T32", step:"decide"}`, events implement ×3, decide ×2; a pending `autoDecisions` entry `{id:"D-007", task:"T32", choice:"use SSE", state:"pending"}`.
- `run-package`: current `{task:"T31", step:"finish"}`, `followUps:[{id:"D-007",task:"T32",note:"n",text:"t"}]`, last event `{task:null, step:"package", kind:"tool", tool:"Write", target:"docs/tasks/012-x.md"}`.
- `run-stalled`: like `run-review2` with all event times 30 min old.
- `run-ended`: `status:"done", reason:"phase done", endedAt: now-5min`, summary file `runs/r1-summary.md`.
- `many`: 24 tasks `T01`…`T24`, titles 120 characters long, `T09` running in manual `implement`.

Use `writeState` from `scripts/lib/state.mjs`; write JSON with `JSON.stringify`.

- [ ] **Step 2: Write the failing tests in `test/dashboard.test.mjs`**

```js
import { scenario } from "./helpers/dashboard-scenarios.mjs";
function fresh(t) { const root = fs.mkdtempSync(path.join(os.tmpdir(), "df flow ")); t.after(() => fs.rmSync(root, { recursive: true, force: true })); applyInit(root, {}); return root; }

test("collect: current-task steps count stretches and keep the latest start, past the 30-event window", (t) => {
  const root = fresh(t); scenario(root, "run-review2");
  const c = collect(root).run.current;
  assert.equal(c.steps.implement.count, 1);
  assert.equal(c.steps.review.count, 3);
  assert.equal(c.steps.fix.count, 2);
  assert.equal(c.steps.decide, undefined);
  assert.equal(c.events.length, 40);
  assert.equal(c.eventsCut, true);
  assert.deepEqual(c.last, c.events.at(-1));
  assert.ok(c.steps.review.at > c.steps.fix.at, "review start is the latest stretch");
});
test("collect: endedAt, followUp, lastStep", (t) => {
  const a = fresh(t); scenario(a, "run-ended"); assert.equal(typeof collect(a).run.endedAt, "string");
  const b = fresh(t); scenario(b, "run-package");
  assert.equal(collect(b).run.followUp, "D-007"); assert.equal(collect(b).run.lastStep, "package");
});
test("collect: ledger timeline per task, last 20, file order, invalid times kept as text", (t) => {
  const root = project(t);
  const line = (i) => JSON.stringify({ at: i === 0 ? "x" : `2026-12-02T00:00:${String(i).padStart(2,"0")}Z`, task: "009", phase: "implement", model: "m", kind: "subagent", tokens: i });
  fs.appendFileSync(path.join(root, ".darkforge", "ledger.jsonl"), Array.from({ length: 25 }, (_, i) => line(i)).join("\n") + "\n");
  const tl = collect(root).ledger.timeline["009"];
  assert.equal(tl.length, 20);
  assert.deepEqual(tl.map((r) => r.total), Array.from({ length: 20 }, (_, i) => i + 5));
  assert.deepEqual(Object.keys(tl[0]).sort(), ["at", "model", "phase", "total"]);
});
test("collect: nextTask is what the engine would run", (t) => {
  const root = fresh(t); scenario(root, "next");
  assert.deepEqual(collect(root).nextTask, { kind: "task", id: "T32" });
});
```

- [ ] **Step 3: Run to see them fail**

Run: `node --test test/dashboard.test.mjs`
Expected: the four new tests FAIL (`steps` undefined, `timeline` undefined, `nextTask` undefined); all old tests pass.

- [ ] **Step 4: Implement in `scripts/lib/dashboard.mjs`**

- `runInfo`: filter events with `e.task === r.current?.task` and `e.step` a string; walk them in file order; when `e.step` differs from the previous event's step, set `steps[e.step] = { at: str(e.at), count: (steps[e.step]?.count ?? 0) + 1 }` (only for the five items; ignore others). `events` = last 40 of those that are `tool|result|status`, mapped exactly like `activity`; `eventsCut` = there were more than 40. Build `steps` with `Object.create(null)`-free plain object via `Object.fromEntries` (step names are fixed strings). Add `agent`, `endedAt: str(r.endedAt)`, `followUp: str(r.followUps?.[0]?.id)`, `lastStep: str(events.at(-1)?.step)`.
- `ledgerSummary`: `timeline` = `Map` task → array, push `{ at: String(r.at ?? ""), phase: String(r.phase ?? ""), model: m, total: r.tokens }`, keep the last 20 (`slice(-20)`), `Object.fromEntries`.
- `collect`: `import { nextTask } from "./next.mjs"` (a cycle with `next.mjs` importing `phasePlans`; fine because neither calls the other at load time); add `nextTask: (() => { try { return nextTask(root); } catch { return null; } })()`.

- [ ] **Step 5: Run the whole suite**

Run: `node --test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add test/helpers/dashboard-scenarios.mjs test/dashboard.test.mjs scripts/lib/dashboard.mjs
git commit -m "feat(dashboard): collect current-task steps, events, ledger timeline and next task"
```

---

### Task 2: `flowModel` — the pipeline's state

**Files:**
- Create: `scripts/lib/dashboard-flow.mjs`
- Modify: `scripts/lib/dashboard.mjs` (`collect` return adds `flow`)
- Test: `test/dashboard-flow.test.mjs`

**Interfaces:**
- Consumes: `collect()` fields from Task 1 (`run`, `state`, `nextTask`, `ledger.timeline`).
- Produces: `flowModel(d: { state, run, nextTask, timeline }): Flow` and `collect(root).flow: Flow`, where

```
Flow = {
  mode: "run"|"manual"|"next"|"package"|"idle",
  task: string|null,
  focus: "implement"|"decide"|"review"|"fix"|"finish"|"package"|null,   // the one element that glows
  flowInto: "implement"|"review"|"finish"|null,                          // connector that flows when nothing glows (orchestrator)
  mainSession: boolean,
  items: [{ key: "implement"|"review"|"finish", state: "done"|"current"|"upcoming", at: string|null, who: {agent, model}|null }],  // always 3, in order
  decide: { state: "done"|"current", count: number, at: string|null } | null,
  fix:    { state: "done"|"current", count: number, at: string|null } | null,
  round: number,
  stalled: boolean,
  followUp: string|null,
  next: object|null            // nextTask when mode is "next" or "idle"
}
```

- [ ] **Step 1: Write the failing tests** (`test/dashboard-flow.test.mjs`, use `scenario` + `collect(root).flow`)

| Scenario / input | Expected |
|---|---|
| `run-review2` | `mode "run"`, `task "T32"`, `focus "review"`, items states `done,current,upcoming`, `fix {state:"done",count:2}`, `decide null`, `round 2`, `items[1].who.model "opus"` |
| `run-decide` | `focus "decide"`, items `current,upcoming,upcoming`, `decide {state:"current",count:1}` |
| `run-review2` with `current.step` changed to `"fix"` | `focus "fix"`, items `done,current,upcoming`, `fix.state "current"` |
| `run-package` | `mode "package"`, `focus "package"`, `followUp "D-007"` |
| `run-stalled` | `stalled true` |
| `manual-review` | `mode "manual"`, `focus "review"`, items `done,current,upcoming`, `items[1].at` equals `state.since` |
| `manual-orch` | `focus null`, `mainSession true`, `flowInto "finish"`, items `done,done,upcoming` |
| `manual-orch` with no ledger records for T32 | `flowInto "implement"`, items all `upcoming` |
| `next` | `mode "next"`, `task "T32"`, all `upcoming`, `focus null`, `next {kind:"task",id:"T32"}` |
| `idle` | `mode "idle"`, `task null`, `next.kind "plan"` |
| `run-ended` with `state.task` null | `mode` is `"next"` or `"idle"`, never `"run"` |

Plus a robustness test (Review Focus 2): `flowModel` on each of `{}`, `{ run: { status: "running", current: {} } }`, `{ run: { status: "running", current: { task: "X", step: "weird" }, steps: { weird: {} } } }`, `{ state: { task: "X", phase: "nope" } }` returns an object with `items.length === 3` and does not throw; unknown step gives `focus null`.

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/dashboard-flow.test.mjs`
Expected: FAIL, `Cannot find module …/dashboard-flow.mjs`.

- [ ] **Step 3: Implement `flowModel` in `scripts/lib/dashboard-flow.mjs`**

Rules (from spec 5.4):
- A run counts when `run.status` is `running` or `stopping`. Then `mode "package"` if `run.lastStep === "package"`, else `mode "run"` with `task = run.current.task`, step `s = run.current.step`.
- Otherwise `state.task` set → `mode "manual"`, `s` from `state.phase` (`implement|review|fix`; `orchestrator` → `s = null`, `mainSession = true`).
- Otherwise `nextTask.kind === "task"` → `mode "next"`, `task = nextTask.id`; else `mode "idle"`.
- Main position: `implement|decide` → 0, `review|fix` → 1, `finish` → 2. Items before it `done`, at it `current`, after `upcoming`. `focus = s` when `s` is one of the five, else `null`.
- Orchestrator: last non-orchestrator phase in `timeline[task]`: none → `flowInto "implement"`, nothing done; `implement|fix` → Implement done, `flowInto "review"`; `review` → Implement and Review done, `flowInto "finish"`.
- `decide`/`fix` detours: from `run.current.steps` counts in run mode (`fix.count` = `steps.fix.count`); in manual mode `fix` from `state.round > 0` (`count = round`), no `decide`. State `current` when it is the focus, else `done`; `null` when count is 0.
- `at`: run mode from `run.current.steps[key].at`; manual mode `state.since` for the current item only.
- `who`: implement/fix → `state.implementer`, review/decide → `state.reviewer`; in run mode the focus item's model is `run.current.model` (agent `run.current.agent`).
- `round = run.current.round` (run) or `state.round` (manual), else 0. `stalled = !!run.stalled` in run/package modes.

- [ ] **Step 4: Add `flow: flowModel({ state, run, nextTask, timeline: ledger.timeline })` to `collect`'s return**

- [ ] **Step 5: Run**

Run: `node --test`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add scripts/lib/dashboard-flow.mjs scripts/lib/dashboard.mjs test/dashboard-flow.test.mjs
git commit -m "feat(dashboard): flow model for the task pipeline"
```

---

### Task 3: Template pass 1 — header, phase rail, pipeline, motion

**Files:**
- Modify: `templates/dashboard.html` (replace `header.top`, `section.head`, `#figs`, `#runPanel`, the Phases panel; keep the rest of the old grid for now)
- Test: `test/dashboard.test.mjs`

**Interfaces:**
- Consumes: `DATA.flow`, `DATA.phases`, `DATA.run`, `DATA.ledger`, `DATA.cost`.
- Produces (for Tasks 4–5): DOM `#rail` (buttons `data-node="plan"|"review"|<taskId>`), `#pipe` (buttons `data-item="implement"|"decide"|"review"|"fix"|"finish"|"package"`), `#activity` line, `#quiet` line, header `#runCtl` (live only), settings popover `#ctlSet`, toast `#ctlMsg`; JS globals `phaseN`, `phasePicked` (boolean), `openDrawer(kind, key)` stub (no-op until Task 4), `fmtTime(iso) → "hh:mm" | "—"`.

- [ ] **Step 1: Write the failing template tests**

```js
const css = () => TPL().match(/<style>([\s\S]*)<\/style>/)[1];
test("motion: every animation rule is scoped under body.anim; reduced motion turns it off; anim only when LIVE", () => {
  const rules = css().split("}").filter((r) => /animation\s*:/.test(r) && !/@keyframes/.test(r));
  assert.ok(rules.length > 0);
  for (const r of rules) assert.match(r.trim(), /^(@media[^{]*\{)?\s*(body)?\.anim\b/, r);
  assert.match(css(), /@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  assert.match(TPL(), /classList\.toggle\("anim",\s*LIVE\)/);
});
test("static render keeps controls out", (t) => {
  const html = render(collect(project(t)), { live: false });
  assert.match(html, /<div id="runCtl" hidden><\/div>/);
});
test("rail and pipeline render from flow, escaped", (t) => {
  const root = project(t);   // task 002 title is EVIL
  const html = render(collect(root), { live: true });
  assert.equal((html.match(/<\/script>/g) ?? []).length, 1);
  assert.match(TPL(), /function paintRail\(/);
  assert.match(TPL(), /function paintPipe\(/);
});
```

Remove the old test assertion `"<div id=\"runCtl\" hidden></div>"` duplicate if the new one covers it (the existing "static render has no controls" test may stay as is).

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/dashboard.test.mjs`
Expected: the motion and paint tests FAIL.

- [ ] **Step 3: Implement the header**

Brand, project, phase switcher button (`aria-haspopup="listbox"`; list of `DATA.phases` with status; picking sets `phaseN` and `phasePicked=true`), live indicator (existing `#live` logic; static shows "Snapshot hh:mm" / "Ảnh chụp hh:mm"), language toggle. Live only: `#runCtl` with Next task / Whole phase / Stop (enabled rules as today) and a ⚙ button opening `#ctlSet` (budget number input id `ctlBudget`, checkbox id `ctlPush`); the `send()` result goes to `#ctlMsg` shown as a toast for 4 s. When `flow.mode` is `next` or `idle`, Next task is the primary (accent-filled) button. A live update sets `phaseN = DATA.current` only while `phasePicked` is false.

- [ ] **Step 4: Implement `paintRail()` and the quiet line**

Nodes: `plan`, each task of `phase()`, `review`. Node classes from task `status` (`done|run|pending|blocked|todo`); `plan` done when the phase has tasks; `review` done when `phase().reviewed`. Segment classes: `ok` between done nodes, `flow` into the running node (or into `flow.task` when `flow.mode` is `next`, dashed and still). Build nodes once per key set (`phaseN` + task ids joined); afterwards only toggle classes, `aria-label` and text. Hover/focus tooltip (one shared `#tip` element positioned near the target, text via `textContent`): id, title, status, risk, implementer → reviewer, tokens `k()`, cost `fmtUsd()` when `cost`, blockers. Click/Enter → `openDrawer("task", id)` / `openDrawer("plan")` / `openDrawer("review")`. Keep the running node scrolled into view (`scrollIntoView({block:"nearest",inline:"center"})` only when the running id changes). Quiet line: `done/n tasks · k(led.total) tokens · ≈fmtUsd(cost.total)` (cost part only when `cost`).

- [ ] **Step 5: Implement `paintPipe()`**

Title row: `flow.task` + title from the plan + elapsed since the focus item's `at`. Modes: `package` → one glowing line "Writing a follow-up package for decision {followUp}" / "Đang viết package follow-up cho quyết định {followUp}"; `idle` → `next.kind` message (`plan` → `/darkforge:plan-phase`, `phase-review` → `/darkforge:phase-review`, `waiting-merge` → ids, `none` → skipped ids); `next` → the three items dimmed. Otherwise three item buttons with connectors, `decide` detour under Implement and `⟲ Fix ×N` marker between Review and Finish when present; class `current` + `glow` on `flow.focus`, `stall` instead of `glow` when `flow.stalled` ("no activity for N min" from `run.current.last.at`); "main session" label on the `flowInto` connector. `aria-current="step"` on the focus. Each item shows `who.agent who.model`, done items `fmtTime(at)`, current item elapsed minutes (re-painted every 30 s by the existing `setInterval`). Below: `#activity` = `↳ tool target` or status first line from `run.current.last`, new text fades in (`.anim .fade`). Same keyed-update rule as the rail. Hover/focus tooltip: agent, model, start, duration, tokens from `led.byTask[task][implement|review|fix]` (decide/finish say "counted as main session"). Click → `openDrawer("item", key)`.

- [ ] **Step 6: Implement motion CSS**

`body.anim .glow` pulse (2 s), `body.anim .seg.flow` moving dashes (0.8 s linear), `body.anim .fade` fade-in (0.4 s), done transition 0.3 s. `@media (prefers-reduced-motion: reduce){ body.anim *{animation:none!important;transition:none!important} }`. `document.body.classList.toggle("anim", LIVE)`. Responsive rules for < 760 px per Global Constraints.

- [ ] **Step 7: Run**

Run: `node --test`
Expected: all pass (old cost/questions tests still match the untouched lower grid).

- [ ] **Step 8: Browser check**

For each of `run-review2`, `run-decide`, `run-package`, `run-stalled`, `manual-orch`, `next`, `idle`, `many`: create a temp dir, `applyInit`, `scenario(root, name)` (a throwaway script in the scratchpad), run `node <repo>/scripts/darkforge.mjs dashboard --watch` with `cwd` = that dir, open the printed URL, screenshot at 1440 px and 390 px wide. Expected: the glow is on exactly the item the Task 2 table names; `many` scrolls the rail with T09 centred and titles truncated; nothing moves on the static page (`dashboard --out`). With `run-review2` open, rewrite `run.json` with `current.step` → `"fix"` and append a `fix` event: the glow moves to the Fix marker without a reload flash.

- [ ] **Step 9: Commit**

```bash
git add templates/dashboard.html test/dashboard.test.mjs
git commit -m "feat(dashboard): header, phase rail and task pipeline"
```

---

### Task 4: Template pass 2 — cards and detail drawer

**Files:**
- Modify: `templates/dashboard.html` (replace old Next step, Waiting on you and Task detail panels)
- Test: `test/dashboard.test.mjs`

**Interfaces:**
- Consumes: `openDrawer` stub, `fmtTime`, `#rail`/`#pipe` data attributes from Task 3; `DATA.flow`, `DATA.run`, `DATA.questions`, `DATA.state.waiting`, `DATA.ledger.timeline`.
- Produces: `openDrawer(kind: "task"|"item"|"plan"|"review"|"run", key?: string)`, `closeDrawer()`, `#drawer` (`role="dialog"`, `aria-labelledby`), cards `#cWait`, `#cNext`, `#cRun`.

- [ ] **Step 1: Write the failing tests**

```js
test("template: waiting questions, decisions and answers go through esc(); keyed cards keep typed text", () => {
  const s = TPL().match(/<script>([\s\S]*)<\/script>/)[1];
  assert.match(s, /wq\.map\(q=>[^\n]*esc\(q\)/, "waiting questions escaped");
  assert.match(s, /function paintCards\(/);
  assert.doesNotMatch(s.match(/function paintCards\([\s\S]*?\n}/)[0], /\.value\s*=/, "an update never sets an input's value");
});
test("template: drawer is a labelled dialog that closes on Escape and returns focus", () => {
  const t = TPL();
  assert.match(t, /id="drawer"[^>]*role="dialog"[^>]*aria-labelledby=/);
  assert.match(t, /key==="Escape"[^\n]*closeDrawer\(\)/);
  assert.match(t, /drawerOpener[^\n]*\.focus\(/);
});
test("template: run result card dismissal is per run id in localStorage", () => {
  assert.match(TPL(), /localStorage\.(get|set)Item\("df-dismiss-run"/);
});
```

Delete the old `wq.map(q=>[^\n]*\$\{esc\(q\)\}` assertion from the existing EventSource test (now covered above).

- [ ] **Step 2: Run to see them fail**

Run: `node --test test/dashboard.test.mjs`
Expected: the three new tests FAIL.

- [ ] **Step 3: Implement the cards (`paintCards()`)**

`#cWait`: heading "Waiting on you · N" (warning class when N > 0); rows keyed by `"w:"+i`, `"d:"+id`, `"q:"+id` in this order: `state.waiting.questions` ("asked in Claude Code now"), pending `run.autoDecisions` (live: note input `data-dn`, Approve/Reject `data-dv` `data-d`), `DATA.questions` (live: input `data-qa`, button `data-qsend`). Add rows that are new, remove rows that are gone, update text of rows that stayed; never replace a row that holds a focused input or touch `.value`. Empty: "Nothing is waiting on you." / "Không có gì đang chờ bạn." `#cNext`: `## Next` text and the two copy commands (same rule as today for `#c2`). `#cRun` when `DATA.run` exists, its status is not running/stopping and `localStorage.getItem("df-dismiss-run") !== run.id`: status, reason, `fmtTime(run.endedAt)`, `k(run.spent)` tokens, buttons "Details" (`openDrawer("run")`) and "Dismiss" (`localStorage.setItem("df-dismiss-run", run.id)`; wrap both calls in `try` for file:// browsers that refuse storage).

- [ ] **Step 4: Implement the drawer**

One `#drawer` aside with heading, close button and body; `openDrawer` records `drawerOpener = document.activeElement`, fills the body, shows it, focuses the heading; `closeDrawer` hides and calls `drawerOpener.focus()`. Esc on `document` and a click on the backdrop close it. Bodies:
- `task`: id, title, status, risk, implementer → reviewer, acceptance, tests, deps, blocked by (error colour), tokens by step as one stacked bar (`implement|review|fix|orchestrator` colours as today) with `usd(own(cost.byTask,id))`, then `led.timeline[id]` rows `fmtTime(at) · phase · model · k(total)`.
- `item`: `run.current.events` filtered to the item's step (for `fix`/`review` all their stretches), newest first, `time · tool target · ok/failed`; when `run.current.eventsCut`, a note "Older events are not shown." / "Các sự kiện cũ hơn không được hiển thị."; in manual mode (no run) the note "Activity is recorded only during df run." / "Hoạt động chỉ được ghi khi chạy df run."
- `plan`: phase title, `phase().file`, task count. `review`: reviewed or not, and `/darkforge:phase-review`.
- `run`: id, status · reason, elapsed, spent / budget, quota, local mode, skipped list, all autoDecisions with state, summary in `pre`.
On a live update the open drawer re-renders its body for the same `kind,key`; if the subject is gone (task id not in the phase, no run) it closes. `fmtTime` returns "—" for an unparsable time (Review Focus 4).

- [ ] **Step 5: Run**

Run: `node --test`
Expected: all pass.

- [ ] **Step 6: Browser check**

Scenario `run-decide`: type "abc" in the D-007 note field, then append an event to `runs/r1.jsonl`; after the update the field still holds "abc" and keeps focus. Keyboard only: Tab to a rail node, Enter opens the drawer, Esc closes it and focus is back on the node; the tooltip appears on focus. Scenario `run-ended`: the result card shows, Dismiss hides it, reload keeps it hidden.

- [ ] **Step 7: Commit**

```bash
git add templates/dashboard.html test/dashboard.test.mjs
git commit -m "feat(dashboard): cards and detail drawer"
```

---

### Task 5: Template pass 3 — collapsed sections, old layout removed

**Files:**
- Modify: `templates/dashboard.html` (replace the rest of the old grid)
- Test: `test/dashboard.test.mjs` (rewrite the cost template test at ~326-333)

**Interfaces:**
- Consumes: `openDrawer("task", id)` from Task 4.
- Produces: `<details>` sections `#sTok`, `#sTasks`, `#sSess`, `#sDec`, `#sBack`.

- [ ] **Step 1: Rewrite the cost template test to the new code, same intent**

```js
test("template: cost figures carry the unpriced marker; empty ledger shows a dash; note wording", () => {
  const t = TPL();
  assert.match(t, /unpricedTokens>0\?[^\n]*\+\?/, "rows mark unpriced tokens with +?");
  assert.match(t, /led\.total\?[^\n]*fmtUsd\(cost\.total\)[^\n]*:"—"/, "total: dash when the ledger is empty");
  assert.match(t, /k\(led\.cacheRead\)/, "cache read stays token-only");
  assert.match(t, /unp\.records===1\?"record":"records"\} unpriced \(unknown model or no usage breakdown: /);
  assert.match(t, /bản ghi chưa có giá \(model chưa có giá hoặc không có chi tiết usage: /);
});
test("template: sections are closed by default and keep their state across updates", () => {
  const t = TPL();
  for (const id of ["sTok", "sTasks", "sSess", "sDec", "sBack"]) assert.match(t, new RegExp(`<details id="${id}"(?![^>]*\\bopen\\b)`));
  assert.doesNotMatch(t, /\.open\s*=\s*(false|true)/, "an update never toggles a section");
});
```

- [ ] **Step 2: Run to see the new section test fail**

Run: `node --test test/dashboard.test.mjs`
Expected: the sections test FAILS.

- [ ] **Step 3: Implement the sections**

Each `<details>` has a `<summary>` with a one-line figure: Tokens & cost (`k(led.total)` · `fmtUsd(cost.total)`), All tasks (`done/n`), Sessions (`N shared` or "one task each"), Decisions (count), Backlog (count). Contents move over from the old panels unchanged in behaviour: by-task stacked bars, by model (`esc(m)`), who spent them, cost by token kind, the ledger notes (all existing note strings, including the live note), the task table with filters (row click → `openDrawer("task", id)`), sessions and their warning/ok box, decisions, backlog. Remove the old grid, `#figs`, phase cards and every now-unused CSS rule and `T` key.

- [ ] **Step 4: Run**

Run: `node --test`
Expected: all pass, including "page without cost data does not throw", "money format", "unknown model is unpriced, not free" (`esc(m)`) and the EventSource/focus/lastRaw/readyState checks.

- [ ] **Step 5: Browser check**

Scenario `run-review2`: open "Tokens & cost" and "All tasks", trigger an update, both stay open and scroll is unchanged; clicking a row opens the task drawer. Static `dashboard --out` of the same project: sections work, no buttons, nothing moves.

- [ ] **Step 6: Commit**

```bash
git add templates/dashboard.html test/dashboard.test.mjs
git commit -m "feat(dashboard): collapsed sections replace the old panels"
```

---

### Task 6: Docs and final check

**Files:**
- Modify: `docs/user-guide.md` (Dashboard section), `CHANGELOG.md`

- [ ] **Step 1: Update the user guide**

Dashboard section: the first screen (rail, pipeline with Decide/Fix detours, latest activity, the two cards and the run result card), where the run controls and the ⚙ settings are, hover/click for details, the drawer, the collapsed sections, that motion is off on the static page and with reduced motion. Keep the existing security wording (127.0.0.1 only, secret URL).

- [ ] **Step 2: CHANGELOG entry** under a new `Unreleased` heading: "Dashboard redesigned as a flow: phase rail, task pipeline, cards, detail drawer, collapsed sections."

- [ ] **Step 3: Full suite and a final browser pass**

Run: `node --test`
Expected: all pass. Then one live session on scenario `run-review2` at 1440 px and 390 px with screenshots saved to the scratchpad for the owner.

- [ ] **Step 4: Commit**

```bash
git add docs/user-guide.md CHANGELOG.md
git commit -m "docs: dashboard flow redesign"
```
