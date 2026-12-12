import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import { flowModel } from "../scripts/lib/dashboard-flow.mjs";
import { scenario } from "./helpers/dashboard-scenarios.mjs";
import "./helpers/isolated-home.mjs";

function flowOf(t, name, mutate) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df flow "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, {});
  scenario(root, name);
  mutate?.(root);
  return collect(root).flow;
}
const states = (f) => f.items.map((i) => i.state);

test("run-review2: review current after two fix rounds", (t) => {
  const f = flowOf(t, "run-review2");
  assert.equal(f.mode, "run");
  assert.equal(f.task, "T32");
  assert.equal(f.focus, "review");
  assert.deepEqual(states(f), ["done", "current", "upcoming"]);
  assert.equal(f.fix.state, "done");
  assert.equal(f.fix.count, 2);
  assert.equal(f.decide, null);
  assert.equal(f.round, 2);
  assert.equal(f.items[1].who.model, "opus");
});

test("run-decide: decide detour glows", (t) => {
  const f = flowOf(t, "run-decide");
  assert.equal(f.focus, "decide");
  assert.deepEqual(states(f), ["current", "upcoming", "upcoming"]);
  assert.equal(f.decide.state, "current");
  assert.equal(f.decide.count, 1);
});

test("run-review2 with step fix: fix detour glows", (t) => {
  const f = flowOf(t, "run-review2", (root) => {
    const file = path.join(root, ".darkforge", "run.json");
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    r.current.step = "fix";
    fs.writeFileSync(file, JSON.stringify(r));
  });
  assert.equal(f.focus, "fix");
  assert.deepEqual(states(f), ["done", "current", "upcoming"]);
  assert.equal(f.fix.state, "current");
});

test("run-package", (t) => {
  const f = flowOf(t, "run-package");
  assert.equal(f.mode, "package");
  assert.equal(f.focus, "package");
  assert.equal(f.followUp, "D-007");
});

test("run-stalled", (t) => assert.equal(flowOf(t, "run-stalled").stalled, true));

test("manual-review", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df flow "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, {});
  scenario(root, "manual-review");
  const d = collect(root);
  assert.equal(d.flow.mode, "manual");
  assert.equal(d.flow.focus, "review");
  assert.deepEqual(states(d.flow), ["done", "current", "upcoming"]);
  assert.equal(d.flow.items[1].at, d.state.since);
  assert.ok(d.state.since);
});

test("manual-orch: main session, connector flows into finish", (t) => {
  const f = flowOf(t, "manual-orch");
  assert.equal(f.focus, null);
  assert.equal(f.mainSession, true);
  assert.equal(f.flowInto, "finish");
  assert.deepEqual(states(f), ["done", "done", "upcoming"]);
});

test("manual-orch without ledger records for the task", (t) => {
  const f = flowOf(t, "manual-orch", (root) => fs.rmSync(path.join(root, ".darkforge", "ledger.jsonl"), { force: true }));
  assert.equal(f.flowInto, "implement");
  assert.deepEqual(states(f), ["upcoming", "upcoming", "upcoming"]);
});

test("next", (t) => {
  const f = flowOf(t, "next");
  assert.equal(f.mode, "next");
  assert.equal(f.task, "T32");
  assert.deepEqual(states(f), ["upcoming", "upcoming", "upcoming"]);
  assert.equal(f.focus, null);
  assert.equal(f.next.kind, "task");
  assert.equal(f.next.id, "T32");
});

test("idle", (t) => {
  const f = flowOf(t, "idle");
  assert.equal(f.mode, "idle");
  assert.equal(f.task, null);
  assert.equal(f.next.kind, "plan");
});

test("run-ended with no state task is never run mode", (t) => {
  const f = flowOf(t, "run-ended");
  assert.ok(f.mode === "next" || f.mode === "idle");
});

test("flowModel survives odd input", () => {
  for (const d of [
    {},
    { run: { status: "running", current: {} } },
    { run: { status: "running", current: { task: "X", step: "weird" }, steps: { weird: {} } } },
    { state: { task: "X", phase: "nope" } },
  ]) {
    const f = flowModel(d);
    assert.equal(f.items.length, 3);
  }
  assert.equal(flowModel({ run: { status: "running", current: { task: "X", step: "weird" } } }).focus, null);
  assert.equal(flowModel({ state: { task: "X", phase: "nope" } }).focus, null);
});

