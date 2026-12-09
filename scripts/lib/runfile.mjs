// .darkforge/run.json: reading, writing and judging whether the engine behind it is still alive.
// Kept apart from the engine (run.mjs) so the dashboard and `task next` can use it without loading the engine.
import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./atomic.mjs";

const runFile = (root) => path.join(root, ".darkforge", "run.json");
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

export function readRun(root) {
  try {
    const v = JSON.parse(fs.readFileSync(runFile(root), "utf8"));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Shallow-merge `patch` into run.json and write it atomically, with a fresh heartbeat.
 * fallback: when the atomic write fails, write the file in place instead (the last word of a dying engine
 * must land even while another process holds run.json open).
 */
export function writeRun(root, patch, now = new Date(), { fallback = false } = {}) {
  const next = { ...(readRun(root) ?? {}), ...patch, heartbeat: now.toISOString() };
  // A run that ends during a session with limits: what changes later is not the session's (sessionlimits.mjs).
  if (next.limited && !next.limited.until && !isActive(next)) next.limited = { ...next.limited, until: next.endedAt ?? next.heartbeat };
  const text = JSON.stringify(next, null, 2) + "\n";
  try {
    writeFileAtomic(runFile(root), text);
  } catch (e) {
    if (!fallback) throw e;
    fs.writeFileSync(runFile(root), text);
  }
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

/** run.json says that an engine owns the run; `waiting` is a whole-project run that waits for the usage limit. */
export const isActive = (r) => !!r && ["running", "stopping", "waiting"].includes(r.status);
const isStale = (r, now) => {
  const beat = Date.parse(r.heartbeat ?? "");
  return !(pidAlive(r.pid) && Number.isFinite(beat) && now - beat < HEARTBEAT_STALE_MS);
};

/**
 * held: a live engine owns the run (its pid exists and its heartbeat is fresh, so a reused pid after a crash
 * or reboot is not mistaken for it); stale: run.json says running but its engine is gone.
 */
export function runLock(root, now = Date.now()) {
  const r = readRun(root);
  if (!isActive(r)) return { held: false, pid: null, stale: false };
  const stale = isStale(r, now);
  return { held: !stale, pid: r.pid ?? null, stale };
}

/** "2026-12-09 05:04" in local time. */
export function localTime(iso) {
  const d = new Date(iso);
  if (!iso || Number.isNaN(d.getTime())) return "an unknown time";
  const two = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`;
}

/** True while `darkforge run` waits to start a crashed engine again. */
export const restartPending = (r) => !!r && r.status === "crashed" && isObj(r.restart) && pidAlive(r.supervisorPid);

/**
 * run.json as it should be shown: a run whose engine is gone reads `stale` with the reason, never `running`,
 * and a crashed run that is about to be restarted says so. `r` defaults to the file; null when there is no run.
 */
export function runView(root, now = Date.now(), r = readRun(root)) {
  if (!r) return null;
  if (isActive(r) && isStale(r, now)) {
    const beat = typeof r.heartbeat === "string" && r.heartbeat ? r.heartbeat : "unknown";
    return {
      ...r,
      status: "stale",
      reason: `the engine (pid ${r.pid ?? "?"}) is gone without a reason; last heartbeat ${beat}. \`darkforge run\` continues from the open step`,
      endedAt: r.endedAt ?? (beat === "unknown" ? null : beat),
    };
  }
  if (restartPending(r)) return { ...r, reason: `${r.reason ?? "crashed"}; restart ${r.restart.n} of ${r.restart.max} at ${r.restart.at}` };
  return r;
}
