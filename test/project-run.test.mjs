// df run --all: the roadmap loop, sessions limited to allowed paths, waiting for auto-merged PRs.
// Real git in temp directories; claude and gh are fakes.
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { main } from "../scripts/darkforge.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import { resetRunner, setRunner } from "../scripts/lib/exec.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { specHash } from "../scripts/lib/project.mjs";
import { lintMemory } from "../scripts/lib/memory.mjs";
import { planProblems } from "../scripts/lib/plancheck.mjs";
import { phaseChecks, phaseTokens, projectSteps } from "../scripts/lib/projectrun.mjs";
import { readRun, runEngine, runLock, writeRequest, writeRun } from "../scripts/lib/run.mjs";
import { readRunEvents } from "../scripts/lib/runevents.mjs";
import { allowedPath } from "../scripts/lib/sessionlimits.mjs";
import { readState, writeState } from "../scripts/lib/state.mjs";
import { startTask } from "../scripts/lib/task.mjs";
import { git, hub } from "./helpers/hub.mjs";
import "./helpers/isolated-home.mjs";

afterEach(() => resetRunner());

// ---------- fixtures ----------

const specText = (phases) =>
  `# Spec\n\n## Requirements\n\n| ID | Requirement | Auto checks | Manual checks |\n|---|---|---|---|\n${Object.keys(phases).map((n) => `| R${n} | r | check ${n} | - |\n`).join("")}`;
const roadmapText = (phases) =>
  `# Roadmap: p\n\n${Object.entries(phases)
    .map(([n, depends]) => `## Phase ${n}: Name ${n}\n\nGoal: g\nScope: R${n}\nDepends: ${depends}\nBlocked by: none\nEstimate: 1000\n\nAcceptance:\n- check ${n}\n`)
    .join("\n")}`;
const planText = (n, tasks) =>
  `# Phase ${n}: x\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n` +
  Object.entries(tasks).map(([id, dep]) => `| ${id} | T${id} | ${dep} | low | builder/sonnet | reviewer/opus | works | t |\n`).join("") +
  "\n## Exit checklist\n\n- [ ] All tasks merged\n- [ ] Quality gate passes\n- [ ] Memory bank updated\n";
const packageText = (id) => `# Task ${id}: T${id}\n\nAgent: builder · Model: sonnet · Branch: task/${id}-t${id} · Reviewer: reviewer/opus · Risk: low\n`;
const row = (id, status = "done") => `| ${id} | task/${id}-x | orchestrator | - | ${status} | - |\n`;
const approval = (spec) => JSON.stringify({ id: "A1", approvedAt: "2026-12-01T00:00:00Z", files: { "docs/spec.md": specHash(spec) }, changes: [] });

/** A usage limit ends the run. */
const STOPS = { waitOnLimit: false };
const PHASES = { 1: "none", 2: "1", 3: "none" };
const ONE = { 1: { "001": "none", "002": "001" } };

/** Spec, roadmap, approval, plans and packages: { path: text }. */
function projectFiles(phases, planned) {
  const spec = specText(phases);
  const files = { "docs/spec.md": spec, "docs/roadmap.md": roadmapText(phases), ".darkforge/approval.json": approval(spec) };
  for (const [n, tasks] of Object.entries(planned)) {
    files[`docs/plans/phase-${n}-x.md`] = planText(n, tasks);
    for (const id of Object.keys(tasks)) files[`docs/tasks/${id}-t${id}.md`] = packageText(id);
  }
  return files;
}
const put = (root, rel, text) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), text);
};
const read = (root, rel) => fs.readFileSync(path.join(root, rel), "utf8").replace(/\r\n/g, "\n");
const exists = (root, rel) => fs.existsSync(path.join(root, rel));
function commit(root, message) {
  git(root, "add", "-A");
  git(root, "commit", "-q", "-m", message);
}

/** A real repository without a remote. phases: { n: Depends }; planned: { n: { task id: Depends } }. */
function projectRepo(t, { phases = PHASES, planned = ONE, run = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df project run "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  git(root, "init", "-q", "--template=");
  git(root, "symbolic-ref", "HEAD", "refs/heads/main");
  for (const [k, v] of [["user.name", "t"], ["user.email", "t@example.com"], ["commit.gpgsign", "false"]]) git(root, "config", k, v);
  put(root, "check.js", 'console.log("ALL CHECKS PASSED")\n');
  applyInit(root, { config: { project: { name: "p" }, gate: { command: { windows: "node check.js", unix: "node check.js" } }, git: { remote: null, prFlow: false }, run } });
  for (const [rel, text] of Object.entries(projectFiles(phases, planned))) put(root, rel, text);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), Object.keys(planned).map((n) => row(`P${n}`)).join(""));
  commit(root, "init");
  return root;
}

/** The same project in PR flow with auto-merge (phase 1 only). */
const autoHub = (t, { phases = { 1: "none" }, tasks = { "001": "none", "002": "001" }, config = {}, ...o } = {}) => {
  const files = projectFiles(phases, { 1: tasks });
  files["docs/plans/phase-1-core.md"] = files["docs/plans/phase-1-x.md"];
  delete files["docs/plans/phase-1-x.md"];
  return hub(t, { tasks: Object.keys(tasks), files, config: { ...config, git: { autoMerge: true } }, ...o });
};

const sessions = (script = () => ({})) => {
  const fn = async (root, o) => {
    fn.lines.push(`${o.step} ${o.task}`);
    const report = o.step === "review" ? "APPROVED\nALL CHECKS PASSED" : "DONE\nGate: ALL CHECKS PASSED\nDecisions: none\nHow to try: npm test";
    return { code: 0, timedOut: false, sessionId: `s-${o.step}-${o.task}`, usage: null, limitHit: false, authError: false, quota: null, reportText: report, ...((await script(o, root)) ?? {}) };
  };
  fn.lines = [];
  return fn;
};

/** Fake phase steps: a review records its row on the base; a plan stops the run. Both are listed in `steps.calls`. */
function fakeSteps(over = {}) {
  const calls = [];
  const factory = (ctx) => ({
    planPhase: async (n, carry) => {
      calls.push(`plan ${n}`);
      return over.planPhase ? over.planPhase(ctx, n, carry) : { stop: `plan ${n}` };
    },
    reviewPhase: async (n, id, carry) => {
      calls.push(`review ${id}`);
      if (over.reviewPhase) return over.reviewPhase(ctx, n, id, carry);
      fs.appendFileSync(path.join(ctx.root, "memory-bank", "progress.md"), row(id));
      commit(ctx.root, `docs: ${id}`);
      return undefined;
    },
  });
  factory.calls = calls;
  return factory;
}
const deps = (runSession, steps = fakeSteps(), extra = {}) => ({
  runSession, projectSteps: steps, notify: () => {}, warn: () => {}, sleep: async () => {}, now: () => new Date("2026-12-01T10:00:00Z"), pid: process.pid, ...extra,
});
const all = (root, d) => runEngine(root, { all: true }, d);

// ---------- the loop ----------

test("--all needs a valid approval; no session starts without one", async (t) => {
  const root = projectRepo(t);
  const s = sessions();
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "more\n");
  commit(root, "spec edit");
  assert.equal((await all(root, deps(s))).reason, "approval changed");
  fs.rmSync(path.join(root, ".darkforge", "approval.json"));
  commit(root, "no approval");
  assert.equal((await all(root, deps(s))).reason, "project not approved");
  assert.deepEqual(s.lines, []);
  assert.equal(readRun(root).mode, "project");
});

test("--all runs the tasks of a planned phase, then its review, to the end of the project", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" } });
  const s = sessions();
  const steps = fakeSteps();
  const r = await all(root, deps(s, steps));
  assert.deepEqual(s.lines, ["implement 001", "review 001", "implement 002", "review 002"]);
  assert.deepEqual(steps.calls, ["review P1R"]);
  assert.deepEqual([r.reason, r.status], ["project done", "done"]);
});

test("--all: a task set aside lets an independent phase run; with nothing left it waits on the owner", async (t) => {
  const root = projectRepo(t, { planned: { ...ONE, 3: { "005": "none" } } });
  const s = sessions((o) => (o.task === "001" ? { reportText: "BLOCKED: need a key" } : {}));
  const steps = fakeSteps();
  const r = await all(root, deps(s, steps));
  assert.deepEqual(s.lines, ["implement 001", "implement 005", "review 005"]);
  assert.deepEqual(steps.calls, ["review P3R"]);
  assert.deepEqual([r.reason, r.status], ["waiting on owner: Q-01", "stopped"]);
});

test("--all: an unusable roadmap is a stop reason that names the problem", async (t) => {
  const root = projectRepo(t);
  put(root, "docs/roadmap.md", roadmapText(PHASES).replace("Depends: 1", "Depends: 9"));
  commit(root, "bad roadmap");
  const r = await all(root, deps(sessions()));
  assert.equal(r.status, "stopped");
  assert.match(r.reason, /phase 2 depends on "9"/);
});

test("--all and --once or --package-only print the usage", async (t) => {
  const root = projectRepo(t);
  for (const other of ["--once", "--package-only"]) {
    let err = "";
    const code = await main(["run", "--all", other], { cwd: root, stdout: () => {}, stderr: (s) => (err += s) });
    assert.equal(code, 1);
    assert.match(err, /^usage: darkforge run .*--all/);
  }
  assert.equal(readRun(root), null);
});

test("an open phase step: a plain run refuses and keeps it, with run.phases; --all continues it", async (t) => {
  const root = projectRepo(t, { planned: {}, run: STOPS });
  let ended = false;
  const carries = [];
  const steps = fakeSteps({
    planPhase: async (ctx, n, carry) => {
      carries.push(carry?.step ?? null);
      if (ended) {
        assert.equal(readState(ctx.root).task, "P1");
        return { stop: "seen" };
      }
      assert.ok(ctx.openBranch("P1", "plan").ok);
      ctx.save({ current: { kind: "plan", phase: n, task: "P1", step: "manager" }, phases: { 1: { manager: "m1" } } });
      await ctx.session({ task: "P1", step: "manager", role: "manager", allow: ["docs/plans/"] });
    },
  });
  await all(root, deps(sessions(() => ({ limitHit: true })), steps));
  const s = sessions();
  assert.equal((await runEngine(root, {}, deps(s))).reason, "a whole-project step is open; continue with darkforge run --all");
  assert.deepEqual(s.lines, []);
  assert.deepEqual([readRun(root).current.kind, readRun(root).phases], ["plan", { 1: { manager: "m1" } }]);
  ended = true;
  assert.equal((await all(root, deps(sessions(), steps))).reason, "seen");
  assert.deepEqual(carries, [null, "manager"]);
  assert.deepEqual(readRun(root).phases, { 1: { manager: "m1" } });
});

test("a task left active by something else is parked, not lost, and its work is resumed", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" } });
  assert.ok(startTask(root, "002", "t002").ok);
  put(root, "src/mine.js", "1\n");
  const r = await all(root, deps(sessions()));
  assert.equal(r.reason, "project done");
  assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["001", "002"]);
  assert.ok(git(root, "ls-tree", "-r", "--name-only", "main").includes("src/mine.js"));
});

test("askOwner with a phase id: on an open branch and on the base; the answer unblocks the phase", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none", 2: "none" }, planned: {} });
  const steps = fakeSteps({
    planPhase: async (ctx, n) => {
      if (ctx.getRun().answers[`P${n}`]) return { stop: `answered ${ctx.getRun().answers[`P${n}`]}` };
      if (n === 1) {
        assert.ok(ctx.openBranch("P1", "plan").ok);
        put(root, "docs/plans/draft.md", "x\n");
      }
      ctx.askOwner(`P${n}`, "which colour", "answered");
    },
  });
  const r = await all(root, deps(sessions(), steps));
  assert.equal(r.reason, "waiting on owner: Q-01, Q-02");
  assert.match(read(root, "memory-bank/activeContext.md"), /\| Q-01 \|.*\| P1 \|\n\| Q-02 \|.*\| P2 \|/);
  assert.equal(git(root, "show", "task/P1-plan:docs/plans/draft.md"), "x");
  assert.equal(git(root, "status", "--porcelain"), "");
  writeRequest(root, "answer", { q: "Q-01", text: "blue" });
  assert.equal((await all(root, deps(sessions(), steps))).reason, "answered Q-01: blue");
});

test("openBranch resumes an existing branch with what the base gained meanwhile", async (t) => {
  const root = projectRepo(t, { planned: {} });
  git(root, "branch", "task/P1-plan");
  put(root, "docs/new.md", "x\n");
  commit(root, "base moved");
  const steps = fakeSteps({
    planPhase: async (ctx) => {
      const r = ctx.openBranch("P1", "plan");
      assert.ok(r.ok, r.message);
      assert.equal(readState(root).task, "P1");
      assert.ok(exists(root, "docs/new.md"));
      return { stop: git(root, "branch", "--show-current") };
    },
  });
  assert.equal((await all(root, deps(sessions(), steps))).reason, "task/P1-plan");
});

// ---------- sessions with allowed paths ----------

test("allowedPath: exact files and prefixes; no way out with .., another case or a longer name", () => {
  const allow = ["docs/plans/", "docs/roadmap.md"];
  for (const p of ["docs/plans/a.md", "docs/plans/sub/a.md", "docs/roadmap.md"]) assert.equal(allowedPath(p, allow), true, p);
  for (const p of ["docs/plans/../../src/a.js", "docs/plans", "docs/plans-x/a.md", "Docs/Plans/a.md", "docs/Roadmap.md", "docs/roadmap.md/x", "docs/roadmap.md.bak", "docs\\plans\\a.md"]) {
    assert.equal(allowedPath(p, allow), false, p);
  }
});

/** Run one session with allow ["docs/plans/"] on task/P1-plan; act(root) is what the session does. */
async function limited(t, act, before = () => {}) {
  const root = projectRepo(t);
  let head;
  const steps = fakeSteps({
    planPhase: async (ctx) => {
      assert.ok(ctx.openBranch("P1", "plan").ok);
      before(root);
      head = git(root, "rev-parse", "HEAD");
      await ctx.session({ task: "P1", step: "manager", role: "manager", allow: ["docs/plans/"] });
      return { stop: "end" };
    },
  });
  fs.writeFileSync(path.join(root, "memory-bank", "progress.md"), read(root, "memory-bank/progress.md").replace(row("P1"), ""));
  commit(root, "not planned");
  const main0 = git(root, "rev-parse", "main");
  const r = await all(root, deps(sessions((_o, rt) => void act(rt)), steps));
  assert.equal(r.reason, "end");
  assert.equal(git(root, "branch", "--show-current"), "task/P1-plan");
  assert.equal(git(root, "rev-parse", "HEAD"), head);
  assert.equal(git(root, "rev-parse", "main"), main0);
  const [cleaned] = readRun(root).cleaned;
  const status = git(root, "status", "--porcelain", "-uall", "--no-renames").split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return { root, cleaned, status, summary: fs.readFileSync(r.summaryFile, "utf8"), stray: (rel) => read(root, `${cleaned.keptIn}/${rel}`) };
}

test("allow: what a session commits outside its paths is undone, with copies; the allowed file stays", async (t) => {
  const { root, cleaned, status, stray, summary } = await limited(t, (r) => {
    put(r, "src/x.js", "1\n");
    fs.appendFileSync(path.join(r, "docs", "spec.md"), "scribble\n");
    put(r, "docs/plans/phase-9.md", "plan\n");
    commit(r, "all of it");
  });
  assert.deepEqual(status, ["?? docs/plans/phase-9.md"]);
  assert.equal(cleaned.keptIn, `.darkforge/runs/${readRun(root).id}/stray/manager-P1-1`);
  assert.deepEqual(cleaned.paths, ["docs/spec.md", "src/x.js"]);
  assert.equal(stray("src/x.js"), "1\n");
  assert.match(stray("docs/spec.md"), /scribble\n$/);
  // The commit itself can still be found.
  assert.equal(cleaned.commits.length, 1);
  assert.equal(git(root, "log", "-1", "--format=%s", cleaned.commits[0]), "all of it");
  assert.ok(summary.includes(cleaned.commits[0]) && summary.includes("src/x.js"), summary);
});

