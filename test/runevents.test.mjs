import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HANDOFF_KINDS, SESSION_EXITS, appendRunEvent, gateEvent, handoffEvent, readRunEvents } from "../scripts/lib/runevents.mjs";

const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "df runevents "));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

test("the kinds and exits are fixed lists", () => {
  assert.deepEqual(HANDOFF_KINDS, ["code", "gate", "fix", "owner", "handoff", "chief"]);
  assert.deepEqual(SESSION_EXITS, ["report", "timeout", "limit", "auth", "stopped", "crashed", "cap"]);
});

test("handoffEvent: shape, id, label cut to one line of 80", () => {
  const e = handoffEvent({ from: "reviewer", to: "implementer", kind: "fix", label: "2 findings\nsecond line" + "x".repeat(200), task: "T23" });
  assert.equal(e.kind, "handoff");
  assert.equal(e.hk, "fix");
  assert.equal(e.label.includes("\n"), false);
  assert.ok(e.label.length <= 80);
  assert.match(e.id, /^[0-9a-f]{12}$/);
});

test("handoffEvent accepts task nodes and refuses unknown kinds and node names", () => {
  assert.equal(handoffEvent({ from: "task:T1", to: "owner", kind: "owner", label: "x", task: "T1" }).from, "task:T1");
  assert.throws(() => handoffEvent({ from: "Reviewer!", to: "owner", kind: "fix", label: "x", task: "T1" }));
  assert.throws(() => handoffEvent({ from: "reviewer", to: "owner", kind: "party", label: "x", task: "T1" }));
});

test("gateEvent: state and head are checked", () => {
  assert.deepEqual(gateEvent({ task: "T1", state: "pass", head: "abc1234" }), { kind: "gate", task: "T1", state: "pass", head: "abc1234" });
  assert.equal(gateEvent({ task: "T1", state: "start", head: null }).head, null);
  assert.throws(() => gateEvent({ task: "T1", state: "maybe", head: null }));
  assert.throws(() => gateEvent({ task: "T1", state: "pass", head: "xyz" }));
});

test("appendRunEvent + readRunEvents round-trip; junk lines dropped; tail kept", (t) => {
  const root = tmp(t);
  for (let i = 0; i < 5; i++) appendRunEvent(root, "r1", { kind: "gate", n: i });
  const file = path.join(root, ".darkforge", "runs", "r1.jsonl");
  fs.appendFileSync(file, "{oops\n");
  const all = readRunEvents(root, "r1");
  assert.equal(all.length, 5);
  assert.ok(all.every((e) => typeof e.at === "string"));
  assert.deepEqual(readRunEvents(root, "r1", { maxLines: 2 }).map((e) => e.n), [4]);
  assert.deepEqual(readRunEvents(root, "nope"), []);
});

test("appendRunEvent keeps a given at and refuses a run id with a slash", (t) => {
  const root = tmp(t);
  appendRunEvent(root, "r1", { kind: "gate", at: "2026-01-01T00:00:00.000Z" });
  assert.equal(readRunEvents(root, "r1")[0].at, "2026-01-01T00:00:00.000Z");
  assert.throws(() => appendRunEvent(root, "../x", { kind: "gate" }));
});
