import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { approvedBlocking, parseBuilderReport, parseDecision, parseReviewReport, parseManager, parseChief, parseChecks } from "../scripts/lib/report.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));

test("builder DONE with decisions and how to try", () => {
  const r = parseBuilderReport("DONE\nGate: ALL CHECKS PASSED\nDecisions:\n- CSV over JSON\n- keep order\nHow to try: npm start, open /sum\n");
  assert.equal(r.status, "done");
  assert.deepEqual(r.decisions, ["CSV over JSON", "keep order"]);
  assert.equal(r.howToTry, "npm start, open /sum");
});

test("builder decisions on one line, or none", () => {
  assert.deepEqual(parseBuilderReport("DONE\nDecisions: use CSV\nHow to try: npm test").decisions, ["use CSV"]);
  assert.deepEqual(parseBuilderReport("DONE\nDecisions: none\nHow to try: -").decisions, []);
});

test("builder BLOCKED and QUESTION carry the detail", () => {
  assert.deepEqual(
    { ...parseBuilderReport("BLOCKED: no API key for the sandbox; continue when SANDBOX_KEY is set\ntried 3 approaches") },
    { status: "blocked", detail: "no API key for the sandbox; continue when SANDBOX_KEY is set", decisions: [], howToTry: "" },
  );
  const q = parseBuilderReport("\n\nQUESTION: error text for empty input? options: A 'required', B 'missing value'");
  assert.equal(q.status, "question");
  assert.match(q.detail, /^error text for empty input\?/);
});

test("unknown builder first line", () => {
  assert.equal(parseBuilderReport("I finished the task.").status, "unknown");
  assert.equal(parseBuilderReport("").status, "unknown");
});

test("reviewer approved", () => {
  const r = parseReviewReport("APPROVED\nsrc/a.ts:3 - trailing space - should-fix\nALL CHECKS PASSED");
  assert.equal(r.approved, true);
  assert.deepEqual(r.blocking, []);
  assert.deepEqual(r.shouldFix, ["src/a.ts:3 - trailing space - should-fix"]);
  assert.equal(r.gateLine, "ALL CHECKS PASSED");
});

test("reviewer changes required lists blocking defects", () => {
  const r = parseReviewReport("CHANGES REQUIRED\n- src/sum.ts:4 — sum('1',2) returns '12' — blocking\n- src/sum.ts:9 naming - should-fix\nCHECK FAILED: test sum");
  assert.equal(r.approved, false);
  assert.deepEqual(r.blocking, ["- src/sum.ts:4 — sum('1',2) returns '12' — blocking"]);
  assert.equal(r.shouldFix.length, 1);
});

test("reviewer unreadable is blocking", () => {
  const r = parseReviewReport("Looks fine to me");
  assert.equal(r.approved, false);
  assert.deepEqual(r.blocking, ["reviewer report unreadable"]);
  const empty = parseReviewReport("CHANGES REQUIRED\nnothing specific");
  assert.deepEqual(empty.blocking, ["reviewer asked for changes without a blocking defect line"]);
});

test("decision DECIDED", () => {
  const d = parseDecision("DECIDED: message 'value required'\nReason: matches existing validators in src/validate.ts\nAlternatives: 'missing value'\nAssumptions: English only");
  assert.deepEqual(d, {
    kind: "decided",
    choice: "message 'value required'",
    reason: "matches existing validators in src/validate.ts",
    alternatives: "'missing value'",
    assumptions: "English only",
  });
});

test("decision NEEDS OWNER", () => {
  assert.deepEqual(parseDecision("NEEDS OWNER: which payment provider; needs a contract"), { kind: "needs-owner", what: "which payment provider; needs a contract" });
});

test("decision without DECIDED is needs-owner", () => {
  assert.deepEqual(parseDecision("I think A is best"), { kind: "needs-owner", what: "decision report unreadable" });
  assert.deepEqual(parseDecision("DECIDED: A\n(no reason)"), { kind: "needs-owner", what: "decision report unreadable" });
});

