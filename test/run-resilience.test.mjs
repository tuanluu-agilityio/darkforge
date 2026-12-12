// Robustness of `darkforge run` (seen on Windows on 2026-12-05): state writes that fail for a moment, temp files
// in the working tree, engine crashes and restarts, stale and crashed status, a full drive.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resetAtomic, setAtomic } from "../scripts/lib/atomic.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import { resetRunner } from "../scripts/lib/exec.mjs";
import { gateFresh, runGate } from "../scripts/lib/gate.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { appendRecord } from "../scripts/lib/ledger.mjs";
import { freeBytes, readRun, runEngine, spawnEngine, stopRun, superviseRun, writeRun } from "../scripts/lib/run.mjs";
import { main } from "../scripts/darkforge.mjs";
import "./helpers/isolated-home.mjs";

afterEach(() => {
  resetRunner();
  resetAtomic();
});

const PLAN =
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
  "| 001 | One | none | low | builder/sonnet | reviewer/opus | works | t1 |\n| 002 | Two | 001 | low | builder/sonnet | reviewer/opus | works | t2 |\n";
const header = (id, slug) => `Agent: builder · Model: sonnet · Branch: task/${id}-${slug} · Reviewer: reviewer/opus · Risk: low`;
const TMP_LINE = ".darkforge/*.tmp";
const MB = 1024 * 1024;

function git(root, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/**
 * Real git repo without a remote; plan P1 done; packages 001 and 002; passing gate.
 * legacyIgnore: the .gitignore of a project initialised by 0.8.0, which does not ignore temp files.
 */
function project(t, { run = {}, legacyIgnore = false, gitCfg = { remote: null, prFlow: false } } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df resil "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q", "--template=");
  git(root, "symbolic-ref", "HEAD", "refs/heads/main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, "check.js"), 'console.log("ALL CHECKS PASSED")\n');
  applyInit(root, { config: { project: { name: "run" }, gate: { command: { windows: "node check.js", unix: "node check.js" } }, git: gitCfg, run } });
  if (legacyIgnore) {
    const f = path.join(root, ".gitignore");
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").split("\n").filter((l) => l.trim() !== TMP_LINE).join("\n"));
  }
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), PLAN);
  fs.mkdirSync(path.join(root, "docs", "tasks"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "tasks", "001-one.md"), `# Task 001: One\n\n${header("001", "one")}\n`);
  fs.writeFileSync(path.join(root, "docs", "tasks", "002-two.md"), `# Task 002: Two\n\n${header("002", "two")}\n`);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), "| P1 | task/P1-plan | orchestrator | - | done | - |\n");
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "init");
  return root;
}

const DONE = "DONE\nGate: ALL CHECKS PASSED\nDecisions: none\nHow to try: npm test";
const APPROVED = "APPROVED\nALL CHECKS PASSED";

/** Fake session runner: script(opts, n, root) -> partial result, or throws. Records every call. */
function sessions(script = () => ({})) {
  const calls = [];
  const fn = async (root, opts) => {
    calls.push({ step: opts.step, task: opts.task });
    const base = { code: 0, timedOut: false, sessionId: `s-${opts.step}-${opts.task}-${calls.length}`, usage: null, limitHit: false, authError: false, quota: null };
    const scripted = script(opts, calls.length, root) ?? {};
    return { ...base, reportText: opts.step === "review" ? APPROVED : DONE, ...scripted };
  };
  fn.lines = () => calls.map((c) => `${c.step} ${c.task ?? "-"}`);
  return fn;
}

const deps = (runSession, extra = {}) => {
  const notes = [];
  const warnings = [];
  const d = { runSession, notify: (title, body) => notes.push({ title, body }), warn: (s) => warnings.push(s), now: () => new Date("2026-12-05T01:00:00Z"), pid: process.pid, ...extra };
  d.notes = notes;
  d.warnings = warnings;
  return d;
};

