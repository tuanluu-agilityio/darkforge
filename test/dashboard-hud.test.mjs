import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import { effortRaisesFrom, handoffsFrom, projectBudget, projectPlanInfo, runSessionsFrom } from "../scripts/lib/dashboard-hud.mjs";
import "./helpers/isolated-home.mjs";

const NOW = new Date("2026-12-10T10:00:00Z");
const at = (n) => new Date(Date.UTC(2026, 11, 10, 9, 0, n)).toISOString();

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df hud "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "hud" } } });
  return root;
}
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};

const start = (key, n, extra = {}) => ({ at: at(n), kind: "session-start", sessionKey: key, task: "T1", step: "implement", round: 0, role: "builder", agent: "builder", model: "sonnet", effort: "high", startedAt: at(n), deadline: at(n + 600), maxUsd: 5, ...extra });
const end = (key, n, exit) => ({ at: at(n), kind: "session-end", sessionKey: key, endedAt: at(n), exit });
const tool = (key, n, name = "Read", target = "a.txt") => ({ at: at(n), kind: "tool", sessionKey: key, task: "T1", step: "implement", role: "builder", tool: name, target });
const result = (key, n, ok = true) => ({ at: at(n), kind: "result", sessionKey: key, task: "T1", step: "implement", role: "builder", ok });

test("runSessionsFrom: three sessions, exits, live only without session-end", () => {
  const ev = [start("a", 1), tool("a", 2), result("a", 3), end("a", 4, "report"), start("b", 5, { step: "review", role: "reviewer" }), end("b", 6, "timeout"), start("c", 7), tool("c", 8)];
  const s = runSessionsFrom(ev, [], NOW, { active: true });
  assert.deepEqual(s.map((x) => x.key), ["c", "b", "a"]);
  assert.deepEqual(s.map((x) => x.exit), [null, "timeout", "report"]);
  assert.deepEqual(s.map((x) => x.live), [true, false, false]);
  assert.equal(s[2].model, "sonnet");
  assert.equal(s[2].effort, "high");
  assert.equal(s[2].maxUsd, 5);
  assert.deepEqual(s[2].tools, [{ at: at(2), tool: "Read", target: "a.txt", ok: true }]);
  assert.equal(s[0].tools[0].ok, null);
  assert.equal(s[2].endedAt, at(4));
});

test("runSessionsFrom: a session without session-end of an inactive run is stopped, not live", () => {
  const s = runSessionsFrom([start("a", 1), tool("a", 2)], [], NOW, { active: false });
  assert.equal(s[0].live, false);
  assert.equal(s[0].exit, "stopped");
  const live = runSessionsFrom([start("a", 1), tool("a", 2)], [], NOW, { active: true });
  assert.equal(live[0].live, true);
  assert.equal(live[0].exit, null);
});

test("runSessionsFrom: caps tools at 200 (newest kept) and sessions at 50", () => {
  const ev = [start("a", 1)];
  for (let i = 0; i < 300; i++) ev.push(tool("a", 2, "Read", `f${i}`));
  ev.push(end("a", 3, "report"));
  assert.equal(runSessionsFrom(ev, [], NOW)[0].tools.length, 200);
  assert.equal(runSessionsFrom(ev, [], NOW)[0].tools.at(-1).target, "f299");
  const many = [];
  for (let i = 0; i < 80; i++) many.push(start(`k${i}`, 1), end(`k${i}`, 2, "report"));
  const s = runSessionsFrom(many, [], NOW);
  assert.equal(s.length, 50);
  assert.equal(s[0].key, "k79");
});

