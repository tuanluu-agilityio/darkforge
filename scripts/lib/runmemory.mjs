// Memory-bank writes done by Node during df run (the manual next-task flow writes the same rows by model).
// Every function keeps `memory lint` passing.
import fs from "node:fs";
import path from "node:path";
import { archivedLines, archiveTexts, formatNext, nextTask } from "./next.mjs";

const file = (root, f) => path.join(root, "memory-bank", f);
const read = (p) => {
  try {
    return fs.readFileSync(p, "utf8").replace(/^﻿/, "");
  } catch {
    return "";
  }
};
const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "/").trim() || "-";
const day = (now) => now.toISOString().slice(0, 10);

/** Replace the body of `## heading` (up to the next `#`/`##` heading); comment lines in it are kept. */
export function setSection(text, heading, body) {
  const ls = text.split(/\r?\n/);
  const start = ls.findIndex((l) => l.trim() === heading);
  if (start < 0) return `${text.replace(/\n*$/, "")}\n\n${heading}\n\n${body.join("\n")}\n`;
  let end = ls.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  if (end < 0) end = ls.length;
  const comments = ls.slice(start + 1, end).filter((l) => /^\s*<!--.*-->\s*$/.test(l));
  const tail = ls.slice(end);
  const out = [...ls.slice(0, start + 1), "", ...comments, ...body, ...(tail.length ? [""] : []), ...tail];
  return out.join("\n").replace(/\n{3,}/g, "\n\n").replace(/\n*$/, "\n");
}

export function sectionLines(text, heading) {
  const ls = text.split(/\r?\n/);
  const start = ls.findIndex((l) => l.trim() === heading);
  if (start < 0) return [];
  let end = ls.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
  if (end < 0) end = ls.length;
  return ls.slice(start + 1, end);
}

/** Open questions under `## Waiting on owner` in the text of an activeContext.md: [{ id, text, blocks }]. */
export function parseQuestions(text) {
  return sectionLines(text, "## Waiting on owner")
    .map((l) => l.trim().match(/^\|\s*(Q-\d+)\s*\|\s*(.*?)\s*\|\s*(.*?)\s*\|$/))
    .filter(Boolean)
    .map((m) => ({ id: m[1], text: m[2], blocks: m[3] }));
}
export const openQuestions = (root) => parseQuestions(read(file(root, "activeContext.md")));

const isPlaceholder = (l) => /^\s*(none|-)\.?\s*$/i.test(l);
const isTableLine = (l) => /^\s*\|.*\|\s*$/.test(l);

/** The other lines under `## Waiting on owner`: free-form Q-NN written by skills. */
export const questionNotes = (text) =>
  sectionLines(text, "## Waiting on owner").filter((l) => l.trim() && !isTableLine(l) && !isPlaceholder(l) && !/^\s*<!--.*-->\s*$/.test(l));

/** The text of an activeContext.md with this questions table; the free-form lines are kept unless given. */
export function setQuestions(text, questions, free = questionNotes(text)) {
  const table = questions.length
    ? ["| ID | Question | Blocks |", "|---|---|---|", ...questions.map((q) => `| ${q.id} | ${cell(q.text)} | ${cell(q.blocks)} |`)]
    : [];
  const body = [...free, ...(free.length && table.length ? [""] : []), ...table];
  return setSection(text, "## Waiting on owner", body.length ? body : ["None."]);
}

function writeQuestions(root, questions) {
  const f = file(root, "activeContext.md");
  fs.writeFileSync(f, setQuestions(read(f), questions));
}

const maxId = (text, prefix) => Math.max(0, ...[...text.matchAll(new RegExp(`\\b${prefix}-(\\d+)\\b`, "g"))].map((m) => Number(m[1])));

/** The highest Q or D number in these memory-bank files and the archive: an archived id is never given again. */
const highestId = (root, prefix, files) => maxId([...files.map((f) => read(file(root, f))), ...archiveTexts(root)].join("\n"), prefix);

