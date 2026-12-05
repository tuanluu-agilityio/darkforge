import { test } from "node:test";
import assert from "node:assert/strict";
import { parseBuilderReport, parseDecision, parseReviewReport } from "../scripts/lib/report.mjs";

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