test("reviewer ESCALATE: security line is returned and never read as a defect", () => {
  const r = parseReviewReport("APPROVED\nESCALATE: security - parses an uploaded file name into a path\nsrc/a.ts:3 - naming - should-fix\nALL CHECKS PASSED");
  assert.equal(r.approved, true);
  assert.equal(r.escalate, "parses an uploaded file name into a path");
  assert.equal(r.shouldFix.length, 1);
  const c = parseReviewReport("CHANGES REQUIRED\n**ESCALATE: security** - a blocking call on user input; should-fix later\n- src/a.ts:4 - crash - blocking\nCHECK FAILED");
  assert.equal(c.escalate, "a blocking call on user input; should-fix later");
  assert.deepEqual(c.blocking, ["- src/a.ts:4 - crash - blocking"]);
  assert.deepEqual(c.shouldFix, []);
  assert.equal(parseReviewReport("APPROVED\nESCALATE: security\nALL CHECKS PASSED").escalate, "security surface");
  assert.equal(parseReviewReport("APPROVED\nALL CHECKS PASSED").escalate, "");
  assert.equal(parseReviewReport("Looks fine to me").escalate, "");
});

test("reviewer APPROVED with a blocking defect line is a conflict, not an approval", () => {
  const r = parseReviewReport("APPROVED\n- src/a.js:10 - empty input crashes - blocking\nsrc/b.js:2 naming - should-fix\nALL CHECKS PASSED");
  assert.equal(r.approved, false);
  assert.equal(r.conflict, true);
  assert.deepEqual(r.blocking, ["- src/a.js:10 - empty input crashes - blocking"]);
  assert.equal(r.shouldFix.length, 1);
});

test("reviewer APPROVED that only mentions the word blocking stays approved", () => {
  for (const text of ["APPROVED\nNo blocking defects found.\nALL CHECKS PASSED", "APPROVED\nblocking: none\nALL CHECKS PASSED", "APPROVED\nsrc/a.js:10 - no blocking defect here, naming only - should-fix\nALL CHECKS PASSED"]) {
    const r = parseReviewReport(text);
    assert.equal(r.approved, true, text);
    assert.deepEqual(r.blocking, [], text);
    assert.ok(!r.conflict, text);
  }
});

test("manager: each first line, emphasis, CRLF and assumptions", () => {
  assert.deepEqual(parseManager("PLANNED: phase 2 planned\nAssumptions:\n- uses SQLite\n- no auth\n"), { kind: "planned", detail: "phase 2 planned", assumptions: ["uses SQLite", "no auth"] });
  assert.equal(parseManager("**QUESTION:** which db?\r\n").kind, "question");
  assert.equal(parseManager("`BLOCKED:` no roadmap\r\n").kind, "blocked");
  assert.equal(parseManager("\n\n**BLOCKED**: no roadmap").detail, "no roadmap");
  assert.deepEqual(parseManager("PLANNED: x\r\nAssumptions: none\r\n").assumptions, []);
});

test("manager: anything else is unknown, never planned", () => {
  for (const t of ["", "Done planning", "PLANNEDX: x", "PLANNED", "I think PLANNED: x"]) assert.equal(parseManager(t).kind, "unknown", t);
});

test("chief: each allowed word, bold, detail and CRLF", () => {
  const allowed = ["GO", "RESTRUCTURE", "NEEDS OWNER"];
  assert.deepEqual(parseChief("GO\n", allowed), { kind: "GO", detail: "", brief: "", log: [], handoff: "", defects: [] });
  assert.equal(parseChief("**GO**\r\n", allowed).kind, "GO");
  assert.equal(parseChief("`GO`", allowed).kind, "GO");
  const a = parseChief("GO phase 2", allowed);
  assert.deepEqual([a.kind, a.detail], ["GO", "phase 2"]);
  const b = parseChief("**GO**: phase 2 ready", allowed);
  assert.deepEqual([b.kind, b.detail], ["GO", "phase 2 ready"]);
  const c = parseChief("GO \u2014 all clear", allowed);
  assert.deepEqual([c.kind, c.detail], ["GO", "all clear"]);
  const d = parseChief("NEEDS OWNER: pick a db", allowed);
  assert.deepEqual([d.kind, d.detail], ["NEEDS OWNER", "pick a db"]);
  assert.equal(parseChief("**NEEDS OWNER**", allowed).kind, "NEEDS OWNER");
});

test("chief: a word not allowed, or only a prefix, is unknown", () => {
  assert.equal(parseChief("CONTINUE", ["GO", "RESTRUCTURE", "NEEDS OWNER"]).kind, "unknown");
  assert.equal(parseChief("GOING ahead", ["GO"]).kind, "unknown");
  assert.equal(parseChief("GO_ON", ["GO"]).kind, "unknown");
  assert.equal(parseChief("", ["GO"]).kind, "unknown");
  assert.equal(parseChief("GO", []).kind, "unknown");
  assert.equal(parseChief("NEEDS OWNERS: x", ["NEEDS OWNER"]).kind, "unknown");
});

