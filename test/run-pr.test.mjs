// df run in PR flow against a real (bare) remote: records written on the local base between tasks.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { carryLocal, syncBase, updateResumed } from "../scripts/lib/basesync.mjs";
import { resetRunner } from "../scripts/lib/exec.mjs";
import { beginTask, finishTask } from "../scripts/lib/flow.mjs";
import { lintMemory } from "../scripts/lib/memory.mjs";
import { nextTask } from "../scripts/lib/next.mjs";
import { readRun, runEngine, writeRequest, writeRun } from "../scripts/lib/run.mjs";
import { addQuestion, answerQuestion, recordTaskDone, setDecisionVerdict } from "../scripts/lib/runmemory.mjs";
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
  const progress = git(root, "show", "HEAD:memory-bank/progress.md");
  for (const id of ["001", "X1"]) assert.equal(count(progress, new RegExp(`^\\| ${id} \\|`, "gm")), 1, progress);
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

// ---------- both sides changed the same memory-bank file ----------

const row = (id) => `| ${id} | - | - | - | done | - |\n`;
const ask = (root, text, blocks) => addQuestion(root, { text, blocks, condition: "answered" });
const show = (root, ref, name) => git(root, "show", `${ref}:memory-bank/${name}`);
/** The call fails, says why, and leaves HEAD and the tree as they were. */
function refuses(root, call, why) {
  const head = git(root, "rev-parse", "HEAD");
  assert.match(call(), why);
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.equal(merging(root), false);
}
const syncMessage = (root) => {
  const r = syncBase(root, "origin", "main");
  assert.equal(r.ok, false);
  // The run shows the last line only.
  return r.message.split("\n").at(-1);
};
const carryMessage = (root) => {
  let message = "";
  assert.equal(carryLocal(root, "origin", "main", { why: (m) => (message = m) }), false);
  return message;
};

for (const squash of [false, true]) {
  const how = squash ? "squash" : "merge";

  test(`${how}: progress rows added on the remote and on the local base both survive a run`, async (t) => {
    const { root } = hub(t, { tasks: ["001"], squash });
    remoteCommit(root, () => append(root, "memory-bank/progress.md", row("R1")));
    append(root, "memory-bank/progress.md", row("X1"));
    commit(root, "docs: X1");
    assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "phase done");
    const progress = show(root, "origin/main", "progress.md");
    for (const id of ["R1", "X1", "001"]) assert.equal(count(progress, new RegExp(`^\\| ${id} \\|`, "gm")), 1, progress);
    assert.equal(git(root, "rev-parse", "main"), git(root, "rev-parse", "origin/main"));
  });

  for (const verdict of ["approve", "reject"]) {
    test(`${how}: a decision the owner settled (${verdict}) does not come back as pending with a resumed branch`, async (t) => {
      const { root } = hub(t, { tasks: ["001", "002"], squash, config: { run: { autonomy: "decide-safe" } } });
      let first = true;
      const s = sessions((o) => {
        if (o.step === "decide") return { reportText: `DECIDED: choice ${o.task}\nReason: spec\nAlternatives: none\nAssumptions: none` };
        if (o.step !== "implement" || !first) return {};
        if (!o.prompt.startsWith("Owner policy decision")) return { reportText: "QUESTION: which one" };
        return o.task === "001" ? { reportText: "BLOCKED: need a key" } : {};
      });
      await runEngine(root, {}, deps(s));
      assert.match(show(root, "origin/main", "decisions.md"), /^\| D-002 \|.*pending owner/m);
      first = false;
      setDecisionVerdict(root, "D-002", verdict, "use (the) other");
      answerQuestion(root, "Q-01", "the test key", new Date(), 2);
      commit(root, "docs: owner");
      assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "phase done");
      const decisions = show(root, "origin/main", "decisions.md");
      assert.equal(count(decisions, /^\| D-002 \|/gm), 1, decisions);
      assert.match(decisions, verdict === "approve" ? /^\| D-002 \|.*\(auto, confirmed\)/m : /^\| D-002 \|.*\(auto, rejected: use \(the\) other\)/m);
      assert.equal(count(decisions, /^\| D-001 \|/gm), 1, decisions);
      assert.equal(count(decisions, /Answer to Q-01/g), 1, decisions);
    });
  }
}

