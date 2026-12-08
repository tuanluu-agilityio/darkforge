// df run: the unattended run engine. Node orchestrates (branch, gate, merge, memory bank, ledger); models
// only implement, review, fix and decide, each in its own `claude -p` session (session.mjs).
// .darkforge/run.json is written only by the engine; the dashboard and `df run stop` drop request files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { carryLocal, mergeMemory, syncBase, updateResumed } from "./basesync.mjs";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { killPid, run as exec } from "./exec.mjs";
import { beginTask, findPackage, finishTask, taskTokens } from "./flow.mjs";
import { raiseTier } from "./models.mjs";
import { landPr, parkTask, startTask } from "./task.mjs";
import { readRecords } from "./ledger.mjs";
import { nextTask, progressRows, prOpen, unknownDepsText } from "./next.mjs";
import { approvalStatus } from "./project.mjs";
import { projectStep } from "./projectnext.mjs";
import { projectSteps } from "./projectrun.mjs";
import { parseBuilderReport, parseDecision, parseReviewReport } from "./report.mjs";
import {
  addAutoDecision, addQuestion, answerQuestion, appendBacklog, appendDecisions, ensureQuestions, openQuestions, markDone, recordTaskDone, setDecisionVerdict, setNext,
} from "./runmemory.mjs";
import { pruneRuns, runSession as realRunSession } from "./session.mjs";
import { readState, writeState } from "./state.mjs";
import { DIRTY_PATHSPEC, gateNotConfigured } from "./gate.mjs";
import { sweepTemp } from "./atomic.mjs";
import { HEARTBEAT_MS, pidAlive, readRun, restartPending, runLock, runView, writeRun } from "./runfile.mjs";

export { HEARTBEAT_MS, pidAlive, readRun, runLock, runView, writeRun };
import { phasePlans, tableRows } from "./dashboard.mjs";

const dfDir = (root) => path.join(root, ".darkforge");
const DARKFORGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "darkforge.mjs");
const requestsDir = (root) => path.join(dfDir(root), "run-requests");
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export const STOP = {
  phaseDone: "phase done",
  onceDone: "task done (once)",
  nothing: "nothing runnable",
  waitingMerge: "waiting for PR merge",
  owner: "stopped by owner",
  budget: "budget reached",
  limit: "usage limit",
  auth: "authentication failed",
  push: "needs push permission",
  followUp: "follow-up written",
  disk: "disk full",
  gate: "gate not configured",
  base: "could not update the base branch",
  projectDone: "project done",
  approval: "approval changed",
  notApproved: "project not approved",
  waitingOwner: "waiting on owner",
  openStep: "a whole-project step is open; continue with darkforge run --all",
  roadmap: "the roadmap cannot be used",
};
const DONE_REASONS = new Set([STOP.phaseDone, STOP.onceDone, STOP.followUp, STOP.projectDone]);

/**
 * Stop a run from outside or from a signal: kill the current claude session's process tree, then mark the
 * run stopped. deps.kill(pid) defaults to killPid.
 */
export function abortRun(root, deps = {}) {
  const kill = deps.kill ?? killPid;
  const r = readRun(root);
  const sp = r?.current?.sessionPid;
  if (Number.isInteger(sp)) kill(sp);
  writeRun(root, { status: "stopped", reason: STOP.owner, endedAt: new Date().toISOString(), restart: null }, new Date(), { fallback: true });
}

/**
 * Stop the run (df run stop, the dashboard's Stop). A live engine gets a stop request, or with `now` is killed
 * together with the `darkforge run` process that would restart it. A crashed run that waits to be restarted
 * has no engine to ask: the waiting process is killed and the run marked stopped.
 */
export function stopRun(root, { now = false, kill = killPid } = {}) {
  const lock = runLock(root);
  const r = readRun(root);
  const supervisor = Number.isInteger(r?.supervisorPid) && r.supervisorPid !== lock.pid && pidAlive(r.supervisorPid) ? r.supervisorPid : null;
  if (lock.held) {
    if (!now) {
      writeRequest(root, "stop");
      return { ok: true, message: "stop requested" };
    }
    if (supervisor) kill(supervisor);
    kill(lock.pid);
    abortRun(root, { kill });
    return { ok: true, message: "run stopped" };
  }
  if (restartPending(r)) {
    kill(r.supervisorPid);
    abortRun(root, { kill });
    return { ok: true, message: "run stopped (it was waiting to restart)" };
  }
  return { ok: false, message: "no run is active" };
}