const eperm = () => Object.assign(new Error("EPERM: operation not permitted, rename"), { code: "EPERM" });
/** While on() is true, every rename onto a file called `name` throws EPERM. */
function failRenames(name, on) {
  setAtomic({
    rename: (a, b) => {
      if (on() && path.basename(b) === name) throw eperm();
      fs.renameSync(a, b);
    },
    sleep: () => {},
  });
}
const dfTemps = (root) => fs.readdirSync(path.join(root, ".darkforge")).filter((n) => n.endsWith(".tmp"));
/** A temp file as a live process would leave it mid-write (never swept: its pid exists). */
const liveTemp = (root, name = "run.json") => {
  const f = path.join(root, ".darkforge", `${name}.${process.ppid}.0a0b0c0d.tmp`);
  fs.writeFileSync(f, "{}");
  return f;
};

// ---------- 1. state writes ----------

test("a run.json write that keeps failing does not stop the engine", async (t) => {
  const root = project(t);
  let failing = false;
  failRenames("run.json", () => failing);
  const s = sessions((o) => {
    failing = o.step === "implement";
    return {};
  });
  const d = deps(s);
  const r = await runEngine(root, { once: true }, d);
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "review 001"]);
  assert.ok(d.warnings.some((w) => /run\.json/.test(w) && /EPERM/.test(w)), "the failed write is reported");
  const run = readRun(root);
  assert.equal(run.status, "done");
  assert.equal(run.tasks[0].result, "merged");
  assert.deepEqual(dfTemps(root), []);
});

// ---------- 2. temp files and the working tree ----------

test("init: darkforge temp files are git-ignored", (t) => {
  const root = project(t);
  liveTemp(root, "run.json");
  liveTemp(root, "state.json");
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("a leftover temp file does not make the gate's tree dirty in a project that does not ignore it", (t) => {
  const root = project(t, { legacyIgnore: true });
  liveTemp(root);
  assert.match(git(root, "status", "--porcelain"), /\.tmp/);
  assert.equal(runGate(root).ok, true);
  assert.equal(gateFresh(root), true);
});

test("a leftover temp file does not block task finish", async (t) => {
  const root = project(t, { legacyIgnore: true });
  liveTemp(root);
  const r = await runEngine(root, { once: true }, deps(sessions()));
  assert.equal(r.reason, "task done (once)");
  assert.equal(readRun(root).tasks[0].result, "merged");
});

test("run start: temp files of dead processes are removed, and the pattern is ignored locally", async (t) => {
  const root = project(t, { legacyIgnore: true });
  const dead = path.join(root, ".darkforge", "run.json.999999.deadbeef.tmp");
  fs.writeFileSync(dead, "{}");
  await runEngine(root, { once: true }, deps(sessions()));
  assert.equal(fs.existsSync(dead), false);
  const ignored = spawnSync("git", ["check-ignore", "-q", ".darkforge/state.json.1.0a0b0c0d.tmp"], { cwd: root });
  assert.equal(ignored.status, 0);
});

test("the wip commit of a task set aside stages nothing under .darkforge/", async (t) => {
  const root = project(t, { legacyIgnore: true, run: { autonomy: "ask" } });
  const s = sessions((o, _n, r) => {
    if (o.step !== "implement") return {};
    fs.writeFileSync(path.join(r, "work.txt"), "half done\n");
    liveTemp(r, "state.json");
    fs.writeFileSync(path.join(r, ".darkforge", "scratch.txt"), "x\n");
    return { reportText: "BLOCKED: needs a key" };
  });
  await runEngine(root, {}, deps(s));
  assert.match(git(root, "log", "-1", "--format=%s", "task/001-one"), /^wip: blocked/);
  const files = git(root, "show", "--name-only", "--format=", "task/001-one").split(/\r?\n/).filter(Boolean);
  assert.ok(files.includes("work.txt"), files.join(", "));
  assert.deepEqual(files.filter((f) => f.startsWith(".darkforge/")), []);
});

// ---------- 3. crashes and restarts ----------

/** Review session of task 001 throws once, as an engine dying mid-run would. */
const boomInReview = () => sessions((o) => {
  if (o.step === "review") throw new Error("boom");
  return {};
});

test("an engine error is recorded as crashed with its reason, then rethrown", async (t) => {
  const root = project(t);
  await assert.rejects(runEngine(root, { once: true }, deps(boomInReview())), /boom/);
  const run = readRun(root);
  assert.equal(run.status, "crashed");
  assert.equal(run.reason, "error: boom");
  assert.equal(run.endedAt, "2026-12-05T01:00:00.000Z");
  assert.equal(run.current.task, "001");
  assert.equal(run.current.step, "review");
});

test("the crash record lands even when the atomic write keeps failing", async (t) => {
  const root = project(t);
  let failing = false;
  failRenames("run.json", () => failing);
  const s = sessions((o) => {
    if (o.step !== "review") return {};
    failing = true;
    throw new Error("boom");
  });
  await assert.rejects(runEngine(root, { once: true }, deps(s)), /boom/);
  assert.equal(readRun(root).status, "crashed");
  assert.equal(readRun(root).reason, "error: boom");
  assert.deepEqual(dfTemps(root), []);
});

test("a crashed run continues at the same step, under the same run id and token count", async (t) => {
  const root = project(t);
  const first = sessions((o) => {
    if (o.step === "implement") appendRecord(root, { at: "x", task: "001", phase: "implement", kind: "run", agent: "builder", model: "m", tokens: 150 });
    if (o.step === "review") throw new Error("boom");
    return {};
  });
  await assert.rejects(runEngine(root, { once: true, budget: 1000 }, deps(first)), /boom/);
  const crashed = readRun(root);
  const s = sessions();
  const r = await runEngine(root, { once: true, budget: 1000 }, deps(s));
  assert.deepEqual(s.lines(), ["review 001"]);
  assert.equal(r.reason, "task done (once)");
  const run = readRun(root);
  assert.equal(run.id, crashed.id);
  assert.equal(run.spentStart, crashed.spentStart);
  assert.equal(run.spent, 150);
  assert.equal(run.reason, "task done (once)");
});

test("an error after the merge started is a plain stop, not a crash to restart", async (t) => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "df resil remote "));
  t.after(() => fs.rmSync(remote, { recursive: true, force: true }));
  git(remote, "init", "-q", "--bare");
  const root = project(t, { gitCfg: { remote: "origin", prFlow: false } });
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  const s = sessions((o, _n, r) => {
    // The merge will land locally, then the push fails.
    if (o.step === "review") git(r, "remote", "set-url", "--push", "origin", path.join(remote, "missing"));
    return {};
  });
  await assert.rejects(runEngine(root, { once: true, allowPush: true }, deps(s)), /finish refused after the merge started/);
  const run = readRun(root);
  assert.equal(run.status, "stopped");
  assert.match(run.reason, /^error: finish refused after the merge started/);
});

