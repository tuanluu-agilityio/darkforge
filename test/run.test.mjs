import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resetRunner } from "../scripts/lib/exec.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { appendRecord } from "../scripts/lib/ledger.mjs";
import { readRun, runEngine, runLock, writeRun } from "../scripts/lib/run.mjs";
import { main } from "../scripts/darkforge.mjs";

afterEach(() => resetRunner());

const PLAN =
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
  "| 001 | One | none | low | builder/sonnet | reviewer/opus | works | t1 |\n| 002 | Two | 001 | low | builder/sonnet | reviewer/opus | works | t2 |\n";
const header = (id, slug) => `Agent: builder · Model: sonnet · Branch: task/${id}-${slug} · Reviewer: reviewer/opus · Risk: low`;

function git(root, ...args) {
  const r = spawnSync("git", args, { cwd: root, encoding: "utf8" });
  assert.equal(r.status, 0, `git ${args.join(" ")}: ${r.stderr}`);
  return r.stdout.trim();
}

/** Real git repo, no remote unless given; plan P1 done; packages 001 and 002; passing gate. */
function project(t, { git: gitCfg = { remote: null, prFlow: false }, run = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df run "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  git(root, "init", "-q", "--template=");
  git(root, "symbolic-ref", "HEAD", "refs/heads/main");
  git(root, "config", "user.name", "t");
  git(root, "config", "user.email", "t@example.com");
  git(root, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(root, "check.js"), 'console.log("ALL CHECKS PASSED")\n');
  applyInit(root, {
    config: { project: { name: "run" }, gate: { command: { windows: "node check.js", unix: "node check.js" } }, git: gitCfg, run },
  });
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

/** Fake session runner: script(opts, n) -> partial result. Records every call. */
function sessions(script = () => ({})) {
  const calls = [];
  const fn = async (root, opts) => {
    calls.push({ step: opts.step, task: opts.task, model: opts.model, resume: opts.resume ?? null, readOnly: !!opts.readOnly, prompt: opts.prompt, agent: opts.agent ?? null, role: opts.role });
    const base = { code: 0, timedOut: false, sessionId: `s-${opts.step}-${opts.task}-${calls.length}`, usage: null, limitHit: false, authError: false, quota: null };
    const scripted = script(opts, calls.length, root) ?? {};
    const reportText = scripted.reportText ?? (opts.step === "review" ? APPROVED : DONE);
    return { ...base, reportText, ...scripted };
  };
  fn.calls = calls;
  fn.lines = () => calls.map((c) => `${c.step} ${c.task}`);
  return fn;
}

const deps = (runSession, extra = {}) => {
  const notes = [];
  const d = { runSession, notify: (title, body) => notes.push({ title, body }), now: () => new Date("2026-12-01T10:00:00Z"), pid: process.pid, ...extra };
  d.notes = notes;
  return d;
};

test("once runs one task to merged", async (t) => {
  const root = project(t);
  const s = sessions();
  const d = deps(s);
  const r = await runEngine(root, { once: true }, d);
  assert.deepEqual(s.lines(), ["implement 001", "review 001"]);
  assert.equal(r.reason, "task done (once)");
  assert.equal(r.status, "done");
  const run = readRun(root);
  assert.equal(run.tasks[0].id, "001");
  assert.equal(run.tasks[0].result, "merged");
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.match(git(root, "log", "--oneline", "-3"), /Merge task\/001-one/);
  assert.equal(d.notes.length, 1);
  assert.ok(fs.existsSync(r.summaryFile));
});

test("phase runs until phase-review", async (t) => {
  const root = project(t);
  const s = sessions();
  const r = await runEngine(root, {}, deps(s));
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "implement 002", "review 002"]);
  assert.equal(r.reason, "phase done");
  // git may check the file out with CRLF (core.autocrlf on Windows).
  assert.match(fs.readFileSync(path.join(root, "memory-bank", "activeContext.md"), "utf8").replace(/\r\n/g, "\n"), /## Next\n\nphase-review P1/);
});

test("implement session gets the package prompt, review is read-only", async (t) => {
  const root = project(t);
  const s = sessions();
  await runEngine(root, { once: true }, deps(s));
  assert.equal(s.calls[0].prompt, "Implement docs/tasks/001-one.md on branch task/001-one.");
  assert.equal(s.calls[0].model, "sonnet");
  assert.equal(s.calls[0].agent, "builder");
  assert.equal(s.calls[1].readOnly, true);
  assert.equal(s.calls[1].model, "opus");
  assert.equal(s.calls[1].prompt, "Review branch task/001-one against docs/tasks/001-one.md. Base ref: main.");
});

test("live pid refuses", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r0", status: "running", pid: process.pid });
  await assert.rejects(runEngine(root, {}, deps(sessions(), { pid: 999999 })), /another run is active \(pid \d+\)/);
  assert.equal(runLock(root).held, true);
});

