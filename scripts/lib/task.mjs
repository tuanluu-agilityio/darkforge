// Task start and merge: the git/gh sequence around one task branch.
// merge is the last safety net before code lands on the base branch: every precondition is
// checked before any push, PR or merge command, and any failing step stops the sequence.
import { syncBase } from "./basesync.mjs";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { run } from "./exec.mjs";
import { DIRTY_PATHSPEC, gateFresh } from "./gate.mjs";
import { lintMemory } from "./memory.mjs";
import { writeState } from "./state.mjs";

export const ID_RE = /^[A-Za-z0-9]+$/;
export const SLUG_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MEMORY_FILES = ["memory-bank/progress.md", "memory-bank/activeContext.md"];
const NO_REQUIRED_RE = /no required checks/i;
const NO_CHECKS_RE = /no checks reported/i;
const CHECK_RETRIES = 3;
const CHECK_RETRY_MS = 10_000;

const realSleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
let sleep = realSleep;
/** Replace the synchronous sleep used between CI-check retries (tests). */
export function setSleep(fn) {
  sleep = fn;
}
export function resetSleep() {
  sleep = realSleep;
}

class Stop extends Error {}

const fail = (message) => ({ ok: false, message });
const output = (r) => [r.stdout, r.stderr].map((s) => (s ?? "").trim()).filter(Boolean).join("\n");

/** Run a git/gh step; a non-zero exit throws Stop with the step and its output. */
function step(root, cmd, args) {
  const r = run(cmd, args, { cwd: root });
  if (r.code !== 0) {
    const detail = output(r) || `exit ${r.code}`;
    throw new Stop(`${cmd} ${args[0]}${args[1] && !args[1].startsWith("-") ? " " + args[1] : ""} failed:\n${detail}`);
  }
  return r;
}

/** Git settings; noPush (df run without push permission) works as if there were no remote: local base, no fetch/pull/push. */
function config(root, { noPush = false } = {}) {
  const loaded = loadConfig(root);
  if (!loaded.ok) throw new Stop(loaded.error);
  const git = { ...loaded.config.git };
  if (noPush && git.prFlow && git.remote) throw new Stop("noPush cannot be used with git.prFlow: a PR needs a push; allow push for the run");
  // These values become git/gh arguments: refuse anything git could read as an option.
  const bad = (v) => typeof v !== "string" || v === "" || v.startsWith("-");
  if (bad(git.baseBranch)) {
    throw new Stop(`invalid git.baseBranch "${git.baseBranch}" in .darkforge/config.json: must be non-empty and not start with "-"`);
  }
  if (git.remote !== null && bad(git.remote)) {
    throw new Stop(`invalid git.remote "${git.remote}" in .darkforge/config.json: must be null, or non-empty and not start with "-"`);
  }
  if (noPush) git.remote = null;
  return git;
}

/** The branches that carry only documents: a phase plan, and a roadmap change of a whole-project run. */
const PLAN_BRANCH_RE = /^task\/(P\d+-plan|RM\d+-roadmap)$/i;
const PLAN_DIRS = ["docs/", "memory-bank/"];
/** The project approval branch (darkforge project approve): Node, never a model session, writes these two files there. */
const APPROVE_BRANCH_RE = /^task\/P0A-approve$/i;
const APPROVE_FILES = [".darkforge/approval.json", ".darkforge/config.json"];

/** git's spelling of a configured path: forward slashes, no leading "./". */
const gitPath = (p) => String(p).replace(/\\/g, "/").replace(/^(\.\/)+/, "");

/**
 * Changed paths a plan branch may not touch: anything outside docs/, memory-bank/ and the
 * constraints file (and the paths in `extra`). Keeps prototype and spike code from reaching the base through a plan.
 */
export function planBranchViolations(changed, constraintsPath, extra = []) {
  const constraints = gitPath(constraintsPath);
  return changed.filter((p) => p !== "" && p !== constraints && !extra.includes(p) && !PLAN_DIRS.some((d) => p.startsWith(d)));
}

function validId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new Stop(`invalid id "${id ?? ""}": use letters and digits only`);
}

/** Ids used again for every project plan and approval, with the slug of their branch. */
export const REUSED_IDS = { P0: "plan", P0A: "approve" };

/**
 * What to do with the existing local branch of a reused id: "fresh" (its work is on the base: start again from
 * there) or "continue" (it may hold unmerged or uncommitted work). An empty branch counts as fresh when clean.
 */
