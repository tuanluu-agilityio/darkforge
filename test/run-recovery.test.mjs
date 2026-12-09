// What the next `darkforge run` does after an engine that was killed: in a session with limits, or while it merged.
// Real git in temp directories; claude and gh are fakes.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { resetRunner, setRunner } from "../scripts/lib/exec.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { abortRun, readRun, runEngine, writeRequest, writeRun } from "../scripts/lib/run.mjs";
import { readState, writeState } from "../scripts/lib/state.mjs";
import { git, hub } from "./helpers/hub.mjs";

afterEach(() => resetRunner());

const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
const commit = (root, message) => {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
};
const dirty = (root) => git(root, "status", "--porcelain", "-uall");
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** A planned phase with task 001, no remote. */
function project(t, gitConfig = { remote: null, prFlow: false }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df recovery "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  git(root, "init", "-q", "--template=");
  git(root, "symbolic-ref", "HEAD", "refs/heads/main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(root, "config", k, v);
  put(root, "check.js", 'console.log("ALL CHECKS PASSED")\n');
  applyInit(root, { config: { project: { name: "p" }, gate: { command: { windows: "node check.js", unix: "node check.js" } }, git: gitConfig } });
  put(root, "docs/plans/phase-1-x.md", "# Phase 1: x\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n| 001 | T001 | none | low | builder/sonnet | reviewer/opus | works | t |\n");
  put(root, "docs/tasks/001-t001.md", "# Task 001: T001\n\nAgent: builder · Model: sonnet · Branch: task/001-t001 · Reviewer: reviewer/opus · Risk: low\n");
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), "| P1 | task/P1-plan | orchestrator | - | done | - |\n");
  commit(root, "init");
  return root;
}

const sessions = (script = () => ({})) => {
  const fn = async (root, o) => {
    fn.lines.push(`${o.agent ?? o.step} ${o.task}`);
    const reportText = o.step === "review" ? "APPROVED\nALL CHECKS PASSED" : "DONE\nGate: ALL CHECKS PASSED\nDecisions:\n- tabs\nHow to try: npm test";
    return { code: 0, timedOut: false, sessionId: `s-${o.step}`, usage: null, limitHit: false, authError: false, quota: null, reportText, ...((await script(o, root)) ?? {}) };
  };
  fn.lines = [];
  return fn;
};
const deps = (runSession, extra = {}) => ({ runSession, notify: () => {}, warn: () => {}, sleep: async () => {}, pid: process.pid, alive: () => false, kill: () => {}, ...extra });
const once = (root, s, extra) => runEngine(root, { once: true }, deps(s, extra));

/**
 * Start a run whose engine is killed in the first session that `match`es, after act(root): the session never ends, so
 * nothing after it runs. `stopped`: killed by `df run stop --now`, else from outside.
 */
async function killedIn(root, match, act, { stopped = true, script = () => ({}) } = {}) {
  const real = globalThis.setInterval;
  // The dead engine's heartbeat must not write run.json later.
  globalThis.setInterval = () => ({ unref() {} });
  try {
    await new Promise((resolve, reject) => {
      const s = sessions((o, r) => {
        if (!match(o)) return script(o, r);
        act(r);
        resolve();
        return new Promise(() => {});
      });
      once(root, s).then((r) => reject(new Error(`the run ended: ${r.reason}`)), reject);
    });
  } finally {
    globalThis.setInterval = real;
  }
  if (stopped) abortRun(root, { kill: () => {} });
  else writeRun(root, { pid: 999999 });
}
const isReview = (o) => o.agent === "reviewer";
const isSecurity = (o) => o.agent === "security-reviewer";
const ESCALATE = { script: (o) => (isReview(o) ? { reportText: "APPROVED\nESCALATE: security - paths\nALL CHECKS PASSED" } : {}) };

// ---------- killed in a session with limits ----------