test("stale run.json with dead pid resumes current task", async (t) => {
  const root = project(t);
  const s0 = sessions();
  // Start task 001 and stop after implement, as a crash would.
  await runEngine(root, { once: true }, deps(sessions((o) => (o.step === "review" ? { limitHit: true } : {}))));
  assert.equal(readRun(root).current.task, "001");
  writeRun(root, { status: "running", pid: 999999 });
  assert.equal(runLock(root).stale, true);
  const s = sessions();
  await runEngine(root, { once: true }, deps(s));
  assert.equal(s.lines()[0], "review 001");
  void s0;
});

test("budget reached stops between sessions", async (t) => {
  const root = project(t);
  const s = sessions((o) => {
    if (o.step === "implement") appendRecord(root, { at: "x", task: "001", phase: "implement", kind: "run", agent: "builder", model: "m", tokens: 150 });
    return {};
  });
  const r = await runEngine(root, { budget: 100 }, deps(s));
  assert.equal(r.reason, "budget reached");
  assert.deepEqual(s.lines(), ["implement 001"]);
});

test("usage limit stops at once", async (t) => {
  const root = project(t);
  const s = sessions((o) => (o.step === "implement" ? { limitHit: true, quota: { status: "rejected", resetsAt: 1796119800 } } : {}));
  const d = deps(s);
  const r = await runEngine(root, {}, d);
  assert.equal(r.reason, "usage limit");
  assert.equal(r.status, "stopped");
  assert.deepEqual(s.lines(), ["implement 001"]);
  assert.match(d.notes[0].body, /usage limit/);
});

test("authentication error stops at once", async (t) => {
  const root = project(t);
  const r = await runEngine(root, {}, deps(sessions(() => ({ authError: true }))));
  assert.equal(r.reason, "authentication failed");
});

test("prFlow without allowPush refuses before any session", async (t) => {
  const root = project(t, { git: { remote: "origin", prFlow: true } });
  const s = sessions();
  const r = await runEngine(root, {}, deps(s));
  assert.equal(r.reason, "needs push permission");
  assert.deepEqual(s.calls, []);
});

test("remote without prFlow runs in local mode", async (t) => {
  const root = project(t, { git: { remote: "origin", prFlow: false } });
  const s = sessions();
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)", r.summary);
  assert.match(git(root, "log", "--oneline", "-3"), /Merge task\/001-one/);
  const summary = fs.readFileSync(r.summaryFile, "utf8");
  assert.match(summary, /git push origin main/);
});

test("stop request ends after current session", async (t) => {
  const root = project(t);
  const s = sessions((o) => {
    if (o.step === "implement") {
      fs.mkdirSync(path.join(root, ".darkforge", "run-requests"), { recursive: true });
      fs.writeFileSync(path.join(root, ".darkforge", "run-requests", "1-stop.json"), JSON.stringify({ action: "stop" }));
    }
    return {};
  });
  const r = await runEngine(root, {}, deps(s));
  assert.equal(r.reason, "stopped by owner");
  assert.deepEqual(s.lines(), ["implement 001"]);
  assert.deepEqual(fs.readdirSync(path.join(root, ".darkforge", "run-requests")), []);
});

test("summary has result, how to try, evidence, decisions, skipped, reason", async (t) => {
  const root = project(t);
  const r = await runEngine(root, { once: true }, deps(sessions((o) => (o.step === "implement" ? { reportText: "DONE\nDecisions: use CSV\nHow to try: open /sum" } : {}))));
  const s = fs.readFileSync(r.summaryFile, "utf8");
  for (const want of ["## Tasks", "001 One: merged", "How to try: open /sum", "Evidence: gate ALL CHECKS PASSED; tests: t1", "Decisions: use CSV", "## Automatic decisions", "## Skipped", "Reason: task done (once)"]) {
    assert.ok(s.includes(want), `summary lacks "${want}":\n${s}`);
  }
  assert.match(fs.readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8"), /\| use CSV \| 001 \|/);
});

test("cli status prints current step", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r9", status: "stopped", reason: "usage limit", current: { task: "002", step: "review", round: 1 }, spent: 1200, budget: 5000, skipped: [] });
  let out = "";
  const code = await main(["run", "status"], { cwd: root, stdout: (x) => (out += x), stderr: () => {} });
  assert.equal(code, 0);
  assert.match(out, /run r9: stopped \(usage limit\)/);
  assert.match(out, /task 002, step review, round 1/);
  assert.match(out, /tokens 1200 of 5000/);
});

test("cli stop writes a stop request", async (t) => {
  const root = project(t);
  const code = await main(["run", "stop"], { cwd: root, stdout: () => {}, stderr: () => {} });
  assert.equal(code, 0);
  const files = fs.readdirSync(path.join(root, ".darkforge", "run-requests"));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "run-requests", files[0]), "utf8")).action, "stop");
});
