import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resetRunner } from "../scripts/lib/exec.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { beginTask } from "../scripts/lib/flow.mjs";
import { nextTask } from "../scripts/lib/next.mjs";
import { addQuestion } from "../scripts/lib/runmemory.mjs";
import { appendRecord } from "../scripts/lib/ledger.mjs";
import { readRun, runEngine, runLock, writeRun } from "../scripts/lib/run.mjs";
import { readRunEvents } from "../scripts/lib/runevents.mjs";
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
    calls.push({ step: opts.step, task: opts.task, model: opts.model, effort: opts.effort ?? null, resume: opts.resume ?? null, readOnly: !!opts.readOnly, allow: opts.allow ?? null, prompt: opts.prompt, agent: opts.agent ?? null, role: opts.role, systemText: opts.systemText });
    const base = { code: 0, timedOut: false, sessionId: `s-${opts.step}-${opts.task}-${calls.length}`, usage: null, limitHit: false, authError: false, quota: null };
    const scripted = script(opts, calls.length, root) ?? {};
    const reportText = scripted.reportText ?? (opts.step === "review" ? APPROVED : DONE);
    return { ...base, reportText, ...scripted };
  };
  fn.calls = calls;
  fn.lines = () => calls.map((c) => `${c.step} ${c.task ?? "-"}`);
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
  assert.match(s.calls[1].prompt, /^Review branch task\/001-one against docs\/tasks\/001-one\.md\. Base ref: main\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\. Do not run it again\.$/);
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
      fs.writeFileSync(path.join(root, ".darkforge", "run-requests", `${Date.now()}-aa-stop.json`), JSON.stringify({ action: "stop" }));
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
  writeRun(root, { id: "r1", status: "running", pid: process.pid });
  const code = await main(["run", "stop"], { cwd: root, stdout: () => {}, stderr: () => {} });
  assert.equal(code, 0);
  const files = fs.readdirSync(path.join(root, ".darkforge", "run-requests"));
  assert.equal(files.length, 1);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "run-requests", files[0]), "utf8")).action, "stop");
});

// ---------- Task 9: fix rounds, escalation, decide or skip ----------

const CHANGES = "CHANGES REQUIRED\n- src/one.js:3 — sum('1',2) gives '12' — blocking\nCHECK FAILED: t1";
const mbText = (root, f) => fs.readFileSync(path.join(root, "memory-bank", f), "utf8").replace(/\r\n/g, "\n");
let reqN = 0;
const request = (root, body) => {
  fs.mkdirSync(path.join(root, ".darkforge", "run-requests"), { recursive: true });
  fs.writeFileSync(path.join(root, ".darkforge", "run-requests", `${Date.now()}-${++reqN}-${body.action}.json`), JSON.stringify(body));
};

test("one fix round then approved", async (t) => {
  const root = project(t);
  let reviews = 0;
  const s = sessions((o) => (o.step === "review" ? { reportText: ++reviews === 1 ? CHANGES : APPROVED } : {}));
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "fix 001", "review 001"]);
  assert.equal(s.calls[2].resume, "s-implement-001-1");
  assert.match(s.calls[2].prompt, /^Fix these blocking defects:\n- src\/one\.js:3/);
  assert.equal(s.calls[3].resume, "s-review-001-2");
  assert.match(s.calls[3].prompt, /^Re-check only these defects and the commits after [0-9a-f]{7,}\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\./);
  assert.equal(readRun(root).tasks[0].rounds, 1);
});

test("escalates effort, then model", async (t) => {
  const root = project(t);
  const s = sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}));
  const r = await runEngine(root, {}, deps(s));
  const fixes = s.calls.filter((c) => c.step === "fix");
  assert.deepEqual(fixes.map((c) => [c.model, c.effort, c.resume !== null]), [
    ["sonnet", "medium", true], ["sonnet", "medium", true], ["sonnet", "high", true], ["opus", "high", false],
  ]);
  assert.equal(r.reason, "nothing runnable");
});

/** The project of project(), with config changes written over .darkforge/config.json and committed. */
function withConfig(root, change) {
  const file = path.join(root, ".darkforge", "config.json");
  const c = JSON.parse(fs.readFileSync(file, "utf8"));
  change(c);
  fs.writeFileSync(file, JSON.stringify(c, null, 2) + "\n");
  git(root, "commit", "-qam", "config");
  return root;
}

test("effort at max raises the model at round 3", async (t) => {
  const root = withConfig(project(t), (c) => (c.routing.low.implementer.effort = "max"));
  const s = sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}));
  await runEngine(root, {}, deps(s));
  const fixes = s.calls.filter((c) => c.step === "fix").map((c) => [c.model, c.effort, c.resume !== null]);
  assert.deepEqual(fixes.slice(2), [["opus", "max", false], ["opus", "max", true]]);
});

test("nothing left to raise: the rounds run as plain fix rounds, then the owner is asked", async (t) => {
  const root = withConfig(project(t), (c) => {
    c.routing.low.implementer.effort = "max";
    c.models.tiers = ["haiku", "sonnet"];
  });
  const s = sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}));
  await runEngine(root, {}, deps(s));
  const fixes = s.calls.filter((c) => c.step === "fix" && c.task === "001");
  assert.deepEqual(fixes.map((c) => [c.model, c.effort, c.resume !== null]), Array(4).fill(["sonnet", "max", true]));
  assert.equal(readRun(root).skipped[0].q, "Q-01");
});

test("a resumed run keeps the raised effort", async (t) => {
  const root = project(t);
  let fixes = 0;
  const s = sessions((o) => {
    if (o.step === "fix" && ++fixes === 3) {
      fs.mkdirSync(path.join(root, ".darkforge", "run-requests"), { recursive: true });
      fs.writeFileSync(path.join(root, ".darkforge", "run-requests", `${Date.now()}-aa-stop.json`), JSON.stringify({ action: "stop" }));
    }
    return o.step === "review" ? { reportText: CHANGES } : {};
  });
  const first = await runEngine(root, {}, deps(s));
  assert.equal(first.reason, "stopped by owner");
  assert.equal(readRun(root).current.effort, "high");
  const s2 = sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}));
  await runEngine(root, {}, deps(s2));
  const next = s2.calls.find((c) => c.step === "fix");
  assert.deepEqual([next.model, next.effort], ["opus", "high"]);
});

test("reviewers get their effort; the security review gets routing.high.reviewer.effort", async (t) => {
  const root = withConfig(project(t), (c) => (c.routing.high.reviewer.effort = "xhigh"));
  const s = sessions((o) => (o.step === "review" && o.agent === "reviewer" ? { reportText: "APPROVED\nESCALATE: security - paths\nALL CHECKS PASSED" } : {}));
  await runEngine(root, { once: true }, deps(s, { warn: () => {} }));
  const reviews = s.calls.filter((c) => c.step === "review");
  assert.deepEqual(reviews.map((c) => [c.agent, c.effort]), [["reviewer", "medium"], ["security-reviewer", "xhigh"]]);
  assert.equal(s.calls[0].effort, "medium");
});

test("the summary names models as model/effort", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions()));
  assert.ok(readRun(root).tasks[0].models.includes("sonnet/medium"), readRun(root).tasks[0].models.join(", "));
});

