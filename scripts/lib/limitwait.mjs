// df run --all waits for the usage limit to reset, then starts the same session again.
import { localTime } from "./runfile.mjs";
import { redact } from "./session.mjs";
import { oneLine } from "./sessionlimits.mjs";

const LOOK_MS = 5000;
const MINUTE = 60_000;
/** The longest window is 7 days: a reset further ahead is no reset time, and longer waits for one session do not help. */
const MAX_MS = 8 * 24 * 60 * MINUTE;
/** Before a prompt that may write. */
const NOTE = "An earlier session stopped at a usage limit; continue from what is on the branch.";

/** The session did not get through. A `rejected` quota event alone may come with a finished session. */
export const refused = (r) => r.limitHit && !(r.finished && r.code === 0 && !r.timedOut);

/** The ms until a rejected quota's own reset, else until the latest reset of a window that is used up; 0 when neither lies ahead. */
function resetIn(quota, nowMs) {
  const ahead = (resetsAt) => {
    const ms = Number.isFinite(resetsAt) ? resetsAt * 1000 - nowMs : 0;
    return ms <= MAX_MS ? ms : 0;
  };
  const own = quota?.status === "rejected" ? ahead(quota.resetsAt) : 0;
  return own > 0 ? own : Math.max(0, ...Object.values(quota?.windows ?? {}).map((w) => (w?.used >= 0.99 ? ahead(w.resetsAt) : 0)));
}

/** How long to wait, in ms: a minute past the reset; without one 30 minutes, doubled per attempt (the first is 0), at most 5 hours. */
export function limitWait(quota, nowMs, attempt) {
  const left = resetIn(quota, nowMs);
  return left > 0 ? left + MINUTE : Math.min(30 * MINUTE * 2 ** attempt, 300 * MINUTE);
}

/**
 * ctx, from the engine: getRun, save, now, sleep, warn, note; start(o) runs one session; checkpoint() and ownerRequests() may
 * end the run; needApproval(); checkout() describes the branch and commit; changed(was) makes the error when it differs after the wait.
 *
 * Returns repeat(r, o, { fresh, lead }): while session `o` with result `r` was refused, wait and start `o` again. The
 * result is still a refused one when the waits would add up to more than MAX_MS. `fresh`: the prompt for a new session
 * when o.resume cannot be resumed after a wait. lead(resumed) is called before each new start, to clear what the limited
 * session left; it may return the text to put before the prompt.
 */
export function limitWaits({ getRun, save, now, sleep, warn, note, start, checkpoint, ownerRequests, needApproval, checkout, changed }) {
  /**
   * One wait after result `r`; `c` counts those of one session call: { attempt, waited (ms), blind (without a reset time) }.
   * False, without a wait, when they would take too long. Compares with the clock at every look: a computer that slept
   * goes on at once.
   */
  async function pause(o, r, c) {
    // A run that is to stop anyway (budget, owner, full drive) does not wait for that.
    checkpoint();
    const was = checkout();
    const at = now().getTime();
    const { quota } = getRun();
    // After a wait that did not help, a reset time that is near again is not trusted.
    const ms = Math.max(limitWait(quota, at, c.attempt), c.attempt ? limitWait(null, at, c.attempt - 1) : 0);
    if (c.attempt && c.waited + ms > MAX_MS) return false;
    const blind = !resetIn(quota, at);
    c.attempt += 1;
    c.waited += ms;
    if (blind) c.blind += 1;
    const until = at + ms;
    const waitUntil = new Date(until).toISOString();
    save({ status: "waiting", waitUntil, waits: [...getRun().waits, { task: o.task ?? null, step: o.step, at: new Date(at).toISOString(), until: waitUntil }] });
    const unseen = blind && c.blind === 2;
    const text = `usage limit; waiting until ${localTime(waitUntil)}${unseen ? `; no reset time is known; the session's error: ${oneLine(redact(r.reportText ?? "")) || "none"}` : ""}`;
    warn(`darkforge run: ${text}\n`);
    if (c.attempt === 1 || unseen) note("darkforge run waiting", text);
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
    return true;
  }

  return async function repeat(r, o, { fresh, lead = () => undefined }) {
    const again = (x) => {
      checkpoint();
      if (x.role === "chief") needApproval();
      const text = lead(!!x.resume) ?? (x.readOnly ? "" : NOTE);
      return start(text ? { ...x, prompt: `${text}\n${x.prompt}` } : x);
    };
    const count = { attempt: 0, waited: 0, blind: 0 };
    while (refused(r) && (await pause(o, r, count))) {
      r = await again(o);
      if (o.resume && fresh && r.code !== 0 && !r.timedOut && !refused(r) && !r.authError) {
        o = { ...o, resume: undefined, prompt: fresh };
        r = await again(o);
      }
    }
    return r;
  };
}
