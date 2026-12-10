// df run between tasks: being on an up-to-date base branch, and the cleanup for PRs that GitHub merges later.
import fs from "node:fs";
import path from "node:path";
import { syncBase } from "./basesync.mjs";
import { tableRows } from "./dashboard.mjs";
import { findPackage } from "./flow.mjs";
import { progressRows, prOpen } from "./next.mjs";
import { markDone } from "./runmemory.mjs";
import { oneLine } from "./sessionlimits.mjs";
import { run as exec } from "./exec.mjs";
import { DIRTY_PATHSPEC } from "./gate.mjs";
import { readState, writeState } from "./state.mjs";
import { landPr, mergedLocally } from "./task.mjs";

const lastLine = (s) => oneLine(String(s).split("\n").filter((l) => l.trim()).at(-1), 500);

/** The one local branch of a task, or null. */
function branchOf(root, id) {
  const r = exec("git", ["for-each-ref", "--format=%(refname:short)", `refs/heads/task/${id}-*`], { cwd: root });
  const names = r.stdout.split(/\r?\n/).filter(Boolean);
  return r.code === 0 && names.length === 1 ? names[0] : null;
}

/**
 * The last engine died while it merged or parked the branch of its open step `c` (run.current): the base is checked out,
 * with the step still active or its local merge not pushed. Go back to the branch, so that the step goes on there; a merge
 * that has landed is not made again (mergedLocally). With uncommitted changes nothing is done.
 */
export function backToBranch(root, git, c) {
  const { task } = readState(root);
  if (!c?.task || c.kind === "merge" || (task !== c.task && !(task === null && c.step === "finish" && !(git.remote && git.prFlow)))) return;
  if (exec("git", ["branch", "--show-current"], { cwd: root }).stdout.trim() !== git.baseBranch) return;
  const branch = branchOf(root, c.task);
  if (!branch || (task === null && !mergedLocally(root, git.baseBranch, `refs/heads/${branch}`))) return;
  const dirty = exec("git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC], { cwd: root });
  if (dirty.code !== 0 || dirty.stdout.trim()) return;
  if (exec("git", ["switch", branch], { cwd: root }).code === 0 && task === null) writeState(root, { task: c.task, phase: "orchestrator", lastTask: null });
}

/**
 * ctx, from the engine: root, git (config), shared (the base is the remote's), git1, currentBranch, commitOnBase,
 * prMerged, getRun, save, forgetSecurity(ids) for tasks that have merged; fail(message) makes the error that stops the run.
 */
export function prLanding({ root, git, shared, git1, currentBranch, commitOnBase, prMerged, getRun, save, forgetSecurity, onMerged = () => {}, fail }) {
  const toBase = () => {
    if (currentBranch() === git.baseBranch) return;
    const r = git1(["switch", git.baseBranch]);
    if (r.code !== 0) throw fail(`cannot switch to ${git.baseBranch}: ${oneLine(r.stderr, 500)}`);
  };
  const updateBase = () => {
    toBase();
    const r = shared ? syncBase(root, git.remote, git.baseBranch) : { ok: true };
    if (!r.ok) throw fail(lastLine(r.message));
  };
  /** landPr, with its failure as a stop. True when the PR has merged; a row written as pending is then done. */
  const land = (pr) => {
    const r = landPr(root, pr);
    if (r && !r.ok) throw fail(lastLine(r.message));
    if (r) {
      forgetSecurity([pr.id]);
      onMerged([pr.id]);
    }
    if (r && progressRows(root).get(pr.id)?.status.includes("pending")) {
      markDone(root, [pr.id]);
      commitOnBase(["memory-bank"], `docs: ${pr.id} merged`);
    }
    return !!r;
  };
  const otherPending = (pr) => getRun().pending.filter((x) => x.branch !== pr.branch);

  /** Settle the PRs left to auto-merge that have merged; forget one the owner gave up. True when one had merged. */
  const settlePending = () => {
    let any = false;
    for (const pr of getRun().pending) {
      const merged = land(pr);
      any ||= merged;
      if (merged || !prOpen(root, pr)) save({ pending: otherPending(pr) });
    }
    return any;
  };

  /** Be on the base, with every PR that has merged. */
  const settleBase = () => {
    toBase();
    settlePending();
    updateBase();
  };

  /**
   * With no task active, leave the task branch that mergeTask keeps checked out after it enabled auto-merge: what is
   * recorded between tasks belongs on the base. The base lacks that task's row until the PR merges, so the PR is noted.
   * The same when the last engine died on the base while it finished `c` (its run.current): the local base may be old.
   */
  const leaveTaskBranch = (c) => {
    const st = readState(root);
    if (st.task !== null) return;
    const on = currentBranch();
    const finishing = shared && git.prFlow && c?.step === "finish" && c.kind !== "merge" ? c.task : null;
    if (!on.startsWith("task/") && !(finishing && on === git.baseBranch)) return;
    const branch = on.startsWith("task/") ? on : branchOf(root, finishing);
    const id = branch?.match(/^task\/([A-Za-z0-9]+)-/)?.[1];
    if (id && shared && git.prFlow && (finishing === id || st.lastTask === id || progressRows(root).get(id)?.status.includes("pending"))) {
      const pr = { id, branch, head: git1(["rev-parse", branch]).stdout.trim() };
      save({ pending: [...otherPending(pr), pr] });
    }
    settleBase();
  };

  /** The PRs of progress rows on the base that still say pending. True when one has merged. */
  const settleRows = (ids) => {
    const rows = tableRows(fs.readFileSync(path.join(root, "memory-bank", "progress.md"), "utf8").split(/\r?\n/));
    const merged = [];
    for (const id of ids) {
      const p = findPackage(root, id);
      const branch = p.error ? rows.findLast((r) => r.task === id)?.branch : `task/${id}-${p.slug}`;
      if (!branch?.startsWith("task/") || !prMerged(branch)) continue;
      const head = git1(["rev-parse", "--verify", "-q", `refs/heads/${branch}`]).stdout.trim();
      if (head && shared && git.prFlow) land({ id, branch, head });
      merged.push(id);
    }
    if (!merged.length) return false;
    forgetSecurity(merged);
    onMerged(merged);
    updateBase();
    save({ pending: getRun().pending.filter((pr) => !merged.includes(pr.id)) });
    markDone(root, merged);
    commitOnBase(["memory-bank"], `docs: ${merged.join(", ")} merged`);
    return true;
  };

  return { toBase, land, otherPending, settlePending, settleBase, leaveTaskBranch, settleRows };
}