/** Free bytes on the drive that holds the project; null when the platform cannot tell. */
export function freeBytes(root) {
  try {
    const s = fs.statfsSync(root);
    const n = Number(s.bavail) * Number(s.bsize);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** Keep run and temp files out of git even in projects initialised before they were ignored (local .git/info/exclude, never committed). */
function ensureIgnored(root) {
  const p = exec("git", ["rev-parse", "--git-path", "info/exclude"], { cwd: root });
  if (p.code !== 0) return;
  const file = path.resolve(root, p.stdout.trim());
  let text = "";
  try {
    text = fs.readFileSync(file, "utf8");
  } catch {
    text = "";
  }
  const want = [".darkforge/run.json", ".darkforge/runs/", ".darkforge/run-requests/", ".darkforge/*.tmp"].filter((l) => !text.split(/\r?\n/).includes(l));
  if (!want.length) return;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, `${text && !text.endsWith("\n") ? "\n" : ""}${want.join("\n")}\n`);
}

// ---------- requests (dashboard, df run stop) ----------

export function writeRequest(root, action, body = {}) {
  fs.mkdirSync(requestsDir(root), { recursive: true });
  const name = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${action}.json`;
  fs.writeFileSync(path.join(requestsDir(root), name), JSON.stringify({ action, ...body }));
  return name;
}

/** Read and delete pending requests in name order. Malformed files are dropped. */
export function takeRequests(root) {
  let names = [];
  try {
    names = fs.readdirSync(requestsDir(root)).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    const f = path.join(requestsDir(root), n);
    try {
      const v = JSON.parse(fs.readFileSync(f, "utf8"));
      // The file name starts with the time it was written (ms); a request older than the run is stale.
      const at = Number(n.split("-")[0]);
      if (isObj(v) && typeof v.action === "string") out.push({ ...v, _at: Number.isFinite(at) ? at : 0 });
    } catch {
      // dropped
    }
    fs.rmSync(f, { force: true });
  }
  return out;
}

// ---------- notify ----------

/** Best-effort desktop notification; title and body travel in environment variables, never in a command line. */
export function notify(title, body) {
  const env = { ...process.env, DF_TITLE: String(title), DF_BODY: String(body) };
  try {
    if (process.platform === "win32") {
      const ps =
        "Add-Type -AssemblyName System.Windows.Forms; Add-Type -AssemblyName System.Drawing; $n = New-Object System.Windows.Forms.NotifyIcon; " +
        "$n.Icon = [System.Drawing.SystemIcons]::Information; $n.Visible = $true; $n.ShowBalloonTip(10000, $env:DF_TITLE, $env:DF_BODY, 'Info'); Start-Sleep -Seconds 6; $n.Dispose()";
      exec("powershell", ["-NoProfile", "-NonInteractive", "-Command", ps], { env });
    } else if (process.platform === "darwin") {
      exec("osascript", ["-e", 'display notification (system attribute "DF_BODY") with title (system attribute "DF_TITLE")'], { env });
    } else {
      exec("notify-send", [String(title), String(body)], { env });
    }
  } catch {
    // best effort
  }
}

// ---------- summary ----------

function planRow(root, id) {
  for (const p of phasePlans(root)) {
    const t = p.tasks.find((x) => x.id === id);
    if (t) return t;
  }
  return null;
}

export function writeSummary(root, run) {
  const L = [];
  L.push(`# Run ${run.id}`, "");
  L.push(`Mode: ${run.mode} · Started: ${run.startedAt} · Ended: ${run.endedAt ?? "-"}`);
  L.push(`Reason: ${run.reason}`);
  L.push(`Tokens: ${run.spent ?? 0}${run.budget ? ` of ${run.budget}` : ""}`, "");
  L.push("## Tasks", "");
  if (!run.tasks?.length) L.push("None.");
  for (const t of run.tasks ?? []) {
    L.push(`### ${t.id} ${t.title}: ${t.result}`);
    L.push(`- How to try: ${t.howToTry || "-"}`);
    L.push(`- Evidence: gate ${t.gate || "-"}; tests: ${t.tests || "-"}`);
    L.push(`- Fix rounds: ${t.rounds} · Models: ${t.models.join(", ")} · Tokens: ${t.tokens}`);
    L.push(`- Decisions: ${t.decisions.length ? t.decisions.join("; ") : "none"}`, "");
  }
  L.push("## Automatic decisions", "");
  if (!run.autoDecisions?.length) L.push("None.");
  for (const d of run.autoDecisions ?? []) L.push(`- ${d.id} (task ${d.task}): ${d.choice} (${d.state})`);
  L.push("", "## Skipped", "");
  if (!run.skipped?.length) L.push("None.");
  for (const s of run.skipped ?? []) L.push(`- ${s.task}: ${s.reason}${s.q ? ` (${s.q})` : ""}`);
  for (const [limited, heading] of [[false, "## Files a read-only session left"], [true, "## What a session did outside its allowed paths"]]) {
    const list = (run.cleaned ?? []).filter((c) => !!c.commits === limited);
    if (list.length) L.push("", heading, "");
    for (const c of list) {
      const files = c.paths.length ? [`${c.paths.join(", ")} (${c.keptIn ? `moved to ${c.keptIn}` : "removed or restored"})`] : [];
      const commits = c.commits?.length ? [`commits kept as ${c.commits.join(", ")}`] : [];
      L.push(`- ${c.task ?? "-"} ${c.step}: ${[...files, ...commits].join("; ")}`);
    }
  }
  if (run.localMode && run.tasks?.some((t) => t.result === "merged")) {
    L.push("", "## Not pushed (local mode)", "", `Merges stayed on the local ${run.baseBranch}. To publish them: \`git push ${run.remote} ${run.baseBranch}\``);
  }
  const dir = path.join(dfDir(root), "runs");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${run.id}-summary.md`);
  fs.writeFileSync(file, L.join("\n") + "\n");
  return file;
}

// ---------- engine ----------

const ledgerTotal = (root) => readRecords(root).reduce((n, r) => n + (Number.isFinite(r.tokens) ? r.tokens : 0), 0);
const newRunId = (now) => `${now.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15)}-${crypto.randomBytes(2).toString("hex")}`;
const pkgRel = (root, id) => {
  const p = findPackage(root, id);
  if (p.error) throw new Error(p.error);
  return { rel: path.relative(root, p.file).split(path.sep).join("/"), slug: p.slug, title: (fs.readFileSync(p.file, "utf8").match(/^# (?:Task \S+:\s*)?(.+)$/m)?.[1] ?? id).trim() };
};

/** A path as git prints it is one of `allow`, or below one that ends in "/". Case counts on every platform. */
export const allowedPath = (p, allow) => path.posix.normalize(p) === p && allow.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a));

class Halt extends Error {
  constructor(reason) {
    super(reason);
    this.reason = reason;
  }
}
/** An error a restart cannot cure (the owner has to act): the run ends `stopped`, not `crashed`. */
class Fatal extends Error {}

const DECIDER = `You make one decision for an unattended darkforge run, on the owner's behalf, under the run policy below.
Read only what you need (the package, the files it names, memory-bank/decisions.md). Never edit files.
Answer in exactly one of two forms, first line first:
DECIDED: <the choice>
Reason: <the repo evidence: spec, plan, code or earlier decision>
Alternatives: <the options you did not take>
Assumptions: <what you assumed>
or
NEEDS OWNER: <what is missing, or which permission is needed>
Decide only when ALL hold: the choice can be undone by changing code; it stays inside the phase goal; it needs no permission the run does not have (no push, publish, deploy, spending, secrets, deleting data); and the repo backs it. Otherwise answer NEEDS OWNER.`;

const PACKAGE_WRITER = `You write one follow-up darkforge task package for an unattended run. Load the darkforge:task-package-writing skill and follow it. Write only the two files you are told to write; never commit, branch or push.`;

/**
 * Run tasks until a stop condition; with `all`, the whole roadmap. opts: { all, once, budget, allowPush, packageOnly, supervisorPid }.
 * deps: { runSession, notify, now, pid, kill, alive, prMerged, freeBytes, warn, sleep, projectSteps }.
 * An unexpected error is recorded in run.json (status `crashed`, the reason) and rethrown; the next run
 * continues the same run id from the open step.
 * Returns { status, reason, summaryFile }.
 */
export async function runEngine(root, opts = {}, deps = {}) {
  const runSession = deps.runSession ?? realRunSession;
  const note = deps.notify ?? notify;
  const now = deps.now ?? (() => new Date());
  const pid = deps.pid ?? process.pid;
  const kill = deps.kill ?? killPid;
  const alive = deps.alive ?? pidAlive;
  const free = deps.freeBytes ?? freeBytes;
  const warn = deps.warn ?? ((s) => process.stderr.write(s));
  const sleep = deps.sleep ?? sleepMs;
  const prMerged = deps.prMerged ?? ((branch) => {
    const r = exec("gh", ["pr", "list", "--state", "merged", "--head", branch, "--json", "number", "--jq", "length"], { cwd: root });
    return r.code === 0 && Number(r.stdout.trim()) > 0;
  });
  const loaded = loadConfig(root);
  if (!loaded.ok) throw new Error(loaded.error);
  const config = loaded.config;

  const lock = runLock(root);
  if (lock.held && lock.pid !== pid) throw new Error(`another run is active (pid ${lock.pid})`);
  const prev = readRun(root);
  const state = readState(root);
  // Continue the task a stopped or crashed run left open, when the checkout still has it active.
  // A step of a whole-project run has a `kind`; only --all continues it, until then it stays in run.json.
  const open = prev?.current?.kind ? prev.current : null;
  const carry = !open && prev?.current?.task && state.task === prev.current.task ? prev.current : null;
  // A run whose engine died (stale) or recorded its own crash goes on under its id, with its token count.
  const sameRun = (lock.stale || prev?.status === "crashed") && prev;
  // A crashed engine's claude session may still be running and writing: stop it before anything else.
  if (lock.stale && Number.isInteger(prev?.current?.sessionPid) && alive(prev.current.sessionPid)) kill(prev.current.sessionPid);
  sweepTemp(dfDir(root));
  ensureIgnored(root);

  const allowPush = opts.allowPush === true || config.run.allowPush === true;
  const git = config.git;
  const localMode = !!git.remote && !git.prFlow && !allowPush;
  const base = git.remote && !localMode ? `${git.remote}/${git.baseBranch}` : git.baseBranch;
  const budget = Number.isFinite(opts.budget) && opts.budget > 0 ? opts.budget : config.run.budgetTokens;
  const spentStart = sameRun && Number.isFinite(prev.spentStart) ? prev.spentStart : ledgerTotal(root);
  const keep = (k, empty) => (sameRun && prev[k] !== undefined ? prev[k] : empty);
  // The owner's answers, rejections and pending follow-ups, and the id counter, outlive a stopped run.
  const always = (k, empty) => (prev && prev[k] !== undefined ? prev[k] : empty);

  // run.json is written only by this engine while it runs, so the copy in memory is the truth: a write that
  // fails (another process holding the file open on Windows) is reported and made good by the next one.
  let run = {
    ...(prev ?? {}),
    ...{
      id: sameRun ? prev.id : newRunId(now()),
      mode: opts.all ? "project" : opts.once ? "once" : "phase",
      startedAt: sameRun ? prev.startedAt : now().toISOString(),
      endedAt: null,
      budget,
      spentStart,
      spent: 0,
      status: "running",
      reason: null,
      pid,
      localMode,
      remote: git.remote,
      baseBranch: git.baseBranch,
      current: carry ?? open,
      skipped: keep("skipped", []),
      autoDecisions: keep("autoDecisions", []),
      tasks: keep("tasks", []),
      cleaned: keep("cleaned", []),
      questions: always("questions", []),
      answered: always("answered", []),
      answers: always("answers", {}),
      rejectNotes: always("rejectNotes", {}),
      followUps: always("followUps", []),
      lastD: always("lastD", 0),
      phases: always("phases", {}),
      // PRs left to auto-merge: [{ id, branch, head }].
      pending: always("pending", []),
      supervisorPid: Number.isInteger(opts.supervisorPid) ? opts.supervisorPid : null,
      restart: null,
    },
  };
  let unsaved = false;
  const persist = (at, fallback = false) => {
    try {
      run = writeRun(root, run, at, { fallback });
      unsaved = false;
    } catch (e) {
      if (!unsaved) warn(`darkforge run: could not write .darkforge/run.json (${e.code ?? e.message}); the run goes on and writes it again at the next step\n`);
      unsaved = true;
    }
    return run;
  };
  const save = (patch) => {
    run = { ...run, ...patch };
    return persist(now());
  };
  persist(now());
  const beat = setInterval(() => persist(new Date()), HEARTBEAT_MS);
  beat.unref?.();
  // Request files are named with the wall clock (Date.now()), so compare with the wall clock too.
  const startedMs = sameRun ? Date.parse(prev.startedAt) || Date.now() : Date.now();
  const spent = () => ledgerTotal(root) - spentStart;
  /** Note D ids handed out, so a parked branch's ids are never reused on another branch. */
  const usedD = (ids) => {
    const n = Math.max(run.lastD ?? 0, ...[].concat(ids).map((x) => Number(String(x).slice(2)) || 0));
    if (n !== run.lastD) save({ lastD: n });
    return ids;
  };
  const git1 = (args) => exec("git", args, { cwd: root });
  const currentBranch = () => git1(["branch", "--show-current"]).stdout.trim();
  /** Between tasks, and not on the branch that mergeTask leaves checked out after it enabled auto-merge. */
  const onBase = () => readState(root).task === null && !currentBranch().startsWith("task/");

  /** Commit `paths` on the base branch (between tasks only); no-op when nothing changed. */
  const commitOnBase = (paths, message) => {
    if (!onBase()) return;
    const st = git1(["status", "--porcelain", "--", ...paths]);
    if (st.code !== 0 || !st.stdout.trim()) return;
    git1(["add", "-A", "--", ...paths]);
    git1(["commit", "-q", "-m", message, "--", ...paths]);
  };

  function applyAnswer({ q, text }) {
    if (typeof q !== "string" || typeof text !== "string" || !text.trim()) return;
    const known = [...openQuestions(root), ...run.questions].find((x) => x.id === q);
    try {
      usedD(answerQuestion(root, q, text.trim(), now(), run.lastD));
    } catch {
      usedD(appendDecisions(root, "owner", [`Answer to ${q}: ${text.trim()}`], now(), run.lastD));
    }
    const tasks = new Set([...(known?.blocks ?? "").split(/[,\s]+/).filter(Boolean), ...run.skipped.filter((s) => s.q === q).map((s) => s.task)]);
    const answers = { ...run.answers };
    for (const t of tasks) answers[t] = `${q}: ${text.trim()}`;
    save({
      questions: run.questions.filter((x) => x.id !== q),
      answered: [...new Set([...run.answered, q])],
      skipped: run.skipped.filter((s) => s.q !== q),
      answers,
    });
    commitOnBase(["memory-bank"], `docs: owner answer to ${q}`);
  }

  function decisionSource(id) {
    const row = fs
      .readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8")
      .split(/\r?\n/)
      .find((l) => l.startsWith(`| ${id} |`));
    if (!row) return null;
    const cells = row.split("|").map((c) => c.trim());
    return { text: cells[3] ?? "", task: cells[4] ?? "" };
  }

  function applyDecision({ id, verdict, note: why = "" }) {
    if (typeof id !== "string" || !["approve", "reject"].includes(verdict)) return;
    const src = decisionSource(id);
    const entry = run.autoDecisions.find((d) => d.id === id);
    const task = entry?.task ?? src?.task ?? null;
    try {
      setDecisionVerdict(root, id, verdict, why);
    } catch {
      // the row is not in this checkout (it stays pending there); run.json keeps the verdict
    }
    const autoDecisions = run.autoDecisions.map((d) => (d.id === id ? { ...d, state: verdict === "approve" ? "confirmed" : "rejected" } : d));
    const patch = { autoDecisions };
    if (verdict === "reject" && task) {
      const text = `Owner rejected ${id}: ${why || "(no note)"}`;
      // While its PR waits to merge, the task itself is finished.
      if (run.current?.task === task && run.current.kind !== "merge") {
        patch.rejectNotes = { ...run.rejectNotes, [task]: [...(run.rejectNotes[task] ?? []), text] };
      } else {
        patch.followUps = [...run.followUps, { id, task, note: why, text: src?.text ?? entry?.choice ?? "" }];
      }
    }
    save(patch);
    commitOnBase(["memory-bank"], `docs: owner verdict on ${id}`);
  }

  const minFree = config.run.minFreeMb * 1024 * 1024;
  /** A full drive kills node without a word: stop while the reason can still be written. */
  const diskCheck = () => {
    const n = minFree > 0 ? free(root) : null;
    if (Number.isFinite(n) && n < minFree) {
      throw new Halt(`${STOP.disk}: ${Math.floor(n / (1024 * 1024))} MB free on the project's drive, ${config.run.minFreeMb} MB needed (run.minFreeMb)`);
    }
  };

  /** Between sessions: free space, requests, then budget. Throws Halt to stop. */
  const checkpoint = () => {
    diskCheck();
    for (const r of takeRequests(root)) {
      if (r.action === "stop") {
        // A stop written before this run started (e.g. after stop --now killed the engine) is stale.
        if (r._at >= startedMs - 1000) save({ status: "stopping" });
      }
      else if (r.action === "answer") applyAnswer(r);
      else if (r.action === "decision") applyDecision(r);
    }
    save({ spent: spent() });
    if (run.status === "stopping") throw new Halt(STOP.owner);
    if (budget > 0 && run.spent >= budget) throw new Halt(STOP.budget);
  };

  /** Changed paths in the working tree (darkforge's own files excluded): path -> porcelain status. */
  const treeState = (...flags) => {
    // --no-renames: a rename shows as both of its paths.
    const st = git1(["status", "--porcelain", "-z", "--no-renames", ...flags, "--", ...DIRTY_PATHSPEC]);
    if (st.code !== 0) return null;
    return new Map(st.stdout.split("\0").filter((e) => e.length >= 4).map((e) => [e.slice(3), e.slice(0, 2)]));
  };

  /** Copy these changed paths ([path, status]) to `keptIn`, then undo them. One that cannot be copied stays: a dirty tree loses nothing. */
  const undoPaths = (paths, keptIn) => {
    const isThere = (file) => {
      try {
        return !!fs.lstatSync(file);
      } catch {
        return false;
      }
    };
    const copied = paths.filter(([p]) => {
      const from = path.join(root, p);
      const to = path.join(root, keptIn, p);
      if (!isThere(from)) return true;
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
        return true;
      } catch {
        return false;
      }
    });
    // New files first: one may stand where a tracked file or its directory has to come back.
    for (const [p] of copied.filter(([, xy]) => xy === "??")) {
      try {
        fs.rmSync(path.join(root, p), { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // held open by another process: it stays
      }
    }
    for (const [p] of copied.filter(([, xy]) => xy !== "??")) {
      if (git1(["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", p]).code !== 0) git1(["--literal-pathspecs", "rm", "-q", "-f", "--", p]);
    }
  };

  /**
   * A read-only session (review, decide) must leave the tree as it found it, yet a reviewer once wrote its gate
   * log into the repository and the approved task was set aside on the dirty tree. Undo only what this session
   * changed: new untracked paths leave the tree, tracked files it changed are restored; anything dirty before stays.
   * Nothing is deleted: the owner may have made one of these files in an editor while the session ran, so they are
   * moved (tracked files: copied first) to .darkforge/runs/<run id>/stray/, which lives as long as the run's log.
   */
  const undoReadOnly = (before, o) => {
    const after = before && treeState();
    if (!after) return;
    const paths = [...after].filter(([p]) => !before.has(p));
    if (!paths.length) return;
    const keptIn = `.darkforge/runs/${run.id}/stray/${o.step}-${o.task ?? "run"}-${run.cleaned.length + 1}`;
    undoPaths(paths, keptIn);
    const names = paths.map(([p]) => p).sort();
    warn(`darkforge run: the ${o.step} session of task ${o.task ?? "-"} left ${names.join(", ")} in the working tree; moved to ${keptIn}\n`);
    save({ cleaned: [...run.cleaned, { task: o.task ?? null, step: o.step, paths: names, keptIn }] });
  };

  const isAncestor = (a, b) => git1(["merge-base", "--is-ancestor", a, b]).code === 0;
  /** Local branches: ref -> { sha, worktree (the one it is checked out in, or "") }. */
  const branchTips = () => {
    const lines = git1(["for-each-ref", "--format=%(refname) %(objectname) %(worktreepath)", "refs/heads"]).stdout.split(/\r?\n/).filter(Boolean);
    return new Map(lines.map((l) => l.split(" ")).map(([ref, sha, ...worktree]) => [ref, { sha, worktree: worktree.join(" ") }]));
  };
  /** Every commit this checkout's HEAD was on, newest first; other worktrees have their own list. */
  const headLog = () => git1(["log", "-g", "--format=%H", "HEAD"]).stdout.split(/\r?\n/).filter(Boolean);

  /** What a session with allowed paths starts from. */
  const checkoutState = () => {
    const s = { tree: treeState("-uall"), branch: currentBranch(), head: git1(["rev-parse", "HEAD"]).stdout.trim(), tips: branchTips(), visited: headLog().length };
    if (!s.tree || !s.branch || !s.head) throw new Error("cannot read the state of the checkout before a session with allowed paths");
    return s;
  };

  /**
   * After a session with o.allow: back to the branch and commit it started on (`b`), its commits taken off the
   * branches that were there before, and every path it changed outside `allow` undone as for a read-only session.
   * Files in `allow` stay as uncommitted changes, unless it ended on another branch that existed before: what differs
   * there is not its work. The owner may have made one of the commits, so each is kept under refs/darkforge/stray/.
   */
  const undoOutside = (b, o) => {
    const name = `${o.step}-${o.task ?? "run"}-${run.cleaned.length + 1}`;
    const keptIn = `.darkforge/runs/${run.id}/stray/${name}`;
    const must = (args) => {
      const r = git1(args);
      if (r.code === 0) return;
      throw new Fatal(
        `could not undo what the ${o.step} session of ${o.task ?? "the run"} did outside its allowed paths (git ${args[0]}: ${oneLine(r.stderr)}); ` +
          `put the checkout right by hand: it started on ${b.branch} at ${b.head}`,
      );
    };
    const commits = new Map(); // sha -> ref
    const keep = (sha, since) => {
      if (!sha || commits.has(sha) || isAncestor(sha, since)) return;
      commits.set(sha, `refs/darkforge/stray/${run.id}/${name}-${commits.size + 1}`);
      must(["update-ref", commits.get(sha), sha]);
    };
    const start = `refs/heads/${b.branch}`;
    const endedOn = currentBranch();
    const tips = branchTips();
    const log = headLog();
    const visited = new Set(log.slice(0, Math.max(0, log.length - b.visited)));
    const ownTree = endedOn === b.branch || (!b.tips.has(`refs/heads/${endedOn}`) && isAncestor(b.head, "HEAD"));
    keep(tips.get(start)?.sha, b.head);
    if (!endedOn) keep(git1(["rev-parse", "HEAD"]).stdout.trim(), b.head);

    // The files are not touched here; the reset also ends an unfinished merge.
    must(["update-ref", start, b.head]);
    must(["symbolic-ref", "HEAD", start]);
    must(["reset", "-q", "--mixed", b.head]);
    if (endedOn !== b.branch) git1(["rebase", "--quit"]);
    for (const [ref, { sha }] of b.tips) {
      const tip = tips.get(ref);
      if (ref === start || !tip || tip.sha === sha) continue;
      // Only commits made in this checkout: the owner may work on other branches in another worktree meanwhile.
      if (!visited.has(tip.sha) || (tip.worktree && ref !== `refs/heads/${endedOn}`)) continue;
      keep(tip.sha, sha);
      must(["update-ref", ref, sha, tip.sha]);
    }

    const undone = new Set();
    // Again after each pass: a .gitignore the session changed may have hidden files.
    for (let pass = 0; pass < 5; pass++) {
      const after = treeState("-uall");
      if (!after) throw new Fatal(`git status failed after the ${o.step} session of ${o.task ?? "the run"}: what it changed outside its allowed paths is not undone`);
      const paths = [...after].filter(([p]) => !b.tree.has(p) && !undone.has(p) && !(ownTree && allowedPath(p, o.allow)));
      if (!paths.length) break;
      undoPaths(paths, keptIn);
      for (const [p] of paths) undone.add(p);
    }
    if (!undone.size && !commits.size) return;
    const paths = [...undone].sort();
    const refs = [...commits.values()];
    const what = [...(paths.length ? [`${paths.join(", ")} moved to ${keptIn}`] : []), ...(refs.length ? [`commits kept as ${refs.join(", ")}`] : [])];
    warn(`darkforge run: the ${o.step} session of ${o.task ?? "the run"} went outside its allowed paths; undone: ${what.join("; ")}\n`);
    save({ cleaned: [...run.cleaned, { task: o.task ?? null, step: o.step, paths, keptIn, commits: refs }] });
  };

  /** One claude session. o.readOnly: it may change nothing; o.allow: only these paths (a prefix ends in "/"), and no commit. */
  const session = async (o) => {
    const limited = o.allow ? checkoutState() : null;
    const before = o.readOnly && !limited ? treeState() : null;
    let r;
    try {
      r = await runSession(root, { runId: run.id, ...o, onSpawn: (p) => save({ current: { ...(run.current ?? {}), sessionPid: p } }) });
    } finally {
      if (limited) undoOutside(limited, o);
      else if (before) undoReadOnly(before, o);
    }
    if (run.current?.sessionPid !== undefined) save({ current: { ...run.current, sessionPid: null } });
    if (r.quota) save({ quota: { ...r.quota, at: now().toISOString() } });
    if (r.limitHit) throw new Halt(STOP.limit);
    if (r.authError) throw new Halt(STOP.auth);
    return r;
  };

  const oneLine = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

  // ---------- the base branch, and PRs that merge later ----------

  const shared = !!git.remote && !localMode;
  const lastLine = (s) => oneLine(String(s).split("\n").filter((l) => l.trim()).at(-1), 500);

  const toBase = () => {
    if (currentBranch() === git.baseBranch) return;
    const r = git1(["switch", git.baseBranch]);
    if (r.code !== 0) throw new Halt(`${STOP.base}: cannot switch to ${git.baseBranch}: ${oneLine(r.stderr, 500)}`);
  };
  const updateBase = () => {
    toBase();
    const r = shared ? syncBase(root, git.remote, git.baseBranch) : { ok: true };
    if (!r.ok) throw new Halt(`${STOP.base}: ${lastLine(r.message)}`);
  };
  /** landPr, with its failure as a stop. True when the PR has merged; a row written as pending is then done. */
  const land = (pr) => {
    const r = landPr(root, pr);
    if (r && !r.ok) throw new Halt(`${STOP.base}: ${lastLine(r.message)}`);
    if (r && progressRows(root).get(pr.id)?.status.includes("pending")) {
      markDone(root, [pr.id]);
      commitOnBase(["memory-bank"], `docs: ${pr.id} merged`);
    }
    return !!r;
  };
  const otherPending = (pr) => run.pending.filter((x) => x.branch !== pr.branch);

  /** Settle the PRs left to auto-merge that have merged; forget one the owner gave up. True when one had merged. */
  const settlePending = () => {
    let any = false;
    for (const pr of run.pending) {
      const merged = land(pr);
      any ||= merged;
      if (merged || !prOpen(root, pr)) save({ pending: otherPending(pr) });
    }
    return any;
  };

  /** Be on the base, with every PR that has merged. */
  const settleBase = () => {
    toBase();
    settlePending();
    updateBase();
  };

  /**
   * With no task active, leave the task branch that mergeTask keeps checked out after it enabled auto-merge: what is
   * recorded between tasks belongs on the base. The base lacks that task's row until the PR merges, so the PR is noted.
   */
  const leaveTaskBranch = () => {
    const st = readState(root);
    const branch = currentBranch();
    if (st.task !== null || !branch.startsWith("task/")) return;
    const id = branch.match(/^task\/([A-Za-z0-9]+)-/)?.[1];
    if (id && shared && git.prFlow && (st.lastTask === id || progressRows(root).get(id)?.status.includes("pending"))) {
      const pr = { id, branch, head: git1(["rev-parse", "HEAD"]).stdout.trim() };
      save({ pending: [...otherPending(pr), pr] });
    }
    settleBase();
  };

  /** The PRs of progress rows on the base that still say pending. True when one has merged. */
  const settleRows = (ids) => {
    const rows = tableRows(fs.readFileSync(path.join(root, "memory-bank", "progress.md"), "utf8").split(/\r?\n/));
    const merged = [];
    for (const id of ids) {
      const p = findPackage(root, id);
      const branch = p.error ? rows.findLast((r) => r.task === id)?.branch : `task/${id}-${p.slug}`;
      if (!branch?.startsWith("task/") || !prMerged(branch)) continue;
      const head = git1(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).stdout.trim();
      if (head && shared && git.prFlow) land({ id, branch, head });
      merged.push(id);
    }
    if (!merged.length) return false;
    updateBase();
    markDone(root, merged);
    commitOnBase(["memory-bank"], `docs: ${merged.join(", ")} merged`);
    return true;
  };

  /** Look every minute, at most run.mergeWaitMinutes long; the owner's requests are handled between looks. */
  const waitForMerge = async (look) => {
    for (let minutes = 0; !look(); minutes++) {
      if (minutes >= config.run.mergeWaitMinutes) throw new Halt(STOP.waitingMerge);
      await sleep(60_000);
      checkpoint();
    }
  };

  /**
   * Wait on the base until this PR has merged. A stop leaves the wait open in run.current for the next --all; there
   * (`again`) the owner may have given the PR up meanwhile: false, unless its work is on the base.
   */
  const waitForPr = async (pr, { again = false } = {}) => {
    save({ current: { ...(run.current ?? {}), kind: "merge", task: pr.id, branch: pr.branch, head: pr.head } });
    // With a merge queue the task is still active.
    if (readState(root).task !== null) writeState(root, { task: null, phase: null, lastTask: pr.id });
    toBase();
    if (again && !prOpen(root, pr)) return land(pr) || progressRows(root).get(pr.id)?.status === "done";
    await waitForMerge(() => land(pr));
    return true;
  };

  /**
   * finishTask; in a whole-project run also wait for a PR that merges later. `entry(f)` gives the task's entry in
   * run.tasks: it is kept with the wait, which another run may have to end.
   */
  async function finishAndWait(id, title, branch, entry = null) {
    const f = finishTask(root, id, { title, noPush: localMode });
    if (!opts.all || !f.pending) return f;
    if (entry) save({ current: { ...run.current, entry: entry(f) } });
    await waitForPr({ id, branch, head: f.pending.head });
    return { ok: true, message: f.message };
  }

  /**
   * Bring what the base gained into the task branch just checked out: on a `resumed` one the base itself (answers,
   * merged tasks; the base wins memory-bank conflicts), then the records committed on the local base, so they reach
   * the remote with this branch. A refusal is returned as { reason, condition } for the owner; else null.
   */
  const updateBranch = (branch, resumed) => {
    let refusal = "a conflict outside memory-bank/";
    let merging = base;
    const why = (message, ref = base) => {
      refusal = message;
      merging = ref;
    };
    // The owner's way out of a refused merge of records: the local base then holds both sides.
    const byHand = `the owner merges ${base} into the local ${git.baseBranch} by hand`;
    if (resumed && !(shared ? updateResumed(root, git.remote, git.baseBranch, { why }) : mergeMemory(root, base))) {
      const records = merging === base && !/outside memory-bank/.test(refusal);
      return { reason: `could not update the parked branch from ${merging}: ${refusal}`, condition: records ? byHand : `the owner merges ${merging} into ${branch} by hand` };
    }
    if (shared && !carryLocal(root, git.remote, git.baseBranch, { why })) {
      return { reason: `could not bring the records of the local ${git.baseBranch} into the branch: ${refusal}`, condition: byHand };
    }
    return null;
  };

  /**
   * Check out task/<id>-<slug> for a phase step and make it the active task: continued when it exists, else started
   * from the base. { ok, message }; a refused merge also gives `condition` (for askOwner) and leaves the branch active.
   */
  function openBranch(id, slug) {
    const branch = `task/${id}-${slug}`;
    if (readState(root).task === id && currentBranch() === branch) return { ok: true, message: `on ${branch}` };
    const exists = git1(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).code === 0;
    if (exists) {
      const dirty = git1(["status", "--porcelain", "--", ...DIRTY_PATHSPEC]);
      if (dirty.code !== 0 || dirty.stdout.trim()) return { ok: false, message: `uncommitted changes; commit or stash them before ${branch} is continued: ${oneLine(dirty.stdout)}` };
      const sw = git1(["switch", branch]);
      if (sw.code !== 0) return { ok: false, message: `cannot switch to ${branch}: ${oneLine(sw.stderr)}` };
      writeState(root, { task: id, phase: "implement", lastTask: null });
    } else {
      const s = startTask(root, id, slug, { noPush: localMode });
      if (!s.ok) return s;
    }
    const refused = updateBranch(branch, exists);
    return refused ? { ok: false, message: refused.reason, condition: refused.condition } : { ok: true, message: `on ${branch}` };
  }

  /** Park the active task, if there is one, and be on the base. `refused` makes the error when the checkout is not on its branch. */
  const parkActive = (reason, refused) => {
    const { task } = readState(root);
    const parked = task === null ? { ok: true } : parkTask(root, task, { reason });
    if (!parked.ok) throw refused(parked.message);
    toBase();
  };

  /**
   * Park the open branch, then write Q-NN on the base and commit it there at once, so the question is numbered
   * from the base (never twice) and survives whatever happens later in the run. `id`, a task or a phase (P2), is skipped.
   */
  function askOwner(id, reason, condition) {
    parkActive("waiting on owner", (m) => new Error(m));
    const q = addQuestion(root, { text: oneLine(reason), blocks: id, condition: oneLine(condition) }, now());
    setNext(root, [...run.skipped.map((x) => x.task), id]);
    commitOnBase(["memory-bank"], `docs: ${q} waiting on owner (task ${id})`);
    const text = `${oneLine(reason)}; continue when: ${oneLine(condition)}`;
    save({
      questions: [...run.questions, { id: q, text, blocks: id }],
      skipped: [...run.skipped, { task: id, reason: oneLine(reason), q }],
      current: null,
    });
  }

  const skipPlain = (task, reason) => save({ skipped: [...run.skipped, { task, reason: oneLine(reason), q: null }], current: null });

  async function processFollowUps() {
    while (run.followUps.length && onBase()) {
      checkpoint();
      const [f, ...rest] = run.followUps;
      const plan = phasePlans(root).find((p) => p.tasks.some((t) => t.id === f.task)) ?? phasePlans(root).at(-1);
      let names = [];
      try {
        names = fs.readdirSync(path.join(root, "docs", "tasks"));
      } catch {
        names = [];
      }
      const max = Math.max(0, ...names.map((n) => Number((n.match(/^(\d+)-/) ?? [])[1] ?? 0)));
      const nextId = String(max + 1).padStart(3, "0");
      await session({
        task: null,
        step: "package",
        phase: "orchestrator",
        role: "package-writer",
        systemText: PACKAGE_WRITER,
        model: config.routing.medium.implementer.model,
        prompt:
          `Write docs/tasks/${nextId}-<short-slug>.md: a follow-up task that changes decision ${f.id} ("${oneLine(f.text)}") of task ${f.task} as the owner asked: ${oneLine(f.note) || "(no note)"}. ` +
          `Add a row for task ${nextId} to the tasks table of ${plan?.file ?? "the current phase plan"} with Depends ${f.task}. Write only those two files; do not commit.`,
      });
      save({ followUps: rest });
      commitOnBase(["docs/tasks", "docs/plans"], `docs: follow-up package for ${f.id}`);
    }
  }

  async function doTask(id, from = null, phase = null) {
    const pkg = pkgRel(root, id);
    const wasActive = readState(root).task === id;
    const b = beginTask(root, id, { noPush: localMode });
    if (!b.ok) {
      skipPlain(id, b.message.split("\n")[0]);
      return;
    }
    const branch = `task/${id}-${pkg.slug}`;
    const refused = wasActive ? null : updateBranch(branch, /resumed/.test(b.message));
    if (refused) {
      askOwner(id, refused.reason, refused.condition);
      return;
    }
    const st = readState(root);
    const rev = st.reviewer;
    let impl = { ...st.implementer };
    if (from && run.current?.model) impl = { agent: run.current.agent ?? impl.agent, model: run.current.model };
    const models = new Set([impl.model]);
    const cur = (patch) => save({ current: { ...(run.current ?? {}), task: id, ...patch } });
    cur({ step: from ?? "implement", round: run.current?.round ?? 0, model: impl.model, ...(phase ? { phase } : {}) });
    const cRound = () => run.current?.round ?? 0;

    /** Turn a builder report into DONE, deciding questions when allowed; null when the task was skipped. */
    async function settle(r) {
      let b2 = parseBuilderReport(r.reportText);
      if (r.timedOut) b2 = { ...b2, status: "blocked", detail: "timeout" };
      for (let decisions = 0; b2.status !== "done"; decisions++) {
        if (b2.status === "question" && config.run.autonomy === "decide-safe" && decisions < 2) {
          cur({ step: "decide", question: b2.detail });
          checkpoint();
          const d = await session({
            task: id,
            step: "decide",
            phase: "orchestrator",
            role: "decider",
            systemText: DECIDER,
            model: rev.model,
            readOnly: true,
            prompt: `Task ${id}, package ${pkg.rel}, branch ${branch}. The implementer asks: ${b2.detail}\nAnswer with DECIDED: ... (with Reason:, Alternatives:, Assumptions:) or NEEDS OWNER: ...`,
          });
          const dec = parseDecision(d.reportText);
          if (dec.kind !== "decided") {
            askOwner(id, `${b2.detail} (${dec.what})`, "the owner answers this question");
            return null;
          }
          const dId = usedD(addAutoDecision(root, { task: id, ...dec }, now(), run.lastD));
          save({ autoDecisions: [...run.autoDecisions, { id: dId, task: id, choice: dec.choice, state: "pending" }] });
          checkpoint();
          cur({ step: "implement" });
          const again = await session({
            task: id,
            step: "implement",
            phase: "implement",
            role: impl.agent,
            agent: impl.agent,
            model: impl.model,
            resume: run.current?.implementerSession ?? undefined,
            prompt: `Owner policy decision ${dId}: ${dec.choice}. Continue.`,
          });
          cur({ implementerSession: again.sessionId ?? run.current?.implementerSession });
          b2 = parseBuilderReport(again.reportText);
          if (again.timedOut) b2 = { ...b2, status: "blocked", detail: "timeout" };
          continue;
        }
        const what = b2.status === "unknown" ? "the implementer report was unreadable" : `${b2.status}: ${b2.detail}`;
        askOwner(id, what, b2.status === "question" ? "the owner answers this question" : "what is missing is provided");
        return null;
      }
      return b2;
    }

    async function review(resume = null, prompt = null) {
      // The step first: a stop at this checkpoint (budget, owner, full drive) must continue with the review, not implement again.
      cur({ step: "review" });
      checkpoint();
      models.add(rev.model);
      const r = await session({
        task: id,
        step: "review",
        phase: "review",
        role: rev.agent,
        agent: rev.agent,
        model: rev.model,
        readOnly: true,
        resume: resume ?? undefined,
        prompt: prompt ?? `Review branch ${branch} against ${pkg.rel}. Base ref: ${base}.`,
      });
      cur({ reviewerSession: r.sessionId ?? run.current?.reviewerSession });
      if (r.timedOut && !resume) {
        checkpoint();
        const again = await session({
          task: id, step: "review", phase: "review", role: rev.agent, agent: rev.agent, model: rev.model, readOnly: true,
          prompt: prompt ?? `Review branch ${branch} against ${pkg.rel}. Base ref: ${base}.`,
        });
        cur({ reviewerSession: again.sessionId ?? run.current?.reviewerSession });
        if (again.timedOut) return { approved: false, blocking: [], shouldFix: [], gateLine: "", timedOut: true };
        return verdict(again);
      }
      return verdict(r);
    }

    /**
     * The parsed report of a review session. APPROVED above a blocking defect line: the reviewer restates its
     * verdict once in the same session; a report that still contradicts itself counts as changes required.
     */
    async function verdict(r) {
      let rv = flagged(parseReviewReport(r.reportText));
      if (!rv.conflict || !r.sessionId) return rv;
      checkpoint();
      const again = await session({
        task: id, step: "review", phase: "review", role: rev.agent, agent: rev.agent, model: rev.model, readOnly: true, resume: r.sessionId,
        prompt: `Your report starts with APPROVED but lists blocking defects:\n${rv.blocking.join("\n")}\nOnly blocking defects stop the merge. Report again in the same format: CHANGES REQUIRED if any of them is blocking, or APPROVED with each of them marked should-fix. Do not review again.`,
      });
      cur({ reviewerSession: again.sessionId ?? run.current?.reviewerSession });
      if (!again.timedOut) rv = flagged(parseReviewReport(again.reportText));
      return rv;
    }

    /** Keep a reviewer's `ESCALATE: security` note with the task: a re-review after a fix round does not repeat it. */
    function flagged(rv) {
      if (rv.escalate && !run.current?.escalate) cur({ escalate: oneLine(rv.escalate) });
      return rv;
    }

    /** One fix round with these lines, then a re-review. Returns the review, or null when the task was skipped. */
    async function fixRound(lines) {
      const round = cRound() + 1;
      if (round > config.escalation.askOwnerAfterFixRounds) {
        askOwner(id, `fix rounds exhausted: ${lines[0]}`, `the owner decides how to fix: ${lines[0]}`);
        return null;
      }
      checkpoint();
      cur({ step: "fix", round });
      const prevHead = git1(["rev-parse", "HEAD"]).stdout.trim();
      const raise = config.escalation.raiseAfterFixRounds;
      let resume = run.current?.implementerSession ?? null;
      let raisedNow = false;
      if (round > raise && !run.current?.raised) {
        impl = { ...impl, model: raiseTier(impl.model, config) };
        resume = null;
        raisedNow = true;
        cur({ raised: true });
      } else if (round > raise + 1 && impl.agent !== "specialist" && !run.current?.specialist) {
        impl = { agent: "specialist", model: impl.model };
        resume = null;
        cur({ specialist: true });
      }
      models.add(impl.model);
      // Why each round happened and who fixed it, for the dashboard and the merged task's record.
      const fixes = [...(run.current?.fixes ?? []), { round, why: oneLine(lines[0] ?? ""), model: impl.model, raised: raisedNow }];
      cur({ model: impl.model, agent: impl.agent, fixes });
      const prompt = `Fix these blocking defects:\n${lines.join("\n")}${resume ? "" : `\nPackage: ${pkg.rel} on branch ${branch}.`}`;
      const r = await session({ task: id, step: "fix", phase: "fix", role: impl.agent, agent: impl.agent, model: impl.model, resume: resume ?? undefined, prompt });
      cur({ implementerSession: r.sessionId ?? run.current?.implementerSession, model: impl.model });
      if (!(await settle(r))) return null;
      return review(run.current?.reviewerSession ?? null, `Re-check only these defects and the commits after ${prevHead}; run the gate once.\n${lines.join("\n")}`);
    }

    /** Review until approved (and no owner rejection pending). False when the task was skipped. */
    async function reviewLoop(first) {
      let rv = first;
      for (;;) {
        if (rv.timedOut) {
          askOwner(id, "the review timed out twice", "the owner checks why the reviewer cannot finish");
          return null;
        }
        checkpoint();
        const notes = run.rejectNotes[id] ?? [];
        if (rv.approved && !notes.length) return rv;
        if (notes.length) save({ rejectNotes: { ...run.rejectNotes, [id]: [] } });
        rv = await fixRound([...(rv.approved ? [] : rv.blocking), ...notes]);
        if (!rv) return null;
      }
    }

    let builder = run.current?.builder ?? { status: "done", decisions: [], howToTry: "" };
    if (!from || from === "implement") {
      checkpoint();
      cur({ step: "implement" });
      const answer = run.answers[id];
      const prompt = answer
        ? `Owner answer to ${answer}. The branch already has your earlier commits; continue from them. Package: ${pkg.rel} on branch ${branch}.`
        : `Implement ${pkg.rel} on branch ${branch}.`;
      const r = await session({ task: id, step: "implement", phase: "implement", role: impl.agent, agent: impl.agent, model: impl.model, prompt });
      cur({ implementerSession: r.sessionId });
      builder = await settle(r);
      if (!builder) return;
      cur({ builder });
    } else if (from === "decide" && run.current?.question) {
      // Stopped between the implementer's question and the decision: decide now, no new implementation.
      builder = await settle({ reportText: `QUESTION: ${run.current.question}`, sessionId: run.current.implementerSession, timedOut: false });
      if (!builder) return;
      cur({ builder });
    }

    let rv = null;
    if (from !== "finish") {
      rv = await reviewLoop(await review());
      if (!rv) return;
    }

    checkpoint();
    cur({ step: "finish" });
    const row = planRow(root, id);
    if (!run.current?.recorded) {
    recordTaskDone(root, {
      id,
      branch,
      agent: impl.agent,
      models: [...models].join(", "),
      // A whole-project run waits for the merge, and the row reaches the base only with it.
      status: git.autoMerge && git.prFlow && shared && !opts.all ? "auto-merge pending" : "done",
      where: `Task ${id} (${pkg.title}) done by the run ${run.id}.`,
      skipped: run.skipped.map((s) => s.task),
      questions: run.questions,
      drop: run.answered,
    });
    usedD(appendDecisions(root, id, builder.decisions, now(), run.lastD));
    if (rv) appendBacklog(root, rv.shouldFix.map((l) => `${l} (task ${id})`));
    // The run does not dispatch a security review itself: the owner sees the flag in the backlog and decides.
    if (run.current?.escalate) appendBacklog(root, [`security review suggested by the reviewer: ${run.current.escalate} (task ${id})`]);
    cur({ recorded: true });
    }
    const marker = config.gate.successMarker;
    const entry = (f) => ({
      id,
      title: pkg.title,
      result: f.pending && !opts.all ? "auto-merge pending" : "merged",
      rounds: cRound(),
      fixes: run.current?.fixes ?? [],
      models: [...models],
      tokens: taskTokens(root, id).total,
      howToTry: builder.howToTry,
      decisions: builder.decisions,
      gate: f.message.includes(marker) || /gate: already passed/.test(f.message) ? marker : "",
      tests: row?.tests ?? "",
    });
    let f = await finishAndWait(id, pkg.title, branch, entry);
    // A failing gate gets fix rounds until it passes or the fix-round limit sets the task aside with a question.
    while (!f.ok && /next: fix round/.test(f.message)) {
      const gateLines = f.message.split(/\r?\n/).filter((l) => l.trim() && !/^next: fix round/.test(l) && !/^(tokens|memory|gate: already)/.test(l));
      const again = await fixRound(gateLines.slice(-20));
      if (!again) return;
      const ok = await reviewLoop(again);
      if (!ok) return;
      f = await finishAndWait(id, pkg.title, branch, entry);
    }
    if (!f.ok) {
      const last = f.message.split("\n").filter(Boolean).at(-1) ?? "finish refused";
      if (readState(root).task !== id) throw new Fatal(`finish refused after the merge started; fix by hand: ${last}`);
      askOwner(id, `finish refused: ${last}`, "the owner resolves what task finish names");
      return;
    }
    save({ current: null, tasks: [...run.tasks, entry(f)], pending: f.pending ? [...otherPending(f.pending), f.pending] : run.pending });
    // Also when gh merged at once: it then has deleted the branch and switched to the base itself.
    if (f.pending) settleBase();
  }

  const taskStep = (c) => (["implement", "review", "finish"].includes(c.step) || (c.step === "decide" && c.question) ? c.step : "review");

  // ---------- df run --all ----------

  const needApproval = () => {
    const approved = approvalStatus(root).state;
    if (approved !== "valid") throw new Halt(approved === "none" ? STOP.notApproved : STOP.approval);
  };
  const nextStep = () => {
    try {
      return projectStep(root, { skipped: run.skipped.map((s) => s.task) });
    } catch (e) {
      throw new Halt(`${STOP.roadmap}: ${oneLine(e.message, 500)}`);
    }
  };
  /** A plan or review step; it may end the run with { stop: reason }. */
  const phaseStep = async (call) => {
    const r = await call;
    if (r?.stop) throw new Halt(r.stop);
    save({ current: null });
  };

  const parkLeft = () => parkActive("whole-project run", (m) => new Halt(`task ${readState(root).task} is active and cannot be parked: ${oneLine(m)}`));

  async function runProject() {
    needApproval();
    const steps = (deps.projectSteps ?? projectSteps)({
      root, config, getRun: () => run, save, session, checkpoint, openBranch, finishAndWait, askOwner, note, now, git1, base, localMode,
    });
    if (carry) await doTask(carry.task, taskStep(carry));
    else if (open?.kind === "merge") {
      parkLeft();
      const merged = await waitForPr({ id: open.task, branch: open.branch, head: open.head }, { again: true });
      save({ current: null, tasks: merged && open.entry ? [...run.tasks, open.entry] : run.tasks });
    } else if (open && state.task === open.task) {
      await phaseStep(open.kind === "review" ? steps.reviewPhase(open.phase, open.task, open) : steps.planPhase(open.phase, open));
    } else save({ current: null });
    for (;;) {
      // Still active: the engine died before it noted the step, or the owner worked on it. The branch is continued later.
      parkLeft();
      needApproval();
      checkpoint();
      for (const pr of run.pending) {
        await waitForPr(pr, { again: true });
        save({ current: null, pending: otherPending(pr) });
      }
      await processFollowUps();
      const n = nextStep();
      if (n.kind === "done") throw new Halt(STOP.projectDone);
      if (n.kind === "none") {
        const unknown = n.unknownDeps?.length ? unknownDepsText(n.unknownDeps) : "";
        if (n.waiting.length) throw new Halt(`${STOP.waitingOwner}: ${n.waiting.join(", ")}${unknown && `; ${unknown}`}`);
        throw new Halt(`${STOP.nothing}${unknown && `: ${unknown}`}`);
      }
      if (n.kind === "task") await doTask(n.id, null, n.phase);
      else if (n.kind === "waiting-merge") await waitForMerge(() => settleRows(n.ids));
      else await phaseStep(n.kind === "review" ? steps.reviewPhase(n.phase, n.id, null) : steps.planPhase(n.phase, null));
    }
  }

  let reason;
  try {
    diskCheck();
    if (open && !opts.all && !opts.packageOnly) throw new Halt(STOP.openStep);
    leaveTaskBranch();
    if (opts.packageOnly) {
      checkpoint();
      await processFollowUps();
      throw new Halt(STOP.followUp);
    }
    if (git.prFlow && git.remote && !allowPush) throw new Halt(STOP.push);
    // A gate that cannot fail proves nothing: stop before a session spends tokens on it.
    const noGate = gateNotConfigured(root, config);
    if (noGate) throw new Halt(`${STOP.gate}: ${noGate}`);
    if (opts.all) await runProject();
    if (carry) {
      const before = run.tasks.length;
      await doTask(carry.task, taskStep(carry));
      if (opts.once && run.tasks.length > before) throw new Halt(STOP.onceDone);
    }
    for (;;) {
      checkpoint();
      await processFollowUps();
      const n = nextTask(root, { skipped: run.skipped.map((s) => s.task) });
      if (n.kind !== "task" && onBase() && settlePending()) continue;
      if (n.kind === "plan" || n.kind === "phase-review") throw new Halt(STOP.phaseDone);
      if (n.kind === "waiting-merge") {
        const waiting = run.pending.map((pr) => pr.id);
        if (!onBase() || !settleRows(n.ids.filter((x) => !waiting.includes(x)))) throw new Halt(STOP.waitingMerge);
        continue;
      }
      if (n.kind === "none") throw new Halt(n.unknownDeps?.length ? `${STOP.nothing}: ${unknownDepsText(n.unknownDeps)}` : STOP.nothing);
      const before = run.tasks.length;
      await doTask(n.id);
      if (opts.once && run.tasks.length > before) throw new Halt(STOP.onceDone);
    }
  } catch (e) {
    if (!(e instanceof Halt)) {
      clearInterval(beat);
      run = { ...run, status: e instanceof Fatal ? "stopped" : "crashed", reason: `error: ${e?.message ?? e}`, endedAt: now().toISOString() };
      persist(now(), true);
      throw e;
    }
    reason = e.reason;
  }

  clearInterval(beat);
  // Questions the run raised live on parked branches: put the open ones on the base too.
  if (onBase() && run.questions.length) {
    ensureQuestions(root, run.questions, run.answered);
    commitOnBase(["memory-bank"], `docs: open questions from run ${run.id}`);
  }
  run = { ...run, status: DONE_REASONS.has(reason) ? "done" : "stopped", reason, endedAt: now().toISOString(), spent: spent() };
  persist(now(), true);
  let summaryFile = null;
  try {
    summaryFile = writeSummary(root, run);
    pruneRuns(root, 20);
  } catch (e) {
    // e.g. the drive is full: the reason is in run.json already
    warn(`darkforge run: could not write the run summary (${e.code ?? e.message})\n`);
  }
  note(`darkforge run ${run.status}`, `${reason}; tasks merged: ${run.tasks.length}; skipped: ${run.skipped.length}`);
  return { status: run.status, reason, summaryFile };
}

