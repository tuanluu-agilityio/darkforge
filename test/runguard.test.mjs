import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONFIG } from "../scripts/lib/config.mjs";
import { applyInit } from "../scripts/lib/init.mjs";
import { guardRunTool } from "../scripts/lib/runguard.mjs";

const hook = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "hooks", "run-guard.mjs");
const RUN = { DARKFORGE_RUN_ID: "r1" };
const config = structuredClone(DEFAULT_CONFIG);
const bash = (command) => ({ tool_name: "Bash", tool_input: { command } });
const ps = (command) => ({ tool_name: "PowerShell", tool_input: { command } });
const allow = (input, env = RUN) => assert.deepEqual(guardRunTool(input, env, config), { allow: true }, JSON.stringify(input));
const deny = (input) => assert.equal(guardRunTool(input, RUN, config).allow, false, JSON.stringify(input));

test("manual session allows everything", () => {
  allow(bash("cat .env && git push origin main"), {});
  allow({ tool_name: "Read", tool_input: { file_path: "/r/.env" } }, { DARKFORGE_RUN_ID: "" });
});

test("run denies node readFileSync .env", () => {
  deny(bash(`node -e "console.log(require('fs').readFileSync('.env','utf8'))"`));
  deny(bash("cat ./config/.env.local"));
  deny(ps("Get-Content .env"));
});

test("run denies git push and gh pr", () => {
  deny(bash("git push origin main"));
  deny(bash("npm test && git  push"));
  deny(bash("gh pr create --fill"));
  deny(ps("& gh pr merge 3"));
  deny(bash("npm publish"));
});

test("run allows npm test", () => allow(bash("npm test -- merge")));
test("run allows node -e process.env.X", () => allow(bash(`node -e "console.log(process.env.HOME)"`)));
test('run allows grep "high " src', () => allow(bash('grep -rn "high " src')));
test("run allows obj.key in node -e", () => allow(bash('node -e "const obj={key:1}; console.log(obj.key)"')));
test("run allows git status and git push-like words", () => allow(bash("git status && echo pushed")));

test("run denies cat server.key", () => deny(bash("cat certs/server.key")));
test("run denies Read of id_rsa", () => deny({ tool_name: "Read", tool_input: { file_path: "C:\\Users\\me\\.ssh\\id_rsa" } }));
test("run denies Grep on .env", () => deny({ tool_name: "Grep", tool_input: { pattern: "TOKEN", path: ".env" } }));
test("run denies Glob for pem files", () => deny({ tool_name: "Glob", tool_input: { pattern: "**/*.pem" } }));
test("run allows Read of src file", () => allow({ tool_name: "Read", tool_input: { file_path: "/r/src/env.ts" } }));

test("run denies config denyRead globs", () => {
  const c = structuredClone(DEFAULT_CONFIG);
  c.run.denyRead = ["secrets/**"];
  assert.equal(guardRunTool({ tool_name: "Read", tool_input: { file_path: "secrets/db.txt" } }, RUN, c).allow, false);
});

test("hook prints deny JSON", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "df guard "));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  applyInit(root, { config: { project: { name: "g" } } });
  const input = { hook_event_name: "PreToolUse", cwd: root, ...bash("git push origin main") };
  const r = spawnSync(process.execPath, [hook], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, ...RUN } });
  assert.equal(r.status, 0);
  const out = JSON.parse(r.stdout);
  assert.equal(out.hookSpecificOutput.permissionDecision, "deny");
  assert.match(out.hookSpecificOutput.permissionDecisionReason, /git push/);
  const ok = spawnSync(process.execPath, [hook], { input: JSON.stringify({ ...input, ...bash("npm test") }), encoding: "utf8", env: { ...process.env, ...RUN } });
  assert.equal(ok.stdout, "");
  const manual = spawnSync(process.execPath, [hook], { input: JSON.stringify(input), encoding: "utf8", env: { ...process.env, DARKFORGE_RUN_ID: "" } });
  assert.equal(manual.stdout, "");
});

test("hooks.json registers run-guard for shell, file and search tools", () => {
  const h = JSON.parse(fs.readFileSync(path.join(path.dirname(hook), "hooks.json"), "utf8"));
  const entry = h.hooks.PreToolUse.find((e) => e.hooks.some((x) => x.args?.some((a) => a.endsWith("run-guard.mjs"))));
  assert.ok(entry, "run-guard registered");
  assert.equal(entry.matcher, "Bash|PowerShell|Read|Edit|Write|Grep|Glob");
});

test("final #10: git push with options before push is denied", () => {
  deny(bash("git -C . push"));
  deny(bash("git --no-pager push origin main"));
  allow(bash("git status && echo push it later"));
});