for (const stopped of [true, false]) {
  test(`killed (${stopped ? "stop --now" : "from outside"}) in a read-only review: what it left is moved away, then the review runs`, async (t) => {
    const root = project(t);
    await killedIn(root, isReview, (r) => {
      put(r, "gate.log", "log\n");
      put(r, "check.js", "broken\n");
    }, { stopped });
    const { limited } = readRun(root);
    assert.equal(limited.step, "review");
    const s = sessions();
    assert.equal((await once(root, s)).reason, "task done (once)");
    assert.deepEqual(s.lines, ["reviewer 001"]);
    assert.equal(dirty(root), "");
    const [c] = readRun(root).cleaned;
    assert.deepEqual(c.paths, ["check.js", "gate.log"]);
    assert.equal(read(root, `${c.keptIn}/check.js`), "broken\n");
    assert.equal(git(root, "ls-tree", "--name-only", "main", "gate.log"), "");
    assert.equal(readRun(root).limited, null);
    assert.equal(exists(root, limited.saved), false);
  });
}

test("killed in a session with allowed paths: commits, branches and the owner's uncommitted files are put back", async (t) => {
  const root = project(t);
  let head;
  const script = (o, r) => (o.step === "implement" ? void put(r, "owner.txt", "mine\n") : ESCALATE.script(o));
  await killedIn(root, isSecurity, (r) => {
    head = git(r, "rev-parse", "HEAD");
    put(r, "owner.txt", "theirs\n");
    put(r, "src/x.js", "1\n");
    commit(r, "session's commit");
    git(r, "switch", "-q", "main");
    put(r, "on-main.js", "1\n");
    commit(r, "on main");
  }, { script });
  const main0 = git(root, "rev-parse", "main~1");
  const s = sessions((o, r) => {
    assert.deepEqual([git(r, "branch", "--show-current"), git(r, "rev-parse", "HEAD"), git(r, "rev-parse", "main")], ["task/001-t001", head, main0]);
    assert.equal(read(r, "owner.txt"), "mine\n");
    assert.equal(exists(r, "src/x.js"), false);
  });
  await once(root, s);
  assert.equal(s.lines[0], "security-reviewer 001");
  const [c] = readRun(root).cleaned;
  assert.deepEqual(c.commits.map((x) => git(root, "log", "-1", "--format=%s", x)).sort(), ["on main", "session's commit"]);
  assert.equal(git(root, "show", `${c.commits.find((x) => git(root, "log", "-1", "--format=%s", x) === "session's commit")}:owner.txt`), "theirs");
});

test("killed in a session with limits: a file the owner made afterwards stays", async (t) => {
  const root = project(t);
  await killedIn(root, isSecurity, (r) => put(r, "stray.txt", "session\n"), ESCALATE);
  await wait(2500);
  put(root, "mine.txt", "owner\n");
  let seen;
  await once(root, sessions((_o, r) => void (seen ??= dirty(r))));
  assert.equal(seen, "?? mine.txt");
  assert.deepEqual(readRun(root).cleaned[0].paths, ["stray.txt"]);
});

for (const [name, work] of Object.entries({
  "edits a file": (r) => put(r, "check.js", 'console.log("ALL CHECKS PASSED") // owner\n'),
  commits: (r) => {
    put(r, "own.js", "owner\n");
    commit(r, "owner's work");
  },
})) {
  test(`killed in a session with limits, then the owner ${name}: no run goes on until the owner has looked`, async (t) => {
    const root = project(t);
    await killedIn(root, isSecurity, () => {}, ESCALATE);
    await wait(2500);
    work(root);
    const before = [git(root, "rev-parse", "HEAD"), dirty(root), read(root, "check.js")];
    const seen = [];
    const s = sessions((_o, r) => void seen.push(read(r, "check.js")));
    for (let i = 0; i < 2; i++) {
      const r = await once(root, s);
      assert.equal(r.status, "stopped");
      assert.match(r.reason, /^the last run ended during the review session of 001/);
      assert.match(r.reason, /cannot be told apart.*delete \.darkforge\/runs\/.*\/before-\d+, then start again/);
    }
    assert.deepEqual([git(root, "rev-parse", "HEAD"), dirty(root), read(root, "check.js")], before);
    assert.deepEqual(s.lines, []);
    fs.rmSync(path.join(root, readRun(root).limited.saved), { recursive: true });
    await once(root, s);
    assert.equal(s.lines[0], "security-reviewer 001");
    assert.equal(seen[0], before[2]);
  });
}

test("killed in a session with limits: without the snapshot the run stops once", async (t) => {
  const root = project(t);
  await killedIn(root, isSecurity, () => {}, ESCALATE);
  fs.rmSync(path.join(root, readRun(root).limited.saved), { recursive: true });
  const s = sessions();
  assert.match((await once(root, s)).reason, /the snapshot of the checkout is gone/);
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(s.lines, ["security-reviewer 001"]);
});