// ---------- supervisor ----------

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
/** "error: <message>" followed by the stack frames, for the terminal or the run log. */
const errorText = (e) => {
  const frames = String(e?.stack ?? "").split("\n").filter((l) => /^\s+at /.test(l));
  return `error: ${e?.message ?? e}\n${frames.length ? frames.join("\n") + "\n" : ""}`;
};
/** An engine that ran this long before dying was working: the restart count starts again. */
const HEALTHY_MS = 10 * 60_000;
const MAX_DELAY_MS = 10 * 60_000;

/**
 * One engine in a child process (`darkforge run --no-restart ...`), so that nothing that kills it (out of
 * memory, a full drive, a kill from outside) takes the supervisor with it. Resolves { code, pid }.
 */
export function spawnEngine(root, args, { stdio = "inherit", onChild = () => {} } = {}) {
  return new Promise((resolve) => {
    const env = { ...process.env, DARKFORGE_RUN_SUPERVISOR: String(process.pid) };
    const child = spawn(process.execPath, [DARKFORGE, "run", "--no-restart", ...args], { cwd: root, env, stdio, windowsHide: true });
    onChild(child);
    child.once("error", () => resolve({ code: 1, pid: child.pid ?? 0 }));
    child.once("exit", (code) => resolve({ code: code ?? 1, pid: child.pid ?? 0 }));
  });
}

