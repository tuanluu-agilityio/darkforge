// df run: the unattended run engine. Node orchestrates (branch, gate, merge, memory bank, ledger); models
// only implement, review, fix and decide, each in its own `claude -p` session (session.mjs).
// .darkforge/run.json is written only by the engine; the dashboard and `df run stop` drop request files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { killPid, run as exec } from "./exec.mjs";
import { beginTask, findPackage, finishTask, taskTokens } from "./flow.mjs";
import { raiseTier } from "./models.mjs";
import { parkTask } from "./task.mjs";
import { readRecords } from "./ledger.mjs";
import { nextTask, unknownDepsText } from "./next.mjs";
import { parseBuilderReport, parseDecision, parseReviewReport } from "./report.mjs";
import {
  addAutoDecision, addQuestion, answerQuestion, appendBacklog, appendDecisions, ensureQuestions, openQuestions, markDone, recordTaskDone, setDecisionVerdict, setNext,
} from "./runmemory.mjs";
import { pruneRuns, runSession as realRunSession } from "./session.mjs";
import { readState } from "./state.mjs";
import { DIRTY_PATHSPEC, gateNotConfigured } from "./gate.mjs";
import { sweepTemp } from "./atomic.mjs";
import { HEARTBEAT_MS, pidAlive, readRun, restartPending, runLock, runView, writeRun } from "./runfile.mjs";

