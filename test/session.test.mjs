import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG, loadConfig } from "../scripts/lib/config.mjs";
import { spawnStream } from "../scripts/lib/exec.mjs";
import { limitWait } from "../scripts/lib/limitwait.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { commandTooLong, limitsText, pruneRuns, readEnabledPlugins, redact, runSession, runSettings, sessionArgs, toEvents } from "../scripts/lib/session.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const FIXTURE = fs.readFileSync(path.join(here, "fixtures", "stream", "approved.jsonl"), "utf8");
const cfg = (run = {}) => ({ ...structuredClone(DEFAULT_CONFIG), run: { ...DEFAULT_CONFIG.run, ...run } });
const ctx = { task: "001", step: "implement", role: "builder" };
const tmp = (t) => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "df session "));
  t.after(() => fs.rmSync(d, { recursive: true, force: true }));
  return d;
};

// ---- sessionArgs ----

test("sessionArgs builds the documented flags", () => {
  const a = sessionArgs({ prompt: "Implement x", model: "sonnet", systemFile: "/s.md", settingsFile: "/s.json" });
  assert.deepEqual(a, [
    "-p", "Implement x", "--model", "sonnet", "--output-format", "stream-json", "--verbose",
    "--append-system-prompt-file", "/s.md", "--settings", "/s.json",
    "--permission-mode", "acceptEdits", "--permission-prompts", "none", "--strict-mcp-config",
  ]);
});

test("sessionArgs passes the effort right after the model", () => {
  const a = sessionArgs({ prompt: "p", model: "sonnet", effort: "high", systemFile: "s", settingsFile: "t", readOnly: true });
  const i = a.indexOf("--model");
  assert.deepEqual(a.slice(i, i + 4), ["--model", "sonnet", "--effort", "high"]);
  assert.equal(a.at(-5), "--disallowedTools");
});

