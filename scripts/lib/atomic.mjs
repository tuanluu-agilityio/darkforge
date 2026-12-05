// Atomic file writes for darkforge's state files (.darkforge/run.json, state.json, offsets).
// On Windows a rename onto a file another process has open (a dashboard or hook reading it, antivirus)
// fails with EPERM, EBUSY or EACCES for a moment, so the rename is retried with a short backoff.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const RETRY_CODES = new Set(["EPERM", "EBUSY", "EACCES"]);
/**
 * Waits between rename attempts (ms): 16 attempts, about 1.4 s in all. Many short waits rather than a few long
 * ones: measured on Windows 11 against a process re-reading the file every 20 ms, a rename needed up to about
 * 20 attempts, and waiting longer between them did not make a single attempt more likely to succeed.
 */
const BACKOFF_MS = [5, 10, 15, 20, 30, 40, 50, 75, 100, 100, 150, 150, 200, 200, 250];
const TEMP_RE = /\.(\d+)\.[0-9a-f]{8}\.tmp$/;

const real = {
  rename: (from, to) => fs.renameSync(from, to),
  sleep: (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms),
};
let impl = real;

/** Replace the rename and the synchronous sleep (tests). */
export function setAtomic(fake) {
  impl = { ...real, ...fake };
}
export function resetAtomic() {
  impl = real;
}

/**
 * Write `text` to `file` through a temp file next to it and a rename. A failed rename is retried; when it
 * keeps failing the temp file is removed and the error is thrown, with `file` left as it was.
 * Temp files are named `<file>.<pid>.<8 hex>.tmp`; `.darkforge/*.tmp` is git-ignored.
 */
export function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  try {
    fs.writeFileSync(tmp, text);
    for (let i = 0; ; i++) {
      try {
        impl.rename(tmp, file);
        return;
      } catch (e) {
        if (!RETRY_CODES.has(e?.code) || i >= BACKOFF_MS.length) throw e;
        impl.sleep(BACKOFF_MS[i]);
      }
    }
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

/** Remove temp files in `dir` left by this process or by processes that no longer exist. Best effort. */
export function sweepTemp(dir) {
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  for (const n of names) {
    const pid = Number(n.match(TEMP_RE)?.[1]);
    if (!Number.isInteger(pid) || (pid !== process.pid && alive(pid))) continue;
    try {
      fs.rmSync(path.join(dir, n), { force: true });
    } catch {
      // still open somewhere; the next sweep takes it
    }
  }
}
