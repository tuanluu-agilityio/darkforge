// Data for the HUD dashboard: handoffs, run sessions, effort raises, project budget and plan. Pure over
// already-read inputs (the run's event log, the ledger records); every input is untrusted-shaped, so each
// field is reduced to a string, a finite number, a boolean or null.
import fs from "node:fs";
import path from "node:path";
import { HANDOFF_KINDS, SESSION_EXITS } from "./runevents.mjs";
import { costOf, priceFor, resolvePrices } from "./prices.mjs";
import { ROADMAP_PATH, SPEC_PATH, approvalStatus, parseRoadmap } from "./project.mjs";

const MAX_HANDOFFS = 60;
const MAX_SESSIONS = 50;
const MAX_TOOLS = 200;
const CHIEF_LINES = 40;
const CUT = 300;

const obj = (v) => (v !== null && typeof v === "object" && !Array.isArray(v) ? v : null);
const str = (v) => (typeof v === "string" && v !== "" ? v.slice(0, CUT) : null);
const num = (v) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const int = (v) => (Number.isInteger(v) && v >= 0 ? v : null);
const tok = (v) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : 0);
const r6 = (n) => Math.round(n * 1e6) / 1e6;

/** The last 60 handoffs, newest last. From the run's handoff events; without any, derived from phase changes in the ledger. */
export function handoffsFrom(events, records) {
  const fromEvents = [];
  for (const e of events) {
    if (e.kind !== "handoff") continue;
    const id = str(e.id);
    const from = str(e.from);
    const to = str(e.to);
    if (!id || !from || !to || !HANDOFF_KINDS.includes(e.hk)) continue;
    fromEvents.push({ id, at: str(e.at), from, to, kind: e.hk, label: str(e.label) ?? "", task: str(e.task) });
  }
  if (fromEvents.length) return fromEvents.slice(-MAX_HANDOFFS);
  const last = new Map(); // task -> previous implement/review/fix record
  const out = [];
  for (const r of records) {
    if (!["implement", "review", "fix"].includes(r.phase)) continue;
    const task = str(r.task);
    if (!task) continue;
    const prev = last.get(task);
    last.set(task, r.phase);
    if (!prev || prev === r.phase) continue;
    const id = `${r.at}|${task}|${r.phase}`.slice(0, CUT);
    const base = { id, at: str(r.at), task };
    if (r.phase === "review" && (prev === "implement" || prev === "fix")) out.push({ ...base, from: "implementer", to: "reviewer", kind: "code", label: "review" });
    else if (r.phase === "fix" && prev === "review") out.push({ ...base, from: "reviewer", to: "implementer", kind: "fix", label: "fix" });
  }
  return out.slice(-MAX_HANDOFFS);
}

/** A session's usage from a status line (Claude's own keys) or a ledger record (ours), with the cache-write split for pricing. */
function usageOf(u) {
  const o = obj(u);
  if (!o) return null;
  const split = obj(o.cache_creation) ?? {};
  return {
    input: tok(o.input_tokens ?? o.input),
    output: tok(o.output_tokens ?? o.output),
    cacheRead: tok(o.cache_read_input_tokens ?? o.cacheRead),
    cacheWrite: tok(o.cache_creation_input_tokens ?? o.cacheWrite),
    cacheWrite5m: tok(split.ephemeral_5m_input_tokens ?? o.cacheWrite5m),
    cacheWrite1h: tok(split.ephemeral_1h_input_tokens ?? o.cacheWrite1h),
  };
}
const addUsage = (a, b) => (a ? Object.fromEntries(Object.keys(a).map((k) => [k, a[k] + b[k]])) : b);

const SESSION_LINES = ["init", "tool", "result", "quota", "status"];

/**
 * The run's sessions, newest first (at most 50, each with at most 200 tool lines, newest kept).
 * `active`: the run is still going, so the newest session without a session-end is live; any other
 * session without one was stopped (a stop kills the engine with its session, so no end line is written).
 */