test("allow: renames count with both paths; files there before and darkforge's own state stay", async (t) => {
  const { root, status, stray } = await limited(
    t,
    (r) => {
      git(r, "mv", "check.js", "docs/plans/check.js");
      git(r, "mv", "docs/plans/phase-1-x.md", "moved.md");
      put(r, "new dir/[a].txt", "x\n");
      put(r, ".darkforge/run-requests/x.txt", "request\n");
      git(r, "add", "-f", ".darkforge/state.json");
      git(r, "commit", "-q", "-m", "state");
    },
    (r) => put(r, "owner.txt", "mine\n"),
  );
  assert.deepEqual(status.sort(), ["?? docs/plans/check.js", "?? owner.txt", "D docs/plans/phase-1-x.md"].sort());
  assert.ok(exists(root, "check.js") && !exists(root, "moved.md") && !exists(root, "new dir/[a].txt"));
  assert.match(stray("moved.md"), /# Phase 1/);
  assert.equal(stray("new dir/[a].txt"), "x\n");
  assert.equal(readState(root).task, "P1");
  assert.ok(exists(root, ".darkforge/run-requests/x.txt"));
});

test("allow: a file hidden by a changed .gitignore is undone too", async (t) => {
  const { root, status, stray } = await limited(t, (r) => {
    fs.appendFileSync(path.join(r, ".gitignore"), "src/\n");
    put(r, "src/x.js", "1\n");
  });
  assert.deepEqual(status, []);
  assert.equal(exists(root, "src/x.js"), false);
  assert.equal(stray("src/x.js"), "1\n");
});

test("allow: another spelling of a path is no way around the limit", async (t) => {
  const { root, status } = await limited(t, (r) => {
    // One file with docs/spec.md on Windows and macOS, a new file elsewhere.
    const text = read(r, "docs/spec.md");
    put(r, "DOCS/Spec.md", `${text}scribble\n`);
    put(r, "docs/plans/../../src/x.js", "1\n");
    commit(r, "spelling");
  });
  assert.deepEqual(status, []);
  assert.doesNotMatch(read(root, "docs/spec.md"), /scribble/);
  assert.equal(exists(root, "src/x.js"), false);
});

test("a task that is active while another branch is checked out stops --all with the reason", async (t) => {
  const root = projectRepo(t);
  assert.ok(startTask(root, "002", "t002").ok);
  git(root, "switch", "-q", "main");
  const r = await all(root, deps(sessions()));
  assert.equal(r.status, "stopped");
  assert.match(r.reason, /^task 002 is active and cannot be parked: .*not on a task\/002/);
});

test("allow: a session that commits on a new branch is put back; its allowed file stays", async (t) => {
  const { root, status } = await limited(t, (r) => {
    git(r, "switch", "-q", "-c", "mine");
    put(r, "src/x.js", "1\n");
    put(r, "docs/plans/phase-9.md", "plan\n");
    commit(r, "elsewhere");
  });
  assert.deepEqual(status, ["?? docs/plans/phase-9.md"]);
  assert.equal(git(root, "log", "-1", "--format=%s", "mine"), "elsewhere");
});

test("allow: a commit on the base branch is taken off it and kept; another worktree's commit is left alone", async (t) => {
  const { root, cleaned, status } = await limited(
    t,
    (r) => {
      git(r, "switch", "-q", "main");
      put(r, "src/x.js", "1\n");
      commit(r, "on main");
      const wt = path.join(r, "..", `${path.basename(r)} wt`);
      t.after(() => fs.rmSync(wt, { recursive: true, force: true, maxRetries: 5 }));
      git(r, "worktree", "add", "-q", wt, "owner");
      put(wt, "own.js", "1\n");
      commit(wt, "owner's work");
    },
    (r) => git(r, "branch", "owner", "main"),
  );
  assert.deepEqual(status, []);
  assert.equal(git(root, "log", "-1", "--format=%s", cleaned.commits[0]), "on main");
  assert.equal(git(root, "log", "-1", "--format=%s", "owner"), "owner's work");
});

test("allow: an unfinished merge and a deleted start branch are put right", async (t) => {
  const { root, status } = await limited(t, (r) => {
    git(r, "switch", "-q", "-c", "side", "main");
    put(r, "src/y.js", "1\n");
    commit(r, "side");
    git(r, "switch", "-q", "main");
    git(r, "branch", "-D", "task/P1-plan");
    git(r, "merge", "-q", "--no-ff", "--no-commit", "side");
  });
  assert.deepEqual(status, []);
  assert.equal(exists(root, ".git/MERGE_HEAD"), false);
});

// ---------- waiting for merges ----------

for (const squash of [false, true]) {
  test(`--all with auto-merge (${squash ? "squash" : "merge"}): the next task starts once the last one is on the remote base`, async (t) => {
    const { root } = autoHub(t, { queuePolls: 2, squash });
    let seen = null;
    const s = sessions((o) => {
      if (o.task === "002" && o.step === "implement") seen = git(root, "show", "origin/main:memory-bank/progress.md");
    });
    let slept = 0;
    const r = await all(root, deps(s, fakeSteps(), { sleep: async (ms) => void (slept += ms) }));
    assert.equal(r.reason, "project done");
    assert.match(seen, /^\| 001 \|.*\| done \|/m);
    assert.equal(slept, 4 * 60_000);
    assert.deepEqual(readRun(root).tasks.map((x) => [x.id, x.result]), [["001", "merged"], ["002", "merged"]]);
    assert.equal(git(root, "branch", "--list", "task/*"), "");
  });
}

test("--all with a merge queue waits the same way", async (t) => {
  const { root } = autoHub(t, { queuePolls: 2, config: {} });
  const cfg = JSON.parse(read(root, ".darkforge/config.json"));
  put(root, ".darkforge/config.json", JSON.stringify({ ...cfg, git: { ...cfg.git, autoMerge: false } }));
  commit(root, "no auto-merge");
  git(root, "push", "-q", "origin", "main");
  const s = sessions();
  assert.equal((await all(root, deps(s))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001", "implement 002", "review 002"]);
});

test("--all: a PR that never merges stops the run; requests are handled meanwhile; the next --all goes on waiting", async (t) => {
  const { root } = autoHub(t, { queuePolls: 8, config: { run: { mergeWaitMinutes: 3 } } });
  const s = sessions();
  const first = await all(root, deps(s));
  assert.equal(first.reason, "waiting for PR merge");
  const c = readRun(root).current;
  assert.deepEqual([c.kind, c.phase, c.task], ["merge", 1, "001"]);
  assert.equal(git(root, "branch", "--show-current"), "main");
  assert.equal((await runEngine(root, {}, deps(s))).reason, "a whole-project step is open; continue with darkforge run --all");

  const stop = deps(s, fakeSteps(), { sleep: async () => void writeRequest(root, "stop") });
  assert.equal((await all(root, stop)).reason, "stopped by owner");
  assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  // Looks so far: 4 and 1.
  const r = await all(root, deps(s, fakeSteps(), { sleep: async () => {} }));
  assert.equal(r.reason, "waiting for PR merge", JSON.stringify(readRun(root).tasks));
  assert.deepEqual(s.lines, ["implement 001", "review 001", "implement 002", "review 002"]);
  assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["001"]);
});

test("--all: an answer and a rejected decision that arrive during the wait are both kept", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none", "002": "none" }, queuePolls: 1, squash: true, config: { run: STOPS } });
  const s = sessions((o) => {
    if (o.task === "001" && o.step === "implement" && !o.prompt.startsWith("Owner answer")) return { reportText: "BLOCKED: need a key" };
    if (o.step === "package") return { limitHit: true };
    return {};
  });
  let asked = false;
  const d = deps(s, fakeSteps(), {
    sleep: async () => {
      if (asked) return;
      asked = true;
      writeRequest(root, "answer", { q: "Q-01", text: "the test key" });
      writeRequest(root, "decision", { id: "D-009", verdict: "reject", note: "no" });
    },
  });
  // The decision belongs to the task whose PR is waiting.
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-009 | 2026-12-01 | (auto, pending owner) a. Reason: b | 002 |\n");
  commit(root, "docs: D-009");
  assert.equal((await all(root, d)).reason, "usage limit");
  assert.match(git(root, "show", "main:memory-bank/decisions.md"), /Answer to Q-01: the test key/);
  assert.deepEqual(readRun(root).followUps.map((f) => f.id), ["D-009"]);
  assert.match(git(root, "show", "main:memory-bank/progress.md"), /^\| 002 \|.*\| done \|/m);
});

test("--all: the engine dies right after auto-merge was enabled: the task is not built again", async (t) => {
  const { root } = autoHub(t, { queuePolls: 1 });
  const s = sessions();
  const dies = deps(s, fakeSteps(), { sleep: async () => { throw new Error("killed"); } });
  await assert.rejects(all(root, dies), /killed/);
  // As if the crash had come before the wait was recorded: still on the branch, no kind.
  git(root, "switch", "-q", "task/001-t001");
  const { kind: _k, entry: _e, branch: _b, head: _h, ...current } = readRun(root).current;
  writeRun(root, { current });
  writeState(root, { task: null, phase: null, lastTask: "001" });
  assert.equal((await all(root, deps(s))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001", "implement 002", "review 002"]);
});

test("--all: pending rows of a plan on the base, left by the manual flow, are settled", async (t) => {
  const { root } = autoHub(t);
  const f = "memory-bank/progress.md";
  put(root, f, read(root, f).replace(/(\| P1 \|.*)\| done \|/, "$1| auto-merge pending |"));
  commit(root, "plan pending");
  git(root, "push", "-q", "origin", "main");
  const asked = [];
  const r = await all(root, deps(sessions(), fakeSteps(), { prMerged: (b) => asked.push(b) > 1 }));
  assert.equal(r.reason, "project done");
  assert.deepEqual(asked, ["task/P1-plan", "task/P1-plan"]);
});

// ---------- verdicts on decisions that are still on a PR branch ----------

/** 001 asks, the run decides D-001; its PR waits. */
const deciding = () =>
  sessions((o) => {
    if (o.step === "decide") return { reportText: "DECIDED: blue\nReason: spec\nAlternatives: red\nAssumptions: none" };
    if (o.step === "implement" && o.task === "001" && !o.prompt.startsWith("Owner policy")) return { reportText: "QUESTION: which colour" };
    return {};
  });
const decisionRow = (root) => git(root, "show", "main:memory-bank/decisions.md").split("\n").filter((l) => l.startsWith("| D-001 |"));

for (const mode of ["--all", "plain"]) {
  for (const when of ["during the wait", "before the next run"]) {
    for (const verdict of ["approve", "reject"]) {
      if (mode === "plain" && when === "during the wait") continue;
      test(`${mode}: ${verdict} of a decision whose PR waits, ${when}, reaches decisions.md${verdict === "reject" ? " and makes one follow-up" : ""}`, async (t) => {
        const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 5, squash: true, config: { run: { mergeWaitMinutes: 1 } } });
        const s = deciding();
        const opts = { all: mode === "--all" };
        let sent = false;
        const send = () => {
          if (!sent) writeRequest(root, "decision", { id: "D-001", verdict, note: "use red" });
          sent = true;
        };
        const d = deps(s, fakeSteps(), { sleep: async () => void (when === "during the wait" && send()) });
        assert.equal((await runEngine(root, opts, d)).reason, "waiting for PR merge");
        send();
        for (let i = 0; i < 8 && (await runEngine(root, opts, d)).reason === "waiting for PR merge"; i++);
        assert.equal(readRun(root).status, "done", readRun(root).reason);
        assert.equal(decisionRow(root).length, 1);
        assert.match(decisionRow(root)[0], verdict === "approve" ? /\(auto, confirmed\)/ : /\(auto, rejected: use red\)/);
        assert.equal(s.lines.filter((l) => l.startsWith("package")).length, verdict === "reject" ? 1 : 0);
        assert.deepEqual(readRun(root).verdicts, []);
      });
    }
  }
}

// ---------- a PR branch that moved on GitHub ----------

for (const squash of [false, true]) {
  for (const mode of ["--all", "plain"]) {
    test(`${mode}, ${squash ? "squash" : "merge"}: a PR updated on GitHub is seen as merged`, async (t) => {
      const { root, updateBranch } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 4, squash, config: { run: { mergeWaitMinutes: 1 } } });
      const opts = { all: mode === "--all" };
      const s = sessions();
      assert.equal((await runEngine(root, opts, deps(s))).reason, "waiting for PR merge");
      updateBranch(1);
      for (let i = 0; i < 6 && (await runEngine(root, opts, deps(s))).reason === "waiting for PR merge"; i++);
      assert.equal(readRun(root).status, "done", readRun(root).reason);
      assert.deepEqual(s.lines, ["implement 001", "review 001"]);
      assert.match(git(root, "show", "main:memory-bank/progress.md"), /^\| 001 \|.*\| done \|/m);
      assert.equal(git(root, "branch", "--list", "task/*"), "");
    });
  }
}

test("--all: the owner pulled the updated PR branch: the run goes on waiting and does not build the task again", async (t) => {
  const { root, updateBranch } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 4, config: { run: { mergeWaitMinutes: 1 } } });
  const s = sessions();
  await all(root, deps(s));
  updateBranch(1);
  git(root, "fetch", "-q", "origin");
  git(root, "branch", "-f", "task/001-t001", "origin/task/001-t001");
  for (let i = 0; i < 6 && (await all(root, deps(s))).reason === "waiting for PR merge"; i++);
  assert.equal(readRun(root).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  assert.equal(git(root, "branch", "--list", "task/*"), "");
});

test("the row on the remote base is enough; a local branch with commits of its own is kept", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 1000, squash: true, config: { run: { mergeWaitMinutes: 0 } } });
  const s = sessions();
  await all(root, deps(s));
  // Someone landed the work without this PR (a squash by hand); the owner has a further commit on the branch.
  git(root, "switch", "-q", "-c", "other", "origin/main");
  git(root, "merge", "-q", "--squash", "task/001-t001");
  git(root, "commit", "-q", "-m", "by hand");
  git(root, "push", "-q", "origin", "other:main");
  git(root, "switch", "-q", "task/001-t001");
  put(root, "mine.js", "1\n");
  commit(root, "mine");
  git(root, "switch", "-q", "main");
  assert.equal((await all(root, deps(s))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  assert.equal(git(root, "log", "-1", "--format=%s", "task/001-t001"), "mine");
});

// ---------- allowed paths and the owner's work ----------

const DIRTY = (r) => {
  put(r, "owner.txt", "mine\n");
  put(r, "staged.txt", "staged\n");
  git(r, "add", "staged.txt");
  put(r, "staged.txt", "staged, then edited\n");
  fs.appendFileSync(path.join(r, "CLAUDE.md"), "my note\n");
  fs.rmSync(path.join(r, "check.js"));
  put(r, "docs/plans/draft.md", "draft\n");
};
function dirtyIsBack(root, draft) {
  assert.equal(read(root, "owner.txt"), "mine\n");
  assert.equal(read(root, "staged.txt"), "staged, then edited\n");
  assert.equal(git(root, "show", ":staged.txt"), "staged");
  assert.match(read(root, "CLAUDE.md"), /my note\n$/);
  assert.equal(exists(root, "check.js"), false);
  assert.equal(read(root, "docs/plans/draft.md"), draft);
}

test("allow: what a session does to files that were dirty before is copied, undone and reported", async (t) => {
  const { root, cleaned, stray } = await limited(
    t,
    (r) => {
      put(r, "owner.txt", "theirs\n");
      fs.rmSync(path.join(r, "staged.txt"));
      fs.appendFileSync(path.join(r, "CLAUDE.md"), "scribble\n");
      put(r, "check.js", "new\n");
      put(r, "docs/plans/draft.md", "better draft\n");
    },
    DIRTY,
  );
  dirtyIsBack(root, "better draft\n");
  assert.deepEqual(cleaned.paths, ["CLAUDE.md", "check.js", "owner.txt", "staged.txt"]);
  assert.equal(stray("owner.txt"), "theirs\n");
  assert.equal(stray("check.js"), "new\n");
  assert.match(stray("CLAUDE.md"), /scribble\n$/);
});

test("allow: files that were dirty before are back after the session committed them and left for another branch", async (t) => {
  const { root } = await limited(
    t,
    (r) => {
      put(r, "docs/plans/draft.md", "better draft\n");
      commit(r, "everything");
      git(r, "switch", "-q", "main");
    },
    DIRTY,
  );
  dirtyIsBack(root, "better draft\n");
});

test("allow: an uncommitted relative symlink comes back relative, and its copy is relative too", async (t) => {
  const probe = fs.mkdtempSync(path.join(os.tmpdir(), "df link "));
  try {
    fs.symlinkSync("target.txt", path.join(probe, "link"));
  } catch {
    t.skip("this platform does not let the test create a symlink");
    return;
  } finally {
    fs.rmSync(probe, { recursive: true, force: true });
  }
  const { root, cleaned } = await limited(
    t,
    (r) => {
      fs.rmSync(path.join(r, "link"));
      put(r, "link", "a file now\n");
      fs.symlinkSync("target.txt", path.join(r, "other"));
    },
    (r) => {
      put(r, "target.txt", "t\n");
      fs.symlinkSync("target.txt", path.join(r, "link"));
    },
  );
  assert.equal(fs.readlinkSync(path.join(root, "link")), "target.txt");
  assert.throws(() => fs.lstatSync(path.join(root, "other")), { code: "ENOENT" });
  assert.equal(fs.readlinkSync(path.join(root, cleaned.keptIn, "other")), "target.txt");
});

test("allow: files that were dirty before are back after a stash", async (t) => {
  const { root } = await limited(t, (r) => void git(r, "stash", "-u", "-q") , (r) => put(r, "owner.txt", "mine\n"));
  assert.equal(read(root, "owner.txt"), "mine\n");
});

test("allow: a branch the session only looked at keeps the commit the owner made on it elsewhere; a deleted branch is back", async (t) => {
  const { root, cleaned } = await limited(
    t,
    (r) => {
      const wt = path.join(r, "..", `${path.basename(r)} wt`);
      git(r, "worktree", "add", "-q", wt, "owner");
      put(wt, "own.js", "1\n");
      commit(wt, "owner's work");
      git(r, "worktree", "remove", "--force", wt);
      git(r, "switch", "-q", "owner");
      git(r, "reset", "-q", "--hard");
      git(r, "switch", "-q", "-c", "side", "main");
      git(r, "merge", "-q", "owner");
      git(r, "branch", "-q", "-D", "parked");
      git(r, "switch", "-q", "rewound");
      git(r, "reset", "-q", "--hard", "HEAD~1");
      git(r, "switch", "-q", "task/P1-plan");
    },
    (r) => ["owner", "parked", "rewound"].forEach((b) => git(r, "branch", b, "main")),
  );
  assert.equal(git(root, "log", "-1", "--format=%s", "owner"), "owner's work");
  for (const b of ["parked", "rewound"]) assert.equal(git(root, "rev-parse", b), git(root, "rev-parse", "main"));
  assert.deepEqual(cleaned.branches, ["parked", "rewound"]);
});

