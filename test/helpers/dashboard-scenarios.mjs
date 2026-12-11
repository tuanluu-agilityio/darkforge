// Fixture scenarios for the dashboard flow page: one call turns an initialised project into a named state.
import fs from "node:fs";
import path from "node:path";
import { appendRecord } from "../../scripts/lib/ledger.mjs";
import { writeState } from "../../scripts/lib/state.mjs";
import { writeApproval } from "../../scripts/lib/project.mjs";

const MIN = 60_000;
const IMPL = { agent: "builder", model: "sonnet" };
const REV = { agent: "reviewer", model: "opus" };
const NAMES = ["idle", "next", "manual-review", "manual-orch", "run-review2", "run-decide", "run-package", "run-stalled", "run-ended", "many", "hud-full"];

function writePlan(root, tasks, doneIds) {
  fs.mkdirSync(path.join(root, "docs", "plans"), { recursive: true });
  const rows = tasks.map((t) => `| ${t.id} | ${t.title} | ${t.dep} | ${t.risk} | builder/sonnet | reviewer/opus | works | tests |`);
  fs.writeFileSync(
    path.join(root, "docs", "plans", "phase-3-run-engine.md"),
    [
      "# Phase 3: Run engine",
      "",
      "## Tasks",
      "",
      "| Task | Title | Depends | Risk | Implementer/model | Reviewer/model | Acceptance | Tests |",
      "|---|---|---|---|---|---|---|---|",
      ...rows,
      "",
      "## Exit checklist",
      "",
    ].join("\n"),
  );
  const done = ["P3", ...doneIds].map((id) => `| ${id} | task/${id} | builder | sonnet | done | 100 |\n`).join("");
  fs.appendFileSync(path.join(root, "memory-bank", "progress.md"), done);
}

function ledger(root, now, task, phases) {
  phases.forEach((phase, i) => {
    const who =
      phase === "orchestrator"
        ? { kind: "orchestrator", agent: null, model: "opus" }
        : { kind: "subagent", agent: phase === "review" ? "reviewer" : "builder", model: phase === "review" ? "opus" : "sonnet" };
    appendRecord(root, { at: new Date(now.getTime() - (phases.length - i) * MIN).toISOString(), task, phase, tokens: 1000 * (i + 1), ...who });
  });
}

const jsonl = (rows) => rows.map((r) => JSON.stringify(r)).join("\n") + "\n";

/** Run events for `task`: [step, count] stretches in order, kinds alternating tool/result, 10 s apart, the last at `endAt`. */
function runEvents(task, stretches, endAt) {
  const steps = stretches.flatMap(([step, n]) => Array.from({ length: n }, () => step));
  return steps.map((step, i) => {
    const tool = i % 2 === 0;
    return {
      at: new Date(endAt - (steps.length - 1 - i) * 10_000).toISOString(),
      task,
      step,
      role: step === "review" ? "reviewer" : "builder",
      kind: tool ? "tool" : "result",
      tool: tool ? (i % 4 === 0 ? "Read" : "Edit") : null,
      target: tool ? `scripts/lib/x${i % 5}.mjs` : null,
      ok: tool ? null : true,
      firstLine: tool ? null : `${step} step ${i}`,
    };
  });
}

function writeRun(root, run, events, summary) {
  fs.mkdirSync(path.join(root, ".darkforge", "runs"), { recursive: true });
  fs.writeFileSync(path.join(root, ".darkforge", "run.json"), JSON.stringify(run));
  fs.writeFileSync(path.join(root, ".darkforge", "runs", `${run.id}.jsonl`), events.length ? jsonl(events) : "");
  if (summary) fs.writeFileSync(path.join(root, ".darkforge", "runs", `${run.id}-summary.md`), summary);
}

