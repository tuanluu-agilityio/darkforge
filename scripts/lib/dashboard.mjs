// darkforge dashboard: a read-only, single-file HTML view of the project, built from the files darkforge
// already keeps (config, state, memory bank, phase plans, ledger). No server, no network, no repo writes.
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { blockingQuestions } from "./flow.mjs";
import { readRecords } from "./ledger.mjs";
import { effortRaisesFrom, handoffsFrom, projectBudget, projectPlanInfo, runSessionsFrom } from "./dashboard-hud.mjs";
import { readRunEvents } from "./runevents.mjs";
import { freshestQuota, quotaReading, readAccountQuota } from "./accountquota.mjs";
import { PRICES_AS_OF, costOf, modelKey, priceFor, resolvePrices } from "./prices.mjs";
import { nextTask, progressRows } from "./next.mjs";
import { fixHistory, flowModel } from "./dashboard-flow.mjs";
import { PHASES, readState } from "./state.mjs";
import { isActive, restartPending, runView } from "./runfile.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
};

/** Lines of the `## <heading>` section (exact heading), without the heading; [] when missing. */
export function section(text, heading) {
  if (text === null) return [];
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((l) => l.trim() === heading);
  if (start < 0) return [];
  let end = lines.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  if (end < 0) end = lines.length;
  return lines.slice(start + 1, end);
}

/** Markdown table rows in `lines` as objects keyed by lowercase header text; the separator row is skipped. */
export function tableRows(lines) {
  const rows = lines.map((l) => l.trim()).filter((l) => l.startsWith("|") && l.endsWith("|"));
  if (rows.length < 2) return [];
  const cells = (l) => l.slice(1, -1).split("|").map((c) => c.trim());
  const head = cells(rows[0]).map((h) => h.toLowerCase());
  return rows
    .slice(1)
    .filter((l) => !/^\|[\s:|-]+\|$/.test(l))
    .map((l) => Object.fromEntries(cells(l).map((c, i) => [head[i] ?? `c${i}`, c])));
}

const text = (lines) =>
  lines
    .filter((l) => !/^\s*<!--.*-->\s*$/.test(l))
    .join("\n")
    .trim();

