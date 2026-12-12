// Live dashboard: a loopback-only, read-only HTTP server. One page and one event stream, both under a secret token path.
import { accountQuotaFile } from "./accountquota.mjs";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { collect, embedJson, render } from "./dashboard.mjs";
import { run as exec } from "./exec.mjs";
import { readRun, restartPending, runLock } from "./runfile.mjs";
import { stopRun, writeRequest } from "./run.mjs";
import { killPid } from "./exec.mjs";
import { answerQuestion, setDecisionVerdict } from "./runmemory.mjs";
import { readState } from "./state.mjs";
import { approvalStatus } from "./project.mjs";

const DARKFORGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "darkforge.mjs");
const MAX_BODY = 16384;

/** Start the engine detached, so closing the dashboard never stops a run. */
function defaultStartEngine(root, args) {
  const child = spawn(process.execPath, [DARKFORGE, ...args], { cwd: root, detached: true, stdio: "ignore", windowsHide: true });
  child.on("error", () => {});
  child.unref();
}

const isStr = (v, max = 2000) => typeof v === "string" && v.trim() !== "" && v.length <= max;
const optBool = (v) => v === undefined || typeof v === "boolean";
const optBudget = (v) => v === undefined || (Number.isInteger(v) && v > 0 && v <= 1e10);
/** Allowed actions: the keys each body may carry and their check. Anything else is refused. */
const ACTIONS = {
  "run-next": { keys: ["budget", "allowPush"], ok: (b) => optBudget(b.budget) && optBool(b.allowPush) },
  "run-phase": { keys: ["budget", "allowPush"], ok: (b) => optBudget(b.budget) && optBool(b.allowPush) },
  "run-project": { keys: ["budget", "allowPush"], ok: (b) => optBudget(b.budget) && optBool(b.allowPush) },
  stop: { keys: ["now"], ok: (b) => optBool(b.now) },
  answer: { keys: ["q", "text"], ok: (b) => typeof b.q === "string" && /^Q-\d{1,4}$/.test(b.q) && isStr(b.text) },
  decision: {
    keys: ["id", "verdict", "note"],
    ok: (b) => typeof b.id === "string" && /^D-\d{1,5}$/.test(b.id) && (b.verdict === "approve" || b.verdict === "reject") && (b.note === undefined || (typeof b.note === "string" && b.note.length <= 2000)),
  },
};

/** Commit memory-bank/ on the base branch when no task is active (a manual task commits it at its finish). */
function commitMemory(root, message) {
  if (readState(root).task !== null) return;
  const st = exec("git", ["status", "--porcelain", "--", "memory-bank"], { cwd: root });
  if (st.code !== 0 || !st.stdout.trim()) return;
  exec("git", ["add", "-A", "--", "memory-bank"], { cwd: root });
  exec("git", ["commit", "-q", "-m", message, "--", "memory-bank"], { cwd: root });
}

const CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; font-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const BASE_HEADERS = { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", "Referrer-Policy": "no-referrer" };

const WATCHED = [[".darkforge"], [".darkforge", "runs"], ["memory-bank"], ["docs", "plans"], ["docs"]];
/** In docs/ only these files matter; other edits there do not trigger an update. */
const DOCS_FILES = new Set(["spec.md", "roadmap.md"]);

/** size:mtime of every file collect() reads, as one string; changes when any of them changes. */
function signature(root) {
  const parts = [];
  const stat = (file) => {
    try {
      const st = fs.statSync(file);
      parts.push(`${file}|${st.size}:${st.mtimeMs}`);
    } catch {
      parts.push(`${file}|-`);
    }
  };
  const list = (dir, re) => {
    try {
      return fs.readdirSync(dir).filter((n) => re.test(n)).sort();
    } catch {
      return [];
    }
  };
  for (const f of ["config.json", "state.json", "ledger.jsonl", "run.json", "approval.json"]) stat(path.join(root, ".darkforge", f));
  for (const f of DOCS_FILES) stat(path.join(root, "docs", f));
  // Written by the run of any project.
  stat(accountQuotaFile());
  try {
    const id = JSON.parse(fs.readFileSync(path.join(root, ".darkforge", "run.json"), "utf8")).id;
    if (typeof id === "string" && /^[A-Za-z0-9-]+$/.test(id)) stat(path.join(root, ".darkforge", "runs", `${id}.jsonl`));
  } catch {
    // no run
  }
  const mb = path.join(root, "memory-bank");
  for (const dir of [mb, path.join(mb, "archive")]) for (const n of list(dir, /\.md$/)) stat(path.join(dir, n));
  const plans = path.join(root, "docs", "plans");
  for (const n of list(plans, /^phase-.*\.md$/)) stat(path.join(plans, n));
  return parts.join("\n");
}

/** The message is plain text shown with textContent; it is one line (no CR/LF, no U+2028/2029) so it is one data field. */
const failedFrame = (msg) => `event: failed\ndata: ${msg.replace(/\s+/g, " ")}\n\n`;

export function startLiveServer(
  root,
  { port = 0, pollMs = 2000, debounceMs = 200, keepAliveMs = 25000, maxStreams = 8, onCollect = null, startEngine = null, kill = killPid } = {},
) {
  const token = crypto.randomBytes(32).toString("base64url");
  const base = `/${token}/`;
  const streams = new Set();
  const watchers = new Map(); // dir -> fs.FSWatcher
  let closed = false;
  let lastEvent = null; // the last frame pushed: { key, frame }
  let lastFailed = null;
  let sig = "";
  let debounce = null;
  let pollTimer = null;
  let keepTimer = null;

  const embedKey = (data) => {
    const { generatedAt: _ignored, ...rest } = data;
    return JSON.stringify(rest);
  };

  function send(res, frame) {
    if (res.destroyed || res.writableEnded) return;
    res.write(frame);
  }
  function broadcast(frame) {
    for (const res of streams) send(res, frame);
  }

  /** Run collect() once; push only what changed. Returns nothing; errors become a failed event. */
  function refresh() {
    let data;
    try {
      onCollect?.();
      data = collect(root);
    } catch (e) {
      const msg = String(e?.message ?? e).replace(/[\r\n]+/g, " ");
      if (msg !== lastFailed) {
        lastFailed = msg;
        broadcast(failedFrame(msg));
      }
      return;
    }
    const recovered = lastFailed !== null;
    lastFailed = null;
    const key = embedKey(data);
    if (lastEvent && lastEvent.key === key) {
      // The page hides its failure banner only on a data event, so say so again after a recovery.
      if (recovered) broadcast(lastEvent.frame);
      return;
    }
    lastEvent = { key, frame: `data: ${embedJson(data)}\n\n` };
    broadcast(lastEvent.frame);
  }

  function schedule() {
    if (closed) return;
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      sig = signature(root);
      refresh();
    }, debounceMs);
  }

  function watchDirs() {
    for (const parts of WATCHED) {
      const dir = path.join(root, ...parts);
      if (watchers.has(dir)) continue;
      try {
        const onlyDocs = parts.length === 1 && parts[0] === "docs";
        const w = fs.watch(dir, { persistent: false }, (_type, name) => {
          if (onlyDocs && !DOCS_FILES.has(String(name ?? ""))) return;
          schedule();
        });
        w.on("error", () => {
          w.close();
          watchers.delete(dir); // retried on the next poll
        });
        watchers.set(dir, w);
      } catch {
        // missing directory: tried again on the next poll
      }
    }
  }

  function handle(req, res) {
    const reply = (status, headers = {}, body = "") => {
      res.writeHead(status, { ...BASE_HEADERS, ...headers });
      res.end(body);
    };
    const url = (req.url ?? "").split("?")[0];
    if (!url.startsWith(base)) return reply(404);
    if (url.startsWith(`${base}api/`)) return api(req, res, url.slice(base.length + 4), reply);
    if (req.method !== "GET") return reply(405, { Allow: "GET" });
    const host = req.headers.host ?? "";
    const p = server.address().port;
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) return reply(421);
    const rest = url.slice(base.length);
    if (rest === "") {
      try {
        return reply(200, { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": CSP }, render(collect(root), { live: true }));
      } catch (e) {
        return reply(500, { "Content-Type": "text/plain; charset=utf-8" }, `darkforge: ${e.message}\n`);
      }
    }
    if (rest === "events") {
      if (streams.size >= maxStreams) return reply(503);
      res.writeHead(200, { ...BASE_HEADERS, "Content-Type": "text/event-stream; charset=utf-8", Connection: "keep-alive" });
      streams.add(res);
      res.on("close", () => streams.delete(res));
      res.on("error", () => streams.delete(res));
      if (lastEvent) send(res, lastEvent.frame);
      if (lastFailed !== null) send(res, failedFrame(lastFailed));
      return;
    }
    return reply(404);
  }

  /**
   * POST <base>api/<action>: token path, method, Host, Origin (this page only), JSON content type, body size,
   * allow-listed action and keys. Never runs a command built from request text.
   */
  function api(req, res, action, reply) {
    const json = (status, ok, message) => reply(status, { "Content-Type": "application/json; charset=utf-8" }, JSON.stringify({ ok, message }));
    if (req.method !== "POST") return reply(405, { Allow: "POST" });
    const p = server.address().port;
    const host = req.headers.host ?? "";
    if (host !== `127.0.0.1:${p}` && host !== `localhost:${p}`) return reply(421);
    const origin = req.headers.origin ?? "";
    if (origin !== `http://127.0.0.1:${p}` && origin !== `http://localhost:${p}`) return reply(403);
    if (!/^application\/json(\s*;|$)/i.test(req.headers["content-type"] ?? "")) return reply(415);
    if (!Object.hasOwn(ACTIONS, action)) return reply(404);
    if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) {
      req.resume();
      return reply(413);
    }
    let size = 0;
    const chunks = [];
    let over = false;
    req.on("data", (c) => {
      size += c.length;
      if (size > MAX_BODY) over = true;
      else chunks.push(c);
    });
    req.on("end", () => {
      if (over) return reply(413);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
      } catch {
        return json(400, false, "body is not JSON");
      }
      const spec = ACTIONS[action];
      if (body === null || typeof body !== "object" || Array.isArray(body) || Object.keys(body).some((k) => !spec.keys.includes(k)) || !spec.ok(body)) {
        return json(400, false, `invalid body for ${action}`);
      }
      try {
        const [status, ok, message] = act(action, body);
        return json(status, ok, message);
      } catch (e) {
        return json(500, false, String(e?.message ?? e));
      }
    });
    req.on("error", () => {});
  }

  /** The effect of one allowed action. Returns [status, ok, message]. */
  function act(action, b) {
    const lock = runLock(root);
    const active = lock.held;
    const start = (args) => (startEngine ? startEngine(args) : defaultStartEngine(root, args));
    if (action === "run-next" || action === "run-phase" || action === "run-project") {
      if (action === "run-project") {
        const { state } = approvalStatus(root);
        if (state === "none") return [409, false, "the spec is not approved; run /darkforge:plan-project"];
        if (state === "changed") return [409, false, "the spec changed since its approval; approve it again"];
      }
      if (active) return [409, false, "a run is already active"];
      if (restartPending(readRun(root))) return [409, false, "a crashed run is waiting to restart; stop it first"];
      const args = ["run", ...(action === "run-next" ? ["--once"] : action === "run-project" ? ["--all"] : []), ...(b.budget ? ["--budget", String(b.budget)] : []), ...(b.allowPush ? ["--allow-push"] : [])];
      start(args);
      return [202, true, "run started"];
    }
    if (action === "stop") {
      // A crashed run waiting to restart has no engine to ask: stopRun cancels the restart.
      const waiting = !active && restartPending(readRun(root));
      const r = stopRun(root, { now: b.now === true, kill });
      if (!r.ok) return [409, false, r.message];
      if (waiting) return [200, true, "restart cancelled; the run is stopped"];
      return [200, true, b.now ? "run stopped now" : "stop requested; the run ends after the current session"];
    }
    if (active) {
      writeRequest(root, action, b);
      return [202, true, "sent to the running engine"];
    }
    if (action === "answer") {
      try {
        answerQuestion(root, b.q, b.text.trim());
      } catch (e) {
        return [409, false, e.message];
      }
      commitMemory(root, `docs: owner answer to ${b.q}`);
      return [200, true, `${b.q} answered`];
    }
    // decision
    if (b.verdict === "approve") {
      try {
        setDecisionVerdict(root, b.id, "approve");
      } catch (e) {
        return [409, false, e.message];
      }
      commitMemory(root, `docs: owner verdict on ${b.id}`);
      return [200, true, `${b.id} confirmed`];
    }
    writeRequest(root, "decision", b);
    start(["run", "--package-only"]);
    return [202, true, `${b.id} rejected; writing a follow-up task`];
  }

  const server = http.createServer(handle);
  server.on("clientError", (_e, socket) => socket.destroy());

  return new Promise((resolve, reject) => {
    server.once("error", (e) => reject(new Error(`cannot listen on 127.0.0.1:${port}: ${e.message}`)));
    server.listen(port, "127.0.0.1", () => {
      server.removeAllListeners("error");
      server.on("error", () => {});
      const actual = server.address().port;
      sig = signature(root);
      refresh();
      watchDirs();
      pollTimer = setInterval(() => {
        watchDirs();
        const now = signature(root);
        if (now !== sig) {
          sig = now;
          schedule();
        }
      }, pollMs);
      keepTimer = setInterval(() => broadcast(": keep-alive\n\n"), keepAliveMs);
      resolve({
        url: `http://127.0.0.1:${actual}${base}`,
        port: actual,
        close() {
          if (closed) return Promise.resolve();
          closed = true;
          clearTimeout(debounce);
          clearInterval(pollTimer);
          clearInterval(keepTimer);
          for (const w of watchers.values()) w.close();
          watchers.clear();
          return new Promise((done) => {
            server.close(() => done());
            for (const res of streams) res.destroy();
            streams.clear();
            server.closeAllConnections?.();
          });
        },
      });
    });
  });
}
