// The single "next task" rule, shared by the manual next-task skill and the run engine (df task next).
import fs from "node:fs";
import path from "node:path";
import { phasePlans, tableRows } from "./dashboard.mjs";
import { run as exec } from "./exec.mjs";
import { blockingQuestions } from "./flow.mjs";
import { isActive } from "./runfile.mjs";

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
    if (!isActive(run) || !Array.isArray(run.skipped)) return [];
    return run.skipped.map((s) => (typeof s === "string" ? s : s?.task)).filter((s) => typeof s === "string");
  } catch {
    return [];
  }
}

/**
 * A PR { branch, head } is waited for while its local branch is as it was pushed, by the run (`head`) or later by the
 * owner (the remote branch): deleting the branch or committing to it gives the PR up.
 */
export function prOpen(root, { branch, head }) {
  const refs = exec("git", ["for-each-ref", "--format=%(objectname) %(refname)", `refs/heads/${branch}`, `refs/remotes/*/${branch}`], { cwd: root }).stdout;
  const tips = refs.split(/\r?\n/).filter(Boolean).map((l) => l.split(" "));
  const tip = tips.find(([, ref]) => ref === `refs/heads/${branch}`)?.[0];
  return !!tip && (tip === head || tips.some(([sha, ref]) => sha === tip && ref.startsWith("refs/remotes/")));
}

/** Ids of tasks whose PR a run left to auto-merge (run.json `pending`): their rows reach the base only with the merge. */
function runPending(root) {
  try {
    const list = JSON.parse(read(path.join(root, ".darkforge", "run.json")) ?? "null")?.pending;
    return Array.isArray(list) ? list.filter((pr) => prOpen(root, pr)).map((pr) => pr.id) : [];
  } catch {
    return [];
  }
}

// ---------- memory-bank/archive/phase-<n>.md: rows of reviewed phases, in the tables they came from ----------

const ARCHIVE_FILE = /^phase-(\d+)\.md$/;
const ARCHIVED = { progress: ["task", "branch", "status"], decisions: ["id", "date", "decision"] };

/** The archive files' texts, in phase order; [] without an archive. */
export function archiveTexts(root) {
  const dir = path.join(root, "memory-bank", "archive");
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => ARCHIVE_FILE.test(n));
  } catch {
    return [];
  }
  const number = (n) => Number(n.match(ARCHIVE_FILE)[1]);
  return names.sort((a, b) => number(a) - number(b)).map((n) => read(path.join(dir, n)) ?? "");
}

/**
 * The tables of one kind ("progress" or "decisions") in archive texts, each as its lines: header, then rows. A file
 * holds both kinds and chief-log text, so a table starts at a header with that kind's columns and ends at other text.
 */
function archivedTables(texts, kind) {
  const isRow = (l) => /^\|.*\|$/.test(l);
  const isRule = (l) => /^\|[\s:|-]+\|$/.test(l);
  const tables = [];
  for (const text of texts) {
    const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    let table = null;
    lines.forEach((l, i) => {
      if (isRule(l)) return;
      if (!isRow(l)) table = null;
      else if (isRule(lines[i + 1] ?? "")) {
        const head = l.split("|").map((c) => c.trim().toLowerCase());
        table = ARCHIVED[kind].every((c) => head.includes(c)) ? [l] : null;
        if (table) tables.push(table);
      } else table?.push(l);
    });
  }
  return tables;
}

/** The row lines of those tables, without headers. */
export const archivedLines = (texts, kind) => archivedTables(texts, kind).flatMap((t) => t.slice(1));

/**
 * Task id -> { status (lowercase), tokens, model } from progress.md and the archive. A row in progress.md wins, with
 * one exception: a "pending" row of a task archived as done is a copy from before its PR merged, brought back by a
 * merge of an old branch.
 */
