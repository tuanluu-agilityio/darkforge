// One `claude -p` session for the run engine: arguments, run settings (permissions, plugins), the
// redacted event log (.darkforge/runs/<runId>.jsonl) and the parsed final result.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "./config.mjs";
import { appendRunEvent } from "./runevents.mjs";
import { killPid as realKillPid, spawnStream as realSpawnStream } from "./exec.mjs";

const PLUGIN_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const NAME_RE = /^[a-z][a-z0-9-]*$/;
const TARGET_MAX = 120;

const SECRET_READS = ["**/.env*", "**/*.pem", "**/*.key", "**/id_rsa*", "**/id_ed25519*", "**/credentials*", "**/*.p12"];
const SHELL_DENIES = ["git push:*", "gh:*", "npm publish:*"];
const ALLOW = ["Bash", "PowerShell", "Read", "Edit", "Write", "Glob", "Grep"];

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const readJson = (file) => {
  try {
    const v = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
    return isObj(v) ? v : null;
  } catch {
    return null;
  }
};

/** enabledPlugins merged from user, project and local Claude Code settings (later wins). */
export function readEnabledPlugins(root, home = os.homedir()) {
  const out = {};
  for (const f of [path.join(home, ".claude", "settings.json"), path.join(root, ".claude", "settings.json"), path.join(root, ".claude", "settings.local.json")]) {
    const s = readJson(f);
    if (s && isObj(s.enabledPlugins)) Object.assign(out, s.enabledPlugins);
  }
  return out;
}

/** The --settings object for a run session: permissions and the plugins turned off. */
export function runSettings(config, { userPlugins = {} } = {}) {
  const run = config.run;
  const deny = [
    ...SECRET_READS.map((g) => `Read(${g})`),
    ...run.denyRead.map((g) => `Read(${g})`),
    ...SHELL_DENIES.map((c) => `Bash(${c})`),
    ...SHELL_DENIES.map((c) => `PowerShell(${c})`),
    ...(run.allowWeb ? [] : ["WebFetch", "WebSearch"]),
  ];
  const keep = new Set(run.keepPlugins);
  const enabledPlugins = {};
  for (const key of Object.keys(userPlugins)) {
    if (!keep.has(key.split("@")[0])) enabledPlugins[key] = false;
  }
  return { permissions: { allow: [...ALLOW], deny }, enabledPlugins };
}

/** Arguments for `claude`. --disallowedTools is variadic, so it always comes last. */
export function sessionArgs({ prompt, model, effort = "", systemFile, settingsFile, resume, readOnly = false, maxUsd = 0, pluginDir = "" }) {
  const a = ["-p", prompt, "--model", model, ...(effort ? ["--effort", effort] : []), "--output-format", "stream-json", "--verbose", "--append-system-prompt-file", systemFile, "--settings", settingsFile];
  a.push("--permission-mode", "acceptEdits", "--permission-prompts", "none", "--strict-mcp-config");
  if (resume) a.push("--resume", resume);
  if (maxUsd > 0) a.push("--max-budget-usd", String(maxUsd));
  if (pluginDir) a.push("--plugin-dir", pluginDir);
  if (readOnly) a.push("--disallowedTools", "Edit", "Write", "NotebookEdit", "MultiEdit");
  return a;
}