export function runSessionsFrom(events, records, now, { active = false, prices } = {}) {
  const table = resolvePrices(prices).table;
  const keyed = events.some((e) => e.kind === "session-start");
  const sessions = [];
  const blank = (key) => ({ key, task: null, step: null, round: null, role: null, agent: null, model: null, effort: null, startedAt: null, deadline: null, maxUsd: null, endedAt: null, exit: null, tools: [], pending: [], sid: null, used: null });
  const byKey = new Map();
  let prevGroup = null;
  let legacyN = 0;
  for (const e of events) {
    let s;
    if (keyed) {
      const key = str(e.sessionKey);
      if (!key || !(e.kind === "session-start" || e.kind === "session-end" || SESSION_LINES.includes(e.kind))) continue;
      s = byKey.get(key);
      if (!s) {
        s = blank(key);
        byKey.set(key, s);
        sessions.push(s);
      }
    } else {
      if (!SESSION_LINES.includes(e.kind)) continue;
      const group = [e.task, e.step, e.role].map((x) => (typeof x === "string" ? x : "")).join("|");
      if (group !== prevGroup || !sessions.length) {
        sessions.push(blank(`legacy-${++legacyN}`));
        prevGroup = group;
        sessions.at(-1).startedAt = str(e.at);
      }
      s = sessions.at(-1);
      s.lastAt = str(e.at);
    }
    s.task ??= str(e.task);
    s.step ??= str(e.step);
    s.role ??= str(e.role);
    if (e.kind === "session-start") {
      Object.assign(s, {
        task: str(e.task),
        step: str(e.step),
        round: int(e.round),
        role: str(e.role),
        agent: str(e.agent),
        model: str(e.model),
        effort: str(e.effort),
        startedAt: str(e.startedAt) ?? str(e.at),
        deadline: str(e.deadline),
        maxUsd: num(e.maxUsd),
      });
    } else if (e.kind === "session-end") {
      s.endedAt = str(e.endedAt) ?? str(e.at);
      s.exit = SESSION_EXITS.includes(e.exit) ? e.exit : null;
      s.ended = true;
    } else if (e.kind === "init") {
      s.sid ??= str(e.sessionId);
      s.model ??= str(e.model);
      s.realModel ??= str(e.model);
    } else if (e.kind === "tool") {
      const t = { at: str(e.at), tool: str(e.tool) ?? "", target: str(e.target) ?? "", ok: null };
      s.tools.push(t);
      s.pending.push(t);
      if (s.tools.length > MAX_TOOLS * 2) s.tools.splice(0, s.tools.length - MAX_TOOLS);
    } else if (e.kind === "result") {
      const t = s.pending.shift();
      if (t) t.ok = e.ok === true ? true : e.ok === false ? false : null;
    } else if (e.kind === "status") {
      s.sid = str(e.sessionId) ?? s.sid;
      const u = usageOf(e.usage);
      if (u) s.used = addUsage(s.used, u);
    }
  }
  const byRecord = new Map();
  for (const r of records) {
    const sid = str(r.session);
    const u = usageOf(r.usage);
    if (sid && u) byRecord.set(sid, addUsage(byRecord.get(sid), u));
  }
  const out = sessions.map((s) => {
    const used = s.used ?? (s.sid ? byRecord.get(s.sid) : null) ?? null;
    const price = used ? (priceFor(s.model, table) ?? priceFor(s.realModel, table)) : null;
    return {
      key: s.key,
      task: s.task,
      step: s.step,
      round: s.round,
      role: s.role,
      agent: s.agent,
      model: s.model,
      effort: s.effort,
      startedAt: s.startedAt,
      deadline: s.deadline,
      maxUsd: s.maxUsd,
      endedAt: s.endedAt ?? (!keyed ? s.lastAt ?? null : null),
      exit: s.exit,
      live: false,
      tools: s.tools.slice(-MAX_TOOLS).map((t) => ({ at: t.at, tool: t.tool, target: t.target, ok: t.ok })),
      usage: used ? { input: used.input, output: used.output, cacheRead: used.cacheRead, cacheWrite: used.cacheWrite } : { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
      usd: price ? r6(costOf(used, price).total) : null,
      _ended: s.ended === true,
    };
  });
  // Only the newest session of an active run can be live; an unended one that is not was cut off by a stop.
  let liveTaken = false;
  for (let i = out.length - 1; i >= 0; i--) {
    const s = out[i];
    if (s._ended) continue;
    if (keyed) {
      if (active && !liveTaken) {
        s.live = true;
        liveTaken = true;
      } else s.exit = "stopped";
    } else if (active && i === out.length - 1) {
      s.live = true;
      s.endedAt = null;
    }
  }
  for (const s of out) delete s._ended;
  return out.slice(-MAX_SESSIONS).reverse();
}

/** The effort raises of the current task and of the finished tasks' fix rounds. */
export function effortRaisesFrom(run) {
  const r = obj(run);
  if (!r) return [];
  const out = new Map();
  const add = (task, round, to) => {
    const t = str(task);
    if (!t || !Number.isInteger(round)) return;
    out.set(`${t}|${round}`, { task: t, from: null, to: str(to), round });
  };
  const fixes = (v) => (Array.isArray(v) ? v.map(obj).filter(Boolean) : []);
  for (const t of Array.isArray(r.tasks) ? r.tasks : []) {
    for (const f of fixes(obj(t)?.fixes)) if (f.raised === "effort") add(t.id, f.round, f.effort);
  }
  const cur = obj(r.current);
  if (cur) {
    const raised = fixes(cur.fixes).filter((f) => f.raised === "effort");
    for (const f of raised) add(cur.task, f.round, f.effort);
    if (cur.raisedEffort === true && !raised.length) add(cur.task, Number.isInteger(cur.round) ? cur.round : 0, cur.effort);
  }
  return [...out.values()];
}

/**
 * The project token budget and what counts against it; null when no budget is set. As the engine does (run.mjs checkpoint),
 * spent is the ledger total since projectSpentStart, the total at the first --all start; 0 before any whole-project run.
 */
export function projectBudget(config, records, run = null) {
  const budget = config?.run?.projectBudgetTokens;
  if (!Number.isFinite(budget) || budget <= 0) return null;
  const start = obj(run)?.projectSpentStart;
  if (!Number.isFinite(start)) return { budget, spent: 0 };
  const total = records.reduce((n, r) => n + (Number.isFinite(r.tokens) ? r.tokens : 0), 0);
  return { budget, spent: Math.max(0, total - start) };
}

const readText = (file) => {
  try {
    return fs.readFileSync(file, "utf8").replace(/^﻿/, "");
  } catch {
    return null;
  }
};

/** The roadmap, the approval state and the chief's log; null when the project has neither spec nor roadmap. */
export function projectPlanInfo(root) {
  const spec = readText(path.join(root, SPEC_PATH));
  const roadmap = readText(path.join(root, ROADMAP_PATH));
  if (spec === null && roadmap === null) return null;
  const strs = (v) => (Array.isArray(v) ? v.map(str).filter(Boolean) : []);
  const approval = approvalStatus(root);
  const chief = readText(path.join(root, "memory-bank", "chief.md"));
  return {
    roadmap: parseRoadmap(roadmap ?? "").map((p) => ({ n: p.n, name: str(p.name) ?? "", scope: strs(p.scope), depends: p.depends.filter(Number.isInteger), blockedBy: strs(p.blockedBy), estimate: num(p.estimate) })),
    approval: approval.state,
    approvedAt: str(approval.approval?.approvedAt),
    chiefLog: (chief ?? "").trimEnd().split(/\r?\n/).slice(-CHIEF_LINES).map((l) => l.slice(0, CUT)),
  };
}
