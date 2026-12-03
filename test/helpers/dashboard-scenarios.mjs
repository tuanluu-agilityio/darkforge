// Fixture scenarios for the dashboard flow page: one call turns an initialised project into a named state.
import fs from "node:fs";
import path from "node:path";
import { appendRecord } from "../../scripts/lib/ledger.mjs";
import { writeState } from "../../scripts/lib/state.mjs";

const MIN = 60_000;
const IMPL = { agent: "builder", model: "sonnet" };
const REV = { agent: "reviewer", model: "opus" };
const NAMES = ["idle", "next", "manual-review", "manual-orch", "run-review2", "run-decide", "run-package", "run-stalled", "run-ended", "many"];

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
