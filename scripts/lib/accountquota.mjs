// The plan's usage windows belong to the Claude account, not to one project. Every run engine writes the latest
// reading it sees to one file in the owner's home, so the dashboard of any project shows the newest one known.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { writeFileAtomic } from "./atomic.mjs";

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const num = (v) => (Number.isFinite(v) ? v : null);

/** ~/.darkforge/quota.json, or under DARKFORGE_HOME when it is set (tests). */
export const accountQuotaFile = () => path.join(process.env.DARKFORGE_HOME || os.homedir(), ".darkforge", "quota.json");

/**
 * One reading from a quota event, a run's saved quota or the account file:
 * { at, status, project, fiveHour: { used, resetsAt } | null, sevenDay: … }. resetsAt is in epoch seconds.
 * An older event has no windows: its 5h window takes the event's own reset time. Null without a time or a window.
 */
export function quotaReading(q, project = null) {
  if (!isObj(q) || !Number.isFinite(Date.parse(q.at ?? ""))) return null;
  const w = isObj(q.windows) ? q.windows : {};
  const win = (v, used, reset) => {
    const u = num(isObj(v) ? v.used : null) ?? num(used);
    return u === null ? null : { used: u, resetsAt: num(isObj(v) ? v.resetsAt : null) ?? reset };
  };
  const fiveHour = isObj(q.fiveHour) ? win(q.fiveHour) : win(w.fiveHour, q.fiveHour, num(q.resetsAt));
  const sevenDay = isObj(q.sevenDay) ? win(q.sevenDay) : win(w.sevenDay, q.sevenDay, null);
  if (!fiveHour && !sevenDay) return null;
  return { at: q.at, status: typeof q.status === "string" ? q.status : "unknown", project: typeof (q.project ?? project) === "string" ? (q.project ?? project) : null, fiveHour, sevenDay };
}

/** The latest of the readings; null when there is none. */
export function freshestQuota(readings) {
  return readings.filter(Boolean).reduce((a, b) => (!a || Date.parse(b.at) > Date.parse(a.at) ? b : a), null);
}

export function readAccountQuota(file = accountQuotaFile()) {
  try {
    return quotaReading(JSON.parse(fs.readFileSync(file, "utf8")));
  } catch {
    return null;
  }
}

/** Store the reading unless the file holds a newer one. Best effort: false when nothing was written. */
export function writeAccountQuota(reading, file = accountQuotaFile()) {
  if (!reading) return false;
  const have = readAccountQuota(file);
  if (have && Date.parse(have.at) >= Date.parse(reading.at)) return false;
  try {
    writeFileAtomic(file, JSON.stringify(reading, null, 2) + "\n");
    return true;
  } catch {
    return false;
  }
}
