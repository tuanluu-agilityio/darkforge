// df run --all waits for the usage limit to reset, then starts the same session again.
import { localTime } from "./runfile.mjs";

const LOOK_MS = 5000;
const MINUTE = 60_000;
/** Before a prompt that may write. */
const NOTE = "An earlier session stopped at a usage limit; continue from what is on the branch.";

/**
 * How long to wait, in ms: until a rejected quota's own reset, else the latest reset of a window that is used up, each
 * plus a minute; when neither lies ahead 30 minutes, doubled per attempt (the first is 0), at most 5 hours.
 */
export function limitWait(quota, nowMs, attempt) {
  const ahead = (resetsAt) => (Number.isFinite(resetsAt) ? resetsAt * 1000 - nowMs : 0);
  const own = quota?.status === "rejected" ? ahead(quota.resetsAt) : 0;
  const left = own > 0 ? own : Math.max(0, ...Object.values(quota?.windows ?? {}).map((w) => (w?.used >= 0.99 ? ahead(w.resetsAt) : 0)));
  return left > 0 ? left + MINUTE : Math.min(30 * MINUTE * 2 ** attempt, 300 * MINUTE);
}

/**
 * ctx, from the engine: getRun, save, now, sleep, warn; start(o) runs one session; checkpoint() and ownerRequests() may
 * end the run; needApproval(); checkout() describes the branch and commit; changed(was) makes the error when it differs after the wait.
 *
 * Returns repeat(r, o, { fresh, lead }): while `r`, the result of session `o`, is a usage limit, wait and start `o`
 * again. `fresh`: the prompt for a new session when o.resume cannot be resumed after a wait. lead(resumed) is called
 * before each new start, to clear what the limited session left; it may return the text to put before the prompt.
 */
export function limitWaits({ getRun, save, now, sleep, warn, start, checkpoint, ownerRequests, needApproval, checkout, changed }) {
  /** Compares with the clock at every look: a computer that slept goes on at once. */
  async function pause(o, attempt) {
    // A run that is to stop anyway (budget, owner, full drive) does not wait for that.
    checkpoint();
    const was = checkout();
    const at = now().getTime();
    const until = at + limitWait(getRun().quota, at, attempt);
    const waitUntil = new Date(until).toISOString();
    save({ status: "waiting", waitUntil, waits: [...getRun().waits, { task: o.task ?? null, step: o.step, at: new Date(at).toISOString(), until: waitUntil }] });
    warn(`darkforge run: usage limit; waiting until ${localTime(waitUntil)}\n`);
    try {
      for (let left = until - at; left > 0; left = until - now().getTime()) {
        await sleep(Math.min(LOOK_MS, left));
        ownerRequests();
      }
    } finally {
      const { status } = getRun();
      save({ status: status === "waiting" ? "running" : status, waitUntil: null });
    }
    if (checkout() !== was) throw changed(was);
  }

  return async function repeat(r, o, { fresh, lead = () => undefined }) {
    const again = (x) => {
      checkpoint();
      if (x.role === "chief") needApproval();
      const text = lead(!!x.resume) ?? (x.readOnly ? "" : NOTE);
      return start(text ? { ...x, prompt: `${text}\n${x.prompt}` } : x);
    };
    for (let attempt = 0; r.limitHit; attempt++) {
      await pause(o, attempt);
      r = await again(o);
      if (o.resume && fresh && r.code !== 0 && !r.timedOut && !r.limitHit && !r.authError) {
        o = { ...o, resume: undefined, prompt: fresh };
        r = await again(o);
      }
    }
    return r;
  };
}