test("a verdict wins over pending whichever side it is on", (t) => {
  const pending = "| D-001 | 2026-12-01 | (auto, pending owner) a. Reason: b | 001 |\n";
  for (const local of [true, false]) {
    const { root } = hub(t);
    const add = (tag, id) => append(root, "memory-bank/decisions.md", pending.replace("pending owner", tag) + `| ${id} | 2026-12-01 | x | owner |\n`);
    remoteCommit(root, () => add(local ? "pending owner" : "rejected: no (a)", "D-002"));
    add(local ? "rejected: no (a)" : "pending owner", "D-003");
    commit(root, "docs: decisions");
    assert.equal(syncBase(root, "origin", "main").ok, true);
    const decisions = show(root, "HEAD", "decisions.md");
    assert.equal(count(decisions, /^\| D-001 \|/gm), 1, decisions);
    assert.match(decisions, /^\| D-001 \|.*rejected: no \(a\)/m);
    assert.match(decisions, /D-002[\s\S]*D-003/);
    resetRunner();
  }
});

for (const answered of [false, true]) {
  test(`one id for two different questions${answered ? ", one of them answered," : ""} stops the merge and names the id`, (t) => {
    const { root } = hub(t);
    remoteCommit(root, () => {
      ask(root, "which colour", "001");
      if (!answered) return;
      commit(root, "docs: Q-01");
      answerQuestion(root, "Q-01", "blue");
    });
    ask(root, "which key", "002");
    commit(root, "docs: Q-01");
    refuses(root, () => syncMessage(root), /Q-01/);
    git(root, "switch", "-q", "-c", "task/x", "origin/main");
    refuses(root, () => carryMessage(root), /Q-01/);
  });
}

test("a question answered on the remote is dropped from the local base, not taken for another one", (t) => {
  const { root } = hub(t);
  ask(root, "which key", "001");
  commit(root, "docs: Q-01");
  git(root, "push", "-q", "origin", "main");
  remoteCommit(root, () => answerQuestion(root, "Q-01", "blue"));
  ask(root, "which colour", "002");
  commit(root, "docs: Q-02");
  assert.deepEqual(syncBase(root, "origin", "main"), { ok: true, message: "" });
  const active = show(root, "HEAD", "activeContext.md");
  assert.equal(count(active, /Q-01/g), 0, active);
  assert.equal(count(active, /^\| Q-02 \|/gm), 1, active);
  assert.deepEqual(lintMemory(root).problems, []);
});

test("another memory-bank file changed on both sides stops the merge and names the file", (t) => {
  const { root } = hub(t);
  remoteCommit(root, () => append(root, "memory-bank/techContext.md", "theirs\n"));
  append(root, "memory-bank/techContext.md", "mine\n");
  commit(root, "docs: tech");
  refuses(root, () => syncMessage(root), /memory-bank\/techContext\.md/);
  git(root, "switch", "-q", "-c", "task/x", "origin/main");
  refuses(root, () => carryMessage(root), /memory-bank\/techContext\.md/);
});

test("run: such a conflict sets the task aside with the reason; once the owner has merged, the task goes on and keeps both", async (t) => {
  const { root } = hub(t, { tasks: ["001"], squash: true });
  append(root, "memory-bank/techContext.md", "mine\n");
  commit(root, "docs: tech");
  // 001 carries the local record and is parked; then the remote changes the same file.
  await runEngine(root, {}, deps(blocks("001")));
  remoteCommit(root, () => append(root, "memory-bank/techContext.md", "theirs\n"));
  answerQuestion(root, "Q-01", "the test key");
  commit(root, "docs: answer");
  assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "nothing runnable");
  assert.match(readRun(root).skipped[0].reason, /memory-bank\/techContext\.md/);
  assert.match(show(root, "main", "techContext.md"), /mine/);

  // The owner merges by hand, as the question asks.
  spawnSync("git", ["merge", "-q", "origin/main"], { cwd: root });
  const file = path.join(root, "memory-bank", "techContext.md");
  fs.writeFileSync(file, fs.readFileSync(file, "utf8").split(/\r?\n/).filter((l) => !/^[<=>]{7}/.test(l)).join("\n"));
  answerQuestion(root, "Q-02", "merged");
  commit(root, "merge");
  assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "phase done");
  const tech = show(root, "origin/main", "techContext.md");
  assert.ok(/^mine$/m.test(tech) && /^theirs$/m.test(tech), tech);
});

