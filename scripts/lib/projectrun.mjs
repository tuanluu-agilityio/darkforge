// The phase steps of df run --all: planning a phase when the run reaches it, and reviewing it when its tasks are done.

/**
 * ctx, from run.mjs: root, config, getRun, save, session, checkpoint, openBranch, finishAndWait, askOwner, note, now,
 * git1, base, localMode. `carry` is the run.current of an interrupted step, else null. A step may return
 * { stop: reason } to end the run.
 */
export function projectSteps(ctx) {
  void ctx;
  return {
    planPhase: async (n) => ({ stop: `phase ${n} has to be planned with /darkforge:plan-phase; then start darkforge run --all again` }),
    reviewPhase: async (n) => ({ stop: `phase ${n} has to be reviewed with /darkforge:phase-review; then start darkforge run --all again` }),
  };
}
