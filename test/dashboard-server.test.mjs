import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { applyInit } from "../scripts/lib/init.mjs";
import { writeState } from "../scripts/lib/state.mjs";
import { writeApproval } from "../scripts/lib/project.mjs";
import { startLiveServer } from "../scripts/lib/dashboard-server.mjs";
import { main } from "../scripts/darkforge.mjs";
import { ACCOUNT_QUOTA } from "./helpers/isolated-home.mjs";

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

function project(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df live "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "live", ownerLanguage: "en" } } });
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  fs.writeFileSync(
    path.join(root, "docs", "plans", "phase-1-core.md"),
    "# Phase 1: Core\n\n## Tasks\n\n| Task | Title | Depends | Risk |\n|---|---|---|---|\n| 001 | Add sum | none | low |\n| 002 | Two | 001 | low |\n",
  );
  fs.appendFileSync(path.join(root, "memory-bank", "backlog.md"), "- one\n");
  writeState(root, { task: "002", phase: "review" });
  return root;
}

const FAST = { pollMs: 50, debounceMs: 10, keepAliveMs: 100 };

async function serve(t, root, opts = {}) {
  const s = await startLiveServer(root, { ...FAST, ...opts });
  t.after(() => s.close());
  return s;
}

function get(s, p, { method = "GET", host } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: s.port, path: p, method, headers: host ? { host } : {}, agent: false }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

const tokenPath = (s, rest = "") => new URL(s.url).pathname + rest;

/** An open event stream: collects text; wait(pred, ms) resolves when the predicate holds on the text so far. */
function stream(t, s) {
  const st = { text: "", status: 0, res: null, req: null };
  const waiters = new Set();
  st.ready = new Promise((resolve, reject) => {
    st.req = http.get({ host: "127.0.0.1", port: s.port, path: tokenPath(s, "events"), agent: false }, (res) => {
      st.res = res;
      st.status = res.statusCode;
      res.setEncoding("utf8");
      res.on("data", (c) => {
        st.text += c;
        for (const w of [...waiters]) w();
      });
      res.on("error", () => {});
      resolve(st);
    });
    st.req.on("error", reject);
  });
  st.wait = (pred, ms = 1000) =>
    new Promise((resolve, reject) => {
      const check = () => {
        if (pred(st.text)) {
          clearTimeout(timer);
          waiters.delete(check);
          resolve(st.text);
        }
      };
      const timer = setTimeout(() => {
        waiters.delete(check);
        reject(new Error("timeout; got: " + st.text.slice(-300)));
      }, ms);
      waiters.add(check);
      check();
    });
  st.frames = () =>
    st.text
      .split("\n\n")
      .filter((f) => f.trim() !== "" && !f.startsWith(":"))
      .map((f) => ({ named: /^event: /m.test(f), data: f.split("\n").filter((l) => l.startsWith("data: ")).map((l) => l.slice(6)).join("\n") }));
  // payloads of unnamed (data) events only
  st.datas = () => st.frames().filter((f) => !f.named).map((f) => f.data);
  t.after(() => st.req.destroy());
  return st;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test("token, path, method and Host are enforced", async (t) => {
  const s = await serve(t, project(t));
  for (const p of ["/", "/wrong/", "/wrong/events", tokenPath(s, "nope")]) {
    const r = await get(s, p);
    assert.equal(r.status, 404, p);
    assert.equal(r.body, "");
  }
  assert.equal((await get(s, tokenPath(s), { method: "POST" })).status, 405);
  assert.equal((await get(s, tokenPath(s), { host: `evil.test:${s.port}` })).status, 421);
  assert.equal((await get(s, tokenPath(s), { host: `localhost:${s.port}` })).status, 200);
  assert.equal((await get(s, tokenPath(s), { host: `127.0.0.1:${s.port}` })).status, 200);
});

test("the page is live and locked down", async (t) => {
  const s = await serve(t, project(t));
  const r = await get(s, tokenPath(s));
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /text\/html/);
  assert.ok(r.body.includes("const LIVE=true"));
  for (const m of r.body.match(/<meta http-equiv="Content-Security-Policy"[^>]*>/g) ?? []) assert.ok(m.includes("connect-src 'self'"), m);
  assert.equal(r.headers["content-security-policy"], CSP);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["x-content-type-options"], "nosniff");
  assert.equal(r.headers["referrer-policy"], "no-referrer");
  assert.equal(r.headers["access-control-allow-origin"], undefined);
  const e = await get(s, "/wrong/");
  assert.equal(e.headers["cache-control"], "no-store");
  assert.equal(e.headers["x-content-type-options"], "nosniff");
});

