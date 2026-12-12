import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { buildDemo } from "../scripts/dev/demo-project.mjs";
import { collect } from "../scripts/lib/dashboard.mjs";
import "./helpers/isolated-home.mjs";

// The README screenshots come from this demo: if the dashboard data changes shape, the demo must still show a run in review.
test("README demo project: a run reviewing T23 in round 2 with one decision waiting", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "df-demo-"));
  try {
    const now = new Date();
    buildDemo(dir, now);
    const d = collect(dir, now);
    assert.equal(d.flow.mode, "run");
    assert.equal(d.flow.task, "T23");
    assert.equal(d.flow.round, 2);
    assert.equal(d.flow.items.find((i) => i.key === "review").state, "current");
    assert.deepEqual(d.run.autoDecisions.filter((x) => x.state === "pending").map((x) => x.id), ["D-014"]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