// ---------- died while it merged ----------

/** The engine dies right before (or after) the command line that `match`es: no command runs any more until resetRunner(). */
function dieAt(match, { after = false } = {}) {
  let dead = false;
  setRunner((cmd, args, o = {}) => {
    const line = [cmd, ...args].join(" ");
    const die = dead || match(line);
    const now = die && (dead || !after);
    dead = die;
    if (now) throw new Error("engine died");
    const r = spawnSync(cmd, args, { cwd: o.cwd, input: o.input, env: o.env, encoding: "utf8", shell: !!o.shell, windowsHide: true });
    if (die) throw new Error("engine died");
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  });
}
const merges = (root) => git(root, "log", "--merges", "--format=%s", "main").split(/\r?\n/).filter(Boolean);

for (const [name, match, o] of [
  ["before the local merge", (l) => l.startsWith("git merge --no-ff")],
  ["between the local merge and the state write", (l) => l.startsWith("git merge --no-ff"), { after: true }],
  ["before the merged branch is deleted", (l) => l.startsWith("git branch -d")],
]) {
  test(`a task's finish, the engine died ${name}: the next run ends it, merged once, without a session`, async (t) => {
    const root = project(t);
    dieAt(match, o);
    await assert.rejects(once(root, sessions()), /engine died/);
    resetRunner();
    assert.equal(git(root, "branch", "--show-current"), "main");
    const s = sessions();
    assert.equal((await once(root, s)).reason, "task done (once)");
    assert.deepEqual(s.lines, []);
    assert.deepEqual(merges(root), ["Merge task/001-t001"]);
    assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["001"]);
    assert.equal(readState(root).task, null);
    assert.equal(git(root, "branch", "--format=%(refname:short)"), "main");
    assert.equal(read(root, "memory-bank/decisions.md").match(/\| tabs \|/g).length, 1);
  });
}

test("a local merge that was not pushed is pushed by the next run", async (t) => {
  const remote = fs.mkdtempSync(path.join(os.tmpdir(), "df recovery remote "));
  t.after(() => fs.rmSync(remote, { recursive: true, force: true, maxRetries: 5 }));
  git(remote, "init", "-q", "--bare");
  const root = project(t, { remote: "origin", prFlow: false });
  git(root, "remote", "add", "origin", remote);
  git(root, "push", "-q", "origin", "main");
  dieAt((l) => l.startsWith("git push origin main"));
  const go = (s) => runEngine(root, { once: true, allowPush: true }, deps(s));
  await assert.rejects(go(sessions()), /engine died/);
  resetRunner();
  const s = sessions();
  assert.equal((await go(s)).reason, "task done (once)");
  assert.deepEqual(s.lines, []);
  assert.equal(git(remote, "rev-parse", "main"), git(root, "rev-parse", "main"));
  assert.deepEqual(merges(root), ["Merge task/001-t001"]);
});

test("the engine died while it wrote a finished task's records: nothing is written twice or lost", async (t) => {
  const root = project(t);
  const append = fs.writeFileSync;
  t.mock.method(fs, "writeFileSync", (f, ...rest) => {
    if (String(f).endsWith("backlog.md")) throw new Error("engine died");
    return append(f, ...rest);
  });
  await assert.rejects(once(root, sessions((o) => (isReview(o) ? { reportText: "APPROVED\nsrc/a.js:1 typo should-fix\nALL CHECKS PASSED" } : {}))), /engine died/);
  resetRunner();
  t.mock.restoreAll();
  const s = sessions();
  assert.equal((await once(root, s)).reason, "task done (once)");
  assert.deepEqual(s.lines, []);
  assert.equal(read(root, "memory-bank/decisions.md").match(/\| tabs \|/g).length, 1);
  assert.equal(read(root, "memory-bank/backlog.md").match(/typo/g).length, 1);
});

test("the engine died while it parked a task: the next run goes on with it", async (t) => {
  const root = project(t);
  const s = sessions((o) => (o.step === "implement" ? { reportText: "BLOCKED: a key" } : {}));
  dieAt((l) => l === "git switch main", { after: true });
  await assert.rejects(once(root, s), /engine died/);
  resetRunner();
  assert.equal(readState(root).task, "001");
  assert.equal((await once(root, sessions())).reason, "task done (once)");
});