test("fix rounds exhausted skips the task", async (t) => {
  const root = project(t);
  await runEngine(root, {}, deps(sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}))));
  const run = readRun(root);
  assert.equal(run.skipped[0].task, "001");
  assert.match(run.skipped[0].reason, /fix rounds exhausted/);
  assert.equal(run.skipped[0].q, "Q-01");
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal(git(root, "log", "-1", "--format=%s", "main"), "docs: Q-01 waiting on owner (task 001)");
  assert.match(mbText(root, "activeContext.md"), /\| Q-01 \| .*fix rounds exhausted.* \| 001 \|/);
});

/**
 * A gate that fails while .darkforge/offsets/gate-fail exists; with atFinish, only on the memory-bank commit task finish
 * makes, so Node's gate before the review passes and the one in finish fails. A fix session removes the marker.
 */
function gateScript(root, { atFinish = false } = {}) {
  const when = atFinish ? ' && /memory bank$/.test(require("child_process").execSync("git log -1 --format=%s").toString().trim())' : "";
  fs.writeFileSync(path.join(root, "check.js"), `const fs=require("fs"); if (fs.existsSync(".darkforge/offsets/gate-fail")${when}) { console.log("CHECK FAILED: lint"); process.exit(1) } console.log("ALL CHECKS PASSED")\n`);
  git(root, "commit", "-qam", "gate script");
  fs.mkdirSync(path.join(root, ".darkforge", "offsets"), { recursive: true });
  fs.writeFileSync(path.join(root, ".darkforge", "offsets", "gate-fail"), "");
  return (o) => {
    if (o.step === "fix") fs.rmSync(path.join(root, ".darkforge", "offsets", "gate-fail"), { force: true });
    return {};
  };
}

test("gate failure in finish runs one fix round", async (t) => {
  const root = project(t);
  const s = sessions(gateScript(root, { atFinish: true }));
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)", JSON.stringify(readRun(root).skipped));
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "fix 001", "review 001"]);
  assert.match(s.calls[2].prompt, /CHECK FAILED: lint/);
});

test("gate failure before review goes straight to a fix round", async (t) => {
  const root = project(t);
  const s = sessions(gateScript(root));
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)", JSON.stringify(readRun(root).skipped));
  assert.deepEqual(s.lines(), ["implement 001", "fix 001", "review 001"]);
  assert.match(s.calls[1].prompt, /CHECK FAILED: lint/);
  assert.match(s.calls[2].prompt, /^Review branch task\/001-one against docs\/tasks\/001-one\.md\. Base ref: main\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\. Do not run it again\.$/);
  assert.equal(s.calls[2].resume, null);
  assert.equal(readRun(root).tasks[0].rounds, 1);
});

test("a fix whose gate fails is checked by the gate again, and the review re-checks the first defects", async (t) => {
  const root = project(t);
  let reviews = 0;
  let fixes = 0;
  const s = sessions((o) => {
    if (o.step === "fix" && ++fixes === 1) {
      fs.mkdirSync(path.join(root, ".darkforge", "offsets"), { recursive: true });
      fs.writeFileSync(path.join(root, ".darkforge", "offsets", "gate-fail"), "");
    }
    if (o.step === "fix" && fixes === 2) fs.rmSync(path.join(root, ".darkforge", "offsets", "gate-fail"), { force: true });
    return o.step === "review" ? { reportText: ++reviews === 1 ? CHANGES : APPROVED } : {};
  });
  fs.writeFileSync(path.join(root, "check.js"), 'const fs=require("fs"); if (fs.existsSync(".darkforge/offsets/gate-fail")) { console.log("CHECK FAILED: lint"); process.exit(1) } console.log("ALL CHECKS PASSED")\n');
  git(root, "commit", "-qam", "gate script");
  await runEngine(root, { once: true }, deps(s));
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "fix 001", "fix 001", "review 001"]);
  assert.match(s.calls[3].prompt, /CHECK FAILED: lint/);
  assert.match(s.calls[4].prompt, /src\/one\.js:3/, "the review defects are re-checked after the gate fix");
});

test("a run stopped during a fix session gates the fix before its review", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "check.js"), 'const fs=require("fs"); if (fs.existsSync(".darkforge/offsets/gate-fail")) { console.log("CHECK FAILED: lint"); process.exit(1) } console.log("ALL CHECKS PASSED")\n');
  git(root, "commit", "-qam", "gate script");
  let reviews = 0;
  const flag = path.join(root, ".darkforge", "offsets", "gate-fail");
  const s = sessions((o, n, r) => {
    if (o.step === "review") return { reportText: ++reviews === 1 ? CHANGES : APPROVED };
    if (o.step === "fix") {
      // The fix breaks the gate with a new commit, then the session hits the usage limit.
      git(r, "commit", "-q", "--allow-empty", "-m", "fix that breaks the gate");
      fs.mkdirSync(path.dirname(flag), { recursive: true });
      fs.writeFileSync(flag, "");
      return { limitHit: true };
    }
    return {};
  });
  assert.equal((await runEngine(root, { once: true }, deps(s))).reason, "usage limit");
  const s2 = sessions((o) => {
    if (o.step === "fix") fs.rmSync(flag, { force: true });
    return {};
  });
  await runEngine(root, { once: true }, deps(s2));
  assert.equal(s2.lines()[0], "fix 001", "the resumed fix went to review without Node's gate");
  assert.match(s2.calls[0].prompt, /CHECK FAILED: lint/);
});

test("review prompts carry the gate result and never ask for the gate", async (t) => {
  const root = project(t);
  let reviews = 0;
  const s = sessions((o) => (o.step === "review" ? { reportText: ++reviews === 1 ? CHANGES : APPROVED } : {}));
  await runEngine(root, { once: true }, deps(s));
  const prompts = s.calls.filter((c) => c.step === "review").map((c) => c.prompt);
  assert.match(prompts[0], /The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\. Do not run it again\./);
  assert.match(prompts[1], /^Re-check only these defects and the commits after [0-9a-f]{7,}\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\./);
  for (const p of prompts) assert.doesNotMatch(p, /run the gate once/);
});

test("finish still records the task after Node's gate", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions()));
  assert.match(onMain(root, "progress.md"), /\| 001 \| task\/001-one \|.*\| done \|/);
  assert.equal(fs.existsSync(path.join(root, ".darkforge", "gate.json")) && JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "gate.json"), "utf8")).ok, true);
});

test("question decided continues the task", async (t) => {
  const root = project(t);
  let impl = 0;
  const s = sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: error text for empty input? A 'required' or B 'missing'" : DONE };
    if (o.step === "decide") return { reportText: "DECIDED: A 'required'\nReason: matches src/validate.js\nAlternatives: B\nAssumptions: English" };
    return {};
  });
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "decide 001", "implement 001", "review 001"]);
  const decide = s.calls[1];
  assert.equal(decide.readOnly, true);
  assert.equal(decide.model, "opus");
  assert.equal(decide.role, "decider");
  assert.match(decide.prompt, /error text for empty input/);
  assert.match(decide.prompt, /docs\/tasks\/001-one\.md/);
  assert.match(decide.prompt, /NEEDS OWNER:/);
  assert.equal(s.calls[2].resume, "s-implement-001-1");
  assert.match(s.calls[2].prompt, /^Owner policy decision D-001: A 'required'\. Continue\./);
  assert.match(mbText(root, "decisions.md"), /\| D-001 \| .* \| \(auto, pending owner\) A 'required'\./);
  assert.deepEqual(readRun(root).autoDecisions.map((d) => [d.id, d.task, d.state]), [["D-001", "001", "pending"]]);
});

