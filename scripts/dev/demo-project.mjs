// A made-up project ("notes-app", phase 2 "Offline sync") for the README screenshots: two tasks merged,
// T23 in review round 2 inside a whole-project run, one automatic decision and one question waiting for the owner.
// Every dashboard tab has data: handoffs, keyed run sessions, gate events, a quota line, an approved spec, a
// roadmap and the chief's log.
// Development only: not used by the plugin.
import fs from "node:fs";
import path from "node:path";
import { applyInit } from "../lib/init.mjs";
import { appendRecord } from "../lib/ledger.mjs";
import { writeApproval } from "../lib/project.mjs";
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
  applyInit(dir, { config: { project: { name: "notes-app" }, run: { projectBudgetTokens: 12000000 }, dashboard: { address: "sir" } } });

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
  // Phase 1 (Editor): every task merged and the phase reviewed.
  fs.writeFileSync(
    path.join(dir, "docs", "plans", "phase-1-editor.md"),
    "# Phase 1: Editor\n\n## Tasks\n\n| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |\n|---|---|---|---|---|---|---|---|\n" +
      "| T11 | Note editor | none | low | builder/sonnet | reviewer/sonnet | Notes can be typed and saved | test/t11.test.ts |\n" +
      "| T12 | Note list | T11 | low | builder/sonnet | reviewer/sonnet | Notes are listed newest first | test/t12.test.ts |\n" +
      "| T13 | Search | T12 | medium | builder/sonnet | reviewer/opus | Search finds words in titles and text | test/t13.test.ts |\n\n## Exit checklist\n\n",
  );
  fs.appendFileSync(
    path.join(dir, "memory-bank", "progress.md"),
    "| P1 | task/P1-plan | orchestrator | - | done | 150000 |\n| T11 | task/T11-editor | builder | sonnet | done | 300000 |\n| T12 | task/T12-list | builder | sonnet | done | 280000 |\n| T13 | task/T13-search | builder | sonnet | done | 350000 |\n| P1R | task/P1R-review | phase-reviewer | opus | done | 120000 |\n",
  );
  fs.appendFileSync(
    path.join(dir, "memory-bank", "progress.md"),
    "| P2 | task/P2-plan | orchestrator | - | done | 182000 |\n| T21 | task/T21-local-store | builder | sonnet | done | 412000 |\n| T22 | task/T22-sync-queue | builder | sonnet | done | 538000 |\n",
  );
  fs.writeFileSync(
    path.join(dir, "memory-bank", "activeContext.md"),
    "# Active context: notes-app\n\n## Where we are\n\nPhase 2 (Offline sync): T21 and T22 merged; T23 Conflict resolution in review, round 2.\n\n## Next\n\nT24 Retry with backoff once T23 is merged.\n\n## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n| Q-03 | Show the sync status in the header or in the footer? | T25 |\n",
  );

  // Ledger: plausible usage per step, mostly cache reads as in real runs.
  let at = t0 - 300 * MIN;
  const rec = (task, phase, who, tokens, session = `s-${task}`) => {
    at += 9 * MIN;
    const usage = { input: Math.round(tokens * 0.02), output: Math.round(tokens * 0.04), cacheWrite: Math.round(tokens * 0.08), cacheWrite5m: Math.round(tokens * 0.08), cacheRead: Math.round(tokens * 0.86) };
    appendRecord(dir, { at: iso(at), task, phase, ...who, tokens, usage, session, run: task === "T23" ? "r3" : undefined });
  };
  const SUB = (a) => ({ kind: "subagent", ...a });
  const ORC = { kind: "orchestrator", agent: null, model: "claude-opus-5-5" };
  rec("P2", "orchestrator", ORC, 182000);
  for (const [task, k] of [["T21", 1], ["T22", 1.3]]) {
    rec(task, "implement", SUB(IMPL), Math.round(210000 * k));
    rec(task, "review", SUB(REV), Math.round(120000 * k));
    rec(task, "orchestrator", ORC, Math.round(82000 * k));
  }
  rec("T23", "implement", SUB(IMPL), 246000, "c-k1");
  rec("T23", "review", SUB(REV), 131000, "c-k3");
  rec("T23", "fix", SUB(IMPL), 64000, "c-k4");

  writeState(dir, { task: "T23", phase: "review", round: 2, implementer: IMPL, reviewer: REV }, now);

  fs.appendFileSync(path.join(dir, "memory-bank", "decisions.md"), `| D-012 | ${iso(t0 - 26 * 60 * MIN).slice(0, 10)} | Store notes in IndexedDB, not localStorage | T21 |\n| D-013 | ${iso(t0).slice(0, 10)} | Sync over one queue per device | T22 |\n`);
  fs.appendFileSync(path.join(dir, "memory-bank", "backlog.md"), "\n- Export notes to Markdown\n- Share a note by link\n");

  // The project plan: spec, roadmap, an approval that matches, and the chief's log.
  fs.writeFileSync(
    path.join(dir, "docs", "spec.md"),
    "# Spec: notes-app\n\n## Requirements\n\n| ID | Requirement | Auto checks | Manual checks |\n|---|---|---|---|\n" +
      "| R1 | Notes are kept on the device | npm test -- store | - |\n| R2 | Edits made offline sync later | npm test -- sync | - |\n| R3 | Notes can be exported | npm test -- export | - |\n",
  );
  fs.writeFileSync(
    path.join(dir, "docs", "roadmap.md"),
    "# Roadmap: notes-app\n\n## Phase 1: Editor\n\nScope: R1\nDepends: none\nEstimate: 1100000\n\n## Phase 2: Offline sync\n\nScope: R2\nDepends: 1\nEstimate: 2400000\n\n## Phase 3: Export\n\nScope: R3\nDepends: 2\nBlocked by: none\nEstimate: 900000\n",
  );
  writeApproval(dir, new Date(t0 - 30 * 60 * MIN));
  fs.writeFileSync(
    path.join(dir, "memory-bank", "chief.md"),
    "# Chief log\n\n## Phase 1\n\n- GO phase 1: spec approved, plan checked\n- PASS phase 1 end: phase review approved, 4 tasks merged\n\n## Phase 2\n\n- GO phase 2: plan checked, 5 tasks\n- NOTE phase 2: T23 is high risk, reviewer on opus\n",
  );

  // Run r3: the whole project, phase 2, reviewing T23 round 2. Keyed sessions with start and end lines, the gate's
  // events, handoffs between the agents and a quota line, as `darkforge run --all` writes them.
  const events = [];
  const session = (key, step, round, role, model, effort, start, end, tools, firstLine) => {
    const base = { task: "T23", step, role, sessionKey: key };
    events.push({ at: iso(t0 - start * MIN), ...base, kind: "session-start", round, agent: role, model, effort, startedAt: iso(t0 - start * MIN), deadline: iso(t0 - (start - 30) * MIN), maxUsd: 5 });
    events.push({ at: iso(t0 - start * MIN + 2000), ...base, kind: "init", sessionId: `c-${key}`, model });
    tools.forEach((target, i) => {
      const tool = target.startsWith("npm ") ? "Bash" : role === "reviewer" ? "Read" : i % 2 ? "Read" : "Edit";
      const atMs = t0 - start * MIN + (i + 1) * 40_000;
      events.push({ at: iso(atMs), ...base, kind: "tool", tool, target, ok: null, firstLine: null });
      events.push({ at: iso(atMs + 15_000), ...base, kind: "result", tool: null, target: null, ok: true, firstLine });
    });
    if (end !== null) events.push({ at: iso(t0 - end * MIN), ...base, kind: "session-end", endedAt: iso(t0 - end * MIN), exit: "report" });
  };
  let hn = 0;
  const hand = (min, from, to, hk, label, task = "T23") => events.push({ at: iso(t0 - min * MIN), kind: "handoff", id: `d${++hn}`, from, to, hk, label, task });
  const gate = (min, state, head) => events.push({ at: iso(t0 - min * MIN), kind: "gate", task: "T23", state, head });
  hand(41, "chief", "manager", "chief", "GO phase 2", null);
  hand(40, "task:T22", "task:T23", "handoff", "merged", "T22");
  session("k1", "implement", 0, "builder", IMPL.model, "high", 39, 31, ["src/sync/merge.ts", "src/sync/merge.test.ts", "npm test -- merge", "src/sync/queue.ts"], "12 passed");
  hand(30.8, "implementer", "gate", "code", "commit 4f1c2a9");
  gate(30.7, "start", "4f1c2a9");
  gate(30.2, "pass", "4f1c2a9");
  hand(30.1, "gate", "reviewer", "gate", "PASS");
  session("k2", "decide", 0, "decider", REV.model, "high", 30, 28, ["src/sync/merge.ts"], "decided D-014");
  hand(27.9, "decider", "implementer", "chief", "decided D-014");
  session("k3", "review", 1, "reviewer", REV.model, "high", 27, 21, ["src/sync/merge.ts", "src/sync/merge.test.ts"], "checking three-way merge on overlapping edits");
  hand(20.9, "reviewer", "implementer", "fix", "2 findings");
  session("k4", "fix", 1, "builder", IMPL.model, "xhigh", 20, 12, ["src/sync/merge.ts", "npm test -- merge"], "14 passed");
  hand(11.8, "implementer", "gate", "code", "commit 9b3e7d1");
  gate(11.7, "start", "9b3e7d1");
  gate(11.2, "pass", "9b3e7d1");
  hand(11.1, "gate", "reviewer", "gate", "PASS");
  session("k5", "review", 2, "reviewer", REV.model, "high", 11, null, ["src/sync/merge.ts", "src/sync/merge.test.ts", "src/store/notes.ts", "npm test -- merge"], "checking three-way merge on overlapping edits");
  hand(1, "decider", "owner", "owner", "Q-03", "T25");
  events.push({ at: iso(t0 - 30_000), task: "T23", step: "review", role: "reviewer", sessionKey: "k5", kind: "quota", status: "allowed", fiveHour: 0.46, sevenDay: 0.31, resetsAt: Math.floor((t0 + 140 * MIN) / 1000) });
  events.sort((a, b) => a.at.localeCompare(b.at));
  fs.mkdirSync(path.join(dir, ".darkforge", "runs"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, ".darkforge", "run.json"),
    JSON.stringify({
      id: "r3",
      status: "running",
      mode: "project",
      pid: process.pid,
      heartbeat: iso(t0),
      startedAt: iso(t0 - 42 * MIN),
      budget: 2000000,
      spent: 441000,
      skipped: [],
      autoDecisions: [{ id: "D-014", task: "T23", choice: "Last-writer-wins per paragraph, keep both on same-line conflict", state: "pending" }],
      tasks: [
        { id: "T21", title: "Local store schema", result: "merged", rounds: 0, fixes: [] },
        { id: "T22", title: "Sync queue", result: "merged", rounds: 1, fixes: [{ round: 1, why: "src/sync/queue.ts:22 - order lost on reload - blocking", model: IMPL.model, effort: "high", raised: false }] },
      ],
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
