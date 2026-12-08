// Records (questions, owner answers, follow-up packages) are committed on the local base between tasks, while
// task branches merge on the remote. These helpers bring the two together. What cannot be merged without losing a
// record is refused with the reason: syncBase relies on it when it moves the local base to the remote one.
import fs from "node:fs";
import path from "node:path";
import { run } from "./exec.mjs";
import { archivedLines, archiveTexts } from "./next.mjs";
import { answeredQuestions, archivedAnswers, ensureQuestions, parseQuestions, questionNotes, sectionLines, setQuestions } from "./runmemory.mjs";

const RECORD_DIRS = ["memory-bank/", "docs/"];
const ACTIVE = "memory-bank/activeContext.md";
const DECISIONS = "memory-bank/decisions.md";
const BACKLOG = "memory-bank/backlog.md";
const PROGRESS = "memory-bank/progress.md";
const ARCHIVE = "memory-bank/archive/";
const PENDING = "| (auto, pending owner) ";

const gitIn = (root) => (args) => run("git", args, { cwd: root });
const isAncestor = (git, a, b) => git(["merge-base", "--is-ancestor", a, b]).code === 0;
const textLines = (text) => text.split(/\r?\n/);
/** Put `extra` before the final newline of `lines`. */
const appendLines = (lines, extra) => [...(lines.at(-1) === "" ? lines.slice(0, -1) : lines), ...extra, ""];

// ---------- one file, changed on both sides: (win, lose, base) -> { text, lost } ----------
// `lost` says that the losing side has content the result lacks. `archived` holds the rows of the merged archive: a row
// the losing side still has from before it was archived does not come back.

/** Two versions of one decision row: the same D id and text, apart from the tag of an automatic decision. */
function sameDecision(a, b) {
  const [x, y] = [a, b].map((l) => l.split("|").map((c) => c.trim()));
  // Exactly four cells: with a "|" inside the text the cells cannot be compared, and both rows are kept.
  if (!/^D-\d+$/.test(x[1] ?? "") || x[1] !== y[1] || x.length !== 6 || y.length !== 6) return false;
  const tagged = (t, plain) => {
    const m = plain.match(/^\(auto, (?:pending owner|confirmed)\) (.*)$/);
    // A rejection note may hold brackets itself, so match from the end.
    return !!m && (t === `(auto, pending owner) ${m[1]}` || t === `(auto, confirmed) ${m[1]}` || (t.startsWith("(auto, rejected: ") && t.endsWith(`) ${m[1]}`)));
  };
  return x[3] === y[3] || tagged(x[3], y[3]) || tagged(y[3], x[3]);
}

/** Every line of both sides; of one decision's two versions, the one with the owner's verdict. */
function mergeLines(win, lose, archived) {
  const lines = textLines(win);
  const seen = new Set(lines);
  const extra = [];
  for (const l of textLines(lose)) {
    if (l === "" || seen.has(l) || archived.some((a) => a === l.trim() || sameDecision(a, l))) continue;
    const at = lines.findIndex((w) => sameDecision(w, l));
    if (at < 0) extra.push(l);
    else if (lines[at].includes(PENDING) && !l.includes(PENDING)) lines[at] = l;
  }
  return { text: appendLines(lines, extra).join("\n"), lost: false };
}

/** Task rows of both sides by id; the winning side's row for an id on both. A row the winning side removed stays removed. */
function mergeProgress(win, lose, base, archived) {
  const rowId = (l) => {
    const id = /^\s*\|/.test(l) ? l.split("|")[1].trim() : "";
    return /^(:?-+:?|task)?$/i.test(id) ? null : id;
  };
  const lines = textLines(win);
  const ids = new Set([...lines, ...archived].map(rowId).filter(Boolean));
  const known = new Set([...lines, ...textLines(base)]);
  const missing = textLines(lose).filter((l) => l.trim() && !known.has(l));
  const rows = missing.filter((l) => rowId(l) && !ids.has(rowId(l)));
  const at = lines.findLastIndex((l) => /^\s*\|/.test(l));
  const text = at < 0 ? appendLines(lines, rows) : [...lines.slice(0, at + 1), ...rows, ...lines.slice(at + 1)];
  return { text: text.join("\n"), lost: missing.some((l) => !rowId(l)) };
}

/** Open questions of an activeContext.md, table rows and free-form lines: [{ id, key, q | line }]; `key` is the whole entry. */
const entries = (text) => [
  ...parseQuestions(text).map((q) => ({ id: q.id, key: `| ${q.id} | ${q.text} | ${q.blocks} |`, q })),
  ...questionNotes(text).map((line) => ({ id: line.match(/\bQ-\d+\b/)?.[0] ?? null, key: line.trim(), line })),
];

