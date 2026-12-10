import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_CONFIG } from "../scripts/lib/config.mjs";
import { TIERS, tierIndex, isBelowFloor, route, raiseTier, raiseEffort, label } from "../scripts/lib/models.mjs";

const cfg = () => structuredClone(DEFAULT_CONFIG);

test("tiers and index", () => {
  assert.deepEqual(TIERS, ["haiku", "sonnet", "opus", "fable"]);
  assert.equal(tierIndex("opus", cfg()), 2);
  assert.equal(tierIndex("nope", cfg()), -1);
  const c = cfg(); c.models.tiers = ["a", "b"];
  assert.equal(tierIndex("b", c), 1);
});

test("isBelowFloor", () => {
  assert.equal(isBelowFloor("specialist", "haiku", cfg()), true);
  assert.equal(isBelowFloor("specialist", "sonnet", cfg()), false);
  assert.equal(isBelowFloor("builder", "haiku", cfg()), false);
});

test("isBelowFloor ignores unknown models and floors", () => {
  assert.equal(isBelowFloor("specialist", "claude-xyz", cfg()), false);
  assert.equal(isBelowFloor("specialist", undefined, cfg()), false);
  const c = cfg(); c.models.floors.specialist = "nope";
  assert.equal(isBelowFloor("specialist", "haiku", c), false);
});

test("route", () => {
  const r = route("high", cfg());
  assert.deepEqual(r.implementer, { agent: "specialist", model: "sonnet", effort: "high" });
  assert.deepEqual(r.reviewer, { agent: "security-reviewer", model: "opus", effort: "high" });
  assert.deepEqual(route("low", cfg()).reviewer, { agent: "reviewer", model: "sonnet", effort: "medium" });
});

test("raiseTier", () => {
  assert.equal(raiseTier("sonnet", cfg()), "opus");
  assert.equal(raiseTier("opus", cfg()), "fable");
  const c = cfg(); c.models.banned = ["fable"];
  assert.equal(raiseTier("opus", c), "opus");
  assert.equal(raiseTier("fable", cfg()), "fable");
});

test("floors and routing ignore inherited properties", () => {
  assert.equal(isBelowFloor("constructor", "haiku", cfg()), false);
  assert.equal(isBelowFloor("toString", "haiku", cfg()), false);
  assert.throws(() => route("constructor", cfg()), /unknown risk level/);
  assert.throws(() => route("__proto__", cfg()), /unknown risk level/);
});

test("raiseEffort steps one level and stops at max", () => {
  assert.equal(raiseEffort("medium"), "high");
  assert.equal(raiseEffort("xhigh"), "max");
  assert.equal(raiseEffort("max"), null);
  assert.equal(raiseEffort(undefined), null);
  assert.equal(raiseEffort("huge"), null);
});

test("label shows model/effort, or the model alone", () => {
  assert.equal(label({ model: "opus", effort: "xhigh" }), "opus/xhigh");
  assert.equal(label({ model: "opus" }), "opus");
});
