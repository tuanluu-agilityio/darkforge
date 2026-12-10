// The task pipeline's state for the dashboard flow page: which step glows, what is done, which detours happened.
// Pure function over already-collected data; every input is untrusted-shaped, so every access is guarded.
import { isActive } from "./runfile.mjs";
import { EFFORTS } from "./config.mjs";

const MAIN = ["implement", "review", "finish"];
const STEPS = ["implement", "decide", "review", "fix", "finish"];
const POS = { implement: 0, decide: 0, review: 1, fix: 1, finish: 2 };

const str = (v) => (typeof v === "string" && v !== "" ? v : null);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const who = (v) => {
  const o = obj(v);
  if (!o) return null;
  const effort = EFFORTS.includes(o.effort) ? o.effort : null;
  return { agent: str(o.agent), model: str(o.model), ...(effort ? { effort } : {}) };
};
/** model/effort, or the model alone. */
const shown = (model, effort) => (model && EFFORTS.includes(effort) ? `${model}/${effort}` : model);
const int = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

/** Fix rounds as run.json records them ({ round, why, model, raised }); untrusted, so junk entries are dropped. */
export function fixHistory(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((x) => obj(x) && Number.isInteger(x.round) && x.round > 0 && typeof x.why === "string")
    .map((x) => ({ round: x.round, why: x.why.slice(0, 200), model: shown(str(x.model), x.effort), raised: x.raised === true || x.raised === "effort" || x.raised === "model" }));
}

export function flowModel(d = {}) {
  const state = obj(d?.state) ?? {};
  const run = obj(d?.run);
  const nextTask = obj(d?.nextTask);
  // Each task's last implement/review/fix phase over all its ledger records (orchestrator records skipped).
  const lastPhase = obj(d?.lastPhase) ?? {};
  const cur = obj(run?.current) ?? {};
  const steps = obj(cur.steps) ?? {};

  const running = isActive(run);
  let mode, task, s = null, mainSession = false;
  if (running) {
    task = str(cur.task);
    // A follow-up package is being written only while one is still pending; after it the run is choosing its next task.
    if (run.lastStep === "package" && str(run.followUp)) mode = "package";
    else {
      mode = "run";
      s = str(cur.step);
    }
  } else if (str(state.task)) {
    mode = "manual";
    task = state.task;
    if (state.phase === "orchestrator") mainSession = true;
    else if (["implement", "review", "fix"].includes(state.phase)) s = state.phase;
  } else if (nextTask?.kind === "task" && str(nextTask.id)) {
    mode = "next";
    task = nextTask.id;
  } else {
    mode = "idle";
    task = null;
  }

  const stepAt = (k) => (mode === "run" ? str(obj(steps[k])?.at) : null);
  const stepCount = (k) => (mode === "run" ? int(obj(steps[k])?.count) : 0);
  const known = STEPS.includes(s);
  const focus = mode === "package" ? "package" : known ? s : null;
  const pos = known ? POS[s] : null;

  // Orchestrator: the main session works the task, so nothing glows; the connector shows where the work flows next.
  let flowInto = null;
  let doneUpTo = -1;
  if (mainSession) {
    const last = Object.hasOwn(lastPhase, task) ? str(lastPhase[task]) : null;
    if (!last) flowInto = "implement";
    else if (last === "review") {
      flowInto = "finish";
      doneUpTo = 1;
    } else {
      flowInto = "review";
      doneUpTo = 0;
    }
  }
  if (mode === "package") doneUpTo = 2;

  // The engine writes only the implementer's model into current.model (and current.agent from a fix round on), so in run
  // mode current speaks for implement and fix only; review and decide are always the reviewer task begin wrote to state.
  const impl = who(state.implementer);
  const runEffort = (EFFORTS.includes(cur.effort) ? cur.effort : null) ?? impl?.effort ?? null;
  const runImpl = { agent: str(cur.agent) ?? impl?.agent ?? null, model: str(cur.model) ?? impl?.model ?? null, ...(runEffort ? { effort: runEffort } : {}) };
  const roleOf = (k) =>
    k === "implement" || k === "fix" ? (mode === "run" && (runImpl.agent || runImpl.model) ? runImpl : impl) : k === "review" || k === "decide" ? who(state.reviewer) : null;
  const items = MAIN.map((key, i) => {
    let st = "upcoming";
    if (pos !== null) st = i < pos ? "done" : i === pos ? "current" : "upcoming";
    else if (i <= doneUpTo) st = "done";
    let at = stepAt(key);
    if (mode === "manual" && st === "current") at = str(state.since);
    return { key, state: st, at, who: roleOf(key) };
  });

  let decide = null;
  let fix = null;
  if (mode === "run") {
    const detour = (k) => (stepCount(k) > 0 ? { state: focus === k ? "current" : "done", count: stepCount(k), at: stepAt(k), who: roleOf(k) } : null);
    decide = detour("decide");
    fix = detour("fix");
    if (fix) {
      const history = fixHistory(cur.fixes);
      fix = { ...fix, history, why: history.at(-1)?.why ?? null, raised: history.some((x) => x.raised) };
    }
  } else if (mode === "manual" && int(state.round) > 0) {
    fix = { state: focus === "fix" ? "current" : "done", count: state.round, at: focus === "fix" ? str(state.since) : null, who: roleOf("fix") };
  }

  const round = mode === "run" ? int(cur.round) : mode === "manual" ? int(state.round) : 0;
  return {
    mode,
    task,
    focus,
    flowInto,
    mainSession,
    items,
    decide,
    fix,
    round,
    stalled: (mode === "run" || mode === "package") && !!run.stalled,
    followUp: mode === "package" ? str(run.followUp) : null,
    next: mode === "next" || mode === "idle" ? nextTask : null,
  };
}