/** The winning side's text with the open questions of both sides. A question it removed or answered stays away. */
function mergeActive(win, lose, base, answered) {
  const [w, l, b] = [win, lose, base].map(entries);
  const has = (list, e) => list.some((x) => x.key === e.key);
  const open = l.filter((e) => !has(w, e) && !has(b, e) && !answered.has(e.id));
  // An id the winning side uses for another question: that one stays.
  const taken = (e) => e.id && w.some((x) => x.id === e.id && !has(b, x));
  const changed = open.filter((e) => !taken(e));
  // Reworded on the losing side only: that version replaces the old one.
  const kept = w.filter((e) => !(e.q && has(b, e) && changed.some((c) => c.q && c.id === e.id)));
  const all = [...kept, ...changed];
  const text = changed.length ? setQuestions(win, all.filter((e) => e.q).map((e) => e.q), all.filter((e) => e.line).map((e) => e.line)) : win;
  // "Where we are" and "Next" are one-sided; the owner's own sections are not given up silently.
  const rest = (t) => {
    const skip = new Set(["## Where we are", "## Next", "## Waiting on owner"].flatMap((h) => sectionLines(t, h)));
    return textLines(t).filter((x) => x.trim() && !skip.has(x)).join("\n");
  };
  return { text, lost: open.length > changed.length || (rest(lose) !== rest(win) && rest(lose) !== rest(base)) };
}

// ---------- merges ----------

/**
 * Merge `ref` into the current branch: { ok, message }. Conflicts in memory-bank/ are resolved, `ref`'s side winning
 * (with `keepOurs` the current branch's): progress rows by id, the lines of decisions.md and backlog.md and the open
 * questions come from both sides. Any other memory-bank file is one-sided, unless strict(path): then a loss is
 * refused. A conflict outside memory-bank/ is always refused. A refusal leaves the branch as it was.
 */
function mergeRecords(root, ref, { keepOurs = false, strict = () => false } = {}) {
  const git = gitIn(root);
  const refuse = (message) => {
    git(["merge", "--abort"]);
    return { ok: false, message };
  };
  const m = git(["merge", "--no-edit", ref]);
  if (m.code !== 0) {
    const conflicted = git(["diff", "--name-only", "--diff-filter=U", "-z"]).stdout.split("\0").filter(Boolean);
    if (!conflicted.length) return refuse(`git merge ${ref} failed: ${`${m.stderr} ${m.stdout}`.replace(/\s+/g, " ").trim()}`);
    const outside = conflicted.filter((p) => !p.startsWith("memory-bank/"));
    if (outside.length) return refuse(`a conflict outside memory-bank/: ${outside.join(", ")}`);
    // decisions.md first: it says which questions are answered.
    for (const p of conflicted.sort((a, b) => (b === DECISIONS) - (a === DECISIONS))) {
      const [base, ours, theirs] = [1, 2, 3].map((n) => git(["show", `:${n}:${p}`]));
      const [win, lose] = keepOurs ? [ours.stdout, theirs.stdout] : [theirs.stdout, ours.stdout];
      let r = { text: win, lost: true };
      if (p === DECISIONS || p === BACKLOG) r = mergeLines(win, lose, p === DECISIONS ? archivedLines(archiveTexts(root), "decisions") : []);
      else if (p === PROGRESS) r = mergeProgress(win, lose, base.stdout, archivedLines(archiveTexts(root), "progress"));
      else if (p === ACTIVE) r = mergeActive(win, lose, base.stdout, answeredQuestions(root));
      // A missing version: one side deleted or renamed the file.
      if ((r.lost || ours.code !== 0 || theirs.code !== 0) && strict(p)) return refuse(`both sides changed ${p}`);
      fs.writeFileSync(path.join(root, p), r.text);
      git(["add", "--", p]);
    }
    if (git(["commit", "--no-edit", "-q"]).code !== 0) return refuse("the merge could not be committed");
  }
  // One side answered a question the other still listed.
  ensureQuestions(root);
  if (git(["status", "--porcelain", "--", ACTIVE]).stdout.trim()) git(["commit", "-q", "-m", "docs: drop answered questions", "--", ACTIVE]);
  return { ok: true, message: "" };
}

/** Merge `ref` into the current branch with the memory-bank rule of mergeRecords; false (nothing changed) on a conflict elsewhere. */
export const mergeMemory = (root, ref) => mergeRecords(root, ref).ok;

/** Paths the commits of `ref` that `upstream` lacks change; null when one is outside memory-bank/ and docs/. */
function localRecords(root, upstream, ref) {
  // --no-renames: code moved into docs/ must show its old path too. -z: no quoting of non-ASCII names.
  const r = run("git", ["diff", "--name-only", "--no-renames", "-z", `${upstream}...${ref}`], { cwd: root });
  const changed = r.stdout.split("\0").filter(Boolean);
  return r.code === 0 && changed.every((p) => RECORD_DIRS.some((d) => p.startsWith(d))) ? changed : null;
}

/**
 * Why the questions of the local base and the remote base cannot be merged: an id that stands for two different
 * questions, or "". An answered question is gone from activeContext.md, so for a question still open on one side the
 * other side's history is searched (`seen`: further commits to search). Only rows with that id and another text there,
 * and none with this text, are a clash: an answer may be recorded on a branch that never had the question.
 */