test("a stream gets the data at once and one event per change", async (t) => {
  const root = project(t);
  const s = await serve(t, root);
  const st = stream(t, s);
  await st.ready;
  assert.match(st.res.headers["content-type"], /text\/event-stream/);
  await st.wait(() => st.datas().length >= 1);
  assert.equal(JSON.parse(st.datas()[0]).state.task, "002");
  writeState(root, { phase: "fix" });
  await st.wait(() => st.datas().length >= 2);
  assert.equal(JSON.parse(st.datas()[1]).state.phase, "fix");
  const n = st.datas().length;
  const bl = path.join(root, "memory-bank", "backlog.md");
  fs.writeFileSync(bl, fs.readFileSync(bl, "utf8"));
  await sleep(300);
  assert.equal(st.datas().length, n);
});

test("event data survives newlines, script tags and unicode", async (t) => {
  const root = project(t);
  const q = "a\nb </script> Gộp ngay?  ";
  writeState(root, { waiting: { since: "x", questions: [q] } });
  const s = await serve(t, root);
  const st = stream(t, s);
  await st.ready;
  await st.wait(() => st.datas().length >= 1);
  const raw = st.datas()[0];
  assert.ok(!raw.includes("<") && !raw.includes(" ") && !raw.includes(" "));
  assert.deepEqual(JSON.parse(raw).state.waiting.questions, [q]);
});

test("collect error is pushed and the server recovers", async (t) => {
  const root = project(t);
  const s = await serve(t, root);
  const st = stream(t, s);
  await st.ready;
  await st.wait(() => st.datas().length >= 1);
  const cfg = path.join(root, ".darkforge", "config.json");
  const good = fs.readFileSync(cfg, "utf8");
  fs.writeFileSync(cfg, "{ not json");
  await st.wait((x) => x.includes("event: failed\ndata: "));
  fs.writeFileSync(cfg, good);
  await st.wait(() => {
    const f = st.frames();
    const i = f.findIndex((x) => x.named);
    return i >= 0 && f.slice(i + 1).some((x) => !x.named);
  });
  assert.equal(st.text.split("event: failed").length, 2, "failed sent once");
  assert.ok(st.frames().at(-1).named === false, "last frame is data");
});

test("idle poll does not collect", async (t) => {
  let n = 0;
  const s = await serve(t, project(t), { onCollect: () => n++ });
  const st = stream(t, s);
  await st.ready;
  await st.wait(() => st.datas().length >= 1);
  await sleep(150); // let late watcher events from the fixture writes settle
  const before = n;
  assert.ok(before >= 1);
  await sleep(300);
  assert.equal(n, before);
});

test("stream limit", async (t) => {
  const s = await serve(t, project(t));
  for (let i = 0; i < 8; i++) {
    const st = stream(t, s);
    await st.ready;
    assert.equal(st.status, 200);
  }
  const ninth = stream(t, s);
  await ninth.ready;
  assert.equal(ninth.status, 503);
});

test("closed streams free their slot", async (t) => {
  const root = project(t);
  const s = await serve(t, root);
  const open = [];
  for (let i = 0; i < 8; i++) {
    const st = stream(t, s);
    await st.ready;
    open.push(st);
  }
  for (const st of open) st.req.destroy();
  // the server notices the client closes asynchronously: retry the connection until a slot is free
  let again;
  for (const deadline = Date.now() + 2000; ; ) {
    again = stream(t, s);
    await again.ready;
    if (again.status === 200 || Date.now() > deadline) break;
    again.req.destroy();
    await sleep(20);
  }
  assert.equal(again.status, 200);
  const errors = [];
  const onErr = (e) => errors.push(e);
  process.on("uncaughtException", onErr);
  t.after(() => process.off("uncaughtException", onErr));
  writeState(root, { phase: "fix" });
  await again.wait(() => again.datas().length >= 2);
  assert.deepEqual(errors, []);
});

test("busy port is an error", async (t) => {
  const root = project(t);
  const s = await serve(t, root);
  await assert.rejects(startLiveServer(root, { ...FAST, port: s.port }), (e) => e instanceof Error && e.message.includes(String(s.port)));
  let err = "";
  const code = await main(["dashboard", "--watch", "--port", String(s.port)], { cwd: root, stdout: () => {}, stderr: (x) => (err += x) });
  assert.equal(code, 1);
  assert.match(err, /^darkforge: .*\n$/);
  assert.ok(err.includes(String(s.port)));
});