/** attempt() for superviseRun that runs the engine in this process; engines[i] is the session runner of attempt i. */
function inProcess(root, opts, engines, extra = {}) {
  let i = 0;
  const results = [];
  const attempt = async () => {
    const s = engines[Math.min(i++, engines.length - 1)];
    try {
      const r = await runEngine(root, opts, deps(s, extra));
      results.push(r);
      return { code: r.status === "done" ? 0 : 2, pid: process.pid };
    } catch {
      return { code: 1, pid: process.pid };
    }
  };
  attempt.results = results;
  attempt.count = () => i;
  return attempt;
}

/** deps for superviseRun: a recorded sleep (onSleep runs inside it), messages, notifications. */
function sup(attempt, extra = {}) {
  const d = { attempt, sleeps: [], said: [], notes: [], pid: process.pid, now: () => new Date("2026-12-05T01:00:00Z") };
  d.sleep = async (ms) => {
    d.sleeps.push(ms);
    await extra.onSleep?.(d);
  };
  d.say = (s) => d.said.push(s);
  d.notify = (title, body) => d.notes.push({ title, body });
  return { ...d, ...extra, sleeps: d.sleeps, said: d.said, notes: d.notes, sleep: d.sleep };
}

test("supervisor: an engine that dies mid-run is restarted after the delay and continues at the same step", async (t) => {
  const root = project(t);
  const second = sessions();
  const attempt = inProcess(root, { once: true }, [boomInReview(), second]);
  const d = sup(attempt);
  const code = await superviseRun(root, d);
  assert.equal(code, 0);
  assert.equal(attempt.count(), 2);
  assert.deepEqual(d.sleeps, [45_000]);
  assert.deepEqual(second.lines(), ["review 001"]);
  assert.match(d.said.join(""), /error: boom/);
  assert.match(d.said.join(""), /restart 1 of 5 in 45 s/);
  const run = readRun(root);
  assert.equal(run.status, "done");
  assert.equal(run.tasks[0].result, "merged");
  assert.equal(run.restart, null);
});