test("a local merge that conflicts sets the task aside on its branch", async (t) => {
  const root = project(t);
  const s = sessions((o, r) => {
    if (o.step !== "implement") return;
    put(r, "a.js", "task\n");
    commit(r, "task");
    git(r, "switch", "-q", "main");
    put(r, "a.js", "owner\n");
    commit(r, "owner");
    git(r, "switch", "-q", "task/001-t001");
  });
  assert.equal((await runEngine(root, {}, deps(s))).reason, "nothing runnable");
  assert.match(git(root, "show", "main:memory-bank/activeContext.md"), /\| Q-01 \| finish refused/);
  assert.equal(git(root, "show", "main:a.js"), "owner");
  assert.equal(dirty(root), "");
});

for (const [name, match] of [["before the base is checked out", (l) => l === "git switch main"], ["before the base is pulled", (l) => l.startsWith("git pull")]]) {
  test(`PR flow: the engine died after the PR merged, ${name}: the task is not built again`, async (t) => {
    const { root, log } = hub(t, { tasks: ["001"] });
    let armed = false;
    const push = log.push.bind(log);
    log.push = (l) => {
      if (l.startsWith("gh pr merge")) armed = true;
      if (armed && match(l)) {
        armed = false;
        throw new Error("engine died");
      }
      return push(l);
    };
    await assert.rejects(runEngine(root, {}, deps(sessions())), /engine died/);
    const s = sessions();
    assert.equal((await runEngine(root, {}, deps(s))).reason, "phase done");
    assert.deepEqual(s.lines, []);
    assert.equal(git(root, "branch", "--format=%(refname:short)"), "main");
  });
}

// ---------- a late rejection, an answer on a parked branch ----------

for (const resumed of [false, true]) {
  test(`a decision rejected ${resumed ? "before a resume at finish" : "at the last checkpoint before finish"} becomes a follow-up of the merged task`, async (t) => {
    const root = project(t);
    fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | (auto, pending owner) json. Reason: r | 001 |\n");
    commit(root, "decision");
    const reject = () => writeRequest(root, "decision", { id: "D-001", verdict: "reject", note: "csv" });
    if (resumed) {
      dieAt((l) => l.startsWith("git merge --no-ff"));
      await assert.rejects(once(root, sessions()), /engine died/);
      resetRunner();
      reject();
    }
    let reviewed = false;
    let looks = 0;
    const s = sessions((o) => void (reviewed ||= o.step === "review"));
    // After the review: one checkpoint in the review loop, then the last one.
    const freeBytes = () => {
      if (reviewed && ++looks === 2) reject();
      return 1e12;
    };
    assert.equal((await once(root, s, { freeBytes })).reason, "task done (once)");
    const run = readRun(root);
    assert.deepEqual(run.followUps.map((f) => [f.id, f.task, f.note]), [["D-001", "001", "csv"]]);
    assert.deepEqual(run.rejectNotes["001"], []);
  });
}

test("an answer that arrives on a branch which is then parked reaches the base, under the same id", async (t) => {
  const root = project(t);
  fs.writeFileSync(path.join(root, "memory-bank", "activeContext.md"), `${read(root, "memory-bank/activeContext.md").replace(/## Waiting on owner[^]*?(?=\n## |$)/, "## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n| Q-01 | which | 009 |\n")}`);
  commit(root, "question");
  const s = sessions((o, r) => {
    if (o.step !== "implement") return {};
    writeRequest(r, "answer", { q: "Q-01", text: "blue" });
    return { reportText: "QUESTION: which key" };
  });
  const run = await runEngine(root, {}, deps(sessions((o, r) => (o.step === "decide" ? { reportText: "NEEDS OWNER: a key" } : s(r, o)))));
  assert.equal(run.reason, "nothing runnable");
  const rows = (ref) => git(root, "show", `${ref}:memory-bank/decisions.md`).split(/\r?\n/).filter((l) => l.includes("Answer to Q-01: blue"));
  assert.equal(rows("main").length, 1);
  assert.deepEqual(rows("main"), rows("task/001-t001"));
  assert.deepEqual(git(root, "show", "main:memory-bank/activeContext.md").match(/^\| Q-\d+/gm), ["| Q-02"]);
  assert.deepEqual(readRun(root).replay, []);
});