test("keep-alive comments are sent", async (t) => {
  const s = await serve(t, project(t));
  const st = stream(t, s);
  await st.ready;
  await st.wait((x) => x.includes(": keep-alive\n\n"), 300);
});

test("close ends open streams", async (t) => {
  const s = await startLiveServer(project(t), FAST);
  const st = stream(t, s);
  await st.ready;
  const ended = new Promise((r) => st.res.on("close", r));
  await s.close();
  await ended;
});

test("CLI rejects --watch with --out and a bad --port", async (t) => {
  const root = project(t);
  for (const argv of [["--watch", "--out", "x.html"], ["--watch", "--port", "abc"], ["--watch", "--port", "70000"], ["--watch", "--port"], ["--port", "80"]]) {
    let err = "";
    const code = await main(["dashboard", ...argv], { cwd: root, stdout: () => {}, stderr: (x) => (err += x) });
    assert.equal(code, 1, argv.join(" "));
    assert.match(err, /usage: darkforge dashboard/);
  }
});

test("--open in watch mode opens a private redirect file, never the URL", async (t) => {
  const root = project(t);
  let out = "";
  let opened;
  const ran = main(["dashboard", "--watch", "--open"], {
    cwd: root,
    stdout: (x) => (out += x),
    stderr: () => {},
    opener: (f) => (opened = f),
  });
  for (let i = 0; i < 100 && !opened; i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(opened, "opener was called");
  const url = out.match(/dashboard: (http\S+)/)[1];
  assert.ok(!opened.startsWith("http"), "opener gets a file path");
  assert.ok(fs.existsSync(opened));
  const html = fs.readFileSync(opened, "utf8");
  assert.ok(html.includes(url));
  assert.ok(html.includes("default-src 'none'"));
  if (process.platform !== "win32") assert.equal(fs.statSync(opened).mode & 0o777, 0o600);
  process.emit("SIGINT");
  assert.equal(await ran, 0);
  assert.equal(fs.existsSync(opened), false, "removed on shutdown");
});

// ---------- run controls (POST api) ----------

function post(s, action, body, { origin = `http://127.0.0.1:${s.port}`, type = "application/json", host, raw } = {}) {
  const data = raw ?? JSON.stringify(body ?? {});
  return new Promise((resolve, reject) => {
    const headers = { "Content-Type": type, "Content-Length": Buffer.byteLength(data) };
    if (origin) headers.Origin = origin;
    if (host) headers.Host = host;
    const req = http.request({ host: "127.0.0.1", port: s.port, path: tokenPath(s, `api/${action}`), method: "POST", headers, agent: false }, (res) => {
      let b = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (b += c));
      res.on("end", () => resolve({ status: res.statusCode, body: b }));
    });
    req.on("error", reject);
    req.end(data);
  });
}

async function control(t, opts = {}) {
  const root = project(t);
  const started = [];
  const s = await serve(t, root, { startEngine: (args) => started.push(args), ...opts });
  return { root, s, started };
}

test("POST without matching Origin is 403", async (t) => {
  const { s, started } = await control(t);
  assert.equal((await post(s, "run-phase", {}, { origin: "http://evil.test" })).status, 403);
  assert.equal((await post(s, "run-phase", {}, { origin: null })).status, 403);
  assert.equal((await post(s, "run-phase", {}, { origin: `http://127.0.0.1:${s.port + 1}` })).status, 403);
  assert.deepEqual(started, []);
});

test("text/plain simple request is refused", async (t) => {
  const { s, started } = await control(t);
  assert.equal((await post(s, "run-phase", {}, { type: "text/plain" })).status, 415);
  assert.deepEqual(started, []);
});

test("oversized body is 413, bad JSON or extra key is 400, unknown action 404, GET api 405, wrong Host 421", async (t) => {
  const { s } = await control(t);
  assert.equal((await post(s, "answer", null, { raw: JSON.stringify({ q: "Q-01", text: "x".repeat(17000) }) })).status, 413);
  assert.equal((await post(s, "run-phase", null, { raw: "{oops" })).status, 400);
  assert.equal((await post(s, "run-phase", { budget: 10, evil: 1 })).status, 400);
  assert.equal((await post(s, "run-phase", { budget: -5 })).status, 400);
  assert.equal((await post(s, "answer", { q: "Q-01; rm", text: "x" })).status, 400);
  assert.equal((await post(s, "shell", {})).status, 404);
  assert.equal((await get(s, tokenPath(s, "api/run-phase"))).status, 405);
  assert.equal((await post(s, "run-phase", {}, { host: `evil.test:${s.port}` })).status, 421);
});

