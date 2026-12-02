import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import { flowModel } from "../scripts/lib/dashboard-flow.mjs";
import { scenario } from "./helpers/dashboard-scenarios.mjs";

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