test("supervisor: the token budget carries over a restart", async (t) => {
  const root = project(t);
  const first = sessions((o) => {
    appendRecord(root, { at: "x", task: "001", phase: "implement", kind: "run", agent: "builder", model: "m", tokens: 150 });
    throw new Error(`boom in ${o.step}`);
  });
  const second = sessions();
  const attempt = inProcess(root, { budget: 100 }, [first, second]);
  const code = await superviseRun(root, sup(attempt));
  assert.equal(code, 2);
  assert.deepEqual(second.lines(), [], "150 of 100 tokens were spent before the crash: no new session");
  assert.equal(attempt.results[0].reason, "budget reached");
});

/** attempt() of an engine killed from outside: run.json keeps `running` with a pid that no longer exists. */
function silentDeaths(root, times, thenCode = 0, onAttempt = () => {}, status = "running") {
  let n = 0;
  const attempt = async () => {
    n += 1;
    onAttempt(n);
    if (n > times) {
      writeRun(root, { status: thenCode === 0 ? "done" : "stopped", reason: "phase done", pid: 999999, restart: null });
      return { code: thenCode, pid: 999999 };
    }
    writeRun(root, { id: "r9", status, reason: null, pid: 999999, current: { task: "001", step: "review" } });
    return { code: 1, pid: 999999 };
  };
  attempt.count = () => n;
  return attempt;
}

test("supervisor: an engine that dies without a word is marked crashed, then restarted", async (t) => {
  const root = project(t);
  let waiting = null;
  const attempt = silentDeaths(root, 1);
  const d = sup(attempt, { onSleep: () => (waiting = readRun(root)) });
  const code = await superviseRun(root, d);
  assert.equal(code, 0);
  assert.equal(attempt.count(), 2);
  assert.equal(waiting.status, "crashed");
  assert.match(waiting.reason, /engine exited without a reason \(exit code 1\)/);
  assert.deepEqual(waiting.restart, { n: 1, max: 5, at: "2026-12-05T01:00:45.000Z" });
  assert.equal(waiting.supervisorPid, process.pid);
  assert.equal(waiting.current.step, "review", "the open step is kept for the restart");
});

test("supervisor: a dead engine's claude session is stopped before the restart, and the end of its session with limits is noted", async (t) => {
  const root = project(t);
  let waiting = null;
  const killed = [];
  const deaths = silentDeaths(root, 1);
  const attempt = async () => {
    const r = await deaths();
    if (r.code === 1) writeRun(root, { current: { task: "001", step: "review", sessionPid: 5555 }, limited: { step: "review" } });
    return r;
  };
  const d = sup(attempt, { onSleep: () => (waiting = readRun(root)), alive: (p) => p === 5555, kill: (p) => killed.push(p) });
  assert.equal(await superviseRun(root, d), 0);
  assert.deepEqual(killed, [5555]);
  assert.equal(waiting.current.sessionPid, null);
  assert.equal(waiting.limited.until, "2026-12-05T01:00:00.000Z");
});

test("supervisor: an engine that dies while it waits for the usage limit is restarted", async (t) => {
  const root = project(t);
  const attempt = silentDeaths(root, 1, 0, () => {}, "waiting");
  assert.equal(await superviseRun(root, sup(attempt)), 0);
  assert.equal(attempt.count(), 2);
});

test("supervisor: gives up after run.maxRestarts crashes in a row, with growing delays, and says why", async (t) => {
  const root = project(t);
  const attempt = silentDeaths(root, Infinity);
  const d = sup(attempt);
  const code = await superviseRun(root, d);
  assert.equal(code, 1);
  assert.equal(attempt.count(), 6);
  assert.deepEqual(d.sleeps, [45_000, 90_000, 180_000, 360_000, 600_000]);
  const run = readRun(root);
  assert.equal(run.status, "crashed");
  assert.match(run.reason, /engine exited without a reason.*; gave up after 5 restarts/);
  assert.equal(run.restart, null);
  assert.equal(d.notes.length, 1);
  assert.match(d.notes[0].body, /gave up after 5 restarts/);
});