test("a task's decider gets the spec's never-decide rule; without a spec it does not", async (t) => {
  for (const spec of [true, false]) {
    const root = project(t);
    if (spec) {
      fs.writeFileSync(path.join(root, "docs", "spec.md"), "# Spec\n\n## Decision rights\n\n- Never decide alone: file formats the user sees\n");
      spawnSync("git", ["add", "docs/spec.md"], { cwd: root });
      spawnSync("git", ["commit", "-q", "-m", "spec"], { cwd: root });
    }
    const s = sessions((o) => {
      if (o.step === "implement") return { reportText: "QUESTION: export as csv or json?" };
      if (o.step === "decide") return { reportText: "NEEDS OWNER: the export format is on the never-decide list" };
      return {};
    });
    const r = await runEngine(root, {}, deps(s));
    assert.equal(r.reason, "nothing runnable");
    const decide = s.calls.find((c) => c.step === "decide");
    const rule = /Never decide anything on the list `Never decide alone` in docs\/spec\.md\./;
    if (spec) assert.match(decide.systemText, rule);
    else assert.doesNotMatch(decide.systemText, rule);
    assert.match(decide.systemText, /^You make one decision for an unattended darkforge run/);
    assert.deepEqual(readRun(root).skipped.map((x) => [x.task, x.q]), [["001", "Q-01"]]);
  }
});

test("question needs owner skips task and dependents", async (t) => {
  const root = project(t);
  const s = sessions((o) => {
    if (o.step === "implement") return { reportText: "QUESTION: which payment provider?" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: a provider contract is a business decision" };
    return {};
  });
  const r = await runEngine(root, {}, deps(s));
  assert.equal(r.reason, "nothing runnable");
  assert.deepEqual(s.lines(), ["implement 001", "decide 001"]);
  const summary = fs.readFileSync(r.summaryFile, "utf8");
  assert.match(summary, /- 001: .*a provider contract is a business decision.* \(Q-01\)/);
});

test("ask autonomy never runs a decision session", async (t) => {
  const root = project(t, { run: { autonomy: "ask" } });
  const s = sessions((o) => (o.step === "implement" ? { reportText: "QUESTION: A or B?" } : {}));
  const r = await runEngine(root, {}, deps(s));
  assert.deepEqual(s.lines(), ["implement 001"]);
  assert.equal(r.reason, "nothing runnable");
});

test("session timeout skips the task as BLOCKED: timeout", async (t) => {
  const root = project(t);
  const r = await runEngine(root, {}, deps(sessions((o) => (o.step === "implement" ? { timedOut: true, reportText: "" } : {}))));
  assert.match(readRun(root).skipped[0].reason, /timeout/);
  assert.equal(r.reason, "nothing runnable");
});

test("answer request un-skips and resumes with the answer", async (t) => {
  const root = project(t);
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: "QUESTION: which provider?" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: business call" };
    return {};
  })));
  request(root, { action: "answer", q: "Q-01", text: "use Stripe" });
  const s = sessions();
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)", JSON.stringify(readRun(root).skipped));
  assert.equal(s.lines()[0], "implement 001");
  assert.match(s.calls[0].prompt, /Owner answer to Q-01: use Stripe\. The branch already has your earlier commits; continue from them\./);
  assert.doesNotMatch(mbText(root, "activeContext.md"), /\| Q-01 \|/);
  assert.match(mbText(root, "decisions.md"), /Answer to Q-01: use Stripe/);
});

test("reject while current goes into next fix prompt", async (t) => {
  const root = project(t);
  let impl = 0;
  let reviews = 0;
  const s = sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B?" : DONE };
    if (o.step === "decide") return { reportText: "DECIDED: A\nReason: fits" };
    if (o.step === "review" && ++reviews === 1) request(root, { action: "decision", id: "D-001", verdict: "reject", note: "use B" });
    return {};
  });
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  const fix = s.calls.find((c) => c.step === "fix");
  assert.ok(fix, s.lines().join(", "));
  assert.match(fix.prompt, /Owner rejected D-001: use B/);
  assert.match(mbText(root, "decisions.md"), /\(auto, rejected: use B\) A/);
});

test("reject after merge writes a follow-up package first", async (t) => {
  const root = project(t);
  let impl = 0;
  await runEngine(root, { once: true }, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B?" : DONE };
    if (o.step === "decide") return { reportText: "DECIDED: A\nReason: fits" };
    return {};
  })));
  request(root, { action: "decision", id: "D-001", verdict: "reject", note: "use B" });
  const s = sessions((o, n, r) => {
    if (o.step === "package") {
      fs.writeFileSync(path.join(r, "docs", "tasks", "003-change-d-001.md"), `# Task 003: Change D-001\n\n${header("003", "change-d-001")}\n`);
      fs.appendFileSync(path.join(r, "docs", "plans", "phase-1-core.md"), "| 003 | Change D-001 | 001 | low | builder/sonnet | reviewer/opus | B used | t3 |\n");
      return { reportText: "DONE" };
    }
    return {};
  });
  const r = await runEngine(root, {}, deps(s));
  assert.equal(s.lines()[0], "package -");
  // A plain run keeps its package writer as it was: no allowed paths.
  assert.equal(s.calls[0].allow, null);
  assert.match(s.calls[0].prompt, /docs\/tasks\/003-/);
  assert.match(s.calls[0].prompt, /D-001/);
  assert.match(s.calls[0].prompt, /use B/);
  assert.ok(s.lines().includes("implement 003"), s.lines().join(", "));
  assert.equal(r.reason, "phase done");
});

test("package-only writes the follow-up and stops", async (t) => {
  const root = project(t);
  let impl = 0;
  await runEngine(root, { once: true }, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B?" : DONE };
    if (o.step === "decide") return { reportText: "DECIDED: A\nReason: fits" };
    return {};
  })));
  request(root, { action: "decision", id: "D-001", verdict: "reject", note: "use B" });
  const s = sessions();
  const r = await runEngine(root, { packageOnly: true }, deps(s));
  assert.deepEqual(s.lines(), ["package -"]);
  assert.equal(r.reason, "follow-up written");
  assert.equal(r.status, "done");
});

test("cli accepts --package-only", async (t) => {
  const root = project(t);
  let err = "";
  const code = await main(["run", "--package-only", "--bogus"], { cwd: root, stdout: () => {}, stderr: (x) => (err += x) });
  assert.equal(code, 1);
  assert.match(err, /--package-only/);
});

// ---------- engine review fixes ----------

const PLAN_INDEP =
  "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
  "| 001 | One | none | low | builder/sonnet | reviewer/opus | works | t1 |\n| 002 | Two | none | low | builder/sonnet | reviewer/opus | works | t2 |\n";
function indepProject(t) {
  const root = project(t);
  fs.writeFileSync(path.join(root, "docs", "plans", "phase-1-core.md"), PLAN_INDEP);
  git(root, "commit", "-qam", "independent plan");
  return root;
}
const onMain = (root, file) => git(root, "show", `main:memory-bank/${file}`).replace(/\r\n/g, "\n");