/**
 * Keep a run alive: start the engine (deps.attempt() -> { code, pid }), and when it crashed (exit code 1 with
 * run.json saying `crashed`, or still `running` under the dead engine's pid) start it again after a backoff,
 * at most run.maxRestarts times in a row. The engine continues the same run id, so its step and the tokens
 * already counted against the budget carry over. Any other exit is final. Returns the exit code.
 */
export async function superviseRun(root, deps = {}) {
  const attempt = deps.attempt;
  const sleep = deps.sleep ?? sleepMs;
  const now = deps.now ?? (() => new Date());
  const say = deps.say ?? ((s) => process.stderr.write(s));
  const note = deps.notify ?? notify;
  const me = deps.pid ?? process.pid;
  const loaded = loadConfig(root);
  const max = loaded.ok ? Math.max(0, Math.floor(loaded.config.run.maxRestarts)) : 0;
  const delayMs = loaded.ok ? Math.max(0, loaded.config.run.restartDelaySeconds) * 1000 : 0;
  const mark = (patch) => {
    try {
      writeRun(root, patch, now(), { fallback: true });
    } catch {
      // nothing more can be done here; the next engine start still sees the stale run
    }
  };
  let inRow = 0;
  for (;;) {
    sweepTemp(dfDir(root));
    const t0 = now().getTime();
    const { code, pid } = await attempt();
    if (code !== 1) return code;
    const r = readRun(root);
    const died = !!r && r.pid === pid && (r.status === "running" || r.status === "stopping") && !pidAlive(pid);
    if (!r || r.pid !== pid || !(r.status === "crashed" || died)) return code;
    const why =
      r.status === "crashed" && r.reason
        ? r.reason
        : `engine exited without a reason (exit code ${code}); the usual causes are a kill from outside, low memory or a full drive`;
    if (now().getTime() - t0 >= HEALTHY_MS) inRow = 0;
    inRow += 1;
    const endedAt = r.endedAt ?? now().toISOString();
    if (inRow > max) {
      const reason = max > 0 ? `${why}; gave up after ${max} restarts` : why;
      mark({ status: "crashed", reason, endedAt, restart: null, supervisorPid: null });
      say(`darkforge run: ${reason}\n`);
      note("darkforge run crashed", reason);
      return 1;
    }
    const wait = Math.min(delayMs * 2 ** (inRow - 1), MAX_DELAY_MS);
    mark({ status: "crashed", reason: why, endedAt, restart: { n: inRow, max, at: new Date(now().getTime() + wait).toISOString() }, supervisorPid: me });
    say(`darkforge run: the engine stopped unexpectedly (${why}); restart ${inRow} of ${max} in ${Math.round(wait / 1000)} s\n`);
    await sleep(wait);
    const again = readRun(root);
    // Stopped by the owner, or another run started meanwhile: nothing to restart.
    if (!again || again.status !== "crashed" || again.pid !== pid) return 2;
  }
}