test("supervisor: an engine that worked for a while before dying does not use up the restarts", async (t) => {
  const root = project(t);
  let clock = Date.parse("2026-12-05T01:00:00Z");
  const attempt = silentDeaths(root, 8, 0, () => (clock += 11 * 60_000));
  const d = sup(attempt, { now: () => new Date(clock) });
  assert.equal(await superviseRun(root, d), 0);
  assert.equal(attempt.count(), 9);
  assert.deepEqual(d.sleeps, Array(8).fill(45_000));
});

test("supervisor: run.maxRestarts and run.restartDelaySeconds come from the config", async (t) => {
  const root = project(t, { run: { maxRestarts: 1, restartDelaySeconds: 2 } });
  const d = sup(silentDeaths(root, Infinity));
  assert.equal(await superviseRun(root, d), 1);
  assert.deepEqual(d.sleeps, [2000]);
  const off = project(t, { run: { maxRestarts: 0 } });
  const d0 = sup(silentDeaths(off, Infinity));
  assert.equal(await superviseRun(off, d0), 1);
  assert.deepEqual(d0.sleeps, []);
  assert.equal(readRun(off).status, "crashed");
});

test("supervisor: a normal stop (exit code 2) is not restarted", async (t) => {
  const root = project(t);
  const attempt = silentDeaths(root, 0, 2);
  const d = sup(attempt);
  assert.equal(await superviseRun(root, d), 2);
  assert.equal(attempt.count(), 1);
  assert.deepEqual(d.sleeps, []);
});

test("supervisor: exit code 1 that is not a crash of its own engine is passed through", async (t) => {
  const root = project(t);
  writeRun(root, { id: "other", status: "running", pid: process.pid });
  let n = 0;
  const d = sup(async () => ({ code: 1, pid: 999999, n: n++ }));
  assert.equal(await superviseRun(root, d), 1);
  assert.equal(n, 1);
  assert.equal(readRun(root).status, "running", "another engine's run is left alone");
});

test("supervisor: a stop while it waits cancels the restart", async (t) => {
  const root = project(t);
  const killed = [];
  const attempt = silentDeaths(root, Infinity);
  const d = sup(attempt, {
    onSleep: () => {
      const r = stopRun(root, { kill: (pid) => killed.push(pid) });
      assert.equal(r.ok, true, r.message);
    },
  });
  assert.equal(await superviseRun(root, d), 2);
  assert.equal(attempt.count(), 1);
  assert.deepEqual(killed, [process.pid]);
  const run = readRun(root);
  assert.equal(run.status, "stopped");
  assert.equal(run.reason, "stopped by owner");
  assert.equal(run.restart, null);
});

test("stopRun: nothing to stop when no engine runs and none waits to restart", (t) => {
  const root = project(t);
  assert.deepEqual(stopRun(root), { ok: false, message: "no run is active" });
  writeRun(root, { id: "r1", status: "crashed", reason: "error: x", restart: null });
  assert.equal(stopRun(root).ok, false);
});

test("spawnEngine: runs the engine in a child process and reports its exit code and pid", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, ".darkforge", "config.json"), "{ not json");
  const r = await spawnEngine(root, ["--once"], { stdio: "ignore" });
  assert.equal(r.code, 1);
  assert.ok(Number.isInteger(r.pid) && r.pid > 0);
});