test("limitsText names start, deadline and budget in local time", () => {
  const start = new Date("2026-12-10T07:00:00Z");
  const text = limitsText({ start, timeoutMinutes: 45, maxUsd: 8 });
  const stamp = /\d{4}-\d{2}-\d{2} \d{2}:\d{2} [+-]\d{2}:\d{2}/g;
  const [started, deadline] = text.match(stamp);
  assert.match(text, /^## Limits of this session$/m);
  assert.match(text, /Budget: \$8\./);
  assert.match(text, /Use what the task needs\. Commit work that passes its tests before the deadline\./);
  const toDate = (s) => new Date(s.replace(" ", "T").replace(" ", ""));
  assert.equal(toDate(started).getTime(), start.getTime());
  assert.equal(toDate(deadline).getTime() - toDate(started).getTime(), 45 * 60_000);
  assert.doesNotMatch(limitsText({ start, timeoutMinutes: 45, maxUsd: 0 }), /Budget/);
  assert.equal(limitsText({ start, timeoutMinutes: 0, maxUsd: 0 }), "");
});

test("a read-only session is never told to commit", () => {
  const text = limitsText({ start: new Date(), timeoutMinutes: 45, maxUsd: 0, readOnly: true });
  assert.doesNotMatch(text, /[Cc]ommit/);
  assert.match(text, /Report before the deadline\./);
});

test("readOnly disallows edit tools, as the last flag", () => {
  const a = sessionArgs({ prompt: "p", model: "m", systemFile: "s", settingsFile: "t", readOnly: true });
  assert.deepEqual(a.slice(-5), ["--disallowedTools", "Edit", "Write", "NotebookEdit", "MultiEdit"]);
});

test("resume adds --resume", () => {
  const a = sessionArgs({ prompt: "p", model: "m", systemFile: "s", settingsFile: "t", resume: "sess-1" });
  assert.equal(a[a.indexOf("--resume") + 1], "sess-1");
});

test("sessionArgs adds permission-prompts none and max-budget-usd", () => {
  const a = sessionArgs({ prompt: "p", model: "m", systemFile: "s", settingsFile: "t", maxUsd: 2.5, pluginDir: "/plug" });
  assert.equal(a[a.indexOf("--permission-prompts") + 1], "none");
  assert.equal(a[a.indexOf("--max-budget-usd") + 1], "2.5");
  assert.equal(a[a.indexOf("--plugin-dir") + 1], "/plug");
  assert.ok(!sessionArgs({ prompt: "p", model: "m", systemFile: "s", settingsFile: "t", maxUsd: 0 }).includes("--max-budget-usd"));
});

// ---- runSettings ----

test("runSettings denies secrets, push, gh, web", () => {
  const s = runSettings(cfg());
  for (const d of ["Read(**/.env*)", "Read(**/*.pem)", "Read(**/*.key)", "Read(**/id_rsa*)", "Read(**/id_ed25519*)", "Read(**/credentials*)",
    "Read(**/*.p12)", "Bash(git push:*)", "Bash(gh:*)", "Bash(npm publish:*)", "WebFetch", "WebSearch"]) {
    assert.ok(s.permissions.deny.includes(d), `deny lacks ${d}`);
  }
  for (const a of ["Bash", "PowerShell", "Read", "Edit", "Write", "Glob", "Grep"]) assert.ok(s.permissions.allow.includes(a), `allow lacks ${a}`);
});

test("runSettings denies PowerShell push, gh, publish", () => {
  const s = runSettings(cfg());
  for (const d of ["PowerShell(git push:*)", "PowerShell(gh:*)", "PowerShell(npm publish:*)"]) assert.ok(s.permissions.deny.includes(d));
});

test("allowWeb keeps web tools, denyRead adds globs", () => {
  const s = runSettings(cfg({ allowWeb: true, denyRead: ["secrets/**"] }));
  assert.ok(!s.permissions.deny.includes("WebFetch"));
  assert.ok(s.permissions.deny.includes("Read(secrets/**)"));
});

test("runSettings disables plugins not kept", () => {
  const s = runSettings(cfg(), { userPlugins: { "a@m": true, "darkforge@d": true, "b@m": false } });
  assert.deepEqual(s.enabledPlugins, { "a@m": false, "b@m": false });
});

test("readEnabledPlugins merges user, project and local", (t) => {
  const home = tmp(t);
  const root = tmp(t);
  fs.mkdirSync(path.join(home, ".claude"));
  fs.mkdirSync(path.join(root, ".claude"));
  fs.writeFileSync(path.join(home, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "a@m": true } }));
  fs.writeFileSync(path.join(root, ".claude", "settings.json"), JSON.stringify({ enabledPlugins: { "b@m": true } }));
  fs.writeFileSync(path.join(root, ".claude", "settings.local.json"), "{ not json");
  assert.deepEqual(readEnabledPlugins(root, home), { "a@m": true, "b@m": true });
});

// ---- redaction and events ----

test("redacts bearer, key=, sk-, ghp_, long base64", () => {
  const samples = [
    'curl -H "Authorization: Bearer abc.def.ghi"',
    "export API_KEY=supersecretvalue",
    "TOKEN=abc123 node x.js",
    "echo sk-ant-api03-abcdefghijkl",
    "git clone https://ghp_abcdefghijklmnopqrstuvwxyz1234@github.com/o/r",
    "echo QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVphYmNkZWZnaGlqa2xtbm9w",
  ];
  for (const s of samples) {
    const r = redact(s);
    assert.match(r, /\[redacted\]/, s);
    assert.doesNotMatch(r, /supersecretvalue|abc123|abcdefghijkl|ghp_abc|QUJDREVG|abc\.def/, r);
  }
  assert.equal(redact("npm test -- merge"), "npm test -- merge");
});

test("redact keeps long file paths readable", () => {
  const win = 'cd "C:\\Users\\Client\\AppData\\Local\\Temp\\claude\\359fa902b90ead3f\\280aabb4\\scratchpad\\accept" && node --test';
  const unix = "cat /home/someone/projects/very-long-project-name/src/components/settings/panel.ts";
  assert.equal(redact(win), win);
  assert.equal(redact(unix), unix);
});

test("never logs tool_result content", () => {
  const events = FIXTURE.split("\n").filter(Boolean).flatMap((l) => toEvents(l, ctx));
  const text = JSON.stringify(events);
  for (const s of ["SECRET-FILE-CONTENT", "TOOL-USE-RESULT-CONTENT", "ERROR-OUTPUT"]) assert.ok(!text.includes(s), `${s} leaked`);
  const results = events.filter((e) => e.kind === "result");
  assert.deepEqual(results.map((e) => e.ok), [true, false]);
});