test("chief: sections, CRLF, missing sections empty", () => {
  const t = "CONTINUE\r\n## Brief\r\nBuild the api.\r\nThen the ui.\r\n## Log\r\n- did A\r\n* did B\r\n## Handoff\r\nline one\r\nline two\r\n## Defects\r\n- src/a.mjs:3 blocking\r\n";
  const r = parseChief(t, ["CONTINUE", "FIX"]);
  assert.equal(r.kind, "CONTINUE");
  assert.equal(r.brief, "Build the api.\nThen the ui.");
  assert.deepEqual(r.log, ["did A", "did B"]);
  assert.equal(r.handoff, "line one\nline two");
  assert.deepEqual(r.defects, ["src/a.mjs:3 blocking"]);
  const e = parseChief("FIX\n## Defects\n- none\n", ["FIX"]);
  assert.deepEqual([e.brief, e.log, e.handoff, e.defects], ["", [], "", []]);
});

test("checks: pass, fail, not run, missing and twice give the brief's counts", () => {
  const t = "CHECK R1.1 PASS - ok\nCHECK R2.1 FAIL - exit 1\nCHECK R2.2 NOT RUN - no Docker\nCHECK R4.1 PASS - ok\nCHECK R4.1 FAIL - broke\nCHECK R9.9 PASS - not asked\n";
  const r = parseChecks(t, ["R1.1", "R2.1", "R2.2", "R3.1", "R4.1"]);
  assert.deepEqual(r.passed, ["R1.1"]);
  assert.deepEqual(r.failed, [
    { key: "R2.1", why: "exit 1" },
    { key: "R2.2", why: "no Docker" },
    { key: "R3.1", why: "not reported" },
    { key: "R4.1", why: "reported twice" },
  ]);
});

test("checks: model formatting, dashes, CRLF, bare results", () => {
  const t = "- `CHECK R1.1 PASS` \u2014 fine\r\n**CHECK R1.2 FAIL** \u2013 bad\r\n1. CHECK R1.3 FAIL\r\nCHECK R1.4 NOT RUN\r\n> CHECK R1.5 PASS\r\n";
  const r = parseChecks(t, ["R1.1", "R1.2", "R1.3", "R1.4", "R1.5"]);
  assert.deepEqual(r.passed, ["R1.1", "R1.5"]);
  assert.deepEqual(r.failed, [{ key: "R1.2", why: "bad" }, { key: "R1.3", why: "FAIL" }, { key: "R1.4", why: "NOT RUN" }]);
});

test("checks: R1.1 does not match R1.10, repeats of one result count once, near words do not pass", () => {
  assert.deepEqual(parseChecks("CHECK R1.10 PASS - x", ["R1.1"]).failed, [{ key: "R1.1", why: "not reported" }]);
  assert.deepEqual(parseChecks("CHECK R1.1 PASS - a\nCHECK R1.1 PASS - b", ["R1.1"]), { passed: ["R1.1"], failed: [] });
  assert.equal(parseChecks("CHECK R1.1 PASSED - a", ["R1.1"]).failed[0].why, "not reported");
  assert.equal(parseChecks("CHECK R1.1 FAIL - a\nCHECK R1.1 NOT RUN - b", ["R1.1"]).failed[0].why, "reported twice");
  assert.deepEqual(parseChecks("", []), { passed: [], failed: [] });
});

test("checks: a PASS with anything but a separator after it is not a pass", () => {
  for (const tail of ["PASS (partial)", "PASS/FAIL", "PASS, but flaky", "PASS? unsure", "PASS|FAIL|NOT RUN", "PASS but slow"]) {
    const r = parseChecks(`CHECK R1.1 ${tail}`, ["R1.1"]);
    assert.deepEqual(r, { passed: [], failed: [{ key: "R1.1", why: tail }] }, tail);
  }
  for (const line of ["CHECK R1.1 PASS", "CHECK R1.1 PASS.", "**CHECK R1.1 PASS**", "`CHECK R1.1 PASS`.", "CHECK R1.1 PASS - ok", "CHECK R1.1 PASS: ok", "CHECK R1.1 PASS \u2014 ok"]) {
    assert.deepEqual(parseChecks(line, ["R1.1"]).passed, ["R1.1"], line);
  }
});