// ---------- CLI ----------

const USAGE =
  "usage: darkforge run [--all | --once] [--budget <tokens>] [--allow-push] [--no-restart]\n       darkforge run --package-only\n       darkforge run stop [--now]\n       darkforge run status\n";

export async function runCommand(args, ctx) {
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("error: no .darkforge/config.json found; run /darkforge:init\n");
    return 1;
  }
  const [sub, ...rest] = args;
  if (sub === "status" && rest.length === 0) {
    const r = runView(root);
    if (!r) {
      ctx.stdout("no run yet\n");
      return 0;
    }
    const lines = [`run ${r.id}: ${r.status}${r.reason ? ` (${r.reason})` : ""}`];
    if (r.current?.task) lines.push(`task ${r.current.task}, step ${r.current.step}, round ${r.current.round ?? 0}`);
    lines.push(`tokens ${r.spent ?? 0}${r.budget ? ` of ${r.budget}` : ""}`);
    for (const s of r.skipped ?? []) lines.push(`skipped ${s.task}: ${s.reason}`);
    ctx.stdout(lines.join("\n") + "\n");
    return 0;
  }
  if (sub === "stop" && (rest.length === 0 || (rest.length === 1 && rest[0] === "--now"))) {
    ctx.stdout(`${stopRun(root, { now: rest[0] === "--now" }).message}\n`);
    return 0;
  }
  const o = {};
  let supervised = true;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") o.once = true;
    else if (args[i] === "--all") o.all = true;
    else if (args[i] === "--allow-push") o.allowPush = true;
    else if (args[i] === "--package-only") o.packageOnly = true;
    else if (args[i] === "--no-restart") supervised = false;
    else if (args[i] === "--budget" && /^\d+$/.test(args[i + 1] ?? "")) o.budget = Number(args[++i]);
    else {
      ctx.stderr(USAGE);
      return 1;
    }
  }
  if (o.all && (o.once || o.packageOnly)) {
    ctx.stderr(USAGE);
    return 1;
  }
  return supervised ? supervisedRun(root, args, ctx) : engineRun(root, o, ctx);
}

