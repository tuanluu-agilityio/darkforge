import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { resetAtomic, setAtomic, sweepTemp, writeFileAtomic } from "../scripts/lib/atomic.mjs";
import { readRun, writeRun } from "../scripts/lib/run.mjs";
import { readOffset, readState, writeOffset, writeState } from "../scripts/lib/state.mjs";

afterEach(() => resetAtomic());

function dir(t) {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "df atomic "));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
}
const err = (code) => Object.assign(new Error(`${code}: operation not permitted, rename`), { code });
const temps = (d) => fs.readdirSync(d).filter((n) => n.endsWith(".tmp"));

/** A rename that throws `code` the first `times` calls, then renames for real. Counts calls and sleeps. */
function flaky(code, times) {
  const seen = { renames: 0, sleeps: [] };
  setAtomic({
    rename: (a, b) => {
      seen.renames += 1;
      if (seen.renames <= times) throw err(code);
      fs.renameSync(a, b);
    },
    sleep: (ms) => seen.sleeps.push(ms),
  });
  return seen;
}

for (const code of ["EPERM", "EBUSY", "EACCES"]) {
  test(`rename throwing ${code} twice is retried with a backoff, then the file is written`, (t) => {
    const d = dir(t);
    const file = path.join(d, "run.json");
    fs.writeFileSync(file, "old");
    const seen = flaky(code, 2);
    writeFileAtomic(file, "new");
    assert.equal(fs.readFileSync(file, "utf8"), "new");
    assert.equal(seen.renames, 3);
    assert.equal(seen.sleeps.length, 2);
    assert.ok(seen.sleeps[1] > seen.sleeps[0], "the backoff grows");
    assert.deepEqual(temps(d), []);
  });
}

test("rename that never succeeds: the error is thrown, the target is untouched, the temp file is removed", (t) => {
  const d = dir(t);
  const file = path.join(d, "run.json");
  fs.writeFileSync(file, "old");
  const seen = flaky("EPERM", Infinity);
  assert.throws(() => writeFileAtomic(file, "new"), (e) => e.code === "EPERM");
  assert.equal(fs.readFileSync(file, "utf8"), "old");
  assert.ok(seen.renames >= 5, `several attempts (got ${seen.renames})`);
  assert.ok(seen.sleeps.reduce((a, b) => a + b, 0) <= 3000, "the whole backoff stays short");
  assert.deepEqual(temps(d), []);
});

test("an error that is not a sharing violation is not retried, and the temp file is removed", (t) => {
  const d = dir(t);
  const file = path.join(d, "state.json");
  const seen = flaky("ENOSPC", Infinity);
  assert.throws(() => writeFileAtomic(file, "x"), (e) => e.code === "ENOSPC");
  assert.equal(seen.renames, 1);
  assert.deepEqual(temps(d), []);
});

test("writeRun survives EPERM on the rename", (t) => {
  const d = dir(t);
  writeRun(d, { id: "r1", status: "running" });
  const seen = flaky("EPERM", 2);
  writeRun(d, { spent: 5 });
  assert.equal(seen.renames, 3);
  assert.equal(readRun(d).spent, 5);
  assert.equal(readRun(d).id, "r1");
  assert.deepEqual(temps(path.join(d, ".darkforge")), []);
});

test("writeState and writeOffset survive EPERM on the rename", (t) => {
  const d = dir(t);
  const seen = flaky("EPERM", 1);
  writeState(d, { task: "007", phase: "implement" });
  assert.equal(readState(d).task, "007");
  writeOffset(d, "/x/t.jsonl", { line: 3, lastId: "a" });
  assert.deepEqual(readOffset(d, "/x/t.jsonl"), { line: 3, lastId: "a" });
  assert.equal(seen.renames, 3);
  assert.deepEqual(temps(path.join(d, ".darkforge")), []);
});

test("sweepTemp removes temp files of dead processes and keeps a live process's", (t) => {
  const d = dir(t);
  const dead = path.join(d, "run.json.999999.deadbeef.tmp");
  const mine = path.join(d, `state.json.${process.pid}.0a0b0c0d.tmp`);
  const live = path.join(d, `run.json.${process.ppid}.0a0b0c0d.tmp`);
  const other = path.join(d, "notes.tmp");
  for (const f of [dead, mine, live, other]) fs.writeFileSync(f, "x");
  fs.writeFileSync(path.join(d, "run.json"), "{}");
  sweepTemp(d);
  assert.deepEqual(fs.readdirSync(d).sort(), ["notes.tmp", "run.json", path.basename(live)].sort());
});

test("sweepTemp on a missing directory does nothing", (t) => {
  sweepTemp(path.join(dir(t), "nope"));
});
