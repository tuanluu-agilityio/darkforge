// Memory-bank writes for the phases of a whole-project run: step rows, chief log, handoff, archive, exit checklist.
// Every function keeps `memory lint` passing, creates a missing file or section, and keeps a file's line endings.
import fs from "node:fs";
import path from "node:path";
import { phasePlans } from "./dashboard.mjs";
import { sectionLines, setSection } from "./runmemory.mjs";

const CHIEF_MAX = 80; // lines of chief.md, title included; kept one below so a plain split("\n") count is within it too
const HANDOFF_BODY_MAX = 37; // heading, a blank line each side and this body stay within the 40 lines of a handoff

const file = (root, f) => path.join(root, "memory-bank", f);
const cell = (s) => String(s ?? "").replace(/\r?\n/g, " ").replace(/\|/g, "/").trim() || "-";
const isRow = (l) => /^\|.*\|$/.test(l.trim());
const isRule = (l) => /^\|[\s:|-]+\|$/.test(l.trim());
const cellsOf = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());
/** A line that would start a heading ends a section early: its marks go. */
const noHeading = (l) => l.replace(/^\s*#{1,6}(\s+|$)/, "");
/** Text of a record line: no heading marks, no code fence lines, no comment marks (each can swallow what follows). */
const clean = (l) => (/^\s*(```|~~~)/.test(l) ? "" : noHeading(l).replace(/<!--|-->/g, ""));

/** Phases with a done `P<k>R*` row in progress.md, in the order of those rows. */
function reviewedPhases(root) {
  const out = [];
  for (const l of load(file(root, "progress.md")).text.split(/\r?\n/)) {
    const c = isRow(l) ? cellsOf(l) : [];
    const m = /^P(\d+)R\d*$/i.exec(c[0] ?? "");
    if (m && (c[4] ?? "").toLowerCase() === "done" && !out.includes(Number(m[1]))) out.push(Number(m[1]));
  }
  return out;
}

function load(p) {
  try {
    const text = fs.readFileSync(p, "utf8").replace(/^﻿/, "");
    return { text, eol: text.includes("\r\n") ? "\r\n" : "\n" };
  } catch {
    return { text: "", eol: "\n" };
  }
}
function store(p, text, eol) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text.replace(/\r?\n/g, eol));
}
/** Rewrite a file with fn(text); nothing is written when the text does not change. */
function edit(p, fn) {
  const { text, eol } = load(p);
  const next = fn(text);
  const lf = (s) => s.replace(/\r\n/g, "\n");
  if (lf(next) !== lf(text)) store(p, next, eol);
}

// ---------- recordStep ----------

const PROGRESS_HEAD = "# Progress\n\nOne row per task. Update after every task.\n\n| Task | Branch | Agent | Model | Status | Tokens |\n|---|---|---|---|---|---|\n";

/** The progress.md row of a project step (replaced when the id has one) and `## Where we are`. */
export function recordStep(root, { id, branch, agent, model, status, where }) {
  edit(file(root, "progress.md"), (text) => {
    const ls = (text || PROGRESS_HEAD).replace(/\r?\n+$/, "").split(/\r?\n/);
    const key = cell(id);
    const at = ls.findIndex((l) => l.startsWith(`| ${key} |`));
    const old = at >= 0 ? l6(ls[at]) : "-";
    const row = `| ${key} | ${cell(branch)} | ${cell(agent)} | ${cell(model)} | ${cell(status)} | ${old} |`;
    if (at >= 0) ls[at] = row;
    else ls.splice(ls.findLastIndex(isRow) + 1 || ls.length, 0, row);
    return ls.join("\n") + "\n";
  });
  edit(file(root, "activeContext.md"), (text) => setSection(text, "## Where we are", [cell(where)]).replace(/^\n+/, ""));
}
/** The Tokens cell of a six-column progress row. */
const l6 = (line) => {
  const c = line.split("|");
  return c.length === 8 && c[6].trim() ? c[6].trim() : "-";
};

// ---------- chief log ----------

/** chief.md as { pre, sections: [{ heading, k (phase number or null), entries }] }; blank lines are layout, not entries. */
function parseChief(text) {
  const pre = [];
  const sections = [];
  let cur = null;
  for (const l of text.split(/\r?\n/)) {
    if (/^## /.test(l)) {
      const m = /^## Phase (\d+)\s*$/.exec(l);
      cur = { heading: l.trim(), k: m ? Number(m[1]) : null, entries: [] };
      sections.push(cur);
    } else if (!l.trim()) continue;
    else if (cur) cur.entries.push(l);
    else pre.push(l);
  }
  return { pre: pre.length ? pre : ["# Chief log"], sections };
}
function renderChief(c) {
  const out = [...c.pre];
  for (const s of c.sections) out.push("", s.heading, "", ...s.entries);
  return out.join("\n") + "\n";
}
const lineCount = (text) => text.replace(/\n$/, "").split("\n").length;

/** Put moved chief entries (phase number -> lines) under `## Chief log` / `### Phase <k>` of an archive text. */
function archiveChief(text, moved) {
  const groups = [];
  let cur = null;
  for (const l of sectionLines(text, "## Chief log")) {
    if (/^### /.test(l)) groups.push((cur = { head: l.trim(), k: Number(/\d+/.exec(l)?.[0] ?? 0), entries: [] }));
    else if (l.trim() && !/^\s*<!--.*-->\s*$/.test(l)) {
      if (!cur) groups.push((cur = { head: "### Earlier", k: 0, entries: [] }));
      cur.entries.push(l);
    }
  }
  for (const [k, lines] of moved) {
    let g = groups.find((x) => x.head === `### Phase ${k}`);
    if (!g) groups.push((g = { head: `### Phase ${k}`, k, entries: [] }));
    g.entries.push(...lines.map(clean).filter((l) => l.trim()));
  }
  groups.sort((a, b) => a.k - b.k);
  return setSection(text, "## Chief log", groups.flatMap((g, i) => [...(i ? [""] : []), g.head, "", ...g.entries]));
}

const archiveFile = (root, n) => file(root, `archive/phase-${n}.md`);
const archiveText = (root, n) => load(archiveFile(root, n)).text || `# Phase ${n} archive\n`;

/**
 * Add lines under `## Phase <phase>` of chief.md (created with the title `# Chief log`). Past 80 lines the oldest
 * entries of the oldest phase sections, the current one too when it alone is over, move to archive/phase-<phase>.md.
 * A line the section already has is not added again.
 */
export function appendChiefLog(root, phase, lines) {
  const add = (lines ?? []).flatMap((l) => String(l).split(/\r?\n/)).map(clean).filter((l) => l.trim());
  if (!add.length) return;
  edit(file(root, "chief.md"), (text) => {
    const c = parseChief(text);
    let sec = c.sections.find((s) => s.k === phase);
    if (!sec) c.sections.push((sec = { heading: `## Phase ${phase}`, k: phase, entries: [] }));
    // A step that was interrupted while it wrote its records writes them again.
    sec.entries.push(...add.filter((l) => !sec.entries.includes(l)));
    const moved = new Map();
    // Oldest first: reviewed phases in review order, then the others in file order, the current phase last.
    const reviewed = reviewedPhases(root);
    const rank = (x) => (x === sec ? 2 : reviewed.includes(x.k) ? 0 : 1);
    const order = (x) => (rank(x) === 0 ? reviewed.indexOf(x.k) : c.sections.indexOf(x));
    while (lineCount(renderChief(c)) > CHIEF_MAX - 1) {
      const s = c.sections
        .filter((x) => x.k !== null && x.entries.length)
        .sort((a, b) => rank(a) - rank(b) || order(a) - order(b))[0];
      if (!s) break;
      if (!moved.has(s.k)) moved.set(s.k, []);
      moved.get(s.k).push(s.entries.shift());
      if (!s.entries.length && s !== sec) c.sections.splice(c.sections.indexOf(s), 1);
    }
    if (moved.size) {
      const a = load(archiveFile(root, phase));
      store(archiveFile(root, phase), archiveChief(a.text || `# Phase ${phase} archive\n`, moved), a.eol);
    }
    return renderChief(c);
  });
}

// ---------- handoff ----------

/** `## After phase <phase>` of systemPatterns.md: the text, without heading marks, at most 40 lines with its heading. */
export function writeHandoff(root, phase, text) {
  const body = String(text ?? "")
    .split(/\r?\n/)
    .map((l) => clean(l).trimEnd());
  while (body.length && !body[0].trim()) body.shift();
  const out = [];
  for (const l of body) if (l.trim() || out.at(-1)?.trim()) out.push(l);
  while (out.length && !out.at(-1).trim()) out.pop();
  const kept = out.length > HANDOFF_BODY_MAX ? [...out.slice(0, HANDOFF_BODY_MAX - 1), "(cut)"] : out;
  edit(file(root, "systemPatterns.md"), (t) => setSection(t, `## After phase ${phase}`, kept).replace(/^\n+/, ""));
}

// ---------- archive ----------

/**
 * Take the table lines of `text` whose `keep(cells, cols)` is true out of it. cols maps lowercase header names to
 * column numbers. Returns { text, moved, head, rule } with the first table's header lines (defaults when none).
 */
function takeRows(text, defaults, keep) {
  const ls = text.split(/\r?\n/);
  const h = ls.findIndex((l, i) => isRow(l) && isRule(ls[i + 1] ?? "") && cellsOf(l).map((c) => c.toLowerCase()).includes(defaults.key));
  const head = h >= 0 ? ls[h].trim() : defaults.head;
  const rule = h >= 0 ? ls[h + 1].trim() : defaults.rule;
  const cols = Object.fromEntries(cellsOf(head).map((c, i) => [c.toLowerCase(), i]));
  const moved = [];
  const rest = ls.filter((l, i) => {
    if (!isRow(l) || isRule(l) || i === h) return true;
    if (!keep(cellsOf(l), cols)) return true;
    moved.push(l.trim());
    return false;
  });
  return { text: rest.join("\n"), moved, head, rule };
}

/** `## <heading>` of an archive text as a table: rows with an id already there are replaced, others added. */
function archiveTable(text, heading, { head, rule }, rows) {
  const have = sectionLines(text, heading).filter((l) => l.trim());
  const ok = have.length >= 2 && isRow(have[0]) && isRule(have[1]);
  const table = ok ? have.map((l) => l.trim()) : [head, rule];
  const body = table.slice(2);
  for (const r of rows) {
    const at = body.findIndex((b) => cellsOf(b)[0] === cellsOf(r)[0]);
    if (at >= 0) body[at] = r;
    else body.push(r);
  }
  return setSection(text, heading, [table[0], table[1], ...body]);
}

const TASK_ROW = /^P\d+(R\d*)?$/i;

/**
 * Move a reviewed phase out of the working files into memory-bank/archive/phase-<phase>.md: its done task rows, its
 * decision rows (Source is one of its task ids or P<phase>; not those pending the owner), and the chief.md sections
 * of reviewed phases other than the last two reviewed (this phase counts as the latest). P<n> and P<n>R* rows, owner decisions and pending automatic decisions stay.
 * A second call moves only what became movable since (a follow-up task that is done now).
 */
export function archivePhase(root, phase) {
  const plan = phasePlans(root).find((p) => p.n === phase);
  const ids = new Set((plan?.tasks ?? []).map((t) => t.id).filter((id) => id && !TASK_ROW.test(id)));
  const sources = new Set([...ids, `P${phase}`].map((s) => s.toLowerCase()));

  const pf = load(file(root, "progress.md"));
  const prog = takeRows(pf.text, { key: "task", head: "| Task | Branch | Agent | Model | Status | Tokens |", rule: "|---|---|---|---|---|---|" }, (c, cols) => {
    const status = (c[cols.status ?? 4] ?? "").toLowerCase();
    return ids.has(c[cols.task ?? 0]) && status === "done";
  });
  const df = load(file(root, "decisions.md"));
  const dec = takeRows(df.text, { key: "id", head: "| ID | Date | Decision | Source |", rule: "|---|---|---|---|" }, (c, cols) => {
    const source = (c[cols.source ?? 3] ?? "").toLowerCase();
    return sources.has(source) && !(c.join(" ")).includes("(auto, pending owner)");
  });
  const cf = load(file(root, "chief.md"));
  const chief = parseChief(cf.text);
  // Reviewed phases in review order, this one as the latest; their sections move except for the last two.
  const done = reviewedPhases(root);
  const reviewed = done.includes(phase) ? done : [...done, phase];
  const keep = reviewed.slice(-2);
  const old = cf.text ? chief.sections.filter((s) => s.k !== null && reviewed.includes(s.k) && !keep.includes(s.k)) : [];
  const movedChief = new Map(old.filter((s) => s.entries.length).map((s) => [s.k, s.entries]));

  if (!prog.moved.length && !dec.moved.length && !old.length) return;
  const af = load(archiveFile(root, phase));
  let text = af.text || `# Phase ${phase} archive\n`;
  if (prog.moved.length) text = archiveTable(text, "## Progress", prog, prog.moved);
  if (dec.moved.length) text = archiveTable(text, "## Decisions", dec, dec.moved);
  if (movedChief.size) text = archiveChief(text, movedChief);
  store(archiveFile(root, phase), text, af.eol);

  if (prog.moved.length) store(file(root, "progress.md"), prog.text, pf.eol);
  if (dec.moved.length) store(file(root, "decisions.md"), dec.text, df.eol);
  if (old.length) {
    chief.sections = chief.sections.filter((s) => !old.includes(s));
    store(file(root, "chief.md"), renderChief(chief), cf.eol);
  }
}

// ---------- exit checklist ----------

const CHECKLIST = ["all tasks merged", "quality gate passes", "memory bank updated"];

/** Tick the three template items of the phase plan's `## Exit checklist`, each followed by ` (<evidence>)`. */
export function tickChecklist(root, phase, evidence) {
  const plan = phasePlans(root).find((p) => p.n === phase);
  if (!plan) return;
  const note = String(evidence ?? "").replace(/\r?\n/g, " ").trim();
  edit(path.join(root, plan.file), (text) => {
    const ls = text.split(/\r?\n/);
    const start = ls.findIndex((l) => l.trim() === "## Exit checklist");
    if (start < 0) return text;
    let end = ls.findIndex((l, i) => i > start && /^#{1,2} /.test(l));
    if (end < 0) end = ls.length;
    for (let i = start + 1; i < end; i++) {
      const m = /^(\s*[-*]\s+)\[ \]\s+(.*?)\s*$/.exec(ls[i]);
      if (m && CHECKLIST.includes(m[2].toLowerCase())) ls[i] = `${m[1]}[x] ${m[2]}${note ? ` (${note})` : ""}`;
    }
    return ls.join("\n");
  });
}