test("supervisor with a real engine process: the crash is recorded by the child, restarted, then given up", async (t) => {
  const root = project(t, { run: { maxRestarts: 1, restartDelaySeconds: 0 } });
  git(root, "rm", "-q", "docs/tasks/001-one.md");
  git(root, "commit", "-q", "-m", "drop package");
  const pids = [];
  const d = sup(async () => {
    const r = await spawnEngine(root, ["--once"], { stdio: "ignore" });
    pids.push(r.pid);
    return r;
  });
  assert.equal(await superviseRun(root, d), 1);
  assert.equal(pids.length, 2);
  assert.notEqual(pids[0], pids[1]);
  const run = readRun(root);
  assert.equal(run.status, "crashed");
  assert.equal(run.reason, "error: no package docs/tasks/001-*.md; gave up after 1 restarts");
  assert.equal(run.pid, pids[1]);
  assert.match(d.said.join(""), /restart 1 of 1 in 0 s/);
  assert.equal(d.notes.length, 1);
});

test("cli: an engine error prints the message and the stack, and exits 1", async (t) => {
  const root = project(t);
  git(root, "rm", "-q", "docs/tasks/001-one.md");
  git(root, "commit", "-q", "-m", "drop package");
  let err = "";
  const code = await main(["run", "--no-restart", "--once"], { cwd: root, stdout: () => {}, stderr: (x) => (err += x) });
  assert.equal(code, 1);
  assert.match(err, /error: no package docs\/tasks\/001-\*\.md/);
  assert.match(err, /\n\s+at .*run\.mjs/);
  assert.equal(readRun(root).status, "crashed");
  assert.equal(readRun(root).reason, "error: no package docs/tasks/001-*.md");
});

// ---------- 4. status ----------

async function statusOut(root) {
  let out = "";
  const code = await main(["run", "status"], { cwd: root, stdout: (x) => (out += x), stderr: () => {} });
  assert.equal(code, 0);
  return out;
}

test("run status: a run whose engine is gone reads stale with the reason, not running", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "running", pid: 999999, current: { task: "001", step: "review", round: 0 } }, new Date("2026-12-05T01:50:27Z"));
  const out = await statusOut(root);
  assert.match(out, /^run r1: stale \(the engine \(pid 999999\) is gone without a reason; last heartbeat 2026-12-05T01:50:27\.000Z/);
  assert.doesNotMatch(out, /running/);
  assert.match(out, /task 001, step review/);
});

test("run status: a live engine reads running", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "running", pid: process.pid });
  assert.match(await statusOut(root), /^run r1: running\n/);
});

test("a run that waits for the usage limit is active: status with date and time, no second run, a stop request", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "waiting", pid: process.pid, waitUntil: new Date(2026, 11, 9, 5, 4).toISOString() });
  assert.match(await statusOut(root), /^run r1: waiting until 2026-12-09 05:04\n/);
  await assert.rejects(runEngine(root, {}, deps(sessions(), { pid: 999998 })), /another run is active/);
  assert.deepEqual(stopRun(root), { ok: true, message: "stop requested" });
  writeRun(root, { pid: 999999 });
  assert.match(await statusOut(root), /^run r1: stale /);
});

test("run status: a crashed run shows its reason and the pending restart", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "crashed", reason: "error: EPERM: operation not permitted, rename", pid: 999999 });
  assert.match(await statusOut(root), /^run r1: crashed \(error: EPERM: operation not permitted, rename\)\n/);
  writeRun(root, { restart: { n: 2, max: 5, at: "2026-12-05T01:02:00.000Z" }, supervisorPid: process.pid });
  assert.match(await statusOut(root), /^run r1: crashed \(error: EPERM: operation not permitted, rename; restart 2 of 5 at 2026-12-05T01:02:00\.000Z\)\n/);
});

test("dashboard: a run whose engine is gone is stale with the reason, and the flow is not a running one", (t) => {
  const root = project(t);
  const beat = new Date("2026-12-05T01:50:27Z");
  writeRun(root, { id: "r1", status: "running", pid: 999999, startedAt: "2026-12-05T01:21:00.000Z", current: { task: "001", step: "review" } }, beat);
  const data = collect(root, new Date("2026-12-05T06:53:00Z"));
  assert.equal(data.run.status, "stale");
  assert.match(data.run.reason, /the engine \(pid 999999\) is gone/);
  assert.equal(data.run.endedAt, beat.toISOString());
  assert.equal(data.run.stalled, false);
  assert.notEqual(data.flow.mode, "run");
});