test("fix C1: questions and decisions from two parked tasks get distinct numbers", async (t) => {
  const root = indepProject(t);
  const impl = {};
  const r = await runEngine(root, {}, deps(sessions((o) => {
    if (o.step === "implement") {
      impl[o.task] = (impl[o.task] ?? 0) + 1;
      return { reportText: "QUESTION: " + (impl[o.task] === 1 ? "A or B?" : "which provider?") };
    }
    if (o.step === "decide") return { reportText: o.prompt.includes("A or B") ? "DECIDED: A\nReason: fits" : "NEEDS OWNER: business call" };
    return {};
  })));
  assert.equal(r.reason, "nothing runnable");
  const run = readRun(root);
  assert.deepEqual(run.autoDecisions.map((d) => d.id), ["D-001", "D-002"]);
  assert.deepEqual(run.skipped.map((s) => s.q), ["Q-01", "Q-02"]);
  const a = onMain(root, "activeContext.md");
  assert.match(a, /\| Q-01 \| .* \| 001 \|/);
  assert.match(a, /\| Q-02 \| .* \| 002 \|/);
});

test("fix C2: a skipped task's question reaches base at once, even when the run halts later", async (t) => {
  const root = indepProject(t);
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.task === "001" && o.step === "implement") return { reportText: "QUESTION: which provider?" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: business call" };
    if (o.task === "002" && o.step === "review") return { limitHit: true };
    return {};
  })));
  assert.equal(git(root, "branch", "--show-current"), "task/002-two");
  assert.match(onMain(root, "activeContext.md"), /\| Q-01 \| .* \| 001 \|/);
});

test("fix C2/I2: an answer given in one run is used by the next, and the parked branch merges cleanly", async (t) => {
  const root = project(t);
  let impl = 0;
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B?" : "QUESTION: which provider?" };
    if (o.step === "decide") return { reportText: o.prompt.includes("A or B") ? "DECIDED: A\nReason: fits" : "NEEDS OWNER: business call" };
    return {};
  })));
  request(root, { action: "answer", q: "Q-01", text: "use Stripe" });
  const r2 = await runEngine(root, {}, deps(sessions((o) => (o.step === "implement" ? { limitHit: true } : {}))));
  assert.equal(r2.reason, "usage limit");
  const s = sessions();
  const r3 = await runEngine(root, { once: true }, deps(s));
  assert.equal(r3.reason, "task done (once)", JSON.stringify(readRun(root).skipped));
  assert.match(s.calls[0].prompt, /Owner answer to Q-01: use Stripe/);
  const d = onMain(root, "decisions.md");
  assert.match(d, /\| D-001 \| .*\(auto, pending owner\) A/);
  assert.match(d, /\| D-002 \| .*Answer to Q-01: use Stripe/);
  assert.doesNotMatch(onMain(root, "activeContext.md"), /\| Q-01 \|/);
});

test("fix I3: a code conflict when resuming a parked branch skips instead of taking the base side", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "x.txt"), "base 1\n");
  git(root, "add", "x.txt");
  git(root, "commit", "-qm", "x");
  await runEngine(root, {}, deps(sessions((o, n, r) => {
    if (o.step === "implement") {
      fs.writeFileSync(path.join(r, "x.txt"), "branch work\n");
      return { reportText: "QUESTION: which provider?" };
    }
    if (o.step === "decide") return { reportText: "NEEDS OWNER: business call" };
    return {};
  })));
  fs.writeFileSync(path.join(root, "x.txt"), "base 2\n");
  git(root, "commit", "-qam", "base changes x");
  request(root, { action: "answer", q: "Q-01", text: "Stripe" });
  const s = sessions();
  const r = await runEngine(root, { once: true }, deps(s));
  assert.deepEqual(s.calls, []);
  assert.match(readRun(root).skipped[0].reason, /could not update the parked branch/);
  assert.equal(git(root, "show", "task/001-one:x.txt"), "branch work");
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal(git(root, "status", "--porcelain"), "");
  void r;
});

test("fix I1: resuming at finish does not write the decisions twice", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "check.js"), 'const fs=require("fs"); if (fs.existsSync(".darkforge/offsets/gate-fail")) { console.log("CHECK FAILED: lint"); process.exit(1) } console.log("ALL CHECKS PASSED")\n');
  git(root, "commit", "-qam", "gate script");
  fs.mkdirSync(path.join(root, ".darkforge", "offsets"), { recursive: true });
  fs.writeFileSync(path.join(root, ".darkforge", "offsets", "gate-fail"), "");
  await runEngine(root, { once: true }, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: "DONE\nDecisions: use CSV\nHow to try: x" };
    if (o.step === "fix") return { limitHit: true };
    return {};
  })));
  fs.rmSync(path.join(root, ".darkforge", "offsets", "gate-fail"), { force: true });
  const r = await runEngine(root, { once: true }, deps(sessions()));
  assert.equal(r.reason, "task done (once)");
  assert.equal((onMain(root, "decisions.md").match(/use CSV/g) ?? []).length, 1);
});

test("fix I4: stop requests older than the run are ignored; df run stop with no run writes none", async (t) => {
  const root = project(t);
  fs.mkdirSync(path.join(root, ".darkforge", "run-requests"), { recursive: true });
  fs.writeFileSync(path.join(root, ".darkforge", "run-requests", "1000-aa-stop.json"), JSON.stringify({ action: "stop" }));
  const r = await runEngine(root, { once: true }, deps(sessions(), { now: () => new Date() }));
  assert.equal(r.reason, "task done (once)");
  let out = "";
  await main(["run", "stop"], { cwd: root, stdout: (x) => (out += x), stderr: () => {} });
  assert.match(out, /no run is active/);
  assert.deepEqual(fs.readdirSync(path.join(root, ".darkforge", "run-requests")), []);
});

test("fix I5: the engine records the session pid for stop --now", async (t) => {
  const root = project(t);
  let during = null;
  const s = sessions((o) => {
    o.onSpawn?.(4242);
    during = readRun(root).current.sessionPid;
    return o.step === "review" ? { limitHit: true } : {};
  });
  await runEngine(root, {}, deps(s));
  assert.equal(during, 4242, "recorded while the session runs");
  assert.equal(readRun(root).current.sessionPid ?? null, null, "cleared once it ended");
});

test("fix I6: free-form questions written by skills survive an engine question", async (t) => {
  const root = indepProject(t);
  const f = path.join(root, "memory-bank", "activeContext.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("None.", "- Q-05: which database? Blocks 009."));
  git(root, "commit", "-qam", "skill question");
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.task === "001" && o.step === "implement") return { reportText: "QUESTION: which provider?" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: business call" };
    return {};
  })));
  const a = onMain(root, "activeContext.md");
  assert.match(a, /- Q-05: which database\? Blocks 009\./);
  assert.match(a, /\| Q-06 \| .* \| 001 \|/);
});

test("fix: a resumed fix round keeps the raised model", async (t) => {
  const root = project(t);
  let first = true;
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.step === "review") return { reportText: CHANGES };
    if (o.step === "fix" && o.model === "opus" && first) {
      first = false;
      return { limitHit: true };
    }
    return {};
  })));
  assert.equal(readRun(root).current.model, "opus");
  const s = sessions((o) => (o.step === "review" ? { reportText: CHANGES } : {}));
  await runEngine(root, {}, deps(s));
  assert.ok(s.calls.filter((c) => c.step === "fix").every((c) => c.model === "opus"), JSON.stringify(s.calls.map((c) => [c.step, c.model])));
});

// ---------- acceptance-run findings ----------