/** `darkforge run`: the engine in a child process, restarted when it crashes. */
export async function supervisedRun(root, args, ctx, deps = {}) {
  const signals = deps.signals ?? process;
  const spawnOne = deps.spawn ?? spawnEngine;
  const kill = deps.kill ?? killPid;
  const platform = deps.platform ?? process.platform;
  let child = null;
  let wake = null;
  let stopped = null;
  const stopRecorded = () => abortRun(root, { kill: () => {} });
  // Ctrl+C, a closed terminal or a kill: stop the engine and its claude session with this process.
  const onSignal = (sig) => {
    stopped = sig;
    if (child && child.exitCode === null && child.signalCode === null) {
      // A console Ctrl+C on Windows reaches the engine too, and it stops itself; any other case is passed on.
      if (platform !== "win32") child.kill(sig);
      else if (sig !== "SIGINT") {
        kill(child.pid);
        abortRun(root, { kill });
      }
    } else {
      // No engine (waiting to restart, or it has just exited): mark the run stopped here.
      stopRecorded();
      wake?.();
    }
  };
  const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const sig of sigs) signals.on(sig, onSignal);
  try {
    const code = await superviseRun(root, {
      attempt: async () => {
        if (stopped) return { code: 2, pid: 0 };
        const r = await spawnOne(root, args, { onChild: (c) => (child = c) });
        child = null;
        return stopped && r.code === 1 ? { code: 2, pid: r.pid } : r;
      },
      sleep: (ms) =>
        new Promise((resolve) => {
          // A signal that came before the wait began must not be waited out.
          if (stopped) return resolve();
          const timer = setTimeout(resolve, ms);
          wake = () => {
            clearTimeout(timer);
            resolve();
          };
        }),
      say: ctx.stderr,
      notify: deps.notify,
    });
    if (!stopped) return code;
    // The supervisor may have recorded a crash and a pending restart after the signal: the owner's stop wins.
    const r = readRun(root);
    if (r && (r.status === "crashed" || r.restart)) stopRecorded();
    return stopped === "SIGINT" ? 130 : 143;
  } finally {
    for (const sig of sigs) signals.off(sig, onSignal);
  }
}