test("dashboard: a live run is running; a crashed run shows crashed and its reason", (t) => {
  const root = project(t);
  const now = new Date();
  writeRun(root, { id: "r1", status: "running", pid: process.pid, startedAt: now.toISOString() }, now);
  assert.equal(collect(root, now).run.status, "running");
  writeRun(root, { status: "crashed", reason: "error: boom", endedAt: now.toISOString() }, now);
  const data = collect(root, now);
  assert.equal(data.run.status, "crashed");
  assert.equal(data.run.reason, "error: boom");
  assert.equal(data.run.restartPending, false);
  writeRun(root, { restart: { n: 1, max: 5, at: "2026-12-05T01:00:45.000Z" }, supervisorPid: process.pid }, now);
  const waiting = collect(root, now).run;
  assert.equal(waiting.restartPending, true, "the page keeps Stop usable while a restart is pending");
  assert.equal(waiting.reason, "error: boom; restart 1 of 5 at 2026-12-05T01:00:45.000Z");
});

// ---------- 5. full drive ----------

test("disk full: the run stops before the first step with a clear reason", async (t) => {
  const root = project(t);
  const s = sessions();
  const d = deps(s, { freeBytes: () => 10 * MB });
  const r = await runEngine(root, {}, d);
  assert.equal(r.status, "stopped");
  assert.equal(r.reason, "disk full: 10 MB free on the project's drive, 500 MB needed (run.minFreeMb)");
  assert.deepEqual(s.lines(), []);
  assert.equal(readRun(root).reason, r.reason);
  assert.match(d.notes[0].body, /disk full/);
  assert.equal(git(root, "branch", "--show-current"), "main", "no task branch was started");
});

test("disk full: a drive that fills up mid-run stops the run before the next step", async (t) => {
  const root = project(t, { run: { minFreeMb: 50 } });
  let free = 60 * MB;
  const s = sessions((o) => {
    if (o.step === "implement") free = 49 * MB;
    return {};
  });
  const r = await runEngine(root, {}, deps(s, { freeBytes: () => free }));
  assert.deepEqual(s.lines(), ["implement 001"]);
  assert.equal(r.reason, "disk full: 49 MB free on the project's drive, 50 MB needed (run.minFreeMb)");
  assert.equal(readRun(root).current.step, "review", "the next run continues from the open step");
});

test("disk full: run.minFreeMb 0 turns the check off; an unknown free space is not a stop", async (t) => {
  const root = project(t, { run: { minFreeMb: 0 } });
  assert.equal((await runEngine(root, { once: true }, deps(sessions(), { freeBytes: () => 0 }))).reason, "task done (once)");
  const other = project(t);
  assert.equal((await runEngine(other, { once: true }, deps(sessions(), { freeBytes: () => null }))).reason, "task done (once)");
});

test("freeBytes reads the free space of the project's drive", (t) => {
  const n = freeBytes(project(t));
  assert.ok(Number.isFinite(n) && n > 0, String(n));
});

// ---------- 6. files left by read-only sessions ----------

test("a file a review session writes into the repository is removed, a tracked file it changes is restored, and the task merges", async (t) => {
  const root = project(t);
  const claude = fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8");
  const s = sessions((o, _n, r) => {
    if (o.step !== "review") return {};
    fs.writeFileSync(path.join(r, "gate013.log"), "gate output\n");
    fs.mkdirSync(path.join(r, "tmp-review"), { recursive: true });
    fs.writeFileSync(path.join(r, "tmp-review", "diff.txt"), "x\n");
    fs.appendFileSync(path.join(r, "CLAUDE.md"), "scribble\n");
    return {};
  });
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.equal(readRun(root).tasks[0].result, "merged");
  assert.equal(fs.existsSync(path.join(root, "gate013.log")), false);
  assert.equal(fs.existsSync(path.join(root, "tmp-review")), false);
  // git may check the file out again with CRLF (core.autocrlf on Windows).
  const lf = (s) => s.replace(/\r\n/g, "\n");
  assert.equal(lf(fs.readFileSync(path.join(root, "CLAUDE.md"), "utf8")), lf(claude));
  const keptIn = `.darkforge/runs/${readRun(root).id}/stray/review-001-1`;
  assert.deepEqual(readRun(root).cleaned, [{ task: "001", step: "review", paths: ["CLAUDE.md", "gate013.log", "tmp-review/"], keptIn }]);
  // Nothing is deleted: the session's files and its version of the tracked file are kept outside the tree.
  assert.equal(fs.readFileSync(path.join(root, keptIn, "gate013.log"), "utf8"), "gate output\n");
  assert.equal(fs.readFileSync(path.join(root, keptIn, "tmp-review", "diff.txt"), "utf8"), "x\n");
  assert.match(fs.readFileSync(path.join(root, keptIn, "CLAUDE.md"), "utf8"), /scribble\n$/);
  assert.ok(fs.readFileSync(r.summaryFile, "utf8").includes(`## Files a read-only session left\n\n- 001 review: CLAUDE.md, gate013.log, tmp-review/ (moved to ${keptIn})`));
});