export function phasePlans(root) {
  const dir = path.join(root, "docs", "plans");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .map((n) => n.match(/^phase-(\d+)-(.+)\.md$/))
    .filter(Boolean)
    .map((m) => {
      const body = read(path.join(dir, m[0])) ?? "";
      const title = (body.split(/\r?\n/).find((l) => l.startsWith("# ")) ?? "").replace(/^# /, "").replace(/^Phase \d+:\s*/i, "");
      const tasks = tableRows(section(body, "## Tasks")).map((r) => ({
        id: r.task ?? "",
        title: r.title ?? "",
        deps: (r.depends ?? "")
          .split(/[,\s]+/)
          .filter((d) => d && !/^(none|-|—)$/i.test(d)),
        risk: (r.risk ?? "").toLowerCase(),
        implementer: r["implementer/model"] ?? "",
        reviewer: r["reviewer/model"] ?? "",
        acceptance: r.acceptance ?? "",
        tests: r.tests ?? "",
      }));
      return { n: Number(m[1]), slug: m[2], title: title || m[2], file: `docs/plans/${m[0]}`, tasks };
    })
    .sort((a, b) => a.n - b.n);
}

function ledgerSummary(recs) {
  // Maps: a task or model named "__proto__" is just a key, never the prototype.
  const byTask = new Map();
  const byModel = new Map();
  const byTaskKind = new Map(); // task -> token kinds summed over its records
  const kinds = { orchestrator: 0, subagent: 0 };
  let total = 0;
  let cacheRead = 0;
  const sessions = new Map(); // session -> task ids, in order of first orchestrator record
  const timeline = new Map(); // task -> its last 20 records, file order
  const lastPhase = new Map(); // task -> its last implement/review/fix phase over all records
  for (const r of recs) {
    const t = typeof r.task === "string" && r.task !== "" ? r.task : "(no task)";
    if (!byTask.has(t)) byTask.set(t, { implement: 0, review: 0, fix: 0, orchestrator: 0, total: 0, session: null });
    const row = byTask.get(t);
    if (PHASES.includes(r.phase)) row[r.phase] += r.tokens;
    row.total += r.tokens;
    const m = typeof r.model === "string" && r.model !== "" ? r.model : "(unknown)";
    byModel.set(m, (byModel.get(m) ?? 0) + r.tokens);
    if (!timeline.has(t)) timeline.set(t, []);
    timeline.get(t).push({ at: String(r.at ?? ""), phase: String(r.phase ?? ""), model: m, total: r.tokens });
    if (r.phase === "implement" || r.phase === "review" || r.phase === "fix") lastPhase.set(t, r.phase);
    kinds[r.kind === "orchestrator" ? "orchestrator" : "subagent"] += r.tokens;
    total += r.tokens;
    if (Number.isFinite(r.usage?.cacheRead)) cacheRead += r.usage.cacheRead;
    if (!byTaskKind.has(t)) byTaskKind.set(t, { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
    const kindSums = byTaskKind.get(t);
    for (const k of Object.keys(kindSums)) if (Number.isFinite(r.usage?.[k])) kindSums[k] += r.usage[k];
    if (r.kind === "orchestrator" && typeof r.session === "string" && t !== "(no task)") {
      row.session = r.session;
      if (!sessions.has(r.session)) sessions.set(r.session, []);
      if (!sessions.get(r.session).includes(t)) sessions.get(r.session).push(t);
    }
  }
  return {
    records: recs.length,
    // fromEntries defines own properties, so a "__proto__" key stays a plain key.
    byTask: Object.fromEntries(byTask),
    byModel: Object.fromEntries(byModel),
    byTaskKind: Object.fromEntries(byTaskKind),
    kinds,
    total,
    cacheRead,
    sessions: [...sessions].map(([id, tasks]) => ({ id: id.slice(0, 8), tasks })),
    timeline: Object.fromEntries([...timeline].map(([k, v]) => [k, v.slice(-20)])),
    lastPhase: Object.fromEntries(lastPhase),
  };
}

const r6 = (n) => Math.round(n * 1e6) / 1e6;

/** Estimated cost at API list prices. Unpriced records (unknown model, no usage) add nothing but their tokens are counted apart. */
function costSummary(root, prices) {
  const { table, overridden, warnings } = resolvePrices(prices);
  const slot = () => ({ usd: 0, unpricedTokens: 0 });
  const byTask = new Map();
  const byModel = new Map();
  const byKind = { orchestrator: slot(), subagent: slot() };
  const byTokenKind = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 };
  const unpriced = { records: 0, tokens: 0, models: [] };
  let total = 0;
  let assumed1h = 0;
  let haiku55 = false;
  const at = (map, key) => {
    if (!map.has(key)) map.set(key, slot());
    return map.get(key);
  };
  for (const r of readRecords(root)) {
    const t = typeof r.task === "string" && r.task !== "" ? r.task : "(no task)";
    const m = typeof r.model === "string" && r.model !== "" ? r.model : "(unknown)";
    const slots = [at(byTask, t), at(byModel, m), byKind[r.kind === "orchestrator" ? "orchestrator" : "subagent"]];
    if (modelKey(r.model) === "haiku-5-5") haiku55 = true;
    const price = r.usage && typeof r.usage === "object" ? priceFor(r.model, table) : null;
    if (!price) {
      const n = Number.isFinite(r.tokens) ? r.tokens : 0;
      for (const s of slots) s.unpricedTokens += n;
      unpriced.records += 1;
      unpriced.tokens += n;
      if (!unpriced.models.includes(m)) unpriced.models.push(m);
      continue;
    }
    const c = costOf(r.usage, price);
    for (const s of slots) s.usd += c.total;
    for (const f of Object.keys(byTokenKind)) byTokenKind[f] += c[f];
    total += c.total;
    assumed1h += c.assumed1h;
  }
  const fin = (map) => Object.fromEntries([...map].map(([k, v]) => [k, { usd: r6(v.usd), unpricedTokens: v.unpricedTokens }]));
  return {
    asOf: PRICES_AS_OF,
    total: r6(total),
    byTask: fin(byTask),
    byModel: fin(byModel),
    byKind: fin(new Map(Object.entries(byKind))),
    byTokenKind: Object.fromEntries(Object.entries(byTokenKind).map(([k, v]) => [k, r6(v)])),
    unpriced,
    assumed1h,
    haiku55,
    overridden,
    warnings,
  };
}

const str = (v) => (typeof v === "string" && v !== "" ? v : null);
const STEP_ITEMS = ["implement", "decide", "review", "fix", "finish"];
const role = (v) => (v && typeof v === "object" && !Array.isArray(v) ? { agent: str(v.agent), model: str(v.model) } : null);

/** The running step from state.json; the file is untrusted, so every field is reduced to a string, integer or null. */
function runningStep(state) {
  const w = state.waiting;
  return {
    task: str(state.task),
    phase: str(state.phase),
    since: str(state.since),
    round: Number.isInteger(state.round) && state.round >= 0 ? state.round : 0,
    implementer: role(state.implementer),
    reviewer: role(state.reviewer),
    waiting:
      w && typeof w === "object" && !Array.isArray(w)
        ? { since: str(w.since), questions: Array.isArray(w.questions) ? w.questions.filter((q) => typeof q === "string" && q !== "") : [] }
        : null,
  };
}

/** Everything the page shows, read from the project's files. Pure data: strings and numbers only. */
/** The current or last df run (.darkforge/run.json) with its recent activity; null when there is none. */
function readRun(root, now) {
  let r;
  try {
    r = JSON.parse(read(path.join(root, ".darkforge", "run.json")) ?? "null");
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !/^[A-Za-z0-9-]+$/.test(r.id)) return null;
  // A run whose engine is gone reads `stale` with the reason; a crashed run that waits to restart says so.
  const waitingRestart = restartPending(r);
  r = runView(root, now.getTime(), r);
  // The event log is read once; the run view and the HUD data share the same lines.
  return { r, waitingRestart, events: readRunEvents(root, r.id) };
}

function runInfo(root, config, now, loaded) {
  if (!loaded) return null;
  const { r, waitingRestart, events } = loaded;
  const shown = events.filter((e) => e.kind === "tool" || e.kind === "result" || e.kind === "status");
  const lastQuota = [...events].reverse().find((e) => e.kind === "quota");
  const last = events.at(-1);
  const lastAt = last ? Date.parse(last.at) : Date.parse(r.startedAt ?? "");
  const running = isActive(r);
  const waiting = r.status === "waiting";
  const stallMs = (config.run?.stallWarnMinutes ?? 10) * 60_000;
  const started = Date.parse(r.startedAt ?? "");
  const activity = (e) => ({ at: e.at, task: e.task, step: e.step, role: e.role, kind: e.kind, tool: e.tool ?? null, target: e.target ?? null, ok: e.ok ?? null, firstLine: e.firstLine ?? null });
  // The current task's stretches: a step's count is how many separate stretches of it ran, its start the latest one.
  const mine = events.filter((e) => e.task === r.current?.task && typeof e.step === "string");
  const stepAt = new Map();
  let prev = null;
  for (const e of mine) {
    if (e.step !== prev && STEP_ITEMS.includes(e.step)) stepAt.set(e.step, { at: str(e.at), count: (stepAt.get(e.step)?.count ?? 0) + 1 });
    prev = e.step;
  }
  const mineShown = mine.filter((e) => e.kind === "tool" || e.kind === "result" || e.kind === "status");
  return {
    id: r.id,
    status: r.status ?? "",
    active: running,
    waitUntil: waiting ? str(r.waitUntil) : null,
    reason: r.reason ?? null,
    restartPending: waitingRestart,
    mode: r.mode ?? "",
    endedAt: str(r.endedAt),
    followUp: str(r.followUps?.[0]?.id),
    lastStep: str(last?.step),
    current: r.current
      ? {
          task: r.current.task ?? null,
          step: r.current.step ?? null,
          round: r.current.round ?? 0,
          model: r.current.model ?? null,
          agent: str(r.current.agent),
          fixes: fixHistory(r.current.fixes),
          steps: Object.fromEntries(stepAt),
          events: mineShown.slice(-40).map(activity),
          eventsCut: mineShown.length > 40,
          last: mineShown.length ? activity(mineShown.at(-1)) : null,
        }
      : null,
    elapsedMs: Number.isFinite(started) ? Math.max(0, (running ? now.getTime() : Date.parse(r.endedAt ?? "") || now.getTime()) - started) : 0,
    spent: r.spent ?? 0,
    budget: r.budget ?? 0,
    localMode: !!r.localMode,
    skipped: Array.isArray(r.skipped) ? r.skipped : [],
    autoDecisions: Array.isArray(r.autoDecisions) ? r.autoDecisions : [],
    tasks: Array.isArray(r.tasks) ? r.tasks.map((t) => ({ id: t.id, title: t.title, result: t.result, rounds: Number.isInteger(t?.rounds) && t.rounds > 0 ? t.rounds : 0, fixes: fixHistory(t?.fixes) })) : [],
    stalled: running && !waiting && Number.isFinite(lastAt) && now.getTime() - lastAt > stallMs,
    quota: lastQuota ? { status: lastQuota.status, fiveHour: lastQuota.fiveHour, sevenDay: lastQuota.sevenDay, resetsAt: lastQuota.resetsAt } : r.quota ?? null,
    activity: shown.slice(-30).map(activity),
    summary: running ? null : (read(path.join(root, ".darkforge", "runs", `${r.id}-summary.md`)) ?? "").slice(0, 8000) || null,
  };
}

export function collect(root, now = new Date()) {
  const loaded = loadConfig(root);
  if (!loaded.ok) throw new Error(loaded.error);
  const config = loaded.config;
  const mb = (f) => read(path.join(root, "memory-bank", f));
  const active = mb("activeContext.md");
  const state = readState(root);

  const progress = progressRows(root);
  const plans = phasePlans(root);
  for (const p of plans) {
    for (const t of p.tasks) {
      const row = progress.get(t.id);
      const blocked = blockingQuestions(root, t.id);
      t.status =
        state.task === t.id ? "run" : row?.status === "done" ? "done" : row?.status?.includes("pending") ? "pending" : blocked.length ? "blocked" : "todo";
      t.blockedBy = blocked;
    }
    const reviewDone = [...progress].some(([id, r]) => new RegExp(`^P${p.n}R\\d*$`).test(id) && r.status === "done");
    const done = p.tasks.filter((t) => t.status === "done").length;
    p.status = p.tasks.length && done === p.tasks.length && reviewDone ? "done" : done || p.tasks.some((t) => t.status === "run") ? "active" : "planned";
    p.reviewed = reviewDone;
    // A review that found blocking defects is recorded as "changes required": its fix tasks run, then it is reviewed again.
    const reviewFailed = [...progress].some(([id, r]) => new RegExp(`^P${p.n}R\\d*$`).test(id) && r.status.trim() === "changes required");
    p.review = reviewDone ? "done" : reviewFailed ? "changes required" : "none";
  }
  const current = plans.find((p) => p.status !== "done") ?? plans.at(-1) ?? null;

  const questions = tableRows(section(active, "## Waiting on owner"))
    .map((r) => ({ id: r.id ?? "", question: r.question ?? "", blocks: r.blocks ?? "" }))
    .filter((q) => /^Q-\d+$/.test(q.id));
  const decisions = tableRows((mb("decisions.md") ?? "").split(/\r?\n/))
    .filter((r) => r.id)
    .map((r) => ({ id: r.id, date: r.date ?? "", text: r.decision ?? "" }))
    .slice(-6)
    .reverse();
  const backlog = (mb("backlog.md") ?? "")
    .split(/\r?\n/)
    .filter((l) => /^\s*[-*] /.test(l))
    .map((l) => l.replace(/^\s*[-*] /, "").trim())
    .slice(-8);
  let version = "";
  try {
    version = JSON.parse(read(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json")) ?? "{}").version ?? "";
  } catch {
    version = "";
  }

  const loadedRun = readRun(root, now);
  const run = runInfo(root, config, now, loadedRun);
  const records = readRecords(root);
  const events = loadedRun?.events ?? [];
  const ledger = ledgerSummary(records);
  const nextT = (() => {
    try {
      return nextTask(root);
    } catch {
      return null;
    }
  })();
  const stateOut = runningStep(state);
  return {
    project: config.project.name || path.basename(root),
    ownerLanguage: config.project.ownerLanguage === "vi" ? "vi" : "en",
    generatedAt: now.toISOString(),
    plugin: version,
    state: stateOut,
    where: text(section(active, "## Where we are")),
    next: text(section(active, "## Next")),
    questions,
    phases: plans,
    current: current ? current.n : null,
    ledger,
    cost: costSummary(root, config.prices),
    decisions,
    backlog,
    run,
    nextTask: nextT,
    flow: flowModel({ state: stateOut, run, nextTask: nextT, lastPhase: ledger.lastPhase }),
    handoffs: handoffsFrom(events, records, stateOut),
    runSessions: runSessionsFrom(events, records, now, { active: run?.active === true, prices: config.prices }),
    effortRaises: effortRaisesFrom(loadedRun?.r ?? null),
    projectBudget: projectBudget(config, records, loadedRun?.r ?? null),
    projectPlan: projectPlanInfo(root),
    // The plan's usage windows are the account's: the newest reading of this project's run or of any project's.
    quota: freshestQuota([
      readAccountQuota(),
      quotaReading([...events].reverse().find((e) => e.kind === "quota"), path.basename(root)),
      quotaReading(loadedRun?.r?.quota, path.basename(root)),
    ]),
    // The fix rounds a task gets before the owner is asked, for the task pulse's "n / limit".
    fixLimit: Number.isInteger(config.escalation?.askOwnerAfterFixRounds) ? config.escalation.askOwnerAfterFixRounds : null,
    dashboard: { address: typeof config.dashboard?.address === "string" ? config.dashboard.address : "" },
  };
}

/** JSON for embedding in a script element or an SSE line: "<" and U+2028/2029 are written as escapes, so it stays one line and cannot close the element. */
export function embedJson(data) {
  const bs = String.fromCharCode(92); // a backslash, spelled out
  return JSON.stringify(data)
    .replaceAll("<", bs + "u003c")
    .replaceAll(String.fromCharCode(0x2028), bs + "u2028")
    .replaceAll(String.fromCharCode(0x2029), bs + "u2029");
}

const META_STATIC = "img-src data:\">";
const META_LIVE = "connect-src 'self'; img-src data:\">";

/** The page: the template with the data embedded as JSON that cannot close the script element. */
export function render(data, { live = false, template = fs.readFileSync(path.join(PLUGIN_ROOT, "templates", "dashboard.html"), "utf8") } = {}) {
  const json = embedJson(data);
  if (!template.includes("/*DARKFORGE_DATA*/null")) throw new Error("dashboard template has no data placeholder");
  if (!template.includes("/*DARKFORGE_LIVE*/false")) throw new Error("dashboard template has no live placeholder");
  if (!template.includes("/*DARKFORGE_FONTS*/")) throw new Error("dashboard template has no fonts placeholder");
  // The fonts and the flag first: the data is project text and could itself contain a placeholder.
  const fonts = fs.readFileSync(path.join(PLUGIN_ROOT, "templates", "dashboard-fonts.css"), "utf8");
  let page = template.replace("/*DARKFORGE_FONTS*/", () => fonts).replace("/*DARKFORGE_LIVE*/false", live ? "true" : "false");
  if (live) {
    // The static page's meta CSP says connect-src none (file:// stays offline); the live page must also be allowed to open its event stream.
    if (!page.includes(META_STATIC)) throw new Error("dashboard template has no meta CSP to relax");
    page = page.replace(META_STATIC, () => META_LIVE);
  }
  return page.replace("/*DARKFORGE_DATA*/null", () => json);
}

/**
 * Default output: a per-user directory in the OS temp dir (0700), one file per project, so the working
 * tree never changes and, on a shared /tmp, no other user can read the page or plant a file in its place.
 */
export function defaultOut(root) {
  const id = crypto.createHash("sha256").update(path.resolve(root)).digest("hex").slice(0, 8);
  let user = "";
  try {
    user = typeof process.getuid === "function" ? String(process.getuid()) : os.userInfo().username;
  } catch {
    user = "user";
  }
  const safe = user.replace(/[^A-Za-z0-9_.-]/g, "_") || "user";
  return path.join(os.tmpdir(), `darkforge-${safe}`, `dashboard-${id}.html`);
}

/** Create the private output directory, or refuse one that is a symlink or belongs to someone else. */
function privateDir(dir) {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = fs.lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error(`${dir} is not a plain directory; refusing to write the dashboard there`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) {
    throw new Error(`${dir} belongs to another user; refusing to write the dashboard there (use --out)`);
  }
}

const escHtml = (x) => String(x).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/**
 * --open for the live page: the URL holds a secret token and process arguments are readable by other local users,
 * so the browser is given a 0600 file in the private per-user directory that only redirects to the URL.
 */
export function writeLiveLauncher(root, url) {
  const stat = defaultOut(root);
  const dir = path.dirname(stat);
  privateDir(dir);
  const file = stat.replace(/.html$/, "-live.html");
  const u = escHtml(url);
  const html = `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'"><meta http-equiv="refresh" content="0;url=${u}"><title>darkforge dashboard</title></head>
<body><p><a href="${u}">Open the live dashboard</a></p></body></html>
`;
  fs.rmSync(file, { force: true });
  fs.writeFileSync(file, html, { mode: 0o600 });
  return file;
}

/** Open the page in the default browser. No shell: the path is one argument (no &, | or %VAR% on Windows). */
export function openFile(file, ctx) {
  const [cmd, args] =
    process.platform === "win32" ? ["explorer.exe", [file]] : process.platform === "darwin" ? ["open", [file]] : ["xdg-open", [file]];
  const say = () => ctx.stdout("could not open a browser; open the file above\n");
  try {
    const child = spawn(cmd, args, { detached: true, stdio: "ignore", windowsHide: true });
    child.on("error", say); // a missing opener (no xdg-open) is reported here, not thrown
    child.unref();
  } catch {
    say();
  }
}

const USAGE = "usage: darkforge dashboard [--out <file.html>] [--open] | darkforge dashboard --watch [--open] [--port <n>]\n";

export async function dashboardCommand(args, ctx) {
  let out = null;
  let open = false;
  let watch = false;
  let port = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--open") open = true;
    else if (args[i] === "--watch") watch = true;
    else if (args[i] === "--out" && args[i + 1]) out = args[++i];
    else if (args[i] === "--port" && /^\d{1,5}$/.test(args[i + 1] ?? "") && Number(args[i + 1]) <= 65535) port = Number(args[++i]);
    else {
      ctx.stderr(USAGE);
      return 1;
    }
  }
  if ((watch && out !== null) || (port !== null && !watch)) {
    ctx.stderr(USAGE);
    return 1;
  }
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("darkforge: no .darkforge/config.json found in this directory or its parents\n");
    return 1;
  }
  if (watch) return watchCommand(root, { open, port: port ?? 0 }, ctx);
  let html;
  try {
    html = render(collect(root));
  } catch (e) {
    ctx.stderr(`darkforge: ${e.message}\n`);
    return 1;
  }
  const file = path.resolve(ctx.cwd, out ?? defaultOut(root));
  try {
    if (out) fs.mkdirSync(path.dirname(file), { recursive: true });
    else privateDir(path.dirname(file));
    fs.writeFileSync(file, html, { mode: 0o600 });
  } catch (e) {
    ctx.stderr(`darkforge: ${e.message}\n`);
    return 1;
  }
  ctx.stdout(`dashboard: ${file}\n`);
  if (open) openFile(file, ctx);
  return 0;
}

async function watchCommand(root, { open, port }, ctx) {
  const { startLiveServer } = await import("./dashboard-server.mjs");
  let server;
  try {
    server = await startLiveServer(root, { port });
  } catch (e) {
    ctx.stderr(`darkforge: ${e.message}\n`);
    return 1;
  }
  ctx.stdout(`dashboard: ${server.url}\n`);
  let launcher = null;
  if (open) {
    try {
      launcher = writeLiveLauncher(root, server.url);
      (ctx.opener ?? openFile)(launcher, ctx);
    } catch (e) {
      ctx.stderr(`darkforge: could not prepare the browser launch, ${e.message}
`);
    }
  }
  await new Promise((resolve) => {
    const stop = () => {
      process.off("SIGINT", stop);
      process.off("SIGTERM", stop);
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
  await server.close();
  if (launcher) fs.rmSync(launcher, { force: true });
  return 0;
}
