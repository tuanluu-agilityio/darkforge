import fs from "node:fs";
import path from "node:path";
import { findProjectRoot, loadConfig } from "./config.mjs";
import { run, runShell, runShellAsync } from "./exec.mjs";

const FAIL_RE = /FAIL|error|CHECK FAILED/i;
const NOT_CONFIGURED = "gate command not configured; run /darkforge:init";

/** The word the gate skeletons print for a step nobody replaced with a real command. */
export const PLACEHOLDER = "GATE_NOT_CONFIGURED";

/**
 * Why the gate cannot prove anything yet, or "": no command for this OS, or the command names a script in the
 * project that still has a placeholder step. Reads files only; the gate is not run.
 */
export function gateNotConfigured(root, config) {
  const command = (process.platform === "win32" ? config.gate.command.windows : config.gate.command.unix) ?? "";
  if (!command.trim()) return NOT_CONFIGURED;
  for (const word of command.split(/\s+/)) {
    const rel = word.replace(/^["']|["']$/g, "");
    if (!rel || rel.startsWith("-")) continue;
    const file = path.resolve(root, rel);
    if (path.relative(root, file).startsWith("..")) continue;
    try {
      if (fs.statSync(file).isFile() && fs.readFileSync(file, "utf8").includes(PLACEHOLDER)) {
        return `${rel.replace(/\\/g, "/")} still has placeholder steps (${PLACEHOLDER}); replace them with the project's real commands`;
      }
    } catch {
      // not a file of the project
    }
  }
  return "";
}

function gateFile(root) {
  return path.join(root, ".darkforge", "gate.json");
}

function currentHead(root) {
  const r = run("git", ["rev-parse", "HEAD"], { cwd: root });
  const head = r.stdout.trim();
  return r.code === 0 && head ? head : null;
}

/**
 * `git status` pathspec for dirty checks: the whole tree except darkforge's local, git-ignored
 * files. The tracked .darkforge/config.json still counts.
 */
export const DIRTY_PATHSPEC = [
  ".",
  ":(exclude).darkforge/state.json",
  ":(exclude).darkforge/gate.json",
  ":(exclude).darkforge/offsets",
  ":(exclude).darkforge/ledger.jsonl",
  ":(exclude).darkforge/run.json",
  ":(exclude).darkforge/runs",
  ":(exclude).darkforge/run-requests",
  // temp files of atomic writes (atomic.mjs); one can be left behind when a process is killed mid-write
  ":(exclude).darkforge/*.tmp",
];

/** True when the working tree has uncommitted or untracked changes, or when `git status` fails. */
function treeDirty(root) {
  const r = run("git", ["status", "--porcelain", "--", ...DIRTY_PATHSPEC], { cwd: root });
  return r.code !== 0 || r.stdout.trim() !== "";
}

function lines(text) {
  return text.split(/\r?\n/).filter((l) => l.trim() !== "");
}

function quietFailure(stdout, stderr, marker) {
  const all = [...lines(stdout), ...lines(stderr)];
  const hits = all.filter((l) => FAIL_RE.test(l) || (marker && l.includes(marker)));
  const shown = hits.length ? hits : all.slice(-20);
  return shown.join("\n");
}

/** The gate command for this OS, or { error } when there is no config or no command. */
function gateSetup(root) {
  const loaded = loadConfig(root);
  if (!loaded.ok) return { error: { ok: false, output: loaded.error, code: 1 } };
  const { gate } = loaded.config;
  const command = process.platform === "win32" ? gate.command.windows : gate.command.unix;
  if (!command || !command.trim()) return { error: { ok: false, output: NOT_CONFIGURED, code: 1 } };
  return { gate, command };
}

/**
 * Judge one finished gate command r ({ code, stdout, stderr }) as runGate does, and write .darkforge/gate.json unless
 * opts.record is false: a check before a review must not let task finish take it for its own gate and skip the
 * memory-bank commit.
 */
function judge(root, gate, r, opts) {
  const marker = gate.successMarker;
  const markerLine = lines(r.stdout).find((l) => l.trim() === marker.trim());
  const ok = r.code === 0 && markerLine !== undefined;

  let output;
  if (opts.full) {
    output = [r.stdout, r.stderr].filter(Boolean).join("\n").replace(/\n+$/, "");
    if (!ok) output += `${output ? "\n" : ""}gate: FAILED (exit ${r.code})`;
  } else if (ok) {
    output = markerLine;
  } else {
    const body = gate.quiet === false ? [r.stdout, r.stderr].join("\n").trim() : quietFailure(r.stdout, r.stderr, marker);
    const why = r.code === 0 ? `gate: FAILED (exit 0, marker "${marker}" not found)` : `gate: FAILED (exit ${r.code})`;
    output = body ? `${body}\n${why}` : why;
  }

  const head = currentHead(root);
  const dirty = head !== null && treeDirty(root);
  if (dirty) output += `${output ? "\n" : ""}gate: tree has uncommitted changes; commit before merge`;
  if (opts.record === false) return { ok, output, code: r.code };
  try {
    fs.mkdirSync(path.join(root, ".darkforge"), { recursive: true });
    fs.writeFileSync(gateFile(root), JSON.stringify({ head, ok, dirty, at: new Date().toISOString() }, null, 2) + "\n");
  } catch (e) {
    return { ok: false, output: `gate: cannot write .darkforge/gate.json: ${e.message}`, code: r.code };
  }
  return { ok, output, code: r.code };
}

/** Run the project's gate command. Returns { ok, output, code }. Writes .darkforge/gate.json unless opts.record is false. */
export function runGate(root, opts = {}) {
  const g = gateSetup(root);
  if (g.error) return g.error;
  return judge(root, g.gate, runShell(g.command, { cwd: root }), opts);
}

/**
 * runGate without blocking the event loop, for the run engine: its heartbeat and the owner's requests keep going while a
 * slow gate runs. opts.timeoutMs (0 = none) stops the gate and fails it.
 */
export async function runGateAsync(root, opts = {}) {
  const g = gateSetup(root);
  if (g.error) return g.error;
  const r = await runShellAsync(g.command, { cwd: root, timeoutMs: opts.timeoutMs ?? 0 });
  if (r.timedOut) return { ok: false, output: `gate: timed out after ${Math.round(opts.timeoutMs / 1000)} s`, code: r.code };
  return judge(root, g.gate, r, opts);
}

/** True when the last gate run passed on the current HEAD. */
export function gateFresh(root) {
  let rec;
  try {
    rec = JSON.parse(fs.readFileSync(gateFile(root), "utf8"));
  } catch {
    return false;
  }
  if (!rec || rec.ok !== true || !rec.head || rec.dirty !== false) return false;
  const head = currentHead(root);
  return head !== null && head === rec.head && !treeDirty(root);
}

/** CLI handler: darkforge gate [--full] */
export async function gateCommand(args, ctx) {
  const root = findProjectRoot(ctx.cwd);
  if (!root) {
    ctx.stderr("error: no .darkforge/config.json found; run /darkforge:init\n");
    return 1;
  }
  const r = runGate(root, { full: args.includes("--full") });
  (r.ok ? ctx.stdout : ctx.stderr)(r.output + "\n");
  return r.ok ? 0 : 1;
}