export function progressRows(root) {
  const rows = new Map();
  const add = (lines, keep = () => false) => {
    for (const r of tableRows(lines)) {
      const status = (r.status ?? "").trim().toLowerCase();
      if (r.task && !keep(r.task, status)) rows.set(r.task, { status, tokens: r.tokens ?? "", model: r.model ?? "" });
    }
  };
  for (const table of archivedTables(archiveTexts(root), "progress")) add(table);
  const archivedDone = new Set([...rows].filter(([, r]) => r.status === "done").map(([id]) => id));
  add((read(path.join(root, "memory-bank", "progress.md")) ?? "").split(/\r?\n/), (id, status) => archivedDone.has(id) && status.includes("pending"));
  return rows;
}

/**
 * Dependency cells that can never be satisfied: an open task naming something that is not a task (no plan
 * has it, progress.md and the archive have no row for it), e.g. "004, spike S1". [{ task, deps, file }], plan and table order.
 */
export function unknownDeps(root, plans = phasePlans(root), progress = progressRows(root)) {
  const known = new Set([...plans.flatMap((p) => p.tasks.map((t) => t.id)), ...progress.keys()]);
  const out = [];
  for (const p of plans) {
    for (const t of p.tasks) {
      if (progress.get(t.id)?.status === "done") continue;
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
  if (!key || progress.get(key).status !== "done") return null;
  const plan = plans.find((p) => String(p.n) === m[1]);
  if (!plan) return null;
  const open = plan.tasks.filter((x) => progress.get(x.id)?.status !== "done").map((x) => x.id);
  return open.length ? { phase: plan.n, review: key, open, file: plan.file } : null;
}

/**
 * The next runnable task of one phase plan. In table order: not done, not skipped, dependencies all done
 * ("auto-merge pending" is not done), and no "Waiting on owner" row naming it. `pending`: ids that count as pending
 * without a row.
 * { kind: "task", id } | { kind: "all-done" } | { kind: "waiting-merge", ids } | { kind: "none" }
 */
export function phaseTask(root, plan, { skipped = [], pending = [] } = {}) {
  const progress = progressRows(root);
  const isDone = (id) => progress.get(id)?.status === "done";
  const isPending = (id) => pending.includes(id) || !!progress.get(id)?.status.includes("pending");
  const open = plan.tasks.filter((t) => !isDone(t.id));
  if (!open.length) return { kind: "all-done" };
  for (const t of open) {
    if (skipped.includes(t.id) || isPending(t.id)) continue;
    if (!t.deps.every(isDone)) continue;
    if (blockingQuestions(root, t.id).length) continue;
    return { kind: "task", id: t.id };
  }
  const ids = open.filter((t) => isPending(t.id)).map((t) => t.id);
  return ids.length ? { kind: "waiting-merge", ids } : { kind: "none" };
}

/**
 * phaseTask of the current phase: the lowest-numbered phase plan whose P<N> row is done and that has no P<N>R* row
 * done. When nothing can run, `none` carries the skipped tasks and the dependencies that are not task ids
 * (unknownDeps), so the reason is not hidden.
 */
export function nextTask(root, { skipped } = {}) {
  const skip = skipped ?? runSkipped(root);
  const progress = progressRows(root);
  const isDone = (id) => progress.get(id)?.status === "done";
  const reviewed = (n) => [...progress].some(([id, r]) => new RegExp(`^P${n}R\\d*$`, "i").test(id) && r.status === "done");
  const phase = phasePlans(root).find((p) => isDone(`P${p.n}`) && !reviewed(p.n));
  if (!phase || !phase.tasks.length) return { kind: "plan" };

  const next = phaseTask(root, phase, { skipped: skip, pending: runPending(root) });
  if (next.kind === "all-done") return { kind: "phase-review", phase: phase.n };
  if (next.kind !== "none") return next;
  const none = { kind: "none", skipped: phase.tasks.filter((t) => !isDone(t.id) && skip.includes(t.id)).map((t) => t.id) };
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
