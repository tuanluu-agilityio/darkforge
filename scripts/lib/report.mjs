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
