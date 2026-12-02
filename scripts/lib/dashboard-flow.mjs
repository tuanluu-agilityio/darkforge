// The task pipeline's state for the dashboard flow page: which step glows, what is done, which detours happened.
// Pure function over already-collected data; every input is untrusted-shaped, so every access is guarded.
const MAIN = ["implement", "review", "finish"];
const STEPS = ["implement", "decide", "review", "fix", "finish"];
const POS = { implement: 0, decide: 0, review: 1, fix: 1, finish: 2 };

const str = (v) => (typeof v === "string" && v !== "" ? v : null);
const obj = (v) => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const who = (v) => {
  const o = obj(v);
  return o ? { agent: str(o.agent), model: str(o.model) } : null;
};
const int = (v) => (Number.isInteger(v) && v > 0 ? v : 0);

export function flowModel(d = {}) {
  const state = obj(d?.state) ?? {};
  const run = obj(d?.run);
  const nextTask = obj(d?.nextTask);
  const timeline = obj(d?.timeline) ?? {};
  const cur = obj(run?.current) ?? {};
  const steps = obj(cur.steps) ?? {};

  const running = !!run && (run.status === "running" || run.status === "stopping");
  let mode, task, s = null, mainSession = false;
  if (running) {
    task = str(cur.task);
    if (run.lastStep === "package") mode = "package";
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
    const rows = Array.isArray(timeline[task]) ? timeline[task] : [];
    const last = [...rows].reverse().map((r) => obj(r)?.phase).find((p) => p === "implement" || p === "review" || p === "fix");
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

  const roleOf = (k) => (k === "implement" || k === "fix" ? who(state.implementer) : k === "review" || k === "decide" ? who(state.reviewer) : null);
  const items = MAIN.map((key, i) => {
    let st = "upcoming";
    if (pos !== null) st = i < pos ? "done" : i === pos ? "current" : "upcoming";
    else if (i <= doneUpTo) st = "done";
    let at = stepAt(key);
    if (mode === "manual" && st === "current") at = str(state.since);
    let w = roleOf(key);
    if (mode === "run" && focus === key) w = { agent: str(cur.agent), model: str(cur.model) };
    return { key, state: st, at, who: w };
  });

  let decide = null;
  let fix = null;
  if (mode === "run") {
    const detour = (k) => (stepCount(k) > 0 ? { state: focus === k ? "current" : "done", count: stepCount(k), at: stepAt(k) } : null);
    decide = detour("decide");
    fix = detour("fix");
  } else if (mode === "manual" && int(state.round) > 0) {
    fix = { state: focus === "fix" ? "current" : "done", count: state.round, at: focus === "fix" ? str(state.since) : null };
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