test("tool events carry tool and target only", () => {
  const events = FIXTURE.split("\n").filter(Boolean).flatMap((l) => toEvents(l, ctx));
  const tools = events.filter((e) => e.kind === "tool");
  assert.deepEqual(tools.map((e) => [e.tool, e.target]), [["Read", "/repo/CLAUDE.md"], ["Bash", "npm test -- merge"]]);
  assert.equal(tools[0].task, "001");
  assert.equal(tools[0].role, "builder");
});

test("bash target cut to 120 chars", () => {
  const line = JSON.stringify({ type: "assistant", message: { content: [{ type: "tool_use", name: "Bash", input: { command: "x".repeat(10) + " " + "y ".repeat(200) } }] } });
  const [e] = toEvents(line, ctx);
  assert.equal(e.target.length, 120);
});

test("quota event carries utilisation", () => {
  const events = FIXTURE.split("\n").filter(Boolean).flatMap((l) => toEvents(l, ctx));
  const q = events.find((e) => e.kind === "quota");
  assert.equal(q.fiveHour, 0.2);
  assert.equal(q.sevenDay, 0.48);
  assert.equal(q.limitHit, false);
  assert.deepEqual(q.windows, { fiveHour: { used: 0.2, resetsAt: 1796119800 }, sevenDay: { used: 0.48, resetsAt: 1796421600 } });
});

test("limit error sets limitHit; allowed_warning sets quotaWarning, not limitHit", () => {
  const rl = (status) => JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status, resetsAt: 1, unifiedWindows: {} } });
  assert.equal(toEvents(rl("rejected"), ctx)[0].limitHit, true);
  const w = toEvents(rl("allowed_warning"), ctx)[0];
  assert.equal(w.limitHit, false);
  assert.equal(w.quotaWarning, true);
  const res = (o) => toEvents(JSON.stringify({ type: "result", session_id: "s", ...o }), ctx)[0];
  assert.equal(res({ is_error: true, api_error_status: 429, result: "x" }).limitHit, true);
  assert.equal(res({ is_error: true, api_error_status: null, result: "Claude usage limit reached" }).limitHit, true);
  assert.equal(res({ is_error: false, result: "rate limit discussed" }).limitHit, false);
  assert.equal(res({ is_error: true, api_error_status: 401, result: "x" }).authError, true);
  assert.equal(res({ is_error: true, api_error_status: null, result: "Not logged in" }).authError, true);
  assert.equal(res({ is_error: true, api_error_status: 500, result: "bad credentials file in repo" }).authError, false);
});

test("a quota event without windows has null for each", () => {
  const [q] = toEvents(JSON.stringify({ type: "rate_limit_event", rate_limit_info: { status: "rejected", unifiedWindows: { five_hour: "x" } } }), ctx);
  assert.deepEqual(q.windows, { fiveHour: null, sevenDay: null });
});

test("limitWait: the rejected quota's reset, else the latest reset of a used-up window, else 30 minutes doubled up to 5 hours", () => {
  const now = 1_796_000_000_000;
  const MIN = 60_000;
  const at = (min) => now / 1000 + min * 60;
  const windows = (five, seven) => ({ fiveHour: five && { used: five[0], resetsAt: at(five[1]) }, sevenDay: seven && { used: seven[0], resetsAt: at(seven[1]) } });
  const wait = (quota, attempt = 0) => limitWait(quota, now, attempt) / MIN;
  assert.equal(wait({ status: "rejected", resetsAt: at(10), windows: windows([1, 10], [1, 5000]) }), 11);
  assert.equal(wait({ status: "rejected", resetsAt: at(-1), windows: windows([0.99, 20], [0.5, 5000]) }), 21);
  assert.equal(wait({ status: "allowed", resetsAt: at(10), windows: windows([1, 20], [1, 5000]) }, 3), 5001);
  assert.equal(wait({ status: "allowed", resetsAt: at(10), windows: windows([0.98, 20], null) }), 30);
  assert.equal(wait({ status: "rejected", resetsAt: null, windows: windows([1, -5], [1, 0]) }, 1), 60);
  assert.deepEqual([0, 1, 2, 3, 4, 5, 5000].map((n) => wait(null, n)), [30, 60, 120, 240, 300, 300, 300]);
  assert.equal(wait({ status: "rejected" }), 30);
});

