// The next step of a whole project (df run --all), from docs/roadmap.md and memory-bank/.
import fs from "node:fs";
import path from "node:path";
import { phasePlans, section } from "./dashboard.mjs";
import { phaseTask, progressRows } from "./next.mjs";
import { ROADMAP_PATH, readProject } from "./project.mjs";
import { openQuestions } from "./runmemory.mjs";

/** Every Q-NN under "## Waiting on owner", table rows and free-form lines (one id per line: the line's question). */
function waitingIds(root) {
  const text = fs.readFileSync(path.join(root, "memory-bank", "activeContext.md"), "utf8");
  return [...new Set(section(text, "## Waiting on owner").map((l) => l.match(/\bQ-\d+\b/)?.[0]).filter(Boolean))];
}

/**
 * The first phase in roadmap order that can do something gives the step. Left out: a reviewed phase (a P<N>R* row is
 * done), one with a Depends not reviewed, and one that an open question blocks (its "Blocked by", or P<N> in the
 * question's Blocks column). A phase whose open tasks are all set aside or blocked gives way to the next one.
 * A merge is waited for only when nothing else can run.
 * { kind: "plan", phase } | { kind: "task", phase, id } | { kind: "review", phase, id } | { kind: "waiting-merge", ids }
 * | { kind: "none", waiting: open question ids } | { kind: "done" }
 */
export function projectStep(root, { skipped = [] } = {}) {
  const roadmap = readProject(root)?.roadmap ?? [];
  // Without this an unreadable roadmap would read as "every phase is reviewed".
  if (!roadmap.length) throw new Error(`${ROADMAP_PATH} has no phase, or docs/spec.md is missing`);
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
  // The last cell only: a "|" inside the question's text must not make the text part of Blocks.
  const blocked = new Set(openQuestions(root).flatMap((q) => q.blocks.split("|").at(-1).toUpperCase().split(/[^A-Z0-9]+/)));
  const open = roadmap.filter((p) => !reviewed(p.n));
  if (!open.length) return { kind: "done" };

  const merging = [];
  for (const { n, depends, blockedBy } of open) {
    if (!depends.every(reviewed) || blocked.has(`P${n}`)) continue;
    if ((blockedBy.join(" ").match(/\bQ-\d+\b/g) ?? []).some((q) => waiting.includes(q))) continue;
    // A plan or review whose PR has not merged yet is not started a second time.
    const pending = [{ id: `P${n}`, status: status(`P${n}`) }, ...reviews(n)].filter((r) => r.status.includes("pending"));
    if (pending.length) {
      merging.push(...pending.map((r) => r.id));
      continue;
    }
    const plan = plans.find((p) => p.n === n);
    if (status(`P${n}`) !== "done" || !plan?.tasks.length) return { kind: "plan", phase: n };
    const next = phaseTask(root, plan, { skipped });
    if (next.kind === "task") return { kind: "task", phase: n, id: next.id };
    if (next.kind === "all-done") {
      const last = Math.max(0, ...reviews(n).map((r) => r.k));
      return { kind: "review", phase: n, id: `P${n}R${last ? last + 1 : ""}` };
    }
    if (next.kind === "waiting-merge") merging.push(...next.ids);
  }
  return merging.length ? { kind: "waiting-merge", ids: merging } : { kind: "none", waiting };
}