/** `root` must already have had applyInit. */
export function scenario(root, name, now = new Date()) {
  if (!NAMES.includes(name)) throw new Error(`unknown scenario ${name}`);
  if (name === "idle") return;
  if (name === "hud-full") return hudFull(root, now);
  const t = now.getTime();
  if (name === "many") {
    const id = (i) => `T${String(i).padStart(2, "0")}`;
    const tasks = Array.from({ length: 24 }, (_, i) => ({
      id: id(i + 1),
      title: `${id(i + 1)} ${"long title ".repeat(12)}`.slice(0, 120),
      dep: i === 0 ? "none" : id(i),
      risk: ["low", "medium", "high"][i % 3],
    }));
    writePlan(root, tasks, tasks.slice(0, 8).map((x) => x.id));
    writeState(root, { task: "T09", phase: "implement", round: 0, implementer: IMPL, reviewer: REV }, now);
    return;
  }
  const tasks = [
    { id: "T31", title: "run.json schema", dep: "none", risk: "low" },
    { id: "T32", title: "Dashboard POST actions", dep: "T31", risk: "medium" },
    { id: "T33", title: "Stop reasons", dep: "T32", risk: "high" },
    { id: "T34", title: "Notifications", dep: "T33", risk: "low" },
  ];
  writePlan(root, tasks, ["T31"]);
  if (name === "next") return;
  if (name === "manual-review" || name === "manual-orch") {
    writeState(root, { task: "T32", phase: name === "manual-review" ? "review" : "orchestrator", round: 0, implementer: IMPL, reviewer: REV }, now);
    ledger(root, now, "T32", name === "manual-review" ? ["implement", "review"] : ["implement", "review", "orchestrator"]);
    return;
  }
  const base = { id: "r1", status: "running", mode: "phase", pid: process.pid, heartbeat: now.toISOString(), startedAt: new Date(t - 18 * MIN).toISOString(), skipped: [], autoDecisions: [] };
  // Engine-shaped (run.mjs doTask): current.model is the implementer's model, current.agent appears only from a fix round on,
  // and current is null between tasks and while a follow-up package is written. State is what task begin and the ledger write.
  const cur = (step, extra = {}) => ({ task: "T32", step, round: 0, model: IMPL.model, ...extra });
  if (name === "run-review2" || name === "run-stalled") {
    writeState(root, { task: "T32", phase: "review", round: 2, implementer: IMPL, reviewer: REV }, now);
    const end = name === "run-stalled" ? t - 30 * MIN : t;
    const ev = runEvents("T32", [["implement", 3], ["review", 2], ["fix", 2], ["review", 2], ["fix", 2], ["review", 45]], end);
    writeRun(root, { ...base, current: cur("review", { round: 2, agent: IMPL.agent }) }, ev);
  } else if (name === "run-decide") {
    writeState(root, { task: "T32", phase: "implement", round: 0, implementer: IMPL, reviewer: REV }, now);
    writeRun(
      root,
      { ...base, current: cur("decide", { question: "which transport for live updates" }), autoDecisions: [{ id: "D-007", task: "T32", choice: "use SSE", state: "pending" }] },
      runEvents("T32", [["implement", 3], ["decide", 2]], t),
    );
  } else if (name === "run-package") {
    writeState(root, { task: null, phase: null, lastTask: "T31", implementer: IMPL, reviewer: REV }, now);
    const ev = runEvents("T31", [["implement", 3], ["finish", 2]], t - 20_000);
    ev.push({ at: new Date(t).toISOString(), task: null, step: "package", role: "builder", kind: "tool", tool: "Write", target: "docs/tasks/012-x.md", ok: null, firstLine: null });
    writeRun(root, { ...base, current: null, followUps: [{ id: "D-007", task: "T32", note: "n", text: "t" }] }, ev);
  } else {
    writeRun(
      root,
      { ...base, status: "done", reason: "phase done", endedAt: new Date(t - 5 * MIN).toISOString(), current: null },
      runEvents("T32", [["implement", 3], ["review", 2]], t - 6 * MIN),
      "# Run r1\n\nPhase done.\n",
    );
  }
}

/** Markup in project text: every tab must show it as text. */
export const MARKUP = "<img src=x onerror=alert(1)>";

/**
 * Every item of the HUD spec's parity table (§6) at once: a whole-project run (r1) reviewing T32 in round 2 after a
 * decide and a fix, with keyed sessions, handoffs, gate events and a quota line; a skipped task, a pending and a
 * confirmed run decision, a question, decisions, backlog, ledger usage, a project budget, an approved spec, a roadmap
 * and the chief's log. Markup sits in a task title, a question, a roadmap phase name, a chief log line and a tool target.
 */
