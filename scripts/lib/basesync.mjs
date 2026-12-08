// Records (questions, owner answers, follow-up packages) are committed on the local base between tasks, while
// task branches merge on the remote. These helpers bring the two together without losing a record.
import fs from "node:fs";
import path from "node:path";
import { run } from "./exec.mjs";
import { ensureQuestions, openQuestions, parseQuestions } from "./runmemory.mjs";

const RECORD_DIRS = ["memory-bank/", "docs/"];

/**
 * Merge `ref` into the current branch. memory-bank conflicts resolve to `ref`'s side (with `keepOurs` to the
 * current branch's), except decisions.md and backlog.md, which keep both sides' lines. A conflict anywhere else
 * aborts and returns false: code is never resolved silently.
 */
export function mergeMemory(root, ref, { keepOurs = false } = {}) {
  const git = (args) => run("git", args, { cwd: root });
  if (git(["merge", "--no-edit", ref]).code === 0) return true;
  const conflicted = git(["diff", "--name-only", "--diff-filter=U"]).stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (!conflicted.length || conflicted.some((p) => !p.startsWith("memory-bank/"))) {
    git(["merge", "--abort"]);
    return false;
  }
  for (const p of conflicted) {
    const ours = git(["show", `:2:${p}`]).stdout.split(/\r?\n/);
    const theirs = git(["show", `:3:${p}`]).stdout.split(/\r?\n/);
    const [main, other] = keepOurs ? [ours, theirs] : [theirs, ours];
    let lines = main;
    if (/(decisions|backlog)\.md$/.test(p)) {
      const seen = new Set(main);
      lines = [...main.filter((l, i) => !(i === main.length - 1 && l === "")), ...other.filter((l) => l !== "" && !seen.has(l)), ""];
    }
    fs.writeFileSync(path.join(root, p), lines.join("\n"));
    git(["add", "--", p]);
  }
  if (git(["commit", "--no-edit", "-q"]).code !== 0) {
    git(["merge", "--abort"]);
    return false;
  }
  return true;
}

/** True when `ref` has commits of its own over `upstream` and they touch only memory-bank/ and docs/. */
function onlyRecords(root, upstream, ref) {
  // --no-renames: code moved into docs/ must show its old path too. -z: no quoting of non-ASCII names.
  const r = run("git", ["diff", "--name-only", "--no-renames", "-z", `${upstream}...${ref}`], { cwd: root });
  const changed = r.stdout.split("\0").filter(Boolean);
  return r.code === 0 && changed.length > 0 && changed.every((p) => RECORD_DIRS.some((d) => p.startsWith(d)));
}

/** A resolved conflict took one side of activeContext.md: put the other side's open questions back, drop answered ones. */
function keepQuestions(root, questions) {
  const git = (args) => run("git", args, { cwd: root });
  ensureQuestions(root, questions);
  if (git(["status", "--porcelain", "--", "memory-bank/activeContext.md"]).stdout.trim()) {
    git(["commit", "-q", "-m", "docs: open questions after a base merge", "--", "memory-bank/activeContext.md"]);
  }
}

/**
 * Bring the checked-out local base up to date with the remote: fast-forward, or when the local-only commits are
 * records, merge the remote base into it. The owner's own unpushed code commits are left alone (the pull's error).
 * `landed`: the head of a branch whose PR has just merged. When it contains every commit of the local base, all of
 * them are on the remote already, after a squash or rebase merge as other commits: the local base moves to the
 * remote one, so it does not diverge further with each task.
 */
export function syncBase(root, remote, base, { landed = null } = {}) {
  const git = (args) => run("git", args, { cwd: root });
  const upstream = `${remote}/${base}`;
  const pull = git(["pull", "--ff-only", remote, base]);
  if (pull.code === 0) return { ok: true, message: "" };
  const detail = [pull.stdout, pull.stderr].map((s) => (s ?? "").trim()).filter(Boolean).join("\n") || `exit ${pull.code}`;
  const failed = { ok: false, message: `git pull failed:\n${detail}` };
  // Only a real divergence is handled here; a pull that failed for another reason (network, login) stays an error.
  if (git(["fetch", remote, base]).code !== 0) return failed;
  const [behind, ahead] = git(["rev-list", "--left-right", "--count", `${upstream}...HEAD`]).stdout.trim().split(/\s+/).map(Number);
  if (!(behind > 0 && ahead > 0)) return failed;
  // --keep refuses rather than overwrite an uncommitted change.
  if (landed && git(["merge-base", "--is-ancestor", "HEAD", landed]).code === 0) {
    return git(["reset", "-q", "--keep", upstream]).code === 0 ? { ok: true, message: "" } : failed;
  }
  if (!onlyRecords(root, upstream, "HEAD")) return failed;
  const questions = openQuestions(root);
  if (!mergeMemory(root, upstream)) return failed;
  keepQuestions(root, questions);
  return { ok: true, message: "" };
}

/**
 * On a task branch: merge the local base into it when the local base has records the remote lacks, so they reach
 * the remote with the next PR. The branch's side wins a memory-bank conflict (the remote may have gained task rows
 * meanwhile). The owner's unpushed code commits are never carried. False on a conflict outside memory-bank/.
 */
export function carryLocal(root, remote, base) {
  const local = `refs/heads/${base}`;
  if (!onlyRecords(root, `${remote}/${base}`, local)) return true;
  if (!mergeMemory(root, local, { keepOurs: true })) return false;
  keepQuestions(root, parseQuestions(run("git", ["show", `${local}:memory-bank/activeContext.md`], { cwd: root }).stdout));
  return true;
}
