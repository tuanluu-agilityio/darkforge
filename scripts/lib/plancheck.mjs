// What Node checks in a phase plan written by a manager session: the plan, its packages, and what else was changed.
import fs from "node:fs";
import { loadConfig } from "./config.mjs";
import { phasePlans } from "./dashboard.mjs";
import { run as exec } from "./exec.mjs";
import { checkPackage } from "./flow.mjs";
import { lintMemory } from "./memory.mjs";
import { progressRows, unknownDeps } from "./next.mjs";
import { oneLine } from "./sessionlimits.mjs";
import { ID_RE, SLUG_RE } from "./task.mjs";

const AGENTS = new URL("../../agents/", import.meta.url);
export const PLAN_PATHS = ["docs/plans/", "docs/tasks/"];

export const outputLines = (r) => r.stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

/** Names of the local and remote-tracking task branches, from "task/" on. */
export const taskBranches = (root) =>
  outputLines(exec("git", ["for-each-ref", "--format=%(refname)", "refs/heads", "refs/remotes"], { cwd: root }))
    .map((ref) => ref.match(/^refs\/(?:heads|remotes\/.+?)\/(task\/.+)$/)?.[1])
    .filter(Boolean);

/**
 * Paths under docs/plans and docs/tasks that were changed on this branch since `from`, committed or not, and are not as
 * a base has them. Base updates merged in meanwhile do not count: only the branch's own commits are looked at, and a
 * path must differ from the newest commit of each base (local, remote) that the branch contains.
 */
function ownChanges(root, from, { remote, baseBranch }) {
  const git = (...args) => {
    const r = exec("git", args, { cwd: root });
    if (r.code !== 0) throw new Error(`git ${args[0]} failed: ${oneLine(r.stderr)}`);
    return r.stdout;
  };
  const paths = (...args) => git(...args, "--", ...PLAN_PATHS).split("\0").map((p) => p.trim()).filter(Boolean);
  const differs = (ref) => paths("diff", "--name-only", "--no-renames", "-z", ref);
  const isAncestor = (a, b) => exec("git", ["merge-base", "--is-ancestor", a, b], { cwd: root }).code === 0;
  const bases = [`refs/heads/${baseBranch}`, ...(remote ? [`refs/remotes/${remote}/${baseBranch}`] : [])].filter(
    (ref) => exec("git", ["rev-parse", "--verify", "-q", ref], { cwd: root }).code === 0,
  );
  const contained = [...new Set(bases.map((ref) => git("merge-base", ref, "HEAD").trim()))];
  const newest = contained.filter((a) => !contained.some((b) => b !== a && isAncestor(a, b)));
  const untracked = paths("ls-files", "-o", "--exclude-standard", "-z");
  // A merge that fast-forwarded put the base's commits on the first-parent line: they are the base's all the same.
  const committed = paths("log", "--first-parent", "--no-merges", "--format=", "--name-only", "--no-renames", "-z", "HEAD", "--not", from, ...bases);
  const asBase = newest.map((ref) => new Set([...differs(ref), ...untracked]));
  return [...new Set([...committed, ...differs("HEAD"), ...untracked])].filter((p) => asBase.every((s) => s.has(p))).sort();
}

/**
 * Why the plan of phase n cannot be run yet; [] when it can. With `from`, the commit the manager's branch started from,
 * only the phase's plan file and the packages it lists may have been changed under docs/plans and docs/tasks. While the phase is not recorded as planned, a task id that
 * has a progress row or a branch is taken; afterwards the phase's own tasks have them.
 */
export function planProblems(root, n, from = null) {
  const loaded = loadConfig(root);
  if (!loaded.ok) return [loaded.error];
  const plans = phasePlans(root);
  const own = plans.filter((p) => p.n === n);
  if (!own.length) return [`no plan file docs/plans/phase-${n}-<slug>.md`];
  if (own.length > 1) return [`more than one plan file for phase ${n}: ${own.map((p) => p.file).join(", ")}`];
  const [plan] = own;
  const problems = plan.tasks.length ? [] : [`${plan.file}: no task in the table under "## Tasks"`];
  const progress = progressRows(root);
  const planned = progress.get(`P${n}`)?.status === "done";
  const branches = taskBranches(root);
  const seen = new Set();
  for (const { id } of plan.tasks) {
    const bad = (why) => problems.push(`${plan.file}: task ${id}: ${why}`);
    if (!ID_RE.test(id) || /^(P\d+(A|R\d*)?|RM\d+)$/i.test(id)) {
      problems.push(`${plan.file}: "${id}" cannot be a task id; use the next free number, three digits`);
      continue;
    }
    const other = plans.find((p) => p !== plan && p.tasks.some((t) => t.id === id));
    if (seen.has(id)) bad("the id is used twice");
    else if (other) bad(`the id is used in ${other.file}`);
    else if (!planned && (progress.has(id) || branches.some((b) => b.startsWith(`task/${id}-`)))) bad("the id was used before; take the next free number");
    seen.add(id);
    const pkg = checkPackage(root, id, loaded.config);
    if (pkg.error) {
      bad(pkg.error);
      continue;
    }
    if (!SLUG_RE.test(pkg.slug)) bad(`the package name needs lowercase words joined by single hyphens after the id (got "${pkg.slug}")`);
    for (const { agent } of [pkg.implementer, pkg.reviewer]) if (!fs.existsSync(new URL(`${agent}.md`, AGENTS))) bad(`there is no agent "${agent}"`);
  }
  const listed = (p) => p === plan.file || plan.tasks.some(({ id }) => id && p.startsWith(`docs/tasks/${id}-`) && p.endsWith(".md"));
  for (const p of from ? ownChanges(root, from, loaded.config.git) : []) {
    if (!listed(p)) problems.push(`${p}: not part of the plan of phase ${n}; put it back as it was, or remove it if it is new`);
  }
  for (const u of unknownDeps(root, plans, progress).filter((x) => x.file === plan.file)) {
    problems.push(`${plan.file}: task ${u.task}: depends on ${u.deps.map((d) => `"${d}"`).join(", ")}; the Depends column takes task ids or "none"`);
  }
  return problems;
}

/**
 * Memory-lint problems that would refuse the merge of phase n's plan and that its manager cannot fix. Left out: rule 4
 * (the row of the active step, which Node writes once the plan is approved) and what planProblems reports itself.
 */
export function memoryProblems(root, n) {
  const own = phasePlans(root).filter((p) => p.n === n).map((p) => `${p.file}: `);
  return lintMemory(root).problems.filter((p) => !p.endsWith("(rule 4)") && !(p.endsWith("(rule 5)") && own.some((f) => p.startsWith(f))));
}
