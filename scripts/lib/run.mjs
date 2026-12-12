// df run: the unattended run engine. Node orchestrates (branch, gate, merge, memory bank, ledger); models
// only implement, review, fix and decide, each in its own `claude -p` session (session.mjs).
// .darkforge/run.json is written only by the engine; the dashboard and `df run stop` drop request files.
import { quotaReading, writeAccountQuota } from "./accountquota.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { carryLocal, mergeMemory, updateResumed } from "./basesync.mjs";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { killPid, run as exec } from "./exec.mjs";
import { beginTask, findPackage, finishTask, taskTokens } from "./flow.mjs";
import { label, raiseEffort, raiseTier } from "./models.mjs";
import { parkTask, startTask } from "./task.mjs";
import { backToBranch, prLanding } from "./prland.mjs";
import { oneLine, openLimits, sessionLimits } from "./sessionlimits.mjs";
import { readRecords } from "./ledger.mjs";
import { limitWaits, refused } from "./limitwait.mjs";
import { nextTask, progressRows, prOpen, unknownDepsText } from "./next.mjs";
import { SPEC_PATH, approvalStatus } from "./project.mjs";
import { phaseSections } from "./phasereview.mjs";
import { projectStep } from "./projectnext.mjs";
import { NEVER, projectSteps } from "./projectrun.mjs";
import { approvedBlocking, parseBuilderReport, parseDecision, parseReviewReport, UNCLEAR } from "./report.mjs";
import {
  addAutoDecision, addQuestion, answerQuestion, appendBacklog, appendDecisions, ensureQuestions, openQuestions, recordTaskDone, restoreAnswer, setDecisionVerdict, setNext, withoutQuestionIds,
} from "./runmemory.mjs";
import { pruneRuns, runSession as realRunSession } from "./session.mjs";
import { appendRunEvent, gateEvent, handoffEvent } from "./runevents.mjs";
import { readState, writeState } from "./state.mjs";
import { DIRTY_PATHSPEC, gateNotConfigured, runGateAsync } from "./gate.mjs";
import { sweepTemp } from "./atomic.mjs";
import { HEARTBEAT_MS, isActive, localTime, pidAlive, readRun, restartPending, runLock, runView, writeRun } from "./runfile.mjs";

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
  projectBudget: "project budget reached",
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
  if (run.mode === "project") L.push(...phaseSections(root, run), "");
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
      const branches = c.branches?.length ? [`branches put back: ${c.branches.join(", ")}`] : [];
      L.push(`- ${c.task ?? "-"} ${c.step}: ${[...files, ...commits, ...branches].join("; ")}`);
    }
  }
  if (run.keptBranches?.length) L.push("", "## Branches kept for you", "", ...run.keptBranches.map((k) => `- ${k}`));
  if (run.waits?.length) L.push("", "## Waits for the usage limit", "", ...run.waits.map((w) => `- ${w.task ?? "-"} ${w.step}: ${localTime(w.at)}, until ${localTime(w.until)}`));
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
  // A run with a faked session runner (tests) leaves the owner's account-wide quota file alone.
  const saveAccountQuota = deps.saveAccountQuota ?? (deps.runSession ? () => {} : writeAccountQuota);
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
  const limited = openLimits(root, prev);
  if (!limited) backToBranch(root, config.git, prev?.current);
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
      // Waits for the usage limit: [{ task, step, at, until }]; waitUntil is set while the status is `waiting`.
      waits: keep("waits", []),
      // Branches kept because owner records on them could not reach the base: what the owner does, one line each.
      keptBranches: keep("keptBranches", []),
      waitUntil: null,
      questions: always("questions", []),
      answered: always("answered", []),
      answers: always("answers", {}),
      rejectNotes: always("rejectNotes", {}),
      followUps: always("followUps", []),
      lastD: always("lastD", 0),
      phases: always("phases", {}),
      // Security escalations, kept until the task has merged: task id -> { escalate, done (the commit its security review
      // approved), changed (the implementer worked after it), again (a later escalate line is in the backlog) }.
      security: always("security", {}),
      // The owner's verdicts on decisions whose row is not on the base yet: [{ id, verdict, note }].
      verdicts: always("verdicts", []),
      // PRs left to auto-merge: [{ id, branch, head }].
      pending: always("pending", []),
      // Owner's answers written on a branch, until the base has them: [{ q, row, branch }].
      replay: always("replay", []),
      // The session with limits that is open (sessionlimits.mjs). projectSpentStart, the ledger total at the first --all
      // start after the approval, is kept too, by every run.
      limited,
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
  /** Display events of the run log (handoffs, gates): a failure to write one never stops the run. */
  const emit = (make) => {
    try {
      appendRunEvent(root, run.id, make());
    } catch {
      // events are display data
    }
  };
  const unblockedSeen = new Set();
  const handoff = (from, to, kind, label, task) => emit(() => handoffEvent({ from, to, kind, label, task }));
  /** Record a decision the run made for a task or a phase (P2); returns its D id. */
  const autoDecision = (task, dec) => {
    const id = usedD(addAutoDecision(root, { task, ...dec }, now(), run.lastD));
    save({ autoDecisions: [...run.autoDecisions, { id, task, choice: dec.choice, state: "pending" }] });
    return id;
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
    const row = onBase() ? null : memoryLines("decisions.md").findLast((l) => l.includes(`| Answer to ${q}: `));
    if (row) save({ replay: [...run.replay, { q, row, branch: currentBranch() }] });
    commitOnBase(["memory-bank"], `docs: owner answer to ${q}`);
  }

  /** Answers written on a branch that was parked since: on the base they unblock what waits. A PR that waits brings its own. */
  const landAnswers = () => {
    if (!run.replay.length || !onBase()) return;
    const waits = (a) => run.pending.some((pr) => pr.branch === a.branch);
    const ready = run.replay.filter((a) => !waits(a));
    for (const a of ready) restoreAnswer(root, a);
    commitOnBase(["memory-bank"], `docs: owner answer to ${ready.map((a) => a.q).join(", ")}`);
    save({ replay: run.replay.filter(waits) });
  };

  const memoryLines = (name) => fs.readFileSync(path.join(root, "memory-bank", name), "utf8").split(/\r?\n/);

  function decisionSource(id) {
    const row = memoryLines("decisions.md").find((l) => l.startsWith(`| ${id} |`));
    if (!row) return null;
    const cells = row.split("|").map((c) => c.trim());
    return { text: cells[3] ?? "", task: cells[4] ?? "" };
  }

  function applyDecision({ id, verdict, note: why = "" }) {
    if (typeof id !== "string" || !["approve", "reject"].includes(verdict)) return;
    const src = decisionSource(id);
    const entry = run.autoDecisions.find((d) => d.id === id);
    const task = entry?.task ?? src?.task ?? null;
    const autoDecisions = run.autoDecisions.map((d) => (d.id === id ? { ...d, state: verdict === "approve" ? "confirmed" : "rejected" } : d));
    const patch = { autoDecisions, verdicts: run.verdicts.filter((v) => v.id !== id) };
    // The row is on a branch that is parked or whose PR waits: applyVerdicts does the rest once it is on the base.
    if (!src) {
      save({ ...patch, verdicts: [...patch.verdicts, { id, verdict, note: why }] });
      return;
    }
    try {
      setDecisionVerdict(root, id, verdict, why);
    } catch {
      // settled before
    }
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

  const applyVerdicts = () => {
    if (!run.verdicts.length || !onBase()) return;
    for (const v of run.verdicts) if (decisionSource(v.id)) applyDecision(v);
  };

  /** A rejection that came too late for a fix round of its task, which has merged: a follow-up, as for one after the merge. */
  const leftNotes = () => {
    const open = Object.keys(run.rejectNotes).filter((t) => run.rejectNotes[t].length && t !== run.current?.task);
    if (!open.length || !onBase()) return;
    const rows = progressRows(root);
    const merged = open.filter((t) => rows.get(t)?.status === "done");
    const followUps = merged.flatMap((task) =>
      run.rejectNotes[task].map((text) => {
        const [, id, why] = text.match(/^Owner rejected (\S+): ([^]*)$/);
        return { id, task, note: why, text: decisionSource(id)?.text ?? "" };
      }),
    );
    if (merged.length) save({ followUps: [...run.followUps, ...followUps], rejectNotes: { ...run.rejectNotes, ...Object.fromEntries(merged.map((t) => [t, []])) } });
  };

  const minFree = config.run.minFreeMb * 1024 * 1024;
  /** A full drive kills node without a word: stop while the reason can still be written. */
  const diskCheck = () => {
    const n = minFree > 0 ? free(root) : null;
    if (Number.isFinite(n) && n < minFree) {
      throw new Halt(`${STOP.disk}: ${Math.floor(n / (1024 * 1024))} MB free on the project's drive, ${config.run.minFreeMb} MB needed (run.minFreeMb)`);
    }
  };

  /** Handle what the owner asked for; a stop request throws Halt. */
  const ownerRequests = () => {
    for (const r of takeRequests(root)) {
      if (r.action === "stop") {
        // A stop written before this run started (e.g. after stop --now killed the engine) is stale.
        if (r._at >= startedMs - 1000) save({ status: "stopping" });
      }
      else if (r.action === "answer") applyAnswer(r);
      else if (r.action === "decision") applyDecision(r);
    }
    if (run.status === "stopping") throw new Halt(STOP.owner);
  };

  /** Between sessions: free space, requests, then budget. Throws Halt to stop. */
  const checkpoint = () => {
    diskCheck();
    ownerRequests();
    save({ spent: spent() });
    const projectBudget = opts.all ? config.run.projectBudgetTokens : 0;
    if (projectBudget > 0 && spentStart + run.spent - (run.projectSpentStart ?? spentStart) >= projectBudget) throw new Halt(STOP.projectBudget);
    if (budget > 0 && run.spent >= budget) throw new Halt(STOP.budget);
  };

  const { beginLimits, endLimits, recoverLimits } = sessionLimits({ root, git1, currentBranch, getRun: () => run, save, warn, Fatal, refuse: (m) => new Halt(m) });

  const startSession = async (o) => {
    const before = beginLimits(o);
    let r;
    try {
      r = await runSession(root, { runId: run.id, ...o, onSpawn: (p) => save({ current: { ...(run.current ?? {}), sessionPid: p } }) });
    } catch (e) {
      throw e?.code === "PROMPT_TOO_LONG" ? new Halt(e.message) : e;
    } finally {
      if (run.current?.sessionPid !== undefined) save({ current: { ...run.current, sessionPid: null } });
      if (before) endLimits(before, o);
    }
    if (r.quota) {
      // The last known state of each window: the event of a rejected session may lack them.
      const last = (k) => r.quota.windows?.[k] ?? run.quota?.windows?.[k] ?? null;
      save({ quota: { ...r.quota, windows: { fiveHour: last("fiveHour"), sevenDay: last("sevenDay") }, at: now().toISOString() } });
      saveAccountQuota(quotaReading(run.quota, path.basename(root)));
    }
    return r;
  };

  const repeatAfterLimit = limitWaits({
    getRun: () => run, save, now, sleep, warn, note, start: startSession, checkpoint, ownerRequests, needApproval: () => needApproval(),
    // With a step open nothing but a session commits here; between tasks the owner's requests do.
    checkout: () => `${currentBranch() || "a detached HEAD"}${onBase() ? "" : ` at ${git1(["rev-parse", "HEAD"]).stdout.trim()}`}`,
    changed: (was) => new Halt(`${STOP.limit}: the checkout changed while the run waited; it was on ${was}. Check it, then start darkforge run --all again`),
  });

  /**
   * One claude session. o.readOnly: it may change nothing; o.allow: only these paths (a prefix ends in "/"), and no commit.
   * A whole-project run waits for a usage limit to reset and starts the session again; fresh and lead: see limitwait.mjs.
   */
  const session = async ({ fresh, lead, ...o }) => {
    const waits = opts.all && config.run.waitOnLimit;
    let r = await startSession(o);
    if (waits) r = await repeatAfterLimit(r, o, { fresh, lead });
    if (waits ? refused(r) : r.limitHit) throw new Halt(STOP.limit);
    if (r.authError) throw new Halt(STOP.auth);
    return r;
  };

  // ---------- the base branch, and PRs that merge later ----------

  const shared = !!git.remote && !localMode;
  const forgetSecurity = (ids) => save({ security: Object.fromEntries(Object.entries(run.security).filter(([id]) => !ids.includes(id))) });
  const { toBase, land, otherPending, settlePending, settleBase, leaveTaskBranch, settleRows } = prLanding({
    root, git, shared, git1, currentBranch, commitOnBase, prMerged, getRun: () => run, save, forgetSecurity, onMerged: (ids) => ids.forEach(unblocked), fail: (message) => new Halt(`${STOP.base}: ${message}`),
  });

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
    landAnswers();
  };

  /**
   * Park the open branch, then write Q-NN on the base and commit it there at once, so the question is numbered
   * from the base (never twice) and survives whatever happens later in the run. `id`, a task or a phase (P2), is skipped.
   * `max`: the length of the reason and of the condition.
   */
  function askOwner(id, reason, condition, max = 200) {
    parkActive("waiting on owner", (m) => new Error(m));
    const [asked, until] = [reason, condition].map((s) => oneLine(withoutQuestionIds(s), max));
    const q = addQuestion(root, { text: asked, blocks: id, condition: until }, now());
    setNext(root, [...run.skipped.map((x) => x.task), id]);
    commitOnBase(["memory-bank"], `docs: ${q} waiting on owner (task ${id})`);
    const text = `${asked}; continue when: ${until}`;
    save({
      questions: [...run.questions, { id: q, text, blocks: id }],
      skipped: [...run.skipped, { task: id, reason: oneLine(reason), q }],
      current: null,
    });
  }

  const skipPlain = (task, reason) => save({ skipped: [...run.skipped, { task, reason: oneLine(reason), q: null }], current: null });

  const planOfTask = (id) => phasePlans(root).find((p) => id === `P${p.n}` || p.tasks.some((t) => t.id === id));
  /** A review of the phase is set aside with fix tasks on its branch: a follow-up written now would take their numbers. */
  const heldUp = (f) => {
    const review = run.phases[planOfTask(f.task)?.n]?.review;
    return review?.step === "fix" && !progressRows(root).has(review.task);
  };

  async function processFollowUps() {
    landAnswers();
    applyVerdicts();
    leftNotes();
    while (onBase()) {
      if (run.followUps.every(heldUp)) break;
      checkpoint();
      const at = run.followUps.findIndex((x) => !heldUp(x));
      const f = run.followUps[at];
      const plan = planOfTask(f.task) ?? phasePlans(root).at(-1);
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
        // A whole-project run limits it to what it writes: the package and the row in the plan.
        ...(opts.all ? { allow: ["docs/tasks/", "docs/plans/"] } : {}),
        prompt:
          `Write docs/tasks/${nextId}-<short-slug>.md: a follow-up task that changes decision ${f.id} ("${oneLine(f.text)}") of task ${f.task} as the owner asked: ${oneLine(f.note) || "(no note)"}. ` +
          `Add a row for task ${nextId} to the tasks table of ${plan?.file ?? "the current phase plan"} with Depends ${f.task}. Write only those two files; do not commit.`,
      });
      save({ followUps: run.followUps.filter((_, i) => i !== at) });
      commitOnBase(["docs/tasks", "docs/plans"], `docs: follow-up package for ${f.id}`);
    }
  }

  /** run.phases with what the review of its phase is told about a merged task; it outlives this run. */
  const phaseNotes = ({ id, rounds }, c) => {
    const n = opts.all ? planOfTask(id)?.n : undefined;
    if (n === undefined) return run.phases;
    const ended = c?.security !== "done" ? "did not run" : c.changed ? "approved; code changed after it" : "approved";
    const escalate = c?.escalate ? `${c.escalate} (security review: ${ended})` : "";
    return { ...run.phases, [n]: { ...run.phases[n], tasks: { ...run.phases[n]?.tasks, [id]: { rounds, escalate } } } };
  };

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
    // A resumed task goes on with what it had raised to; a run.json from before effort keeps the routed effort.
    if (from && run.current?.model) impl = { agent: run.current.agent ?? impl.agent, model: run.current.model, effort: run.current.effort ?? impl.effort };
    const models = new Set([label(impl)]);
    const cur = (patch) => save({ current: { ...(run.current ?? {}), task: id, ...patch } });
    cur({ step: from ?? "implement", round: run.current?.round ?? 0, model: impl.model, effort: impl.effort ?? null, ...(phase ? { phase } : {}) });
    const cRound = () => run.current?.round ?? 0;
    const keepSecurity = (patch) => save({ security: { ...run.security, [id]: { ...run.security[id], ...patch } } });
    const was = from ? null : run.security[id];
    if (was) {
      // `done` counts only on the branch that was reviewed: not on one started anew, nor once that commit has merged (a reverted task).
      const inside = (ref) => git1(["merge-base", "--is-ancestor", was.done, ref]).code === 0;
      const done = !!was.done && inside("HEAD") && !inside(base);
      cur({ escalate: was.escalate, security: done ? "done" : null, changed: done && !!was.changed });
    }
    /**
     * Before the implementer works, unless it fixes what the security review found. current.security "open" (the general
     * review has approved) no longer holds then; after "done" the code is no longer the approved one.
     */
    const working = () => {
      if (run.current?.security === "open") cur({ security: null });
      // With the security-reviewer as the task's own reviewer, it re-checks every change.
      else if (run.current?.security === "done" && rev.agent !== security.agent) {
        cur({ changed: true });
        keepSecurity({ changed: true });
      }
    };

    const general = { ...rev, key: "reviewerSession", prompt: `Review branch ${branch} against ${pkg.rel}. Base ref: ${base}.` };
    // model-routing § Security escalation. allow: []: whatever the session changes or commits is undone.
    const security = {
      agent: "security-reviewer",
      model: config.routing.high.reviewer.model,
      effort: config.routing.high.reviewer.effort,
      key: "securitySession",
      limits: { allow: [] },
      prompt: `Security-only review of branch ${branch} against ${pkg.rel}. Base ref: ${base}. The general review is done: apply only your Security additions.`,
    };

    /**
     * Node runs the gate on the implementer's work before any review, once per round; reviewers no longer run it.
     * Not recorded in gate.json: task finish runs its own gate on the merge commit. Async, with the session timeout, so
     * the heartbeat and the owner's requests go on during a slow gate. The note travels in run.current with the commit
     * it was made on, so a review continued after a stop still has it, and never for code the gate has not seen.
     */
    const passMarker = config.gate.successMarker.trim();
    const headNow = () => git1(["rev-parse", "HEAD"]).stdout.trim();
    const nodeGate = async () => {
      cur({ gateNote: null, gateHead: null });
      const sha7 = () => headNow().slice(0, 7);
      emit(() => handoffEvent({ from: "implementer", to: "gate", kind: "code", label: `commit ${sha7()}`, task: id }));
      emit(() => gateEvent({ task: id, state: "start", head: sha7() }));
      const g = await runGateAsync(root, { record: false, timeoutMs: config.run.sessionTimeoutMinutes * 60_000 });
      if (!g.ok) {
        emit(() => gateEvent({ task: id, state: "fail", head: sha7() }));
        handoff("gate", "implementer", "fix", "gate failed", id);
        return { ok: false, lines: g.output.split(/\r?\n/).filter((l) => l.trim()).slice(-20) };
      }
      const head = headNow();
      emit(() => gateEvent({ task: id, state: "pass", head: head.slice(0, 7) }));
      handoff("gate", "reviewer", "gate", "PASS", id);
      const note = `The gate passed on ${head.slice(0, 7)}: ${passMarker}.`;
      cur({ gateNote: note, gateHead: head });
      return { ok: true, note };
    };
    const gateNote = () => (run.current?.gateNote && run.current.gateHead === headNow() ? run.current.gateNote : "");
    /** A whole review's prompt: the dispatch, then the gate result it must not repeat. */
    const fullPrompt = (by) => (gateNote() ? `${by.prompt} ${gateNote()} Do not run it again.` : by.prompt);

    /** Turn a builder report into DONE, deciding questions when allowed; null when the task was skipped. */
    async function settle(r) {
      let b2 = parseBuilderReport(r.reportText);
      if (r.timedOut) b2 = { ...b2, status: "blocked", detail: "timeout" };
      for (let decisions = 0; b2.status !== "done"; decisions++) {
        if (b2.status === "question" && config.run.autonomy === "decide-safe" && decisions < 2) {
          cur({ step: "decide", question: b2.detail });
          checkpoint();
          handoff("implementer", "decider", "chief", "question", id);
          const d = await session({
            task: id,
            step: "decide",
            phase: "orchestrator",
            role: "decider",
            // A project with a spec: what its owner keeps for themselves is never decided here.
            systemText: fs.existsSync(path.join(root, SPEC_PATH)) ? `${DECIDER}
${NEVER}` : DECIDER,
            model: rev.model,
            readOnly: true,
            prompt: `Task ${id}, package ${pkg.rel}, branch ${branch}. The implementer asks: ${b2.detail}\nAnswer with DECIDED: ... (with Reason:, Alternatives:, Assumptions:) or NEEDS OWNER: ...`,
          });
          const dec = parseDecision(d.reportText);
          if (dec.kind !== "decided") {
            askOwner(id, `${b2.detail} (${dec.what})`, "the owner answers this question");
            handoff("decider", "owner", "owner", run.skipped.at(-1)?.q ?? "question", id);
            return null;
          }
          const dId = autoDecision(id, dec);
          handoff("decider", "implementer", "chief", `decided ${dId}`, id);
          checkpoint();
          cur({ step: "implement" });
          const again = await session({
            task: id,
            step: "implement",
            phase: "implement",
            role: impl.agent,
            agent: impl.agent,
            model: impl.model,
            effort: impl.effort,
            resume: run.current?.implementerSession ?? undefined,
            prompt: `Owner policy decision ${dId}: ${dec.choice}. Continue.`,
            fresh: `Owner policy decision ${dId}: ${dec.choice}. Continue ${pkg.rel} on branch ${branch}.`,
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

    /** One session of a reviewer. `failed`: its report does not count. */
    async function reviewSession(by, prompt, resume = null) {
      checkpoint();
      const cleaned = run.cleaned.length;
      const r = await session({
        task: id, step: "review", phase: "review", role: by.agent, agent: by.agent, model: by.model, effort: by.effort, readOnly: true, ...by.limits, resume: resume ?? undefined, prompt, fresh: fullPrompt(by),
      });
      cur({ [by.key]: r.sessionId ?? run.current?.[by.key] });
      return { ...r, failed: r.timedOut || (by === security && (r.code !== 0 || changedCode(run.cleaned.slice(cleaned)))) };
    }

    /** A session that committed or changed tracked files judged code that is undone now. A stray new file (a gate log) is no matter. */
    function changedCode(undone) {
      if (!undone.length) return false;
      const tracked = new Set(git1(["ls-files", "-z"]).stdout.split("\0"));
      return undone.some((c) => c.commits.length || c.paths.some((p) => tracked.has(p)));
    }

    async function review(by = general, resume = null, prompt = fullPrompt(by)) {
      // The step first: a stop at this checkpoint (budget, owner, full drive) must continue with the review, not implement again.
      cur({ step: "review" });
      models.add(label(by));
      let r = await reviewSession(by, prompt, resume);
      if (r.failed && (!resume || by === security)) {
        r = await reviewSession(by, by === security ? fullPrompt(by) : prompt);
        if (r.failed) return { approved: false, blocking: [], shouldFix: [], gateLine: "", timedOut: true };
      }
      return verdict(r, by);
    }

    /**
     * The parsed report of a review session. APPROVED above a blocking defect line: the reviewer restates its
     * verdict once in the same session; a report that still contradicts itself counts as changes required.
     */
    async function verdict(r, by) {
      const rv = parsed(r, by);
      if (!rv.conflict || !r.sessionId) return rv;
      const again = await reviewSession(
        by,
        `Your report starts with APPROVED but lists blocking defects:\n${rv.blocking.join("\n")}\nOnly blocking defects stop the merge. Report again in the same format: CHANGES REQUIRED if any of them is blocking, or APPROVED with each of them marked should-fix. Do not review again.`,
        r.sessionId,
      );
      return again.failed ? rv : parsed(again, by);
    }

    function parsed(r, by) {
      const rv = parseReviewReport(r.reportText);
      // Kept with the task: a re-review after a fix round does not repeat it.
      if (rv.escalate && !run.current?.escalate) {
        cur({ escalate: oneLine(rv.escalate) });
        keepSecurity({ escalate: oneLine(rv.escalate) });
      } else if (rv.escalate && run.current.changed && !run.security[id]?.again) {
        // Once per task: the owner decides about the code that came after the security review.
        appendBacklog(root, [`security review suggested by the reviewer, for code changed after the first one: ${oneLine(rv.escalate)} (task ${id})`]);
        keepSecurity({ again: true });
      }
      if (by !== security) return rv;
      // A re-check does not repeat the should-fix lines either. A session without a clear report is not resumed: the next one reviews everything.
      cur({ securityShouldFix: [...new Set([...(run.current?.securityShouldFix ?? []), ...rv.shouldFix])], ...(UNCLEAR.includes(rv.blocking[0]) ? { securitySession: null } : {}) });
      const loose = rv.approved ? approvedBlocking(r.reportText, config.gate.successMarker).loose : [];
      return loose.length ? { ...rv, approved: false, conflict: true, blocking: loose } : rv;
    }

    /**
     * One fix round with these lines, then Node's gate, then a re-review by the same reviewer. `notes`, those of the
     * owner's rejections, count as handled once the fix is done. `carry`, after a round whose gate failed: the review
     * defects still to re-check and the commit they date from. Returns the review, or null when the task was skipped.
     */
    async function fixRound(lines, by = general, notes = [], carry = null) {
      const round = cRound() + 1;
      if (round > config.escalation.askOwnerAfterFixRounds) {
        askOwner(id, `fix rounds exhausted: ${lines[0]}`, `the owner decides how to fix: ${lines[0]}`);
        return null;
      }
      checkpoint();
      if (by === general) working();
      cur({ step: "fix", round });
      const prevHead = git1(["rev-parse", "HEAD"]).stdout.trim();
      const raise = config.escalation.raiseAfterFixRounds;
      let resume = run.current?.implementerSession ?? null;
      let raisedNow = false;
      /** One model tier up, in a fresh session (a running session cannot change model); nothing when no tier is left. */
      const raiseModel = () => {
        cur({ raised: true });
        const up = raiseTier(impl.model, config);
        if (up === impl.model) return;
        impl = { ...impl, model: up };
        resume = null;
        raisedNow = "model";
      };
      // model-routing § Escalate: the effort first, in the same session, then the model, then the specialist.
      if (round > raise && !run.current?.raisedEffort && !run.current?.raised) {
        const up = raiseEffort(impl.effort);
        if (up) {
          impl = { ...impl, effort: up };
          raisedNow = "effort";
          cur({ raisedEffort: true });
        } else raiseModel();
      } else if (round > raise + 1 && !run.current?.raised) {
        raiseModel();
      } else if (round > raise + 2 && impl.agent !== "specialist" && !run.current?.specialist) {
        impl = { ...impl, agent: "specialist" };
        resume = null;
        cur({ specialist: true });
      }
      models.add(label(impl));
      // Why each round happened and who fixed it, for the dashboard and the merged task's record.
      const fixes = [...(run.current?.fixes ?? []), { round, why: oneLine(lines[0] ?? ""), model: impl.model, effort: impl.effort ?? null, raised: raisedNow }];
      cur({ model: impl.model, effort: impl.effort ?? null, agent: impl.agent, fixes });
      const order = `Fix these blocking defects:\n${lines.join("\n")}`;
      const fresh = `${order}\nPackage: ${pkg.rel} on branch ${branch}.`;
      const r = await session({ task: id, step: "fix", phase: "fix", role: impl.agent, agent: impl.agent, model: impl.model, effort: impl.effort, resume: resume ?? undefined, prompt: resume ? order : fresh, fresh });
      cur({ implementerSession: r.sessionId ?? run.current?.implementerSession, model: impl.model, effort: impl.effort ?? null });
      if (!(await settle(r))) return null;
      if (notes.length) save({ rejectNotes: { ...run.rejectNotes, [id]: run.rejectNotes[id].filter((n) => !notes.includes(n)) } });
      const since = carry?.since ?? prevHead;
      const defects = carry ? carry.defects : lines;
      const g = await nodeGate();
      if (!g.ok) return fixRound(g.lines, by, [], { since, defects });
      const last = run.current?.[by.key] ?? null;
      if (!last || !defects.length) return review(by, last);
      return review(by, last, `Re-check only these defects and the commits after ${since}. ${g.note}\n${defects.join("\n")}`);
    }

    /** The first review of the implementer's work, once Node's gate passed; a failing gate is a fix round instead. */
    async function firstReview() {
      const g = await nodeGate();
      return g.ok ? review() : fixRound(g.lines, general, [], { since: null, defects: [] });
    }

    /** Review until approved (and no owner rejection pending: those are for the general reviewer). Null when the task was skipped. */
    async function reviewLoop(first, by = general) {
      let rv = first;
      for (;;) {
        if (rv.timedOut) {
          askOwner(id, by === security ? "the security review timed out, failed or changed the code twice" : "the review timed out twice", "the owner checks why the reviewer cannot finish");
          return null;
        }
        checkpoint();
        const notes = by === general ? run.rejectNotes[id] ?? [] : [];
        if (rv.approved && !notes.length) {
          handoff(by === security ? "security-reviewer" : "reviewer", `task:${id}`, "code", "approved", id);
          return rv;
        }
        if (!rv.approved) handoff(by === security ? "security-reviewer" : "reviewer", "implementer", "fix", `${rv.blocking.length} findings`, id);
        rv = await fixRound([...(rv.approved ? [] : rv.blocking), ...notes], by, notes);
        if (!rv) return null;
      }
    }

    /** reviewLoop, then once per task the security review a reviewer asked for. Returns the general review, or null when the task was skipped. */
    async function approval(rv) {
      let seen = null; // the commit the security session has approved
      for (;;) {
        rv = await reviewLoop(rv);
        if (!rv || !run.current?.escalate || run.current.security === "done") return rv;
        if (rev.agent === security.agent) {
          cur({ security: "done" });
          return rv;
        }
        cur({ security: "open", shouldFix: rv.shouldFix });
        handoff("reviewer", "security-reviewer", "code", "security review", id);
        const resume = seen ? run.current.securitySession ?? null : null;
        const first = resume ? await review(security, resume, `Re-check only the commits after ${seen}, a change the owner asked for. ${gateNote()}`) : await review(security);
        if (!(await reviewLoop(first, security))) return null;
        seen = git1(["rev-parse", "HEAD"]).stdout.trim();
        // A decision the owner rejected meanwhile belongs to this pass: its fix is a fix round, then both reviewers check it.
        if (run.rejectNotes[id]?.length) continue;
        appendBacklog(root, run.current.securityShouldFix.map((l) => `${l} (task ${id})`));
        keepSecurity({ done: seen, changed: false, again: false });
        cur({ security: "done", changed: false });
        return rv;
      }
    }

    let builder = run.current?.builder ?? { status: "done", decisions: [], howToTry: "" };
    if (!from || from === "implement") {
      checkpoint();
      working();
      cur({ step: "implement" });
      const answer = run.answers[id];
      const prompt = answer
        ? `Owner answer to ${answer}. The branch already has your earlier commits; continue from them. Package: ${pkg.rel} on branch ${branch}.`
        : `Implement ${pkg.rel} on branch ${branch}.`;
      const r = await session({ task: id, step: "implement", phase: "implement", role: impl.agent, agent: impl.agent, model: impl.model, effort: impl.effort, prompt });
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
      // Stopped during the security review: the general one is not repeated.
      // A review continued after a stop goes on with the gate result it had; new work is gated first.
      const reviewNow = () => (from === "review" && gateNote() ? review() : firstReview());
      const first = run.current.security === "open" ? { approved: true, blocking: [], shouldFix: run.current.shouldFix ?? [] } : await reviewNow();
      // Null: a failing gate's fix rounds set the task aside.
      if (!first) return;
      rv = await approval(first);
      if (!rv) return;
    }

    checkpoint();
    cur({ step: "finish", ...(rv ? { shouldFix: rv.shouldFix } : {}) });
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
    usedD(appendDecisions(root, id, builder.decisions.map(withoutQuestionIds), now(), run.lastD));
    appendBacklog(root, (run.current.shouldFix ?? []).map((l) => `${l} (task ${id})`));
    cur({ recorded: true });
    handoff("implementer", "memory", "chief", "memory", id);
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
      const ok = await approval(again);
      if (!ok) return;
      f = await finishAndWait(id, pkg.title, branch, entry);
    }
    if (!f.ok) {
      const last = f.message.split("\n").filter(Boolean).at(-1) ?? "finish refused";
      if (readState(root).task !== id) throw new Fatal(`finish refused after the merge started; fix by hand: ${last}`);
      // The merge itself failed, on the base.
      if (currentBranch() === git.baseBranch) {
        git1(["merge", "--abort"]);
        git1(["switch", branch]);
      }
      askOwner(id, `finish refused: ${last}`, "the owner resolves what task finish names");
      return;
    }
    const merged = entry(f);
    // A PR that waits is not on the base yet: land() forgets the entry.
    if (!f.pending) forgetSecurity([id]);
    save({ current: null, tasks: [...run.tasks, merged], phases: phaseNotes(merged, run.current), pending: f.pending ? [...otherPending(f.pending), f.pending] : run.pending });
    // Also when gh merged at once: it then has deleted the branch and switched to the base itself.
    if (f.pending) settleBase();
    else unblocked(id);
    leftNotes();
  }

  /** A merged task hands over to each task of its phase plan that it was the last open dependency of. */
  function unblocked(id) {
    // Once per task: the merge is confirmed in several places (finish, a PR that landed later, a resumed wait).
    if (unblockedSeen.has(id)) return;
    unblockedSeen.add(id);
    try {
      const done = new Set([id, ...run.tasks.filter((x) => x.result === "merged").map((x) => x.id)]);
      const rows = progressRows(root);
      const isDone = (x) => done.has(x) || rows.get(x)?.status === "done";
      const plan = planOfTask(id);
      for (const t of plan?.tasks ?? []) {
        if (t.id !== id && t.deps.includes(id) && !isDone(t.id) && t.deps.every(isDone)) handoff(`task:${id}`, `task:${t.id}`, "handoff", "merged", id);
      }
    } catch {
      // events are display data
    }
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
    if (!Number.isFinite(run.projectSpentStart)) save({ projectSpentStart: ledgerTotal(root) });
    const steps = (deps.projectSteps ?? projectSteps)({
      root, config, getRun: () => run, save, session, checkpoint, needApproval, openBranch, finishAndWait, askOwner, autoDecision, decider: DECIDER, note, now, git1, base, localMode, handoff,
    });
    if (carry) await doTask(carry.task, taskStep(carry));
    else if (open?.kind === "merge") {
      parkLeft();
      const merged = await waitForPr({ id: open.task, branch: open.branch, head: open.head }, { again: true });
      if (merged) forgetSecurity([open.task]);
      const entry = merged ? open.entry : null;
      save({ current: null, ...(entry ? { tasks: [...run.tasks, entry], phases: phaseNotes(entry, open) } : {}) });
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
      steps.reviewsLanded?.();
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
    recoverLimits();
    if (open && !opts.all && !opts.packageOnly) throw new Halt(STOP.openStep);
    leaveTaskBranch(prev?.current);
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
        // Without a row on the base only the PR itself can tell (settlePending above).
        const rows = progressRows(root);
        if (!onBase() || !settleRows(n.ids.filter((x) => rows.has(x)))) throw new Halt(STOP.waitingMerge);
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
  if (!run.limited && onBase() && run.questions.length) {
    ensureQuestions(root, run.questions, run.answered);
    commitOnBase(["memory-bank"], `docs: open questions from run ${run.id}`);
  }
  run = { ...run, status: DONE_REASONS.has(reason) ? "done" : "stopped", reason, endedAt: now().toISOString(), spent: spent() };
  persist(now(), true);
  let summaryFile = null;
  try {
    summaryFile = writeSummary(root, run);
    // The snapshot of a session that is still to be undone is in an older run's files.
    if (!run.limited) pruneRuns(root, 20);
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
 * run.json saying `crashed`, or still active under the dead engine's pid) start it again after a backoff,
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
  const kill = deps.kill ?? killPid;
  const alive = deps.alive ?? pidAlive;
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
    const died = !!r && r.pid === pid && isActive(r) && !pidAlive(pid);
    if (!r || r.pid !== pid || !(r.status === "crashed" || died)) return code;
    // The dead engine's claude session may go on and write.
    const { current } = r;
    if (Number.isInteger(current?.sessionPid)) {
      if (alive(current.sessionPid)) kill(current.sessionPid);
      mark({ current: { ...current, sessionPid: null } });
    }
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
    const lines = [`run ${r.id}: ${r.status}${r.status === "waiting" ? ` until ${localTime(r.waitUntil)}` : ""}${r.reason ? ` (${r.reason})` : ""}`];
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
      const r = readRun(root);
      if (r?.pid === process.pid) {
        if (Number.isInteger(r.current?.sessionPid)) killPid(r.current.sessionPid);
        writeRun(root, { current: r.current ? { ...r.current, sessionPid: null } : null, status: "crashed", reason: `error: ${e?.message ?? e}`, endedAt: new Date().toISOString() }, new Date(), { fallback: true });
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