test("a run stopped before the decision resumes at the decision, not the implementation", async (t) => {
  const root = project(t);
  const s1 = sessions((o) => {
    if (o.step === "implement") {
      appendRecord(root, { at: "x", task: "001", phase: "implement", kind: "run", agent: "builder", model: "m", tokens: 500 });
      return { reportText: "QUESTION: error text? A or B" };
    }
    return {};
  });
  const r1 = await runEngine(root, { budget: 100 }, deps(s1));
  assert.equal(r1.reason, "budget reached");
  assert.equal(readRun(root).current.step, "decide");
  const s2 = sessions((o) => (o.step === "decide" ? { reportText: "DECIDED: A\nReason: fits" } : {}));
  const r2 = await runEngine(root, { once: true }, deps(s2));
  assert.equal(r2.reason, "task done (once)");
  assert.deepEqual(s2.lines(), ["decide 001", "implement 001", "review 001"]);
  assert.match(s2.calls[0].prompt, /error text\? A or B/);
  assert.equal(s2.calls[1].resume, "s-implement-001-1");
});

test("a task set aside updates Next on the base", async (t) => {
  const root = project(t);
  await runEngine(root, {}, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: "QUESTION: which provider?" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: business call" };
    return {};
  })));
  assert.match(onMain(root, "activeContext.md"), /## Next\n\nnone\n/);
});

// ---------- final review fixes ----------
import { abortRun } from "../scripts/lib/run.mjs";

test("final #1: abortRun kills the current session tree and marks the run stopped", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "running", pid: process.pid, current: { task: "001", step: "implement", sessionPid: 4242 } });
  const killed = [];
  abortRun(root, { kill: (p) => killed.push(p) });
  assert.deepEqual(killed, [4242]);
  assert.equal(readRun(root).status, "stopped");
  assert.equal(readRun(root).reason, "stopped by owner");
});

test("final #1: a stale run whose session is still alive is killed before resuming", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions((o) => (o.step === "review" ? { limitHit: true } : {}))));
  writeRun(root, { status: "running", pid: 999999, current: { ...readRun(root).current, sessionPid: 5555 } });
  const killed = [];
  const s = sessions();
  await runEngine(root, { once: true }, deps(s, { kill: (p) => killed.push(p), alive: (p) => p === 5555 }));
  assert.deepEqual(killed, [5555]);
  assert.equal(s.lines()[0], "review 001");
});

test("final #2: a project without the run ignore lines still runs, and run files are never committed", async (t) => {
  const root = project(t);
  const gi = path.join(root, ".gitignore");
  fs.writeFileSync(gi, fs.readFileSync(gi, "utf8").split("\n").filter((l) => !/run/.test(l)).join("\n"));
  git(root, "commit", "-qam", "old init");
  const r = await runEngine(root, { once: true }, deps(sessions()));
  assert.equal(r.reason, "task done (once)", JSON.stringify(readRun(root).skipped));
  assert.equal(git(root, "ls-files", ".darkforge/runs", ".darkforge/run.json"), "");
});

test("final #3: a live pid with an old heartbeat is stale; sessionPid is cleared after a session", async (t) => {
  const root = project(t);
  writeRun(root, { id: "r1", status: "running", pid: process.pid }, new Date(Date.now() - 10 * 60_000));
  assert.deepEqual(runLock(root), { held: false, pid: process.pid, stale: true });
  const s = sessions((o) => {
    o.onSpawn?.(4242);
    return o.step === "review" ? { limitHit: true } : {};
  });
  await runEngine(root, {}, deps(s));
  assert.equal(readRun(root).current.sessionPid ?? null, null);
});

test("final #6: waiting-merge checks merged PRs, marks them done and goes on", async (t) => {
  const root = project(t);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), "| 001 | task/001-one | builder | sonnet | auto-merge pending | - |\n");
  git(root, "commit", "-qam", "001 pending");
  const asked = [];
  const s = sessions();
  const r = await runEngine(root, { once: true }, deps(s, { prMerged: (branch) => (asked.push(branch), true) }));
  assert.deepEqual(asked, ["task/001-one"]);
  assert.equal(r.reason, "task done (once)");
  assert.equal(s.lines()[0], "implement 002");
  assert.match(onMain(root, "progress.md"), /\| 001 \| task\/001-one \| builder \| sonnet \| done \|/);
});

test("final #7: a gate that keeps failing ends with a question, and the next run does not retry it", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "check.js"), 'console.log("CHECK FAILED: lint"); process.exit(1)\n');
  git(root, "commit", "-qam", "gate always fails");
  const r = await runEngine(root, {}, deps(sessions()));
  assert.equal(r.reason, "nothing runnable");
  const run = readRun(root);
  assert.match(run.skipped[0].q ?? "", /^Q-\d+$/);
  assert.match(onMain(root, "activeContext.md"), /\| Q-01 \| .* \| 001 \|/);
  const s2 = sessions();
  const r2 = await runEngine(root, {}, deps(s2));
  assert.deepEqual(s2.calls, []);
  assert.equal(r2.reason, "nothing runnable");
});

test("final #8: a markdown-wrapped APPROVED counts; a review timeout is retried once", async (t) => {
  const root = project(t);
  let reviews = 0;
  const s = sessions((o) => {
    if (o.step !== "review") return {};
    reviews++;
    return reviews === 1 ? { timedOut: true, reportText: "" } : { reportText: "**APPROVED**\nALL CHECKS PASSED" };
  });
  const r = await runEngine(root, { once: true }, deps(s));
  assert.equal(r.reason, "task done (once)");
  assert.deepEqual(s.lines(), ["implement 001", "review 001", "review 001"]);
});

test("nothing runnable names a dependency that is not a task id", async (t) => {
  const root = project(t);
  const f = path.join(root, "docs", "plans", "phase-1-core.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("| 002 | Two | 001 |", "| 002 | Two | 001, spike S1 |"));
  git(root, "commit", "-q", "-am", "plan with a spike in Depends");
  const s = sessions();
  const d = deps(s);
  const r = await runEngine(root, {}, d);
  assert.deepEqual(s.lines(), ["implement 001", "review 001"]);
  assert.equal(r.status, "stopped");
  assert.equal(
    r.reason,
    'nothing runnable: task 002 depends on "spike", "S1": not task ids, so these tasks can never run; fix the Depends column of docs/plans/phase-1-core.md',
  );
  assert.match(d.notes[0].body, /task 002 depends on "spike", "S1"/);
  assert.match(fs.readFileSync(r.summaryFile, "utf8"), /Reason: nothing runnable: task 002 depends on "spike", "S1"/);
});

test("each fix round is recorded with its reason and model, and kept with the merged task", async (t) => {
  const root = project(t);
  let reviews = 0;
  const seen = [];
  const s = sessions((o) => {
    if (o.step === "fix") seen.push(readRun(root).current.fixes);
    return o.step === "review" ? { reportText: ++reviews === 1 ? CHANGES : APPROVED } : {};
  });
  await runEngine(root, { once: true }, deps(s));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].length, 1);
  assert.deepEqual({ ...seen[0][0], why: undefined }, { round: 1, why: undefined, model: "sonnet", effort: "medium", raised: false });
  assert.match(seen[0][0].why, /src\/one\.js:3/);
  assert.deepEqual(readRun(root).tasks[0].fixes, seen[0]);
});

