// What a df run session may change: read-only sessions and sessions limited to allowed paths. Node undoes the rest and
// keeps copies.
import fs from "node:fs";
import path from "node:path";
import { DIRTY_PATHSPEC } from "./gate.mjs";

export const oneLine = (s, n = 200) => String(s ?? "").replace(/\s+/g, " ").trim().slice(0, n);

/** A path as git prints it is one of `allow`, or below one that ends in "/". Case counts on every platform. */
export const allowedPath = (p, allow) => path.posix.normalize(p) === p && allow.some((a) => (a.endsWith("/") ? p.startsWith(a) : p === a));

/** File times this much after a moment still count as that moment (a write that ends late, coarse file systems). */
const SLACK_MS = 2000;

/**
 * run.limited of the last run for the next one, else null: a session with limits was open when that run ended. `until`:
 * when it ended (writeRun notes it with the run's end; else the last sign of life). `orphan`: the engine died without a
 * word, so the session may have gone on after that.
 */
export function openLimits(root, prev) {
  const l = prev?.limited;
  if (!l || l.until) return l ?? null;
  let log = 0;
  try {
    log = fs.statSync(path.join(root, ".darkforge", "runs", `${prev.id}.jsonl`)).mtimeMs;
  } catch {
    // no session wrote to it
  }
  return { ...l, until: new Date(Math.max(Date.parse(prev.heartbeat) || 0, log)).toISOString(), orphan: true };
}

/**
 * ctx, from the engine: root, git1, currentBranch, getRun, save, warn, Fatal (an error a restart cannot cure), refuse(message)
 * makes the error that stops the run.
 */