// Engine-shaped input: run.mjs writes only the implementer's model into current.model, current.agent only from a fix
// round on, and current is null while a follow-up package is written; task begin writes state implementer and reviewer.
const IMPL = { agent: "builder", model: "sonnet" };
const REV = { agent: "reviewer", model: "opus" };
const AT = "2026-12-02T10:00:00.000Z";
const engine = (current, { lastStep = current?.step ?? null, followUp = null, phase = "implement", task = "T1" } = {}) =>
  flowModel({
    state: { task, phase, round: current?.round ?? 0, implementer: IMPL, reviewer: REV },
    run: { status: "running", lastStep, followUp, current },
  });
const stepsOf = (...ks) => Object.fromEntries(ks.map((k) => [k, { at: AT, count: 1 }]));

test("engine-shaped run: implement shows the implementer", () => {
  const f = engine({ task: "T1", step: "implement", round: 0, model: "sonnet", agent: null, steps: stepsOf("implement") });
  assert.deepEqual(f.items[0].who, IMPL);
  assert.deepEqual(f.items[1].who, REV);
});

test("engine-shaped run: an escalated implement shows current model and agent", () => {
  const f = engine({ task: "T1", step: "implement", round: 1, model: "opus", agent: "specialist", steps: stepsOf("implement", "review", "fix") });
  assert.deepEqual(f.items[0].who, { agent: "specialist", model: "opus" });
});

test("engine-shaped run: decide shows the reviewer, never the implementer's model", () => {
  const f = engine({ task: "T1", step: "decide", round: 0, model: "sonnet", question: "q", steps: stepsOf("implement", "decide") });
  assert.equal(f.focus, "decide");
  assert.deepEqual(f.decide.who, REV);
  assert.deepEqual(f.items[1].who, REV);
  assert.deepEqual(f.items[0].who, IMPL);
});

test("engine-shaped run: review shows the reviewer, never the implementer's model", () => {
  const f = engine({ task: "T1", step: "review", round: 0, model: "sonnet", steps: stepsOf("implement", "review") }, { phase: "review" });
  assert.equal(f.focus, "review");
  assert.deepEqual(f.items[1].who, REV);
  assert.deepEqual(f.items[0].who, IMPL);
});

test("engine-shaped run: fix shows current model and agent, review stays the reviewer", () => {
  const f = engine({ task: "T1", step: "fix", round: 1, model: "opus", agent: "specialist", steps: stepsOf("implement", "review", "fix") }, { phase: "fix" });
  assert.equal(f.focus, "fix");
  assert.deepEqual(f.fix.who, { agent: "specialist", model: "opus" });
  assert.deepEqual(f.items[1].who, REV);
});

test("engine-shaped run: a fix shows current effort with the model", () => {
  const f = engine({ task: "T1", step: "fix", round: 3, model: "opus", effort: "high", agent: "builder", steps: stepsOf("implement", "review", "fix") }, { phase: "fix" });
  assert.deepEqual(f.fix.who, { agent: "builder", model: "opus", effort: "high" });
});

test("fix history shows model/effort and marks either raise", (t) => {
  const f = flowOf(t, "run-review2", withFixes([
    { round: 3, why: "a", model: "sonnet", effort: "high", raised: "effort" },
    { round: 4, why: "b", model: "opus", effort: "high", raised: "model" },
  ]));
  assert.deepEqual(f.fix.history.map((x) => [x.model, x.raised]), [["sonnet/high", true], ["opus/high", true]]);
});

test("engine-shaped run: a fix without an agent in current falls back to the implementer's agent", () => {
  const f = engine({ task: "T1", step: "fix", round: 1, model: "sonnet", steps: stepsOf("implement", "review", "fix") });
  assert.deepEqual(f.fix.who, IMPL);
});

test("engine-shaped run: finish", () => {
  const f = engine({ task: "T1", step: "finish", round: 1, model: "sonnet", agent: "builder", steps: stepsOf("implement", "review", "fix", "finish") });
  assert.equal(f.focus, "finish");
  assert.deepEqual(states(f), ["done", "done", "current"]);
  assert.deepEqual(f.items[1].who, REV);
  assert.equal(f.items[2].who, null);
});

