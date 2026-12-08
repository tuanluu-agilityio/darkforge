// df run in PR flow against a real (bare) remote: records written on the local base between tasks.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { carryLocal, syncBase } from "../scripts/lib/basesync.mjs";
import { resetRunner } from "../scripts/lib/exec.mjs";
import { beginTask, finishTask } from "../scripts/lib/flow.mjs";
import { lintMemory } from "../scripts/lib/memory.mjs";
import { readRun, runEngine } from "../scripts/lib/run.mjs";
import { addQuestion, answerQuestion, recordTaskDone } from "../scripts/lib/runmemory.mjs";
import { git, hub } from "./helpers/hub.mjs";

afterEach(() => resetRunner());

/** Fake session runner: every step succeeds unless script(opts, root) says otherwise. */
const sessions = (script = () => ({})) => async (root, o) => ({
  code: 0, timedOut: false, sessionId: `s-${o.step}-${o.task}`, usage: null, limitHit: false, authError: false, quota: null,
  reportText: o.step === "review" ? "APPROVED\nALL CHECKS PASSED" : "DONE\nGate: ALL CHECKS PASSED\nDecisions: none\nHow to try: npm test",
  ...script(o, root),
});
const deps = (runSession) => ({ runSession, notify: () => {}, now: () => new Date("2026-12-01T10:00:00Z"), pid: process.pid });
const blocks = (...ids) => sessions((o) => (ids.includes(o.task) && o.step === "implement" ? { reportText: "BLOCKED: need a key" } : {}));

const count = (text, re) => (text.match(re) ?? []).length;
const merging = (root) => fs.existsSync(path.join(root, ".git", "MERGE_HEAD"));
const append = (root, rel, text) => fs.appendFileSync(path.join(root, rel), text);
function commit(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}
/** Someone else's commit on the remote's main; the local main does not move. */
function remoteCommit(root, change) {
  git(root, "switch", "-q", "-c", "other", "origin/main");
  change();
  commit(root, "other work");
  git(root, "push", "-q", "origin", "other:main");
  git(root, "switch", "-q", "main");
  git(root, "branch", "-D", "other");
}

for (const squash of [false, true]) {
  const how = squash ? "PR flow with squash merges" : "PR flow";

  test(`${how}: a question on the local base does not stop the run and reaches the remote`, async (t) => {
    const { root } = hub(t, { tasks: ["001", "002", "003"], squash });
    const r = await runEngine(root, {}, deps(blocks("001")));
    assert.equal(r.reason, "nothing runnable");
    assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["002", "003"]);
    assert.match(git(root, "show", "origin/main:memory-bank/activeContext.md"), /\| Q-01 \|/);
    assert.equal(git(root, "rev-parse", "main"), git(root, "rev-parse", "origin/main"));
  });

  test(`${how}: questions between merges all reach the remote once, and an answer later does too`, async (t) => {
    const { root } = hub(t, { tasks: ["001", "002", "003", "004", "005"], squash });
    await runEngine(root, {}, deps(blocks("001", "003")));
    assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["002", "004", "005"]);
    const active = git(root, "show", "origin/main:memory-bank/activeContext.md");
    for (const q of [/^\| Q-01 \|/gm, /^\| Q-02 \|/gm]) assert.equal(count(active, q), 1, active);
    assert.equal(git(root, "rev-parse", "main"), git(root, "rev-parse", "origin/main"));

    answerQuestion(root, "Q-01", "use the test key");
    answerQuestion(root, "Q-02", "use the same key");
    commit(root, "docs: owner answers");
    const r = await runEngine(root, {}, deps(sessions()));
    assert.equal(r.reason, "phase done");
    const decisions = fs.readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8");
    for (const q of [/Answer to Q-01/g, /Answer to Q-02/g]) assert.equal(count(decisions, q), 1, decisions);
    assert.deepEqual(lintMemory(root).problems, []);
    const progress = git(root, "show", "origin/main:memory-bank/progress.md");
    for (const id of ["001", "002", "003", "004", "005"]) assert.equal(count(progress, new RegExp(`^\\| ${id} \\|.*\\| done \\|`, "gm")), 1, progress);
  });
}

