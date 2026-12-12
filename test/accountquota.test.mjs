import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { accountQuotaFile, freshestQuota, quotaReading, readAccountQuota, writeAccountQuota } from "../scripts/lib/accountquota.mjs";

function home(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "df quota "));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return path.join(dir, ".darkforge", "quota.json");
}

const event = {
  at: "2026-12-12T07:06:35.404Z", kind: "quota", status: "allowed", fiveHour: 0.49, sevenDay: 0.08, resetsAt: 1797067800,
  windows: { fiveHour: { used: 0.49, resetsAt: 1797067800 }, sevenDay: { used: 0.08, resetsAt: 1797631200 } },
};

test("quotaReading takes both windows with their own reset times", () => {
  assert.deepEqual(quotaReading(event, "darkguide"), {
    at: "2026-12-12T07:06:35.404Z", status: "allowed", project: "darkguide",
    fiveHour: { used: 0.49, resetsAt: 1797067800 }, sevenDay: { used: 0.08, resetsAt: 1797631200 },
  });
});

test("quotaReading of an older event without windows keeps the numbers; the 5h window takes the event's reset", () => {
  const r = quotaReading({ at: "2026-12-08T05:18:58Z", status: "allowed", fiveHour: 0.3, sevenDay: 0.48, resetsAt: 1796712600 });
  assert.deepEqual(r.fiveHour, { used: 0.3, resetsAt: 1796712600 });
  assert.deepEqual(r.sevenDay, { used: 0.48, resetsAt: null });
  assert.equal(r.project, null);
});

test("quotaReading is null without a time or without any window", () => {
  assert.equal(quotaReading({ ...event, at: "nope" }), null);
  assert.equal(quotaReading({ at: event.at, status: "allowed" }), null);
  assert.equal(quotaReading(null), null);
});

test("freshestQuota picks the latest reading and skips nulls", () => {
  const a = quotaReading(event, "a");
  const b = quotaReading({ ...event, at: "2026-12-12T02:00:17Z" }, "b");
  assert.equal(freshestQuota([b, null, a]).project, "a");
  assert.equal(freshestQuota([null]), null);
});

test("writeAccountQuota round-trips and never replaces a newer reading with an older one", (t) => {
  const file = home(t);
  assert.equal(readAccountQuota(file), null);
  assert.equal(writeAccountQuota(quotaReading(event, "darkguide"), file), true);
  assert.equal(readAccountQuota(file).project, "darkguide");
  assert.equal(writeAccountQuota(quotaReading({ ...event, at: "2026-12-12T02:00:17Z" }, "darkpdf"), file), false);
  assert.equal(readAccountQuota(file).project, "darkguide");
});

test("readAccountQuota ignores a broken file", (t) => {
  const file = home(t);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "{not json");
  assert.equal(readAccountQuota(file), null);
  fs.writeFileSync(file, JSON.stringify({ at: "x", fiveHour: 7 }));
  assert.equal(readAccountQuota(file), null);
});

test("accountQuotaFile follows DARKFORGE_HOME", (t) => {
  const prev = process.env.DARKFORGE_HOME;
  t.after(() => (prev === undefined ? delete process.env.DARKFORGE_HOME : (process.env.DARKFORGE_HOME = prev)));
  process.env.DARKFORGE_HOME = path.join(os.tmpdir(), "h");
  assert.equal(accountQuotaFile(), path.join(os.tmpdir(), "h", ".darkforge", "quota.json"));
});