function hudFull(root, now) {
  const t = now.getTime();
  const IMPL = { agent: "builder", model: "claude-sonnet-5-5" };
  const REV = { agent: "reviewer", model: "claude-opus-5-5" };
  const iso = (min) => new Date(t - min * MIN).toISOString();
  const cfgFile = path.join(root, ".darkforge", "config.json");
  const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
  cfg.dashboard = { ...cfg.dashboard, address: "sir" };
  cfg.run = { ...cfg.run, projectBudgetTokens: 12000000 };
  fs.writeFileSync(cfgFile, JSON.stringify(cfg, null, 2) + "\n");

  writePlan(
    root,
    [
      { id: "T31", title: "run.json schema", dep: "none", risk: "low" },
      { id: "T32", title: "Conflict resolution", dep: "T31", risk: "high" },
      { id: "T33", title: "Stop reasons", dep: "T32", risk: "medium" },
      { id: "T34", title: `Export ${MARKUP}`, dep: "T31", risk: "low" },
    ],
    ["T31"],
  );
  const mb = (f) => path.join(root, "memory-bank", f);
  fs.writeFileSync(
    mb("activeContext.md"),
    "# Active context\n\n## Where we are\n\nPhase 3: T31 merged; T32 Conflict resolution in review, round 2.\n\n## Next\n\nT33 Stop reasons once T32 is merged.\n\n" +
      `## Waiting on owner\n\n| ID | Question | Blocks |\n|---|---|---|\n| Q-01 | Keep ${MARKUP} in exports? | T34 |\n`,
  );
  fs.appendFileSync(mb("decisions.md"), `| D-005 | ${iso(0).slice(0, 10)} | Use SSE for live updates | T32 |\n`);
  fs.appendFileSync(mb("backlog.md"), "\n- Export notes to PDF\n");
  fs.writeFileSync(mb("chief.md"), `# Chief log\n\n## Phase 3\n\n- GO phase 3: plan checked\n- NOTE phase 3: ${MARKUP} kept as text\n`);
  writeState(root, { task: "T32", phase: "review", round: 2, implementer: IMPL, reviewer: REV }, now);

  // Project plan: spec, roadmap and an approval that matches the spec.
  fs.writeFileSync(path.join(root, "docs", "spec.md"), "# Spec\n\n## Requirements\n\n| ID | Requirement | Auto checks | Manual checks |\n|---|---|---|---|\n| R1 | Runs | npm test | - |\n");
  fs.writeFileSync(
    path.join(root, "docs", "roadmap.md"),
    "# Roadmap\n\n## Phase 1: Core\n\nScope: R1\nDepends: none\nEstimate: 150000\n\n## Phase 2: Sync\n\nScope: R2\nDepends: 1\n\n" +
      `## Phase 3: Run engine ${MARKUP}\n\nScope: R3\nDepends: 2\nBlocked by: none\nEstimate: 400000\n`,
  );
  writeApproval(root, new Date(t - 600 * MIN));

  // Ledger: usage per step with session ids; the run's sessions carry the run id.
  const usage = (n) => ({ input: n * 0.02, output: n * 0.04, cacheWrite: n * 0.08, cacheWrite5m: n * 0.08, cacheRead: n * 0.86 });
  [
    ["T31", "implement", IMPL, 200000, 300, "c-T31"],
    ["T31", "review", REV, 100000, 280, "c-T31r"],
    ["T32", "implement", IMPL, 240000, 30, "c-s1"],
    ["T32", "review", REV, 120000, 18, "c-s3"],
    ["T32", "fix", IMPL, 60000, 9, "c-s4"],
  ].forEach(([task, phase, who, tokens, min, session]) =>
    appendRecord(root, { at: iso(min), task, phase, kind: "subagent", ...who, tokens, usage: usage(tokens), session, run: task === "T32" ? "r1" : undefined }),
  );

  // The run's event log: four keyed sessions (the last one live), gate events, handoffs and a quota line.
  const ev = [];
  const session = (key, sid, step, round, role, model, effort, start, end, tools) => {
    const base = { task: "T32", step, role, sessionKey: key };
    ev.push({ at: iso(start), ...base, kind: "session-start", round, agent: role, model, effort, startedAt: iso(start), deadline: iso(start - 30), maxUsd: 3 });
    ev.push({ at: iso(start - 0.1), ...base, kind: "init", sessionId: sid, model });
    tools.forEach(([tool, target, ok], i) => {
      ev.push({ at: iso(start - 0.5 - i), ...base, kind: "tool", tool, target, ok: null, firstLine: null });
      ev.push({ at: iso(start - 0.7 - i), ...base, kind: "result", tool: null, target: null, ok, firstLine: ok ? `${step} ok` : "1 of 12 tests broke" });
    });
    if (end !== null) ev.push({ at: iso(end), ...base, kind: "session-end", endedAt: iso(end), exit: "report" });
  };
  const hand = (min, from, to, hk, label) => ev.push({ at: iso(min), kind: "handoff", id: `h${ev.length}`, from, to, hk, label, task: "T32" });
  ev.push({ at: iso(36), kind: "handoff", id: "h-chief", from: "chief", to: "manager", hk: "chief", label: "GO phase 3", task: null });
  session("k1", "c-s1", "implement", 0, "builder", "claude-sonnet-5-5", "medium", 32, 26, [["Edit", "src/sync/merge.ts", true], ["Bash", "npm test", true]]);
  hand(25.5, "implementer", "gate", "code", "commit 1a2b3c4");
  ev.push({ at: iso(25.4), kind: "gate", task: "T32", state: "start", head: "1a2b3c4" });
  ev.push({ at: iso(25), kind: "gate", task: "T32", state: "pass", head: "1a2b3c4" });
  hand(24.9, "gate", "reviewer", "gate", "PASS");
  session("k2", "c-s2", "decide", 0, "decider", "claude-opus-5-5", "high", 24, 22, [["Read", "src/sync/merge.ts", true]]);
  hand(21.9, "decider", "owner", "owner", "Q-01");
  session("k3", "c-s3", "review", 1, "reviewer", "claude-opus-5-5", "high", 21, 18, [["Read", "src/sync/merge.test.ts", true]]);
  hand(17.9, "reviewer", "implementer", "fix", "2 findings");
  session("k4", "c-s4", "fix", 1, "builder", "claude-sonnet-5-5", "high", 17, 9, [["Edit", "src/sync/merge.ts", false]]);
  hand(8.9, "implementer", "gate", "code", "commit 5d6e7f8");
  hand(8.5, "gate", "reviewer", "gate", "PASS");
  session("k5", "c-s5", "review", 2, "reviewer", "claude-opus-5-5", "high", 8, null, [["Read", `src/${MARKUP}.ts`, true], ["Grep", "conflict marker", true]]);
  ev.push({ at: iso(1), task: "T32", step: "review", role: "reviewer", sessionKey: "k5", kind: "quota", status: "allowed", fiveHour: 0.54, sevenDay: 0.2, resetsAt: Math.floor((t + 90 * MIN) / 1000) });
  ev.sort((a, b) => a.at.localeCompare(b.at));

  writeRun(
    root,
    {
      id: "r1",
      status: "running",
      mode: "project",
      pid: process.pid,
      heartbeat: now.toISOString(),
      startedAt: iso(40),
      budget: 2000000,
      spent: 441000,
      skipped: [{ task: "T34", reason: "needs Q-01", q: "Q-01" }],
      autoDecisions: [
        { id: "D-007", task: "T32", choice: "Last writer wins per paragraph", state: "pending" },
        { id: "D-006", task: "T32", choice: "Keep both on a same-line conflict", state: "confirmed" },
      ],
      followUps: [{ id: "D-006", task: "T32", note: "n", text: "t" }],
      tasks: [{ id: "T31", title: "run.json schema", result: "merged", rounds: 0, fixes: [] }],
      current: {
        task: "T32", step: "review", round: 2, model: IMPL.model, effort: "high", agent: IMPL.agent,
        fixes: [
          { round: 1, why: "same-line edits drop the second writer", model: IMPL.model, effort: "medium", raised: false },
          { round: 2, why: "conflict marker kept in output", model: IMPL.model, effort: "high", raised: "effort" },
        ],
      },
    },
    ev,
    "# Run r1\n\nStopped by the owner after T32.\n",
  );
}