export function sessionLimits({ root, git1, currentBranch, getRun, save, warn, Fatal, refuse }) {
  /** Changed paths in the working tree (darkforge's own files excluded): path -> porcelain status. */
  const treeState = (...flags) => {
    // --no-renames: a rename shows as both of its paths.
    const st = git1(["status", "--porcelain", "-z", "--no-renames", ...flags, "--", ...DIRTY_PATHSPEC]);
    if (st.code !== 0) return null;
    return new Map(st.stdout.split("\0").filter((e) => e.length >= 4).map((e) => [e.slice(3), e.slice(0, 2)]));
  };

  const isThere = (file) => {
    try {
      return !!fs.lstatSync(file);
    } catch {
      return false;
    }
  };
  const copy = (from, to) => {
    fs.mkdirSync(path.dirname(to), { recursive: true });
    // verbatimSymlinks: a relative link stays relative, in the copy and when it is put back.
    fs.cpSync(from, to, { recursive: true, verbatimSymlinks: true });
  };
  /** Copy a path of the working tree to `keptIn`; false when it is there and cannot be copied. */
  const keepCopy = (p, keptIn) => {
    try {
      if (isThere(path.join(root, p))) copy(path.join(root, p), path.join(root, keptIn, p));
      return true;
    } catch {
      return false;
    }
  };

  /** Copy these changed paths ([path, status]) to `keptIn`, then undo them. One that cannot be copied stays: a dirty tree loses nothing. */
  const undoPaths = (paths, keptIn) => {
    const copied = paths.filter(([p]) => keepCopy(p, keptIn));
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
  const undoReadOnly = (before, o, paths = [...(treeState() ?? [])].filter(([p]) => !before.has(p))) => {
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
  /** The moves of this checkout's HEAD, newest first: { sha, what }; other worktrees have their own list. */
  const headLog = () =>
    git1(["log", "-g", "--format=%H %gs", "HEAD"])
      .stdout.split(/\r?\n/)
      .filter(Boolean)
      .map((l) => ({ sha: l.split(" ", 1)[0], what: l.slice(l.indexOf(" ") + 1) }));

  /**
   * From the moves since `before` entries, starting on branch `on`: `made`, the commits made in this checkout (newest
   * first), and `movedTo(ref, sha)`, whether a branch was moved there while it was checked out here (a reset, a
   * fast-forward). Being on a branch moves nothing.
   */
  const sessionMoves = (before, on) => {
    const log = headLog();
    const made = [];
    const moved = new Set();
    for (let i = log.length - before - 1; i >= 0; i--) {
      const { sha, what } = log[i];
      const to = what.match(/^checkout: moving from \S+ to (\S+)$/);
      if (to) on = to[1];
      else if (sha !== log[i + 1]?.sha) {
        moved.add(`refs/heads/${on} ${sha}`);
        if (/^(commit|cherry-pick|revert|am)\b|: Merge made by|rebase.*\((pick|reword|edit|squash|fixup|continue|merge)\)/.test(what)) made.unshift(sha);
      }
    }
    return { made, movedTo: (ref, sha) => moved.has(`${ref} ${sha}`) };
  };

  const indexFile = () => path.resolve(root, git1(["rev-parse", "--git-path", "index"]).stdout.trim());
  const isDir = (file) => isThere(file) && fs.lstatSync(file).isDirectory();
  const content = (file) => (fs.lstatSync(file).isSymbolicLink() ? Buffer.from(fs.readlinkSync(file)) : fs.readFileSync(file));
  const sameFile = (a, b) => isThere(a) === isThere(b) && (!isThere(a) || (!isDir(a) && content(a).equals(content(b))));

  /**
   * What a session with allowed paths starts from. Every file that is dirty now is copied to `saved` (a missing copy: the
   * file was deleted), and the index when something is staged, so the owner's uncommitted work can be put back.
   */
  const checkoutState = (saved) => {
    const s = { saved, tree: treeState("-uall"), branch: currentBranch(), head: git1(["rev-parse", "HEAD"]).stdout.trim(), tips: branchTips(), moves: headLog().length };
    if (!s.tree || !s.branch || !s.head) throw new Error("cannot read the state of the checkout before a session with allowed paths");
    // A directory here is a repository inside this one (or a submodule): not copied, and left alone afterwards.
    s.files = [...s.tree.keys()].filter((p) => !isDir(path.join(root, p)));
    for (const p of s.files) if (isThere(path.join(root, p))) copy(path.join(root, p), path.join(s.saved, "tree", p));
    if ([...s.tree.values()].some((xy) => xy !== "??" && (xy[0] !== " " || xy[1] === "A"))) copy(indexFile(), path.join(s.saved, "index"));
    return s;
  };

  /**
   * After a session with o.allow: back to the branch and commit it started on (`b`), the branches that were there
   * before put back where the session moved or deleted them, and every path it changed outside `allow` undone, with a
   * copy. Files in `allow` stay as uncommitted changes, unless it ended on another branch that existed before: what
   * differs there is not its work. Files that were dirty before get their earlier content back; in `allow` the
   * session's version wins. The owner may have made one of the commits, so each is kept under refs/darkforge/stray/.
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
    const { made, movedTo } = sessionMoves(b.moves, b.branch);
    const uncommitted = treeState("-uall") ?? new Map();
    const ownTree = endedOn === b.branch || (!b.tips.has(`refs/heads/${endedOn}`) && isAncestor(b.head, "HEAD"));
    keep(tips.get(start)?.sha, b.head);
    if (!endedOn) keep(git1(["rev-parse", "HEAD"]).stdout.trim(), b.head);

    // The files are not touched here; the reset also ends an unfinished merge.
    must(["update-ref", start, b.head]);
    must(["symbolic-ref", "HEAD", start]);
    must(["reset", "-q", "--mixed", b.head]);
    if (endedOn !== b.branch) git1(["rebase", "--quit"]);
    const branches = [];
    for (const [ref, { sha }] of b.tips) {
      const tip = tips.get(ref);
      if (ref === start || tip?.sha === sha) continue;
      // Only what was done in this checkout: the owner may work on other branches in another worktree meanwhile.
      if (tip && ((!made.includes(tip.sha) && !movedTo(ref, tip.sha)) || (tip.worktree && ref !== `refs/heads/${endedOn}`))) continue;
      keep(tip?.sha, sha);
      must(tip ? ["update-ref", ref, sha, tip.sha] : ["update-ref", ref, sha]);
      branches.push(ref.slice("refs/heads/".length));
    }

    const undone = new Set();
    /** A file that was dirty before: true when it is as it should be now. */
    const putBack = (p) => {
      const file = path.join(root, p);
      const saved = path.join(b.saved, "tree", p);
      if (allowedPath(p, o.allow)) {
        // Gone with the branch it was committed on, or another branch's version: the session's last commit has its own.
        if (endedOn === b.branch || (isThere(file) && (ownTree || uncommitted.has(p)))) return true;
        const commit = made.find((c) => git1(["cat-file", "-e", `${c}:${p}`]).code === 0);
        if (commit && git1(["--literal-pathspecs", "restore", `--source=${commit}`, "--worktree", "--", p]).code === 0) return true;
      }
      try {
        if (sameFile(file, saved)) return true;
        undone.add(p);
        if (!keepCopy(p, keptIn)) return false;
        fs.rmSync(file, { recursive: true, force: true, maxRetries: 3 });
        if (isThere(saved)) copy(saved, file);
        return true;
      } catch {
        return false;
      }
    };
    let left = b.files;
    // Again after each pass: a .gitignore the session changed may have hidden files, a new file may stand in the way of an old one.
    for (let pass = 0; pass < 5; pass++) {
      left = left.filter((p) => !putBack(p));
      const after = treeState("-uall");
      if (!after) throw new Fatal(`git status failed after the ${o.step} session of ${o.task ?? "the run"}: what it changed outside its allowed paths is not undone`);
      const paths = [...after].filter(([p]) => !b.tree.has(p) && !undone.has(p) && !(ownTree && allowedPath(p, o.allow)));
      if (!paths.length) break;
      undoPaths(paths, keptIn);
      for (const [p] of paths) undone.add(p);
    }
    left = left.filter((p) => !putBack(p));
    if (left.length) {
      throw new Fatal(`could not put back ${left.join(", ")} after the ${o.step} session of ${o.task ?? "the run"}; the earlier content is in ${b.saved}: copy it back before the next run`);
    }
    if (isThere(path.join(b.saved, "index"))) fs.copyFileSync(path.join(b.saved, "index"), indexFile());
    if (!undone.size && !commits.size && !branches.length) return;
    const paths = [...undone].sort();
    const refs = [...commits.values()];
    const what = [...(paths.length ? [`${paths.join(", ")} moved to ${keptIn}`] : []), ...(refs.length ? [`commits kept as ${refs.join(", ")}`] : []), ...(branches.length ? [`branches put back: ${branches.join(", ")}`] : [])];
    warn(`darkforge run: the ${o.step} session of ${o.task ?? "the run"} went outside its allowed paths; undone: ${what.join("; ")}\n`);
    save({ cleaned: [...getRun().cleaned, { task: o.task ?? null, step: o.step, paths, keptIn, commits: refs, branches }] });
  };

  // ---------- around a session, and after an engine that died in one ----------

  /** What was open is undone; the state first, so that a snapshot without a note is only garbage. */
  const closeLimits = (saved) => {
    save({ limited: null });
    try {
      fs.rmSync(saved, { recursive: true, force: true, maxRetries: 3 });
    } catch {
      // held open by another process: it goes with the run's files
    }
  };

  /**
   * Before a session: what endLimits(b, o) needs to undo afterwards; null for one without limits. Until then run.limited
   * { task, step, allow, branch, head, saved } and <saved>/state.json hold it for recoverLimits.
   */
  const beginLimits = (o) => {
    if (!o.allow && !o.readOnly) return null;
    // A directory of its own: one that an interrupted session left behind may hold the only copy.
    const rel = `.darkforge/runs/${getRun().id}/before-${Date.now()}`;
    const saved = path.join(root, rel);
    const b = o.allow ? checkoutState(saved) : { saved, tree: treeState(), tips: new Map(), files: [] };
    if (!b.tree) return null;
    fs.mkdirSync(saved, { recursive: true });
    fs.writeFileSync(path.join(saved, "state.json"), JSON.stringify({ tree: [...b.tree], tips: [...b.tips], files: b.files, moves: b.moves }));
    save({ limited: { task: o.task ?? null, step: o.step, allow: o.allow ?? null, branch: b.branch, head: b.head, saved: rel } });
    return b;
  };

  const endLimits = (b, o) => {
    if (o.allow) undoOutside(b, o);
    else undoReadOnly(b.tree, o);
    closeLimits(b.saved);
  };

  /** When a path last changed, in ms; for one that is gone, when the nearest directory that is left did. */
  const changedAt = (p) => {
    let file = path.join(root, p);
    if (isThere(file)) {
      const s = fs.lstatSync(file);
      return Math.max(s.mtimeMs, s.ctimeMs);
    }
    while (!isThere(file)) file = path.dirname(file);
    return fs.lstatSync(file).mtimeMs;
  };

  /**
   * At a start, before anything else: the last engine ended during a session with limits and undid nothing. Do it now.
   * The owner may have worked here since then, so file times and HEAD's log have to show that a change is older than the
   * end of that run; a new file that is younger is the owner's and stays. Anything else stops the run until the owner has
   * looked: deleting the snapshot after that stop accepts the checkout as it is.
   */
  const recoverLimits = () => {
    const l = getRun().limited;
    if (!l) return;
    const saved = path.join(root, l.saved);
    const stop = (why) => {
      save({ limited: { ...l, refused: true } });
      const from = l.branch ? ` It began on ${l.branch} at ${l.head}; files that were uncommitted then are in ${l.saved}/tree.` : "";
      throw refuse(`the last run ended during the ${l.step} session of ${l.task ?? "the run"}, before what that session changed was undone, and ${why}.${from} Put the checkout right, delete ${l.saved}, then start again`);
    };
    let b;
    try {
      const s = JSON.parse(fs.readFileSync(path.join(saved, "state.json"), "utf8"));
      b = { ...s, saved, branch: l.branch, head: l.head, tree: new Map(s.tree), tips: new Map(s.tips) };
    } catch {
      if (l.refused) return closeLimits(saved);
      stop("the snapshot of the checkout is gone");
    }
    const end = Date.parse(l.until) + SLACK_MS;
    const now = treeState("-uall");
    if (!now) stop("git status fails");
    const elsewhere = !!l.allow && currentBranch() !== l.branch;
    const outside = (p) => elsewhere || !l.allow || !allowedPath(p, l.allow);
    // Before a read-only session an untracked directory is one entry.
    const dirs = [...b.tree.keys()].filter((p) => p.endsWith("/"));
    const changed = [...now].filter(([p]) => outside(p) && !b.tree.has(p) && !dirs.some((d) => p.startsWith(d)));
    const edited = b.files.filter((p) => outside(p) && !sameFile(path.join(root, p), path.join(saved, "tree", p)));
    const owners = l.orphan ? [] : changed.filter(([p, xy]) => xy === "??" && fs.lstatSync(path.join(root, p)).birthtimeMs > end).map(([p]) => p);
    const sessions = changed.filter(([p]) => !owners.includes(p));
    const late = [...sessions.map(([p]) => p), ...edited].filter((p) => changedAt(p) > end);
    if (late.length) stop(`${late.slice(0, 10).join(", ")}${late.length > 10 ? ` and ${late.length - 10} more` : ""} changed since then: your changes and the session's cannot be told apart`);

    const tips = l.allow ? branchTips() : new Map();
    const moved = !!l.allow && (elsewhere || git1(["rev-parse", "HEAD"]).stdout.trim() !== l.head || [...b.tips].some(([ref, { sha }]) => tips.get(ref)?.sha !== sha));
    if (moved) {
      const last = git1(["log", "-g", "-1", "--date=unix", "--format=%gd", "HEAD"]).stdout.match(/@\{(\d+)\}/);
      // In whole seconds, rounded down: no slack.
      if (!last || Number(last[1]) * 1000 > Date.parse(l.until)) stop("branches were switched or commits made since then: your changes and the session's cannot be told apart");
    }
    if (l.allow && (moved || sessions.length || edited.length)) {
      for (const p of owners) b.tree.set(p, "??");
      undoOutside(b, l);
    } else if (!l.allow) undoReadOnly(b.tree, l, sessions);
    closeLimits(saved);
  };

  return { beginLimits, endLimits, recoverLimits };
}