test("limitWait: a reset more than 8 days ahead, or one that is no finite number, is ignored", () => {
  const now = 1_796_000_000_000;
  const DAY = 86_400;
  const s = now / 1000;
  for (const resetsAt of [now + 600_000, s + 400 * DAY, 8.64e13, s + 8 * DAY + 1, Infinity, NaN, String(s + 600), null]) {
    assert.equal(limitWait({ status: "rejected", resetsAt }, now, 0), 30 * 60_000, String(resetsAt));
    const windows = { fiveHour: { used: 1, resetsAt: s + 600 }, sevenDay: { used: 1, resetsAt } };
    assert.equal(limitWait({ status: "rejected", resetsAt, windows }, now, 0), 11 * 60_000, String(resetsAt));
  }
  assert.equal(limitWait({ status: "rejected", resetsAt: s + 7 * DAY }, now, 0), 7 * DAY * 1000 + 60_000);
});

test("runSession: finished only after a result that is no error, also when the quota event says rejected", async (t) => {
  const root = project(t);
  const rejected = { type: "rate_limit_event", rate_limit_info: { status: "rejected" } };
  for (const [result, finished] of [[{ type: "result", is_error: false, result: "DONE" }, true], [{ type: "result", is_error: true, result: "usage limit" }, false], [null, false]]) {
    const spawnStream = async (_c, _a, { onLine }) => {
      for (const l of [rejected, result].filter(Boolean)) onLine(JSON.stringify(l));
      return { code: 0, timedOut: false };
    };
    const r = await runSession(root, { runId: "r1", task: "001", step: "implement", phase: "implement", role: "builder", agent: "builder", model: "m", prompt: "p" }, { spawnStream, userPlugins: {} });
    assert.deepEqual([r.limitHit, r.finished], [true, finished]);
  }
});

test("malformed lines give no events", () => {
  assert.deepEqual(toEvents("{oops", ctx), []);
  assert.deepEqual(toEvents("42", ctx), []);
});

// ---- runSession ----

function project(t) {
  const root = tmp(t);
  applyInit(root, { config: { project: { name: "s" } } });
  return root;
}

test("runSession replays approved.jsonl", async (t) => {
  const root = project(t);
  let seen = null;
  const fakeSpawn = async (cmd, args, opts) => {
    seen = { cmd, args, env: opts.env };
    for (const l of FIXTURE.split("\n").filter(Boolean)) opts.onLine(l);
    return { code: 0, timedOut: false };
  };
  const r = await runSession(root, { runId: "r1", task: "001", step: "implement", phase: "implement", role: "builder", agent: "builder", model: "sonnet", prompt: "Implement docs/tasks/001-x.md" }, { spawnStream: fakeSpawn, userPlugins: {} });
  assert.equal(r.code, 0);
  assert.equal(r.sessionId, "sess-approved-1");
  assert.match(r.reportText, /^DONE/);
  assert.equal(r.usage.output_tokens > 0, true);
  assert.equal(r.limitHit, false);
  assert.equal(r.quota.fiveHour, 0.2);
  assert.equal(seen.cmd, "claude");
  assert.equal(seen.env.DARKFORGE_RUN_ID, "r1");
  assert.equal(seen.env.DARKFORGE_RUN_PHASE, "implement");
  assert.equal(seen.env.DARKFORGE_RUN_AGENT, "builder");
  const sys = fs.readFileSync(seen.args[seen.args.indexOf("--append-system-prompt-file") + 1], "utf8");
  assert.match(sys, /You implement one task package/);
  assert.match(sys, /Run policy/);
  assert.doesNotMatch(sys, /^---/);
  assert.match(sys, /## Limits of this session\nStarted: .+\. Deadline: .+\.\nUse what the task needs/);
  const log = fs.readFileSync(path.join(root, ".darkforge", "runs", "r1.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.equal(log.filter((e) => e.kind === "tool").length, 2);
  assert.ok(!JSON.stringify(log).includes("SECRET-FILE-CONTENT"));
});

test("the first result is the report; a session that stays alive after it is stopped", async (t) => {
  const root = project(t);
  const killed = [];
  let release;
  const fakeSpawn = (cmd, args, opts) =>
    new Promise((resolve) => {
      release = () => resolve({ code: 0, timedOut: false });
      opts.onSpawn?.(4242);
      opts.onLine(JSON.stringify({ type: "system", subtype: "init", session_id: "s1" }));
      opts.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "DONE\nGate: ALL CHECKS PASSED", session_id: "s1" }));
      // A background task of the session ends later and starts one more turn: its text is not the report.
      setTimeout(() => opts.onLine(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "That notification is about the first attempt.", session_id: "s1" })), 20);
    });
  const r = await runSession(
    root,
    { runId: "r1", task: "001", step: "fix", phase: "fix", role: "builder", agent: "builder", model: "m", prompt: "p" },
    { spawnStream: fakeSpawn, userPlugins: {}, killPid: (pid) => (killed.push(pid), release()), afterResultMs: 100 },
  );
  assert.match(r.reportText, /^DONE/);
  assert.deepEqual(killed, [4242]);
});