/**
 * Text of a session, for a record the run writes, with every Q-NN put another way (`question NN`): the id in a decision
 * row would close that question, and in the question table count as one more open question.
 */
export const withoutQuestionIds = (text) => String(text ?? "").replace(/\bQ-(\d+)\b/g, "question $1");

/**
 * Question ids that the lines of a decisions.md (or archived rows) answer: every id they name. An automatic decision,
 * whatever its verdict, answers none: only the owner does, and the run's own words may mention an open question.
 */
export const answersIn = (text) =>
  text
    .split(/\r?\n/)
    .filter((l) => !(/^\s*\|/.test(l) && l.split("|").some((c) => c.trim().startsWith("(auto"))))
    .flatMap((l) => l.match(/\bQ-\d+\b/g) ?? []);
/** Question ids these archive texts answer: those in decision rows; a chief log also names open questions. */
export const archivedAnswers = (texts) => answersIn(archivedLines(texts, "decisions").join("\n"));
/** Every question answered by a decision, in decisions.md or archived. */
export const answeredQuestions = (root) => new Set([...answersIn(read(file(root, "decisions.md"))), ...archivedAnswers(archiveTexts(root))]);

/** Add an open question; returns its id (next free Q number across activeContext, decisions and the archive). */
export function addQuestion(root, { text, blocks, condition }, now = new Date()) {
  void now;
  const n = highestId(root, "Q", ["activeContext.md", "decisions.md"]) + 1;
  const id = `Q-${String(n).padStart(2, "0")}`;
  writeQuestions(root, [...openQuestions(root), { id, text: `${text}; continue when: ${condition}`, blocks }]);
  return id;
}

/** floor: the highest D number already used elsewhere (e.g. on a parked branch), so ids never repeat. */
function addDecisionRow(root, text, source, now, floor = 0) {
  const f = file(root, "decisions.md");
  const cur = read(f);
  const id = `D-${String(Math.max(highestId(root, "D", ["decisions.md"]), floor) + 1).padStart(3, "0")}`;
  fs.writeFileSync(f, `${cur.replace(/\n*$/, "\n")}| ${id} | ${day(now)} | ${cell(text)} | ${cell(source)} |\n`);
  return id;
}

/** Record the owner's answer as a decision and remove the open question. Returns the decision id. */
export function answerQuestion(root, q, text, now = new Date(), floor = 0) {
  const open = openQuestions(root);
  if (!open.some((x) => x.id === q)) throw new Error(`${q} is not open under "## Waiting on owner"`);
  const id = addDecisionRow(root, `Answer to ${q}: ${text}`, "owner", now, floor);
  writeQuestions(root, open.filter((x) => x.id !== q));
  return id;
}

/** An automatic decision (run.autonomy decide-safe), pending the owner's review. */
export function addAutoDecision(root, { task, choice, reason, alternatives, assumptions }, now = new Date(), floor = 0) {
  const text = `(auto, pending owner) ${choice}. Reason: ${reason}. Alternatives: ${alternatives}. Assumptions: ${assumptions}`;
  return addDecisionRow(root, text, task, now, floor);
}

/** Mark an automatic decision confirmed, or rejected with the owner's note. */
export function setDecisionVerdict(root, id, verdict, note = "") {
  const f = file(root, "decisions.md");
  const ls = read(f).split("\n");
  const i = ls.findIndex((l) => l.startsWith(`| ${id} |`) && l.includes("(auto, pending owner)"));
  if (i < 0) throw new Error(`${id} is not a pending automatic decision`);
  const tag = verdict === "approve" ? "(auto, confirmed)" : `(auto, rejected: ${cell(note)})`;
  ls[i] = ls[i].replace("(auto, pending owner)", tag);
  fs.writeFileSync(f, ls.join("\n"));
}

/**
 * An owner's answer that was written on another branch, as its row there: on this one too, unless the question has its
 * answer here. The row keeps its id, so a later merge of that branch brings nothing twice.
 */