test("run-phase starts the engine once", async (t) => {
  const { root, s, started } = await control(t);
  const r = await post(s, "run-phase", { budget: 400000, allowPush: true });
  assert.equal(r.status, 202, r.body);
  assert.deepEqual(started, [["run", "--budget", "400000", "--allow-push"]]);
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "running", pid: process.pid, heartbeat: new Date().toISOString() }));
  assert.equal((await post(s, "run-next", {})).status, 409);
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "waiting", pid: process.pid, heartbeat: new Date().toISOString() }));
  assert.equal((await post(s, "run-next", {})).status, 409);
  assert.equal(started.length, 1);
});

test("run-next passes --once", async (t) => {
  const { s, started } = await control(t);
  assert.equal((await post(s, "run-next", {})).status, 202);
  assert.deepEqual(started, [["run", "--once"]]);
});

test("answer with no run edits memory bank", async (t) => {
  const { root, s } = await control(t);
  const f = path.join(root, "memory-bank", "activeContext.md");
  fs.writeFileSync(f, fs.readFileSync(f, "utf8").replace("## Waiting on owner\n", "## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n| Q-01 | Format? | 002 |\n"));
  const r = await post(s, "answer", { q: "Q-01", text: "CSV" });
  assert.equal(r.status, 200, r.body);
  assert.doesNotMatch(fs.readFileSync(f, "utf8"), /\| Q-01 \|/);
  assert.match(fs.readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8"), /Answer to Q-01: CSV/);
  assert.equal((await post(s, "answer", { q: "Q-09", text: "x" })).status, 409);
});

test("stop with a run active writes a request file", async (t) => {
  const { root, s } = await control(t);
  assert.equal((await post(s, "stop", {})).status, 409);
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "running", pid: process.pid, heartbeat: new Date().toISOString() }));
  assert.equal((await post(s, "stop", {})).status, 200);
  assert.equal((await post(s, "answer", { q: "Q-01", text: "CSV" })).status, 202);
  const files = fs.readdirSync(path.join(root, ".darkforge", "run-requests"));
  assert.deepEqual(files.map((n) => n.replace(/^.*-/, "")).sort(), ["answer.json", "stop.json"]);
});

test("reject with no run starts a package-only engine", async (t) => {
  const { root, s, started } = await control(t);
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-001 | 2026-12-01 | (auto, pending owner) A. Reason: r | 001 |\n");
  assert.equal((await post(s, "decision", { id: "D-001", verdict: "reject", note: "use B" })).status, 202);
  assert.deepEqual(started, [["run", "--package-only"]]);
  assert.equal(fs.readdirSync(path.join(root, ".darkforge", "run-requests")).length, 1);
  fs.appendFileSync(path.join(root, "memory-bank", "decisions.md"), "| D-002 | 2026-12-01 | (auto, pending owner) C. Reason: r | 001 |\n");
  assert.equal((await post(s, "decision", { id: "D-002", verdict: "approve" })).status, 200);
  assert.match(fs.readFileSync(path.join(root, "memory-bank", "decisions.md"), "utf8"), /\| D-002 \| 2026-12-01 \| \(auto, confirmed\) C/);
});

test("final #12: stop with now kills the run and marks it stopped", async (t) => {
  const killed = [];
  const { root, s } = await control(t, { kill: (p) => killed.push(p) });
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "running", pid: process.pid, heartbeat: new Date().toISOString(), current: { task: "001", sessionPid: 77 } }));
  assert.equal((await post(s, "stop", { now: true })).status, 200);
  assert.deepEqual(killed, [process.pid, 77]);
  assert.equal(JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "run.json"), "utf8")).status, "stopped");
});