// ---------- planning a phase ----------

const TASK_OF = { 1: "001", 2: "003", 3: "005", 4: "007" };
const phaseOf = (o) => Number(o.prompt.match(/[Pp]hase (\d+)/)?.[1] ?? 0);
/** What a manager writes for phase n: one task. */
const writePlanFiles = (root, n, model = "sonnet") => {
  const id = TASK_OF[n];
  put(root, `docs/plans/phase-${n}-x.md`, planText(n, { [id]: "none" }));
  put(root, `docs/tasks/${id}-t${id}.md`, packageText(id).replace("Model: sonnet", `Model: ${model}`));
};
const DECIDED = "DECIDED: json\nReason: spec\nAlternatives: csv\nAssumptions: none";

/** Sessions of a run that plans: the chief says GO, the manager writes one task, the checker approves. over(o, root) first. */
const planners = (over = () => undefined) => {
  const prompts = [];
  const s = sessions((o, root) => {
    prompts.push(o);
    const r = over(o, root);
    if (r) return r;
    if (o.step === "chief") return { reportText: `GO phase ${phaseOf(o)}\n\n## Brief\nbrief ${phaseOf(o)}\n\n## Log\n- start of ${phaseOf(o)}` };
    if (o.step === "manager") {
      const n = Number(o.task.slice(1));
      writePlanFiles(root, n);
      return { reportText: "PLANNED: the plan\nAssumptions:\n- short messages" };
    }
    if (o.step === "plan-check") return { reportText: "APPROVED" };
    if (o.step === "decide") return { reportText: DECIDED };
    return {};
  });
  s.of = (step) => prompts.filter((o) => o.step === step);
  return s;
};
/** The real planning step with the fake review. */
const planSteps = () => fakeSteps({ planPhase: (ctx, n, carry) => projectSteps(ctx).planPhase(n, carry) });
const plan = (root, s, extra = {}) => all(root, deps(s, planSteps(), extra));
const questions = (root) => git(root, "show", "main:memory-bank/activeContext.md").split(/\r?\n/).filter((l) => l.startsWith("| Q-"));
const branches = (root) => git(root, "branch", "--format=%(refname:short)").split(/\r?\n/);
const steps = (s) => s.lines.map((l) => l.split(" ")[0]);

test("plan: chief, manager, checker, then the tasks; the plan and the chief's log are on the base", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const s = planners();
  assert.equal((await plan(root, s)).reason, "project done");
  assert.deepEqual(s.lines, ["chief RM01", "manager P1", "plan-check P1", "implement 001", "review 001"]);
  assert.match(git(root, "show", "main:memory-bank/progress.md"), /^\| P1 \| task\/P1-plan \| manager \| opus \| done \|/m);
  assert.match(git(root, "show", "main:memory-bank/chief.md"), /## Phase 1\n\n- start of 1/);
  assert.deepEqual(branches(root), ["main"]);
  assert.deepEqual(lintMemory(root).problems, []);
  const [chief] = s.of("chief");
  assert.match(chief.prompt, /^Phase start: phase 1\./);
  assert.deepEqual(chief.allow, ["docs/roadmap.md"]);
  const [manager] = s.of("manager");
  assert.match(manager.prompt, /^Plan phase 1\.[^]*brief 1/);
  assert.deepEqual(manager.allow, ["docs/plans/", "docs/tasks/"]);
  assert.match(s.of("plan-check")[0].prompt, /- short messages/);
  assert.equal(s.of("plan-check")[0].readOnly, true);
});

test("plan: in PR flow with auto-merge each plan and roadmap change is merged before the run goes on", async (t) => {
  const phases = { 1: "none", 2: "1" };
  const { root } = autoHub(t, { phases, tasks: { "001": "none" }, queuePolls: 1, squash: true });
  const s = planners((o, r) => {
    if (o.step !== "chief" || /not available/.test(o.prompt)) return undefined;
    put(r, "docs/roadmap.md", read(r, "docs/roadmap.md").replace("Estimate: 1000\n\nAcceptance:\n- check 2", "Estimate: 2000\n\nAcceptance:\n- check 2"));
    return { reportText: "RESTRUCTURE: larger than thought" };
  });
  // A real review merges its row; this one pushes it.
  const st = fakeSteps({
    planPhase: (ctx, n, carry) => projectSteps(ctx).planPhase(n, carry),
    reviewPhase: async (ctx, _n, id) => {
      fs.appendFileSync(path.join(ctx.root, "memory-bank", "progress.md"), row(id));
      commit(ctx.root, id);
      git(ctx.root, "push", "-q", "origin", "main");
    },
  });
  assert.equal((await all(root, deps(s, st))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001", "chief RM01", "chief RM02", "manager P2", "plan-check P2", "implement 003", "review 003"]);
  git(root, "fetch", "-q", "origin");
  assert.match(git(root, "show", "origin/main:memory-bank/progress.md"), /^\| RM01 \|.*\| done \|[^]*^\| P2 \|.*\| done \|/m);
  assert.match(git(root, "show", "origin/main:docs/roadmap.md"), /Estimate: 2000/);
  assert.deepEqual(branches(root), ["main"]);
});

test("plan: a question for the owner sets the phase aside, the next one is planned; the answer continues the branch", async (t) => {
  const root = projectRepo(t, { planned: {} });
  const spec = read(root, "docs/spec.md");
  let answered = false;
  const s = planners((o, r) => {
    if (o.step === "manager" && o.task === "P1" && !answered) {
      put(r, "docs/plans/phase-1-x.md", "draft\n");
      return { reportText: "QUESTION: json or csv" };
    }
    if (o.step === "manager" && o.task === "P1") assert.equal(git(r, "branch", "--show-current"), "task/P1-plan");
    return o.step === "decide" ? { reportText: "NEEDS OWNER: file formats are on the list" } : undefined;
  });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.deepEqual(s.lines, ["chief RM01", "manager P1", "decide P1", "chief RM01", "manager P3", "plan-check P3", "implement 005", "review 005"]);
  assert.match(s.of("decide")[0].systemText, /Never decide anything on the list .Never decide alone. in docs\/spec\.md\.$/);
  assert.equal(questions(root).length, 1);
  assert.match(questions(root)[0], /json or csv \(file formats are on the list\).*\| P1 \|$/);
  assert.equal(git(root, "show", "task/P1-plan:docs/plans/phase-1-x.md"), "draft");
  assert.equal(git(root, "status", "--porcelain"), "");

  answered = true;
  s.lines.length = 0;
  writeRequest(root, "answer", { q: "Q-01", text: "csv please" });
  await plan(root, s);
  assert.deepEqual(s.lines.slice(0, 3), ["manager P1", "plan-check P1", "implement 001"]);
  const again = s.of("manager").at(-2);
  assert.equal(again.resume, "s-manager-P1");
  assert.match(again.prompt, /D-\d+[^]*json or csv[^]*csv please/);
  assert.match(s.of("plan-check").find((o) => o.task === "P1").prompt, /csv please/);
  assert.equal(read(root, "docs/spec.md"), spec);
});

test("plan: a saved manager session that cannot be resumed is replaced by a fresh one that knows what is there", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let answered = false;
  const s = planners((o, r) => {
    if (o.step === "decide") return { reportText: "NEEDS OWNER: yours" };
    if (o.step !== "manager") return undefined;
    if (!answered) {
      writePlanFiles(r, 1);
      return { reportText: "QUESTION: json or csv" };
    }
    return o.resume ? { code: 1, reportText: "No conversation found" } : undefined;
  });
  await plan(root, s);
  answered = true;
  writeRequest(root, "answer", { q: "Q-01", text: "csv please" });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.equal(s.of("chief").length, 1);
  const [, resumed, fresh] = s.of("manager");
  assert.ok(resumed.resume && !fresh.resume);
  assert.match(fresh.prompt, /^Plan phase 1\.[^]*brief 1[^]*csv please[^]*docs\/plans\/phase-1-x\.md/);
});

test("plan: DECIDED is recorded and the manager is resumed with its id; the fourth question goes to the owner", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let left = 1;
  const s = planners((o) => (o.step === "manager" && left-- > 0 ? { reportText: "BLOCKED: json or csv" } : undefined));
  assert.equal((await plan(root, s)).reason, "project done");
  assert.match(git(root, "show", "main:memory-bank/decisions.md"), /^\| D-001 \|.*\(auto, pending owner\) json\..*\| P1 \|$/m);
  assert.equal(s.of("manager")[1].resume, "s-manager-P1");
  assert.match(s.of("manager")[1].prompt, /^Decision D-001: json/);

  const other = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const asks = planners((o) => (o.step === "manager" ? { reportText: "QUESTION: again" } : undefined));
  assert.equal((await plan(other, asks)).reason, "waiting on owner: Q-01");
  assert.deepEqual([asks.of("manager").length, asks.of("decide").length], [4, 3]);
});

test('plan: run.autonomy "ask" sends the first question to the owner', async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {}, run: { autonomy: "ask" } });
  const s = planners((o) => (o.step === "manager" ? { reportText: "QUESTION: json or csv" } : undefined));
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.deepEqual(steps(s), ["chief", "manager"]);
});

test("plan: a decision the owner rejects while the phase is planned goes back to the manager", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let asked = false;
  let rejected = false;
  const s = planners((o, r) => {
    if (o.step === "manager" && !asked) {
      asked = true;
      return { reportText: "QUESTION: json or csv" };
    }
    if (o.step === "plan-check" && !rejected) {
      rejected = true;
      writeRequest(r, "decision", { id: "D-001", verdict: "reject", note: "use csv" });
    }
    return undefined;
  });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.deepEqual(steps(s).slice(0, 7), ["chief", "manager", "decide", "manager", "plan-check", "manager", "plan-check"]);
  assert.match(s.of("manager")[2].prompt, /Owner rejected D-001: use csv/);
});

test("plan: a package with a banned model goes back to the manager before any checker session", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const cfg = JSON.parse(read(root, ".darkforge/config.json"));
  put(root, ".darkforge/config.json", JSON.stringify({ ...cfg, models: { ...cfg.models, banned: ["fable"] } }));
  commit(root, "ban");
  let first = true;
  const s = planners((o, r) => {
    if (o.step !== "manager" || !first) return undefined;
    first = false;
    writePlanFiles(r, 1, "fable");
    return { reportText: "PLANNED: x" };
  });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.deepEqual(steps(s).slice(0, 4), ["chief", "manager", "manager", "plan-check"]);
  assert.match(s.of("manager")[1].prompt, /"fable" is banned/);
});

test("plan: a checker that never approves: the fix rounds, one decision, one last round, then a question", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const s = planners((o) => (o.step === "plan-check" ? { reportText: "CHANGES REQUIRED\ndocs/plans/phase-1-x.md:3 no test for R1 blocking" } : undefined));
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  const round = ["manager", "plan-check"];
  assert.deepEqual(steps(s), ["chief", ...round, ...round, ...round, ...round, ...round, "decide", ...round]);
  assert.match(s.of("manager")[1].prompt, /no test for R1/);
  assert.match(s.of("manager").at(-1).prompt, /^Decision D-001: json[^]*no test for R1/);
  assert.match(questions(root)[0], /no test for R1.*\| P1 \|$/);
  assert.ok(git(root, "ls-tree", "-r", "--name-only", "task/P1-plan").includes("docs/plans/phase-1-x.md"));
});

const SPLIT = roadmapText({ 1: "none", 2: "1" }).replace("Scope: R2", "Scope: R2, R3").replace("- check 2", "- check 2\n- check 3");
/** A project whose phase 2 holds R2 and R3. */
function splitRepo(t) {
  const root = projectRepo(t, { phases: PHASES, planned: {} });
  put(root, "docs/roadmap.md", SPLIT);
  commit(root, "two phases");
  return root;
}

test("plan: a valid restructure is merged and the loop goes on; the next phase start may not restructure again", async (t) => {
  const root = splitRepo(t);
  const next = roadmapText(PHASES);
  const s = planners((o, r) => {
    if (o.step !== "chief" || s.of("chief").length > 2) return undefined;
    put(r, "docs/roadmap.md", s.of("chief").length === 1 ? next : "# gone\n");
    return { reportText: "RESTRUCTURE: phase 2 was too large\n## Log\n- split 2" };
  });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.deepEqual(s.lines.slice(0, 5), ["chief RM01", "chief RM02", "chief RM02", "manager P1", "plan-check P1"]);
  assert.equal(s.of("chief")[2].resume, "s-chief-RM02");
  assert.equal(read(root, "docs/roadmap.md"), next);
  assert.match(read(root, "memory-bank/chief.md"), /- RM01, roadmap changed: phase 2 was too large\n- split 2/);
  assert.match(read(root, "memory-bank/progress.md"), /^\| RM01 \| task\/RM01-roadmap \| chief \|.*\| done \|/m);
  assert.deepEqual(branches(root), ["main"]);
});

test("plan: a restructure that drops R2 or changes the Scope of a drafted phase is discarded and asked", async (t) => {
  const root = splitRepo(t);
  const s = planners((o, r) => {
    if (o.step !== "chief") return undefined;
    put(r, "docs/roadmap.md", SPLIT.replace("Scope: R2, R3", "Scope: R3"));
    return { reportText: "RESTRUCTURE: R2 is not needed" };
  });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.match(questions(root)[0], /requirement R2 is in no phase.*\| P1 \|$/);
  assert.equal(read(root, "docs/roadmap.md"), SPLIT);
  assert.deepEqual(branches(root), ["main"]);

  // Phase 2 has a plan file only on a branch that is set aside.
  const drafted = splitRepo(t);
  git(drafted, "switch", "-q", "-c", "task/P2-plan");
  writePlanFiles(drafted, 2);
  commit(drafted, "draft");
  git(drafted, "switch", "-q", "main");
  const s2 = planners((o, r) => {
    if (o.step !== "chief") return undefined;
    put(r, "docs/roadmap.md", roadmapText(PHASES));
    return { reportText: "RESTRUCTURE: split" };
  });
  await plan(drafted, s2);
  assert.match(questions(drafted)[0], /phase 2 is planned or built/);
});

