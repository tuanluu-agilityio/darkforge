import { spawn, spawnSync } from "node:child_process";
import readline from "node:readline";

const real = {
  run(cmd, args = [], opts = {}) {
    return normalize(spawnSync(cmd, args, { cwd: opts.cwd, input: opts.input, env: opts.env, encoding: "utf8", windowsHide: true }));
  },
  runShell(command, opts = {}) {
    return normalize(spawnSync(command, { cwd: opts.cwd, input: opts.input, encoding: "utf8", shell: true, windowsHide: true }));
  },
};

function normalize(r) {
  if (r.error) {
    const missing = r.error.code === "ENOENT";
    return { code: missing ? 127 : r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr || r.error.message };
  }
  return { code: r.status ?? 1, stdout: r.stdout ?? "", stderr: r.stderr ?? "" };
}

let runner = null;

/** Replace the subprocess runner (tests). fake(cmdOrCommand, args, opts) => {code, stdout, stderr}. */
export function setRunner(fake) {
  runner = fake;
}
export function resetRunner() {
  runner = null;
}

export function run(cmd, args = [], opts = {}) {
  return runner ? runner(cmd, args, opts) : real.run(cmd, args, opts);
}

export function runShell(command, opts = {}) {
  return runner ? runner(command, [], { ...opts, shell: true }) : real.runShell(command, opts);
}

/** Kill a process and all its children: taskkill /T on Windows, the process group elsewhere. */
function killTree(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      try {
        child.kill("SIGKILL");
      } catch {
        // already gone
      }
    }
  }
}

const realStream = (cmd, args = [], { cwd, env, onLine = () => {}, onSpawn = () => {}, timeoutMs = 0 } = {}) =>
  new Promise((resolve, reject) => {
    let child;
    try {
      // No shell: arguments never pass through a command interpreter. stdin ignored (claude -p waits for it otherwise).
      child = spawn(cmd, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    } catch (e) {
      reject(e);
      return;
    }
    let timedOut = false;
    let timer = null;
    if (child.pid) onSpawn(child.pid);
    child.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    readline.createInterface({ input: child.stdout }).on("line", (l) => onLine(l));
    child.stderr.resume();
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
    }
    child.once("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, timedOut });
    });
  });

/**
 * A shell command without blocking the event loop (timers, heartbeats and requests keep running). Kills the whole tree
 * after timeoutMs (0 = no limit). Resolves { code, stdout, stderr, timedOut }.
 */
export function runShellAsync(command, { cwd, timeoutMs = 0 } = {}) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd, shell: true, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], detached: process.platform !== "win32" });
    const out = [];
    const err = [];
    let timedOut = false;
    let timer = null;
    child.stdout.on("data", (d) => out.push(d));
    child.stderr.on("data", (d) => err.push(d));
    if (timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        killTree(child);
      }, timeoutMs);
    }
    const done = (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8"), timedOut });
    };
    child.once("error", (e) => {
      err.push(Buffer.from(String(e.message)));
      done(1);
    });
    child.once("close", done);
  });
}

let streamRunner = null;

/** Replace the streaming runner (tests). fake(cmd, args, opts) => Promise<{code, timedOut}>. */
export function setStreamRunner(fake) {
  streamRunner = fake;
}
export function resetStreamRunner() {
  streamRunner = null;
}

/** Run a command, calling onLine for each stdout line; kills the whole tree after timeoutMs. */
export function spawnStream(cmd, args = [], opts = {}) {
  return streamRunner ? streamRunner(cmd, args, opts) : realStream(cmd, args, opts);
}

/** Kill a process tree by pid (df run stop --now). */
export function killPid(pid) {
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/pid", String(pid), "/T", "/F"], { windowsHide: true });
    return;
  }
  try {
    process.kill(-pid, "SIGTERM");
  } catch {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      // already gone
    }
  }
}
