// df run: the unattended run engine. Node orchestrates (branch, gate, merge, memory bank, ledger); models
// only implement, review, fix and decide, each in its own `claude -p` session (session.mjs).
// .darkforge/run.json is written only by the engine; the dashboard and `df run stop` drop request files.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { killPid, run as exec } from "./exec.mjs";
import { beginTask, findPackage, finishTask, taskTokens } from "./flow.mjs";
import { readRecords } from "./ledger.mjs";
import { nextTask } from "./next.mjs";
import { parseBuilderReport, parseReviewReport } from "./report.mjs";
import { appendBacklog, appendDecisions, openQuestions, recordTaskDone } from "./runmemory.mjs";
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
};
const DONE_REASONS = new Set([STOP.phaseDone, STOP.onceDone]);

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

/** held: a live engine owns the run; stale: run.json says running but its engine is gone. */
export function runLock(root) {
  const r = readRun(root);
  const active = !!r && (r.status === "running" || r.status === "stopping");
  if (!active) return { held: false, pid: null, stale: false };
  const alive = pidAlive(r.pid);
  return { held: alive, pid: r.pid ?? null, stale: !alive };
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
      if (isObj(v) && typeof v.action === "string") out.push(v);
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

/**
 * Run tasks until a stop condition. opts: { once, budget, allowPush }. deps: { runSession, notify, now, pid }.
 * Returns { status, reason, summaryFile }.
 */
export async function runEngine(root, opts = {}, deps = {}) {
  const runSession = deps.runSession ?? realRunSession;
  const note = deps.notify ?? notify;
  const now = deps.now ?? (() => new Date());
  const pid = deps.pid ?? process.pid;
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

  const allowPush = opts.allowPush === true || config.run.allowPush === true;
  const git = config.git;
  const localMode = !!git.remote && !git.prFlow && !allowPush;
  const budget = Number.isFinite(opts.budget) && opts.budget > 0 ? opts.budget : config.run.budgetTokens;
  const spentStart = sameRun && Number.isFinite(prev.spentStart) ? prev.spentStart : ledgerTotal(root);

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
      skipped: sameRun ? prev.skipped ?? [] : [],
      autoDecisions: sameRun ? prev.autoDecisions ?? [] : [],
      tasks: sameRun ? prev.tasks ?? [] : [],
      questions: sameRun ? prev.questions ?? [] : [],
    },
    now(),
  );
  const save = (patch) => (run = writeRun(root, patch, now()));
  const spent = () => ledgerTotal(root) - spentStart;

  /** Between sessions: requests, then budget. Throws Halt to stop. */
  const checkpoint = () => {
    for (const r of takeRequests(root)) {
      if (r.action === "stop") save({ status: "stopping" });
    }
    save({ spent: spent() });
    if (run.status === "stopping") throw new Halt(STOP.owner);
    if (budget > 0 && run.spent >= budget) throw new Halt(STOP.budget);
  };

  const session = async (o) => {
    const r = await runSession(root, { runId: run.id, ...o });
    if (r.quota) save({ quota: { ...r.quota, at: now().toISOString() } });
    if (r.limitHit) throw new Halt(STOP.limit);
    if (r.authError) throw new Halt(STOP.auth);
    return r;
  };

  const skip = (task, reason, q = null) => {
    save({ skipped: [...run.skipped, { task, reason, q }], current: null });
  };

  async function doTask(id, from = null) {
    const pkg = pkgRel(root, id);
    const b = beginTask(root, id, { noPush: localMode });
    if (!b.ok) {
      skip(id, b.message.split("\n")[0]);
      return;
    }
    const st = readState(root);
    const impl = st.implementer;
    const rev = st.reviewer;
    const branch = `task/${id}-${pkg.slug}`;
    const base = git.remote && !localMode ? `${git.remote}/${git.baseBranch}` : git.baseBranch;
    const models = new Set([impl.model]);
    const cur = (patch) => save({ current: { ...(run.current ?? {}), task: id, ...patch } });
    cur({ step: from ?? "implement", round: run.current?.round ?? 0, model: impl.model });

    let builder = { status: "done", decisions: [], howToTry: "" };
    if (!from || from === "implement") {
      checkpoint();
      cur({ step: "implement" });
      const r = await session({ task: id, step: "implement", phase: "implement", role: impl.agent, agent: impl.agent, model: impl.model, prompt: `Implement ${pkg.rel} on branch ${branch}.` });
      cur({ implementerSession: r.sessionId });
      builder = parseBuilderReport(r.reportText);
      if (r.timedOut) builder = { ...builder, status: "blocked", detail: "timeout" };
      if (builder.status !== "done") {
        skip(id, `${builder.status}: ${builder.detail}`);
        return;
      }
      save({ current: { ...run.current, builder } });
    } else if (run.current?.builder) builder = run.current.builder;

    let review = null;
    if (from !== "finish") {
      checkpoint();
      cur({ step: "review" });
      models.add(rev.model);
      const r = await session({ task: id, step: "review", phase: "review", role: rev.agent, agent: rev.agent, model: rev.model, readOnly: true, prompt: `Review branch ${branch} against ${pkg.rel}. Base ref: ${base}.` });
      cur({ reviewerSession: r.sessionId });
      review = parseReviewReport(r.reportText);
      if (!review.approved) {
        skip(id, `changes required: ${review.blocking[0]}`);
        return;
      }
    }

    checkpoint();
    cur({ step: "finish" });
    const row = planRow(root, id);
    recordTaskDone(root, {
      id,
      branch,
      agent: impl.agent,
      models: [...models].join(", "),
      status: git.autoMerge && git.prFlow && git.remote && !localMode ? "auto-merge pending" : "done",
      where: `Task ${id} (${pkg.title}) done by the run ${run.id}.`,
      skipped: run.skipped.map((s) => s.task),
      questions: run.questions,
    });
    appendDecisions(root, id, builder.decisions, now());
    if (review) appendBacklog(root, review.shouldFix.map((l) => `${l} (task ${id})`));
    const f = finishTask(root, id, { title: pkg.title, noPush: localMode });
    if (!f.ok) {
      skip(id, `finish refused: ${f.message.split("\n").at(-1)}`);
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
          rounds: run.current?.round ?? 0,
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
    if (git.prFlow && git.remote && !allowPush) throw new Halt(STOP.push);
    if (carry) {
      const step = ["implement", "review", "finish"].includes(carry.step) ? carry.step : "review";
      await doTask(carry.task, step);
      if (opts.once) throw new Halt(STOP.onceDone);
    }
    for (;;) {
      checkpoint();
      const n = nextTask(root, { skipped: run.skipped.map((s) => s.task) });
      if (n.kind === "plan" || n.kind === "phase-review") throw new Halt(STOP.phaseDone);
      if (n.kind === "waiting-merge") throw new Halt(STOP.waitingMerge);
      if (n.kind === "none") throw new Halt(STOP.nothing);
      const before = run.tasks.length;
      await doTask(n.id);
      if (opts.once && run.tasks.length > before) throw new Halt(STOP.onceDone);
    }
  } catch (e) {
    if (!(e instanceof Halt)) {
      save({ status: "stopped", reason: `error: ${e.message}`, endedAt: now().toISOString() });
      throw e;
    }
    reason = e.reason;
  }

  save({ status: DONE_REASONS.has(reason) ? "done" : "stopped", reason, endedAt: now().toISOString(), spent: spent(), questions: openQuestions(root) });
  const summaryFile = writeSummary(root, run);
  pruneRuns(root, 20);
  const done = run.tasks.filter((t) => t.result !== "skipped").length;
  note(`darkforge run ${run.status}`, `${reason}; tasks merged: ${done}; skipped: ${run.skipped.length}`);
  return { status: run.status, reason, summaryFile };
}

// ---------- CLI ----------

const USAGE = "usage: darkforge run [--once] [--budget <tokens>] [--allow-push]\n       darkforge run stop [--now]\n       darkforge run status\n";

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
    writeRequest(root, "stop");
    if (rest[0] === "--now") {
      const lock = runLock(root);
      if (lock.held) killPid(lock.pid);
      writeRun(root, { status: "stopped", reason: STOP.owner, endedAt: new Date().toISOString() });
    }
    ctx.stdout("stop requested\n");
    return 0;
  }
  const o = {};
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--once") o.once = true;
    else if (args[i] === "--allow-push") o.allowPush = true;
    else if (args[i] === "--budget" && /^\d+$/.test(args[i + 1] ?? "")) o.budget = Number(args[++i]);
    else {
      ctx.stderr(USAGE);
      return 1;
    }
  }
  const r = await runEngine(root, o);
  ctx.stdout(`run ${r.status}: ${r.reason}\nsummary: ${r.summaryFile}\n`);
  return DONE_REASONS.has(r.reason) ? 0 : 2;
}