test("plan: a restructure may drop a Blocked by only when its question is answered", async (t) => {
  for (const open of [true, false]) {
    const root = projectRepo(t, { phases: { 1: "none", 2: "none" }, planned: {} });
    const blocked = roadmapText({ 1: "none", 2: "none" }).replace(/(Scope: R2[^]*?)Blocked by: none/, "$1Blocked by: Q-05");
    put(root, "docs/roadmap.md", blocked);
    const active = "memory-bank/activeContext.md";
    if (open) put(root, active, read(root, active).replace(/## Waiting on owner[^]*/, "## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n| Q-05 | which | - |\n"));
    commit(root, "blocked");
    const s = planners((o, r) => {
      if (o.step !== "chief" || s.of("chief").length > 1) return undefined;
      put(r, "docs/roadmap.md", blocked.replace("Q-05", "none"));
      return { reportText: "RESTRUCTURE: unblock" };
    });
    await plan(root, s);
    if (open) assert.match(questions(root).at(-1), /phase 2 must stay blocked by question 05.*\| P1 \|$/);
    assert.equal(read(root, "docs/roadmap.md").includes("Q-05"), open);
  }
});

for (const [name, rel] of [["constraints.md", "docs/plans/constraints.md"], ["another phase's package", "docs/tasks/005-t005.md"], ["a stray file", "docs/tasks/notes.md"]]) {
  test(`plan: a manager that changes ${name} gets it back before any checker session`, async (t) => {
    const root = projectRepo(t, { phases: { 1: "none", 3: "1" }, planned: {} });
    writePlanFiles(root, 3);
    put(root, "docs/plans/constraints.md", "C1\n");
    commit(root, "phase 3 drafted on the base");
    const before = exists(root, rel) ? read(root, rel) : null;
    let first = true;
    const s = planners((o, r) => {
      if (o.task !== "P1" || o.step !== "manager") return undefined;
      writePlanFiles(r, 1);
      if (first) put(r, rel, "changed\n");
      else if (before === null) fs.rmSync(path.join(r, rel));
      else put(r, rel, before);
      first = false;
      return { reportText: "PLANNED: x" };
    });
    await plan(root, s);
    assert.deepEqual(s.lines.slice(0, 5), ["chief RM01", "manager P1", "manager P1", "plan-check P1", "implement 001"]);
    assert.ok(s.of("manager")[1].prompt.includes(rel), s.of("manager")[1].prompt);
  });
}

const foreignIn = (root, from) => planProblems(root, 3, from).filter((p) => /not part of the plan of phase 3/.test(p)).map((p) => p.split(":")[0]);

test("planProblems with a starting commit: base updates merged into the branch are not the manager's changes", (t) => {
  const root = projectRepo(t, { planned: ONE });
  const from = git(root, "rev-parse", "HEAD");
  const onBase = (rel, text) => {
    git(root, "switch", "-q", "main");
    put(root, rel, text);
    commit(root, `base ${rel}`);
    git(root, "switch", "-q", "task/P3-plan");
  };
  git(root, "branch", "task/P3-plan");
  // A fast-forward first, then a real merge.
  onBase("docs/plans/constraints.md", "C1\n");
  git(root, "merge", "-q", "--no-edit", "main");
  writePlanFiles(root, 3);
  assert.deepEqual(foreignIn(root, from), []);
  commit(root, "wip");
  onBase("docs/tasks/001-t001.md", `${packageText("001")}more\n`);
  git(root, "merge", "-q", "--no-edit", "main");
  assert.deepEqual(planProblems(root, 3, from), []);
  // An update that is not merged yet changes nothing.
  onBase("docs/plans/constraints.md", "C2\n");
  assert.deepEqual(planProblems(root, 3, from), []);
  // The manager's own edits count, committed or not; so does putting back what the base had before its update.
  put(root, "docs/tasks/001-t001.md", packageText("001"));
  assert.deepEqual(foreignIn(root, from), ["docs/tasks/001-t001.md"]);
  commit(root, "wip");
  fs.rmSync(path.join(root, "docs/tasks/002-t002.md"));
  assert.deepEqual(foreignIn(root, from), ["docs/tasks/001-t001.md", "docs/tasks/002-t002.md"]);
  git(root, "checkout", "-q", "main", "--", "docs/tasks");
  assert.deepEqual(foreignIn(root, from), []);
});

test("planProblems with a starting commit: records of the local base and a file both bases changed are not the manager's", (t) => {
  const { root } = autoHub(t, { phases: PHASES, tasks: { "001": "none" } });
  const from = git(root, "rev-parse", "HEAD");
  const rules = (a, b) => `${a}\n1\n2\n3\n4\n5\n6\n${b}\n`;
  put(root, "docs/plans/constraints.md", rules("a", "b"));
  commit(root, "constraints");
  git(root, "push", "-q", "origin", "main");
  git(root, "switch", "-q", "-c", "remote");
  put(root, "docs/plans/constraints.md", rules("A", "b"));
  commit(root, "remote side");
  git(root, "push", "-q", "origin", "remote:main");
  git(root, "switch", "-q", "main");
  put(root, "docs/plans/constraints.md", rules("a", "B"));
  put(root, "docs/tasks/009-follow-up.md", "x\n");
  commit(root, "local records");
  git(root, "fetch", "-q", "origin");
  git(root, "switch", "-q", "--no-track", "-c", "task/P3-plan", "origin/main");
  git(root, "merge", "-q", "--no-edit", "main");
  writePlanFiles(root, 3);
  assert.deepEqual(planProblems(root, 3, from), []);
  put(root, "docs/tasks/009-follow-up.md", "y\n");
  assert.deepEqual(foreignIn(root, from), ["docs/tasks/009-follow-up.md"]);
});

/** `## Waiting on owner` with these table rows. */
const waitingRows = (root, ...rows) => {
  const active = "memory-bank/activeContext.md";
  put(root, active, read(root, active).replace(/## Waiting on owner[^]*/, `## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n${rows.join("\n")}\n`));
};

test("plan: an automatic decision that mentions an open question does not answer it", async (t) => {
  const phases = { 1: "none", 2: "none" };
  const root = projectRepo(t, { phases, planned: {} });
  put(root, "docs/roadmap.md", roadmapText(phases).replace(/(Scope: R2[^]*?)Blocked by: none/, "$1Blocked by: Q-05"));
  waitingRows(root, "| Q-05 | which | - |");
  commit(root, "blocked");
  let asked = false;
  const s = planners((o) => {
    if (o.step === "decide") return { reportText: "DECIDED: json\nReason: the spec says so; Q-05 is only about phase 2" };
    if (o.step !== "manager" || asked) return undefined;
    asked = true;
    return { reportText: "QUESTION: json or csv" };
  });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-05");
  assert.deepEqual(s.lines, ["chief RM01", "manager P1", "decide P1", "manager P1", "plan-check P1", "implement 001", "review 001"]);
  assert.match(questions(root)[0], /^\| Q-05 \|/);
  writeRequest(root, "answer", { q: "Q-77", text: "another one" });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-05");
});

test("a builder's decision that mentions an open question does not answer it", async (t) => {
  const phases = { 1: "none", 2: "none" };
  const root = projectRepo(t, { phases, planned: { 1: { "001": "none" } } });
  put(root, "docs/roadmap.md", roadmapText(phases).replace(/(Scope: R2[^]*?)Blocked by: none/, "$1Blocked by: Q-05"));
  waitingRows(root, "| Q-05 | which | - |");
  commit(root, "blocked");
  const s = planners((o) => (o.step === "implement" ? { reportText: "DONE\nDecisions:\n- json; Q-05 is only about phase 2\nHow to try: x" } : undefined));
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-05");
  assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  assert.match(questions(root)[0], /^\| Q-05 \|/);
  assert.match(read(root, "memory-bank/decisions.md"), /\| json; question 05 is only about phase 2 \| 001 \|/);
  assert.deepEqual(lintMemory(root).problems, []);
});

test("a question whose text names other questions and is asked by the run: no lint problem, no task blocked by the number", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none", 2: "none" }, planned: { 1: { "001": "none" }, 2: { 100: "none" } } });
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | Answer to Q-100: blue | owner |\n");
  commit(root, "answered");
  const s = planners((o) => (o.task === "001" ? { reportText: "BLOCKED: see Q-100" } : undefined));
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-101");
  assert.deepEqual(s.lines, ["implement 001", "implement 100", "review 100"]);
  assert.match(questions(root)[0], /^\| Q-101 \| blocked: see question 100; continue when/);
  assert.match(readRun(root).questions[0].text, /see question 100;/);
  assert.deepEqual(lintMemory(root).problems, []);
});

test("plan: a task named in the text of another phase's question is not blocked; its Blocks cell blocks", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none", 3: "none" }, planned: {} });
  const s = planners((o) => {
    if (o.task === "P1" && o.step === "manager") return { reportText: `QUESTION: ${"x".repeat(250)} or split task 005 in two` };
    return o.step === "decide" ? { reportText: "NEEDS OWNER: yours" } : undefined;
  });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.match(questions(root)[0], /split task 005 in two/);
  assert.deepEqual(s.lines.slice(-2), ["implement 005", "review 005"]);
});

test("plan: a memory-lint problem stops the run by name; no manager session is spent on it", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  waitingRows(root, "| Q-05 | which | - |");
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | Q-05 is settled: blue | 001 |\n");
  commit(root, "stale question");
  const s = planners();
  const r = await plan(root, s);
  assert.match(r.reason, /^memory lint fails on task\/P1-plan: .*Q-05.*\(rule 3\)/);
  assert.deepEqual(steps(s), ["chief"]);
  waitingRows(root, "None.");
  assert.equal((await plan(root, s)).reason, "project done");
});

test("plan: a Depends cell that is no task id goes back to the manager", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let first = true;
  const s = planners((o, r) => {
    if (o.step !== "manager" || !first) return undefined;
    first = false;
    writePlanFiles(r, 1);
    put(r, "docs/plans/phase-1-x.md", planText(1, { "001": "S1" }));
    return { reportText: "PLANNED: x" };
  });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.deepEqual(steps(s).slice(0, 4), ["chief", "manager", "manager", "plan-check"]);
  assert.match(s.of("manager")[1].prompt, /task 001: depends on "S1"/);
});

test("plan: a restructure may not take a requirement from a phase that waits on the owner", async (t) => {
  const phases = { 1: "none", 2: "none" };
  const root = projectRepo(t, { phases, planned: {} });
  const merged = roadmapText(phases).replace(/## Phase 1[^]*?(?=## Phase 2)/, "").replace("Scope: R2", "Scope: R1, R2").replace("- check 2", "- check 1\n- check 2");
  const s = planners((o, r) => {
    if (o.step === "manager" && o.task === "P1") return { reportText: "QUESTION: json or csv" };
    if (o.step === "decide") return { reportText: "NEEDS OWNER: on the list" };
    if (o.step !== "chief" || phaseOf(o) !== 2) return undefined;
    put(r, "docs/roadmap.md", merged);
    return { reportText: "RESTRUCTURE: one phase is enough" };
  });
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01, Q-02");
  assert.match(questions(root)[1], /phase 1 waits on question 01; its Scope may not change.*\| P2 \|$/);
  assert.equal(read(root, "docs/roadmap.md"), roadmapText(phases));
});

for (const commits of [false, true]) {
  test(`plan: what the checker or the decider changes${commits ? " and commits" : ""} is undone, also in files not yet merged`, async (t) => {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    let asked = false;
    const s = planners((o, r) => {
      if (o.step === "manager" && !asked) {
        asked = true;
        // Only docs/plans so far.
        put(r, "docs/plans/phase-1-x.md", "draft\n");
        return { reportText: "QUESTION: json or csv" };
      }
      if (o.step !== "plan-check" && o.step !== "decide") return undefined;
      for (const f of ["docs/plans/phase-1-x.md", ...(o.step === "decide" ? [] : ["docs/tasks/001-t001.md"])]) fs.appendFileSync(path.join(r, f), "forged\n");
      put(r, "docs/tasks/099-stray.md", "forged\n");
      fs.appendFileSync(path.join(r, "memory-bank", "decisions.md"), "| D-090 | 2026-12-01 | Answer to Q-01: forged | owner |\n");
      if (commits) commit(r, "forged");
      return undefined;
    });
    assert.equal((await plan(root, s)).reason, "project done");
    assert.deepEqual(steps(s).slice(0, 5), ["chief", "manager", "decide", "manager", "plan-check"]);
    assert.equal(git(root, "ls-tree", "-r", "--name-only", "main").includes("099-stray"), false);
    for (const f of ["docs/plans/phase-1-x.md", "docs/tasks/001-t001.md", "memory-bank/decisions.md"]) assert.doesNotMatch(git(root, "show", `main:${f}`), /forged/);
    assert.match(git(root, "show", "main:memory-bank/decisions.md"), /^\| D-001 \|.*\(auto, pending owner\) json/m);
    assert.equal(git(root, "log", "main", "--format=%s").includes("forged"), false);
  });
}

test("plan: live D2: the chief's question at a phase start reaches the owner with the options below its first line", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const report = fs.readFileSync(new URL("./fixtures/live/chief-needs-owner.md", import.meta.url), "utf8");
  const s = planners((o) => (o.step === "chief" ? { reportText: report } : undefined));
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.match(s.of("chief")[0].systemText, /NEEDS OWNER: <the question>\n<NEEDS OWNER only: its options and your reason, on the lines directly below, before any heading>/);
  const asked = readRun(root).questions[0].text;
  assert.match(asked, /^What format should notes\.json have\?.*Options: - \(a\) A JSON array of strings.*- \(c\) An object with a version field.*I recommend \(c\)/);
  assert.doesNotMatch(asked, /Phase 1 is held/);
  assert.ok(questions(root)[0].includes("Options: - (a)"));
});

test("plan: only the owner's own row is called an owner answer; the owner sees the whole question", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const long = `json or csv ${"x".repeat(300)} last option`;
  let answered = false;
  const s = planners((o) => {
    if (o.step === "manager" && !answered) return { reportText: `QUESTION: ${long}` };
    return o.step === "decide" ? { reportText: "NEEDS OWNER: formats are on the list" } : undefined;
  });
  await plan(root, s);
  const whole = `${long} (formats are on the list); continue when: the owner answers this question`;
  assert.ok(questions(root)[0].includes(whole), questions(root)[0]);
  assert.equal(readRun(root).questions[0].text, whole);
  assert.deepEqual(collect(root).questions, [{ id: "Q-01", question: whole, blocks: "P1" }]);
  assert.deepEqual(lintMemory(root).problems, []);

  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-050 | 2026-12-01 | (auto, pending owner) as Q-01 hints: xml | P1 |\n| D-051 | 2026-12-01 | (auto, confirmed) Q-01 aside: yaml | 009 |\n");
  commit(root, "rows");
  answered = true;
  writeRequest(root, "answer", { q: "Q-01", text: "csv please" });
  await plan(root, s);
  const { prompt } = s.of("plan-check")[0];
  assert.deepEqual(prompt.match(/Owner answer D-\d+/g), ["Owner answer D-052"]);
  assert.match(prompt, /Decision D-050/);
});

for (const [name, bad] of [["unreadable", { reportText: "well" }], ["GO for another phase", { reportText: "GO phase 7" }], ["NO-GO after GO/", { reportText: "GO/NO-GO: NO-GO" }], ["GO without a phase", { reportText: "GO" }], ["GO phase 1 with NO-GO", { reportText: "GO phase 1 - NO-GO" }], ["timed out", { timedOut: true, reportText: "" }], ["failed without a session", { code: 1, reportText: "", sessionId: null }]]) {
  test(`plan: a chief report twice ${name} gives a question`, async (t) => {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = planners((o) => (o.step === "chief" ? bad : undefined));
    assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
    assert.deepEqual(s.lines, ["chief RM01", "chief RM01"]);
    assert.equal(s.of("chief")[1].resume, bad.sessionId === null ? undefined : "s-chief-RM01");
    assert.match(questions(root)[0], /no readable report.*\| P1 \|$/);
    assert.deepEqual(branches(root), ["main"]);
  });
}

for (const step of ["manager", "plan-check", "decide"]) {
  test(`plan: a ${step} session that never reports ends in a question`, async (t) => {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = planners((o) => {
      if (o.step === step) return { reportText: "" };
      return step === "decide" && o.step === "manager" ? { reportText: "QUESTION: json or csv" } : undefined;
    });
    assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
    assert.equal(s.of(step).length, 2);
  });
}

test("plan: an owner's answer that arrives while the roadmap branch is open reaches the base", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let first = true;
  const s = planners((o, r) => {
    if (o.step !== "chief" || !first) return undefined;
    first = false;
    put(r, "docs/roadmap.md", "# scribble\n");
    writeRequest(r, "answer", { q: "Q-09", text: "blue" });
    return { reportText: "well" };
  });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.match(git(root, "show", "main:memory-bank/decisions.md"), /Answer to Q-09: blue/);
  assert.equal(read(root, "docs/roadmap.md"), roadmapText({ 1: "none" }));
  assert.deepEqual(branches(root), ["main"]);
});

test("plan: owner records that cannot be moved to the base keep the roadmap branch, with a note and a summary line", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  let first = true;
  const s = planners((o, r) => {
    if (o.step !== "chief" || !first) return undefined;
    first = false;
    writeRequest(r, "answer", { q: "Q-09", text: "blue" });
    // The base gains a row at the same place meanwhile, from another worktree: the records do not apply there.
    const wt = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "df wt ")), "w");
    git(r, "worktree", "add", "-q", wt, "main");
    fs.appendFileSync(path.join(wt, "memory-bank", "decisions.md"), "| D-090 | 2026-12-01 | other | owner |\n");
    git(wt, "commit", "-q", "-am", "other row");
    git(r, "worktree", "remove", "--force", wt);
    fs.rmSync(path.dirname(wt), { recursive: true, force: true });
    return { reportText: "well" };
  });
  const notes = [];
  const r = await plan(root, s, { notify: (...a) => notes.push(a.join(": ")) });
  assert.ok(branches(root).includes("task/RM01-roadmap"), branches(root).join(", "));
  assert.ok(notes.some((x) => x.includes("task/RM01-roadmap")), notes.join("\n"));
  assert.match(fs.readFileSync(r.summaryFile, "utf8"), /task\/RM01-roadmap[^\n]*cherry-pick/);
});

test("plan: an interrupted chief, manager or checker is started again; finished sessions are not", async (t) => {
  for (const step of ["chief", "manager", "plan-check"]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {}, run: STOPS });
    let hit = false;
    const s = planners((o, r) => {
      if (o.step !== step || hit) return undefined;
      hit = true;
      if (step === "chief") put(r, "docs/roadmap.md", "# half\n");
      return { limitHit: true };
    });
    assert.equal((await plan(root, s)).reason, "usage limit");
    const c = readRun(root).current;
    assert.deepEqual([c.kind, c.phase, c.step], { chief: ["roadmap", 1, "chief"], manager: ["plan", 1, "manager"], "plan-check": ["plan", 1, "check"] }[step]);
    assert.equal((await plan(root, s)).reason, "project done");
    const want = ["chief", "manager", "plan-check", "implement", "review"];
    want.splice(want.indexOf(step), 0, step);
    assert.deepEqual(steps(s), want);
  }
});

test("plan: a refused finish is a question; the answer continues on the plan branch", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  put(root, "check.js", 'console.log("broken gate"); process.exit(1)\n');
  commit(root, "gate fails");
  const s = planners();
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.match(questions(root)[0], /could not be merged: .*\| P1 \|$/);
  put(root, "check.js", 'console.log("ALL CHECKS PASSED")\n');
  commit(root, "gate fixed");
  writeRequest(root, "answer", { q: "Q-01", text: "fixed" });
  assert.equal((await plan(root, s)).reason, "project done");
  assert.equal(s.of("chief").length, 1);
  assert.equal(read(root, "memory-bank/chief.md").match(/start of 1/g).length, 1);
});

test("plan: a P1 row without a plan is asked, not planned for ever", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), row("P1"));
  commit(root, "row");
  const s = planners();
  assert.equal((await plan(root, s)).reason, "waiting on owner: Q-01");
  assert.deepEqual(s.lines, []);
});

test("plan: a new RM number has no progress row, archived row or branch", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), row("RM02"));
  put(root, "memory-bank/archive/phase-9.md", `# Phase 9 archive\n\n## Progress\n\n| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n${row("RM04")}`);
  commit(root, "rows");
  git(root, "branch", "task/RM05-roadmap");
  const s = planners();
  await plan(root, s);
  assert.equal(s.lines[0], "chief RM06");
});

