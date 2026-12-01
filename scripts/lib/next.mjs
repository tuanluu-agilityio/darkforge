// The single "next task" rule, shared by the manual next-task skill and the run engine (df task next).
import fs from "node:fs";
import path from "node:path";
import { phasePlans, tableRows } from "./dashboard.mjs";
import { blockingQuestions } from "./flow.mjs";

const read = (file) => {
  try {
    return fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "");
  } catch {
    return null;
  }
};

/** Task ids skipped by the active run (.darkforge/run.json), or [] when no run is active. */
export function runSkipped(root) {
  try {
    const run = JSON.parse(read(path.join(root, ".darkforge", "run.json")) ?? "null");
    if (!run || !["running", "stopping"].includes(run.status) || !Array.isArray(run.skipped)) return [];
    return run.skipped.map((s) => (typeof s === "string" ? s : s?.task)).filter((s) => typeof s === "string");
  } catch {
    return [];
  }
}

/** progress.md: task id -> lowercase status. */
function progressRows(root) {
  const rows = new Map();
  for (const r of tableRows((read(path.join(root, "memory-bank", "progress.md")) ?? "").split(/\r?\n/))) {
    if (r.task) rows.set(r.task, (r.status ?? "").trim().toLowerCase());
  }
  return rows;
}

/**
 * The next runnable task of the current phase: the lowest-numbered phase plan whose P<N> row is done
 * and that has no P<N>R* row done. In table order: not done, not skipped, dependencies all done
 * ("auto-merge pending" is not done), and no "Waiting on owner" row naming it.
 */
export function nextTask(root, { skipped } = {}) {
  const skip = new Set(skipped ?? runSkipped(root));
  const progress = progressRows(root);
  const isDone = (id) => progress.get(id) === "done";
  const reviewed = (n) => [...progress].some(([id, s]) => new RegExp(`^P${n}R\\d*$`, "i").test(id) && s === "done");
  const phase = phasePlans(root).find((p) => isDone(`P${p.n}`) && !reviewed(p.n));
  if (!phase || !phase.tasks.length) return { kind: "plan" };

  const open = phase.tasks.filter((t) => !isDone(t.id));
  if (!open.length) return { kind: "phase-review", phase: phase.n };
  for (const t of open) {
    if (skip.has(t.id) || progress.get(t.id)?.includes("pending")) continue;
    if (!t.deps.every(isDone)) continue;
    if (blockingQuestions(root, t.id).length) continue;
    return { kind: "task", id: t.id };
  }
  const pending = open.filter((t) => progress.get(t.id)?.includes("pending")).map((t) => t.id);
  if (pending.length) return { kind: "waiting-merge", ids: pending };
  return { kind: "none", skipped: open.filter((t) => skip.has(t.id)).map((t) => t.id) };
}

/** One line for df task next. */
export function formatNext(r) {
  if (r.kind === "task") return `task ${r.id}`;
  if (r.kind === "waiting-merge") return `waiting-merge ${r.ids.join(" ")}`;
  if (r.kind === "phase-review") return `phase-review P${r.phase}`;
  return r.kind;
}
