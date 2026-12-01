// PreToolUse hook for df run sessions: deny secret reads, push, gh and publish (see scripts/lib/runguard.mjs).
// Silent (exit 0, no output) in manual sessions, outside a darkforge project and on malformed input.
import { findProjectRoot, loadConfig } from "../scripts/lib/config.mjs";
import { guardRunTool } from "../scripts/lib/runguard.mjs";

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8");
}

async function main() {
  if (!process.env.DARKFORGE_RUN_ID) return;
  let input;
  try {
    input = JSON.parse((await readStdin()).replace(/^﻿/, ""));
  } catch {
    return;
  }
  if (input === null || typeof input !== "object" || Array.isArray(input)) return;
  const start = typeof input.cwd === "string" && input.cwd !== "" ? input.cwd : process.cwd();
  const root = findProjectRoot(start);
  const loaded = root ? loadConfig(root) : null;
  const config = loaded?.ok ? loaded.config : null;
  const r = guardRunTool(input, process.env, config);
  if (r.allow) return;
  process.stdout.write(
    JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: r.reason } }),
  );
}

main().catch(() => {});
