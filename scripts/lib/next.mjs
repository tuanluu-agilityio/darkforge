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
 * Dependency cells that can never be satisfied: an open task naming something that is not a task (no plan
 * has it, progress.md has no row for it), e.g. "004, spike S1". [{ task, deps, file }], plan and table order.
 */
export function unknownDeps(root, plans = phasePlans(root), progress = progressRows(root)) {
  const known = new Set([...plans.flatMap((p) => p.tasks.map((t) => t.id)), ...progress.keys()]);
  const out = [];
  for (const p of plans) {
    for (const t of p.tasks) {
      if (progress.get(t.id) === "done") continue;
      const deps = t.deps.filter((d) => !known.has(d));
      if (deps.length) out.push({ task: t.id, deps, file: p.file });
    }
  }
  return out;
}

/** One line naming each unknown dependency and where to fix it. */
export function unknownDepsText(list) {
  const tasks = list.map((u) => `task ${u.task} depends on ${u.deps.map((d) => `"${d}"`).join(", ")}`).join("; ");
  const files = [...new Set(list.map((u) => u.file))].join(", ");
  return `${tasks}: not task ids, so these tasks can never run; fix the Depends column of ${files}`;
}

/**
 * The review `id` (P<N>R, P<N>R2, ...) when its progress.md row says `done` while a task of that phase's plan is not
 * done: the record a review that added fix tasks must not leave (they would never be picked). Checked for the review
 * being recorded only, so old rows of a phase closed long ago never block later work. { phase, review, open, file } or null.
 */
export function falseReview(root, id, plans = phasePlans(root), progress = progressRows(root)) {
  const m = /^P(\d+)R\d*$/i.exec(String(id ?? ""));
  if (!m) return null;
  const key = [...progress.keys()].find((k) => k.toLowerCase() === m[0].toLowerCase());
  if (!key || progress.get(key) !== "done") return null;
  const plan = plans.find((p) => String(p.n) === m[1]);
  if (!plan) return null;
  const open = plan.tasks.filter((x) => progress.get(x.id) !== "done").map((x) => x.id);
  return open.length ? { phase: plan.n, review: key, open, file: plan.file } : null;
}

/**
 * The next runnable task of the current phase: the lowest-numbered phase plan whose P<N> row is done
 * and that has no P<N>R* row done. In table order: not done, not skipped, dependencies all done
 * ("auto-merge pending" is not done), and no "Waiting on owner" row naming it. When nothing can run, `none`
 * carries the dependencies that are not task ids (unknownDeps), so the reason is not hidden.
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
  const none = { kind: "none", skipped: open.filter((t) => skip.has(t.id)).map((t) => t.id) };
  const unknown = unknownDeps(root, undefined, progress).filter((u) => u.file === phase.file);
  if (unknown.length) none.unknownDeps = unknown;
  return none;
}

/** One line for df task next. */
export function formatNext(r) {
  if (r.kind === "task") return `task ${r.id}`;
  if (r.kind === "waiting-merge") return `waiting-merge ${r.ids.join(" ")}`;
  if (r.kind === "phase-review") return `phase-review P${r.phase}`;
  if (r.kind === "none" && r.unknownDeps?.length) return `none (${unknownDepsText(r.unknownDeps)})`;
  return r.kind;
}
