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

/**
 * The lines below the first non-empty one that still belong to it, such as a question's options: up to a heading, a
 * whole-line bold title, a `Reason:`, `Alternatives:` or `Assumptions:` line, or a line that starts with one of `words`.
 */
function linesBelow(text, words = []) {
  const ls = lines(text);
  const starts = words.map((w) => new RegExp("^" + w.trim().split(/\s+/).map(escapeRe).join("\\s+") + "(?![\\w])"));
  const out = [];
  for (const l of ls.slice(ls.findIndex((x) => x.trim() !== "") + 1)) {
    const t = l.trim();
    if (/^#{1,6}(?:\s|$)/.test(t) || /^\*\*[^*]+\*\*:?$/.test(t) || /^(?:Reason|Alternatives|Assumptions):/i.test(t)) break;
    if (starts.some((re) => re.test(t.replace(EMPHASIS, "")))) break;
    if (t) out.push(l.trimEnd());
  }
  return out.join("\n");
}
const withBelow = (first, text, words) => [first, linesBelow(text, words)].filter(Boolean).join("\n");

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
const LIST_ITEM = /^(?:[-*+]|\d+[.)])\s/;
const severity = (l) => (l.match(/\b(blocking|should-fix)\b/gi) ?? []).at(-1)?.toLowerCase() ?? "";

/** What `blocking` holds when a review report has no clear verdict: the report cannot be read, or it names no defect. */
export const UNCLEAR = ["reviewer report unreadable", "reviewer asked for changes without a blocking defect line"];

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
  // A should-fix item is a list item or names its place; a sentence about the should-fix items is none.
  const shouldFix = defects.filter((l) => /\bshould-fix\b/i.test(l) && !/\bblocking\b/i.test(l) && (LIST_ITEM.test(l.replace(/^[*_]+/, "")) || LOCATION.test(l)));
  if (/^APPROVED\b/.test(first)) {
    const listed = defects.filter((l) => LOCATION.test(l) && severity(l) === "blocking");
    if (listed.length) return { approved: false, conflict: true, blocking: listed, shouldFix: shouldFix.filter((l) => !listed.includes(l)), gateLine, escalate };
    return { approved: true, blocking: [], shouldFix, gateLine, escalate };
  }
  if (/^CHANGES REQUIRED\b/.test(first)) {
    return { approved: false, blocking: blocking.length ? blocking : [UNCLEAR[1]], shouldFix, gateLine, escalate };
  }
  return { approved: false, blocking: [UNCLEAR[0]], shouldFix: [], gateLine, escalate: "" };
}

const NOUN = "(?:defects?|issues?|findings?|problems?|items?)";
/** A line without its list mark, emphasis, APPROVED in front and full stop. */
const bare = (l) => l.replace(/[*_`]+/g, "").replace(/^(?:[-+]|\d+[.)])?\s+/, "").replace(/^APPROVED\b[\s:.,–—-]*/, "").replace(/[.\s]+$/, "").trim();
// Whole lines that say there is nothing blocking. Anything else with the word is asked about, not guessed.
const NONE_BLOCKING = new RegExp(
  `^(?:(?:there (?:is|are) )?(?:no|0|zero) blocking(?: ${NOUN})?(?: (?:were |was )?found)?|(?:#+ )?blocking(?: ${NOUN})?(?:: ?| ?\\()(?:none|0)\\)?)$`,
  "i",
);
// Sentences that say there is nothing blocking, within a longer line: "I found no blocking defects. Phase 1 has ..."
const NEGATION = new RegExp(
  `^(?:(?:(?:i|we) )?(?:found|see|saw) no blocking(?: ${NOUN})?|nothing (?:is |was )?blocking(?: (?:was |is )?found)?|none (?:of (?:them|these|those) )?(?:are|is|was|were) blocking)$`,
  "i",
);
const sentences = (t) => t.split(/(?<=[.;!?])\s+/).map((x) => x.replace(/[.;!?\s]+$/, "").trim()).filter(Boolean);
/** A line that says there is nothing blocking: as a whole, or in a sentence when no other sentence of it has the word. */
const saysNone = (t) => {
  if (NONE_BLOCKING.test(t)) return true;
  const none = (x) => NONE_BLOCKING.test(x) || NEGATION.test(x);
  const all = sentences(t);
  return all.some(none) && all.every((x) => none(x) || !saysBlocking(x));
};
const BLOCKING_HEADING = new RegExp(`^(#*) ?blocking(?: ${NOUN})?(?: ?\\(\\d+\\))?:?$`, "i");
const OTHER_HEADING = new RegExp(`^(?:should-fix|non-blocking|minor|notes?|gate|summary|verdict)(?: ${NOUN})?(?: ?\\(\\d+\\))?:?$`, "i");
const saysBlocking = (l) => /\bblocking\b/i.test(l.replace(/\b(?:non-|non |not )blocking\b/gi, ""));

/**
 * What a review report that says APPROVED still calls blocking: `sure`, the defects parseReviewReport finds, without those
 * that only say "non-blocking" or "not blocking"; `loose`, every other line with the word and every line under a heading
 * "Blocking", up to the next heading, verdict or gate line (`marker`: the gate's success line).
 */
export function approvedBlocking(text, marker = "") {
  const parsed = parseReviewReport(text);
  const sure = parsed.conflict ? parsed.blocking.filter(saysBlocking) : [];
  const body = lines(text).map((l) => l.trim()).filter((l) => l && !ESCALATE.test(l));
  const loose = [];
  let level = null; // of the Blocking heading above, 0 for one without "#"
  for (const l of body) {
    const t = bare(l);
    const hashes = t.match(/^(#+) /)?.[1].length ?? 0;
    const heading = t.match(BLOCKING_HEADING);
    if (saysNone(t)) {
      if (hashes) level = null;
    } else if (heading) level = heading[1].length;
    else {
      // Never a list item: that is a defect, whatever it starts with.
      const ends =
        !/^(?:[-*+]|\d+[.)])\s/.test(l) &&
        ((hashes && (!level || hashes <= level)) || OTHER_HEADING.test(t) || /^[*_#\s]*(?:APPROVED|CHANGES REQUIRED)[*_.\s]*$/.test(l) || /^gate:/i.test(l) || (marker && t === bare(marker)));
      if (ends) level = null;
      if (sure.includes(l)) continue;
      if (level !== null && !isNone(t)) loose.push(`blocking: ${l}`);
      else if (level === null && saysBlocking(l)) loose.push(l);
    }
  }
  return { sure, loose };
}

/** Decision session: DECIDED: <choice> with Reason/Alternatives/Assumptions, or NEEDS OWNER: <what>. */
export function parseDecision(text) {
  const first = firstLine(text);
  const owner = first.match(/^NEEDS OWNER:\s*(.+)$/);
  if (owner) return { kind: "needs-owner", what: withBelow(owner[1].trim(), text, ["DECIDED", "NEEDS OWNER"]) };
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
 * allowed one (`GOING`) is not that word. The rest of the first line is `detail`; for NEEDS OWNER also the lines below
 * it, up to the first heading or allowed word.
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
      // A question's options and reason often follow on the lines below.
      if (word === "NEEDS OWNER") detail = withBelow(detail, text, allowed);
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