/** `darkforge run --no-restart`: the engine itself. Exit code 0 done, 2 stopped, 1 crashed (reason in run.json). */
async function engineRun(root, o, ctx) {
  const supervisorPid = Number(process.env.DARKFORGE_RUN_SUPERVISOR);
  if (Number.isInteger(supervisorPid) && supervisorPid > 0) o.supervisorPid = supervisorPid;
  // Ctrl+C, a closed terminal or a kill: on macOS/Linux the claude session is in its own process group and
  // would not get the signal, so stop it here before exiting.
  const onSignal = (sig) => {
    try {
      if (runLock(root).pid === process.pid) abortRun(root);
    } finally {
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
  };
  // An error outside the engine's own call chain (a timer, a stream) would end node with a bare stack and
  // leave run.json saying `running`: record it like any other crash.
  const onUncaught = (e) => {
    try {
      if (readRun(root)?.pid === process.pid) {
        writeRun(root, { status: "crashed", reason: `error: ${e?.message ?? e}`, endedAt: new Date().toISOString() }, new Date(), { fallback: true });
      }
    } catch {
      // the stack below is all that is left
    }
    ctx.stderr(errorText(e));
    process.exit(1);
  };
  const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const sig of sigs) process.on(sig, onSignal);
  process.on("uncaughtException", onUncaught);
  process.on("unhandledRejection", onUncaught);
  let r;
  try {
    r = await runEngine(root, o);
  } catch (e) {
    ctx.stderr(errorText(e));
    return 1;
  } finally {
    for (const sig of sigs) process.off(sig, onSignal);
    process.off("uncaughtException", onUncaught);
    process.off("unhandledRejection", onUncaught);
  }
  ctx.stdout(`run ${r.status}: ${r.reason}\n${r.summaryFile ? `summary: ${r.summaryFile}\n` : ""}`);
  return DONE_REASONS.has(r.reason) ? 0 : 2;
}