test("a crashed run waiting to restart: a new run is refused, Stop cancels the restart", async (t) => {
  const killed = [];
  const { root, s, started } = await control(t, { kill: (p) => killed.push(p) });
  const waiting = { id: "r1", status: "crashed", reason: "error: boom", pid: 999999, supervisorPid: process.pid, restart: { n: 1, max: 5, at: new Date().toISOString() }, heartbeat: new Date().toISOString() };
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify(waiting));
  assert.equal((await post(s, "run-next", {})).status, 409);
  assert.deepEqual(started, []);
  const r = await post(s, "stop", {});
  assert.equal(r.status, 200, r.body);
  assert.deepEqual(killed, [process.pid]);
  const run = JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "run.json"), "utf8"));
  assert.equal(run.status, "stopped");
  assert.equal(run.reason, "stopped by owner");
  assert.equal(run.restart, null);
  // A crashed run nobody will restart can be started again from the page.
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ ...waiting, supervisorPid: 999999 }));
  assert.equal((await post(s, "run-next", {})).status, 202);
});

test("stop with now also kills the process that would restart the engine", async (t) => {
  const killed = [];
  const { root, s } = await control(t, { kill: (p) => killed.push(p) });
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "running", pid: process.pid, supervisorPid: process.ppid, heartbeat: new Date().toISOString() }));
  assert.equal((await post(s, "stop", { now: true })).status, 200);
  assert.deepEqual(killed, [process.ppid, process.pid]);
});

// ---------- run-project ----------

function approve(root) {
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "spec.md"), "# Spec\n\nbody\n");
  writeApproval(root);
}

test("run-project starts a whole-project run when the spec is approved", async (t) => {
  const { root, s, started } = await control(t);
  approve(root);
  assert.equal((await post(s, "run-project", {})).status, 202);
  assert.deepEqual(started, [["run", "--all"]]);
  assert.equal((await post(s, "run-project", { budget: 500000, allowPush: true })).status, 202);
  assert.deepEqual(started[1], ["run", "--all", "--budget", "500000", "--allow-push"]);
  assert.equal((await post(s, "run-project", { budget: 10, evil: 1 })).status, 400);
  assert.equal((await post(s, "run-project", { budget: -5 })).status, 400);
  assert.equal(started.length, 2);
});

test("run-project refuses without a valid approval, and while a run is active or waiting", async (t) => {
  const { root, s, started } = await control(t);
  let r = await post(s, "run-project", {});
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).message, "the spec is not approved; run /darkforge:plan-project");
  approve(root);
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "more\n");
  r = await post(s, "run-project", {});
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).message, "the spec changed since its approval; approve it again");
  approve(root);
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "running", pid: process.pid, heartbeat: new Date().toISOString() }));
  r = await post(s, "run-project", {});
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).message, "a run is already active");
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify({ id: "r1", status: "crashed", reason: "error: boom", pid: 999999, supervisorPid: process.pid, restart: { n: 1, max: 5, at: new Date().toISOString() }, heartbeat: new Date().toISOString() }));
  r = await post(s, "run-project", {});
  assert.equal(r.status, 409);
  assert.equal(JSON.parse(r.body).message, "a crashed run is waiting to restart; stop it first");
  assert.deepEqual(started, []);
});

test("spec and approval changes reach the stream", async (t) => {
  const root = project(t);
  const s = await serve(t, root);
  const st = stream(t, s);
  await st.ready;
  await st.wait(() => st.datas().length >= 1, 3000);
  const states = () => st.datas().map((d) => JSON.parse(d).projectPlan?.approval ?? null);
  fs.mkdirSync(path.join(root, "docs"), { recursive: true });
  fs.writeFileSync(path.join(root, "docs", "spec.md"), "# Spec\n");
  await st.wait(() => states().at(-1) === "none", 3000);
  writeApproval(root);
  await st.wait(() => states().at(-1) === "valid", 3000);
  fs.appendFileSync(path.join(root, "docs", "spec.md"), "more\n");
  await st.wait(() => states().at(-1) === "changed", 3000);
});

test("a new account-wide quota reading reaches the stream", async (t) => {
  const root = project(t);
  const file = ACCOUNT_QUOTA;
  t.after(() => fs.rmSync(file, { force: true }));
  const s = await serve(t, root);
  const st = stream(t, s);
  await st.ready;
  await st.wait(() => st.datas().length >= 1, 3000);
  const used = () => JSON.parse(st.datas().at(-1)).quota?.fiveHour?.used ?? null;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ at: "2026-12-12T07:06:35Z", status: "allowed", fiveHour: { used: 0.49, resetsAt: 1797067800 }, sevenDay: null }));
  await st.wait(() => used() === 0.49, 3000);
});
