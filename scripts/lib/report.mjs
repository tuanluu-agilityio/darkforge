// Parse the reports of run sessions: builder family, reviewer, decision session.

const lines = (text) => String(text ?? "").split(/\r?\n/);
/** The first non-empty line, without markdown emphasis or heading marks around it (`**APPROVED**`, `# DONE`). */
const firstLine = (text) =>
  (lines(text).find((l) => l.trim() !== "") ?? "")
    .trim()
    .replace(/^[\s*_#>`]+/, "")
    .replace(/[*_`]+(?=:|$)/g, "")
    .trim();

/** `Label: value` on one line, or `Label:` followed by `- item` lines. Returns the items. */
function listAfter(text, label) {
  const ls = lines(text);
  const i = ls.findIndex((l) => l.trim().toLowerCase().startsWith(`${label.toLowerCase()}:`));
  if (i < 0) return [];
  const inline = ls[i].trim().slice(label.length + 1).trim();
  const items = [];
  if (inline) items.push(inline);
  for (const l of ls.slice(i + 1)) {
    const m = l.match(/^\s*[-*]\s+(.*)$/);
    if (!m) break;
    items.push(m[1].trim());
  }
  return items.filter((s) => !/^(none|-|n\/a)\.?$/i.test(s));
}

function valueAfter(text, label) {
  const l = lines(text).find((x) => x.trim().toLowerCase().startsWith(`${label.toLowerCase()}:`));
  return l ? l.trim().slice(label.length + 1).trim() : "";
}

/** Builder, specialist and scaffolder: first line DONE, BLOCKED: ..., QUESTION: ... */
export function parseBuilderReport(text) {
  const first = firstLine(text);
  const m = first.match(/^(DONE|BLOCKED|QUESTION)\b:?\s*(.*)$/);
  const status = m ? m[1].toLowerCase() : "unknown";
  return {
    status: status === "done" ? "done" : status,
    detail: m && m[1] !== "DONE" ? m[2].trim() : status === "unknown" ? first : "",
    decisions: listAfter(text, "Decisions"),
    howToTry: valueAfter(text, "How to try"),
  };
}

// `ESCALATE: security - <what the diff touches>`, with or without list or emphasis marks around it.
const ESCALATE = /^[\s>*_`-]*ESCALATE:\s*security\b[\s:*_`—–-]*(.*)$/i;

// A defect line names its place (`file:line`); its severity is the last severity word on the line.
const LOCATION = /[\w./\\-]+:\d+/;
const severity = (l) => (l.match(/\b(blocking|should-fix)\b/gi) ?? []).at(-1)?.toLowerCase() ?? "";

/**
 * Reviewer: first line APPROVED or CHANGES REQUIRED; defect lines name blocking or should-fix; last line the gate.
 * APPROVED above a blocking defect line contradicts itself: not approved, `conflict` set, the defect lines kept.
 * `escalate` is what an `ESCALATE: security` line says the diff touches ("" when there is none); that line is never a defect.
 */
export function parseReviewReport(text) {
  const first = firstLine(text);
  const body = lines(text).map((l) => l.trim()).filter(Boolean);
  const gateLine = body.length > 1 ? body.at(-1) : "";
  const flag = body.slice(1).map((l) => l.match(ESCALATE)).find(Boolean);
  const escalate = flag ? flag[1].trim() || "security surface" : "";
  const defects = body.slice(1).filter((l) => !ESCALATE.test(l));
  const blocking = defects.filter((l) => /\bblocking\b/i.test(l));
  const shouldFix = defects.filter((l) => /\bshould-fix\b/i.test(l) && !/\bblocking\b/i.test(l));
  if (/^APPROVED\b/.test(first)) {
    const listed = defects.filter((l) => LOCATION.test(l) && severity(l) === "blocking");
    if (listed.length) return { approved: false, conflict: true, blocking: listed, shouldFix: shouldFix.filter((l) => !listed.includes(l)), gateLine, escalate };
    return { approved: true, blocking: [], shouldFix, gateLine, escalate };
  }
  if (/^CHANGES REQUIRED\b/.test(first)) {
    return { approved: false, blocking: blocking.length ? blocking : ["reviewer asked for changes without a blocking defect line"], shouldFix, gateLine, escalate };
  }
  return { approved: false, blocking: ["reviewer report unreadable"], shouldFix: [], gateLine, escalate: "" };
}

/** Decision session: DECIDED: <choice> with Reason/Alternatives/Assumptions, or NEEDS OWNER: <what>. */
export function parseDecision(text) {
  const first = firstLine(text);
  const owner = first.match(/^NEEDS OWNER:\s*(.+)$/);
  if (owner) return { kind: "needs-owner", what: owner[1].trim() };
  const d = first.match(/^DECIDED:\s*(.+)$/);
  const reason = valueAfter(text, "Reason");
  if (!d || !reason) return { kind: "needs-owner", what: "decision report unreadable" };
  return {
    kind: "decided",
    choice: d[1].trim(),
    reason,
    alternatives: valueAfter(text, "Alternatives") || "-",
    assumptions: valueAfter(text, "Assumptions") || "-",
  };
}

const SEPARATOR = /^[\s:\u2014\u2013-]+/;
const EMPHASIS = /[*_`]+/g;
const isNone = (s) => /^(none|-|n\/a)\.?$/i.test(s);

/** Manager: first line `PLANNED:`, `QUESTION:` or `BLOCKED:`; anything else is `unknown`. */
export function parseManager(text) {
  const m = firstLine(text).match(/^(PLANNED|QUESTION|BLOCKED):(.*)$/);
  return {
    kind: m ? m[1].toLowerCase() : "unknown",
    detail: m ? m[2].trim() : "",
    assumptions: listAfter(text, "Assumptions"),
  };
}

const escapeRe = (w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The text under each `## Brief|Log|Handoff|Defects` heading, up to the next of those headings. */
function sectionsOf(text) {
  const out = {};
  let current = null;
  for (const l of lines(text)) {
    const h = l.match(/^\s*#{1,6}\s*(brief|log|handoff|defects)\s*:?\s*$/i);
    if (h) {
      current = h[1].toLowerCase();
      out[current] = [];
    } else if (current) out[current].push(l);
  }
  return out;
}

const items = (ls) =>
  ls
    .map((l) => l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/)?.[1].trim() ?? l.trim())
    .filter((s) => s && !isNone(s));

/**
 * Chief: first line is one of `allowed` (`GO`, `NEEDS OWNER`, ...), else `unknown`. A word that only starts with an
 * allowed one (`GOING`) is not that word. The rest of the first line is `detail`.
 */
export function parseChief(text, allowed) {
  const first = firstLine(text).replace(EMPHASIS, "").trim();
  let kind = "unknown";
  let detail = "";
  for (const word of [...allowed].sort((a, b) => b.length - a.length)) {
    const re = new RegExp("^" + word.trim().split(/\s+/).map(escapeRe).join("\\s+") + "(?![\\w])(.*)$");
    const m = first.match(re);
    if (m) {
      kind = word;
      detail = m[1].replace(SEPARATOR, "").trim();
      break;
    }
  }
  const s = sectionsOf(text);
  const block = (k) => (s[k] ?? []).join("\n").trim();
  return { kind, detail, brief: block("brief"), log: items(s.log ?? []), handoff: block("handoff"), defects: items(s.defects ?? []) };
}

const CHECK_LINE = /^[\s>*_`+-]*(?:\d+[.)]\s+)?CHECK\s+(\S+)\s+(PASS|FAIL|NOT RUN)(?![\w])(.*)$/;

/**
 * Verifier: lines `CHECK <key> PASS|FAIL|NOT RUN - <evidence>`. A key left out fails with `not reported`; a key with
 * two different results fails with `reported twice`; keys nobody asked for are ignored.
 */
export function parseChecks(text, keys) {
  const seen = new Map();
  for (const l of lines(text)) {
    const m = l.match(CHECK_LINE);
    if (!m) continue;
    const key = m[1].replace(EMPHASIS, "");
    const result = m[2];
    const evidence = m[3].replace(EMPHASIS, " ").replace(SEPARATOR, "").trim();
    const prev = seen.get(key);
    if (!prev) seen.set(key, { results: new Set([result]), result, evidence });
    else prev.results.add(result);
  }
  const passed = [];
  const failed = [];
  for (const key of new Set(keys)) {
    const r = seen.get(key);
    if (!r) failed.push({ key, why: "not reported" });
    else if (r.results.size > 1) failed.push({ key, why: "reported twice" });
    else if (r.result === "PASS") passed.push(key);
    else failed.push({ key, why: r.evidence || r.result });
  }
  return { passed, failed };
}
