// What a df run session may change: read-only sessions and sessions limited to allowed paths. Node undoes the rest and
// keeps copies.
import fs from "node:fs";
import path from "node:path";
import { DIRTY_PATHSPEC } from "./gate.mjs";

export const oneLine = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** A path as git prints it is one of `allow`, or below one that ends in "/". Case counts on every platform. */
export const allowedPath = (p, allow) => path.posix.normalize(p) === p && allow.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a));

/** ctx, from the engine: root, git1, currentBranch, getRun, save, warn, Fatal (an error a restart cannot cure). */
export function sessionLimits({ root, git1, currentBranch, getRun, save, warn, Fatal }) {
  /** Changed paths in the working tree (darkforge's own files excluded): path -> porcelain status. */
  const treeState = (...flags) => {
    // --no-renames: a rename shows as both of its paths.
    const st = git1(["status", "--porcelain", "-z", "--no-renames", ...flags, "--", ...DIRTY_PATHSPEC]);
    if (st.code !== 0) return null;
    return new Map(st.stdout.split("\0").filter((e) => e.length >= 4).map((e) => [e.slice(3), e.slice(0, 2)]));
  };

  /** Copy these changed paths ([path, status]) to `keptIn`, then undo them. One that cannot be copied stays: a dirty tree loses nothing. */
  const undoPaths = (paths, keptIn) => {
    const isThere = (file) => {
      try {
        return !!fs.lstatSync(file);
      } catch {
        return false;
      }
    };
    const copied = paths.filter(([p]) => {
      const from = path.join(root, p);
      const to = path.join(root, keptIn, p);
      if (!isThere(from)) return true;
      try {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.cpSync(from, to, { recursive: true });
        return true;
      } catch {
        return false;
      }
    });
    // New files first: one may stand where a tracked file or its directory has to come back.
    for (const [p] of copied.filter(([, xy]) => xy === "??")) {
      try {
        fs.rmSync(path.join(root, p), { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // held open by another process: it stays
      }
    }
    for (const [p] of copied.filter(([, xy]) => xy !== "??")) {
      if (git1(["--literal-pathspecs", "restore", "--source=HEAD", "--staged", "--worktree", "--", p]).code !== 0) git1(["--literal-pathspecs", "rm", "-q", "-f", "--", p]);
    }
  };

  /**
   * A read-only session (review, decide) must leave the tree as it found it, yet a reviewer once wrote its gate
   * log into the repository and the approved task was set aside on the dirty tree. Undo only what this session
   * changed: new untracked paths leave the tree, tracked files it changed are restored; anything dirty before stays.
   * Nothing is deleted: the owner may have made one of these files in an editor while the session ran, so they are
   * moved (tracked files: copied first) to .darkforge/runs/<run id>/stray/, which lives as long as the run's log.
   */
  const undoReadOnly = (before, o) => {
    const after = before && treeState();
    if (!after) return;
    const paths = [...after].filter(([p]) => !before.has(p));
    if (!paths.length) return;
    const keptIn = `.darkforge/runs/${getRun().id}/stray/${o.step}-${o.task ?? "run"}-${getRun().cleaned.length + 1}`;
    undoPaths(paths, keptIn);
    const names = paths.map(([p]) => p).sort();
    warn(`darkforge run: the ${o.step} session of task ${o.task ?? "-"} left ${names.join(", ")} in the working tree; moved to ${keptIn}\n`);
    save({ cleaned: [...getRun().cleaned, { task: o.task ?? null, step: o.step, paths: names, keptIn }] });
  };

  const isAncestor = (a, b) => git1(["merge-base", "--is-ancestor", a, b]).code === 0;
  /** Local branches: ref -> { sha, worktree (the one it is checked out in, or "") }. */
  const branchTips = () => {
    const lines = git1(["for-each-ref", "--format=%(refname) %(objectname) %(worktreepath)", "refs/heads"]).stdout.split(/\r?\n/).filter(Boolean);
    return new Map(lines.map((l) => l.split(" ")).map(([ref, sha, ...worktree]) => [ref, { sha, worktree: worktree.join(" ") }]));
  };
  /** Every commit this checkout's HEAD was on, newest first; other worktrees have their own list. */
  const headLog = () => git1(["log", "-g", "--format=%H", "HEAD"]).stdout.split(/\r?\n/).filter(Boolean);

  /** What a session with allowed paths starts from. */
  const checkoutState = () => {
    const s = { tree: treeState("-uall"), branch: currentBranch(), head: git1(["rev-parse", "HEAD"]).stdout.trim(), tips: branchTips(), visited: headLog().length };
    if (!s.tree || !s.branch || !s.head) throw new Error("cannot read the state of the checkout before a session with allowed paths");
    return s;
  };

  /**
   * After a session with o.allow: back to the branch and commit it started on (`b`), its commits taken off the
   * branches that were there before, and every path it changed outside `allow` undone as for a read-only session.
   * Files in `allow` stay as uncommitted changes, unless it ended on another branch that existed before: what differs
   * there is not its work. The owner may have made one of the commits, so each is kept under refs/darkforge/stray/.
   */
  const undoOutside = (b, o) => {
    const name = `${o.step}-${o.task ?? "run"}-${getRun().cleaned.length + 1}`;
    const keptIn = `.darkforge/runs/${getRun().id}/stray/${name}`;
    const must = (args) => {
      const r = git1(args);
      if (r.code === 0) return;
      throw new Fatal(
        `could not undo what the ${o.step} session of ${o.task ?? "the run"} did outside its allowed paths (git ${args[0]}: ${oneLine(r.stderr)}); ` +
          `put the checkout right by hand: it started on ${b.branch} at ${b.head}`,
      );
    };
    const commits = new Map(); // sha -> ref
    const keep = (sha, since) => {
      if (!sha || commits.has(sha) || isAncestor(sha, since)) return;
      commits.set(sha, `refs/darkforge/stray/${getRun().id}/${name}-${commits.size + 1}`);
      must(["update-ref", commits.get(sha), sha]);
    };
    const start = `refs/heads/${b.branch}`;
    const endedOn = currentBranch();
    const tips = branchTips();
    const log = headLog();
    const visited = new Set(log.slice(0, Math.max(0, log.length - b.visited)));
    const ownTree = endedOn === b.branch || (!b.tips.has(`refs/heads/${endedOn}`) && isAncestor(b.head, "HEAD"));
    keep(tips.get(start)?.sha, b.head);
    if (!endedOn) keep(git1(["rev-parse", "HEAD"]).stdout.trim(), b.head);

    // The files are not touched here; the reset also ends an unfinished merge.
    must(["update-ref", start, b.head]);
    must(["symbolic-ref", "HEAD", start]);
    must(["reset", "-q", "--mixed", b.head]);
    if (endedOn !== b.branch) git1(["rebase", "--quit"]);
    for (const [ref, { sha }] of b.tips) {
      const tip = tips.get(ref);
      if (ref === start || !tip || tip.sha === sha) continue;
      // Only commits made in this checkout: the owner may work on other branches in another worktree meanwhile.
      if (!visited.has(tip.sha) || (tip.worktree && ref !== `refs/heads/${endedOn}`)) continue;
      keep(tip.sha, sha);
      must(["update-ref", ref, sha, tip.sha]);
    }

    const undone = new Set();
    // Again after each pass: a .gitignore the session changed may have hidden files.
    for (let pass = 0; pass < 5; pass++) {
      const after = treeState("-uall");
      if (!after) throw new Fatal(`git status failed after the ${o.step} session of ${o.task ?? "the run"}: what it changed outside its allowed paths is not undone`);
      const paths = [...after].filter(([p]) => !b.tree.has(p) && !undone.has(p) && !(ownTree && allowedPath(p, o.allow)));
      if (!paths.length) break;
      undoPaths(paths, keptIn);
      for (const [p] of paths) undone.add(p);
    }
    if (!undone.size && !commits.size) return;
    const paths = [...undone].sort();
    const refs = [...commits.values()];
    const what = [...(paths.length ? [`${paths.join(", ")} moved to ${keptIn}`] : []), ...(refs.length ? [`commits kept as ${refs.join(", ")}`] : [])];
    warn(`darkforge run: the ${o.step} session of ${o.task ?? "the run"} went outside its allowed paths; undone: ${what.join("; ")}\n`);
    save({ cleaned: [...getRun().cleaned, { task: o.task ?? null, step: o.step, paths, keptIn, commits: refs }] });
  };

  return { treeState, undoReadOnly, checkoutState, undoOutside };
}