test("live D1: every session knows the plugin root the engine runs from, in its environment and in the agent body", async (t) => {
  const root = project(t);
  const pluginRoot = path.resolve(here, "..");
  const seen = [];
  const fakeSpawn = async (cmd, args, opts) => {
    seen.push({ env: opts.env, sys: fs.readFileSync(args[args.indexOf("--append-system-prompt-file") + 1], "utf8") });
    return { code: 0, timedOut: false };
  };
  const before = process.env.CLAUDE_PLUGIN_ROOT;
  process.env.CLAUDE_PLUGIN_ROOT = path.join(os.tmpdir(), "some-other-plugin");
  t.after(() => (before === undefined ? delete process.env.CLAUDE_PLUGIN_ROOT : (process.env.CLAUDE_PLUGIN_ROOT = before)));
  await runSession(root, { runId: "r1", task: "001", step: "s", phase: "implement", role: "builder", agent: "builder", model: "m", effort: "xhigh", prompt: "p" }, { spawnStream: async (cmd, args, opts) => {
    assert.deepEqual(args.slice(args.indexOf("--model"), args.indexOf("--model") + 4), ["--model", "m", "--effort", "xhigh"]);
    assert.equal(opts.env.DARKFORGE_RUN_EFFORT, "xhigh");
    return { code: 0, timedOut: false };
  }, userPlugins: {} });
  for (const agent of ["builder", "reviewer", "security-reviewer", "verifier"]) {
    await runSession(root, { runId: "r1", task: "001", step: "s", phase: "review", role: agent, agent, model: "m", prompt: "p" }, { spawnStream: fakeSpawn, userPlugins: {} });
  }
  await runSession(root, { runId: "r1", task: "P1", step: "start", phase: "plan", role: "chief", systemText: "You lead.", model: "m", prompt: "p" }, { spawnStream: fakeSpawn, userPlugins: {} });
  for (const s of seen) {
    assert.equal(s.env.CLAUDE_PLUGIN_ROOT, pluginRoot);
    assert.ok(!s.sys.includes("${CLAUDE_PLUGIN_ROOT}"), "no unexpanded variable in the system text");
  }
  assert.ok(seen[1].sys.includes(`node "${pluginRoot.replaceAll("\\", "/")}/scripts/darkforge.mjs" gate`));
  assert.ok(fs.existsSync(path.join(pluginRoot, "scripts", "darkforge.mjs")));
});

test("spawn EINVAL names run.claudeCommand", async (t) => {
  const root = project(t);
  const failing = async () => {
    const e = new Error("spawn EINVAL");
    e.code = "EINVAL";
    throw e;
  };
  await assert.rejects(
    runSession(root, { runId: "r1", task: "001", step: "implement", phase: "implement", role: "builder", agent: "builder", model: "m", prompt: "p" }, { spawnStream: failing, userPlugins: {} }),
    /cannot start claude; set run\.claudeCommand/,
  );
});

test("kill tree on timeout", async () => {
  const lines = [];
  const r = await spawnStream(process.execPath, ["-e", "process.on('SIGTERM',()=>{}); console.log('up'); setInterval(()=>{},1000)"], {
    onLine: (l) => lines.push(l),
    timeoutMs: 1500,
  });
  assert.equal(r.timedOut, true);
  assert.deepEqual(lines, ["up"]);
});

