// Events of a run beyond the session stream: handoffs and gates, in .darkforge/runs/<runId>.jsonl.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export const HANDOFF_KINDS = ["code", "gate", "fix", "owner", "handoff", "chief"];
export const SESSION_EXITS = ["report", "timeout", "limit", "auth", "stopped", "crashed", "cap"];

const RUN_ID_RE = /^[A-Za-z0-9-]+$/;
const NODE_RE = /^(?:[a-z-]+|task:[A-Za-z0-9-]+)$/;
const LABEL_MAX = 80;

const logFile = (root, runId) => {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new Error(`invalid run id "${runId}"`);
  return path.join(root, ".darkforge", "runs", `${runId}.jsonl`);
};

/** Append one event line to the run log; `at` (ISO time) is added when missing. */
export function appendRunEvent(root, runId, event) {
  const file = logFile(root, runId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.appendFileSync(file, JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
}

/** A handoff between two nodes; its handoff kind is `hk` because `kind` names the event. */
export function handoffEvent({ from, to, kind, label, task }) {
  for (const n of [from, to]) if (typeof n !== "string" || !NODE_RE.test(n)) throw new Error(`invalid handoff node "${n}"`);
  if (!HANDOFF_KINDS.includes(kind)) throw new Error(`invalid handoff kind "${kind}"`);
  const text = String(label ?? "").replace(/\s+/g, " ").trim().slice(0, LABEL_MAX);
  const id = crypto.createHash("sha256").update([new Date().toISOString(), from, to, text, task ?? ""].join("|")).digest("hex").slice(0, 12);
  return { kind: "handoff", id, from, to, hk: kind, label: text, task };
}

/** The gate of a task started, passed or failed, with the short head it ran on. */
export function gateEvent({ task, state, head }) {
  if (!["start", "pass", "fail"].includes(state)) throw new Error(`invalid gate state "${state}"`);
  if (head !== null && !/^[0-9a-f]{7}$/.test(String(head))) throw new Error(`invalid gate head "${head}"`);
  return { kind: "gate", task, state, head };
}

/** Parsed lines of a run log: junk dropped, only the last `maxLines` lines kept. */
export function readRunEvents(root, runId, { maxLines = 20000 } = {}) {
  let text;
  try {
    text = fs.readFileSync(logFile(root, runId), "utf8");
  } catch {
    return [];
  }
  const out = [];
  for (const line of text.split("\n").filter(Boolean).slice(-maxLines)) {
    try {
      const o = JSON.parse(line);
      if (o !== null && typeof o === "object" && !Array.isArray(o)) out.push(o);
    } catch {
      // junk line
    }
  }
  return out;
}