for (const squash of [false, true]) {
  test(`${squash ? "squash" : "merge"}: an answer recorded on a branch that never had the question counts as its answer`, async (t) => {
    const { root } = hub(t, { tasks: ["001", "002"], squash });
    ask(root, "which key", "001");
    commit(root, "docs: Q-01");
    // Started by hand, so without the local records; the run continues it.
    assert.ok(beginTask(root, "002").ok);
    writeRun(root, { id: "r1", status: "stopped", current: { task: "002", step: "implement", round: 0 } });
    const s = sessions((o, r) => {
      if (o.task === "002" && o.step === "implement") writeRequest(r, "answer", { q: "Q-01", text: "the test key" });
      return {};
    });
    assert.equal((await runEngine(root, {}, deps(s))).reason, "phase done");
    assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["002", "001"]);
    assert.equal(count(show(root, "origin/main", "decisions.md"), /Answer to Q-01/g), 1);
    assert.equal(count(show(root, "origin/main", "activeContext.md"), /Q-01/g), 0);
  });
}

test("run: a parked branch that conflicts with the local base names the local base, and merging it by hand helps", async (t) => {
  const { root } = hub(t, { tasks: ["001"] });
  const note = (text) => fs.writeFileSync(path.join(root, "docs", "note.md"), text);
  const s = sessions((o) => {
    if (o.step !== "implement") return {};
    note("branch\n");
    return { reportText: "BLOCKED: need a key" };
  });
  await runEngine(root, {}, deps(s));
  answerQuestion(root, "Q-01", "the test key");
  note("owner\n");
  commit(root, "docs: answer and note");
  await runEngine(root, {}, deps(sessions()));
  assert.match(readRun(root).skipped[0].reason, /from the local main: a conflict outside memory-bank\/: docs\/note\.md/);
  assert.match(show(root, "main", "activeContext.md"), /the owner merges the local main into task\/001-t001 by hand/);

  answerQuestion(root, "Q-02", "merged");
  commit(root, "docs: answer");
  git(root, "switch", "-q", "task/001-t001");
  spawnSync("git", ["merge", "-q", "main"], { cwd: root });
  note("both\n");
  commit(root, "merge main");
  git(root, "switch", "-q", "main");
  assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "phase done");
  assert.equal(git(root, "show", "origin/main:docs/note.md"), "both");
});

// ---------- rows the remote archived meanwhile ----------

const DECISION = "| D-001 | 2026-12-01 | (auto, pending owner) a. Reason: b | 010 |\n";
const TABLES =
  "# Phase 3\n\n| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n" + row("010") +
  "\n| ID | Date | Decision | Source |\n|---|---|---|---|\n" + DECISION.replace("pending owner", "confirmed");
const archive3 = (root) => {
  fs.mkdirSync(path.join(root, "memory-bank", "archive"), { recursive: true });
  fs.writeFileSync(path.join(root, "memory-bank", "archive", "phase-3.md"), TABLES);
};

