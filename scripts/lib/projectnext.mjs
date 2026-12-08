// The next step of a whole project (df run --all), from docs/roadmap.md and memory-bank/.
import fs from "node:fs";
import path from "node:path";
import { phasePlans, section } from "./dashboard.mjs";
import { phaseTask, progressRows, unknownDeps } from "./next.mjs";
import { ROADMAP_PATH, lintProject, readProject } from "./project.mjs";
import { openQuestions } from "./runmemory.mjs";

/** Every Q-NN under "## Waiting on owner", table rows and free-form lines (one id per line: the line's question). */
export function waitingIds(root) {
  const text = fs.readFileSync(path.join(root, "memory-bank", "activeContext.md"), "utf8");
  return [...new Set(section(text, "## Waiting on owner").map((l) => l.match(/\bQ-\d+\b/)?.[0]).filter(Boolean))];
}

/** The ids in a question's Blocks. The last cell only: a "|" inside the question's text must not make the text part of it. */
const blockedIds = (q) => q.blocks.split("|").at(-1).split(/[^A-Za-z0-9]+/);

/** Phases set aside by an open question that names P<n> or P<n>R* in its Blocks column: [{ n, id }]. */
export const waitingPhases = (root) =>
  openQuestions(root).flatMap((q) => blockedIds(q).flatMap((b) => (/^P\d+(R\d*)?$/i.test(b) ? [{ n: Number(b.match(/\d+/)[0]), id: q.id }] : [])));

/**
 * The first phase in roadmap order that can do something gives the step. Left out: a phase with a Depends not reviewed
 * (a P<N>R* row is done), and one that an open question blocks (its "Blocked by", or P<N> or P<N>R* in the question's
 * Blocks column) or whose P<N> or P<N>R* is in `skipped`. A phase whose open tasks are all set aside or blocked gives
 * way to the next one. A reviewed phase only offers tasks added after its review (the owner rejected an automatic
 * decision); it stays reviewed. A merge is waited for only when nothing else can run.
 * { kind: "plan", phase } | { kind: "task", phase, id } | { kind: "review", phase, id } | { kind: "waiting-merge", ids }
 * | { kind: "none", waiting: open question ids, unknownDeps? (as in nextTask) } | { kind: "done" }
 * Throws when the roadmap is missing or does not pass lintProject: a phase or Depends read wrongly would be built too
 * early or never.
 */
export function projectStep(root, { skipped = [] } = {}) {
  const roadmap = readProject(root)?.roadmap ?? [];
  if (!roadmap.length) throw new Error(`${ROADMAP_PATH} has no phase, or docs/spec.md is missing`);
  const [problem] = lintProject(root);
  if (problem) throw new Error(problem);

  const progress = progressRows(root);
  const plans = phasePlans(root);
  const status = (id) => progress.get(id)?.status ?? "";
  /** The phase's review rows: [{ id, k, status }], k = 1 for P<N>R. */
  const reviews = (n) =>
    [...progress].flatMap(([id, r]) => {
      const m = id.match(new RegExp(`^P${n}R(\\d*)$`, "i"));
      return m ? [{ id, k: Number(m[1] || 1), status: r.status }] : [];
    });
  const reviewed = (n) => reviews(n).some((r) => r.status === "done");

  const waiting = waitingIds(root);
  const named = [...skipped, ...openQuestions(root).flatMap(blockedIds)];
  const blocked = ({ n, blockedBy }) =>
    named.some((id) => new RegExp(`^P${n}(R\\d*)?$`, "i").test(id)) || (blockedBy.join(" ").match(/\bQ-\d+\b/g) ?? []).some((q) => waiting.includes(q));

  const merging = [];
  const stuck = []; // plan files whose open tasks cannot run
  let finished = 0;
  for (const p of roadmap) {
    const { n } = p;
    const isReviewed = reviewed(n);
    const plan = plans.find((x) => x.n === n);
    const next = plan?.tasks.length ? phaseTask(root, plan, { skipped }) : null;
    if (isReviewed && (!next || next.kind === "all-done")) {
      finished++;
      continue;
    }
    if (blocked(p)) continue;
    if (!isReviewed) {
      if (!p.depends.every(reviewed)) continue;
      // A plan or review whose PR has not merged yet is not started a second time.
      const pending = [{ id: `P${n}`, status: status(`P${n}`) }, ...reviews(n)].filter((r) => r.status.includes("pending"));
      if (pending.length) {
        merging.push(...pending.map((r) => r.id));
        continue;
      }
      if (status(`P${n}`) !== "done" || !next) return { kind: "plan", phase: n };
    }
    if (next.kind === "task") return { kind: "task", phase: n, id: next.id };
    if (next.kind === "all-done") {
      const last = Math.max(0, ...reviews(n).map((r) => r.k));
      return { kind: "review", phase: n, id: `P${n}R${last ? last + 1 : ""}` };
    }
    if (next.kind === "waiting-merge") merging.push(...next.ids);
    else stuck.push(plan.file);
  }
  if (finished === roadmap.length) return { kind: "done" };
  if (merging.length) return { kind: "waiting-merge", ids: merging };
  const unknown = unknownDeps(root, plans, progress).filter((u) => stuck.includes(u.file));
  return { kind: "none", waiting, ...(unknown.length ? { unknownDeps: unknown } : {}) };
}