test("runSessionsFrom: usage and cost from the status line, else from the ledger", () => {
  const init0 = { at: at(2), kind: "init", sessionKey: "a", sessionId: "sid", model: "claude-sonnet-5-5" };
  const status = { at: at(4), kind: "status", sessionKey: "a", sessionId: "sid", usage: { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 } };
  const s = runSessionsFrom([start("a", 1), init0, status, end("a", 5, "report")], [], NOW);
  assert.deepEqual(s[0].usage, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40 });
  assert.ok(Number.isFinite(s[0].usd) && s[0].usd > 0);
  const init = { at: at(2), kind: "init", sessionKey: "b", sessionId: "sid-b", model: "claude-sonnet-5-5" };
  const rec = { at: at(9), task: "T1", phase: "implement", tokens: 7, session: "sid-b", usage: { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 } };
  const l = runSessionsFrom([start("b", 1), init, end("b", 5, "report")], [rec], NOW);
  assert.deepEqual(l[0].usage, { input: 1, output: 2, cacheRead: 3, cacheWrite: 4 });
  const none = runSessionsFrom([start("z", 1), end("z", 2, "crashed")], [], NOW);
  assert.deepEqual(none[0].usage, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(none[0].usd, null);
});

test("runSessionsFrom: a legacy log gives grouped sessions legacy-1...", () => {
  const l = (n, task, step, role, kind = "tool") => ({ at: at(n), kind, task, step, role, tool: "Read", target: "x" });
  const ev = [l(1, "T1", "implement", "builder"), l(2, "T1", "implement", "builder"), l(3, "T1", "review", "reviewer"), l(4, "T2", "implement", "builder")];
  const s = runSessionsFrom(ev, [], NOW, { active: false });
  assert.deepEqual(s.map((x) => x.key), ["legacy-3", "legacy-2", "legacy-1"]);
  assert.equal(s[2].tools.length, 2);
  assert.equal(s[2].model, null);
  assert.equal(s[2].startedAt, at(1));
  assert.equal(s[2].live, false);
  assert.equal(s[2].exit, null);
});

test("handoffsFrom: events map hk to kind; last 60 of 100", () => {
  const ev = [];
  for (let i = 0; i < 100; i++) ev.push({ kind: "handoff", id: `h${i}`, at: at(i), from: "builder", to: "node", hk: "code", label: `l${i}`, task: "T1" });
  const h = handoffsFrom(ev, [], {});
  assert.equal(h.length, 60);
  assert.equal(h[0].id, "h40");
  assert.equal(h.at(-1).id, "h99");
  assert.deepEqual(h[0], { id: "h40", at: at(40), from: "builder", to: "node", kind: "code", label: "l40", task: "T1" });
});

test("handoffsFrom: derived from ledger phase changes when there are no handoff events", () => {
  const r = (n, phase) => ({ at: at(n), task: "T1", phase, tokens: 1 });
  const h = handoffsFrom([], [r(1, "implement"), r(2, "review"), r(3, "fix"), r(4, "review")], {});
  assert.deepEqual(h.map((x) => [x.from, x.to, x.kind, x.label, x.id]), [
    ["implementer", "reviewer", "code", "review", `${at(2)}|T1|review`],
    ["reviewer", "implementer", "fix", "fix", `${at(3)}|T1|fix`],
    ["implementer", "reviewer", "code", "review", `${at(4)}|T1|review`],
  ]);
  assert.equal(h[0].task, "T1");
});