test("a parked branch does not bring archived progress and decision rows back", (t) => {
  const { root } = hub(t);
  // The branch holds the rows as other commits than the remote (a squash merge), from before the archive.
  git(root, "switch", "-q", "-c", "task/x");
  append(root, "memory-bank/progress.md", row("010").replace("done", "auto-merge pending") + row("X1"));
  append(root, "memory-bank/decisions.md", DECISION + "| D-002 | 2026-12-01 | mine | 001 |\n");
  commit(root, "parked");
  git(root, "switch", "-q", "main");
  remoteCommit(root, () => {
    archive3(root);
    append(root, "memory-bank/progress.md", row("P3R"));
    append(root, "memory-bank/decisions.md", "| D-003 | 2026-12-01 | theirs | owner |\n");
  });
  git(root, "switch", "-q", "task/x");
  assert.equal(updateResumed(root, "origin", "main"), true);
  const progress = show(root, "HEAD", "progress.md");
  assert.deepEqual(["010", "X1", "P3R"].map((id) => count(progress, new RegExp(`^\\| ${id} \\|`, "gm"))), [0, 1, 1], progress);
  const decisions = show(root, "HEAD", "decisions.md");
  assert.deepEqual(["D-001", "D-002", "D-003"].map((id) => count(decisions, new RegExp(`^\\| ${id} \\|`, "gm"))), [0, 1, 1], decisions);
});

test("a question answered in the remote's archive clashes with another one under its id", (t) => {
  const { root } = hub(t);
  remoteCommit(root, () => {
    ask(root, "which colour", "010");
    commit(root, "docs: Q-01");
    answerQuestion(root, "Q-01", "blue");
    const f = path.join(root, "memory-bank", "decisions.md");
    const line = fs.readFileSync(f, "utf8").split("\n").find((l) => l.includes("Q-01"));
    fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace(`${line}\n`, ""));
    archive3(root);
    append(root, "memory-bank/archive/phase-3.md", `${line}\n`);
  });
  ask(root, "which key", "002");
  commit(root, "docs: Q-01");
  refuses(root, () => syncMessage(root), /Q-01/);
});

test("a follow-up task added to a phase after its review can be finished; a review over open tasks cannot", (t) => {
  const { root } = hub(t, { tasks: ["001", "005"] });
  append(root, "memory-bank/progress.md", row("001") + row("P1R"));
  commit(root, "docs: phase 1 reviewed, 005 added later");
  assert.ok(beginTask(root, "005").ok);
  recordTaskDone(root, { id: "005", branch: "task/005-t005", agent: "builder", models: "sonnet", status: "done", where: "Task 005 done." });
  const f = finishTask(root, "005", { title: "T005" });
  assert.ok(f.ok, f.message);
  // The same records while the review itself is being recorded.
  const other = hub(t, { tasks: ["001", "005"] }).root;
  append(other, "memory-bank/progress.md", row("001") + row("P1R"));
  fs.writeFileSync(path.join(other, ".darkforge", "state.json"), JSON.stringify({ task: "P1R", phase: null }));
  assert.match(lintMemory(other).problems.join("\n"), /open tasks \(005\) but review P1R is recorded as done/);
});

// ---------- auto-merge in a plain run ----------

const AUTO = { git: { autoMerge: true } };

for (const squash of [false, true]) {
  test(`auto-merge (${squash ? "squash" : "merge"}): records between tasks go to the base, and no waiting task is built twice`, async (t) => {
    const { root } = hub(t, { tasks: ["001", "002", "003"], squash, queuePolls: 1000, config: AUTO });
    const lines = [];
    const s = sessions((o) => {
      lines.push(`${o.step} ${o.task}`);
      if (o.task === "001") return { reportText: "BLOCKED: need a key" };
      return {};
    });
    const r = await runEngine(root, {}, deps(s));
    assert.equal(r.reason, "waiting for PR merge");
    assert.deepEqual(lines, ["implement 001", "implement 002", "review 002", "implement 003", "review 003"]);
    assert.equal(git(root, "branch", "--show-current"), "main");
    assert.match(show(root, "main", "activeContext.md"), /^\| Q-01 \|/m);
    assert.deepEqual(readRun(root).tasks.map((x) => x.result), ["auto-merge pending", "auto-merge pending"]);
  });

  test(`auto-merge (${squash ? "squash" : "merge"}): an answer after the PR was queued is committed on the base; merged PRs are settled`, async (t) => {
    const { root } = hub(t, { tasks: ["001"], squash, queuePolls: 3, config: AUTO });
    // The PR carries the question; its answer is recorded on the base while the PR waits.
    ask(root, "which key", "009");
    commit(root, "docs: Q-01");
    const s = sessions();
    assert.equal((await runEngine(root, {}, deps(s))).reason, "waiting for PR merge");
    writeRequest(root, "answer", { q: "Q-01", text: "the test key" });
    for (let i = 0; i < 6 && (await runEngine(root, {}, deps(s))).reason === "waiting for PR merge"; i++);
    assert.equal(readRun(root).reason, "phase done");
    assert.equal(count(show(root, "main", "decisions.md"), /Answer to Q-01/g), 1);
    const progress = show(root, "main", "progress.md");
    assert.equal(count(progress, /^\| 001 \|.*\| done \|/gm), 1, progress);
    assert.equal(count(show(root, "main", "activeContext.md"), /Q-01/g), 0);
    assert.equal(git(root, "branch", "--list", "task/*"), "");
  });
}