test("spawnStream returns the exit code and lines", async () => {
  const lines = [];
  const r = await spawnStream(process.execPath, ["-e", "console.log('a'); console.log('b'); process.exit(3)"], { onLine: (l) => lines.push(l) });
  assert.deepEqual(r, { code: 3, timedOut: false });
  assert.deepEqual(lines, ["a", "b"]);
});

test("pruneRuns keeps 20", (t) => {
  const root = tmp(t);
  const dir = path.join(root, ".darkforge", "runs");
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < 23; i++) {
    const id = `20261201-0000${String(i).padStart(2, "0")}-ab`;
    fs.writeFileSync(path.join(dir, `${id}.jsonl`), "");
    fs.writeFileSync(path.join(dir, `${id}-summary.md`), "");
    fs.mkdirSync(path.join(dir, id));
  }
  pruneRuns(root, 20);
  const ids = new Set(fs.readdirSync(dir).map((n) => n.replace(/(-summary\.md|\.jsonl)$/, "")));
  assert.equal(ids.size, 20);
  assert.ok(!ids.has("20261201-000000-ab"));
  assert.ok(ids.has("20261201-000022-ab"));
});

test("final #4: redact PowerShell env, Basic auth, URL userinfo, -u, --password, -p, api-key headers, npm_ and live keys", () => {
  const samples = [
    ['$env:API_KEY = "a1b2c3d4"', "a1b2c3d4"],
    ['curl -H "Authorization: Basic dXNlcjpwYXNz" x', "dXNlcjpwYXNz"],
    ["curl -u admin:hunter2 https://x", "hunter2"],
    ["git clone https://user:s3cret@host/r.git", "s3cret"],
    ["psql postgres://u:pw9x@h/db", "pw9x"],
    ["tool --password Swordfish1", "Swordfish1"],
    ["mysql -u root -pSwordfish2 db", "Swordfish2"],
    ['curl -H "X-Api-Key: k3y9" x', "k3y9"],
    ['echo \'{"apiKey": "zz11"}\'', "zz11"],
    ["export NPM_TOKEN npm_abcDEF123", "npm_abcDEF123"],
    ["stripe rk_live_abc123", "rk_live_abc123"],
  ];
  for (const [s, secret] of samples) assert.ok(!redact(s).includes(secret), `leaked in: ${redact(s)}`);
  assert.equal(redact("git push -u origin main"), "git push -u origin main");
});

test("a command line the system cannot take is refused before the session starts", async (t) => {
  const root = tmp(t);
  applyInit(root, { config: { project: { name: "p" } } });
  let started = 0;
  const go = (prompt, spawnStream = async () => ({ code: ++started, timedOut: false })) =>
    runSession(root, { runId: "r1", task: "P1R", step: "verify", phase: "review", role: "verifier", agent: "verifier", model: "m", prompt }, { spawnStream, userPlugins: {} });
  await assert.rejects(go("x".repeat(200_000)), (e) => e.code === "PROMPT_TOO_LONG" && /verify session of P1R/.test(e.message));
  assert.equal(started, 0);
  for (const code of ["ENAMETOOLONG", "E2BIG"]) await assert.rejects(go("p", async () => { throw Object.assign(new Error(code), { code }); }), { code: "PROMPT_TOO_LONG" });
});

test("commandTooLong counts the whole quoted command line on Windows, each argument elsewhere", () => {
  const fits = (args, platform) => !commandTooLong("claude", args, platform);
  assert.ok(fits(["-p", "x".repeat(31_000)], "win32"));
  assert.ok(!fits(["-p", "x".repeat(32_700)], "win32"));
  assert.ok(!fits(["x".repeat(16_500), "x".repeat(16_500)], "win32"));
  assert.ok(!fits(['"'.repeat(17_000)], "win32"));
  assert.ok(!fits(['\\"'.repeat(9_000)], "win32"));
  assert.ok(fits(["x".repeat(120_000), "x".repeat(120_000)], "linux"));
  assert.ok(!fits(["€".repeat(50_000)], "linux"));
});

// ---- session start and end events ----

