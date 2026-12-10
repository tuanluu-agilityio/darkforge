import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEFAULT_CONFIG, findProjectRoot, loadConfig, validateConfig } from "../scripts/lib/config.mjs";

function tmpProject(cfg) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge test "));
  fs.mkdirSync(path.join(root, ".darkforge"));
  const text = typeof cfg === "string" ? cfg : JSON.stringify(cfg);
  fs.writeFileSync(path.join(root, ".darkforge", "config.json"), text);
  return root;
}

test("minimal config equals defaults", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1 }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.config, DEFAULT_CONFIG);
});

test("partial merge keeps other defaults; arrays replace", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1, models: { banned: ["fable"] }, git: { remote: null } }));
  assert.equal(r.ok, true);
  assert.deepEqual(r.config.models.banned, ["fable"]);
  assert.deepEqual(r.config.models.tiers, DEFAULT_CONFIG.models.tiers);
  assert.equal(r.config.git.remote, null);
  assert.equal(r.config.git.baseBranch, "main");
});

test("unknown fields are kept", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1, extra: { a: 1 } }));
  assert.deepEqual(r.config.extra, { a: 1 });
});

test("schemaVersion 2 rejected", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 2 }));
  assert.equal(r.ok, false);
  assert.match(r.error, /schemaVersion/);
});

test("wrong types name the field", () => {
  let r = loadConfig(tmpProject({ schemaVersion: 1, riskAreas: "x" }));
  assert.equal(r.ok, false);
  assert.match(r.error, /riskAreas/);
  r = loadConfig(tmpProject({ schemaVersion: 1, models: { requireExplicit: "bogus" } }));
  assert.equal(r.ok, false);
  assert.match(r.error, /models\.requireExplicit/);
  r = loadConfig(tmpProject({ schemaVersion: 1, git: { mergeMethod: "x" } }));
  assert.match(r.error, /git\.mergeMethod/);
  r = loadConfig(tmpProject({ schemaVersion: 1, superpowers: "x" }));
  assert.match(r.error, /superpowers/);
  r = loadConfig(tmpProject({ schemaVersion: 1, gate: { quiet: "yes" } }));
  assert.match(r.error, /gate\.quiet/);
  r = loadConfig(tmpProject({ schemaVersion: 1, git: { remote: 5 } }));
  assert.match(r.error, /git\.remote/);
});

test("invalid JSON and missing file", () => {
  assert.equal(loadConfig(tmpProject("{nope")).ok, false);
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge test "));
  assert.equal(loadConfig(empty).ok, false);
});

test("non-object root rejected", () => {
  assert.equal(loadConfig(tmpProject("[]")).ok, false);
});

test("returns a fresh copy", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1 }));
  r.config.models.tiers.push("x");
  r.config.routing.low.implementer.model = "zzz";
  assert.deepEqual(DEFAULT_CONFIG.models.tiers, ["haiku", "sonnet", "opus", "fable"]);
  assert.equal(DEFAULT_CONFIG.routing.low.implementer.model, "sonnet");
});

test("findProjectRoot from nested dir with spaces", () => {
  const root = tmpProject({ schemaVersion: 1 });
  const nested = path.join(root, "a b", "c d");
  fs.mkdirSync(nested, { recursive: true });
  assert.equal(findProjectRoot(nested), root);
  const none = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge test "));
  assert.equal(findProjectRoot(none), null);
});

test("array and map elements must be strings", () => {
  for (const [cfg, field] of [
    [{ models: { tiers: ["haiku", 3] } }, /models\.tiers\[1\]/],
    [{ models: { banned: [null] } }, /models\.banned\[0\]/],
    [{ riskAreas: [{}] }, /riskAreas\[0\]/],
    [{ git: { requiredChecks: ["ci", false] } }, /git\.requiredChecks\[1\]/],
    [{ models: { floors: { builder: 5 } } }, /models\.floors\.builder/],
  ]) {
    const r = loadConfig(tmpProject({ schemaVersion: 1, ...cfg }));
    assert.equal(r.ok, false, JSON.stringify(cfg));
    assert.match(r.error, field);
  }
});