function reusedBranch(root, git, branch, from, dirty) {
  const ref = `refs/heads/${branch}`;
  // Squash and rebase merges leave the branch off the base's history: ask for a merged PR with exactly this head.
  if (git.prFlow && git.remote && mergedPr(root, git, branch, step(root, "git", ["rev-parse", ref]).stdout.trim())) return "fresh";
  const onBase = run("git", ["merge-base", "--is-ancestor", ref, from], { cwd: root }).code === 0;
  const current = step(root, "git", ["branch", "--show-current"]).stdout.trim() === branch;
  return onBase && !(current && dirty) ? "fresh" : "continue";
}

/**
 * Create task/<id>-<slug> from the (remote) base branch and mark the task active. The branch of a reused id
 * (REUSED_IDS) may already exist: merged, it is started again from the base; unmerged, it is continued,
 * or refused with `resume: false`.
 */
export function startTask(root, id, slug, { noPush = false, resume = true } = {}) {
  try {
    validId(id);
    if (typeof slug !== "string" || !SLUG_RE.test(slug)) {
      throw new Stop(`invalid slug "${slug ?? ""}": use lowercase words joined by single hyphens`);
    }
    const git = config(root, { noPush });
    const branch = `task/${id}-${slug}`;
    const reused = Object.hasOwn(REUSED_IDS, id) && REUSED_IDS[id] === slug;

    const status = step(root, "git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC]);
    const dirty = status.stdout.trim() !== "";
    const needClean = () => {
      if (dirty) throw new Stop(`working tree has uncommitted changes; commit or stash them first:\n${status.stdout.trimEnd()}`);
    };
    if (!reused) needClean();

    if (git.remote) step(root, "git", ["fetch", "--prune", git.remote]);
    const local = step(root, "git", ["branch", "--list", `task/${id}-*`]).stdout.trim();
    const remote = git.remote ? step(root, "git", ["branch", "-r", "--list", `${git.remote}/task/${id}-*`]).stdout.trim() : "";
    const existing = [local, remote].filter(Boolean).join("\n");
    const from = git.remote ? `${git.remote}/${git.baseBranch}` : git.baseBranch;
    const found = reused && local.replace(/^[*+]\s+/, "") === branch ? reusedBranch(root, git, branch, from, dirty) : null;
    if (found === "continue" && resume) {
      // Uncommitted work is kept when it is already on this branch.
      if (step(root, "git", ["branch", "--show-current"]).stdout.trim() !== branch) {
        needClean();
        step(root, "git", ["switch", branch]);
      }
      writeState(root, { task: id, phase: "implement", lastTask: null });
      return { ok: true, message: `continued on ${branch} (not merged yet); task ${id} phase implement` };
    }
    if (existing && !(found === "fresh" && !remote)) {
      const hint =
        found === "continue"
          ? `\nit is not merged: continue it with "darkforge task start ${id} ${slug}", then "darkforge task finish ${id}"`
          : found === "fresh"
            ? "\nits work is merged: delete the remote branch, then re-run"
            : "";
      throw new Stop(`task ${id} already exists:\n${existing}${hint}`);
    }
    needClean();
    step(root, "git", ["switch", found ? "-C" : "-c", branch, from]);
    writeState(root, { task: id, phase: "implement", lastTask: null });
    return { ok: true, message: `on ${branch} (from ${from}); task ${id} phase implement` };
  } catch (e) {
    if (e instanceof Stop) return fail(e.message);
    throw e;
  }
}

/**
 * Set a blocked task aside (df run): commit any work on its branch as "wip: blocked (<reason>)",
 * switch to the local base branch and clear the active task. The branch is kept for a later resume.
 */
export function parkTask(root, id, { reason = "" } = {}) {
  try {
    validId(id);
    const git = config(root);
    const branch = step(root, "git", ["branch", "--show-current"]).stdout.trim();
    if (!branch.startsWith(`task/${id}-`) || branch.length === `task/${id}-`.length) {
      throw new Stop(`refused: not on a task/${id}-* branch (current: ${branch || "detached HEAD"}); nothing was changed`);
    }
    const dirty = step(root, "git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC]).stdout.trim();
    if (dirty) {
      const why = String(reason).replace(/\s+/g, " ").trim().slice(0, 60) || "no reason given";
      // .darkforge/ holds local state and temp files (not every project ignores all of them): never staged here.
      step(root, "git", ["add", "-A", "--", ".", ":(exclude).darkforge"]);
      if (step(root, "git", ["diff", "--cached", "--name-only"]).stdout.trim()) step(root, "git", ["commit", "-q", "-m", `wip: blocked (${why})`]);
    }
    step(root, "git", ["switch", git.baseBranch]);
    writeState(root, { task: null, phase: null });
    return { ok: true, message: `task ${id} parked on ${branch}${dirty ? " (work committed as wip)" : ""}; on ${git.baseBranch}` };
  } catch (e) {
    if (e instanceof Stop) return fail(e.message);
    throw e;
  }
}

function prBody(id, title, shortSha) {
  return [`Task ${id}: ${title}`, "", `Gate: passed on ${shortSha}`, "Memory bank updated", "", "Merged with darkforge"].join("\n");
}

/** PR number from `gh pr create` output: last path segment of the last line (or of an "already exists" URL). */
function prNumber(r) {
  if (r.code === 0) {
    const last = r.stdout.trim().split(/\r?\n/).at(-1) ?? "";
    const n = last.trim().replace(/\/+$/, "").split("/").at(-1);
    return /^\d+$/.test(n) ? n : null;
  }
  if (/already exists/i.test(output(r))) {
    const m = output(r).match(/\/pull\/(\d+)\s*$/m);
    return m ? m[1] : null;
  }
  return null;
}

/** The merged PRs from `branch` into the base: [number, head][]. */
function mergedPrs(root, git, branch) {
  const list = run("gh", ["pr", "list", "--head", branch, "--base", git.baseBranch, "--state", "merged", "--json", "number,headRefOid", "--jq", '.[] | "\\(.number) \\(.headRefOid)"'], { cwd: root });
  if (list.code !== 0) return [];
  return list.stdout.split(/\r?\n/).map((l) => l.trim().split(/\s+/)).filter(([n, sha]) => /^\d+$/.test(n ?? "") && sha);
}

/** Number of the one whose head is `sha` (a value, or a function read only when there are PRs); else null. */
function mergedPr(root, git, branch, sha) {
  const prs = mergedPrs(root, git, branch);
  if (!prs.length) return null;
  const head = typeof sha === "function" ? sha() : sha;
  return prs.find(([, s]) => s === head)?.[0] ?? null;
}

/** The same for the current HEAD, only when the tree is clean. */
function mergedPrForHead(root, git, branch) {
  const n = mergedPr(root, git, branch, () => step(root, "git", ["rev-parse", "HEAD"]).stdout.trim());
  if (!n) return null;
  return step(root, "git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC]).stdout.trim() ? null : n;
}

/** Whether the local base has a merge commit of exactly this commit: the merge of a finish that was interrupted right after it. */
export function mergedLocally(root, base, ref = "HEAD") {
  const tip = run("git", ["rev-parse", "--verify", "-q", ref], { cwd: root }).stdout.trim();
  const merges = run("git", ["log", "--merges", "--first-parent", "--format=%P", `${ref}..refs/heads/${base}`], { cwd: root });
  return !!tip && merges.code === 0 && merges.stdout.split(/\r?\n/).some((l) => l.split(" ")[1] === tip);
}

/** Refuse unless all merge preconditions hold. Returns the branch name and the gated full SHA. */
function checkPreconditions(root, git, id) {
  const branch = step(root, "git", ["branch", "--show-current"]).stdout.trim();
  if (!branch.startsWith(`task/${id}-`) || branch.length === `task/${id}-`.length) {
    throw new Stop(`refused: not on a task/${id}-* branch (current: ${branch || "detached HEAD"})`);
  }
  // A re-run after a queued merge landed: only the local cleanup is left (the diff vs base is empty now).
  // Only when a merged PR's head is exactly this commit and the tree is clean: an older merged PR for a
  // reused branch name must never let new work skip the checks or be deleted.
  if (git.prFlow && git.remote) {
    const n = mergedPrForHead(root, git, branch);
    if (n) return { branch, alreadyMerged: n };
  }
  if (!gateFresh(root)) {
    // Name what makes the tree dirty: "commit first" alone left owners hunting for a stray log file.
    const dirty = step(root, "git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC]).stdout.split(/\r?\n/).filter((l) => l.trim());
    if (dirty.length) {
      const shown = dirty.slice(0, 10).map((l) => l.trim()).join(", ") + (dirty.length > 10 ? ` and ${dirty.length - 10} more` : "");
      throw new Stop(`refused: the working tree is not clean, so the gate result cannot stand for this commit: ${shown}; commit or remove ${dirty.length > 1 ? "them" : "it"}, then re-run`);
    }
    throw new Stop("refused: gate has not passed on this commit with a clean tree; run `darkforge gate` after committing");
  }
  const head = step(root, "git", ["rev-parse", "HEAD"]).stdout.trim();
  const base = git.remote ? `${git.remote}/${git.baseBranch}` : git.baseBranch;
  // --no-renames: a rename out of a guarded path must show its old path too (plan-branch guard).
  const changed = step(root, "git", ["diff", "--name-only", "--no-renames", `${base}...HEAD`]).stdout.split(/\r?\n/).map((l) => l.trim());
  const missing = MEMORY_FILES.filter((f) => !changed.includes(f));
  // After an interrupted local merge the branch has no difference left: the merge then changes nothing, and the rest is done.
  if (missing.length && !(!git.prFlow && mergedLocally(root, git.baseBranch))) {
    throw new Stop(`refused: memory bank not updated on this branch (vs ${base}); missing: ${missing.join(", ")}`);
  }
  const approving = APPROVE_BRANCH_RE.test(branch);
  if (approving || PLAN_BRANCH_RE.test(branch)) {
    const constraintsPath = gitPath(loadConfig(root).config.constraintsPath);
    const allowed = approving ? APPROVE_FILES : [];
    const extra = planBranchViolations(changed, constraintsPath, allowed);
    if (extra.length) {
      throw new Stop(`refused: a plan branch may change only docs/, memory-bank/ and ${[constraintsPath, ...allowed].join(", ")}; also changed: ${extra.join(", ")}`);
    }
  }
  const lint = lintMemory(root);
  if (!lint.ok) throw new Stop(`refused: memory lint failed:\n${lint.problems.join("\n")}`);
  return { branch, head };
}

/**
 * Wait for the PR's required checks. "no required checks" on stderr: GitHub requires none. Continue when
 * config.git.requiredChecks is empty too; when the project declares checks, wait for every check of the PR instead.
 * "no checks reported" right after PR creation can mean CI has not started yet: retry; if it never
 * reports, continue only when config.git.requiredChecks is empty. Any other failure stops.
 */
function waitForChecks(root, git, n) {
  let required = true;
  for (let attempt = 0; ; attempt++) {
    const r = run("gh", ["pr", "checks", n, "--watch", ...(required ? ["--required"] : [])], { cwd: root });
    if (r.code === 0) return;
    const err = r.stderr ?? "";
    if (required && NO_REQUIRED_RE.test(err)) {
      if (!git.requiredChecks.length) return;
      required = false;
      attempt = -1;
      continue;
    }
    if (!NO_CHECKS_RE.test(err)) {
      throw new Stop(`checks did not pass for PR #${n}; not merged:\n${output(r) || `exit ${r.code}`}`);
    }
    if (attempt < CHECK_RETRIES) {
      sleep(CHECK_RETRY_MS);
      continue;
    }
    if (git.requiredChecks.length) {
      throw new Stop(
        `no checks reported for PR #${n} after ${CHECK_RETRIES} retries; expected required checks: ${git.requiredChecks.join(", ")}; not merged`,
      );
    }
    return;
  }
}

/** Delete a branch merged locally with -d (git still refuses unmerged work). Returns a note for a failure. */
function deleteMerged(root, branch) {
  const del = run("git", ["branch", "-d", branch], { cwd: root });
  return del.code === 0 ? "" : `; could not delete branch ${branch}: ${output(del) || `exit ${del.code}`}`;
}

/** After the PR merged with head `landed`: clear the task, switch to the updated base and drop the local task branch (null: keep it). */
function cleanupAfterMerge(root, git, id, branch, n, landed) {
  const base = git.baseBranch;
  writeState(root, { task: null, phase: null, lastTask: id });
  step(root, "git", ["switch", base]);
  const synced = syncBase(root, git.remote, base, { landed });
  if (!synced.ok) throw new Stop(synced.message);
  // gh pr merge --delete-branch may already have removed the local branch.
  if (branch && step(root, "git", ["branch", "--list", branch]).stdout.trim()) step(root, "git", ["branch", "-D", branch]);
  return { ok: true, message: `PR #${n} merged into ${base}; on ${base}, up to date` };
}

const contains = (root, commit, part) => run("git", ["merge-base", "--is-ancestor", part, commit], { cwd: root }).code === 0;

/** The merged PR of `branch` with this head, or with a later one that contains it ("Update branch" on GitHub): [number, head]. */
function mergedWith(root, git, branch, head) {
  const prs = mergedPrs(root, git, branch);
  const later = ([, sha]) => {
    // After a squash the later head is on no branch; GitHub still hands it out by its id.
    if (run("git", ["cat-file", "-e", `${sha}^{commit}`], { cwd: root }).code !== 0) run("git", ["fetch", "--quiet", git.remote, sha], { cwd: root });
    return contains(root, sha, head);
  };
  return prs.find(([, sha]) => sha === head) ?? prs.find(later) ?? null;
}

/** Whether the remote base has the task's row: it gets there only with the task's work. A reused id has older rows. */
function rowLanded(root, git, id) {
  if (Object.hasOwn(REUSED_IDS, id) || run("git", ["fetch", "--quiet", git.remote, git.baseBranch], { cwd: root }).code !== 0) return false;
  const progress = run("git", ["show", `${git.remote}/${git.baseBranch}:memory-bank/progress.md`], { cwd: root }).stdout;
  // A plain run writes the row as "auto-merge pending", a phase review that did not pass as "changes required".
  return progress.split(/\r?\n/).map((l) => l.split("|")).some((c) => c[1]?.trim() === id && /^\s*(done|changes required|.*pending.*)\s*$/i.test(c[5] ?? ""));
}

/**
 * The local cleanup for a PR that was left to auto-merge or to a merge queue: null while the work of `branch` at
 * `head` has not landed, else { ok, message }. A local branch with commits that did not land is kept.
 */
export function landPr(root, { id, branch, head }) {
  let n = null;
  try {
    const git = config(root);
    const pr = mergedWith(root, git, branch, head);
    if (!pr && !rowLanded(root, git, id)) return null;
    n = pr?.[0] ?? "(unknown)";
    const tip = run("git", ["rev-parse", "--verify", "-q", `refs/heads/${branch}`], { cwd: root }).stdout.trim();
    const whole = tip && (tip === pr?.[1] || contains(root, pr?.[1] ?? `${git.remote}/${git.baseBranch}`, tip));
    return cleanupAfterMerge(root, git, id, whole ? branch : null, n, pr?.[1] ?? head);
  } catch (e) {
    if (e instanceof Stop) return fail(`${n ? `PR #${n} merged, but local cleanup failed:\n` : ""}${e.message}`);
    throw e;
  }
}

/**
 * Merge the current task branch into the base branch (PR flow or local), then clear the task state.
 * `lastTask` keeps the id so the next Stop hook still attributes this turn's orchestrator tokens to it.
 * When the PR merges later (auto-merge, or ok: false for a merge queue) the result has `pending`, for landPr.
 */
export function mergeTask(root, id, { title, noPush = false } = {}) {
  let merged = null; // set once the merge has landed; later failures are cleanup failures
  let pending = null; // the PR, while GitHub merges it later
  try {
    validId(id);
    if (typeof title !== "string" || !title.trim()) throw new Stop("a non-empty --title is required");
    const git = config(root, { noPush });
    const { branch, head, alreadyMerged } = checkPreconditions(root, git, id);
    const base = git.baseBranch;
    if (alreadyMerged) {
      merged = alreadyMerged;
      return cleanupAfterMerge(root, git, id, branch, alreadyMerged, `refs/heads/${branch}`);
    }

    if (!git.prFlow || !git.remote) {
      step(root, "git", ["switch", base]);
      // With a remote, the next task branches from <remote>/<base>: sync before, push after.
      if (git.remote) step(root, "git", ["pull", "--ff-only", git.remote, base]);
      try {
        step(root, "git", ["merge", "--no-ff", branch, "-m", `Merge ${branch}`]);
      } catch (e) {
        throw new Stop(`${e.message}\nrun "git merge --abort" to undo the partial merge`);
      }
      writeState(root, { task: null, phase: null, lastTask: id });
      if (!git.remote) {
        const how = noPush ? "local mode, not pushed" : "local, no remote";
        return { ok: true, message: `merged ${branch} into ${base} (${how})${deleteMerged(root, branch)}` };
      }
      try {
        step(root, "git", ["push", git.remote, base]);
      } catch (e) {
        throw new Stop(`merged ${branch} into ${base} locally, but the push failed; run "git push ${git.remote} ${base}":\n${e.message}`);
      }
      // After the push: a branch started from <remote>/<base> tracks it, and -d checks against that upstream.
      return { ok: true, message: `merged ${branch} into ${base} (local) and pushed to ${git.remote}${deleteMerged(root, branch)}` };
    }

    const shortSha = head.slice(0, 7);
    step(root, "git", ["push", git.remote, branch]);
    const created = run("gh", ["pr", "create", "--base", base, "--head", branch, "--title", title.trim(), "--body", prBody(id, title.trim(), shortSha)], { cwd: root });
    const n = prNumber(created);
    if (!n) {
      const what = created.code === 0 ? "cannot read the PR number from gh output" : "gh pr create failed";
      throw new Stop(`${what}:\n${output(created) || `exit ${created.code}`}`);
    }
    const method = `--${git.mergeMethod}`;
    // Pin the merge to the gated commit: GitHub refuses it if the branch head moved after the gate.
    const pin = ["--match-head-commit", head];

    if (git.autoMerge) {
      step(root, "gh", ["pr", "merge", n, method, "--delete-branch", "--auto", ...pin]);
      writeState(root, { task: null, phase: null, lastTask: id });
      return { ok: true, message: `auto-merge enabled for PR #${n}; it merges when required checks pass`, pending: { id, branch, head } };
    }

    waitForChecks(root, git, n);
    const mergeRun = run("gh", ["pr", "merge", n, method, "--delete-branch", ...pin], { cwd: root });
    if (mergeRun.code !== 0) {
      const why = output(mergeRun) || `exit ${mergeRun.code}`;
      // A re-run while the PR still waits in a merge queue: say so instead of a raw gh error.
      if (/queue/i.test(why)) {
        pending = { id, branch, head };
        throw new Stop(`PR #${n} is still waiting in a merge queue; the task stays active. Re-run "darkforge task merge ${id}" once GitHub shows it merged:\n${why}`);
      }
      throw new Stop(`gh pr merge failed:\n${why}`);
    }
    // With a merge queue, `gh pr merge` succeeds once the PR is queued; only MERGED means it landed.
    const state = step(root, "gh", ["pr", "view", n, "--json", "state", "--jq", ".state"]).stdout.trim();
    if (state !== "MERGED") {
      pending = { id, branch, head };
      throw new Stop(
        `PR #${n} is not merged yet (state ${state || "unknown"}), probably waiting in a merge queue; ` +
          `the task stays active. Once GitHub shows it merged, re-run "darkforge task merge ${id}" to finish the local cleanup.`,
      );
    }
    merged = n;
    return cleanupAfterMerge(root, git, id, branch, n, head);
  } catch (e) {
    if (!(e instanceof Stop)) throw e;
    return { ...fail(merged ? `PR #${merged} merged, but local cleanup failed:\n${e.message}` : e.message), ...(pending ? { pending } : {}) };
  }
}

const USAGE =
  'usage: darkforge task next\n       darkforge task begin <id>\n       darkforge task finish <id> --title "<title>"\n' +
  '       darkforge task start <id> <slug>\n       darkforge task merge <id> --title "<title>"\n';

/** CLI handler: darkforge task begin|finish|start|merge ... */
export async function taskCommand(args, ctx) {
  const [sub, id, ...rest] = args;
  // flow.mjs imports this module; load it at call time.
  const flow = () => import("./flow.mjs");
  let call;
  if (sub === "next" && !id) {
    const { nextTask, formatNext } = await import("./next.mjs");
    call = (root) => ({ ok: true, message: formatNext(nextTask(root)) });
  } else if (sub === "begin" && id && rest.length === 0) {
    const { beginTask } = await flow();
    call = (root) => beginTask(root, id);
  } else if (sub === "finish" && id && rest.length === 2 && rest[0] === "--title") {
    const { finishTask } = await flow();
    call = (root) => finishTask(root, id, { title: rest[1] });
  } else if (sub === "start" && id && rest.length === 1) {
    call = (root) => startTask(root, id, rest[0]);
  } else if (sub === "merge" && id && rest.length === 2 && rest[0] === "--title") {
    call = (root) => mergeTask(root, id, { title: rest[1] });
  } else {
    ctx.stderr(USAGE);
    return 1;
  }
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("error: no .darkforge/config.json found; run /darkforge:init\n");
    return 1;
  }
  const r = call(root);
  (r.ok ? ctx.stdout : ctx.stderr)(r.message + "\n");
  return r.ok ? 0 : 1;
}