test("checks: fenced examples never beat real lines; an all-fenced list is read; an unclosed fence hides nothing", () => {
  const ex = "Format:\n```\nCHECK R1.1 PASS - example\n```\nCHECK R1.1 FAIL - real\n";
  assert.deepEqual(parseChecks(ex, ["R1.1"]).failed, [{ key: "R1.1", why: "real" }]);
  const ex2 = "```\nCHECK R1.1 FAIL - quoted\n```\nCHECK R1.1 PASS - real\n";
  assert.deepEqual(parseChecks(ex2, ["R1.1"]), { passed: ["R1.1"], failed: [] });
  const all = "Results:\n```text\nCHECK R1.1 PASS - ok\nCHECK R1.2 FAIL - bad\n```\n";
  assert.deepEqual(parseChecks(all, ["R1.1", "R1.2"]), { passed: ["R1.1"], failed: [{ key: "R1.2", why: "bad" }] });
  const open = "```\nCHECK R1.1 FAIL - broke\n";
  assert.deepEqual(parseChecks(open, ["R1.1"]).failed, [{ key: "R1.1", why: "broke" }]);
  const open2 = "CHECK R1.1 PASS - a\n```\nCHECK R1.2 FAIL - b\n";
  assert.deepEqual(parseChecks(open2, ["R1.1", "R1.2"]).failed, [{ key: "R1.2", why: "b" }]);
  const unknownOutside = "CHECK R9.9 PASS - x\n```\nCHECK R1.1 PASS - y\n```\n";
  assert.deepEqual(parseChecks(unknownOutside, ["R1.1"]).passed, ["R1.1"]);
});

test("chief: defects heading variants, other headings exact", () => {
  const a = ["CONTINUE\n## Defects found\n- a.mjs:1 blocking", "CONTINUE\n### Open defects\n- a.mjs:1 blocking", "CONTINUE\n**Defects:**\n- a.mjs:1 blocking", "CONTINUE\n**Open DEFECT**\n- a.mjs:1 blocking"];
  for (const t of a) assert.deepEqual(parseChief(t, ["CONTINUE"]).defects, ["a.mjs:1 blocking"], t);
  assert.deepEqual(parseChief("CONTINUE\n## No defects\n", ["CONTINUE"]).defects, []);
  const b = parseChief("CONTINUE\n**Brief:**\nDo x\n### Log\n- l\n# Handoff:\nkeep\n## Notes\nmore\n", ["CONTINUE"]);
  assert.deepEqual([b.brief, b.log, b.handoff], ["Do x", ["l"], "keep\n## Notes\nmore"]);
  assert.equal(parseChief("CONTINUE\n## Handoff\nx\n## Brief notes\ny\n", ["CONTINUE"]).handoff, "x\n## Brief notes\ny");
});

test("chief: none in other forms and fence lines are not defects; prose stays", () => {
  const body = ["**None**", "None found.", "(none)", "No open defects.", "- none", "No defects", "```", "~~~text"].join("\n");
  assert.deepEqual(parseChief(`CONTINUE\n## Defects\n${body}\n`, ["CONTINUE"]).defects, []);
  const r = parseChief("CONTINUE\n## Defects\nNone of the tests run\n```\nsrc/a.mjs:2 blocking\n```\n", ["CONTINUE"]);
  assert.deepEqual(r.defects, ["None of the tests run", "src/a.mjs:2 blocking"]);
});

test("chief: defect lines that look like headings stay defects; only plain titles open a section", () => {
  const A = ["CONTINUE"];
  assert.deepEqual(parseChief("CONTINUE\n## Defects\n**Defect 1** src/a.mjs:3 **blocking**\n- src/b.mjs:1 blocking\n", A).defects, ["**Defect 1** src/a.mjs:3 **blocking**", "src/b.mjs:1 blocking"]);
  assert.deepEqual(parseChief("CONTINUE\n## Defects\n**src/a.mjs:3 blocking defect**\n", A).defects, ["**src/a.mjs:3 blocking defect**"]);
  assert.deepEqual(parseChief("CONTINUE\n## Defects\n### Defect 1: src/a.mjs:3 is blocking\n", A).defects, ["### Defect 1: src/a.mjs:3 is blocking"]);
  for (const h of ["## Defects (2)", "## Open defects:", "**Defects found:**", "**Defects**:", "**Defects:**"]) {
    assert.deepEqual(parseChief(`CONTINUE\n${h}\n- a.mjs:1 blocking\n`, A).defects, ["a.mjs:1 blocking"], h);
  }
  const hand = parseChief("CONTINUE\n## Handoff\nx\n### Defects fixed in phase 1\ny\n## Defects\n- none\n", A);
  assert.equal(hand.handoff, "x\n### Defects fixed in phase 1\ny");
  assert.deepEqual(hand.defects, []);
  assert.equal(parseChief("CONTINUE\n**Brief** now\nBuild\n", A).brief, "");
});