test("planProblems: plan file, tasks, ids, packages and agents", (t) => {
  const root = projectRepo(t, { phases: PHASES, planned: ONE });
  assert.deepEqual(planProblems(root, 1), []);
  assert.match(planProblems(root, 3)[0], /^no plan file/);
  const write = (tasks) => put(root, "docs/plans/phase-3-x.md", planText(3, tasks));
  const has = (re) => assert.ok(planProblems(root, 3).some((p) => re.test(p)), `${re}: ${planProblems(root, 3).join("\n")}`);
  write({});
  has(/no task/);
  write({ "001": "none", P4: "none", "009": "none" });
  has(/task 001: the id is used in docs\/plans\/phase-1-x\.md/);
  has(/"P4" cannot be a task id/);
  has(/task 009: no package/);
  write({ "005": "none" });
  put(root, "docs/tasks/005-t005.md", packageText("005"));
  assert.deepEqual(planProblems(root, 3), []);
  git(root, "branch", "task/005-old");
  has(/task 005: the id was used before/);
  git(root, "branch", "-D", "task/005-old");
  put(root, "docs/tasks/005-t005.md", packageText("005").replace("Agent: builder", "Agent: wizard"));
  has(/no agent "wizard"/);
  put(root, "docs/plans/phase-3-y.md", planText(3, {}));
  has(/more than one plan file/);
});

test("phaseTokens: planning, tasks and reviews of one phase", (t) => {
  const root = projectRepo(t);
  const rec = (task, tokens) => JSON.stringify({ task, tokens });
  put(root, ".darkforge/ledger.jsonl", [rec("P1", 1), rec("001", 10), rec("P1R2", 100), rec("P11", 1000), rec(null, 1000)].join("\n") + "\n");
  assert.equal(phaseTokens(root, 1), 111);
});

// ---------- reviewing a phase ----------

const CONTINUE = "CONTINUE\n\n## Handoff\nmain() in src/main.js\n\n## Log\n- went well\n\n## Defects\nnone";
const FIX = "FIX\n\n## Defects\n- src/a.js:1 wrong";
const keysIn = (o) => [...o.prompt.matchAll(/^(R\d+\.\d+): /gm)].map((m) => m[1]);
const evidenceOf = (n) => `docs/testing/phase-${n}-acceptance.md`;
/** A verifier's report: every check passes but those in `failing`. */
const verified = (root, o, failing = []) => {
  put(root, evidenceOf(phaseOf(o)), `raw output of ${o.task}\n`);
  return { reportText: keysIn(o).map((k) => `CHECK ${k} ${failing.includes(k) ? "FAIL - exit 1" : "PASS - exit 0"}`).join("\n") };
};
/** What the manager adds to phase n's plan for a fix: one task. */
const addFixTask = (root, n, id) => {
  const rel = `docs/plans/phase-${n}-x.md`;
  put(root, rel, read(root, rel).replace("\n\n## Exit", `\n| ${id} | T${id} | none | low | builder/sonnet | reviewer/opus | works | t |\n\n## Exit`));
  put(root, `docs/tasks/${id}-t${id}.md`, packageText(id));
};
const isReview = (o) => /^P\d+R\d*$/.test(o.task ?? "");
/** Sessions of a whole project: planners, and reviews that pass. The fix tasks are 101, 102, ... */
const everyone = (over = () => undefined) => {
  let id = 100;
  return planners((o, root) => {
    const r = over(o, root);
    if (r) return r;
    if (o.step === "verify") return verified(root, o);
    if (o.step === "end") return { reportText: CONTINUE };
    if (o.step === "fix" && o.role === "manager") {
      addFixTask(root, Number(o.task.match(/\d+/)[0]), String(++id));
      return { reportText: "PLANNED: the plan" };
    }
    return undefined;
  });
};
const real = (root, s, extra = {}) => all(root, deps(s, undefined, { projectSteps: undefined, ...extra }));
const progressOf = (root) => git(root, "show", "main:memory-bank/progress.md");
const statusOf = (root, id) => progressOf(root).split(/\r?\n/).map((l) => l.split("|").map((c) => c.trim())).find((c) => c[1] === id)?.[5];
const reviewLines = (s) => s.lines.filter((l) => /P\d+R/.test(l));
const ONE_TASK = { phases: { 1: "none" }, planned: { 1: { "001": "none" } } };

test("review: a two-phase project runs to its end; the second review checks the first phase again", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none", 2: "1" }, planned: {} });
  put(root, "docs/spec.md", read(root, "docs/spec.md").replace("| check 1 | - |", "| check 1; npm run e2e | open the page; press save |"));
  put(root, ".darkforge/approval.json", approval(read(root, "docs/spec.md")));
  commit(root, "manual checks");
  const notes = [];
  const s = everyone();
  const r = await real(root, s, { notify: (...a) => notes.push(a.join(": ")) });
  assert.equal(r.reason, "project done");
  assert.deepEqual(s.lines, [1, 2].flatMap((n) => ["chief RM01", `manager P${n}`, `plan-check P${n}`, `implement ${TASK_OF[n]}`, `review ${TASK_OF[n]}`, `review P${n}R`, `verify P${n}R`, `end P${n}R`]));
  assert.deepEqual(["P1R", "P2R"].map((id) => statusOf(root, id)), ["done", "done"]);
  assert.deepEqual(lintMemory(root).problems, []);
  assert.deepEqual(branches(root), ["main"]);
  assert.equal(git(root, "status", "--porcelain"), "");
  assert.ok(notes.some((x) => x.includes("phase 1 reviewed")) && notes.some((x) => x.includes("phase 2 reviewed")), notes.join("\n"));
  // The records of phase 1.
  assert.match(read(root, "memory-bank/systemPatterns.md"), /## After phase 1\n\nmain\(\) in src\/main\.js/);
  assert.match(read(root, "memory-bank/archive/phase-1.md"), /^\| 001 \|.*\| done \|/m);
  assert.equal(statusOf(root, "001"), undefined);
  assert.match(read(root, "memory-bank/chief.md"), /- went well/);
  assert.match(read(root, "docs/plans/phase-1-x.md"), /- \[x\] All tasks merged \(P1R, docs\/testing\/phase-1-acceptance\.md\)/);
  assert.equal(git(root, "show", `main:${evidenceOf(1)}`), "raw output of P1R");

  const [verifier1, verifier2] = s.of("verify");
  assert.deepEqual([keysIn(verifier1), keysIn(verifier2)], [["R1.1", "R1.2"], ["R2.1", "R1.1", "R1.2"]]);
  assert.deepEqual([verifier1.agent, verifier1.model, verifier1.allow], ["verifier", "sonnet", ["docs/testing/"]]);
  const reviewer = s.of("review").find((o) => o.task === "P1R");
  assert.deepEqual([reviewer.agent, reviewer.model, reviewer.readOnly, reviewer.allow], ["security-reviewer", "opus", true, []]);
  const landed = git(root, "log", "--format=%H", "--grep", "^Merge task/P1-plan", "main");
  assert.ok(reviewer.prompt.includes(`Base ref: ${landed}.`), reviewer.prompt);
  const [chief] = s.of("end");
  assert.deepEqual([chief.role, chief.readOnly, chief.allow], ["chief", true, []]);
  assert.match(chief.prompt, /estimate 1000[^]*APPROVED/);
  // Live D6: the chief is told what the token figures count.
  const counts = /all tokens the ledger counts: input, output, cache writes and cache reads, which are most of them; an Estimate counts the same/;
  assert.match(chief.prompt, new RegExp(`Tokens: 0, estimate 1000 \\(${counts.source}\\)\\.`));
  assert.match(s.of("chief").at(-1).prompt, new RegExp(`Tokens of the reviewed phases \\(${counts.source}\\): phase 1 used 0, estimate 1000\\.`));

  const summary = fs.readFileSync(r.summaryFile, "utf8");
  assert.match(summary, /### Phase 1: Name 1: reviewed \(P1R\)[^]*phase-1-acceptance\.md[^]*For you to check:[^]*R1: open the page[^]*R1: press save[^]*### Phase 2/);
  assert.match(summary, /Tokens: 0, estimate 1000/);
});

test("review: FIX writes a fix task, which is merged before the next review", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const s = everyone((o) => {
    if (o.step === "review" && o.task === "P1R") return { reportText: "CHANGES REQUIRED\nsrc/a.js:1 no bound, blocking\nsrc/b.js:2 slow, should-fix\nALL CHECKS PASSED" };
    return o.step === "end" && o.task === "P1R" ? { reportText: FIX } : undefined;
  });
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(s.lines.slice(5), ["review P1R", "verify P1R", "end P1R", "fix P1R", "implement 101", "review 101", "review P1R2", "verify P1R2", "end P1R2"]);
  assert.deepEqual([statusOf(root, "P1R"), statusOf(root, "P1R2")], ["changes required", "done"]);
  const [manager] = s.of("fix");
  assert.equal(manager.resume, "s-manager-P1");
  assert.deepEqual(manager.allow, ["docs/plans/", "docs/tasks/"]);
  assert.match(manager.prompt, /- src\/a\.js:1 no bound, blocking\n- src\/a\.js:1 wrong/);
  assert.match(read(root, "memory-bank/backlog.md"), /src\/b\.js:2 slow, should-fix/);
  assert.deepEqual(lintMemory(root).problems, []);
});

const overridden = {
  "a failed check": (o, r) => (o.step === "verify" ? verified(r, o, ["R1.1"]) : undefined),
  "a check left out": (o, r) => {
    if (o.step !== "verify") return undefined;
    verified(r, o);
    return { reportText: "CHECK R9.1 PASS - x\nCHECK R1.1 NOT RUN - no docker" };
  },
  "a blocking line under APPROVED": (o) => (o.step === "review" ? { reportText: "APPROVED\nsrc/a.js:1 leak, blocking\nALL CHECKS PASSED" } : undefined),
  "a defect of its own": (o) => (o.step === "end" ? { reportText: CONTINUE.replace("none", "- src/a.js:1 leak") } : undefined),
};
for (const [name, first] of Object.entries(overridden)) {
  test(`review: CONTINUE next to ${name} counts as FIX`, async (t) => {
    const root = projectRepo(t, ONE_TASK);
    const s = everyone((o, r) => (o.task === "P1R" ? first(o, r) : undefined));
    assert.equal((await real(root, s)).reason, "project done");
    assert.deepEqual([statusOf(root, "P1R"), statusOf(root, "P1R2")], ["changes required", "done"]);
    assert.equal(s.of("fix").length, 1);
    // A phase planned by hand has no manager session to resume.
    assert.equal(s.of("fix")[0].resume, undefined);
  });
}

test("review: the third failing review asks the owner; phase 3 goes on; the answer starts a new review and a new count", async (t) => {
  const root = projectRepo(t, { planned: { 1: { "001": "none" }, 3: { "005": "none" } }, run: STOPS });
  // A stop between the reviews does not start the count again.
  let stopped = false;
  const once = everyone((o, r) => {
    if (o.step === "verify" && o.task.startsWith("P1R")) return verified(r, o, ["R1.1"]);
    if (o.task !== "101" || stopped) return undefined;
    stopped = true;
    return { limitHit: true };
  });
  assert.equal((await real(root, once)).reason, "usage limit");
  assert.equal((await real(root, once)).reason, "waiting on owner: Q-01");
  assert.deepEqual(["P1R", "P1R2", "P1R3", "P3R"].map((id) => statusOf(root, id)), ["changes required", "changes required", "changes required", "done"]);
  assert.equal(once.of("fix").length, 2);
  assert.match(questions(root)[0], /after 3 reviews.*R1\.1.*\| P1 \|$/);
  assert.deepEqual(branches(root), ["main"]);

  writeRequest(root, "answer", { q: "Q-01", text: "look again" });
  const again = everyone((o, r) => {
    if (o.step === "verify" && o.task === "P1R4") return verified(r, o, ["R1.1"]);
    if (o.step !== "fix") return undefined;
    addFixTask(r, 1, "201");
    return { reportText: "PLANNED: x" };
  });
  await real(root, again);
  assert.match(again.of("end")[0].prompt, /look again/);
  assert.deepEqual([statusOf(root, "P1R4"), statusOf(root, "P1R5")], ["changes required", "done"]);
});

/** A verifier that changes code, commits it and leaves ignored build output. */
const meddle = (r, o) => {
  put(r, "src/a.js", "2\n");
  put(r, "test/a.test.js", "skip\n");
  const report = verified(r, o);
  commit(r, "mine");
  return report;
};
for (const twice of [false, true]) {
  test(`review: checks run on code the verifier changed ${twice ? "twice do not count" : "are run again on the real code"}`, async (t) => {
    const root = projectRepo(t, ONE_TASK);
    put(root, "src/a.js", "1\n");
    fs.appendFileSync(path.join(root, ".gitignore"), "\nout/\n");
    commit(root, "code");
    let sessionsOf1 = 0;
    let asked = null; // the resumed session knows the list of the first prompt
    const s = everyone((o, r) => {
      if (o.step !== "verify") return undefined;
      put(r, "out/x", "build\n");
      if (o.task !== "P1R") return undefined;
      asked ??= o;
      return ++sessionsOf1 === 1 || twice ? meddle(r, asked) : verified(r, asked);
    });
    assert.equal((await real(root, s)).reason, "project done");
    assert.equal(read(root, "src/a.js"), "1\n");
    assert.ok(!exists(root, "test/a.test.js") && exists(root, "out/x"));
    const [first, second] = s.of("verify");
    assert.deepEqual([first.task, second.task, second.resume], ["P1R", "P1R", "s-verify-P1R"]);
    assert.match(second.prompt, /changes.*were undone.*run the checks again on the code as it is/i);
    assert.equal(statusOf(root, "P1R"), twice ? "changes required" : "done");
    if (twice) assert.match(s.of("fix")[0].prompt, /- running the checks changes src\/a\.js, test\/a\.test\.js; results not counted/);
    // Ignored output alone never counts.
    if (twice) assert.equal(s.of("verify").filter((o) => o.task === "P1R2").length, 1);
  });
}

for (const [name, end] of [["timed out", { timedOut: true, reportText: "" }], ["exited with an error", { code: 1 }], ["was refused", {}]]) {
  test(`review: a verifier that changed code and ${name}, then only repeats PASS, does not pass the phase`, async (t) => {
    const root = projectRepo(t, ONE_TASK);
    let n = 0;
    const s = everyone((o, r) => {
      if (o.step !== "verify") return undefined;
      return ++n === 1 ? { ...meddle(r, o), ...end } : { reportText: "CHECK R1.1 PASS - exit 0" };
    });
    assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
    const [first, second, ...more] = s.of("verify");
    assert.match(first.prompt, /Do not commit/);
    assert.match(second.prompt, /were undone.*run the checks again on the code as it is/i);
    assert.equal(more.length, 0);
    assert.equal(statusOf(root, "P1R"), undefined);
    assert.ok(!git(root, "ls-tree", "-r", "--name-only", "task/P1R-review").includes(evidenceOf(1)));
  });
}

test("review: a verifier's commit of its evidence alone is no change of the code; one that was reverted is", async (t) => {
  for (const reverted of [false, true]) {
    const root = projectRepo(t, ONE_TASK);
    let n = 0;
    const s = everyone((o, r) => {
      if (o.step !== "verify" || ++n > 1) return undefined;
      const report = verified(r, o);
      commit(r, "evidence");
      if (reverted) {
        put(r, "src/a.js", "1\n");
        commit(r, "code");
        fs.rmSync(path.join(r, "src"), { recursive: true });
        commit(r, "no code");
      }
      return report;
    });
    const { reason } = await real(root, s);
    if (reverted) assert.match(s.of("verify")[1].prompt, /src\/a\.js.*were undone/);
    else assert.deepEqual([reason, n, git(root, "show", `main:${evidenceOf(1)}`)], ["project done", 1, "raw output of P1R"]);
  }
});

test("review: the evidence of an earlier review does not count for the next one", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const s = everyone((o) => {
    if (o.step === "end" && o.task === "P1R") return { reportText: FIX };
    return o.step === "verify" && o.task === "P1R2" ? { reportText: "CHECK R1.1 PASS - exit 0" } : undefined;
  });
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.equal(s.of("verify").filter((o) => o.task === "P1R2").length, 2);
  assert.equal(statusOf(root, "P1R2"), undefined);
  assert.deepEqual(readRun(root).cleaned, []);
});

test("review: long check lists, reports, defects and decisions do not make a prompt too long to start", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const long = (i) => `check "${i}" ${"x".repeat(900)}`;
  put(root, "docs/spec.md", read(root, "docs/spec.md").replace("check 1", Array.from({ length: 60 }, (_, i) => long(i)).join("; ")));
  put(root, ".darkforge/approval.json", approval(read(root, "docs/spec.md")));
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), Array.from({ length: 60 }, (_, i) => `| D-${100 + i} | 2026-12-01 | (auto, confirmed) ${long(i)} | P1 |\n`).join(""));
  commit(root, "long");
  const whole = (o, r) => [o.prompt, ...[...o.prompt.matchAll(/read all of it in (\S+\.md)/g)].map((m) => read(r, m[1]))].join("\n");
  const seen = {};
  const s = everyone((o, r) => {
    assert.ok(JSON.stringify(o.prompt).length < 30_000, `${o.step}: ${o.prompt.length}`);
    if (!isReview(o)) return undefined;
    seen[`${o.step} ${o.task}`] = whole(o, r);
    if (o.step === "review" && o.task === "P1R") return { reportText: `CHANGES REQUIRED\n${Array.from({ length: 60 }, (_, i) => `src/a.js:${i} ${long(i)} blocking`).join("\n")}\nALL CHECKS PASSED` };
    if (o.step !== "verify") return undefined;
    const all = { ...o, prompt: whole(o, r) };
    return verified(r, all, o.task === "P1R" ? keysIn(all) : []);
  });
  assert.equal((await real(root, s)).reason, "project done");
  assert.ok(seen["verify P1R"].includes(`R1.60: ${long(59)}`));
  assert.ok(seen["end P1R"].includes("check R1.60 ") && seen["end P1R"].includes("src/a.js:59 "));
  assert.ok(seen["fix P1R"].includes("check R1.60 ") && seen["fix P1R"].includes("src/a.js:59 "));
  assert.ok(seen["review P1R"].includes("Decision D-159"));
  assert.equal(git(root, "status", "--porcelain"), "");
});

