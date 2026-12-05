// Ctrl+C, a closed terminal or a kill reaching `darkforge run` (the supervisor). Real signals cannot be sent to a
// process on Windows, so the signal source and the engine child are passed in.
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { readRun, supervisedRun, writeRun } from "../scripts/lib/run.mjs";

const DEAD = 999999;

function project(t, run = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df signals "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "sig" }, git: { remote: null, prFlow: false }, run: { restartDelaySeconds: 60, ...run } } });
  return root;
}

/** Fake engine children: each spawn makes one; the test ends it with child.finish(code). */
function engines(root) {
  const children = [];
  const spawn = (_root, _args, { onChild }) =>
    new Promise((resolve) => {
      const c = new EventEmitter();
      Object.assign(c, { pid: DEAD, exitCode: null, signalCode: null, kills: [] });
      c.kill = (sig) => c.kills.push(sig);
      c.finish = (code) => {
        c.exitCode = code;
        resolve({ code, pid: DEAD });
      };
      writeRun(root, { id: "r1", status: "running", reason: null, pid: DEAD, current: { task: "001", step: "review", sessionPid: null } });
      onChild(c);
      children.push(c);
    });
  return { spawn, children };
}

async function until(fn) {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(fn(), "condition not reached");
}

function start(root, deps) {
  const signals = new EventEmitter();
  const kills = [];
  const err = [];
  const ctx = { stdout: () => {}, stderr: (s) => err.push(s) };
  const done = supervisedRun(root, [], ctx, { signals, kill: (pid) => kills.push(pid), notify: () => {}, ...deps });
  return { signals, kills, err, done };
}

test("SIGTERM while the engine runs (macOS/Linux): the signal is passed to the engine, nothing is restarted", async (t) => {
  const root = project(t);
  const e = engines(root);
  const s = start(root, { spawn: e.spawn, platform: "linux" });
  await until(() => e.children.length === 1);
  s.signals.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(e.children[0].kills, ["SIGTERM"]);
  writeRun(root, { status: "stopped", reason: "stopped by owner" });
  e.children[0].finish(143);
  assert.equal(await s.done, 143);
  assert.equal(e.children.length, 1);
  assert.equal(s.signals.listenerCount("SIGTERM"), 0, "handlers are removed");
});

test("SIGTERM while the engine runs (Windows): the engine's process tree is killed and the run marked stopped", async (t) => {
  const root = project(t);
  const e = engines(root);
  const s = start(root, { spawn: e.spawn, platform: "win32" });
  await until(() => e.children.length === 1);
  s.signals.emit("SIGTERM", "SIGTERM");
  assert.deepEqual(s.kills, [DEAD]);
  assert.equal(readRun(root).status, "stopped");
  assert.equal(readRun(root).reason, "stopped by owner");
  e.children[0].finish(1);
  assert.equal(await s.done, 143);
  assert.equal(e.children.length, 1, "a killed engine is not restarted");
  assert.equal(readRun(root).status, "stopped");
});

test("Ctrl+C on Windows reaches the engine itself: the supervisor kills nothing and does not restart it", async (t) => {
  const root = project(t);
  const e = engines(root);
  const s = start(root, { spawn: e.spawn, platform: "win32" });
  await until(() => e.children.length === 1);
  s.signals.emit("SIGINT", "SIGINT");
  assert.deepEqual(s.kills, []);
  assert.deepEqual(e.children[0].kills, []);
  writeRun(root, { status: "stopped", reason: "stopped by owner" });
  e.children[0].finish(130);
  assert.equal(await s.done, 130);
  assert.equal(e.children.length, 1);
});

test("Ctrl+C while waiting to restart a crashed engine: stops at once, the run is marked stopped", async (t) => {
  const root = project(t);
  const e = engines(root);
  const s = start(root, { spawn: e.spawn, platform: "win32" });
  await until(() => e.children.length === 1);
  writeRun(root, { status: "crashed", reason: "error: boom" });
  e.children[0].finish(1);
  await until(() => readRun(root).restart);
  const t0 = Date.now();
  s.signals.emit("SIGINT", "SIGINT");
  assert.equal(await s.done, 130);
  assert.ok(Date.now() - t0 < 5000, "does not wait out the 60 s delay");
  assert.equal(e.children.length, 1);
  const run = readRun(root);
  assert.equal(run.status, "stopped");
  assert.equal(run.reason, "stopped by owner");
  assert.equal(run.restart, null);
});

test("a signal after the restart was scheduled but before the wait began: no wait, no restart, the run reads stopped", async (t) => {
  const root = project(t);
  const e = engines(root);
  const signals = new EventEmitter();
  // The supervisor announces the restart right after recording it and right before it waits: signal there.
  const ctx = { stdout: () => {}, stderr: (s) => /restart 1 of/.test(s) && signals.emit("SIGTERM", "SIGTERM") };
  const done = supervisedRun(root, [], ctx, { signals, spawn: e.spawn, platform: "win32", kill: () => {}, notify: () => {} });
  await until(() => e.children.length === 1);
  writeRun(root, { status: "crashed", reason: "error: boom" });
  e.children[0].finish(1);
  const t0 = Date.now();
  assert.equal(await done, 143);
  assert.ok(Date.now() - t0 < 5000, "does not wait out the 60 s delay");
  assert.equal(e.children.length, 1);
  const run = readRun(root);
  assert.equal(run.status, "stopped");
  assert.equal(run.reason, "stopped by owner");
  assert.equal(run.restart, null);
});
