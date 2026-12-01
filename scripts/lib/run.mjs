// df run: the unattended run engine. Node orchestrates (branch, gate, merge, memory bank, ledger); models
// only implement, review, fix and decide, each in its own `claude -p` session (session.mjs).
// .darkforge/run.json is written only by the engine; the dashboard and `df run stop` drop request files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { killPid, run as exec } from "./exec.mjs";
import { beginTask, findPackage, finishTask, taskTokens } from "./flow.mjs";
import { raiseTier } from "./models.mjs";
import { parkTask } from "./task.mjs";
import { readRecords } from "./ledger.mjs";
import { nextTask } from "./next.mjs";
import { parseBuilderReport, parseDecision, parseReviewReport } from "./report.mjs";
import {
  addAutoDecision, addQuestion, answerQuestion, appendBacklog, appendDecisions, ensureQuestions, openQuestions, markDone, recordTaskDone, setDecisionVerdict, setNext,
} from "./runmemory.mjs";
import { pruneRuns, runSession as realRunSession } from "./session.mjs";
import { readState } from "./state.mjs";
import { phasePlans } from "./dashboard.mjs";

const dfDir = (root) => path.join(root, ".darkforge");
const runFile = (root) => path.join(dfDir(root), "run.json");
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
};
const DONE_REASONS = new Set([STOP.phaseDone, STOP.onceDone, STOP.followUp]);

// ---------- run.json ----------