test("a session whose command line is too long stops the run with the reason", async (t) => {
  const root = projectRepo(t);
  const s = sessions(() => {
    throw Object.assign(new Error("the prompt is too long to start the session"), { code: "PROMPT_TOO_LONG" });
  });
  const r = await all(root, deps(s));
  assert.equal(r.status, "stopped");
  assert.match(r.reason, /the prompt is too long to start the session/);
});

test("review: APPROVED with a blocking line that names no place is asked again; then the line is a defect", async (t) => {
  const loose = "APPROVED\n- R1 upload has no authorization check, blocking\nALL CHECKS PASSED";
  for (const twice of [false, true]) {
    const root = projectRepo(t, ONE_TASK);
    let n = 0;
    const s = everyone((o) => (o.step === "review" && o.task === "P1R" && (++n === 1 || twice) ? { reportText: loose } : undefined));
    assert.equal((await real(root, s)).reason, "project done");
    const [, second] = s.of("review").filter((o) => o.task === "P1R");
    assert.equal(second.resume, "s-review-P1R");
    assert.match(second.prompt, /no authorization check, blocking[^]*without the word blocking/);
    assert.equal(statusOf(root, "P1R"), twice ? "changes required" : "done");
    if (twice) assert.match(s.of("fix")[0].prompt, /- R1 upload has no authorization check, blocking/);
  }
});

test("review: the retry about loose blocking lines names the located ones too; they count unless withdrawn", async (t) => {
  const mixed = "APPROVED\n- src/up.js:12 upload has no authorization check, blocking\n- R1 retries are blocking somehow\nALL CHECKS PASSED";
  for (const answer of ["APPROVED\nALL CHECKS PASSED", "APPROVED\n- R1 retries are blocking somehow\nALL CHECKS PASSED"]) {
    const root = projectRepo(t, ONE_TASK);
    let n = 0;
    const s = everyone((o) => (o.step === "review" && o.task === "P1R" ? { reportText: ++n === 1 ? mixed : answer } : undefined));
    assert.equal((await real(root, s)).reason, "project done");
    const [, second] = s.of("review").filter((o) => o.task === "P1R");
    assert.match(second.prompt, /src\/up\.js:12 upload has no authorization check, blocking[^]*retries are blocking somehow[^]*without the word blocking/);
    const withdrawn = !/blocking/.test(answer);
    assert.equal(statusOf(root, "P1R"), withdrawn ? "done" : "changes required");
    if (!withdrawn) assert.match(s.of("fix")[0].prompt, /src\/up\.js:12 upload has no authorization check, blocking/);
  }
});

test("review: code committed on the branch between a stop and the next run is reviewed from the start", async (t) => {
  for (const step of ["verify", "end"]) {
    const root = projectRepo(t, { ...ONE_TASK, run: STOPS });
    let hit = false;
    const s = everyone((o) => {
      if (o.step !== step || hit) return undefined;
      hit = true;
      return { limitHit: true };
    });
    assert.equal((await real(root, s)).reason, "usage limit");
    put(root, "src/a.js", "owner\n");
    commit(root, "owner's code");
    s.lines.length = 0;
    assert.equal((await real(root, s)).reason, "project done");
    assert.deepEqual(s.lines, ["review P1R", "verify P1R", "end P1R"]);
  }
});

test("review: code committed after the records were written takes them back and starts the review again", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  // The run ends with everything recorded and not merged.
  const s = everyone();
  const factory = (ctx) => projectSteps({ ...ctx, finishAndWait: async (id, ...rest) => {
    if (id === "P1R" && !exists(root, ".git/once")) {
      put(root, ".git/once", "");
      throw new Error("engine died");
    }
    return ctx.finishAndWait(id, ...rest);
  } });
  await assert.rejects(all(root, deps(s, factory)), /engine died/);
  assert.equal(readRun(root).current.recorded, true);
  put(root, "src/a.js", "owner\n");
  commit(root, "owner's code");
  s.lines.length = 0;
  assert.equal((await all(root, deps(s, factory))).reason, "project done");
  assert.deepEqual(s.lines, ["review P1R", "verify P1R", "end P1R"]);
  assert.equal(read(root, "memory-bank/chief.md").match(/- P1R: /g).length, 1);
  assert.deepEqual(lintMemory(root).problems, []);
});

const broken = { "timed out": { timedOut: true, reportText: "" }, "failed after a good report": { code: 1 }, empty: { reportText: "" } };
for (const step of ["review", "verify", "end"]) {
  for (const [name, bad] of Object.entries(broken)) {
    test(`review: the ${step} session twice ${name}: a question, and the phase has not passed`, async (t) => {
      const root = projectRepo(t, ONE_TASK);
      let fail = true;
      const s = everyone((o, r) => {
        if (!fail || o.step !== step || !isReview(o)) return undefined;
        const good = { review: () => ({ reportText: "APPROVED" }), verify: () => verified(r, o), end: () => ({ reportText: CONTINUE }) }[step]();
        return { ...good, ...bad };
      });
      assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
      assert.equal(s.lines.filter((l) => l === `${step} P1R`).length, 2);
      assert.notEqual(statusOf(root, "P1R"), "done");
      assert.match(questions(root)[0], /\| P1 \|$/);
      fail = false;
      s.lines.length = 0;
      writeRequest(root, "answer", { q: "Q-01", text: "try again" });
      assert.equal((await real(root, s)).reason, "project done");
      // The same review goes on where it stopped; after the chief's failure it was closed, and a new one starts.
      assert.deepEqual(s.lines, { review: ["review P1R", "verify P1R", "end P1R"], verify: ["verify P1R", "end P1R"], end: ["review P1R2", "verify P1R2", "end P1R2"] }[step]);
    });
  }
}

test("review: code that changed while the review was set aside is reviewed from the start", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let fail = true;
  const s = everyone((o) => (o.step === "verify" && fail ? { reportText: "" } : undefined));
  await real(root, s);
  fail = false;
  s.lines.length = 0;
  put(root, "src/a.js", "owner's fix\n");
  commit(root, "owner's fix");
  writeRequest(root, "answer", { q: "Q-01", text: "fixed" });
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(s.lines, ["review P1R", "verify P1R", "end P1R"]);
});

test("review: CHANGES REQUIRED without a defect, and FIX without one, are asked for once more, then go to the owner", async (t) => {
  for (const [step, reportText] of [["review", "CHANGES REQUIRED\nnot good"], ["end", "FIX: hm"]]) {
    const root = projectRepo(t, ONE_TASK);
    const s = everyone((o) => (o.step === step && isReview(o) ? { reportText } : undefined));
    assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
    const [, again] = s.of(step).filter(isReview);
    assert.equal(again.resume, `s-${step}-P1R`);
    assert.equal(s.of("fix").length, 0);
  }
});

test("review: NEEDS OWNER records the review, merges it and asks", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const s = everyone((o) => (o.step === "end" ? { reportText: "NEEDS OWNER: keep the old format?\n- a: keep it\n- b: migrate\n## Log\n- held" } : undefined));
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.equal(statusOf(root, "P1R"), "changes required");
  assert.match(questions(root)[0], /keep the old format\? - a: keep it - b: migrate.*\| P1 \|$/);
  assert.match(s.of("end")[0].systemText, /NEEDS OWNER: <the question>\n<NEEDS OWNER only: its options and your reason, on the lines directly below, before any heading>/);
  assert.equal(exists(root, "memory-bank/archive/phase-1.md"), false);
  assert.match(read(root, "docs/plans/phase-1-x.md"), /- \[ \] All tasks merged/);
});

test("review: fix tasks that cannot run go back once, then to the owner; the answer goes on with them", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let good = false;
  const s = everyone((o) => {
    if (o.step === "end" && o.task === "P1R") return { reportText: FIX };
    return o.step === "fix" && !good ? { reportText: "PLANNED: nothing" } : undefined;
  });
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.equal(s.of("fix").length, 2);
  assert.match(s.of("fix")[1].prompt, /no open task/);
  good = true;
  s.lines.length = 0;
  writeRequest(root, "answer", { q: "Q-01", text: "one task for a.js" });
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(s.lines.slice(0, 3), ["fix P1R", "implement 101", "review 101"]);
  assert.match(s.of("fix")[2].prompt, /src\/a\.js:1 wrong[^]*one task for a\.js/);
});

test("review: a question of the manager about a fix is decided by the chief", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let asked = false;
  const s = everyone((o) => {
    if (o.step === "end" && o.task === "P1R") return { reportText: FIX };
    if (o.step !== "fix" || asked) return undefined;
    asked = true;
    return { reportText: "QUESTION: json or csv" };
  });
  const r = await real(root, s);
  assert.equal(r.reason, "project done");
  assert.deepEqual(s.lines.slice(4, 8), ["end P1R", "fix P1R", "decide P1", "fix P1R"]);
  assert.match(s.of("fix")[1].prompt, /^Decision D-001: json/);
  // Pending decisions are not archived, and the summary names them.
  assert.match(read(root, "memory-bank/decisions.md"), /\| D-001 \|.*\(auto, pending owner\)/);
  assert.match(fs.readFileSync(r.summaryFile, "utf8"), /Decisions waiting for you: D-001/);
});

test("review: a refused finish takes the records back and asks; the answer finishes without a new session", async (t) => {
  for (const verdict of ["CONTINUE", "FIX"]) {
    const root = projectRepo(t, ONE_TASK);
    const s = everyone((o, r) => {
      if (o.step !== "end" || o.task !== "P1R") return undefined;
      fs.writeFileSync(path.join(r, ".git", "broken"), "");
      return { reportText: verdict === "FIX" ? FIX : CONTINUE };
    });
    // The gate fails while .git/broken is there: nothing in the tree changes.
    put(root, "check.js", 'const bad = require("fs").existsSync(".git/broken"); console.log(bad ? "broken gate" : "ALL CHECKS PASSED"); process.exit(bad ? 1 : 0)\n');
    commit(root, "gate");
    assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
    assert.match(questions(root)[0], /could not be merged: .*\| P1 \|$/);
    assert.doesNotMatch(git(root, "show", "task/P1R-review:memory-bank/progress.md"), /^\| P1R \|/m);
    fs.rmSync(path.join(root, ".git", "broken"));
    s.lines.length = 0;
    writeRequest(root, "answer", { q: "Q-01", text: "gate works" });
    assert.equal((await real(root, s)).reason, "project done");
    assert.deepEqual(s.lines.slice(0, 1), verdict === "FIX" ? ["implement 101"] : []);
    assert.equal(statusOf(root, "P1R"), verdict === "FIX" ? "changes required" : "done");
    assert.equal(read(root, "memory-bank/chief.md").match(/- P1R: /g).length, 1);
    assert.deepEqual(lintMemory(root).problems, []);
  }
});

test("review: a limit stop in each session; finished sessions are not repeated", async (t) => {
  for (const step of ["review", "verify", "end", "fix"]) {
    const root = projectRepo(t, { ...ONE_TASK, run: STOPS });
    let hit = false;
    const s = everyone((o) => {
      if (o.step === step && isReview(o) && !hit) {
        hit = true;
        return { limitHit: true };
      }
      return o.step === "end" && o.task === "P1R" ? { reportText: FIX } : undefined;
    });
    assert.equal((await real(root, s)).reason, "usage limit");
    const c = readRun(root).current;
    assert.deepEqual([c.kind, c.phase, c.task, c.step], ["review", 1, "P1R", step]);
    assert.equal((await real(root, s)).reason, "project done");
    const want = ["review P1R", "verify P1R", "end P1R", "fix P1R", "review P1R2", "verify P1R2", "end P1R2"];
    want.splice(want.indexOf(`${step} P1R`), 0, `${step} P1R`);
    assert.deepEqual(reviewLines(s), want);
  }
});

test("review: a decision rejected during the review is changed after the merge, without a new review", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | (auto, pending owner) json. Reason: r | 001 |\n");
  commit(root, "decision");
  const s = everyone((o, r) => {
    if (o.step === "verify") writeRequest(r, "decision", { id: "D-001", verdict: "reject", note: "csv" });
    if (o.step !== "package") return undefined;
    assert.equal(statusOf(r, "P1R"), "done");
    addFixTask(r, 1, "002");
    put(r, "src/stray.js", "x\n");
    return {};
  });
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(s.lines.slice(2), ["review P1R", "verify P1R", "end P1R", "package null", "implement 002", "review 002"]);
  // The package writer may write packages and plans only.
  assert.deepEqual(s.of("package")[0].allow, ["docs/tasks/", "docs/plans/"]);
  assert.ok(!exists(root, "src/stray.js"));
  assert.ok(exists(root, "docs/tasks/002-t002.md"));
});

test("review: a decision rejected while fix tasks are set aside waits for them: no number is used twice", async (t) => {
  const root = projectRepo(t, { ...ONE_TASK, run: { autonomy: "ask" } });
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | (auto, pending owner) json. Reason: r | 001 |\n");
  commit(root, "decision");
  let answered = false;
  const s = everyone((o, r) => {
    if (o.step === "end" && o.task === "P1R") return { reportText: FIX };
    if (o.step === "fix" && !answered) {
      addFixTask(r, 1, "002");
      writeRequest(r, "decision", { id: "D-001", verdict: "reject", note: "csv" });
      return { reportText: "QUESTION: one task or two" };
    }
    if (o.step === "fix") return { reportText: "PLANNED: x" };
    if (o.step !== "package") return undefined;
    assert.match(o.prompt, /docs\/tasks\/003-/);
    addFixTask(r, 1, "003");
    return {};
  });
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.equal(s.of("package").length, 0);
  answered = true;
  writeRequest(root, "answer", { q: "Q-01", text: "one" });
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(readRun(root).tasks.map((x) => x.id), ["002", "003"]);
  assert.deepEqual(lintMemory(root).problems, []);
});

test("review: an interrupted review whose row is on the base already is not continued under its id", async (t) => {
  const root = projectRepo(t, { ...ONE_TASK, run: STOPS });
  let hit = false;
  const s = everyone((o) => {
    if (o.step !== "verify" || hit) return undefined;
    hit = true;
    return { limitHit: true };
  });
  assert.equal((await real(root, s)).reason, "usage limit");
  git(root, "switch", "-q", "main");
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), row("P1R", "changes required"));
  commit(root, "by hand");
  git(root, "switch", "-q", "task/P1R-review");
  s.lines.length = 0;
  assert.equal((await real(root, s)).reason, "project done");
  assert.deepEqual(s.lines, ["review P1R2", "verify P1R2", "end P1R2"]);
});

for (const squash of [false, true]) {
  test(`review: in PR flow with auto-merge (${squash ? "squash" : "merge"}); the base ref is the commit that landed the plan`, async (t) => {
    const { root } = autoHub(t, { phases: { 1: "none", 2: "1" }, tasks: { "001": "none" }, queuePolls: 1, squash });
    const s = everyone((o) => (o.step === "end" && o.task === "P2R" ? { reportText: FIX } : undefined));
    assert.equal((await real(root, s)).reason, "project done");
    git(root, "fetch", "-q", "origin");
    const rows = git(root, "show", "origin/main:memory-bank/progress.md");
    assert.match(rows, /^\| P1R \|.*\| done \|/m);
    assert.match(rows, /^\| P2R \|.*\| changes required \|[^]*^\| P2R2 \|.*\| done \|/m);
    const landed = git(root, "log", "--first-parent", "--format=%H", "--grep", squash ? "^Phase 2 plan" : "task/P2-plan", "origin/main");
    for (const o of s.of("review").filter((x) => /^P2R/.test(x.task))) assert.ok(o.prompt.includes(`Base ref: ${landed}.`), o.prompt);
    assert.deepEqual(branches(root), ["main"]);
  });
}

test("review: a stop while the PR of a NEEDS OWNER review waits: the next run asks, without a new review", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 3, config: { run: { mergeWaitMinutes: 5 } } });
  const s = everyone((o) => (o.step === "end" ? { reportText: "NEEDS OWNER: which format" } : undefined));
  const sleep = async () => {
    if (readRun(root).current?.task === "P1R") writeRequest(root, "stop");
  };
  assert.equal((await real(root, s, { sleep })).reason, "stopped by owner");
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.deepEqual(reviewLines(s), ["review P1R", "verify P1R", "end P1R"]);
  assert.match(read(root, "memory-bank/activeContext.md"), /\| Q-01 \| which format.*\| P1 \|/);
});