test("squash: a document of the local base that the task changed further does not stop the cleanup", async (t) => {
  const { root } = hub(t, { tasks: ["001"], squash: true });
  append(root, "docs/note.md", "draft\n");
  commit(root, "docs: note");
  const s = sessions((o, r) => {
    if (o.step !== "implement") return {};
    fs.writeFileSync(path.join(r, "docs", "note.md"), "final\n");
    commit(r, "feat: note");
    return {};
  });
  assert.equal((await runEngine(root, {}, deps(s))).reason, "phase done");
  assert.equal(git(root, "show", "main:docs/note.md"), "final");
  assert.equal(git(root, "rev-parse", "main"), git(root, "rev-parse", "origin/main"));
});

test("a question on the local base survives a task that did not carry it (manual flow)", (t) => {
  const { root } = hub(t, { squash: true });
  addQuestion(root, { text: "which key", blocks: "001", condition: "answered" });
  commit(root, "docs: Q-01");
  assert.ok(beginTask(root, "002").ok);
  recordTaskDone(root, { id: "002", branch: "task/002-t002", agent: "builder", models: "sonnet", status: "done", where: "Task 002 done." });
  const f = finishTask(root, "002", { title: "T002" });
  assert.ok(f.ok, f.message);
  const active = git(root, "show", "main:memory-bank/activeContext.md");
  assert.match(active, /Task 002 done\./);
  assert.equal(count(active, /^\| Q-01 \|/gm), 1, active);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("syncBase leaves the owner's own unpushed code commit alone", (t) => {
  const { root } = hub(t);
  remoteCommit(root, () => append(root, "other.txt", "x\n"));
  append(root, "mine.js", "1\n");
  commit(root, "my code");
  const head = git(root, "rev-parse", "HEAD");
  const r = syncBase(root, "origin", "main");
  assert.equal(r.ok, false);
  assert.match(r.message, /git pull failed:[\s\S]*fast-forward/i);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(merging(root), false);
});

test("carryLocal does not publish the owner's own unpushed code commit", (t) => {
  const { root } = hub(t);
  append(root, "mine.js", "1\n");
  commit(root, "my code");
  git(root, "switch", "-q", "-c", "task/x", "origin/main");
  assert.equal(carryLocal(root, "origin", "main"), true);
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"));
});

test("carryLocal keeps what the remote gained meanwhile, and both sides' questions", (t) => {
  const { root } = hub(t);
  const done = (id) => recordTaskDone(root, { id, branch: `task/${id}-t${id}`, agent: "builder", models: "sonnet", status: "done", where: `Task ${id} done.` });
  remoteCommit(root, () => done("001"));
  addQuestion(root, { text: "which key", blocks: "002", condition: "answered" });
  append(root, "memory-bank/progress.md", "| X1 | - | - | - | done | - |\n");
  commit(root, "docs: Q-01");
  git(root, "switch", "-q", "-c", "task/x", "origin/main");
  assert.equal(carryLocal(root, "origin", "main"), true);
  assert.match(git(root, "show", "HEAD:memory-bank/progress.md"), /^\| 001 \|/m);
  const active = git(root, "show", "HEAD:memory-bank/activeContext.md");
  assert.match(active, /Task 001 done\./);
  assert.match(active, /^\| Q-01 \|/m);
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("carryLocal aborts on a conflict in docs/", (t) => {
  const { root } = hub(t);
  remoteCommit(root, () => append(root, "docs/note.md", "theirs\n"));
  append(root, "docs/note.md", "mine\n");
  commit(root, "docs: note");
  git(root, "switch", "-q", "-c", "task/x", "origin/main");
  assert.equal(carryLocal(root, "origin", "main"), false);
  assert.equal(git(root, "rev-parse", "HEAD"), git(root, "rev-parse", "origin/main"));
  assert.equal(merging(root), false);
});

test("hub: a queued PR reads as not merged for queuePolls lookups, then it has landed", (t) => {
  const { root, log } = hub(t, { queuePolls: 2 });
  assert.ok(beginTask(root, "001").ok);
  recordTaskDone(root, { id: "001", branch: "task/001-t001", agent: "builder", models: "sonnet", status: "done", where: "Task 001 done." });
  // Lookup 1 is the state check after the merge; lookup 2 the re-run's search for a merged PR.
  for (const want of [/is not merged yet/, /still waiting in a merge queue/]) {
    const f = finishTask(root, "001", { title: "T001" });
    assert.equal(f.ok, false);
    assert.match(f.message, want);
  }
  const f = finishTask(root, "001", { title: "T001" });
  assert.ok(f.ok, f.message);
  assert.match(git(root, "show", "main:memory-bank/progress.md"), /^\| 001 \|/m);
  assert.ok(log.some((l) => l.startsWith("gh pr view 1")));
});