const readLog = (root, id = "r1") => fs.readFileSync(path.join(root, ".darkforge", "runs", `${id}.jsonl`), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const SOPTS = { runId: "r1", task: "001", step: "implement", phase: "implement", role: "builder", agent: "builder", model: "m", effort: "high", round: 2, prompt: "p" };
const resultLine = (o) => JSON.stringify({ type: "result", is_error: false, result: "DONE", session_id: "s1", ...o });

test("a session logs one session-start before its first line and one session-end, all with the same sessionKey", async (t) => {
  const root = project(t);
  const spawnStream = async (_c, _a, { onLine }) => {
    for (const l of FIXTURE.split("\n").filter(Boolean)) onLine(l);
    return { code: 0, timedOut: false };
  };
  await runSession(root, SOPTS, { spawnStream, userPlugins: {} });
  const log = readLog(root);
  const starts = log.filter((e) => e.kind === "session-start");
  const ends = log.filter((e) => e.kind === "session-end");
  assert.equal(starts.length, 1);
  assert.equal(ends.length, 1);
  assert.equal(log[0].kind, "session-start");
  assert.equal(log.at(-1).kind, "session-end");
  assert.equal(ends[0].exit, "report");
  const key = starts[0].sessionKey;
  assert.match(key, /^implement-builder-\d+$/);
  assert.ok(log.length > 3);
  assert.ok(log.every((e) => e.sessionKey === key));
});

test("session-start carries effort, round, agent, model, deadline and maxUsd", async (t) => {
  const root = project(t);
  const start = new Date("2026-12-10T07:00:00Z");
  const run = loadConfig(root).config.run;
  const spawnStream = async () => ({ code: 0, timedOut: false });
  await runSession(root, SOPTS, { spawnStream, userPlugins: {}, now: () => start });
  const s = readLog(root)[0];
  assert.equal(s.effort, "high");
  assert.equal(s.round, 2);
  assert.equal(s.agent, "builder");
  assert.equal(s.model, "m");
  assert.equal(s.startedAt, start.toISOString());
  assert.equal(s.deadline, new Date(start.getTime() + run.sessionTimeoutMinutes * 60_000).toISOString());
  assert.equal(s.maxUsd, run.sessionMaxUsd);
});

test("session-start maxUsd is 0 when unset", async (t) => {
  const root = project(t);
  await runSession(root, SOPTS, { spawnStream: async () => ({ code: 0, timedOut: false }), userPlugins: {} });
  assert.equal(readLog(root)[0].maxUsd, 0);
});

test("session-end exit: timeout, limit, auth, cap, crashed (nonzero, no result), spawn error", async (t) => {
  const cases = [
    ["timeout", async () => ({ code: 1, timedOut: true })],
    ["limit", async (_c, _a, { onLine }) => (onLine(resultLine({ is_error: true, result: "usage limit" })), { code: 0, timedOut: false })],
    ["auth", async (_c, _a, { onLine }) => (onLine(resultLine({ is_error: true, result: "Not logged in" })), { code: 0, timedOut: false })],
    ["cap", async (_c, _a, { onLine }) => (onLine(resultLine({ is_error: true, subtype: "error_max_budget_usd", result: "" })), { code: 1, timedOut: false })],
    ["crashed", async () => ({ code: 1, timedOut: false })],
    ["crashed", async () => { throw new Error("boom"); }],
  ];
  for (const [exit, spawnStream] of cases) {
    const root = project(t);
    await runSession(root, SOPTS, { spawnStream, userPlugins: {} }).catch(() => {});
    assert.equal(readLog(root).at(-1).exit, exit);
  }
});

test("a log that cannot be written never breaks the session", async (t) => {
  const root = project(t);
  const log = path.join(root, ".darkforge", "runs", "r1.jsonl");
  fs.mkdirSync(log, { recursive: true });
  const r = await runSession(root, SOPTS, { spawnStream: async () => ({ code: 0, timedOut: false }), userPlugins: {} });
  assert.equal(r.code, 0);
});

test("stream lines that cannot be logged never break the session", async (t) => {
  const root = project(t);
  fs.mkdirSync(path.join(root, ".darkforge", "runs", "r1.jsonl"), { recursive: true });
  const spawnStream = async (_c, _a, { onLine }) => {
    for (const l of FIXTURE.split("\n").filter(Boolean)) onLine(l);
    return { code: 0, timedOut: false };
  };
  const r = await runSession(root, SOPTS, { spawnStream, userPlugins: {} });
  assert.equal(r.code, 0);
  assert.match(r.reportText, /^DONE/);
});