test("review: a phase without an auto check in its Scope is asked before any session", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  put(root, "docs/roadmap.md", `${roadmapText({ 1: "none" }).replace("Scope: R1", "Scope: none")}\n${roadmapText({ 2: "1" }).replace("# Roadmap: p\n\n", "").replace("Scope: R2", "Scope: R1")}`);
  commit(root, "empty scope");
  const s = everyone();
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.deepEqual(reviewLines(s), []);
  assert.match(questions(root)[0], /no auto check/);
});

test("review: the chief gets fix rounds, security notes and changed dependency files of the phase", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let fixed = false;
  const s = everyone((o, r) => {
    if (o.task !== "001") return undefined;
    if (o.step === "implement") {
      put(r, "web/package.json", "{}\n");
      commit(r, "dependency");
    }
    if (o.step === "review" && !fixed) {
      fixed = true;
      return { reportText: "CHANGES REQUIRED\nsrc/a.js:1 x blocking\nESCALATE: security - parses uploads\nALL CHECKS PASSED" };
    }
    return undefined;
  });
  await real(root, s);
  const { prompt } = s.of("end")[0];
  assert.match(prompt, /001: 1/);
  assert.match(prompt, /001: parses uploads \(security review: approved\)/);
  assert.match(prompt, /web\/package\.json/);
});

const ESCALATED = "APPROVED\nESCALATE: security - paths\nALL CHECKS PASSED";

test("--all: the security note says when the implementer worked after the approval, also across a park", async (t) => {
  for (const parked of [false, true]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: { 1: { "001": "none" } } });
    // Fails only on task finish's memory-bank commit: Node's gate before the review passes, the merge gate does not.
    put(root, "check.js", 'const bad = require("fs").existsSync(".darkforge/offsets/bad") && /memory bank$/.test(require("child_process").execSync("git log -1 --format=%s").toString().trim()); console.log(bad ? "CHECK FAILED: lint" : "ALL CHECKS PASSED"); process.exit(bad ? 1 : 0)\n');
    commit(root, "gate");
    put(root, ".darkforge/offsets/bad", "");
    const s = sessions((o, r) => {
      if (o.agent === "reviewer") return { reportText: ESCALATED };
      if (o.step === "implement") git(r, "commit", "-q", "--allow-empty", "-m", "work");
      if (o.step !== "fix") return {};
      fs.rmSync(path.join(r, ".darkforge/offsets/bad"));
      return parked ? { reportText: "BLOCKED: no linter" } : {};
    });
    let r = await all(root, deps(s));
    if (parked) {
      assert.equal(r.reason, "waiting on owner: Q-01");
      writeRequest(root, "answer", { q: "Q-01", text: "installed" });
      r = await all(root, deps(s));
    }
    assert.equal(r.reason, "project done");
    assert.equal(readRun(root).phases[1].tasks["001"].escalate, "paths (security review: approved; code changed after it)");
  }
});

test("--all: a stop while an escalated task's PR waits: the next run keeps the security note and forgets the entry", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 3, config: { run: { mergeWaitMinutes: 1 } } });
  const s = sessions((o) => (o.agent === "reviewer" ? { reportText: ESCALATED } : {}));
  assert.equal((await all(root, deps(s))).reason, "waiting for PR merge");
  assert.deepEqual(Object.keys(readRun(root).security), ["001"]);
  for (let i = 0; i < 4 && (await all(root, deps(s))).reason === "waiting for PR merge"; i++);
  assert.equal(readRun(root).reason, "project done");
  assert.equal(readRun(root).phases[1].tasks["001"].escalate, "paths (security review: approved)");
  assert.deepEqual(readRun(root).security, {});
});

test("phaseChecks: the phase's own checks first, then those of reviewed phases", (t) => {
  const root = projectRepo(t);
  assert.deepEqual(phaseChecks(root, 3), [{ key: "R3.1", check: "check 3" }]);
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), row("P1R", "changes required") + row("P2R2"));
  assert.deepEqual(phaseChecks(root, 3).map((c) => c.key), ["R3.1", "R2.1"]);
});

// ---------- waiting for the usage limit ----------

const NOTE = "An earlier session stopped at a usage limit; continue from what is on the branch.\n";
const LIMIT = { code: 1, limitHit: true, reportText: "usage limit reached" };
const MINUTE = 60_000;
/** A clock that only `sleep` moves; during(k) runs in the k-th sleep. */
function clock(during = () => {}, start = Date.now()) {
  const c = { at: start, sleeps: [] };
  c.now = () => new Date(c.at);
  c.sleep = async (ms) => {
    c.at += ms;
    c.sleeps.push(ms);
    assert.ok(c.sleeps.length < 100_000, "the wait does not end");
    await during(c.sleeps.length);
  };
  return c;
}
const timed = (c) => ({ now: c.now, sleep: c.sleep });
/** script(o, root) gives the result of the first `times` sessions that `match`. */
const first = (match, script, times = 1) => {
  let n = 0;
  return (o, root) => (match(o) && n++ < times ? script(o, root) : undefined);
};

test("limit: an implementer that hits the limit waits for the reset and is started again; the summary has the wait", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const seen = [];
  const c = clock((k) => k === 1 && seen.push(readRun(root), runLock(root)));
  const resetsAt = Math.ceil(c.at / 1000) + 600;
  const half = first((o) => o.step === "implement", (_o, r) => {
    put(r, "src/half.js", "1\n");
    return { ...LIMIT, quota: { status: "rejected", resetsAt } };
  });
  const s = planners((o, r) => half(o, r) ?? (o.step === "implement" ? void commit(r, "whole") : undefined));
  const r = await all(root, deps(s, fakeSteps(), timed(c)));
  assert.equal(r.reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "implement 001", "review 001"]);
  const [before, again] = s.of("implement");
  assert.equal(again.prompt, NOTE + before.prompt);
  assert.equal(again.resume, undefined);
  const until = new Date((resetsAt + 60) * 1000).toISOString();
  assert.deepEqual([seen[0].status, seen[0].waitUntil, seen[0].current.step, seen[0].current.sessionPid ?? null], ["waiting", until, "implement", null]);
  assert.equal(seen[1].held, true, "no second run starts");
  assert.ok(Math.max(...c.sleeps) <= 5000);
  assert.ok(c.at >= Date.parse(until) && c.at < Date.parse(until) + 5000);
  assert.equal(readRun(root).waitUntil, null);
  assert.deepEqual(readRun(root).waits.map((w) => [w.task, w.step, w.until]), [["001", "implement", until]]);
  assert.match(fs.readFileSync(r.summaryFile, "utf8"), /## Waits for the usage limit\n\n- 001 implement: /);
  assert.ok(git(root, "ls-tree", "-r", "--name-only", "main").includes("src/half.js"));
});

test("limit: a fake clock that jumps (a computer that slept) ends the wait at the next look", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const c = clock((k) => k === 3 && (c.at += 8 * 24 * 60 * MINUTE));
  const s = planners(first((o) => o.step === "implement", () => ({ ...LIMIT, quota: { status: "rejected", resetsAt: Math.ceil(c.at / 1000) + 7 * 24 * 3600 } })));
  assert.equal((await all(root, deps(s, fakeSteps(), timed(c)))).reason, "project done");
  assert.equal(c.sleeps.length, 3);
});

test("limit: without a reset time the wait doubles, and starts again after a session got through", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const twice = first((o) => o.step === "implement", () => LIMIT, 2);
  const once = first((o) => o.step === "review", () => LIMIT);
  const s = planners((o, r) => twice(o, r) ?? once(o, r));
  assert.equal((await all(root, deps(s, fakeSteps(), timed(clock())))).reason, "project done");
  assert.deepEqual(readRun(root).waits.map((w) => (Date.parse(w.until) - Date.parse(w.at)) / MINUTE), [30, 60, 30]);
  // A read-only prompt is repeated as it was.
  const [before, again] = s.of("review");
  assert.equal(again.prompt, before.prompt);
});

test("limit: the chief is started again from the roadmap as it was", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const s = planners((() => {
    let n = 0;
    return (o, r) => {
      if (o.step !== "chief") return undefined;
      if (n++) return void assert.equal(read(r, "docs/roadmap.md"), roadmapText({ 1: "none" }));
      put(r, "docs/roadmap.md", "# half\n");
      put(r, "src/a.js", "outside\n");
      return LIMIT;
    };
  })());
  const waiting = [];
  const c = clock((k) => k === 1 && waiting.push(exists(root, "src/a.js"), readRun(root).status));
  assert.equal((await plan(root, s, timed(c))).reason, "project done");
  assert.deepEqual(s.lines.slice(0, 3), ["chief RM01", "chief RM01", "manager P1"]);
  assert.deepEqual(waiting, [false, "waiting"]);
  assert.deepEqual(s.of("chief")[1].allow, ["docs/roadmap.md"]);
  assert.ok(s.of("chief")[1].prompt.startsWith(NOTE));
});

test("limit: the approval is checked before a waiting chief is started again", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  const c = clock((k) => k === 1 && fs.appendFileSync(path.join(root, "docs", "spec.md"), "more\n"));
  const s = planners(first((o) => o.step === "chief", () => LIMIT));
  assert.equal((await plan(root, s, timed(c))).reason, "approval changed");
  assert.deepEqual(s.lines, ["chief RM01"]);
});

test("limit: a stop request ends the wait; the next run tries the session at once", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const c = clock((k) => k === 2 && writeRequest(root, "stop"));
  const s = planners(first((o) => o.step === "review", () => LIMIT));
  const r = await all(root, deps(s, fakeSteps(), timed(c)));
  assert.deepEqual([r.status, r.reason, c.sleeps.length, readRun(root).waitUntil], ["stopped", "stopped by owner", 2, null]);
  const later = clock();
  assert.equal((await all(root, deps(s, fakeSteps(), timed(later)))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001", "review 001"]);
  assert.deepEqual(later.sleeps, []);
});

test("limit: an engine killed while it waits: the next one takes the run over and tries the session at once", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const s = planners(first((o) => o.step === "review", () => LIMIT));
  const c = clock(() => {
    throw new Error("killed");
  });
  await assert.rejects(all(root, deps(s, fakeSteps(), timed(c))), /killed/);
  // As a kill leaves it.
  const { id } = writeRun(root, { status: "waiting", pid: 999999, waitUntil: new Date(Date.now() + 3600_000).toISOString() });
  const later = clock();
  assert.equal((await all(root, deps(s, fakeSteps(), timed(later)))).reason, "project done");
  assert.deepEqual([later.sleeps.length, readRun(root).id, readRun(root).waitUntil], [0, id, null]);
});

test("limit: an answer and a rejected decision are handled during the wait, and the open branch gets no commit from them", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: { 1: { "001": "none" } } });
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-009 | 2026-12-01 | (auto, pending owner) a. Reason: b | 001 |\n");
  commit(root, "decision");
  let head;
  const c = clock((k) => {
    if (k === 1) {
      head = git(root, "rev-parse", "HEAD");
      writeRequest(root, "answer", { q: "Q-09", text: "blue" });
      writeRequest(root, "decision", { id: "D-009", verdict: "reject", note: "use B" });
    }
    if (k !== 2) return;
    assert.deepEqual(readRun(root).rejectNotes["001"], ["Owner rejected D-009: use B"]);
    assert.match(read(root, "memory-bank/decisions.md"), /Answer to Q-09: blue/);
    assert.equal(git(root, "rev-parse", "HEAD"), head);
  });
  const s = planners(first((o) => o.step === "review", () => LIMIT));
  assert.equal((await all(root, deps(s, fakeSteps(), timed(c)))).reason, "project done");
  assert.deepEqual(s.lines, ["implement 001", "review 001", "review 001", "fix 001", "review 001"]);
  assert.match(git(root, "show", "main:memory-bank/decisions.md"), /Answer to Q-09: blue/);
});

test("limit: between tasks an answer is committed on the base during the wait, and the run goes on", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-009 | 2026-12-01 | (auto, pending owner) a. Reason: b | 001 |\n");
  commit(root, "decision");
  writeRequest(root, "decision", { id: "D-009", verdict: "reject", note: "use B" });
  const c = clock((k) => {
    if (k === 1) writeRequest(root, "answer", { q: "Q-09", text: "blue" });
    if (k === 2) assert.match(git(root, "show", "main:memory-bank/decisions.md"), /Answer to Q-09: blue/);
  });
  const limit = first((o) => o.step === "package", () => LIMIT);
  const s = planners((o, r) => limit(o, r) ?? (o.step === "package" ? void addFixTask(r, 1, "002") : undefined));
  assert.equal((await all(root, deps(s, fakeSteps(), timed(c)))).reason, "project done");
  assert.deepEqual(s.lines.slice(0, 2), ["package null", "package null"]);
  assert.deepEqual(readRun(root).followUps, []);
});

test("limit: tokens of the limited session count: a budget that is reached stops the run instead of waiting", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  const c = clock();
  const s = planners(first((o) => o.step === "implement", (_o, r) => {
    fs.appendFileSync(path.join(r, ".darkforge", "ledger.jsonl"), `${JSON.stringify({ task: "001", tokens: 150 })}\n`);
    return LIMIT;
  }));
  const r = await runEngine(root, { all: true, budget: 100 }, deps(s, fakeSteps(), timed(c)));
  assert.deepEqual([r.reason, readRun(root).spent, c.sleeps], ["budget reached", 150, []]);
});

test("limit: a checkout that the owner changed during the wait stops the run before the session", async (t) => {
  for (const change of [(r) => git(r, "switch", "-q", "main"), (r) => git(r, "commit", "-q", "--allow-empty", "-m", "owner")]) {
    const root = projectRepo(t, ONE_TASK);
    const c = clock((k) => k === 1 && change(root));
    const s = planners(first((o) => o.step === "review", () => LIMIT));
    assert.match((await all(root, deps(s, fakeSteps(), timed(c)))).reason, /^usage limit: the checkout changed while the run waited; it was on task\/001-t001 /);
    assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  }
});

test("limit: a resumed session is resumed again; when that fails a new one gets the whole order", async (t) => {
  for (const gone of [false, true]) {
    const root = projectRepo(t, ONE_TASK);
    let fixes = 0;
    let reviews = 0;
    const s = planners((o) => {
      if (o.step === "review" && ++reviews === 1) return { reportText: "CHANGES REQUIRED\nsrc/a.js:1 x blocking" };
      if (o.step === "review" && reviews === 2) return LIMIT;
      if (o.step === "fix" && ++fixes === 1) return LIMIT;
      return gone && o.resume ? { code: 1, reportText: "No conversation found" } : undefined;
    });
    assert.equal((await all(root, deps(s, fakeSteps(), timed(clock())))).reason, "project done");
    const fix = s.of("fix");
    const review = s.of("review");
    assert.deepEqual(fix.map((o) => o.resume ?? null), ["s-implement-001", "s-implement-001", ...(gone ? [null] : [])]);
    assert.deepEqual(review.map((o) => o.resume ?? null), [null, "s-review-001", "s-review-001", ...(gone ? [null] : [])]);
    assert.equal(fix[1].prompt, NOTE + fix[0].prompt);
    if (!gone) continue;
    assert.match(fix[2].prompt, /^An earlier session[^]*src\/a\.js:1 x blocking\nPackage: docs\/tasks\/001-t001\.md on branch/);
    assert.equal(review[3].prompt, review[0].prompt);
  }
});

test("limit: evidence that a limited verifier left does not make a later bare PASS count", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let n = 0;
  const s = everyone((o, r) => {
    if (o.step !== "verify") return undefined;
    n += 1;
    if (n === 1) return { ...verified(r, o), ...LIMIT };
    if (n > 2) return verified(r, { ...o, prompt: s.of("verify")[0].prompt });
    assert.equal(exists(r, evidenceOf(1)), false);
    return { reportText: "CHECK R1.1 PASS - as before" };
  });
  assert.equal((await real(root, s, timed(clock()))).reason, "project done");
  const [, again, third] = s.of("verify");
  assert.match(again.prompt, /^An earlier session stopped at a usage limit; its evidence was removed: run every check\./);
  assert.deepEqual(again.allow, ["docs/testing/"]);
  assert.match(third.prompt, /ended without a report that can be read/);
});

test("limit: what a limited verifier changed outside its rights is undone before the wait, and the checks run again", async (t) => {
  const root = projectRepo(t, ONE_TASK);
  let n = 0;
  const s = everyone((o, r) => {
    if (o.step !== "verify") return undefined;
    n += 1;
    if (n === 1) {
      put(r, "src/a.js", "patched\n");
      return LIMIT;
    }
    return verified(r, { ...o, prompt: s.of("verify")[0].prompt });
  });
  const undone = [];
  const c = clock((k) => k === 1 && undone.push(exists(root, "src/a.js")));
  assert.equal((await real(root, s, timed(c))).reason, "project done");
  assert.deepEqual(undone, [false]);
  assert.equal(s.of("verify").length, 3);
  assert.match(s.of("verify")[2].prompt, /^Your changes outside docs\/testing\/ \(src\/a\.js\) were undone/);
});

test("limit: run.waitOnLimit false, and a plain run, stop", async (t) => {
  for (const [run, opts] of [[STOPS, { all: true }], [{}, {}], [{}, { once: true }]]) {
    const root = projectRepo(t, { ...ONE_TASK, run });
    const c = clock();
    const r = await runEngine(root, opts, deps(sessions(() => LIMIT), fakeSteps(), timed(c)));
    assert.deepEqual([r.status, r.reason, c.sleeps], ["stopped", "usage limit", []]);
  }
});