test("effortRaisesFrom, projectBudget", () => {
  assert.deepEqual(effortRaisesFrom(null), []);
  const run = { current: { task: "T2", round: 3, raisedEffort: true, fixes: [{ round: 3, why: "x", model: "sonnet", effort: "high", raised: "effort" }] }, tasks: [{ id: "T1", fixes: [{ round: 2, why: "y", model: "sonnet", effort: "xhigh", raised: "effort" }, { round: 3, raised: "model" }] }] };
  const r = effortRaisesFrom(run);
  assert.deepEqual(r.map((x) => [x.task, x.round]).sort(), [["T1", 2], ["T2", 3]]);
  assert.equal(projectBudget({ run: { projectBudgetTokens: 0 } }, []), null);
  const cfg = { run: { projectBudgetTokens: 100 } };
  const recs = [{ tokens: 30 }, { tokens: 5 }];
  // No whole-project run yet (no projectSpentStart): nothing counts against the project budget.
  assert.deepEqual(projectBudget(cfg, recs), { budget: 100, spent: 0 });
  assert.deepEqual(projectBudget(cfg, recs, { status: "done" }), { budget: 100, spent: 0 });
  // The engine counts the ledger total since the first --all start.
  assert.deepEqual(projectBudget(cfg, recs, { projectSpentStart: 30 }), { budget: 100, spent: 5 });
  assert.deepEqual(projectBudget(cfg, recs, { projectSpentStart: 0 }), { budget: 100, spent: 35 });
  assert.deepEqual(projectBudget(cfg, recs, { projectSpentStart: 50 }), { budget: 100, spent: 0 });
});

test("projectPlanInfo: null without docs; phases, approval none, hostile name kept literal", (t) => {
  const root = project(t);
  assert.equal(projectPlanInfo(root), null);
  put(root, "docs/roadmap.md", "# Roadmap\n\n## Phase 1: <img src=x>\n\nScope: R1, R2\nDepends: none\nEstimate: 1000\n\n## Phase 2: Next\n\nScope: R3\nDepends: 1\n");
  const lines = Array.from({ length: 60 }, (_, i) => `line ${i}`).join("\n");
  put(root, "memory-bank/chief.md", lines);
  const p = projectPlanInfo(root);
  assert.equal(p.approval, "none");
  assert.equal(p.approvedAt, null);
  assert.equal(p.roadmap[0].name, "<img src=x>");
  assert.deepEqual(p.roadmap[0].scope, ["R1", "R2"]);
  assert.deepEqual(p.roadmap[1].depends, [1]);
  assert.equal(p.roadmap[0].estimate, 1000);
  assert.equal(p.chiefLog.length, 40);
  assert.equal(p.chiefLog.at(-1), "line 59");
});

test("collect: HUD fields, address default and override, 60000-line log within caps", (t) => {
  const root = project(t);
  const c0 = collect(root, NOW);
  for (const k of ["handoffs", "runSessions", "effortRaises"]) assert.deepEqual(c0[k], []);
  assert.equal(c0.projectBudget, null);
  assert.equal(c0.projectPlan, null);
  assert.deepEqual(c0.dashboard, { address: "" });
  assert.equal(c0.fixLimit, 4, "escalation.askOwnerAfterFixRounds, the fix rounds before the owner is asked");
  assert.equal(c0.project, "hud");
  assert.deepEqual(c0.ledger.byTaskKind, {});
  const cfgPath = path.join(root, ".darkforge", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
  cfg.dashboard = { address: "http://x:1" };
  cfg.escalation = { ...cfg.escalation, askOwnerAfterFixRounds: 6 };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg));
  assert.equal(collect(root, NOW).dashboard.address, "http://x:1");
  assert.equal(collect(root, NOW).fixLimit, 6);

  put(root, ".darkforge/run.json", JSON.stringify({ id: "r1", status: "running", startedAt: at(0), current: { task: "T1", step: "implement", round: 0 }, tasks: [] }));
  const lines = [];
  for (let i = 0; i < 60000; i++) {
    const k = `k${Math.floor(i / 300)}`;
    lines.push(JSON.stringify(i % 3 === 0 ? { kind: "handoff", id: `h${i}`, at: at(1), from: "builder", to: "node", hk: "code", label: "x", task: "T1" } : i % 3 === 1 ? start(k, 1) : tool(k, 2, "Read", `f${i}`)));
  }
  put(root, ".darkforge/runs/r1.jsonl", lines.join("\n") + "\n");
  const c = collect(root, NOW);
  assert.ok(c.handoffs.length <= 60);
  assert.ok(c.runSessions.length <= 50);
  for (const s of c.runSessions) assert.ok(s.tools.length <= 200);
});