test("engine-shaped run: package (current is null)", () => {
  const f = engine(null, { lastStep: "package", followUp: "D-007", task: null, phase: null });
  assert.equal(f.mode, "package");
  assert.equal(f.task, null);
  assert.equal(f.followUp, "D-007");
});

test("package mode ends once the package is written (no follow-up left)", () => {
  const f = engine(null, { lastStep: "package", followUp: null, task: null, phase: null });
  assert.equal(f.mode, "run");
  assert.equal(f.task, null);
  assert.equal(f.focus, null);
});

test("run-package scenario after the package is written: a run with no current task", (t) => {
  const f = flowOf(t, "run-package", (root) => {
    const file = path.join(root, ".darkforge", "run.json");
    const r = JSON.parse(fs.readFileSync(file, "utf8"));
    r.followUps = [];
    fs.writeFileSync(file, JSON.stringify(r));
  });
  assert.equal(f.mode, "run");
  assert.equal(f.task, null);
});

test("run-review2 scenario: review shows the reviewer although current carries the implementer's model", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df flow "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, {});
  scenario(root, "run-review2");
  const d = collect(root);
  assert.equal(d.run.current.model, "sonnet");
  assert.deepEqual(d.flow.items[1].who, { agent: "reviewer", model: "opus" });
  assert.deepEqual(d.flow.fix.who, { agent: "builder", model: "sonnet" });
});

test("manual-orch: 25 orchestrator records after the review still flow into finish", (t) => {
  const f = flowOf(t, "manual-orch", (root) => {
    const rec = (i) => JSON.stringify({ at: `2026-12-02T11:${String(i).padStart(2, "0")}:00.000Z`, task: "T32", phase: "orchestrator", kind: "orchestrator", agent: null, model: "opus", tokens: 10 });
    fs.appendFileSync(path.join(root, ".darkforge", "ledger.jsonl"), Array.from({ length: 25 }, (_, i) => rec(i)).join("\n") + "\n");
  });
  assert.equal(f.flowInto, "finish");
  assert.deepEqual(states(f), ["done", "done", "upcoming"]);
});

const withFixes = (fixes) => (root) => {
  const file = path.join(root, ".darkforge", "run.json");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  r.current.fixes = fixes;
  fs.writeFileSync(file, JSON.stringify(r));
};

test("fix rounds carry their reasons and a raised model to the flow", (t) => {
  const f = flowOf(t, "run-review2", withFixes([
    { round: 1, why: "src/a.js:3 — sum('1',2) gives '12' — blocking", model: "sonnet", raised: false },
    { round: 2, why: "gate: lint 1 error", model: "opus", raised: true },
  ]));
  assert.deepEqual(f.fix.history, [
    { round: 1, why: "src/a.js:3 — sum('1',2) gives '12' — blocking", model: "sonnet", raised: false },
    { round: 2, why: "gate: lint 1 error", model: "opus", raised: true },
  ]);
  assert.equal(f.fix.why, "gate: lint 1 error");
  assert.equal(f.fix.raised, true);
});

test("fix history from run.json is untrusted: junk is dropped, long reasons are cut", (t) => {
  const f = flowOf(t, "run-review2", withFixes([null, "x", { round: "1", why: 5 }, { round: 2, why: "y".repeat(500), model: 7, raised: "yes" }]));
  assert.deepEqual(f.fix.history, [{ round: 2, why: "y".repeat(200), model: null, raised: false }]);
  assert.equal(f.fix.raised, false);
  const none = flowOf(t, "run-review2", withFixes({ not: "a list" }));
  assert.deepEqual(none.fix.history, []);
  assert.equal(none.fix.why, null);
});

test("a merged task keeps its fix rounds in the run data", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df flow "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, {});
  scenario(root, "run-review2");
  const file = path.join(root, ".darkforge", "run.json");
  const r = JSON.parse(fs.readFileSync(file, "utf8"));
  r.tasks = [{ id: "T31", title: "x", result: "merged", rounds: 2, fixes: [{ round: 1, why: "a", model: "sonnet", raised: false }, { round: 2, why: "b", model: "sonnet", raised: false }] }];
  fs.writeFileSync(file, JSON.stringify(r));
  const t31 = collect(root).run.tasks[0];
  assert.equal(t31.rounds, 2);
  assert.deepEqual(t31.fixes.map((x) => x.why), ["a", "b"]);
});