function questionClash(root, local, upstream, seen = []) {
  const git = gitIn(root);
  if (isAncestor(git, local, upstream) || isAncestor(git, upstream, local)) return "";
  const show = (ref, p) => git(["show", `${ref}:${p}`]).stdout;
  const archive = (ref) => git(["ls-tree", "--name-only", "-z", ref, "--", ARCHIVE]).stdout.split("\0").filter(Boolean).map((p) => show(ref, p));
  const answered = (ref) => new Set([...(show(ref, DECISIONS).match(/\bQ-\d+\b/g) ?? []), ...archivedAnswers(archive(ref))]);
  const side = (ref, history) => ({ open: entries(show(ref, ACTIVE)).filter((e) => e.id), answered: answered(ref), history });
  const a = side(local, [local]);
  const b = side(upstream, [upstream, ...seen]);
  const old = new Set(entries(show(git(["merge-base", local, upstream]).stdout.trim(), ACTIVE)).map((e) => e.key));
  const otherInHistory = (s, e) => {
    const added = git(["log", "--format=", "--full-history", "-m", "-p", "-U0", "--no-color", "--no-ext-diff", `-G${e.id}`, ...s.history, "--", ACTIVE]).stdout;
    const rows = textLines(added).filter((l) => l.startsWith("+")).map((l) => l.slice(1));
    const texts = parseQuestions(["## Waiting on owner", ...rows.filter((l) => !l.startsWith("#"))].join("\n")).filter((q) => q.id === e.id).map((q) => q.text);
    return texts.length > 0 && !texts.includes(e.q?.text ?? e.key);
  };
  const clash = (x, y) =>
    x.open.find((e) => {
      if (y.answered.has(e.id)) return !x.answered.has(e.id) && otherInHistory(y, e);
      const same = y.open.filter((o) => o.id === e.id);
      return same.length > 0 && !same.some((o) => o.key === e.key || old.has(o.key) || old.has(e.key));
    });
  const found = clash(a, b) ?? clash(b, a);
  return found ? `${found.id} stands for two different questions` : "";
}

/**
 * Bring the checked-out local base up to date with the remote: fast-forward, or when the local-only commits are
 * records, merge the remote base into it. The owner's own unpushed code commits are left alone (the pull's error);
 * a merge that would lose a record is refused, the last line of the message says why.
 * `landed`: the head of a branch whose PR has just merged. When it contains every commit of the local base, their
 * records are on the remote already (carryLocal loses none), after a squash or rebase merge as other commits: the
 * local base moves to the remote one, so it does not diverge further with each task.
 */
export function syncBase(root, remote, base, { landed = null } = {}) {
  const git = gitIn(root);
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
  if (landed && isAncestor(git, "HEAD", landed)) {
    return git(["reset", "-q", "--keep", upstream]).code === 0 ? { ok: true, message: "" } : failed;
  }
  if (!localRecords(root, upstream, "HEAD")) return failed;
  const clash = questionClash(root, "HEAD", upstream, landed ? [landed] : []);
  const r = clash ? { ok: false, message: clash } : mergeRecords(root, upstream, { strict: () => true });
  return r.ok ? r : { ok: false, message: `${failed.message}\ncannot merge ${upstream} into the local ${base}: ${r.message}` };
}

/**
 * On a resumed task branch: merge what the base gained meanwhile; on a refusal false, after why(message, the base it
 * tried to merge). That is the local base when it is the remote one plus records (this also takes the owner's own
 * resolution of a refused merge), else the remote base. The branch may have carried records that exist nowhere else but on the local base: in the files those
 * touch, the one-sided rule does not apply.
 */
export function updateResumed(root, remote, base, { why = () => {} } = {}) {
  const upstream = `${remote}/${base}`;
  const local = `refs/heads/${base}`;
  const records = localRecords(root, upstream, local);
  const useLocal = records && isAncestor(gitIn(root), upstream, local);
  const r = useLocal ? mergeRecords(root, local) : mergeRecords(root, upstream, { strict: (p) => !!records?.includes(p) });
  if (!r.ok) why(r.message, useLocal ? `the local ${base}` : upstream);
  return r.ok;
}

/**
 * On a task branch: merge the local base into it when the local base has records the remote lacks, so they reach
 * the remote with the next PR. The branch's side wins a memory-bank conflict (the remote may have gained task rows
 * meanwhile). The owner's unpushed code commits are never carried. False, after why(message), when a record would
 * be lost or there is a conflict outside memory-bank/; the branch is then as it was.
 */
export function carryLocal(root, remote, base, { why = () => {} } = {}) {
  const local = `refs/heads/${base}`;
  const upstream = `${remote}/${base}`;
  if (!localRecords(root, upstream, local)?.length) return true;
  const clash = questionClash(root, local, upstream);
  const r = clash ? { ok: false, message: clash } : mergeRecords(root, local, { keepOurs: true, strict: () => true });
  if (!r.ok) why(r.message);
  return r.ok;
}