test("limit: a session that finished under a rejected quota is used, not repeated; a plain run stops as before", async (t) => {
  const used = { code: 0, limitHit: true, finished: true, quota: { status: "rejected", resetsAt: null } };
  const root = projectRepo(t, ONE_TASK);
  const c = clock();
  const s = planners(first((o) => o.step === "implement", () => used));
  assert.equal((await all(root, deps(s, fakeSteps(), timed(c)))).reason, "project done");
  assert.deepEqual([s.lines, c.sleeps], [["implement 001", "review 001"], []]);
  for (const [run, opts] of [[STOPS, { all: true }], [{}, {}]]) {
    assert.equal((await runEngine(projectRepo(t, { ...ONE_TASK, run }), opts, deps(sessions(() => used)))).reason, "usage limit");
  }
});

test("limit: a session that is refused for ever stops the run after at most 8 days of waits, with two notifications at most", async (t) => {
  for (const known of [false, true]) {
    const root = projectRepo(t, ONE_TASK);
    const notes = [];
    const c = clock(() => (c.at += 30 * MINUTE));
    const error = "EDQUOT: disk quota exceeded, token=supersecretvalue\n  at write";
    const s = sessions(() => ({ ...LIMIT, reportText: error, quota: known ? { status: "rejected", resetsAt: Math.floor(c.at / 1000) + 2 } : null }));
    const r = await all(root, deps(s, fakeSteps(), { ...timed(c), notify: (...a) => notes.push(a.join(": ")) }));
    assert.deepEqual([r.status, r.reason], ["stopped", "usage limit"]);
    const waits = readRun(root).waits.map((w) => (Date.parse(w.until) - Date.parse(w.at)) / MINUTE);
    const total = waits.reduce((a, b) => a + b, 0);
    assert.ok(total <= 8 * 24 * 60 && total > 7 * 24 * 60, String(total));
    assert.equal(s.lines.length, waits.length + 1);
    // No tight loop when every known reset passes without help.
    assert.ok(waits.slice(1).every((m) => m >= 30) && waits.length < 50, waits.join(" "));
    assert.match(notes[0], /^darkforge run waiting: usage limit; waiting until \d{4}-\d\d-\d\d \d\d:\d\d$/);
    if (!known) {
      assert.match(notes[1], /waiting until \d{4}-\d\d-\d\d \d\d:\d\d; no reset time is known; the session's error: EDQUOT: disk quota exceeded/);
      assert.doesNotMatch(notes[1], /supersecretvalue/);
    }
    // The last one is the end of the run.
    assert.equal(notes.length, known ? 2 : 3, notes.join("\n"));
  }
});

// ---------- the engine dies, the next --all goes on ----------

const DIES = () => {
  throw new Error("engine died");
};
/** projectSteps whose finishAndWait dies once, before the finish of `id`. */
const dyingFinish = (id) => {
  let armed = true;
  return (ctx) => projectSteps({ ...ctx, finishAndWait: async (x, ...rest) => {
    if (armed && x === id) {
      armed = false;
      DIES();
    }
    return ctx.finishAndWait(x, ...rest);
  } });
};
const RESUMES = [
  ["chief", "roadmap", "chief", "chief"],
  ["manager", "plan", "manager", "manager"],
  ["plan-check", "plan", "check", "plan-check"],
  ["finish P1", "plan", "finish", null],
  ["review", "review", "review", "review"],
  ["verify", "review", "verify", "verify"],
  ["end", "review", "end", "end"],
  ["fix", "review", "fix", "fix"],
  ["finish P1R", "review", "finish", null],
  ["merge", "merge", "finish", null],
];
for (const [at, kind, step, repeated] of RESUMES) {
  test(`resume: the engine dies at ${at}: the next --all goes on there and repeats no finished session`, async (t) => {
    // Phase 1 is planned here, its first review asks for a fix. The wait for a merge needs a PR.
    const { root } = kind === "merge" ? autoHub(t, { tasks: { "001": "none" }, queuePolls: 1 }) : { root: projectRepo(t, { phases: { 1: "none" }, planned: {} }) };
    const dies = first((o) => o.step === at && (kind !== "review" || isReview(o)), DIES);
    const s = everyone((o, r) => dies(o, r) ?? (kind !== "merge" && o.step === "end" && o.task === "P1R" ? { reportText: FIX } : undefined));
    let waits = 0;
    const sleep = async () => {
      if (readRun(root).current?.task === "P1R" && !waits++) DIES();
    };
    const run = () => all(root, deps(s, factory, { sleep }));
    const factory = at.startsWith("finish ") ? dyingFinish(at.slice(7)) : undefined;
    const go = factory ? run : () => real(root, s, { sleep });
    await assert.rejects(go(), /engine died/);
    const died = readRun(root);
    assert.deepEqual([died.status, died.current.kind, died.current.phase, died.current.step], ["crashed", kind, 1, step]);
    const before = s.lines.length;
    assert.equal((await go()).reason, "project done");
    assert.equal(readRun(root).id, died.id);
    const want = kind === "merge"
      ? ["implement 001", "review 001", "review P1R", "verify P1R", "end P1R"]
      : ["chief RM01", "manager P1", "plan-check P1", "implement 001", "review 001", "review P1R", "verify P1R", "end P1R", "fix P1R", "implement 101", "review 101", "review P1R2", "verify P1R2", "end P1R2"];
    if (repeated) want.splice(before, 0, want[before - 1]);
    assert.deepEqual(s.lines, want);
    if (repeated) assert.ok(s.lines[before].startsWith(`${repeated} `));
    assert.deepEqual(readRun(root).tasks.map((x) => x.id), kind === "merge" ? ["001"] : ["001", "101"]);
    assert.deepEqual(lintMemory(root).problems, []);
  });
}

/** The first write to a file whose path ends with `name`, once on() is true, dies. */
function dieWriting(t, name, on = () => true) {
  const write = fs.writeFileSync;
  let armed = true;
  t.mock.method(fs, "writeFileSync", (f, ...rest) => {
    if (armed && String(f).replaceAll("\\", "/").endsWith(name) && on()) {
      armed = false;
      DIES();
    }
    return write(f, ...rest);
  });
}

/** The command line that `match`es runs, then the engine dies: no command runs any more until resetRunner(). */
function dieAfter(match) {
  let dead = false;
  setRunner((cmd, args, o = {}) => {
    if (dead) DIES();
    const r = spawnSync(cmd, args, { cwd: o.cwd, input: o.input, env: o.env, encoding: "utf8", shell: !!o.shell, windowsHide: true });
    dead = match([cmd, ...args].join(" "));
    if (dead) DIES();
    return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
  });
}

const restructured = (o, r) => {
  if (o.step !== "chief" || /not available/.test(o.prompt)) return undefined;
  put(r, "docs/roadmap.md", read(r, "docs/roadmap.md").replace("Estimate: 1000", "Estimate: 2000"));
  return { reportText: "RESTRUCTURE: larger than thought" };
};

test("resume: the engine dies between a local merge and the state write, for roadmap, plan and review branches", async (t) => {
  for (const branch of ["task/RM01-roadmap", "task/P1-plan", "task/P1R-review"]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = everyone(restructured);
    dieAfter((l) => l.startsWith(`git merge --no-ff ${branch} `));
    await assert.rejects(real(root, s), /engine died/);
    resetRunner();
    assert.equal(git(root, "branch", "--show-current"), "main");
    assert.equal((await real(root, s)).reason, "project done");
    assert.deepEqual(s.lines, ["chief RM01", "chief RM02", "manager P1", "plan-check P1", "implement 001", "review 001", "review P1R", "verify P1R", "end P1R"]);
    assert.equal(git(root, "log", "--merges", "--format=%s", "main").split(/\r?\n/).length, 4);
    assert.deepEqual(branches(root), ["main"]);
  }
});

test("resume: a run that ends right after the chief's GO does not ask the chief again", async (t) => {
  for (const match of [(l) => l === "git branch -D task/RM01-roadmap", (l) => l === "git switch -c task/P1-plan main"]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = planners();
    dieAfter(match);
    await assert.rejects(plan(root, s), /engine died/);
    resetRunner();
    assert.equal((await plan(root, s)).reason, "project done");
    assert.deepEqual(steps(s), ["chief", "manager", "plan-check", "implement", "review"]);
    assert.match(s.of("manager")[0].prompt, /brief 1/);
  }
});

test("resume: a stop after the plan check does not pay for it again; a plan changed meanwhile is checked", async (t) => {
  for (const changed of [false, true]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = planners((o, r) => {
      if (o.step === "plan-check" && s.of("plan-check").length === 1) writeRequest(r, "stop");
      return undefined;
    });
    assert.equal((await plan(root, s)).reason, "stopped by owner");
    if (changed) {
      fs.appendFileSync(path.join(root, "docs/tasks/001-t001.md"), "more\n");
      commit(root, "owner's edit");
    }
    assert.equal((await plan(root, s)).reason, "project done");
    assert.equal(s.of("plan-check").length, changed ? 2 : 1);
    assert.equal(s.of("manager").length, 1);
  }
});

test("resume: the engine dies while a roadmap change is recorded: no row of it reaches the base, the owner's answer does", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  // The answer is handled before the chief's second report, which restructures.
  const s = planners((o, r) => {
    if (o.step !== "chief") return undefined;
    if (s.of("chief").length === 2) return restructured(o, r);
    writeRequest(r, "answer", { q: "Q-09", text: "blue" });
    return { reportText: "well" };
  });
  dieWriting(t, "memory-bank/activeContext.md", () => git(root, "branch", "--show-current") === "task/RM01-roadmap" && /^\| RM01 \|/m.test(read(root, "memory-bank/progress.md")));
  await assert.rejects(plan(root, s), /engine died/);
  t.mock.restoreAll();
  assert.equal((await plan(root, planners())).reason, "project done");
  assert.doesNotMatch(progressOf(root), /^\| RM01 \|/m);
  assert.equal(read(root, "docs/roadmap.md"), roadmapText({ 1: "none" }));
  assert.equal(git(root, "show", "main:memory-bank/decisions.md").match(/Answer to Q-09: blue/g).length, 1);
  assert.deepEqual(branches(root), ["main"]);
});

test("resume: the engine dies while a plan's or a review's records are written: none is doubled or half", async (t) => {
  for (const [name, row1] of [["activeContext.md", "P1"], ["backlog.md", null], ["activeContext.md", "P1R"], ["archive/phase-1.md", "P1R"]]) {
    const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
    const s = everyone((o) => (o.step === "review" && isReview(o) ? { reportText: "APPROVED\nsrc/a.js:1 typo should-fix\nALL CHECKS PASSED" } : undefined));
    dieWriting(t, `memory-bank/${name}`, () => !row1 || new RegExp(`^\\| ${row1} \\|`, "m").test(read(root, "memory-bank/progress.md")));
    await assert.rejects(real(root, s), /engine died/);
    t.mock.restoreAll();
    const before = s.lines.length;
    assert.equal((await real(root, s)).reason, "project done");
    assert.equal(s.lines.length, row1 === "P1" ? 8 : before, s.lines.join());
    const count = (rel, re) => (read(root, rel).match(re) ?? []).length;
    assert.deepEqual([count("memory-bank/chief.md", /- start of 1/g), count("memory-bank/chief.md", /- P1R: /g), count("memory-bank/backlog.md", /typo/g)], [1, 1, 1]);
    assert.deepEqual([count("memory-bank/progress.md", /^\| P1R \|/gm), count("memory-bank/archive/phase-1.md", /^\| 001 \|/gm), count("memory-bank/systemPatterns.md", /## After phase 1/g)], [1, 1, 1]);
    assert.deepEqual(lintMemory(root).problems, []);
  }
});

test("resume: a stop while the PR of a passed review waits: the next run says that the phase is reviewed, once", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 3, config: { run: { mergeWaitMinutes: 5 } } });
  const notes = [];
  const extra = {
    notify: (...a) => notes.push(a.join(": ")),
    sleep: async () => {
      if (readRun(root).current?.task === "P1R" && !exists(root, ".git/once")) {
        put(root, ".git/once", "");
        writeRequest(root, "stop");
      }
    },
  };
  assert.equal((await real(root, everyone(), extra)).reason, "stopped by owner");
  assert.ok(!notes.some((n) => n.includes("phase 1 reviewed")));
  assert.equal((await real(root, everyone(), extra)).reason, "project done");
  assert.equal(notes.filter((n) => n.includes("phase 1 reviewed")).length, 1);
});

test("resume: a review PR that the owner gave up is asked about; with the branch deleted the review starts anew", async (t) => {
  const { root } = autoHub(t, { tasks: { "001": "none" }, queuePolls: 1000, config: { run: { mergeWaitMinutes: 1 } } });
  // The task's PR merges; the review's never does.
  const s = everyone();
  assert.equal((await real(root, s)).reason, "waiting for PR merge");
  git(root, "fetch", "-q", "origin");
  git(root, "merge", "-q", "--no-ff", "-m", "Merge", "task/001-t001");
  git(root, "push", "-q", "origin", "main");
  assert.equal((await real(root, s)).reason, "waiting for PR merge");
  assert.equal(readRun(root).current.task, "P1R");
  git(root, "switch", "-q", "task/P1R-review");
  git(root, "commit", "-q", "--allow-empty", "-m", "given up");
  git(root, "switch", "-q", "main");
  s.lines.length = 0;
  assert.equal((await real(root, s)).reason, "waiting on owner: Q-01");
  assert.match(questions(root)[0], /task\/P1R-review has the records of a review that was not merged/);
  git(root, "branch", "-q", "-D", "task/P1R-review");
  git(root, "push", "-q", "origin", "--delete", "task/P1R-review");
  assert.deepEqual(s.lines, []);
  writeRequest(root, "answer", { q: "Q-01", text: "deleted" });
  await real(root, s);
  assert.deepEqual(s.lines, ["review P1R", "verify P1R", "end P1R"]);
});

// ---------- project budget ----------

test("project budget: counted over runs from the first --all start; a raised value lets the run go on", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: ONE, run: { projectBudgetTokens: 100 } });
  const spend = (r, tokens) => fs.appendFileSync(path.join(r, ".darkforge", "ledger.jsonl"), `${JSON.stringify({ task: "001", tokens })}\n`);
  spend(root, 5000);
  const s = sessions((o, r) => {
    spend(r, 30);
    if (o.step === "implement" && o.task === "001") writeRequest(r, "stop");
  });
  assert.equal((await all(root, deps(s))).reason, "stopped by owner");
  assert.equal(readRun(root).projectSpentStart, 5000);
  // A plain run counts and does not check; a new approval does not start the count again.
  assert.equal((await runEngine(root, { once: true }, deps(s))).reason, "task done (once)");
  spend(root, 40);
  put(root, ".darkforge/approval.json", JSON.stringify({ ...JSON.parse(read(root, ".darkforge/approval.json")), id: "A2" }));
  commit(root, "A2");
  const r = await all(root, deps(s));
  assert.deepEqual([r.reason, r.status, readRun(root).projectSpentStart], ["project budget reached", "stopped", 5000]);
  assert.deepEqual(s.lines, ["implement 001", "review 001"]);
  const config = JSON.parse(read(root, ".darkforge/config.json"));
  put(root, ".darkforge/config.json", JSON.stringify({ ...config, run: { ...config.run, projectBudgetTokens: 1000 } }));
  commit(root, "more");
  assert.equal((await all(root, deps(s))).reason, "project done");
});

test("project budget: reached by a session that hit the usage limit, the run stops instead of waiting", async (t) => {
  const root = projectRepo(t, { ...ONE_TASK, run: { projectBudgetTokens: 100 } });
  const c = clock();
  const s = planners((_o, r) => {
    fs.appendFileSync(path.join(r, ".darkforge", "ledger.jsonl"), `${JSON.stringify({ task: "001", tokens: 150 })}\n`);
    return LIMIT;
  });
  assert.deepEqual([(await all(root, deps(s, fakeSteps(), timed(c)))).reason, c.sleeps], ["project budget reached", []]);
});

// ---------- handoff events ----------

const handoffs = (root) => readRunEvents(root, readRun(root).id).filter((e) => e.kind === "handoff").map((e) => `${e.from}>${e.to} ${e.hk} ${e.label}`);

test("events: the chief's GO and the manager and checker handoffs are logged", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  await plan(root, planners());
  const h = handoffs(root);
  assert.equal(h[0], "chief>manager chief GO phase 1");
  assert.ok(h.includes("manager>plan-checker code plan phase 1"));
  assert.ok(h.includes("plan-checker>manager gate approved"));
});

test("events: a chief that needs the owner logs a handoff of kind owner", async (t) => {
  const root = projectRepo(t, { phases: { 1: "none" }, planned: {} });
  await plan(root, planners((o) => (o.step === "chief" ? { reportText: "NEEDS OWNER: which format" } : undefined)));
  assert.ok(handoffs(root).includes("chief>owner owner NEEDS OWNER"));
});

test("events: the unblock handoff is written once when a PR merges later, with --all and without it", async (t) => {
  for (const mode of [{ all: true }, {}]) {
    const { root } = autoHub(t, { queuePolls: 1, squash: true });
    const s = sessions();
    await runEngine(root, mode, deps(s, fakeSteps(), { sleep: async () => {} }));
    const lines = readRunEvents(root, readRun(root).id).filter((e) => e.kind === "handoff" && e.hk === "handoff").map((e) => `${e.from}>${e.to} ${e.label}`);
    assert.deepEqual(lines, ["task:001>task:002 merged"], JSON.stringify(mode));
  }
});
