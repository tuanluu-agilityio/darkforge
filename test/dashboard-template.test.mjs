// The HUD dashboard page (templates/dashboard.html): frame, routing, motion rules, escaping and live patching.
// The page's script runs in node:vm against a minimal DOM (test/helpers/dom-stub.mjs).
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { writeState } from "../scripts/lib/state.mjs";
import { collect, render } from "../scripts/lib/dashboard.mjs";
import { loadPage } from "./helpers/dom-stub.mjs";
import { MARKUP, scenario } from "./helpers/dashboard-scenarios.mjs";
import "./helpers/isolated-home.mjs";

const EVIL = "</script><img src=x onerror=alert(1)>";
const TPL = () => fs.readFileSync(new URL("../templates/dashboard.html", import.meta.url), "utf8");
const SCRIPT = () => TPL().match(/<script>([\s\S]*)<\/script>/)[1];
const CSS = () => TPL().match(/<style>([\s\S]*)<\/style>/)[1];
const VIEWS = ["overview", "tasks", "approvals", "sessions", "tokens", "project"];

/** A project with one plan, a question Q-01 and a project name that carries markup. */
function project(t, { questions = ["| Q-01 | Which export format? | 003 |"], lang = "en" } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df hud "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "hud" + EVIL, ownerLanguage: lang } } });
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs", "plans", "phase-1-core.md"),
    "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
      `| 001 | Add sum | none | low | builder/sonnet | reviewer/sonnet | sum works | sum_test |\n| 002 | ${EVIL} | 001 | medium | builder/sonnet | reviewer/opus | x | y |\n`,
  );
  setQuestions(root, questions);
  return root;
}
function setQuestions(root, rows) {
  const f = path.join(root, "memory-bank", "activeContext.md");
  const ac = fs.readFileSync(f, "utf8").replace(/## Waiting on owner\n[\s\S]*$/, "");
  fs.writeFileSync(f, `${ac}## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n${rows.join("\n")}\n`);
}

test("static page: no EventSource outside if(LIVE), no controls, no body.anim", (t) => {
  const s = SCRIPT();
  const open = s.indexOf("if(LIVE){") + "if(LIVE)".length;
  let depth = 0, end = open;
  for (let i = open; i < s.length; i++) {
    if (s[i] === "{") depth++;
    else if (s[i] === "}" && --depth === 0) { end = i; break; }
  }
  const block = s.slice(open, end);
  assert.ok(block.includes('new EventSource("events")'));
  assert.equal(s.replace(block, "").includes("EventSource"), false, "no EventSource outside the live block");

  const root = project(t);
  const stat = loadPage(render(collect(root)));
  assert.equal(stat.sources.length, 0, "the static page opens no stream");
  assert.equal(stat.document.body.classList.contains("anim"), false, "no motion on the static page");
  assert.equal(stat.document.querySelectorAll("[data-act]").length, 0, "no run controls");
  assert.equal(stat.document.querySelectorAll("input,textarea").length, 0, "no inputs");
  assert.equal(stat.fetches.length, 0);
  assert.equal(stat.timers.filter((x) => x.kind === "interval").length, 0, "nothing ticks on the static page");

  const live = loadPage(render(collect(root), { live: true }));
  assert.equal(live.sources.length, 1);
  assert.equal(live.sources[0].url, "events");
  assert.ok(live.document.body.classList.contains("anim"));
  const acts = live.document.querySelectorAll("[data-act]").map((b) => b.dataset.act);
  assert.deepEqual(acts, ["run-next", "run-phase", "run-project", "stop"]);
  assert.equal(live.document.querySelector('[data-act="run-project"]').hidden, true, "no approved project plan: the project button is hidden");
  assert.ok(live.document.querySelector("#runBudget") && live.document.querySelector("#runPush"), "gear has budget and allow-push");
});

test("every animation rule is under body.anim; reduced motion turns it off", () => {
  const css = CSS();
  const rules = css.split("}").filter((r) => /animation\s*:/.test(r) && !/@keyframes/.test(r));
  assert.ok(rules.length > 0);
  for (const r of rules) assert.match(r.trim(), /^(@media[^{]*\{)?\s*body\.anim\b/, r);
  assert.match(css, /@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[^}]*animation:\s*none\s*!important/);
  assert.match(css, /body\.anim\.hid\b[^{]*\{[^}]*animation-play-state:\s*paused/, "a hidden tab pauses motion");
  const s = SCRIPT();
  assert.match(s, /classList\.toggle\("anim",\s*LIVE\)/);
  assert.match(s, /document\.hidden/);
  assert.match(s, /prefers-reduced-motion/, "beams check reduced motion");
});

test("six views and six tabs with hashes overview..project", (t) => {
  const root = project(t);
  const p = loadPage(render(collect(root)));
  const d = p.document;
  assert.deepEqual(d.querySelectorAll("#st section.view").map((s) => s.id), VIEWS.map((v) => "v-" + v));
  assert.deepEqual(d.querySelectorAll(".tab").map((a) => a.getAttribute("href")), VIEWS.map((v) => "#" + v));
  const on = () => d.querySelectorAll("section.view.on").map((s) => s.id);
  assert.deepEqual(on(), ["v-overview"], "overview by default");
  p.key("3");
  assert.equal(p.window.location.hash, "#approvals");
  assert.deepEqual(on(), ["v-approvals"]);
  assert.equal(d.querySelector(".tab.on").getAttribute("href"), "#approvals");
  p.key("9");
  assert.deepEqual(on(), ["v-approvals"]);
  assert.equal(d.querySelectorAll(".todo").length, 0, "every view is filled; no placeholder is left");
  assert.deepEqual(loadPage(render(collect(root)), { hash: "tokens" }).document.querySelectorAll("section.view.on").map((s) => s.id), ["v-tokens"]);
  assert.deepEqual(loadPage(render(collect(root)), { hash: "nope" }).document.querySelectorAll("section.view.on").map((s) => s.id), ["v-overview"]);
});

test("keys 1-6 do nothing inside a text field", (t) => {
  const p = loadPage(render(collect(project(t)), { live: true }), { hash: "approvals" });
  const box = p.document.querySelector('[data-qa="Q-01"]');
  assert.ok(box);
  p.key("1", box);
  assert.equal(p.window.location.hash, "#approvals");
});

// Every ${…} in the page script is escaped text, a number (+x) or markup built by a helper.
const ALLOWED = /^\s*(?:\+|(?:esc|T|k|fmtUsd|usd|pct|me|raw|each|when|pn|tag|segBar|clock)\()/;
test("project text goes through esc() or textContent: no raw ${d.…} in innerHTML templates", (t) => {
  const s = SCRIPT();
  const bad = [];
  for (let i = s.indexOf("${"); i >= 0; i = s.indexOf("${", i + 2)) {
    if (!ALLOWED.test(s.slice(i + 2))) bad.push(s.slice(Math.max(0, i - 30), i + 40));
  }
  assert.deepEqual(bad, [], "interpolations that are neither escaped nor helper markup");
  assert.doesNotMatch(s.replace("tp.innerHTML=html", ""), /\.innerHTML\s*=\s*(?!`|"|')/, "innerHTML is set from a literal, apart from patch() parsing its html into a template");
  assert.doesNotMatch(s, /\.innerHTML\s*\+=/);
  assert.doesNotMatch(s, /insertAdjacentHTML|outerHTML\s*=|document\.write/);

  // Markup in project text stays text on the page.
  const root = project(t, { questions: [`| Q-01 | ${EVIL.replace("</script>", "")} | 002 |`] });
  writeState(root, { waiting: { since: "2026-12-10T01:00:00.000Z", questions: [EVIL] } });
  for (const live of [false, true]) {
    const p = loadPage(render(collect(root), { live }), { hash: "approvals" });
    assert.equal(p.document.querySelectorAll("img").length, 0, "no element from project text");
    assert.ok(p.document.querySelector("#proj").textContent.includes("<img"), "the project name shows its markup as text");
    assert.ok(p.document.querySelector("#v-approvals").textContent.includes("<img src=x"), "a question shows its markup as text");
  }
});

test("patch keeps a focused keyed input: same data-key node survives an update", (t) => {
  const root = project(t);
  const p = loadPage(render(collect(root), { live: true }), { hash: "approvals" });
  const d = p.document;
  // The Overview repeats the waiting cards; this test watches the Approvals tab's.
  const A = (sel) => d.querySelector("#v-approvals " + sel);
  const box = A('[data-qa="Q-01"]');
  assert.ok(box, "Q-01 has an answer box");
  box.value = "half an answ";
  box.focus();
  const card = box.closest("[data-key]");
  assert.equal(card.getAttribute("data-key"), "ap:q:Q-01", "the Approvals card's key is scoped to its view");
  assert.equal(d.querySelector('#v-overview [data-qa="Q-01"]').closest("[data-key]").getAttribute("data-key"), "ov:q:Q-01");

  // A new question arrives before Q-01, Q-01's text changes and the run starts.
  setQuestions(root, ["| Q-00 | New one? | 001 |", "| Q-01 | Which export format, now? | 003 |"]);
  p.update(collect(root));
  assert.equal(A('[data-qa="Q-01"]'), box, "the same box");
  assert.equal(box.closest("[data-key]"), card, "the same keyed card");
  assert.equal(box.value, "half an answ", "typed text kept");
  assert.equal(d.activeElement, box, "focus kept");
  assert.ok(card.textContent.includes("Which export format, now?"), "the card's text is repainted");
  assert.ok(A('[data-qa="Q-00"]'), "the new card is added");

  // The question before it is answered and leaves; an unchanged payload is not re-rendered.
  setQuestions(root, ["| Q-01 | Which export format, now? | 003 |"]);
  const data = collect(root);
  p.update(data);
  p.update(data);
  assert.equal(A('[data-qa="Q-00"]'), null);
  assert.equal(A('[data-qa="Q-01"]'), box);
  assert.equal(d.activeElement, box);
  assert.equal(box.value, "half an answ");
  assert.equal(d.querySelectorAll('#v-approvals [data-key^="ap:"]').length, 1);
});

test("a control posts its action with budget and allow-push and shows the reply", async (t) => {
  const p = loadPage(render(collect(project(t)), { live: true }));
  const d = p.document;
  d.querySelector("#runBudget").value = "500000";
  d.querySelector("#runPush").checked = true;
  d.querySelector('[data-act="run-next"]').click();
  assert.equal(d.querySelector('[data-act="run-next"]').disabled, true, "disabled while in flight");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches.map((f) => [f.url, f.init.method, f.body]), [["api/run-next", "POST", { budget: 500000, allowPush: true }]]);
  assert.equal(d.querySelector("#toast").textContent, "started");
  assert.equal(d.querySelector('[data-act="run-next"]').disabled, false);
  d.querySelector('[data-act="stop"]').click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches[1].body, {});

  const box = d.querySelector('[data-qa="Q-01"]');
  box.value = "  CSV  ";
  d.querySelector('[data-qsend="Q-01"]').click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches[2], { url: "api/answer", init: p.fetches[2].init, body: { q: "Q-01", text: "CSV" } });
});

test("greeting uses dashboard.address escaped", (t) => {
  const data = collect(project(t));
  data.dashboard = { address: "<b>sir</b>" };
  const h = loadPage(render(data)).document.querySelector("#greetH");
  assert.match(h.textContent, /^Good (morning|afternoon|evening), <b>sir<\/b>\.$/);
  assert.equal(h.querySelectorAll("b").length, 0);
  data.dashboard = { address: "" };
  assert.match(loadPage(render(data)).document.querySelector("#greetH").textContent, /^Good (morning|afternoon|evening)\.$/);
  data.ownerLanguage = "vi";
  assert.match(loadPage(render(data)).document.querySelector("#greetH").textContent, /^Chào buổi (sáng|chiều|tối)\.$/);
});

test("EN/VI switch, palette kept in localStorage, a blocked storage still works", (t) => {
  const html = render(collect(project(t)));
  const p = loadPage(html, { storage: { "darkforge.accent": "ember" } });
  const d = p.document;
  assert.ok(d.body.classList.contains("ember"));
  assert.equal(d.querySelector(".tab").textContent, "OVERVIEW");
  d.querySelector("#lang").click();
  assert.equal(d.documentElement.getAttribute("lang"), "vi");
  assert.equal(d.querySelector(".tab").textContent, "TỔNG QUAN");
  d.querySelector('#pal [data-p="ice"]').click();
  assert.ok(d.body.classList.contains("ice") && !d.body.classList.contains("ember"));
  assert.equal(p.store.get("darkforge.accent"), "ice");
  const q = loadPage(html, { storageThrows: true });
  q.document.querySelector('#pal [data-p="blue"]').click();
  assert.ok(q.document.body.classList.contains("blue"));
  assert.equal(loadPage(html, { storage: { "darkforge.accent": "x y" } }).document.body.className.includes("x"), false, "an unknown palette is ignored");
});

test("full screen: the stage fills the window, width and height, centred, above 1:1 on a large screen", (t) => {
  const html = render(collect(project(t)));
  const scale = (o) => { const st = loadPage(html, o).document.querySelector("#st"); const m = /scale\(([\d.]+)\)/.exec(st.style.transform || ""); return m ? Number(m[1]) : null; };
  assert.equal(scale({ width: 1440, height: 900 }), 1);
  assert.equal(scale({ width: 1920, height: 1200 }), 1920 / 1440, "a large screen scales the stage up");
  assert.equal(scale({ width: 1920, height: 900 }), 1, "a wide window fits the height");
  assert.equal(scale({ width: 1280, height: 1200 }), 1280 / 1440, "a tall window fits the width");
  const wide = loadPage(html, { width: 1920, height: 900 }).document.querySelector("#st").style.transform;
  assert.match(wide, /translate\(240px/, "a wide window centres the stage");
});

test("full screen: a button and the key F toggle the browser's full screen", (t) => {
  const tpl = fs.readFileSync(new URL("../templates/dashboard.html", import.meta.url), "utf8");
  assert.match(tpl, /<button[^>]*id="fs"[^>]*data-tt="fullscreen"/);
  assert.match(tpl, /requestFullscreen/);
  assert.match(tpl, /exitFullscreen/);
  assert.match(tpl, /e\.key==="f"\|\|e\.key==="F"/);
  assert.match(tpl, /fullscreen:\["Full screen \(F\)","Toàn màn hình \(F\)"\]/);
});

test("below 1100px the stage stacks in one column", (t) => {
  const html = render(collect(project(t)));
  assert.ok(loadPage(html, { width: 1000 }).document.querySelector("#st").classList.contains("stack"));
  assert.equal(loadPage(html, { width: 1440 }).document.querySelector("#st").classList.contains("stack"), false);
  assert.match(CSS(), /\.stack \.view \.pn\{[^}]*position:\s*relative\s*!important/);
  // Overview stacked: the greeting, then the core ring, then the panels (the ring is drawn after .vb, so CSS order moves it up)
  const css = CSS();
  const order = (sel) => Number((css.match(new RegExp(sel.replace(/[.#]/g, "\\$&") + "\\{[^}]*order:\\s*(-?\\d+)")) || [])[1] ?? 0);
  assert.match(css, /\.stack #v-overview \.vb\{[^}]*display:\s*contents/, "the panels become items of the view's column");
  assert.ok(order(".stack #v-overview .greet") < order(".stack #v-overview .ring"), "greeting before the ring");
  assert.ok(order(".stack #v-overview .ring") < order(".stack #v-overview .pn"), "ring before every panel");
});

test("a failed collect shows a banner as text; the next update clears it", (t) => {
  const root = project(t);
  const p = loadPage(render(collect(root), { live: true }));
  p.fail("boom <b>x</b>");
  const f = p.document.querySelector("#fail");
  assert.equal(f.hidden, false);
  assert.equal(f.textContent, "boom <b>x</b>");
  p.update(collect(root));
  assert.equal(f.hidden, true);
});

test("the meta CSP has font-src data:", (t) => {
  const meta = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; font-src data:; img-src data:">`;
  assert.ok(TPL().includes(meta));
  assert.ok(TPL().includes("/*DARKFORGE_FONTS*/"));
  assert.doesNotMatch(TPL(), /https?:\/\/(?!www\.w3\.org)/, "no network URL in the template");
  const live = render(collect(project(t)), { live: true });
  assert.match(live, /font-src data:; connect-src 'self'; img-src data:/);
});

// ---------------- Overview (Task 8) ----------------
const hand = (n, o = {}) => ({ id: "h" + n, at: `2026-12-10T10:${String(n).padStart(2, "0")}:00.000Z`, from: "implementer", to: "reviewer", kind: "code", label: "L" + n, task: "001", ...o });
const beams = (p) => p.document.querySelectorAll("#v-overview svg.ring g.beam");
/** Runs the page's animation frames to their end, then the timeouts they set, so finished beams leave. */
function flush(p) {
  for (const x of p.timers.splice(0)) if (x.kind === "raf") x.f(Date.now() + 1e5);
  for (const x of p.timers.splice(0)) if (x.kind === "timeout") x.f();
}
/** An account-wide quota reading taken 2026-12-12 01:30 UTC: the 5h window resets 04:30 UTC, the 7d one on 2026-12-18 22:00 UTC. */
const QUOTA = { at: "2026-12-12T01:30:00Z", status: "allowed", project: "darkguide", fiveHour: { used: 0.54, resetsAt: 1797049800 }, sevenDay: { used: 0.2, resetsAt: 1797631200 } };
function runFixture() {
  return {
    id: "r1", status: "running", active: true, mode: "phase", reason: null, spent: 441000, budget: 2000000, elapsedMs: 0,
    current: { task: "001", step: "review", round: 2, model: "sonnet", agent: "builder", fixes: [], steps: {}, events: [], last: null },
    tasks: [], skipped: [], autoDecisions: [], activity: [], quota: { status: "allowed", fiveHour: 0.54, sevenDay: 0.2, resetsAt: 1797000000 },
  };
}

test("overview beams: the first render replays none; 9 new animate 6 and all 9 count as drawn", (t) => {
  const data = collect(project(t));
  data.handoffs = Array.from({ length: 10 }, (_, i) => hand(i));
  const p = loadPage(render(data, { live: true }));
  assert.ok(p.document.querySelector("#v-overview svg.ring"), "the ring is drawn");
  assert.equal(beams(p).length, 0, "nothing replays on first load");

  data.handoffs = Array.from({ length: 19 }, (_, i) => hand(i));
  p.update(data);
  assert.deepEqual(beams(p).map((g) => g.textContent), ["L13", "L14", "L15", "L16", "L17", "L18"], "the newest 6, newest last");
  const feed = p.document.querySelector("#feed").textContent;
  assert.ok(feed.includes("L10") && feed.includes("L18"), "every handoff is in the feed");

  flush(p);
  assert.equal(beams(p).length, 0, "finished beams leave");
  // Aliased and task nodes are drawn; an unknown node is not. The 3 skipped above are not replayed.
  data.handoffs = [...data.handoffs, hand(19, { from: "verifier", to: "task:001", kind: "chief" }), hand(20, { from: "plan-checker", to: "task:999" }), hand(21, { from: "nobody", to: "reviewer" })];
  p.update(data);
  assert.deepEqual(beams(p).map((g) => g.textContent), ["L19", "L20"]);
  flush(p);
  p.update({ ...data, where: "changed" });
  assert.equal(beams(p).length, 0, "a payload with no new handoff draws none");
});

test("overview on the static page: the ring and its nodes, no beams", (t) => {
  const data = collect(project(t));
  data.handoffs = Array.from({ length: 5 }, (_, i) => hand(i));
  const p = loadPage(render(data));
  const ring = p.document.querySelector("#v-overview svg.ring");
  assert.ok(ring);
  assert.equal(beams(p).length, 0);
  const labels = ring.querySelectorAll("text").map((x) => x.textContent);
  assert.ok(labels.includes("D.R.A.C.O."), "the chief is shown as D.R.A.C.O.");
  assert.ok(labels.includes("IMPLEMENTER") && !labels.includes("CHIEF"));
  assert.ok(labels.includes("001") && labels.includes("002"), "the phase's tasks on the outer arc");

  data.run = runFixture();
  const q = loadPage(render(data));
  const l2 = q.document.querySelectorAll("#v-overview svg.ring text").map((x) => x.textContent);
  assert.ok(l2.includes("BUILDER"), "the implementer node is labelled from run.current.agent");
  assert.ok(q.document.querySelector("#sum").textContent.includes("001 · REVIEW r2"));
});

test("overview panels: Limits hidden without data; Waiting on you says so when empty", (t) => {
  const data = collect(project(t, { questions: [] }));
  data.run = null;
  data.projectBudget = null;
  let d = loadPage(render(data)).document;
  assert.equal(d.querySelector("#limits"), null, "no run and no project budget: no Limits panel");
  assert.equal(d.querySelector("#wait").textContent.trim().endsWith("Nothing needs you."), true);
  assert.ok(d.querySelector("#chain").textContent.includes("Add sum"), "the phase chain lists the tasks");
  assert.ok(d.querySelector("#nextstep"), "nothing runs: the next step is shown");
  assert.equal(d.querySelector("#agents"), null, "no run ever: no Agents panel");

  data.projectBudget = { budget: 1000000, spent: 250000 };
  d = loadPage(render(data)).document;
  assert.ok(d.querySelector("#limits").textContent.includes("250.0k / 1.00M"));

  data.run = runFixture();
  // Live: the page's clock is the real one, so the 5h window resets an hour from now.
  data.quota = { ...QUOTA, fiveHour: { used: 0.54, resetsAt: Math.floor(Date.now() / 1000) + 3600 } };
  data.runSessions = [{ key: "s1", role: "reviewer", task: "001", model: "opus", effort: "high", live: true, tools: [{ at: "x", tool: "Read", target: "src/a.js", ok: null }], startedAt: null, deadline: null, maxUsd: null }];
  d = loadPage(render(data, { live: true })).document;
  const lim = d.querySelector("#limits").textContent;
  assert.ok(lim.includes("441.0k / 2.00M") && lim.includes("54%"), "run budget in tokens and the 5-hour window");
  assert.equal(d.querySelector("#nextstep"), null, "a run is going: no next step");
  assert.ok(d.querySelector("#agents").textContent.includes("Read src/a.js"));
  assert.ok(d.querySelector("#pulse").textContent.includes("REVIEW"));
  assert.match(d.querySelector("#pulse").textContent, /Fix rounds\s*\d+ \/ 4(?!\d)/, "fix rounds of the escalation limit (default 4)");
  data.fixLimit = 6;
  assert.match(loadPage(render(data, { live: true })).document.querySelector("#pulse").textContent, /Fix rounds\s*\d+ \/ 6(?!\d)/);
  delete data.fixLimit;
  assert.doesNotMatch(loadPage(render(data, { live: true })).document.querySelector("#pulse").textContent, /Fix rounds\s*\d+ \//, "no limit known: the count alone");
});

test("overview Waiting on you: answer and decision post through the page's actions", async (t) => {
  const data = collect(project(t));
  data.run = { ...runFixture(), autoDecisions: [{ id: "D-001", task: "001", choice: "Keep both", state: "pending" }] };
  const p = loadPage(render(data, { live: true }));
  const w = p.document.querySelector("#v-overview #wait");
  assert.ok(w.textContent.includes("Which export format?") && w.textContent.includes("Keep both"));
  w.querySelector('[data-qa="Q-01"]').value = "CSV";
  w.querySelector('[data-qsend="Q-01"]').click();
  await new Promise((r) => setImmediate(r));
  w.querySelector('[data-dv="approve"]').click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches.map((f) => [f.url, f.body]), [["api/answer", { q: "Q-01", text: "CSV" }], ["api/decision", { id: "D-001", verdict: "approve" }]]);
});

// ---------------- Tasks and Approvals (Task 9) ----------------
/** Adds docs/plans/phase-<n>-<slug>.md with the given task rows (task, title, depends). */
function addPlan(root, n, rows, slug = `p${n}`) {
  fs.writeFileSync(
    path.join(root, "docs", "plans", `phase-${n}-${slug}.md`),
    `# Phase ${n}: P${n}\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n` +
      rows.map(([id, title, dep]) => `| ${id} | ${title} | ${dep} | high | builder/opus | reviewer/opus | acc ${id} | test ${id} |`).join("\n") + "\n",
  );
}

test("tasks: phase chips default to the current phase; a phase with no tasks says its plan is written when the phase is reached", (t) => {
  const root = project(t);
  addPlan(root, 2, []);
  const p = loadPage(render(collect(root)), { hash: "tasks" });
  const d = p.document;
  const V = () => d.querySelector("#v-tasks");
  assert.deepEqual(V().querySelectorAll("[data-ph]").map((c) => c.dataset.ph), ["1", "2"]);
  assert.equal(V().querySelector(".chip.on[data-ph]").dataset.ph, "1", "the current phase is chosen");
  assert.ok(V().querySelector('tr[data-tk="001"]') && V().querySelector('tr[data-tk="002"]'), "phase 1's tasks in the table");
  V().querySelector('[data-ph="2"]').click();
  assert.equal(V().querySelector(".chip.on[data-ph]").dataset.ph, "2");
  assert.equal(V().querySelector("tr[data-tk]"), null);
  assert.ok(V().textContent.includes("written when the phase is reached"), V().textContent);
});

test("tasks: selecting 002 then an update keeps 002, the filter and the phase selected", (t) => {
  const root = project(t);
  const p = loadPage(render(collect(root), { live: true }), { hash: "tasks" });
  const d = p.document;
  const V = () => d.querySelector("#v-tasks");
  assert.equal(V().querySelector("tr.sel").dataset.tk, "001", "the first task not done is shown first");
  V().querySelector('[data-f="todo"]').click();
  V().querySelector('tr[data-tk="002"]').click();
  assert.equal(V().querySelector("tr.sel").dataset.tk, "002");
  assert.ok(d.querySelector("#tdetail").textContent.includes("002"));
  setQuestions(root, ["| Q-03 | Other? | 001 |"]);
  p.update(collect(root));
  assert.equal(V().querySelector("tr.sel").dataset.tk, "002", "selection kept by task id");
  assert.equal(V().querySelector(".chip.on[data-f]").dataset.f, "todo", "filter kept");
  assert.ok(d.querySelector("#tdetail").textContent.includes("002"));
  // 001 is now blocked by Q-03: the todo filter leaves it out
  assert.equal(V().querySelector('tr[data-tk="001"]'), null);
  V().querySelector('[data-f="all"]').click();
  assert.ok(V().querySelector('tr[data-tk="001"]').textContent.includes("Q-03"), "blocked by shows the question");
});

test("tasks: table columns, dependency arcs, effort raise mark and the detail", (t) => {
  const root = project(t);
  addPlan(root, 1, [["T1", "One", "none"], ["T2", "Two", "T1"], ["T3", "Three <b>x</b>", "T1"]], "core");
  const data = collect(root);
  data.effortRaises = [{ task: "T2", from: null, to: "high", round: 2 }];
  data.run = { ...runFixture(), active: false, status: "done", current: null, tasks: [{ id: "T2", title: "Two", result: "merged", rounds: 2, fixes: [{ round: 1, why: "trailing newline dropped", model: "sonnet/medium", raised: false }, { round: 2, why: "still dropped", model: "sonnet/high", raised: true }] }] };
  data.ledger.byTask = { T2: { implement: 1000, review: 2000, fix: 500, orchestrator: 0, total: 3500, session: null } };
  data.ledger.records = 3;
  const d = loadPage(render(data), { hash: "tasks" }).document;
  const V = d.querySelector("#v-tasks");
  assert.deepEqual(V.querySelectorAll("table.t th").map((x) => x.textContent), ["TASK", "TITLE", "STATE", "RISK", "IMPLEMENTER", "REVIEWER", "DEPS", "ROUNDS", "TOKENS"]);
  const r2 = V.querySelector('tr[data-tk="T2"]').textContent;
  assert.ok(r2.includes("↑ high") && r2.includes("3.5k") && r2.includes("builder/opus") && r2.includes("T1"), r2);
  assert.equal(V.querySelectorAll("img,b").filter((x) => x.closest("table")).length, 0, "a title's markup is text");
  const paths = V.querySelectorAll("svg.dep path").map((x) => x.getAttribute("d"));
  assert.equal(paths.length, 2);
  assert.equal(paths.filter((x) => x.includes("Q")).length, 1, "the non-adjacent dependency T1→T3 is an arc");
  d.querySelector('tr[data-tk="T2"]').click();
  const det = d.querySelector("#tdetail").textContent;
  for (const s of ["acc T2", "test T2", "trailing newline dropped", "still dropped", "↑", "effort ↑ high", "1.0k", "2.0k", "/darkforge:next-task"]) assert.ok(det.includes(s), s + " in " + det);
});

test("approvals: answer posts {q, text}; reject posts {id, verdict, note}; decisions, log and backlog", async (t) => {
  const root = project(t);
  const data = collect(root);
  data.run = { ...runFixture(), autoDecisions: [{ id: "D-001", task: "001", choice: "Keep both", state: "pending" }, { id: "D-002", task: "002", choice: "Cap 500", state: "confirmed" }, { id: "D-003", task: "002", choice: "No lodash", state: "rejected" }] };
  const today = data.generatedAt.slice(0, 10);
  data.decisions = [{ id: "D-009", date: today, text: "Answer to Q-00: CSV only" }, { id: "D-008", date: "2020-01-01", text: "Use <b>IndexedDB</b>" }];
  data.backlog = ["Sanitise pasted HTML"];
  const p = loadPage(render(data, { live: true }), { hash: "approvals" });
  const A = p.document.querySelector("#v-approvals");
  assert.ok(A.querySelector('[data-key="ap:q:Q-01"]') && p.document.querySelector('#v-overview [data-key="ov:q:Q-01"]'), "the boxes are keyed per view");
  A.querySelector('[data-qa="Q-01"]').value = " CSV ";
  A.querySelector('[data-qsend="Q-01"]').click();
  await new Promise((r) => setImmediate(r));
  A.querySelector('[data-dn="D-001"]').value = "too slow";
  A.querySelector('[data-dv="reject"][data-d="D-001"]').click();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches.map((f) => [f.url, f.body]), [["api/answer", { q: "Q-01", text: "CSV" }], ["api/decision", { id: "D-001", verdict: "reject", note: "too slow" }]]);

  const rd = A.querySelector("#apdec");
  assert.ok(rd.textContent.includes("Cap 500") && rd.textContent.includes("No lodash") && !rd.textContent.includes("Keep both"), "run decisions after the fact");
  assert.equal(rd.querySelectorAll("[data-dv],textarea").length, 0, "settled decisions are read-only");
  assert.equal(A.querySelectorAll("[data-dv]").map((b) => b.dataset.d).filter((x) => x !== "D-001").length, 0, "approve/reject only on the pending D-001");
  assert.ok(A.querySelector("#aplog").textContent.includes("Use <b>IndexedDB</b>"));
  assert.ok(A.querySelector("#apback").textContent.includes("Sanitise pasted HTML"));
  assert.ok(A.textContent.includes("CSV only"), "answered today");
  assert.equal(A.querySelector(".todo"), null, "no placeholder");

  data.run = null;
  data.decisions = [];
  data.backlog = [];
  const B = loadPage(render(data), { hash: "approvals" }).document.querySelector("#v-approvals");
  assert.equal(B.querySelector("#apdec"), null, "no run: no run decisions panel");
  assert.ok(B.querySelector("#aplog").textContent.includes("No decisions recorded."));
  assert.ok(B.querySelector("#apback").textContent.includes("Backlog is empty."));
});

test("overview: a task in run.skipped ({task, reason, q}) shows as skipped on the ring and in the chain", (t) => {
  const data = collect(project(t));
  data.run = { ...runFixture(), active: false, status: "done", current: null, skipped: [{ task: "002", reason: "needs Q-01", q: "Q-01" }] };
  const d = loadPage(render(data)).document;
  const row = d.querySelector('#chain [data-key="t:002"]');
  assert.ok(row.textContent.includes("SKIPPED"), row.textContent);
  assert.ok(row.querySelector(".led.amb"), "amber like a blocked task");
  assert.ok(!d.querySelector('#chain [data-key="t:001"]').textContent.includes("SKIPPED"));
  const arc = d.querySelectorAll("#v-overview svg.ring text").find((x) => x.textContent === "002").previousElementSibling;
  assert.equal(arc.getAttribute("stroke"), "var(--amb)", "the outer arc of a skipped task is amber");
});

// ---------------- Sessions and Tokens (Task 10) ----------------
/** An ISO time `min` minutes before the data's generatedAt (the static page's now). */
const ago = (data, min) => new Date(Date.parse(data.generatedAt) - min * 60000).toISOString();
const sess = (key, o = {}) => ({
  key, task: "001", step: "implement", round: 0, role: "implementer", agent: "builder", model: "sonnet", effort: "medium",
  startedAt: null, deadline: null, maxUsd: 2, endedAt: null, exit: "report", live: false, tools: [],
  usage: { input: 1000, output: 200, cacheRead: 5000, cacheWrite: 300 }, usd: 0.12, ...o,
});
const tool = (at, n, ok = true) => ({ at, tool: "Read", target: `src/f${n}.js`, ok });

test("sessions: list, card, transcript and the 60-minute timeline with gate marks and arrows", (t) => {
  const data = collect(project(t));
  data.run = runFixture();
  const s3 = sess("k3", { role: "reviewer", step: "review", round: 1, model: "opus", effort: "high", live: true, exit: null, startedAt: ago(data, 5), deadline: ago(data, -25), usd: 0.31, tools: [tool(ago(data, 4), 1), tool(ago(data, 3), 2, false)] });
  const s2 = sess("k2", { exit: "timeout", startedAt: ago(data, 20), endedAt: ago(data, 10), tools: [tool(ago(data, 19), 10)] });
  const s1 = sess("k1", { exit: "crashed", startedAt: ago(data, 50), endedAt: ago(data, 40) });
  data.runSessions = [s3, s2, s1];
  data.handoffs = [hand(1, { at: ago(data, 9), from: "gate", to: "reviewer", kind: "gate", label: "PASS" }), hand(2, { at: ago(data, 8), from: "reviewer", to: "implementer", kind: "fix", label: "2 findings" })];
  const p = loadPage(render(data, { live: true }), { hash: "sessions" });
  const d = p.document;
  const V = () => d.querySelector("#v-sessions");
  assert.ok(!V().querySelector(".todo"), "no placeholder");
  assert.deepEqual(V().querySelectorAll("[data-sk]").map((r) => r.dataset.sk), ["k3", "k2", "k1"], "newest first");
  assert.equal(V().querySelector("[data-sk].sel").dataset.sk, "k3", "the live session is selected first");
  const list = d.querySelector("#slist").textContent;
  for (const s of ["LIVE", "TIMEOUT", "CRASHED", "REVIEW r1", "opus/high", "10m"]) assert.ok(list.includes(s), s + " in " + list);
  const card = d.querySelector("#scard").textContent;
  for (const s of ["opus/high", "$2.00", "$0.31", "1.0k", "200", "5.0k", "300", "LIVE"]) assert.ok(card.includes(s), s + " in " + card);
  const tx = d.querySelector("#stx");
  assert.ok(tx.textContent.includes("src/f1.js") && tx.textContent.includes("src/f2.js"));
  assert.ok(tx.querySelector(".red"), "a failed call is marked");

  // the timeline: a lane per role, a bar per session, a gate mark, an arrow for the reviewer → implementer handoff
  const tl = d.querySelector("#v-sessions svg.tl");
  assert.ok(tl);
  const lanes = tl.querySelectorAll("text[data-lane]").map((x) => x.textContent);
  assert.deepEqual(lanes.sort(), ["IMPLEMENTER", "REVIEWER"]);
  assert.equal(tl.querySelectorAll("[data-m=bar]").length, 3);
  assert.equal(tl.querySelectorAll("[data-m=gate]").length, 1);
  assert.equal(tl.querySelectorAll("[data-m=arrow]").length, 1);

  // pick k2; a new session arrives and k2 gets a line: the selection stays, old lines stay, the new one is appended
  d.querySelector('[data-sk="k2"]').click();
  assert.equal(V().querySelector("[data-sk].sel").dataset.sk, "k2");
  assert.ok(d.querySelector("#scard").textContent.includes("TIMEOUT"));
  const line0 = d.querySelector("#stx [data-key]");
  assert.ok(line0.textContent.includes("src/f10.js"));
  const box = d.querySelector("#stx");
  box.scrollHeight = 1000; box.clientHeight = 200; box.scrollTop = 100;
  s2.tools = [...s2.tools, tool(ago(data, 12), 11)];
  data.runSessions = [sess("k4", { live: false, startedAt: ago(data, 2) }), s3, s2, s1];
  p.update(data);
  assert.equal(V().querySelector("[data-sk].sel").dataset.sk, "k2", "selection kept by key");
  assert.ok(d.querySelector("#stx [data-key]") === line0, "the first line is the same node");
  assert.ok(d.querySelector("#stx").textContent.includes("src/f11.js"), "the new line is appended");
  assert.equal(box.scrollTop, 100, "not at the bottom: scroll kept");
  box.scrollTop = 800;
  s2.tools = [...s2.tools, tool(ago(data, 11), 12)];
  p.update(data);
  assert.equal(box.scrollTop, 1000, "at the bottom: the transcript follows");
});

test("sessions: a legacy list (keys legacy-n) renders without the unknown card fields", (t) => {
  const data = collect(project(t));
  data.run = { ...runFixture(), active: false, status: "done", current: null };
  const legacy = (n, min) => ({ key: "legacy-" + n, task: "00" + n, step: "review", round: null, role: "reviewer", agent: null, model: null, effort: null, startedAt: ago(data, min), deadline: null, maxUsd: null, endedAt: ago(data, min - 3), exit: null, live: false, tools: [tool(ago(data, min - 1), n)], usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, usd: null });
  data.runSessions = [legacy(2, 10), legacy(1, 30)];
  const d = loadPage(render(data), { hash: "sessions" }).document;
  const V = d.querySelector("#v-sessions");
  assert.deepEqual(V.querySelectorAll("[data-sk]").map((r) => r.dataset.sk), ["legacy-2", "legacy-1"]);
  const card = d.querySelector("#scard").textContent;
  for (const s of ["Deadline", "Dollar cap", "Model / effort"]) assert.ok(!card.includes(s), s + " is not shown for a legacy session");
  assert.ok(card.includes("Started"), "known fields are shown");
  assert.ok(d.querySelector("#stx").textContent.includes("src/f2.js"));
  assert.doesNotMatch(V.textContent, /null|undefined|NaN|\$0\.00/);
});

test("sessions: manual mode (no run) shows the ledger's sessions", (t) => {
  const data = collect(project(t));
  data.run = null;
  data.runSessions = [];
  data.ledger.sessions = [{ id: "abcd1234", tasks: ["001", "002"] }, { id: "ef567890", tasks: ["003"] }];
  let V = loadPage(render(data), { hash: "sessions" }).document.querySelector("#v-sessions");
  for (const s of ["abcd1234", "ef567890", "002", "ran more than one task"]) assert.ok(V.textContent.includes(s), s);
  assert.ok(!V.querySelector("svg.tl"), "no timeline without a run");
  data.ledger.sessions = [];
  V = loadPage(render(data), { hash: "sessions" }).document.querySelector("#v-sessions");
  assert.ok(V.textContent.includes("No session ids in the ledger yet"));
});

test("sessions: with run sessions, the ledger's sessions stay on the tab beside the timeline", (t) => {
  const data = collect(project(t));
  data.run = runFixture();
  data.runSessions = [sess("k1", { live: false, startedAt: ago(data, 20), endedAt: ago(data, 10) })];
  data.ledger.sessions = [{ id: "abcd1234", tasks: ["001", "002"] }, { id: "ef567890", tasks: ["003"] }];
  const d = loadPage(render(data), { hash: "sessions" }).document;
  const V = d.querySelector("#v-sessions");
  assert.ok(V.querySelector("svg.tl"), "the timeline is shown");
  assert.ok(d.querySelector("#slist") && d.querySelector("#scard"), "the run's list and card are shown");
  const led = d.querySelector("#sledger");
  assert.ok(led, "the ledger panel is shown with a run");
  for (const s of ["abcd1234", "ef567890", "002", "ran more than one task"]) assert.ok(led.textContent.includes(s), s);
  // the timeline and the ledger panel share the bottom row without overlapping
  const box = (id) => { const st = d.querySelector("#" + id).getAttribute("style"); const n = (k) => Number(st.match(new RegExp(k + ":(-?[\\d.]+)px"))[1]); return { x: n("left"), y: n("top"), w: n("width"), h: n("height") }; };
  const tl = box("stl"), lg = box("sledger");
  assert.ok(tl.x + tl.w <= lg.x, "timeline left of the ledger panel");
  assert.ok(lg.x + lg.w <= 1408 && lg.y + lg.h <= 872, "inside the stage");
});

function tokenData(t) {
  const data = collect(project(t));
  const at = (m) => ago(data, m);
  data.ledger = {
    ...data.ledger, records: 3, total: 9000, cacheRead: 6000, kinds: { orchestrator: 1000, subagent: 8000 },
    byTask: { "001": { implement: 6000, review: 2000, fix: 0, orchestrator: 1000, total: 9000, session: null } },
    byModel: { "mystery-1": 5000, sonnet: 4000 },
    byTaskKind: { "001": { input: 2000, output: 500, cacheRead: 6000, cacheWrite: 500 } },
    timeline: { "001": [{ at: at(30), phase: "implement", model: "sonnet", total: 4000 }, { at: at(10), phase: "review", model: "mystery-1", total: 5000 }] },
  };
  data.cost = {
    asOf: "2026-12-01", total: 0.05,
    byTask: { "001": { usd: 0.05, unpricedTokens: 5000 } },
    byModel: { "mystery-1": { usd: 0, unpricedTokens: 5000 }, sonnet: { usd: 0.05, unpricedTokens: 0 } },
    byKind: { orchestrator: { usd: 0.01, unpricedTokens: 0 }, subagent: { usd: 0.04, unpricedTokens: 5000 } },
    byTokenKind: { input: 0.01, output: 0.02, cacheWrite: 0.01, cacheRead: 0.01 },
    unpriced: { records: 1, tokens: 5000, models: ["mystery-1"] }, assumed1h: 1, haiku55: true, overridden: ["opus-5-5"], warnings: ['price override "zz" ignored: not a model id'],
  };
  return data;
}

test("tokens: totals, by task with four kinds, by model, by kind; unpriced tokens show the marker and the note, never $0", (t) => {
  const data = tokenData(t);
  data.run = null;
  const d = loadPage(render(data), { hash: "tokens" }).document;
  const V = d.querySelector("#v-tokens");
  assert.ok(!V.querySelector(".todo"), "no placeholder");
  const tot = d.querySelector("#ktot").textContent;
  for (const s of ["9.0k", "$0.05+?", "71%"]) assert.ok(tot.includes(s), s + " in " + tot);
  const bt = d.querySelector("#kbt").textContent;
  for (const s of ["001", "9.0k", "$0.05+?", "2.0k", "500", "6.0k"]) assert.ok(bt.includes(s), s + " in " + bt);
  const bm = d.querySelector('#kbm [data-key="m:mystery-1"]').textContent;
  assert.ok(bm.includes("?") && !bm.includes("$0"), "an unpriced model shows the marker, not $0: " + bm);
  const bk = d.querySelector("#kbk").textContent;
  for (const s of ["orchestrator", "subagents", "cache read", "input", "output", "cache write"]) assert.ok(bk.includes(s), s);
  const notes = d.querySelector("#knote").textContent;
  for (const s of ["2026-12-01", "1 record unpriced", "mystery-1", "1-hour", "Haiku 5.5", "opus-5-5", 'price override "zz"']) assert.ok(notes.includes(s), s + " in " + notes);
  assert.ok(d.querySelector("#kts svg"), "tokens over time");
  assert.ok(!d.querySelector("#kwin"), "no run: no usage windows");
});

test("tokens: usage windows hidden without a quota reading; run and project budget totals", (t) => {
  const data = tokenData(t);
  data.run = runFixture();
  data.quota = null;
  data.projectBudget = { budget: 36000, spent: 9000 };
  let d = loadPage(render(data), { hash: "tokens" }).document;
  assert.ok(!d.querySelector("#kwin"));
  const tot = d.querySelector("#ktot").textContent;
  assert.ok(tot.includes("441.0k") && tot.includes("2.00M") && tot.includes("25%"), tot);
  data.quota = QUOTA;
  data.generatedAt = "2026-12-12T02:00:00Z";
  d = loadPage(render(data), { hash: "tokens" }).document;
  const w = d.querySelector("#kwin").textContent;
  assert.ok(w.includes("54%") && w.includes("20%"), w);
  data.ledger = { ...data.ledger, records: 0, total: 0 };
  d = loadPage(render(data), { hash: "tokens" }).document;
  assert.ok(d.querySelector("#v-tokens").textContent.includes("No tokens recorded yet."));
});

/** A project plan of three phases: 1 reviewed, 2 the current one, 3 blocked by Q-07. */
function planData(t, approval = "valid") {
  const data = collect(project(t));
  data.phases = [
    { n: 1, status: "done", reviewed: true, review: "done", tasks: [{ id: "001", status: "done" }, { id: "002", status: "done" }] },
    { n: 2, status: "active", reviewed: false, review: "none", tasks: [{ id: "003", status: "done" }, { id: "004", status: "todo" }] },
  ];
  data.current = 2;
  data.run = null;
  data.projectPlan = {
    roadmap: [
      { n: 1, name: "Core", scope: ["R1", "R2"], depends: [], blockedBy: [], estimate: 150000 },
      { n: 2, name: "Sync" + EVIL, scope: ["R3"], depends: [1], blockedBy: [], estimate: null },
      { n: 3, name: "Export", scope: ["R4"], depends: [2], blockedBy: ["Q-07"], estimate: 90000 },
    ],
    approval, approvedAt: "2026-12-08T08:00:00.000Z",
    chiefLog: ["# Chief log", "", "## Phase 1", "", "- GO phase 1: spec approved", "- PASS phase 1 end: review approved", "## Phase 2", "", "- GO phase 2 " + EVIL],
  };
  data.projectBudget = { budget: 12000000, spent: 3960000 };
  return data;
}
const projBtn = (d) => d.querySelector('[data-act="run-project"]');

test("project: no plan shows the plan-project note and hides the button", (t) => {
  const data = collect(project(t));
  assert.equal(data.projectPlan, null);
  for (const live of [false, true]) {
    const d = loadPage(render(data, { live }), { hash: "project" }).document;
    const V = d.querySelector("#v-project");
    assert.ok(!V.querySelector(".todo"), "no placeholder");
    assert.ok(V.textContent.includes("/darkforge:plan-project"), V.textContent);
    assert.ok(V.textContent.includes("D.R.A.C.O."));
    assert.equal(V.querySelector("svg.ring"), null, "no ring without a plan");
    if (live) assert.equal(projBtn(d).hidden, true);
    else assert.equal(projBtn(d), null);
  }
});

test("project: a changed approval hides the button and says changed since approval", (t) => {
  const d = loadPage(render(planData(t, "changed"), { live: true }), { hash: "project" }).document;
  assert.equal(projBtn(d).hidden, true);
  assert.ok(d.querySelector("#pspec").textContent.includes("changed since approval"));
  assert.ok(d.querySelector("#pspec").textContent.includes("/darkforge:plan-project"));
  assert.equal(d.querySelectorAll('#v-project [data-act="run-project"]').length, 0, "no run button in the run panel");
  const none = loadPage(render(planData(t, "none"), { live: true }), { hash: "project" }).document;
  assert.equal(projBtn(none).hidden, true);
  assert.ok(none.querySelector("#pspec").textContent.includes("not approved"));
});

test("project: a valid approval shows the button in the live page only; it posts run-project with the gear's budget", async (t) => {
  const data = planData(t);
  assert.equal(projBtn(loadPage(render(data), { hash: "project" }).document), null, "nothing to press in the snapshot");
  const p = loadPage(render(data, { live: true }), { hash: "project" });
  const d = p.document;
  assert.equal(projBtn(d).hidden, false, "shown: approved, no run, no restart pending");
  d.querySelector("#runBudget").value = "800000";
  d.querySelector("#runPush").checked = true;
  projBtn(d).click();
  assert.equal(projBtn(d).disabled, true, "disabled while in flight");
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(p.fetches.map((f) => [f.url, f.body]), [["api/run-project", { budget: 800000, allowPush: true }]]);
  assert.equal(projBtn(d).disabled, false);

  // The run panel has its own button; a refusal shows the server's message.
  p.window.fetch = (url, init) => {
    p.fetches.push({ url, init, body: JSON.parse(init.body) });
    return Promise.resolve({ ok: false, status: 409, json: async () => ({ ok: false, message: "the approved spec changed; approve it again" }) });
  };
  d.querySelector('#prun [data-act="run-project"]').click();
  await new Promise((r) => setImmediate(r));
  assert.equal(p.fetches.at(-1).url, "api/run-project");
  assert.equal(d.querySelector("#toast").textContent, "the approved spec changed; approve it again");
  assert.ok(d.querySelector("#toast").classList.contains("bad"));

  // A run going, or a crashed run waiting to restart, hides it again.
  p.update({ ...data, run: { ...runFixture(), mode: "project" } });
  assert.equal(projBtn(d).hidden, true, "hidden while a run is active");
  assert.equal(d.querySelectorAll('#v-project [data-act="run-project"]').length, 0);
  p.update({ ...data, run: { ...runFixture(), active: false, status: "crashed", restartPending: true } });
  assert.equal(projBtn(d).hidden, true, "hidden while a restart is pending");
  p.update({ ...data, run: { ...runFixture(), active: false, status: "done" } });
  assert.equal(projBtn(d).hidden, false, "an ended run does not hide it");
});

test("project: title, ring with one node per phase, roadmap, D.R.A.C.O. log, run panel; project text stays text", (t) => {
  const data = planData(t);
  data.run = { ...runFixture(), mode: "project", status: "waiting", waitUntil: "2026-12-10T12:00:00.000Z", elapsedMs: 3 * 3600e3 + 12 * 6e4 };
  const p = loadPage(render(data, { live: true }), { hash: "project" });
  const d = p.document, V = d.querySelector("#v-project");
  assert.equal(V.querySelectorAll("img").length, 0, "no element from project text");
  assert.ok(V.querySelector(".greet").textContent.includes("D.R.A.C.O.") && V.querySelector(".greet").textContent.includes("Delegating Run Authority & Chief Orchestrator"));
  const svg = V.querySelector("svg.ring");
  assert.ok(svg, "the ring is drawn in the section");
  const ringText = svg.textContent;
  for (const s of ["D.R.A.C.O.", "1/3", "PHASE 1", "PHASE 2", "PHASE 3", "GO phase 2"]) assert.ok(ringText.includes(s), s + " in " + ringText);
  const strokes = svg.querySelectorAll("rect").map((r) => r.getAttribute("stroke"));
  assert.equal(strokes.length, 3, "one rim node per roadmap phase");
  assert.equal(strokes[2], "var(--amb)", "phase 3, blocked by Q-07, is amber");
  const sub = svg.querySelectorAll("text").map((x) => x.textContent);
  assert.ok(sub.includes("reviewed") && sub.includes("pending") === false && sub.some((s) => /waiting/.test(s)) && sub.includes("blocked"), sub.join("|"));

  const rm = d.querySelector("#prm").textContent;
  for (const s of ["Phase 1", "Core", "R1, R2", "Sync</script><img", "depends on 2", "Q-07", "150.0k", "1 / 3 REVIEWED"]) assert.ok(rm.includes(s), s + " in " + rm);
  const log = d.querySelector("#pcl").textContent;
  assert.ok(log.includes("PASS phase 1 end") && log.includes("GO phase 2 </script><img"), log);
  const run = d.querySelector("#prun").textContent;
  for (const s of ["1 / 3", "3 / 4", "3h 12m", "33%", "WAITING UNTIL"]) assert.ok(run.includes(s), s + " in " + run);
  assert.ok(d.querySelector("#pwhere"), "where we are · next");
  assert.ok(d.querySelector("#pspec").textContent.includes("approved · spec matches"));

  // An update repaints the ring in place: phase 2 reviewed, the run gone.
  data.phases[1] = { ...data.phases[1], status: "done", reviewed: true, review: "done", tasks: [{ id: "003", status: "done" }, { id: "004", status: "done" }] };
  data.run = null;
  p.update(data);
  assert.equal(V.querySelector("svg.ring"), svg, "same ring");
  assert.ok(svg.textContent.includes("2/3"), svg.textContent);
});

// ---------------- Parity with the old dashboard (Task 12, spec §6) ----------------
/** The hud-full scenario; `edit(run)` rewrites run.json first, `extra` lines go to the end of the run's event log. */
function hudFull(t, edit, extra = []) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df hud full "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "notes-app", ownerLanguage: "en" } } });
  scenario(root, "hud-full");
  const runFile = path.join(root, ".darkforge", "run.json");
  if (edit) fs.writeFileSync(runFile, JSON.stringify(edit(JSON.parse(fs.readFileSync(runFile, "utf8")))));
  for (const e of extra) fs.appendFileSync(path.join(root, ".darkforge", "runs", "r1.jsonl"), JSON.stringify(e) + "\n");
  return root;
}
const txt = (d, sel) => {
  const el = d.querySelector(sel);
  assert.ok(el, sel + " is on the page");
  return el.textContent;
};
const has = (d, sel, ...samples) => {
  const s = txt(d, sel);
  for (const x of samples) assert.ok(s.includes(x), `${JSON.stringify(x)} in ${sel}: ${s}`);
};

test("parity: every item of the old dashboard renders from the hud-full scenario (spec §6)", (t) => {
  const root = hudFull(t);
  const data = collect(root);
  const stat = loadPage(render(data)).document;
  const p = loadPage(render(data, { live: true }));
  const d = p.document;

  // Project name, phase picker
  has(d, "#proj", "notes-app");
  assert.ok(d.querySelector('#v-tasks [data-ph="3"]'), "phase chip on Tasks");
  // Live / snapshot label, last update
  has(stat, "#cst", "SNAPSHOT");
  has(stat, "#footR", "READ-ONLY SNAPSHOT");
  has(d, "#cst", "LIVE");
  has(d, "#footR", "UPDATED");
  // Run controls and the gear
  assert.deepEqual(d.querySelectorAll("#ctl [data-act]").map((b) => b.dataset.act), ["run-next", "run-phase", "run-project", "stop"]);
  assert.ok(d.querySelector("#runBudget") && d.querySelector("#runPush"));
  // Phase rail: the ring's outer arc, the phase chain with the phase review, the Tasks phase chips
  const arc = d.querySelectorAll("#v-overview svg.ring text").map((x) => x.textContent);
  for (const id of ["T31", "T32", "T33", "T34"]) assert.ok(arc.includes(id), id + " on the outer arc");
  has(d, "#chain", "T31", "MERGED", "T32", "REVIEW r2", "phase review");
  // Running task pipeline: steps, fix why, activity line
  has(d, "#pulse", "IMPLEMENT", "GATE", "DECIDE", "REVIEW r2", "FIX ×1", "FINISH");
  has(d, "#tdetail", "T32", "same-line edits drop the second writer", "conflict marker kept in output");
  has(d, "#feed", "PASS", "2 findings", "Grep");
  // Next-task command to copy (Tasks detail; the Overview Next step is checked once the run ended)
  has(d, "#tdetail", "/darkforge:next-task");
  // Waiting on you: Q-NN and D-NN, on the Overview and on Approvals
  has(d, "#v-overview #wait", "Q-01", "D-007", "Last writer wins per paragraph");
  has(d, "#v-approvals", "Q-01", "D-007", "Keep both on a same-line conflict");
  // Next step: where we are and next, on the Project tab
  has(d, "#pwhere", "T31 merged", "T33 Stop reasons once T32 is merged.");
  // Tokens & cost: totals, by model, by kind, cost kinds, the ledger note
  has(d, "#ktot", "720.0k");
  has(d, "#kbm", "claude-opus-5-5", "claude-sonnet-5-5");
  has(d, "#kbk", "subagents", "cache read");
  has(d, "#knote", "Best effort, not a bill.");
  // All tasks table with filters
  assert.deepEqual(d.querySelectorAll("#v-tasks tr[data-tk]").map((r) => r.dataset.tk), ["T31", "T32", "T33", "T34"]);
  assert.ok(d.querySelectorAll("#v-tasks [data-f]").length >= 3, "filter chips");
  // Sessions
  assert.deepEqual(d.querySelectorAll("#v-sessions [data-sk]").map((r) => r.dataset.sk), ["k5", "k4", "k3", "k2", "k1"]);
  has(d, "#scard", "claude-opus-5-5/high");
  // Decisions and backlog
  has(d, "#aplog", "Use SSE for live updates");
  has(d, "#apback", "Export notes to PDF");
  // Drawer details: the task (acceptance, tests), the phase review command, the roadmap
  has(d, "#tdetail", "works", "tests");
  has(d, "#v-tasks", "/darkforge:phase-review");
  has(d, "#prm", "Phase 3", "R3", "depends on 2");
  // Footer: plugin version, generated at
  has(d, "#footL", "PLUGIN", "GENERATED", data.generatedAt.slice(0, 10));
  // Quota with reset time: Overview Limits, Tokens usage windows
  has(d, "#limits", "54%", "resets");
  has(d, "#kwin", "54%", "20%");
  // Skipped tasks: a state chip on Tasks and the row's state
  assert.ok(d.querySelector('#v-tasks [data-f="skipped"]'), "skipped filter chip");
  has(d, '#v-tasks tr[data-tk="T34"]', "SKIPPED", "Q-01");
  // Failure banner
  p.fail("collect failed: boom");
  has(d, "#fail", "collect failed: boom");

  // Markup in project text stays text on every tab (Review Focus 3)
  for (const page of [stat, d]) {
    assert.equal(page.querySelectorAll("img").length, 0, "no element from project text");
    has(page, '#v-tasks tr[data-tk="T34"]', "Export " + MARKUP);
    has(page, "#v-approvals", "Keep " + MARKUP + " in exports?");
    has(page, "#prm", "Run engine " + MARKUP);
    has(page, "#pcl", "NOTE phase 3: " + MARKUP);
    has(page, "#stx", `src/${MARKUP}.ts`);
  }
});

test("parity: stalled run, waiting until, run result and a follow-up package", (t) => {
  // Stalled: the top bar warns
  const stalled = collect(hudFull(t));
  stalled.run.stalled = true;
  has(loadPage(render(stalled)).document, "#runid", "STALLED");
  // Waiting until: the top bar and the Project run panel
  const at = new Date(Date.now() + 90 * 60000).toISOString();
  const w = loadPage(render(collect(hudFull(t, (r) => ({ ...r, status: "waiting", waitUntil: at }))))).document;
  has(w, "#runid", "WAITING UNTIL");
  has(w, "#prun", "WAITING UNTIL");
  // Run result: an ended run shows its status, reason and summary in Waiting on you, and the Next step comes back
  const ended = (status) => hudFull(t, (r) => ({ ...r, status, reason: "stopped by the owner", endedAt: new Date().toISOString(), current: null }));
  let d = loadPage(render(collect(ended("stopped")))).document;
  has(d, "#v-overview #wait", "STOPPED", "r1", "stopped by the owner", "Stopped by the owner after T32.");
  has(d, "#nextstep", "/clear", "/darkforge:next-task", "T33 Stop reasons once T32 is merged.");
  d = loadPage(render(collect(ended("done")))).document;
  has(d, "#v-overview #wait", "DONE", "Stopped by the owner after T32.");
  // A follow-up package being written: Waiting on you says for which decision
  const pkg = { at: new Date().toISOString(), task: null, step: "package", role: "package-writer", kind: "tool", tool: "Write", target: "docs/tasks/012-x.md", ok: null, firstLine: null };
  d = loadPage(render(collect(hudFull(t, (r) => ({ ...r, current: null }), [pkg])))).document;
  has(d, "#v-overview #wait", "D-006");
});

test("usage windows: the reading's time and project, each window's reset, and a window past its reset shows no old number", (t) => {
  const data = tokenData(t);
  data.run = null;
  data.generatedAt = "2026-12-12T02:00:00Z";
  data.quota = QUOTA;
  let d = loadPage(render(data), { hash: "tokens" }).document;
  let w = d.querySelector("#kwin").textContent;
  assert.ok(w.includes("54%") && w.includes("20%"), "no run in this project: the account's reading still shows: " + w);
  assert.ok(w.includes("updated") && w.includes("darkguide"), w);
  assert.equal((w.match(/resets/g) ?? []).length, 2, "both windows say when they reset: " + w);
  d = loadPage(render(data)).document;
  assert.ok(d.querySelector("#limits").textContent.includes("54%"), "Overview Limits shows it too");

  data.generatedAt = "2026-12-12T07:10:00Z";
  d = loadPage(render(data), { hash: "tokens" }).document;
  w = d.querySelector("#kwin").textContent;
  assert.ok(!w.includes("54%"), "the 5h window has reset: its old number is gone: " + w);
  assert.ok(w.includes("waiting for a new reading"), w);
  assert.ok(w.includes("20%"), "the 7d window has not reset yet: " + w);
  const lim = loadPage(render(data)).document.querySelector("#limits").textContent;
  assert.ok(!lim.includes("54%") && lim.includes("20%"), lim);
});
