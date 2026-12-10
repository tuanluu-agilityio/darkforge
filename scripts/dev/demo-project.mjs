// A made-up project ("notes-app", phase 2 "Offline sync") for the README screenshots: two tasks merged,
// T23 in review round 2 inside an unattended run, one automatic decision waiting for the owner.
// Development only: not used by the plugin.
import fs from "node:fs";
import path from "node:path";
import { applyInit } from "../lib/init.mjs";
import { appendRecord } from "../lib/ledger.mjs";
import { writeState } from "../lib/state.mjs";

const MIN = 60_000;
const IMPL = { agent: "builder", model: "claude-sonnet-5-5", effort: "high" };
const REV = { agent: "reviewer", model: "claude-opus-5-5", effort: "high" };
const TASKS = [
  ["T21", "Local store schema", "none", "low", "Notes persist in IndexedDB across reloads"],
  ["T22", "Sync queue", "T21", "medium", "Edits made offline are queued in order"],
  ["T23", "Conflict resolution", "T22", "high", "Concurrent edits merge without losing text"],
  ["T24", "Retry with backoff", "T22", "medium", "Failed pushes retry with capped backoff"],
  ["T25", "Sync status indicator", "T23", "low", "The header shows synced / pending / offline"],
];

/** Write the demo project into the empty directory `dir`. Times are relative to `now`. */
export function buildDemo(dir, now = new Date()) {
  const t0 = now.getTime();
  const iso = (ms) => new Date(ms).toISOString();
  applyInit(dir, { config: { project: { name: "notes-app" } } });

  fs.mkdirSync(path.join(dir, "docs", "plans"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "docs", "plans", "phase-2-offline-sync.md"),
    [
      "# Phase 2: Offline sync",
      "",
      "## Tasks",
      "",
      "| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |",
      "|---|---|---|---|---|---|---|---|",
      ...TASKS.map(([id, t, d, r, a]) => `| ${id} | ${t} | ${d} | ${r} | builder/sonnet | reviewer/opus | ${a} | test/${id.toLowerCase()}.test.ts |`),
      "",
      "## Exit checklist",
      "",
    ].join("\n"),
  );
  fs.appendFileSync(
    path.join(dir, "memory-bank", "progress.md"),
    "| P2 | task/P2-plan | orchestrator | - | done | 182000 |\n| T21 | task/T21-local-store | builder | sonnet | done | 412000 |\n| T22 | task/T22-sync-queue | builder | sonnet | done | 538000 |\n",
  );
  fs.writeFileSync(
    path.join(dir, "memory-bank", "activeContext.md"),
    "# Active context: notes-app\n\n## Where we are\n\nPhase 2 (Offline sync): T21 and T22 merged; T23 Conflict resolution in review, round 2.\n\n## Next\n\nT24 Retry with backoff once T23 is merged.\n\n## Waiting on owner\n\nNone.\n",
  );

  // Ledger: plausible usage per step, mostly cache reads as in real runs.
  let at = t0 - 300 * MIN;
  const rec = (task, phase, who, tokens) => {
    at += 9 * MIN;
    const usage = { input: Math.round(tokens * 0.02), output: Math.round(tokens * 0.04), cacheWrite5m: Math.round(tokens * 0.08), cacheRead: Math.round(tokens * 0.86) };
    appendRecord(dir, { at: iso(at), task, phase, ...who, tokens, usage, session: `s-${task}`, run: task === "T23" ? "r3" : undefined });
  };
  const SUB = (a) => ({ kind: "subagent", ...a });
  const ORC = { kind: "orchestrator", agent: null, model: "claude-opus-5-5" };
  rec("P2", "orchestrator", ORC, 182000);
  for (const [task, k] of [["T21", 1], ["T22", 1.3]]) {
    rec(task, "implement", SUB(IMPL), Math.round(210000 * k));
    rec(task, "review", SUB(REV), Math.round(120000 * k));
    rec(task, "orchestrator", ORC, Math.round(82000 * k));
  }
  rec("T23", "implement", SUB(IMPL), 246000);
  rec("T23", "review", SUB(REV), 131000);
  rec("T23", "fix", SUB(IMPL), 64000);

  writeState(dir, { task: "T23", phase: "review", round: 2, implementer: IMPL, reviewer: REV }, now);

  // Run r3: whole phase, reviewing T23 round 2.
  const targets = ["src/sync/merge.ts", "src/sync/merge.test.ts", "src/sync/queue.ts", "src/store/notes.ts"];
  const flat = [["implement", 6], ["decide", 2], ["implement", 4], ["review", 3], ["fix", 3], ["review", 5]].flatMap(([s, n]) => Array.from({ length: n }, () => s));
  const events = flat.map((step, i) => {
    const tool = i % 2 === 0;
    return {
      at: iso(t0 - (flat.length - 1 - i) * 40_000),
      task: "T23",
      step,
      role: step === "review" ? "reviewer" : step === "decide" ? "decider" : "builder",
      kind: tool ? "tool" : "result",
      tool: tool ? (step === "review" ? "Read" : i % 4 === 0 ? "Edit" : "Bash") : null,
      target: tool ? (i % 4 === 2 ? "npm test -- merge" : targets[i % targets.length]) : null,
      ok: tool ? null : true,
      firstLine: tool ? null : step === "review" ? "checking three-way merge on overlapping edits" : "12 passed",
    };
  });
  fs.mkdirSync(path.join(dir, ".darkforge", "runs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".darkforge", "run.json"),
    JSON.stringify({
      id: "r3",
      status: "running",
      mode: "phase",
      pid: process.pid,
      heartbeat: iso(t0),
      startedAt: iso(t0 - 42 * MIN),
      budget: 2000000,
      spent: 441000,
      skipped: [],
      autoDecisions: [{ id: "D-014", task: "T23", choice: "Last-writer-wins per paragraph, keep both on same-line conflict", state: "pending" }],
      current: {
        task: "T23", step: "review", round: 2, model: IMPL.model, effort: "xhigh", agent: IMPL.agent,
        fixes: [
          { round: 1, why: "src/merge.ts:41 - same-line edits drop the second writer - blocking", model: IMPL.model, effort: "high", raised: false },
          { round: 2, why: "src/merge.ts:58 - conflict marker kept in output - blocking", model: IMPL.model, effort: "xhigh", raised: "effort" },
        ],
      },
    }),
  );
  fs.writeFileSync(path.join(dir, ".darkforge", "runs", "r3.jsonl"), events.map((e) => JSON.stringify(e)).join("\n") + "\n");
}