test("a raised model is marked on its fix round", async (t) => {
  const root = project(t);
  let last = null;
  const s = sessions((o) => {
    if (o.step === "fix") last = readRun(root).current.fixes;
    return o.step === "review" ? { reportText: CHANGES } : {};
  });
  await runEngine(root, {}, deps(s));
  assert.deepEqual(last.map((f) => [f.round, f.model, f.effort, f.raised]), [
    [1, "sonnet", "medium", false], [2, "sonnet", "medium", false], [3, "sonnet", "high", "effort"], [4, "opus", "high", "model"],
  ]);
});

test("no ESCALATE line, no security entry in the backlog", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions()));
  assert.doesNotMatch(mbText(root, "backlog.md"), /security review/);
});

// ---------- the security review a reviewer asks for ----------

const ESCALATED = "APPROVED\nESCALATE: security - builds a file path from user input\nALL CHECKS PASSED";
const UNSAFE = "CHANGES REQUIRED\n- src/one.js:9 - ../ leaves the upload folder - blocking\n- src/one.js:12 - the log names the user - should-fix\nALL CHECKS PASSED";
const isSecurity = (o) => o.agent === "security-reviewer";
/** Sessions: the general reviewer gives general[0], general[1], ..., the security reviewer security[0], ...: a report, a partial result or a function; then both approve. */
const reviewers = (general, security = [], other = () => ({})) => {
  const left = { general: [...general], security: [...security] };
  return sessions((o, n, root) => {
    if (o.step !== "review") return other(o, n, root);
    const x = left[isSecurity(o) ? "security" : "general"].shift();
    return typeof x === "string" ? { reportText: x } : typeof x === "function" ? x(root, o) : x;
  });
};
const who = (s) => s.calls.map((c) => (isSecurity(c) ? "security" : c.step));
const once = (root, s) => runEngine(root, { once: true }, deps(s, { warn: () => {} }));
/** A gate that fails until a fix session removes the marker file. */
/** A gate that fails in task finish until a fix session removes the marker file (Node's gate before a review passes). */
const failingGate = (root) => gateScript(root, { atFinish: true });

test("security: an escalated task gets one read-only security review before the merge, and no backlog line", async (t) => {
  const root = project(t);
  const s = reviewers([CHANGES.replace("\n", "\nESCALATE: security - builds a file path from user input\n")]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "fix", "review", "security"]);
  assert.doesNotMatch(s.calls[2].prompt, /ESCALATE/);
  const c = s.calls[4];
  assert.deepEqual([c.step, c.role, c.model, c.readOnly, c.allow, c.resume], ["review", "security-reviewer", "opus", true, [], null]);
  assert.match(c.prompt, /^Security-only review of branch task\/001-one against docs\/tasks\/001-one\.md\. Base ref: main\. The general review is done: apply only your Security additions\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\. Do not run it again\.$/);
  assert.equal(s.calls[3].allow, null);
  assert.doesNotMatch(mbText(root, "backlog.md"), /security review|task 001/);
});

test("security: a blocking defect goes to a fix round, the security session re-checks, should-fix lines go to the backlog", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED.replace("ALL", "src/one.js:1 - long - should-fix\nALL")], [UNSAFE]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "fix", "security"]);
  assert.match(s.calls[3].prompt, /^Fix these blocking defects:\n- src\/one\.js:9/);
  assert.equal(s.calls[4].resume, "s-review-001-3");
  assert.match(s.calls[4].prompt, /^Re-check only these defects and the commits after [0-9a-f]{7,}\. The gate passed on [0-9a-f]{7,}: ALL CHECKS PASSED\.\n- src\/one\.js:9/);
  const backlog = mbText(root, "backlog.md");
  for (const l of ["the log names the user", "src/one.js:1 - long"]) assert.equal(backlog.split(l).length, 2, l);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("security: no second pass after a later escalate line", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED, ESCALATED], [], failingGate(root));
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "fix", "review"]);
});

test("security: an escalate line that first appears after a failed gate still gets its pass before the merge", async (t) => {
  const root = project(t);
  const s = reviewers([APPROVED, ESCALATED], [UNSAFE], failingGate(root));
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "fix", "review", "security", "fix", "security"]);
  assert.match(git(root, "show", "main:memory-bank/backlog.md"), /the log names the user/);
});

test("security: no extra pass for a task whose reviewer is the security-reviewer", async (t) => {
  const root = project(t);
  const pkg = path.join(root, "docs", "tasks", "001-one.md");
  fs.writeFileSync(pkg, fs.readFileSync(pkg, "utf8").replace("reviewer/opus", "security-reviewer/opus"));
  git(root, "commit", "-qam", "reviewer");
  const s = reviewers([], [ESCALATED]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "security"]);
  assert.doesNotMatch(mbText(root, "backlog.md"), /task 001/);
});

test("security: a limit stop during the pass or its fix goes on with the security review only", async (t) => {
  const root = project(t);
  const first = reviewers([ESCALATED.replace("ALL", "src/one.js:1 - long - should-fix\nALL")], [{ limitHit: true }]);
  assert.equal((await once(root, first)).reason, "usage limit");
  assert.deepEqual([readRun(root).current.step, readRun(root).current.security], ["review", "open"]);
  const second = reviewers([], [UNSAFE], () => ({ limitHit: true }));
  assert.equal((await once(root, second)).reason, "usage limit");
  assert.deepEqual(who(second), ["security", "fix"]);
  const third = reviewers([]);
  assert.equal((await once(root, third)).reason, "task done (once)");
  assert.deepEqual(who(third), ["security"]);
  assert.match(third.calls[0].prompt, /^Security-only review/);
  assert.match(mbText(root, "backlog.md"), /src\/one\.js:1 - long/);
});

test("security: what the session changes or commits never reaches the branch, and its approval of that code does not count", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "a.txt"), "a\n");
  git(root, "add", "a.txt");
  git(root, "commit", "-qm", "a");
  const edits = (r) => fs.writeFileSync(path.join(r, "a.txt"), "by the reviewer\n");
  const commits = (r) => {
    fs.writeFileSync(path.join(r, "fix.txt"), "by the reviewer\n");
    git(r, "add", "fix.txt");
    git(r, "commit", "-qm", "reviewer fix");
  };
  // A new file alone, such as a gate log, is moved away and the report counts.
  const strays = (r) => fs.writeFileSync(path.join(r, "gate.log"), "x\n");
  const s = reviewers([ESCALATED], [UNSAFE, edits, strays]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "fix", "security", "security"]);
  assert.match(s.calls[5].prompt, /^Security-only review/);
  assert.equal(git(root, "show", "main:a.txt"), "a");
  assert.equal(git(root, "status", "--porcelain"), "");

  // Task 002, with a file the implementer left uncommitted.
  const left = (o, n, r) => {
    if (o.step === "implement") fs.writeFileSync(path.join(r, "a.txt"), "by the implementer\n");
    return {};
  };
  const twice = reviewers([ESCALATED], [(r) => void (edits(r), commits(r)), (r) => void commits(r)], left);
  assert.equal((await once(root, twice)).reason, "nothing runnable");
  assert.deepEqual(who(twice), ["implement", "review", "security", "security"]);
  assert.match(readRun(root).skipped[0].reason, /security review .*changed the code twice/);
  assert.equal(git(root, "show", "task/002-two:a.txt"), "by the implementer");
  assert.doesNotMatch(git(root, "ls-tree", "--name-only", "task/002-two"), /fix\.txt/);
});

