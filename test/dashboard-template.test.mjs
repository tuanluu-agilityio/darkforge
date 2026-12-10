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
  assert.equal(live.document.querySelector('[data-act="run-project"]').hidden, true, "the project button stays hidden until Task 11");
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
  for (const v of ["tasks", "sessions", "tokens", "project"]) {
    assert.ok(d.querySelector("#v-" + v).textContent.includes("—"), `${v} shows a dash until its task fills it`);
  }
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
  const box = d.querySelector('[data-qa="Q-01"]');
  assert.ok(box, "Q-01 has an answer box");
  box.value = "half an answ";
  box.focus();
  const card = box.closest("[data-key]");

  // A new question arrives before Q-01, Q-01's text changes and the run starts.
  setQuestions(root, ["| Q-00 | New one? | 001 |", "| Q-01 | Which export format, now? | 003 |"]);
  p.update(collect(root));
  assert.equal(d.querySelector('[data-qa="Q-01"]'), box, "the same box");
  assert.equal(box.closest("[data-key]"), card, "the same keyed card");
  assert.equal(box.value, "half an answ", "typed text kept");
  assert.equal(d.activeElement, box, "focus kept");
  assert.ok(card.textContent.includes("Which export format, now?"), "the card's text is repainted");
  assert.ok(d.querySelector('[data-qa="Q-00"]'), "the new card is added");

  // The question before it is answered and leaves; an unchanged payload is not re-rendered.
  setQuestions(root, ["| Q-01 | Which export format, now? | 003 |"]);
  const data = collect(root);
  p.update(data);
  p.update(data);
  assert.equal(d.querySelector('[data-qa="Q-00"]'), null);
  assert.equal(d.querySelector('[data-qa="Q-01"]'), box);
  assert.equal(d.activeElement, box);
  assert.equal(box.value, "half an answ");
  assert.equal(d.querySelectorAll("[data-key]").length, 1);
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

test("below 1100px the stage stacks in one column", (t) => {
  const html = render(collect(project(t)));
  assert.ok(loadPage(html, { width: 1000 }).document.querySelector("#st").classList.contains("stack"));
  assert.equal(loadPage(html, { width: 1440 }).document.querySelector("#st").classList.contains("stack"), false);
  assert.match(CSS(), /\.stack \.view \.pn\{[^}]*position:\s*relative\s*!important/);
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