test("a reviewer that approves and lists a blocking defect is asked once to restate its verdict", async (t) => {
  const root = project(t);
  const CONFLICT = "APPROVED\n- src/a.js:10 - empty input crashes - blocking\nALL CHECKS PASSED";
  const prompts = [];
  const s = sessions((o, n) => {
    if (o.step !== "review") return {};
    prompts.push({ prompt: o.prompt, resume: o.resume });
    return prompts.length === 1 ? { reportText: CONFLICT, sessionId: "rev-1" } : {};
  });
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "review 001"]);
  assert.equal(prompts[1].resume, "rev-1");
  assert.match(prompts[1].prompt, /APPROVED.*blocking/s);
});

test("a reviewer that keeps approving with a blocking defect sends the task to a fix round", async (t) => {
  const root = project(t);
  const CONFLICT = "APPROVED\n- src/a.js:10 - empty input crashes - blocking\nALL CHECKS PASSED";
  let reviews = 0;
  const s = sessions((o) => (o.step === "review" && ++reviews <= 2 ? { reportText: CONFLICT } : {}));
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "review 001", "fix 001", "review 001"]);
  assert.match(readRun(root).tasks[0].fixes[0].why, /src\/a\.js:10/);
});

test("a gate skeleton that still has placeholder steps stops the run before any session", async (t) => {
  const root = project(t);
  fs.mkdirSync(path.join(root, "scripts"), { recursive: true });
  fs.writeFileSync(path.join(root, "scripts", "check.sh"), 'step build not_configured # GATE_NOT_CONFIGURED\necho "ALL CHECKS PASSED"\n');
  const cfg = path.join(root, ".darkforge", "config.json");
  const c = JSON.parse(fs.readFileSync(cfg, "utf8"));
  c.gate.command = { windows: "bash scripts/check.sh", unix: "bash scripts/check.sh" };
  fs.writeFileSync(cfg, JSON.stringify(c, null, 2));
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "skeleton gate");
  const s = sessions();
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.status, "stopped");
  assert.match(r.reason, /^gate not configured: scripts\/check\.sh/);
  assert.deepEqual(s.lines(), []);
});

test("cleanup after a read-only session leaves alone what was there before it", async (t) => {
  const root = project(t, { run: { autonomy: "ask" } });
  const s = sessions((o, _n, r) => {
    if (o.step === "implement") fs.writeFileSync(path.join(r, "notes.txt"), "the builder forgot to commit this\n");
    if (o.step === "review") fs.writeFileSync(path.join(r, "gate013.log"), "gate output\n");
    return {};
  });
  await runEngine(root, {}, deps(s));
  // notes.txt makes the tree dirty, so finish refuses and the task is set aside with it in the wip commit.
  const files = git(root, "show", "--name-only", "--format=", "task/001-one").split(/\r?\n/).filter(Boolean);
  assert.ok(files.includes("notes.txt"), files.join(", "));
  assert.ok(!files.includes("gate013.log"), files.join(", "));
  assert.deepEqual(readRun(root).cleaned, [{ task: "001", step: "review", paths: ["gate013.log"], keptIn: `.darkforge/runs/${readRun(root).id}/stray/review-001-1` }]);
  assert.match(readRun(root).skipped[0].reason, /notes\.txt/);
});