export function restoreAnswer(root, { q, row }) {
  const f = file(root, "decisions.md");
  const cur = read(f);
  const rows = [...cur.split(/\r?\n/), ...archivedLines(archiveTexts(root), "decisions")];
  if (!rows.some((l) => l.includes(`| Answer to ${q}: `))) {
    const id = row.match(/^\| D-\d+ \|/)[0];
    const free = `| D-${String(highestId(root, "D", ["decisions.md"]) + 1).padStart(3, "0")} |`;
    fs.writeFileSync(f, `${cur.replace(/\n*$/, "\n")}${rows.some((l) => l.startsWith(id)) ? row.replace(id, free) : row}\n`);
  }
  ensureQuestions(root, [], [q]);
}

/** One decision row per line of a report, source = the task id. A row that is there already is not written again (a finish that was interrupted). */
export function appendDecisions(root, task, items, now = new Date(), floor = 0) {
  const ids = [];
  const have = read(file(root, "decisions.md")).split(/\r?\n/);
  for (const t of items.filter((x) => !have.some((l) => l.endsWith(` | ${cell(x)} | ${cell(task)} |`)))) ids.push(addDecisionRow(root, t, task, now, Math.max(floor, ...ids.map((x) => Number(x.slice(2))))));
  return ids;
}

/** Lines that are there already are not written again. */
export function appendBacklog(root, items) {
  const f = file(root, "backlog.md");
  const have = read(f).split(/\r?\n/);
  const add = items.map((t) => `- ${cell(t)}`).filter((l) => !have.includes(l));
  if (add.length) fs.writeFileSync(f, `${read(f).replace(/\n*$/, "\n")}${add.join("\n")}\n`);
}

/**
 * After a task's review passed: its progress row, `## Where we are`, `## Next` (from nextTask) and the
 * run's open questions (so they travel with every merged branch).
 */
/** Make `## Waiting on owner` hold `questions` (added when missing) and none of the ids in `drop`. */
export function ensureQuestions(root, questions = [], drop = []) {
  // A question mentioned in a decision is answered (memory lint rule 3): never keep or re-add it.
  drop = [...drop, ...answeredQuestions(root)];
  const before = openQuestions(root);
  const open = before.filter((q) => !drop.includes(q.id));
  for (const q of questions) if (!drop.includes(q.id) && !open.some((x) => x.id === q.id)) open.push(q);
  if (open.length !== before.length || open.some((q, i) => q.id !== before[i]?.id)) writeQuestions(root, open);
}

/** Set the Status cell of these tasks' progress rows to `done` (an auto-merge PR that has merged). */
export function markDone(root, ids) {
  const pf = file(root, "progress.md");
  const text = read(pf);
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const lines = text.split(/\r?\n/).map((l) => {
    const cells = l.split("|");
    if (cells.length < 8 || !ids.includes(cells[1].trim())) return l;
    cells[5] = " done ";
    return cells.join("|");
  });
  fs.writeFileSync(pf, lines.join(eol));
}

/** `## Next` = what nextTask prints with these tasks skipped. */
export function setNext(root, skipped = []) {
  const af = file(root, "activeContext.md");
  fs.writeFileSync(af, setSection(read(af), "## Next", [formatNext(nextTask(root, { skipped }))]));
}

export function recordTaskDone(root, { id, branch, agent, models, status, where, skipped = [], questions = [], drop = [] }) {
  const pf = file(root, "progress.md");
  const row = `| ${id} | ${cell(branch)} | ${cell(agent)} | ${cell(models)} | ${cell(status)} | - |`;
  const pl = read(pf).replace(/\n*$/, "").split("\n");
  const at = pl.findIndex((l) => l.startsWith(`| ${id} |`));
  if (at >= 0) pl[at] = row;
  else pl.push(row);
  fs.writeFileSync(pf, pl.join("\n") + "\n");

  ensureQuestions(root, questions, drop);

  const af = file(root, "activeContext.md");
  let text = setSection(read(af), "## Where we are", [cell(where)]);
  text = setSection(text, "## Next", [formatNext(nextTask(root, { skipped }))]);
  fs.writeFileSync(af, text);
}