test("security: a session that fails or times out twice sets the task aside, whatever its report says", async (t) => {
  for (const bad of [{ code: 1 }, { timedOut: true }]) {
    const root = project(t);
    const s = reviewers([ESCALATED], [bad, bad]);
    assert.equal((await once(root, s)).reason, "nothing runnable");
    assert.deepEqual(who(s), ["implement", "review", "security", "security"]);
    assert.match(readRun(root).skipped[0].reason, /the security review timed out, failed/);
  }
});

test("security: a re-check that fails is done again as a whole review", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED], [UNSAFE, { code: 1 }]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "fix", "security", "security"]);
  assert.deepEqual([s.calls[5].resume, s.calls[5].prompt], [null, s.calls[2].prompt]);
});

test("security: an unreadable report is no approval, and the review after it is a whole one", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED], ["Looks fine to me"]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "fix", "security"]);
  assert.deepEqual([s.calls[4].resume, s.calls[4].prompt], [null, s.calls[2].prompt]);
});

test("security: APPROVED with something under a Blocking heading is asked about", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED], ["APPROVED\nBlocking:\n- the upload name is not checked\nALL CHECKS PASSED", UNSAFE]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), ["implement", "review", "security", "security", "fix", "security"]);
  assert.match(s.calls[3].prompt, /the upload name is not checked/);
  assert.equal(s.calls[3].resume, "s-review-001-3");
});

test("security: defects left after the fix rounds set the task aside; after the answer both reviews are still due", async (t) => {
  const root = project(t);
  const s = reviewers([ESCALATED], [UNSAFE, UNSAFE, UNSAFE, UNSAFE, UNSAFE]);
  assert.equal((await once(root, s)).reason, "nothing runnable");
  assert.match(readRun(root).skipped[0].reason, /fix rounds exhausted: - src\/one\.js:9/);
  request(root, { action: "answer", q: "Q-01", text: "use basename" });
  const stopped = reviewers([{ limitHit: true }]);
  assert.equal((await once(root, stopped)).reason, "usage limit");
  assert.deepEqual(who(stopped), ["implement", "review"]);
  const last = reviewers([]);
  assert.equal((await once(root, last)).reason, "task done (once)");
  assert.deepEqual(who(last), ["review", "security"]);
});

test("security: the escalation outlives a question asked before the general review approved", async (t) => {
  const root = project(t);
  const asks = (o) => (o.step === "fix" ? { reportText: "QUESTION: which folder?" } : o.step === "decide" ? { reportText: "NEEDS OWNER: business call" } : {});
  const s = reviewers([CHANGES.replace("\n", "\nESCALATE: security - paths\n")], [], asks);
  assert.equal((await once(root, s)).reason, "nothing runnable");
  request(root, { action: "answer", q: "Q-01", text: "uploads" });
  const last = reviewers([]);
  assert.equal((await once(root, last)).reason, "task done (once)");
  assert.deepEqual(who(last), ["implement", "review", "security"]);
});

test("security: once per task also after a later question, but not for a branch started anew", async (t) => {
  for (const anew of [false, true]) {
    const root = project(t);
    failingGate(root);
    const s = reviewers([ESCALATED], [], (o, n, r) => {
      if (o.step === "implement") git(r, "commit", "-q", "--allow-empty", "-m", "work");
      return o.step === "fix" ? { reportText: "BLOCKED: no linter" } : {};
    });
    assert.equal((await once(root, s)).reason, "nothing runnable");
    assert.deepEqual(who(s), ["implement", "review", "security", "fix"]);
    if (anew) git(root, "branch", "-D", "task/001-one");
    fs.rmSync(path.join(root, ".darkforge", "offsets", "gate-fail"));
    request(root, { action: "answer", q: "Q-01", text: "installed" });
    const last = reviewers([ESCALATED]);
    assert.equal((await once(root, last)).reason, "task done (once)");
    assert.deepEqual(who(last), ["implement", "review", ...(anew ? ["security"] : [])]);
    // The old engine's line, for an escalation the run does not act on any more.
    assert.equal(mbText(root, "backlog.md").split("security review suggested").length, anew ? 1 : 2);
  }
});

/** Task 001 with an automatic decision that the owner rejects during the first security session; other: the fix sessions. */
function rejecting(root, security, fix = () => ({})) {
  let impl = 0;
  const rejects = (r) => {
    request(r, { action: "decision", id: "D-001", verdict: "reject", note: "use B" });
    return { reportText: UNSAFE };
  };
  return reviewers([ESCALATED], [rejects, ...security], (o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B?" : DONE };
    if (o.step === "decide") return { reportText: o.prompt.includes("A or B") ? "DECIDED: A\nReason: fits" : "NEEDS OWNER: business call" };
    return fix(o);
  });
}
const UNTIL_REJECTED = ["implement", "decide", "implement", "review", "security", "fix", "security", "fix"];

test("security: a decision rejected during the pass is fixed, re-checked by the general reviewer, then by the security session", async (t) => {
  const root = project(t);
  const s = rejecting(root, [APPROVED, UNSAFE]);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(who(s), [...UNTIL_REJECTED, "review", "security", "fix", "security"]);
  assert.doesNotMatch(s.calls[5].prompt, /use B/);
  assert.match(s.calls[7].prompt, /Owner rejected D-001: use B/);
  assert.match(s.calls[9].prompt, /^Re-check only the commits after [0-9a-f]{40}/);
  assert.equal(s.calls[9].resume, "s-review-001-7");
  assert.doesNotMatch(mbText(root, "backlog.md"), /security review/);
});

test("security: the re-check of a rejected decision's fix shares the limit of fix rounds", async (t) => {
  const root = project(t);
  const s = rejecting(root, [APPROVED, UNSAFE, UNSAFE, UNSAFE]);
  assert.equal((await once(root, s)).reason, "nothing runnable");
  assert.deepEqual(who(s), [...UNTIL_REJECTED, "review", "security", "fix", "security", "fix", "security"]);
  assert.match(readRun(root).skipped[0].reason, /fix rounds exhausted/);
});

test("security: the fix of a decision rejected during the pass and its security check survive a stop and a park", async (t) => {
  for (const parked of [false, true]) {
    const root = project(t);
    const s = rejecting(root, [APPROVED], (o) => (!o.prompt.includes("use B") ? {} : parked ? { reportText: "QUESTION: which B?" } : { limitHit: true }));
    assert.equal((await once(root, s)).reason, parked ? "nothing runnable" : "usage limit");
    assert.deepEqual(who(s), [...UNTIL_REJECTED, ...(parked ? ["decide"] : [])]);
    if (parked) request(root, { action: "answer", q: "Q-01", text: "B2" });
    const last = reviewers([]);
    assert.equal((await once(root, last)).reason, "task done (once)");
    assert.deepEqual(who(last), [...(parked ? ["implement"] : []), "review", "fix", "review", "security"]);
    assert.match(last.calls.find((c) => c.step === "fix").prompt, /Owner rejected D-001: use B/);
    assert.deepEqual(readRun(root).rejectNotes["001"], []);
  }
});