test("a __proto__ key in the file never changes an object's prototype", () => {
  const text = '{"schemaVersion":1,"models":{"floors":{"__proto__":{"builder":"opus"}}},"__proto__":{"polluted":1}}';
  const r = loadConfig(tmpProject(text));
  assert.equal(r.ok, true, r.error);
  assert.equal(Object.getPrototypeOf(r.config.models.floors), Object.prototype);
  assert.equal(r.config.models.floors.builder, undefined);
  assert.equal(Object.getPrototypeOf(r.config), Object.prototype);
  assert.equal(r.config.polluted, undefined);
  assert.equal({}.builder, undefined);
});

test("high risk defaults to a Sonnet implementer and an Opus reviewer", () => {
  const want = { implementer: { agent: "specialist", model: "sonnet", effort: "high" }, reviewer: { agent: "security-reviewer", model: "opus", effort: "high" } };
  assert.deepEqual(DEFAULT_CONFIG.routing.high, want);
  const vr = validateConfig({ schemaVersion: 1 });
  assert.equal(vr.ok, true);
  assert.deepEqual(vr.config.routing.high, want);
  const root = tmpProject({ schemaVersion: 1, routing: { high: { implementer: { model: "opus" } } } });
  assert.equal(loadConfig(root).config.routing.high.implementer.model, "opus");
});

test("config: run defaults", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1 }));
  assert.ok(r.ok);
  assert.deepEqual(r.config.run, {
    autonomy: "decide-safe", budgetTokens: 0, projectBudgetTokens: 0, spikes: "ask", chiefModel: "", waitOnLimit: true, mergeWaitMinutes: 60, maxPhaseReviews: 3, sessionTimeoutMinutes: 45, stallWarnMinutes: 10, allowPush: false, allowWeb: false,
    denyRead: [], keepPlugins: ["darkforge"], sessionMaxUsd: 0, pluginDir: "", claudeCommand: "claude",
    maxRestarts: 5, restartDelaySeconds: 45, minFreeMb: 500,
  });
});

test("config: run.autonomy enum", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1, run: { autonomy: "yolo" } }));
  assert.equal(r.ok, false);
  assert.match(r.error, /run\.autonomy must be one of "decide-safe", "ask"/);
});

test("config: run.denyRead must be string array", () => {
  const r = loadConfig(tmpProject({ schemaVersion: 1, run: { denyRead: [1] } }));
  assert.equal(r.ok, false);
  assert.match(r.error, /run\.denyRead/);
});

test("run.projectBudgetTokens and run.spikes: defaults and validation", () => {
  const load = (cfg) => loadConfig(tmpProject({ schemaVersion: 1, ...cfg }));
  assert.equal(DEFAULT_CONFIG.run.projectBudgetTokens, 0);
  assert.equal(DEFAULT_CONFIG.run.spikes, "ask");
  const bad = load({ run: { spikes: "always", projectBudgetTokens: "many" } });
  assert.equal(bad.ok, false);
  assert.ok(/run\.spikes must be one of "ask", "auto"/.test(bad.error));
  assert.ok(/run\.projectBudgetTokens/.test(bad.error));
  assert.equal(load({ run: { spikes: "auto", projectBudgetTokens: 5 } }).config.run.spikes, "auto");
});

test("run.chiefModel, waitOnLimit, mergeWaitMinutes, maxPhaseReviews: defaults and types", () => {
  const load = (run) => loadConfig(tmpProject({ schemaVersion: 1, run }));
  const d = load({}).config.run;
  assert.deepEqual([d.chiefModel, d.waitOnLimit, d.mergeWaitMinutes, d.maxPhaseReviews], ["", true, 60, 3]);
  const bad = load({ chiefModel: 1, waitOnLimit: "yes", mergeWaitMinutes: "60", maxPhaseReviews: null });
  assert.equal(bad.ok, false);
  for (const f of ["chiefModel", "waitOnLimit", "mergeWaitMinutes", "maxPhaseReviews"]) assert.match(bad.error, new RegExp(`run\\.${f} must be`));
  assert.equal(load({ chiefModel: "opus", waitOnLimit: false, mergeWaitMinutes: 5, maxPhaseReviews: 1 }).config.run.chiefModel, "opus");
});

// ---- effort (0.12.0) ----