export function readRun(root) {
  try {
    const v = JSON.parse(fs.readFileSync(runFile(root), "utf8"));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/** Shallow-merge `patch` into run.json and write it atomically, with a fresh heartbeat. */
export function writeRun(root, patch, now = new Date()) {
  const next = { ...(readRun(root) ?? {}), ...patch, heartbeat: now.toISOString() };
  fs.mkdirSync(dfDir(root), { recursive: true });
  const tmp = `${runFile(root)}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + "\n");
  fs.renameSync(tmp, runFile(root));
  return next;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** The engine refreshes run.json at least this often while it runs (a timer, also during long sessions). */
export const HEARTBEAT_MS = 60_000;
const HEARTBEAT_STALE_MS = 5 * HEARTBEAT_MS;

/**
 * held: a live engine owns the run (its pid exists and its heartbeat is fresh, so a reused pid after a crash
 * or reboot is not mistaken for it); stale: run.json says running but its engine is gone.
 */
export function runLock(root, now = Date.now()) {
  const r = readRun(root);
  const active = !!r && (r.status === "running" || r.status === "stopping");
  if (!active) return { held: false, pid: null, stale: false };
  const beat = Date.parse(r.heartbeat ?? "");
  const alive = pidAlive(r.pid) && Number.isFinite(beat) && now - beat < HEARTBEAT_STALE_MS;
  return { held: alive, pid: r.pid ?? null, stale: !alive };
}

/**
 * Stop a run from outside or from a signal: kill the current claude session's process tree, then mark the
 * run stopped. deps.kill(pid) defaults to killPid.
 */
export function abortRun(root, deps = {}) {
  const kill = deps.kill ?? killPid;
  const r = readRun(root);
  const sp = r?.current?.sessionPid;
  if (Number.isInteger(sp)) kill(sp);
  writeRun(root, { status: "stopped", reason: STOP.owner, endedAt: new Date().toISOString() });
}

/** Keep run files out of git even in projects initialised before 0.7.0 (local .git/info/exclude, never committed). */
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
  const want = [".darkforge/run.json", ".darkforge/runs/", ".darkforge/run-requests/"].filter((l) => !text.split(/\r?\n/).includes(l));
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
 * Run tasks until a stop condition. opts: { once, budget, allowPush }. deps: { runSession, notify, now, pid }.
 * Returns { status, reason, summaryFile }.
 */
export async function runEngine(root, opts = {}, deps = {}) {
  const runSession = deps.runSession ?? realRunSession;
  const note = deps.notify ?? notify;
  const now = deps.now ?? (() => new Date());
  const pid = deps.pid ?? process.pid;
  const kill = deps.kill ?? killPid;
  const alive = deps.alive ?? pidAlive;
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
  const sameRun = lock.stale && prev;
  // A crashed engine's claude session may still be running and writing: stop it before anything else.
  if (lock.stale && Number.isInteger(prev?.current?.sessionPid) && alive(prev.current.sessionPid)) kill(prev.current.sessionPid);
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

  let run = writeRun(
    root,
    {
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
      questions: always("questions", []),
      answered: always("answered", []),
      answers: always("answers", {}),
      rejectNotes: always("rejectNotes", {}),
      followUps: always("followUps", []),
      lastD: always("lastD", 0),
    },
    now(),
  );
  const save = (patch) => (run = writeRun(root, patch, now()));
  const beat = setInterval(() => {
    try {
      writeRun(root, {});
    } catch {
      // next beat
    }
  }, HEARTBEAT_MS);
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

  /** Between sessions: requests, then budget. Throws Halt to stop. */
  const checkpoint = () => {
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

  const session = async (o) => {
    const r = await runSession(root, { runId: run.id, ...o, onSpawn: (p) => save({ current: { ...(run.current ?? {}), sessionPid: p } }) });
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
      checkpoint();
      cur({ step: "review" });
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
        return parseReviewReport(again.reportText);
      }
      return parseReviewReport(r.reportText);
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
      if (round > raise && !run.current?.raised) {
        impl = { ...impl, model: raiseTier(impl.model, config) };
        resume = null;
        cur({ raised: true });
      } else if (round > raise + 1 && impl.agent !== "specialist" && !run.current?.specialist) {
        impl = { agent: "specialist", model: impl.model };
        resume = null;
        cur({ specialist: true });
      }
      models.add(impl.model);
      cur({ model: impl.model, agent: impl.agent });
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
      if (readState(root).task !== id) throw new Error(`finish refused after the merge started; fix by hand: ${last}`);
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
    if (opts.packageOnly) {
      checkpoint();
      await processFollowUps();
      throw new Halt(STOP.followUp);
    }
    if (git.prFlow && git.remote && !allowPush) throw new Halt(STOP.push);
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
      if (n.kind === "none") throw new Halt(STOP.nothing);
      const before = run.tasks.length;
      await doTask(n.id);
      if (opts.once && run.tasks.length > before) throw new Halt(STOP.onceDone);
    }
  } catch (e) {
    if (!(e instanceof Halt)) {
      clearInterval(beat);
      save({ status: "stopped", reason: `error: ${e.message}`, endedAt: now().toISOString() });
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
  save({ status: DONE_REASONS.has(reason) ? "done" : "stopped", reason, endedAt: now().toISOString(), spent: spent() });
  const summaryFile = writeSummary(root, run);
  pruneRuns(root, 20);
  note(`darkforge run ${run.status}`, `${reason}; tasks merged: ${run.tasks.length}; skipped: ${run.skipped.length}`);
  return { status: run.status, reason, summaryFile };
}

// ---------- CLI ----------

const USAGE = "usage: darkforge run [--once] [--budget <tokens>] [--allow-push]\n       darkforge run --package-only\n       darkforge run stop [--now]\n       darkforge run status\n";

export async function runCommand(args, ctx) {
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("error: no .darkforge/config.json found; run /darkforge:init\n");
    return 1;
  }
  const [sub, ...rest] = args;
  if (sub === "status" && rest.length === 0) {
    const r = readRun(root);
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
    const lock = runLock(root);
    if (!lock.held) {
      ctx.stdout("no run is active\n");
      return 0;
    }
    if (rest[0] === "--now") {
      killPid(lock.pid);
      abortRun(root);
      ctx.stdout("run stopped\n");
      return 0;
    }
    writeRequest(root, "stop");
    ctx.stdout("stop requested\n");
    return 0;
  }
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") o.once = true;
    else if (args[i] === "--allow-push") o.allowPush = true;
    else if (args[i] === "--package-only") o.packageOnly = true;
    else if (args[i] === "--budget" && /^\d+$/.test(args[i + 1] ?? "")) o.budget = Number(args[++i]);
    else {
      ctx.stderr(USAGE);
      return 1;
    }
  }
  // Ctrl+C, a closed terminal or a kill: on macOS/Linux the claude session is in its own process group and
  // would not get the signal, so stop it here before exiting.
  const onSignal = (sig) => {
    try {
      if (runLock(root).pid === process.pid) abortRun(root);
    } finally {
      process.exit(sig === "SIGINT" ? 130 : 143);
    }
  };
  const sigs = ["SIGINT", "SIGTERM", "SIGHUP"];
  for (const sig of sigs) process.on(sig, onSignal);
  let r;
  try {
    r = await runEngine(root, o);
  } finally {
    for (const sig of sigs) process.off(sig, onSignal);
  }
  ctx.stdout(`run ${r.status}: ${r.reason}\nsummary: ${r.summaryFile}\n`);
  return DONE_REASONS.has(r.reason) ? 0 : 2;
}