test("approvedBlocking: what a report that says APPROVED still calls blocking", () => {
  const of = (...body) => approvedBlocking(["APPROVED", ...body, "ALL CHECKS PASSED"].join("\n"), "ALL CHECKS PASSED");
  // With a place: a defect at once, as for a task review.
  for (const l of [
    "src/a.js:1 leak, blocking",
    "- src/a.js:4 authorization checks on upload: none - blocking",
    "- src/a.js:10 the retry limit is 0 - blocking",
    "- src/a.js:12 error when the user is not found - blocking",
    "src/a.js:7 validation reports no problems - blocking",
    "src/a.js:4 blocking: none, no check at all",
    "src/a.js:5 uses non-blocking write, data lost, blocking",
  ]) assert.deepEqual(of(l), { sure: [l], loose: [] }, l);
  // Without one, or not clearly a severity: the reviewer is asked.
  for (const l of [
    "- tests for Review Focus 3: none - blocking",
    "- R1 upload has no authorization check, blocking",
    "**Blocking**: tokens in the log",
    "blocking - no authorization check on upload",
    "R1 open to all (blocking); naming (should-fix)",
    "src/a.js:3 blocking I/O in a loop, should-fix",
    "Nothing here is blocking.",
    "The earlier blocking defect of task 003 is fixed",
    "No blocking defects, but R1 is open to all",
  ]) assert.deepEqual(of(l), { sure: [], loose: [l] }, l);
  for (const l of [
    "No blocking defects.", "- no blocking issues", "There are no blocking defects.", "No blocking defects were found.", "No blocking defects found", "0 blocking", "Blocking: none", "Blocking defects: none.",
    "**Blocking:** none", "Blocking: 0", "blocking (none)", "## Blocking (0)", "src/a.js:1 slow, non-blocking", "src/a.js:1 slow, not blocking", "Non-blocking: naming", "This is not blocking.", "ESCALATE: security - blocking call",
  ]) assert.deepEqual(of(l), { sure: [], loose: [] }, l);

  const under = (...body) => of(...body).loose;
  assert.deepEqual(under("## Blocking", "", "none"), []);
  assert.deepEqual(under("## Blocking", "- None.", "## Should-fix", "- slow"), []);
  assert.deepEqual(under("**Blocking defects:**", "- R1 open to all", "Should-fix:", "- slow"), ["blocking: - R1 open to all"]);
  assert.deepEqual(under("## Blocking (2)", "- uses non-blocking write, data lost", "- R2 open to all"), ["blocking: - uses non-blocking write, data lost", "blocking: - R2 open to all"]);
  assert.deepEqual(under("## Blocking", "### R1", "**Upload unauthenticated**", "## Notes", "fine"), ["blocking: ### R1", "blocking: **Upload unauthenticated**"]);
  assert.deepEqual(of("## Blocking", "- src/a.js:1 leak, blocking", "- R2 open to all"), { sure: ["- src/a.js:1 leak, blocking"], loose: ["blocking: - R2 open to all"] });
  // No gate line: the last line is an item too.
  assert.deepEqual(approvedBlocking("APPROVED\nBlocking:\nR1 open to all", "ALL CHECKS PASSED").loose, ["blocking: R1 open to all"]);
  assert.deepEqual(approvedBlocking("APPROVED, but R1 is open to all: blocking").loose, ["APPROVED, but R1 is open to all: blocking"]);
  assert.deepEqual(approvedBlocking("**APPROVED** - no blocking defects").loose, []);
});

// ---- reports of the live probe (2026-12-09), shortened ----
const live = (name) => fs.readFileSync(path.join(here, "fixtures", "live", name), "utf8");