export { HEARTBEAT_MS, pidAlive, readRun, runLock, runView, writeRun };
import { phasePlans } from "./dashboard.mjs";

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
};
const DONE_REASONS = new Set([STOP.phaseDone, STOP.onceDone, STOP.followUp]);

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
  if (run.cleaned?.length) {
    L.push("", "## Files a read-only session left", "");
    for (const c of run.cleaned) L.push(`- ${c.task ?? "-"} ${c.step}: ${c.paths.join(", ")} (${c.keptIn ? `moved to ${c.keptIn}` : "removed or restored"})`);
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
 * Run tasks until a stop condition. opts: { once, budget, allowPush, packageOnly, supervisorPid }.
 * deps: { runSession, notify, now, pid, kill, alive, prMerged, freeBytes, warn }.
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
  const carry = prev?.current?.task && state.task === prev.current.task ? prev.current : null;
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
      mode: opts.once ? "once" : "phase",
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
      current: carry,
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
  const onBase = () => readState(root).task === null;
  /** Note D ids handed out, so a parked branch's ids are never reused on another branch. */
  const usedD = (ids) => {
    const n = Math.max(run.lastD ?? 0, ...[].concat(ids).map((x) => Number(String(x).slice(2)) || 0));
    if (n !== run.lastD) save({ lastD: n });
    return ids;
  };
  const git1 = (args) => exec("git", args, { cwd: root });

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
      if (run.current?.task === task) {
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
  const treeState = () => {
    const st = git1(["status", "--porcelain", "-z", "--", ...DIRTY_PATHSPEC]);
    const out = new Map();
    if (st.code !== 0) return null;
    const parts = st.stdout.split("\0");
    for (let i = 0; i < parts.length; i++) {
      const e = parts[i];
      if (e.length < 4) continue;
      out.set(e.slice(3), e.slice(0, 2));
      if (/^[RC]/.test(e)) i++; // the original path of a rename or copy follows
    }
    return out;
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
    for (const [p, xy] of paths) {
      const from = path.join(root, p);
      const to = path.join(root, keptIn, p);
      let kept = true;
      try {
        if (fs.existsSync(from)) {
          fs.mkdirSync(path.dirname(to), { recursive: true });
          fs.cpSync(from, to, { recursive: true });
        }
      } catch {
        kept = false;
      }
      if (xy === "??") {
        // Without a copy the path stays where it is: a dirty tree sets the task aside, which loses nothing.
        if (kept) fs.rmSync(from, { recursive: true, force: true });
      } else if (git1(["restore", "--source=HEAD", "--staged", "--worktree", "--", p]).code !== 0) git1(["rm", "-q", "-f", "--", p]);
    }
    const names = paths.map(([p]) => p).sort();
    warn(`darkforge run: the ${o.step} session of task ${o.task ?? "-"} left ${names.join(", ")} in the working tree; moved to ${keptIn}\n`);
    save({ cleaned: [...run.cleaned, { task: o.task ?? null, step: o.step, paths: names, keptIn }] });
  };

  const session = async (o) => {
    const before = o.readOnly ? treeState() : null;
    let r;
    try {
      r = await runSession(root, { runId: run.id, ...o, onSpawn: (p) => save({ current: { ...(run.current ?? {}), sessionPid: p } }) });
    } finally {
      if (before) undoReadOnly(before, o);
    }
    if (run.current?.sessionPid !== undefined) save({ current: { ...run.current, sessionPid: null } });
    if (r.quota) save({ quota: { ...r.quota, at: now().toISOString() } });
    if (r.limitHit) throw new Halt(STOP.limit);
    if (r.authError) throw new Halt(STOP.auth);
    return r;
  };

  const oneLine = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

  /**
   * Park the branch, then write Q-NN on the base and commit it there at once, so the question is numbered
   * from the base (never twice) and survives whatever happens later in the run. The task is skipped.
   */
  function skipWithQuestion(id, reason, condition) {
    const parked = parkTask(root, id, { reason: "waiting on owner" });
    if (!parked.ok) throw new Error(parked.message);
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

  /**
   * Bring the base into a parked branch. memory-bank conflicts resolve to the base side, except decisions.md and
   * backlog.md, which keep both sides' lines. A conflict anywhere else aborts: code is never resolved silently.
   */
  function updateFromBase() {
    const m = git1(["merge", "--no-edit", base]);
    if (m.code === 0) return true;
    const conflicted = git1(["diff", "--name-only", "--diff-filter=U"]).stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    if (!conflicted.length || conflicted.some((p) => !p.startsWith("memory-bank/"))) {
      git1(["merge", "--abort"]);
      return false;
    }
    for (const p of conflicted) {
      const ours = git1(["show", `:2:${p}`]).stdout.split(/\r?\n/);
      const theirs = git1(["show", `:3:${p}`]).stdout.split(/\r?\n/);
      const union = /(decisions|backlog)\.md$/.test(p);
      let lines = theirs;
      if (union) {
        const seen = new Set(theirs);
        lines = [...theirs.filter((l, i) => !(i === theirs.length - 1 && l === "")), ...ours.filter((l) => l !== "" && !seen.has(l)), ""];
      }
      fs.writeFileSync(path.join(root, p), lines.join("\n"));
      git1(["add", "--", p]);
    }
    const c = git1(["commit", "--no-edit", "-q"]);
    if (c.code !== 0) {
      git1(["merge", "--abort"]);
      return false;
    }
    return true;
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

  async function doTask(id, from = null) {
    const pkg = pkgRel(root, id);
    const wasActive = readState(root).task === id;
    const b = beginTask(root, id, { noPush: localMode });
    if (!b.ok) {
      skipPlain(id, b.message.split("\n")[0]);
      return;
    }
    const branch = `task/${id}-${pkg.slug}`;
    // A parked branch: bring in what the base gained meanwhile (answers, merged tasks); base wins memory-bank conflicts.
    if (!wasActive && /resumed/.test(b.message)) {
      if (!updateFromBase()) {
        skipWithQuestion(id, `could not update the parked branch from ${base}: a conflict outside memory-bank/`, `the owner merges ${base} into ${branch} by hand`);
        return;
      }
    }
    const st = readState(root);
    const rev = st.reviewer;
    let impl = { ...st.implementer };
    if (from && run.current?.model) impl = { agent: run.current.agent ?? impl.agent, model: run.current.model };
    const models = new Set([impl.model]);
    const cur = (patch) => save({ current: { ...(run.current ?? {}), task: id, ...patch } });
    cur({ step: from ?? "implement", round: run.current?.round ?? 0, model: impl.model });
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
            skipWithQuestion(id, `${b2.detail} (${dec.what})`, "the owner answers this question");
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
        skipWithQuestion(id, what, b2.status === "question" ? "the owner answers this question" : "what is missing is provided");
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
        skipWithQuestion(id, `fix rounds exhausted: ${lines[0]}`, `the owner decides how to fix: ${lines[0]}`);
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
          skipWithQuestion(id, "the review timed out twice", "the owner checks why the reviewer cannot finish");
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
      status: git.autoMerge && git.prFlow && git.remote && !localMode ? "auto-merge pending" : "done",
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
    let f = finishTask(root, id, { title: pkg.title, noPush: localMode });
    // A failing gate gets fix rounds until it passes or the fix-round limit sets the task aside with a question.
    while (!f.ok && /next: fix round/.test(f.message)) {
      const gateLines = f.message.split(/\r?\n/).filter((l) => l.trim() && !/^next: fix round/.test(l) && !/^(tokens|memory|gate: already)/.test(l));
      const again = await fixRound(gateLines.slice(-20));
      if (!again) return;
      const ok = await reviewLoop(again);
      if (!ok) return;
      f = finishTask(root, id, { title: pkg.title, noPush: localMode });
    }
    if (!f.ok) {
      const last = f.message.split("\n").filter(Boolean).at(-1) ?? "finish refused";
      if (readState(root).task !== id) throw new Fatal(`finish refused after the merge started; fix by hand: ${last}`);
      skipWithQuestion(id, `finish refused: ${last}`, "the owner resolves what task finish names");
      return;
    }
    const marker = config.gate.successMarker;
    const result = /auto-merge enabled/.test(f.message) ? "auto-merge pending" : "merged";
    save({
      current: null,
      tasks: [
        ...run.tasks,
        {
          id,
          title: pkg.title,
          result,
          rounds: cRound(),
          fixes: run.current?.fixes ?? [],
          models: [...models],
          tokens: taskTokens(root, id).total,
          howToTry: builder.howToTry,
          decisions: builder.decisions,
          gate: f.message.includes(marker) || /gate: already passed/.test(f.message) ? marker : "",
          tests: row?.tests ?? "",
        },
      ],
    });
  }

  let reason;
  try {
    diskCheck();
    if (opts.packageOnly) {
      checkpoint();
      await processFollowUps();
      throw new Halt(STOP.followUp);
    }
    if (git.prFlow && git.remote && !allowPush) throw new Halt(STOP.push);
    // A gate that cannot fail proves nothing: stop before a session spends tokens on it.
    const noGate = gateNotConfigured(root, config);
    if (noGate) throw new Halt(`${STOP.gate}: ${noGate}`);
    if (carry) {
      const step = ["implement", "review", "finish"].includes(carry.step) || (carry.step === "decide" && carry.question) ? carry.step : "review";
      const before = run.tasks.length;
      await doTask(carry.task, step);
      if (opts.once && run.tasks.length > before) throw new Halt(STOP.onceDone);
    }
    for (;;) {
      checkpoint();
      await processFollowUps();
      const n = nextTask(root, { skipped: run.skipped.map((s) => s.task) });
      if (n.kind === "plan" || n.kind === "phase-review") throw new Halt(STOP.phaseDone);
      if (n.kind === "waiting-merge") {
        const merged = n.ids.filter((tid) => {
          const p = findPackage(root, tid);
          return !p.error && prMerged(`task/${tid}-${p.slug}`);
        });
        if (!merged.length || !onBase()) throw new Halt(STOP.waitingMerge);
        if (git.remote && !localMode) git1(["pull", "--ff-only", git.remote, git.baseBranch]);
        markDone(root, merged);
        commitOnBase(["memory-bank"], `docs: ${merged.join(", ")} merged`);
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
  "usage: darkforge run [--once] [--budget <tokens>] [--allow-push] [--no-restart]\n       darkforge run --package-only\n       darkforge run stop [--now]\n       darkforge run status\n";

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
    else if (args[i] === "--allow-push") o.allowPush = true;
    else if (args[i] === "--package-only") o.packageOnly = true;
    else if (args[i] === "--no-restart") supervised = false;
    else if (args[i] === "--budget" && /^\d+$/.test(args[i + 1] ?? "")) o.budget = Number(args[++i]);
    else {
      ctx.stderr(USAGE);
      return 1;
    }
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