test("security: a merged task that is reverted and built again gets its own security review", async (t) => {
  // left: the engine died after the merge, before it forgot the task's entry.
  for (const left of [false, true]) {
    const root = project(t);
    const builds = (o, n, r) => {
      if (o.step !== "implement") return {};
      fs.writeFileSync(path.join(r, "one.js"), "1\n");
      git(r, "add", "one.js");
      git(r, "commit", "-qm", "work");
      return {};
    };
    const s = reviewers([ESCALATED], [], builds);
    const d = deps(s, { warn: () => {} });
    assert.equal((await runEngine(root, { once: true }, d)).reason, "task done (once)");
    assert.deepEqual(readRun(root).security, {});
    const entry = { escalate: "paths", done: git(root, "rev-parse", "HEAD^2~1") };
    if (left) writeRun(root, { security: { "001": entry } });
    git(root, "revert", "--no-edit", "-m", "1", "HEAD");
    const again = reviewers([ESCALATED], [], builds);
    assert.equal((await once(root, again)).reason, "task done (once)");
    assert.deepEqual(who(again), ["implement", "review", "security"]);
  }
});

test("a plain run, task next and task begin: the Blocks cell blocks its task, a number in the question's text does not", async (t) => {
  const root = project(t);
  const file = path.join(root, "docs", "plans", "phase-1-core.md");
  fs.writeFileSync(file, PLAN.replace("| Two | 001 |", "| Two | none |"));
  addQuestion(root, { text: "split task 002 in two", blocks: "001", condition: "answered" });
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", "question");
  assert.deepEqual(nextTask(root), { kind: "task", id: "002" });
  assert.match(beginTask(root, "001").message, /task 001 is blocked by Q-01/);
  const steps = [];
  const runSession = async (_r, o) => {
    steps.push(`${o.step} ${o.task}`);
    return { code: 0, timedOut: false, sessionId: "s", usage: null, limitHit: false, authError: false, quota: null, reportText: o.step === "review" ? "APPROVED\nALL CHECKS PASSED" : "DONE\nDecisions: none\nHow to try: x" };
  };
  const r = await runEngine(root, {}, { runSession, notify: () => {}, warn: () => {}, pid: process.pid });
  assert.deepEqual([r.reason, steps], ["nothing runnable", ["implement 002", "review 002"]]);
});

// ---------- gate and handoff events ----------

const events = (root) => readRunEvents(root, readRun(root).id);
const hand = (root) => events(root).filter((e) => e.kind === "handoff").map((e) => `${e.from}>${e.to} ${e.hk} ${e.label}`);
const gates = (root) => events(root).filter((e) => e.kind === "gate").map((e) => e.state);

test("events: a task approved first time logs its gate and handoffs in order", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions()));
  assert.deepEqual(gates(root), ["start", "pass"]);
  const h = hand(root);
  assert.match(h[0], /^implementer>gate code commit [0-9a-f]{7}$/);
  assert.deepEqual(h.slice(1), ["gate>reviewer gate PASS", "reviewer>task:001 code approved", "implementer>memory chief memory", "task:001>task:002 handoff merged"]);
  const g = events(root).find((e) => e.kind === "gate");
  assert.match(g.head, /^[0-9a-f]{7}$/);
  assert.equal(g.task, "001");
  assert.ok(events(root).every((e) => e.at));
});

test("events: a review that blocks sends the findings back, and the fix gets its own gate", async (t) => {
  const root = project(t);
  let reviews = 0;
  const two = "CHANGES REQUIRED\n- src/one.js:3 — a — blocking\n- src/one.js:9 — b — blocking";
  await runEngine(root, { once: true }, deps(sessions((o) => (o.step === "review" ? { reportText: ++reviews === 1 ? two : APPROVED } : {}))));
  assert.deepEqual(gates(root), ["start", "pass", "start", "pass"]);
  const h = hand(root).map((x) => x.replace(/commit [0-9a-f]{7}/, "commit X"));
  assert.deepEqual(h.slice(0, 5), ["implementer>gate code commit X", "gate>reviewer gate PASS", "reviewer>implementer fix 2 findings", "implementer>gate code commit X", "gate>reviewer gate PASS"]);
  assert.equal(h[5], "reviewer>task:001 code approved");
});

test("events: a failing gate logs gate fail and a handoff back to the implementer", async (t) => {
  const root = project(t);
  await runEngine(root, { once: true }, deps(sessions(gateScript(root))));
  assert.deepEqual(gates(root), ["start", "fail", "start", "pass"]);
  assert.ok(hand(root).includes("gate>implementer fix gate failed"));
});

test("events: a question goes to the decider and back, or on to the owner", async (t) => {
  const root = project(t);
  let impl = 0;
  await runEngine(root, { once: true }, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: ++impl === 1 ? "QUESTION: A or B" : DONE };
    if (o.step === "decide") return { reportText: "DECIDED: A\nReason: r\nAlternatives: B\nAssumptions: none" };
    return {};
  })));
  assert.deepEqual(hand(root).slice(0, 2), ["implementer>decider chief question", "decider>implementer chief decided D-001"]);

  const root2 = project(t);
  await runEngine(root2, { once: true }, deps(sessions((o) => {
    if (o.step === "implement") return { reportText: "QUESTION: A or B" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: yours" };
    return {};
  })));
  assert.deepEqual(hand(root2).slice(0, 2), ["implementer>decider chief question", "decider>owner owner Q-01"]);
});

test("events: a security escalation logs the handoff to the security reviewer", async (t) => {
  const root = project(t);
  let reviews = 0;
  await runEngine(root, { once: true }, deps(sessions((o) => (o.step === "review" ? { reportText: ++reviews === 1 ? ESCALATED : APPROVED } : {}))));
  const h = hand(root);
  assert.ok(h.includes("reviewer>security-reviewer code security review"), h.join(" | "));
});

test("events: a run goes on when the event log cannot be written", async (t) => {
  const root = project(t);
  const s = sessions();
  // A directory where the log file belongs: every append fails.
  const d = deps(async (r, o) => {
    const dir = path.join(r, ".darkforge", "runs");
    fs.mkdirSync(dir, { recursive: true });
    for (const f of fs.readdirSync(dir)) {
      if (!/^[A-Za-z0-9-]+$/.test(f) || !fs.statSync(path.join(dir, f)).isDirectory()) continue;
      fs.rmSync(path.join(dir, `${f}.jsonl`), { recursive: true, force: true });
      fs.mkdirSync(path.join(dir, `${f}.jsonl`));
    }
    return s(r, o);
  });
  const r = await runEngine(root, { once: true }, d);
  assert.equal(r.reason, "task done (once)");
  assert.equal(fs.statSync(path.join(root, ".darkforge", "runs", `${readRun(root).id}.jsonl`)).isDirectory(), true);
});

test("each session's quota goes to the account-wide file with the project name and the time", async (t) => {
  const root = project(t);
  const saved = [];
  const windows = { fiveHour: { used: 0.49, resetsAt: 1797067800 }, sevenDay: { used: 0.08, resetsAt: 1797631200 } };
  const s = sessions((o) => (o.step === "implement" ? { quota: { status: "allowed", fiveHour: 0.49, sevenDay: 0.08, resetsAt: 1797067800, windows } } : {}));
  await runEngine(root, { once: true }, deps(s, { saveAccountQuota: (q) => saved.push(q) }));
  assert.equal(saved.length, 1);
  assert.deepEqual(saved[0], { at: "2026-12-01T10:00:00.000Z", status: "allowed", project: path.basename(root), ...windows });
});