test("live D2: a NEEDS OWNER question keeps its options on the lines below, up to the next heading", () => {
  const r = parseChief(live("chief-needs-owner.md"), ["GO", "RESTRUCTURE", "NEEDS OWNER"]);
  assert.equal(r.kind, "NEEDS OWNER");
  assert.match(r.detail, /^What format should notes\.json have\?/);
  assert.match(r.detail, /Options:\n- \(a\) A JSON array of strings/);
  assert.match(r.detail, /- \(c\) An object with a version field/);
  assert.match(r.detail, /I recommend \(c\)\./);
  assert.doesNotMatch(r.detail, /## Log|Phase 1 is held/);
  assert.equal(r.log.length, 2);
  // Up to a report keyword or a heading of any kind; other verdicts keep their first line.
  assert.equal(parseChief("NEEDS OWNER: pick a db\n- a: sqlite\n- b: postgres\n**Brief**\nx", ["GO", "NEEDS OWNER"]).detail, "pick a db\n- a: sqlite\n- b: postgres");
  assert.equal(parseChief("NEEDS OWNER: pick a db\n\nGO phase 1\nmore", ["GO", "NEEDS OWNER"]).detail, "pick a db");
  assert.equal(parseChief("NEEDS OWNER:\nWhich db?\n# Log\n- l", ["NEEDS OWNER"]).detail, "Which db?");
  assert.equal(parseChief("RESTRUCTURE: split phase 2\nbecause it is big\n## Log\n- l", ["RESTRUCTURE"]).detail, "split phase 2");
  assert.equal(parseChief("FIX\nsome prose\n## Defects\n- a.mjs:1", ["FIX", "NEEDS OWNER"]).detail, "");
});

test("live D2: a decision's NEEDS OWNER keeps the lines below it", () => {
  assert.deepEqual(parseDecision("NEEDS OWNER: which payment provider?\n- a: Stripe\n- b: Adyen\nReason: needs a contract"), { kind: "needs-owner", what: "which payment provider?\n- a: Stripe\n- b: Adyen" });
});

test("live D3: a clear negation inside a longer line is no blocking line; a real one still is", () => {
  assert.deepEqual(approvedBlocking(live("phase-review-approved.md"), "ALL CHECKS PASSED"), { sure: [], loose: [] });
  const of = (l) => approvedBlocking(`APPROVED\n${l}\nALL CHECKS PASSED`, "ALL CHECKS PASSED").loose;
  for (const l of [
    "I found no blocking defects. Phase 1 has one task (001).",
    "We found no blocking issues. The rest is naming.",
    "Nothing blocking. Two should-fix items below.",
    "Nothing blocking was found; the gate passed.",
    "Three findings below. None are blocking.",
    "None of them are blocking. Details below.",
    "There are no blocking defects. Phase 2 can build on the store.",
  ]) assert.deepEqual(of(l), [], l);
  for (const l of [
    "I found no blocking defects. R1 upload is open to all, which is blocking.",
    "No blocking defects, but R1 is open to all",
    "Nothing here is blocking.",
    "I found no blocking defects, except that R1 is open to all.",
    "I found no blocking defects in the store, but the upload in R1 is blocking",
    "Nothing blocking in the store, but the upload leaks: blocking",
  ]) assert.deepEqual(of(l), [l], l);
});

test("live D4: only list items and located lines are should-fix items, not a sentence about them", () => {
  const first = parseReviewReport(live("phase-review-approved.md"));
  assert.equal(first.approved, true);
  assert.equal(first.shouldFix.length, 3);
  assert.ok(first.shouldFix.every((l) => /^\d\. `/.test(l)));
  const again = parseReviewReport(live("phase-review-retry.md"));
  assert.equal(again.approved, true);
  assert.deepEqual(again.shouldFix, first.shouldFix);
  assert.deepEqual(approvedBlocking(live("phase-review-retry.md"), "ALL CHECKS PASSED"), { sure: [], loose: [] });
  const c = parseReviewReport("CHANGES REQUIRED\nEverything else is should-fix.\n- naming of x - should-fix\n- src/a.js:1 crash - blocking\nGATE FAILED");
  assert.deepEqual(c.shouldFix, ["- naming of x - should-fix"]);
});

test("an APPROVED report without a gate line is approved", () => {
  const r = parseReviewReport("APPROVED\n- src/a.js:3 - name could be clearer - should-fix");
  assert.equal(r.approved, true);
  assert.deepEqual(r.blocking, []);
});