test("auto-merge: the security entry of a task is kept until its PR has landed", async (t) => {
  const { root } = hub(t, { tasks: ["001"], queuePolls: 3, config: AUTO });
  const s = sessions((o) => (o.agent === "reviewer" ? { reportText: "APPROVED\nESCALATE: security - paths\nALL CHECKS PASSED" } : {}));
  assert.equal((await runEngine(root, {}, deps(s))).reason, "waiting for PR merge");
  assert.deepEqual(Object.keys(readRun(root).security), ["001"]);
  for (let i = 0; i < 6 && (await runEngine(root, {}, deps(s))).reason === "waiting for PR merge"; i++);
  assert.equal(readRun(root).reason, "phase done");
  assert.deepEqual(readRun(root).security, {});
});

test("auto-merge: a run started on the branch the manual flow left goes to the base first", async (t) => {
  const { root } = hub(t, { tasks: ["001"], queuePolls: 1000, config: AUTO });
  assert.ok(beginTask(root, "001").ok);
  recordTaskDone(root, { id: "001", branch: "task/001-t001", agent: "builder", models: "sonnet", status: "auto-merge pending", where: "Task 001 done." });
  assert.ok(finishTask(root, "001", { title: "T001" }).ok);
  const head = git(root, "rev-parse", "HEAD");
  writeRequest(root, "answer", { q: "Q-09", text: "yes" });
  assert.equal((await runEngine(root, {}, deps(sessions()))).reason, "waiting for PR merge");
  assert.equal(git(root, "rev-parse", "task/001-t001"), head);
  assert.match(show(root, "main", "decisions.md"), /Answer to Q-09: yes/);
  // The manual flow sees it too, until the owner gives the branch up.
  assert.equal(nextTask(root).kind, "waiting-merge");
  git(root, "branch", "-D", "task/001-t001");
  assert.equal(nextTask(root).kind, "task");
});

test("auto-merge: a base that cannot be synced stops the run with the reason", async (t) => {
  const { root } = hub(t, { tasks: ["001"], config: AUTO });
  append(root, "mine.js", "1\n");
  commit(root, "my code");
  const r = await runEngine(root, {}, deps(sessions()));
  assert.equal(r.status, "stopped");
  assert.match(r.reason, /^could not update the base branch: .*fast-forward/i);
  assert.equal(git(root, "log", "-1", "--format=%s", "main"), "my code");
});

test("an automatic decision on the remote that mentions a question neither answers nor drops it", (t) => {
  const { root } = hub(t);
  ask(root, "which key", "001");
  commit(root, "docs: Q-01");
  remoteCommit(root, () => {
    ask(root, "which colour", "002");
    append(root, "memory-bank/decisions.md", "| D-001 | 2026-12-01 | (auto, pending owner) Q-01 aside: x | 002 |\n");
  });
  // Two open questions under one id: the mention does not make the remote's one answered.
  refuses(root, () => syncMessage(root), /Q-01/);
  git(root, "reset", "-q", "--hard", "HEAD~1");
  append(root, "memory-bank/backlog.md", "- local\n");
  commit(root, "docs: backlog");
  assert.deepEqual(syncBase(root, "origin", "main"), { ok: true, message: "" });
  assert.match(show(root, "HEAD", "activeContext.md"), /\| Q-01 \| which colour/);
});
