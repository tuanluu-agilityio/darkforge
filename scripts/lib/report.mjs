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

const NOUN = "(?:defects?|issues?|findings?|problems?|items?|points?)";
// "no open blocking defects", "0 blocking", "non-blocking", "none of these is blocking"; "blocking: none", "blocking (0)".
// Only these words may stand between: "has no authorization check, blocking" is a defect.
const NOT_BLOCKING = [
  new RegExp(`(?<![\\w.:])(?:no|0|zero|non|not|none|nothing|never|without|(?:is|are|was|were)n['’]t)(?:[\\s-]+(?:is|are|was|were|an?|any|of|the|these|them|those|which|above|open|other|known|new|remaining|further|found|considered|should-fix|or|and|${NOUN}))*[\\s-]+blocking\\b`, "gi"),
  new RegExp(`\\bblocking\\b(?:\\s+${NOUN})?(?:\\s+(?:are|is|was|were))?\\s*[:=(–—-]*\\s*(?:none|nil|n/a|0|zero)(?:\\s+found)?\\s*(?=$|[.,;)|/])`, "gi"),
  /\bno\s+\w+,\s+blocking or (?:otherwise|not)\b/gi,
];
const BLOCKING_HEADING = new RegExp(`^(?:#+\\s*)?blocking(?:\\s+${NOUN})?\\s*:?$`, "i");
const ANY_HEADING = /^(?:#+\s|should-fix\b[^:]*:?$)/i;

/**
 * Every line of a review report that calls something blocking, also one that names no place, and the lines under a
 * heading "Blocking". Wider than parseReviewReport, for a report that says APPROVED; "no blocking defects" and the like
 * do not count.
 */
export function blockingLines(text) {
  const body = lines(text).map((l) => l.trim()).filter((l) => l && !ESCALATE.test(l));
  const plain = (l) => l.replace(/[*_`]+/g, "").trim();
  const rest = (l) => NOT_BLOCKING.reduce((s, re) => s.replace(re, " "), plain(l));
  const out = [];
  for (let i = 0; i < body.length; i++) {
    if (!BLOCKING_HEADING.test(plain(body[i]))) {
      if (severity(rest(body[i])) === "blocking") out.push(body[i]);
      continue;
    }
    for (; i + 1 < body.length && !ANY_HEADING.test(plain(body[i + 1])); i++) {
      const l = body[i + 1];
      const isItem = /^(?:[-*+]|\d+[.)])\s/.test(l);
      // The last line is the gate's.
      if (isNone(l.replace(/^[-*+]\s+/, "")) || rest(l) !== plain(l) || (i + 2 === body.length && !isItem)) break;
      out.push(`blocking: ${l}`);
    }
  }
  return out;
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
const FENCE = /^\s*(?:```|~~~)/;
// A whole line that only says there is nothing: "none", "**None**", "None found.", "(none)", "No open defects."
const isNone = (s) => {
  const t = s.replace(EMPHASIS, "").replace(/^\(\s*|\s*\)$/g, "").trim();
  return /^(?:(?:none|n\/a|nothing|-)(?:\s+(?:found|reported|open|identified))?|no\s+(?:open\s+|known\s+|blocking\s+)?defects?(?:\s+(?:found|reported))?)\.?$/i.test(t);
};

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

/** The section a heading line opens: any heading level or a whole-line bold, a trailing colon allowed. */
function sectionOf(line) {
  const m = line.match(/^\s*(?:#{1,6}\s*(.*?)|\*\*([^*]+)\*\*:?)\s*$/);
  if (!m) return null;
  const text = (m[1] ?? m[2])
    .replace(EMPHASIS, "")
    .replace(/[#\s]+$/, "")
    .replace(/\s*:$/, "")
    .replace(/\s*\(\d+\)$/, "")
    .replace(/\s*:$/, "")
    .trim();
  const words = text.split(/\s+/);
  // A plain title: at most 4 words, letters only. Anything longer or with a path, number or mark is content.
  if (words.length > 4 || !words.every((w) => /^[A-Za-z]+$/.test(w))) return null;
  if (words.some((w) => /^defects?$/i.test(w))) return "defects";
  const w = text.toLowerCase();
  return ["brief", "log", "handoff"].includes(w) ? w : null;
}

/** The text under each Brief, Log, Handoff and Defects heading, up to the next such heading. */
function sectionsOf(text) {
  const out = {};
  let current = null;
  for (const l of lines(text)) {
    const name = sectionOf(l);
    if (name) {
      current = name;
      out[current] ??= [];
    } else if (current) out[current].push(l);
  }
  return out;
}

const items = (ls) =>
  ls
    .map((l) => l.match(/^\s*(?:[-*+]|\d+[.)])\s+(.*)$/)?.[1].trim() ?? l.trim())
    .filter((s) => s && !FENCE.test(s) && !isNone(s));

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

const CHECK_LINE = /^[\s>*_`+-]*(?:\d+[.)]\s+)?CHECK\s+(\S+)\s+(.*)$/;
const RESULT = /^(PASS|FAIL|NOT RUN)(?![\w])(.*)$/;
// What may follow PASS: nothing (closing emphasis and a full stop aside) or a dash or colon before the evidence.
const CLEAN_PASS = /^[*_`\s]*(?:\.?\s*$|[:\u2014\u2013-])/;

/** Every line with whether it stands inside a closed code fence. A fence that never closes is no fence. */
function fenceMarked(text) {
  const ls = lines(text);
  const out = [];
  for (let i = 0; i < ls.length; i++) {
    const close = FENCE.test(ls[i]) ? ls.findIndex((l, j) => j > i && FENCE.test(l)) : -1;
    if (close < 0) {
      out.push({ line: ls[i], fenced: false });
      continue;
    }
    for (let j = i + 1; j < close; j++) out.push({ line: ls[j], fenced: true });
    i = close;
  }
  return out;
}

/**
 * Verifier: lines `CHECK <key> PASS|FAIL|NOT RUN - <evidence>`. A key left out fails with `not reported`; a key with
 * two different results fails with `reported twice`; keys nobody asked for are ignored. A PASS followed by anything
 * but a dash or colon is unclear: it fails with the text after the key as `why`. Lines inside code fences are
 * examples when a real line for a known key stands outside the fences; when all are fenced they are read.
 */
export function parseChecks(text, keys) {
  const wanted = new Set(keys);
  const entries = [];
  for (const { line, fenced } of fenceMarked(text)) {
    const m = line.match(CHECK_LINE);
    const r = m?.[2].match(RESULT);
    if (!r) continue;
    const unclear = r[1] === "PASS" && !CLEAN_PASS.test(r[2]);
    entries.push({
      key: m[1].replace(EMPHASIS, ""),
      fenced,
      result: unclear ? "UNCLEAR" : r[1],
      evidence: (unclear ? m[2] : r[2]).replace(EMPHASIS, " ").replace(SEPARATOR, "").trim(),
    });
  }
  const real = entries.some((e) => !e.fenced && wanted.has(e.key)) ? entries.filter((e) => !e.fenced) : entries;
  const seen = new Map();
  for (const e of real) {
    const prev = seen.get(e.key);
    if (!prev) seen.set(e.key, { results: new Set([e.result]), result: e.result, evidence: e.evidence });
    else prev.results.add(e.result);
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