/** Local clock time with its offset: 2026-12-10 14:05 +07:00. */
function clock(d) {
  const p = (n) => String(Math.abs(n)).padStart(2, "0");
  const off = -d.getTimezoneOffset();
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} ${off < 0 ? "-" : "+"}${p(Math.trunc(off / 60))}:${p(off % 60)}`;
}

/**
 * The real limits a session runs under, for its system prompt; "" when there are none. Node still enforces them:
 * this only lets the session plan its work around them instead of being cut off unawares.
 */
export function limitsText({ start, timeoutMinutes = 0, maxUsd = 0, readOnly = false }) {
  if (!(timeoutMinutes > 0) && !(maxUsd > 0)) return "";
  const parts = [`Started: ${clock(start)}.`];
  if (timeoutMinutes > 0) parts.push(`Deadline: ${clock(new Date(start.getTime() + timeoutMinutes * 60_000))}.`);
  if (maxUsd > 0) parts.push(`Budget: $${maxUsd}.`);
  // A read-only session must change nothing: told to commit, a reviewer's commit is undone and its review does not count.
  const last = readOnly ? "Use what the task needs. Report before the deadline." : "Use what the task needs. Commit work that passes its tests before the deadline.";
  return ["## Limits of this session", parts.join(" "), last].join("\n");
}

/**
 * Whether the system would refuse this command line. Windows: 32,767 characters for all of it, with every argument
 * quoted and the quotes in it escaped. Elsewhere: 128 KiB for one argument.
 */
export function commandTooLong(command, args, platform = process.platform) {
  if (platform !== "win32") return args.some((a) => Buffer.byteLength(a) > 130_000);
  const quoted = (a) => a.replace(/(\\*)("|$)/g, (_, slashes, quote) => slashes + slashes + (quote && '\\"')).length + 3;
  return [command, ...args].reduce((n, a) => n + quoted(a), 0) > 32_000;
}

/** Replace values that look like credentials with [redacted]. */
export function redact(text) {
  return String(text)
    .replace(/\b(Bearer|Basic|Token)\s+\S+/gi, "$1 [redacted]")
    // NAME=value, NAME = "value", "name": "value", Name: value (headers), for key/token/secret/password names
    .replace(/(["']?\b[A-Za-z0-9_-]*(?:key|token|secret|passw(?:or)?d|pwd)[A-Za-z0-9_-]*["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s"',;}]+)/gi, "$1[redacted]")
    // URL userinfo (https://user:pass@host, postgres://u:pw@h)
    .replace(/(\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)[^\s/@]+@/gi, "$1[redacted]@")
    // curl -u user:pass, --password X, --password=X, mysql -pX
    .replace(/(\s-u\s+[^\s:]+:)\S+/g, "$1[redacted]")
    .replace(/(--pass(?:word)?[=\s]+)\S+/gi, "$1[redacted]")
    .replace(/(\s-p)(?=[^\s-])\S+/g, "$1[redacted]")
    .replace(/\bnpm_[A-Za-z0-9]{6,}/g, "[redacted]")
    .replace(/\b[rsp]k_(?:live|test)_[A-Za-z0-9]{4,}/g, "[redacted]")
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, "[redacted]")
    .replace(/gh[pousr]_[A-Za-z0-9]{20,}/g, "[redacted]")
    .replace(/xox[abprs]-\S+/g, "[redacted]")
    // Long opaque tokens; "/" is left out so long file paths stay readable (path segments are short).
    .replace(/[A-Za-z0-9+=_-]{40,}/g, "[redacted]");
}

const cut = (s) => (s.length > TARGET_MAX ? s.slice(0, TARGET_MAX) : s);
const oneLine = (s) => String(s).replace(/\s+/g, " ").trim();

function toolTarget(name, input) {
  if (!isObj(input)) return "";
  if (typeof input.command === "string") return cut(redact(oneLine(input.command)));
  for (const k of ["file_path", "path", "notebook_path", "pattern", "url"]) {
    if (typeof input[k] === "string") return cut(redact(input[k]));
  }
  return name === "Agent" && typeof input.subagent_type === "string" ? input.subagent_type : "";
}

const LIMIT_RE = /usage limit|rate limit|quota/i;
const AUTH_RE = /not logged in|authenticat/i;

/**
 * Events for one stream-json line: tool calls (tool name and target), tool results (ok or not, never
 * content), quota, init and the final status. Model text is never logged except the report's first line.
 */
export function toEvents(line, ctx, now = new Date()) {
  let o;
  try {
    o = JSON.parse(line);
  } catch {
    return [];
  }
  if (!isObj(o)) return [];
  const base = { at: now.toISOString(), task: ctx.task ?? null, step: ctx.step ?? null, role: ctx.role ?? null, sessionKey: ctx.sessionKey ?? null };
  if (o.type === "system" && o.subtype === "init") {
    const plugins = Array.isArray(o.plugins) ? o.plugins.map((p) => p?.name).filter((n) => typeof n === "string") : [];
    return [{ ...base, kind: "init", sessionId: o.session_id ?? null, model: o.model ?? null, plugins }];
  }
  if (o.type === "assistant" && Array.isArray(o.message?.content)) {
    return o.message.content
      .filter((c) => c?.type === "tool_use" && typeof c.name === "string")
      .map((c) => ({ ...base, kind: "tool", tool: c.name, target: toolTarget(c.name, c.input) }));
  }
  if (o.type === "user" && Array.isArray(o.message?.content)) {
    return o.message.content.filter((c) => c?.type === "tool_result").map((c) => ({ ...base, kind: "result", ok: c.is_error !== true }));
  }
  if (o.type === "rate_limit_event" && isObj(o.rate_limit_info)) {
    const i = o.rate_limit_info;
    const w = isObj(i.unifiedWindows) ? i.unifiedWindows : {};
    const num = (v) => (Number.isFinite(v) ? v : null);
    const window = (v) => (isObj(v) ? { used: num(v.utilization), resetsAt: num(v.resetsAt) } : null);
    const status = typeof i.status === "string" ? i.status : "unknown";
    return [{
      ...base,
      kind: "quota",
      status,
      fiveHour: num(w.five_hour?.utilization),
      sevenDay: num(w.seven_day?.utilization),
      // resetsAt is in epoch seconds.
      resetsAt: num(i.resetsAt),
      windows: { fiveHour: window(w.five_hour), sevenDay: window(w.seven_day) },
      limitHit: status === "rejected",
      quotaWarning: status !== "allowed" && status !== "rejected",
    }];
  }
  if (o.type === "result") {
    const text = typeof o.result === "string" ? o.result : "";
    const isError = o.is_error === true;
    const api = o.api_error_status;
    return [{
      ...base,
      kind: "status",
      sessionId: o.session_id ?? null,
      isError,
      usage: isObj(o.usage) ? o.usage : null,
      limitHit: isError && (api === 429 || LIMIT_RE.test(text)),
      authError: isError && (api === 401 || api === 403 || ((api === null || api === undefined) && AUTH_RE.test(text))),
      firstLine: cut(redact(text.split(/\r?\n/)[0] ?? "")),
    }];
  }
  return [];
}

/**
 * The agent file body without its frontmatter. `${CLAUDE_PLUGIN_ROOT}` becomes the plugin root this engine runs from,
 * with forward slashes, so the gate command works in PowerShell too, where the variable would not be expanded.
 */
function agentBody(agent) {
  if (!NAME_RE.test(agent)) throw new Error(`invalid agent name "${agent}"`);
  const text = fs.readFileSync(path.join(PLUGIN_ROOT, "agents", `${agent}.md`), "utf8");
  return text
    .replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, "")
    .trim()
    .replaceAll("${CLAUDE_PLUGIN_ROOT}", PLUGIN_ROOT.replaceAll("\\", "/"));
}

/**
 * Run one session. opts: { runId, task, step, phase, role, agent?, systemText?, model, effort?, prompt, resume?, readOnly?, timeoutMs? }.
 * In the result, finished: the session ended with a result that is no error.
 * agent names an agents/<agent>.md body; roles without an agent file pass systemText. The run policy is always appended.
 */
export async function runSession(root, opts, deps = {}) {
  const spawn = deps.spawnStream ?? realSpawnStream;
  const killPid = deps.killPid ?? realKillPid;
  const afterResultMs = deps.afterResultMs ?? 60_000;
  let gotResult = false;
  let pid = null;
  let lingerTimer = null;
  let lingered = false;
  const now = deps.now ?? (() => new Date());
  const loaded = loadConfig(root);
  if (!loaded.ok) throw new Error(loaded.error);
  const config = loaded.config;
  if (!/^[A-Za-z0-9-]+$/.test(opts.runId)) throw new Error(`invalid run id "${opts.runId}"`);

  const runsDir = path.join(root, ".darkforge", "runs");
  const dir = path.join(runsDir, opts.runId);
  fs.mkdirSync(dir, { recursive: true });
  const name = `${opts.step}-${opts.role}-${Date.now()}`;
  const systemFile = path.join(dir, `${name}.system.md`);
  const settingsFile = path.join(dir, `${name}.settings.json`);
  const policy = fs.readFileSync(path.join(PLUGIN_ROOT, "templates", "run-policy.md"), "utf8");
  const body = opts.agent ? agentBody(opts.agent) : String(opts.systemText ?? "");
  const timeoutMs = opts.timeoutMs ?? config.run.sessionTimeoutMinutes * 60_000;
  const limits = limitsText({ start: now(), timeoutMinutes: timeoutMs / 60_000, maxUsd: config.run.sessionMaxUsd, readOnly: !!opts.readOnly });
  fs.writeFileSync(systemFile, `${body}\n\n${policy}${limits ? `\n\n${limits}` : ""}`);
  const userPlugins = deps.userPlugins ?? readEnabledPlugins(root);
  fs.writeFileSync(settingsFile, JSON.stringify(runSettings(config, { userPlugins }), null, 2));

  const args = sessionArgs({
    prompt: opts.prompt,
    model: opts.model,
    effort: opts.effort,
    systemFile,
    settingsFile,
    resume: opts.resume,
    readOnly: opts.readOnly,
    maxUsd: config.run.sessionMaxUsd,
    pluginDir: config.run.pluginDir,
  });
  // The gate command of every agent body names ${CLAUDE_PLUGIN_ROOT}: always this engine's own plugin root.
  const env = { ...process.env, CLAUDE_PLUGIN_ROOT: PLUGIN_ROOT, DARKFORGE_RUN_ID: opts.runId, DARKFORGE_RUN_PHASE: opts.phase, DARKFORGE_RUN_AGENT: opts.agent ?? opts.role, DARKFORGE_RUN_EFFORT: opts.effort ?? "" };
  const log = path.join(runsDir, `${opts.runId}.jsonl`);
  const ctx = { task: opts.task, step: opts.step, role: opts.role, sessionKey: name };
  let capHit = false;
  const out = { sessionId: opts.resume ?? null, reportText: "", usage: null, limitHit: false, authError: false, finished: false, quota: null, quotaWarning: false };

  const onLine = (line) => {
    for (const e of toEvents(line, ctx, now())) {
      fs.appendFileSync(log, JSON.stringify(e) + "\n");
      if (e.kind === "init" && e.sessionId) out.sessionId = e.sessionId;
      if (e.kind === "quota") {
        out.quota = { status: e.status, fiveHour: e.fiveHour, sevenDay: e.sevenDay, resetsAt: e.resetsAt, windows: e.windows };
        if (e.limitHit) out.limitHit = true;
        if (e.quotaWarning) out.quotaWarning = true;
      }
      if (e.kind === "status") {
        if (e.sessionId) out.sessionId = e.sessionId;
        out.usage = e.usage;
        out.finished = !e.isError;
        if (e.limitHit) out.limitHit = true;
        if (e.authError) out.authError = true;
      }
    }
    // The report text is kept in memory for the engine, never written to the log.
    try {
      const o = JSON.parse(line);
      // The first result answers the prompt. A background task of the session that ends later starts one more turn in
      // the same process; its text is not the report, and the process is stopped once it outlives the report.
      if (o?.type === "result" && o.is_error === true && o.subtype === "error_max_budget_usd") capHit = true;
      if (o?.type === "result" && typeof o.result === "string" && !gotResult) {
        gotResult = true;
        out.reportText = o.result;
        if (pid) {
          lingerTimer = setTimeout(() => {
            lingered = true;
            killPid(pid);
          }, afterResultMs);
        }
      }
    } catch {
      // not JSON
    }
  };

  // A restart would run into the same limit: the engine stops the run on this code.
  const tooLong = () =>
    Object.assign(new Error(`the prompt is too long to start the ${opts.step} session of ${opts.task ?? "the run"} (${opts.prompt.length} characters on the command line)`), { code: "PROMPT_TOO_LONG" });
  if (commandTooLong(config.run.claudeCommand, args)) throw tooLong();
  // Event writing never breaks a session.
  const note = (e) => {
    try {
      appendRunEvent(root, opts.runId, { task: opts.task ?? null, step: opts.step ?? null, role: opts.role ?? null, ...e, sessionKey: name });
    } catch {
      // the log is a view of the run, not part of it
    }
  };
  const startedAt = now();
  note({
    kind: "session-start",
    round: opts.round ?? null,
    agent: opts.agent ?? opts.role ?? null,
    model: opts.model ?? null,
    effort: opts.effort ?? null,
    startedAt: startedAt.toISOString(),
    deadline: new Date(startedAt.getTime() + timeoutMs).toISOString(),
    maxUsd: config.run.sessionMaxUsd > 0 ? config.run.sessionMaxUsd : 0,
  });
  // A stop by the owner kills the engine with the session, so a session cannot tell it apart from a crash: a non-zero exit with no result is `crashed`.
  let exit = "crashed";
  let r;
  try {
    r = await spawn(config.run.claudeCommand, args, {
      cwd: root,
      env,
      onLine,
      onSpawn: (p) => {
        pid = p;
        opts.onSpawn?.(p);
      },
      timeoutMs,
    });
  } catch (e) {
    clearTimeout(lingerTimer);
    if (e?.code === "ENAMETOOLONG" || e?.code === "E2BIG") throw tooLong();
    if (e?.code === "ENOENT" || e?.code === "EINVAL") {
      throw new Error(`cannot start ${config.run.claudeCommand}; set run.claudeCommand in .darkforge/config.json to the claude executable (${e.code})`);
    }
    throw e;
  } finally {
    clearTimeout(lingerTimer);
    if (!r) note({ kind: "session-end", endedAt: now().toISOString(), exit });
  }
  clearTimeout(lingerTimer);
  if (capHit) exit = "cap";
  else if (out.limitHit) exit = "limit";
  else if (out.authError) exit = "auth";
  else if (r.timedOut) exit = "timeout";
  else if (lingered || out.finished) exit = "report";
  note({ kind: "session-end", endedAt: now().toISOString(), exit });
  // Stopped by us after its report: the session's answer is whole, so its exit counts as a clean one.
  return { code: lingered ? 0 : r.code, timedOut: r.timedOut, ...out };
}

/** Keep the newest `keep` runs (log, summary and session files), by run id order. */
export function pruneRuns(root, keep = 20) {
  const dir = path.join(root, ".darkforge", "runs");
  let names = [];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const idOf = (n) => n.replace(/(-summary\.md|\.jsonl)$/, "");
  const ids = [...new Set(names.map(idOf))].sort();
  const drop = new Set(ids.slice(0, Math.max(0, ids.length - keep)));
  for (const n of names) {
    if (drop.has(idOf(n))) fs.rmSync(path.join(dir, n), { recursive: true, force: true });
  }
}