const OLD_ROUTING = {
  low: { implementer: { agent: "builder", model: "sonnet" }, reviewer: { agent: "reviewer", model: "sonnet" } },
  medium: { implementer: { agent: "builder", model: "sonnet" }, reviewer: { agent: "reviewer", model: "opus" } },
  high: { implementer: { agent: "specialist", model: "sonnet" }, reviewer: { agent: "security-reviewer", model: "opus" } },
};

test("defaults carry effort and ask after 4", () => {
  assert.equal(DEFAULT_CONFIG.routing.low.implementer.effort, "medium");
  assert.equal(DEFAULT_CONFIG.routing.low.reviewer.effort, "medium");
  assert.equal(DEFAULT_CONFIG.routing.medium.reviewer.effort, "high");
  // Owner decision after the measurement: start medium-risk work at medium; escalation raises it to high.
  assert.equal(DEFAULT_CONFIG.routing.medium.implementer.effort, "medium");
  assert.equal(DEFAULT_CONFIG.routing.high.implementer.effort, "high");
  assert.equal(DEFAULT_CONFIG.escalation.askOwnerAfterFixRounds, 4);
});

test("a 0.11.0 config gains the new defaults", () => {
  const r = validateConfig({ schemaVersion: 1, routing: structuredClone(OLD_ROUTING), escalation: { raiseAfterFixRounds: 2, askOwnerAfterFixRounds: 3 } });
  assert.equal(r.ok, true);
  assert.equal(r.config.routing.low.implementer.effort, "medium");
  assert.equal(r.config.routing.high.reviewer.effort, "high");
  assert.equal(r.config.escalation.askOwnerAfterFixRounds, 4);
});

test("an owner's own entry gets no effort", () => {
  const routing = structuredClone(OLD_ROUTING);
  routing.low.implementer = { agent: "builder", model: "opus" };
  const r = validateConfig({ schemaVersion: 1, routing });
  assert.equal(r.ok, true);
  assert.equal("effort" in r.config.routing.low.implementer, false);
  assert.equal(r.config.routing.low.reviewer.effort, "medium");
  const partial = validateConfig({ schemaVersion: 1, routing: { high: { implementer: { model: "opus" } } } });
  assert.equal("effort" in partial.config.routing.high.implementer, false);
});

test("an own effort is kept", () => {
  const r = validateConfig({ schemaVersion: 1, routing: { low: { implementer: { agent: "builder", model: "opus", effort: "low" } } } });
  assert.equal(r.config.routing.low.implementer.effort, "low");
});

test("a bad effort is refused", () => {
  const r = validateConfig({ schemaVersion: 1, routing: { low: { implementer: { agent: "builder", model: "sonnet", effort: "huge" } } } });
  assert.equal(r.ok, false);
  assert.match(r.error, /routing\.low\.implementer\.effort must be one of "low", "medium", "high", "xhigh", "max"/);
});

test("ask after 5 stays 5", () => {
  const r = validateConfig({ schemaVersion: 1, escalation: { askOwnerAfterFixRounds: 5 } });
  assert.equal(r.config.escalation.askOwnerAfterFixRounds, 5);
});

test("ask after 3 is the owner's choice once the config names an effort", () => {
  const r = validateConfig({ schemaVersion: 1, routing: { low: { implementer: { agent: "builder", model: "sonnet", effort: "medium" } } }, escalation: { askOwnerAfterFixRounds: 3 } });
  assert.equal(r.config.escalation.askOwnerAfterFixRounds, 3);
});

test("dashboard.address: default, accepted value and refused values", () => {
  assert.equal(validateConfig({ schemaVersion: 1 }).config.dashboard.address, "");
  assert.equal(validateConfig({ schemaVersion: 1, dashboard: { address: "sir" } }).config.dashboard.address, "sir");
  assert.equal(validateConfig({ schemaVersion: 1, dashboard: { address: "x".repeat(24) } }).ok, true);
  for (const bad of ["x".repeat(25), "a\nb", "a\u0007b", 5]) {
    const r = validateConfig({ schemaVersion: 1, dashboard: { address: bad } });
    assert.equal(r.ok, false);
    assert.match(r.error, /dashboard\.address/);
  }
});
