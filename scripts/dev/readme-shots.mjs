#!/usr/bin/env node
// Retake the README dashboard screenshots from the made-up demo project (scripts/dev/demo-project.mjs).
// Development only: not used by the plugin. Needs Node 22+ (global WebSocket) and Chrome or Edge.
//
//   node scripts/dev/readme-shots.mjs            writes docs/images/dashboard.png and dashboard-drawer.png
//   node scripts/dev/readme-shots.mjs --serve    serves the demo live instead and prints its URL (Ctrl+C stops)
//
// Set CHROME_PATH if the browser is not found.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { buildDemo } from "./demo-project.mjs";

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const serveOnly = process.argv.includes("--serve");
const outDir = path.join(repo, "docs", "images");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function findBrowser() {
  const candidates = [
    process.env.CHROME_PATH,
    "C:/Program Files/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Google/Chrome/Application/chrome.exe",
    "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
    "/usr/bin/google-chrome",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ];
  return candidates.find((p) => p && fs.existsSync(p));
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "darkforge-demo-"));
const dir = path.join(tmp, "notes-app");
fs.mkdirSync(dir);
buildDemo(dir);

// The dashboard prints `dashboard: <url>` once it listens.
const server = spawn(process.execPath, [path.join(repo, "scripts", "darkforge.mjs"), "dashboard", "--watch"], { cwd: dir, stdio: ["ignore", "pipe", "inherit"] });
const url = await new Promise((resolve, reject) => {
  let buf = "";
  server.stdout.on("data", (d) => {
    buf += d;
    const m = /dashboard: (http:\/\/\S+)/.exec(buf);
    if (m) resolve(m[1]);
  });
  server.on("exit", (c) => reject(new Error(`dashboard exited with ${c}`)));
});
const cleanup = () => {
  server.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
};
process.on("SIGINT", () => {
  cleanup();
  process.exit(130);
});

if (serveOnly) {
  console.log(`demo dashboard: ${url}  (Ctrl+C stops)`);
} else {
  const browserPath = findBrowser();
  if (!browserPath) {
    cleanup();
    console.error("Chrome or Edge not found; set CHROME_PATH.");
    process.exit(1);
  }
  if (typeof WebSocket !== "function") {
    cleanup();
    console.error("Node 22 or newer is needed (global WebSocket).");
    process.exit(1);
  }
  const port = 9300 + Math.floor(Math.random() * 600);
  const profile = path.join(tmp, "browser");
  const browser = spawn(browserPath, ["--headless=new", "--hide-scrollbars", "--force-prefers-reduced-motion", `--user-data-dir=${profile}`, `--remote-debugging-port=${port}`, "about:blank"], { stdio: "ignore" });
  try {
    let page;
    for (let i = 0; i < 75 && !page; i++) {
      try {
        page = (await (await fetch(`http://127.0.0.1:${port}/json`)).json()).find((t) => t.type === "page");
      } catch {}
      if (!page) await sleep(200);
    }
    if (!page) throw new Error("browser did not start");
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((r, j) => {
      ws.addEventListener("open", r);
      ws.addEventListener("error", j);
    });
    let seq = 0;
    const pending = new Map();
    ws.addEventListener("message", (m) => {
      const d = JSON.parse(m.data);
      if (d.id && pending.has(d.id)) {
        pending.get(d.id)(d);
        pending.delete(d.id);
      }
    });
    const send = (method, params = {}) =>
      new Promise((r) => {
        const id = ++seq;
        pending.set(id, r);
        ws.send(JSON.stringify({ id, method, params }));
      });
    const shot = async (file) => {
      const r = await send("Page.captureScreenshot", { format: "png" });
      fs.writeFileSync(path.join(outDir, file), Buffer.from(r.result.data, "base64"));
      console.log(`wrote ${path.relative(repo, path.join(outDir, file))}`);
    };

    fs.mkdirSync(outDir, { recursive: true });
    await send("Emulation.setDeviceMetricsOverride", { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
    await send("Page.enable");
    await send("Page.navigate", { url });
    await sleep(2500);
    await shot("dashboard.png");
    const r = await send("Runtime.evaluate", { expression: `(()=>{const el=document.querySelector('#rail [data-node="T23"]');if(!el)return false;el.click();return true})()` });
    if (r.result?.result?.value !== true) throw new Error("rail node T23 not found: has the page markup changed?");
    await sleep(800);
    await shot("dashboard-drawer.png");
    ws.close();
  } finally {
    browser.kill();
    await sleep(500); // let the browser release its profile before the temp dir goes
    cleanup();
  }
  process.exit(0);
}
