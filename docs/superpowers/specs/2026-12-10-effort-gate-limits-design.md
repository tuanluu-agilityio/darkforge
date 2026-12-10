# Effort routing, one gate per round, real session limits: design

Date: 2026-12-10. Status: approved by the owner.

## Intent

Lower the cost of each task without lowering quality or safety, following "Unhobbling agent harnesses" (claude.dev, 2026-12-08): raise effort before adding model or instructions, do not repeat verification, and show the agent the real limits it works under. darkforge keeps its structure that serves governance (independent review, file boundaries, owner approvals, small sessions); only these three gaps change.

## Goals

1. **Effort in routing.** Every routed role has an `effort` next to its `model`; escalation raises effort before it raises the model.
2. **One gate per implementer round.** Node runs the gate after the implementer reports `DONE`; reviewers no longer run it.
3. **Real limits in the session.** Each `claude -p` session is told its start time, its deadline in clock time and its dollar cap, if any.

## Non-goals

- Merging builder, scaffolder and specialist; changing task packages; dropping the per-task review.
- Effort for chief, manager, phase reviewer, verifier and decider sessions (they keep the model default).
- A live countdown or elapsed-time hook.

## Anti-goals

- More fix rounds or more gate failures at `task finish` than before.
- A budget or deadline shown smaller than the real one (the post shows that makes agents stop early).
- Breaking an existing `.darkforge/config.json`.

## Approaches (escalation order, picked by the owner)

- A. Effort replaces the model raise: cheapest, but the owner may be asked before a stronger model was tried.
- **B. Effort first, then model, owner asked after 4 rounds (picked).** Keeps the model step darkforge has today and puts a cheaper step before it; worst case one more round.
- C. Old order, effort only as the starting level: least change, misses the main gain.

## Design

### 1. Effort

- Config: `routing.<risk>.implementer.effort` and `routing.<risk>.reviewer.effort`, optional, one of `low`, `medium`, `high`, `xhigh`, `max` (validated like the other enums). Defaults:
  - `low`: implementer `medium`, reviewer `medium`
  - `medium`: implementer `medium` (owner decision after the measurement, 2026-12-10; was `high`), reviewer `high`
  - `high`: implementer `high`, reviewer `high`
- A config value without `effort` (an older config that names its own routing entry) means no effort flag: the model default, as today.
- Escalation (`run.mjs` `fixRound`, skill `model-routing`), counted in fix rounds:
  - round `raiseAfterFixRounds + 1` (3 by default): raise the implementer's effort one level, same model. If effort is already `max`, or unset, raise the model instead (today's step).
  - round `raiseAfterFixRounds + 2` (4): raise the model one tier, if it was not raised yet.
  - after `askOwnerAfterFixRounds` rounds: ask the owner. The default changes from 3 to 4.
  - The existing specialist switch moves one round later accordingly.
  - An effort raise can resume the implementer session with the new `--effort`; a model raise starts a fresh session, as today.
- Unattended: `sessionArgs` passes `--effort <level>` when set. Interactive (`next-task`): `task begin` prints the effort with agent and model, and the skills pass it as the Agent call's `effort`.
- Records: the run state, fix entries, ledger rows, run summary and dashboard show model with effort, e.g. `sonnet/high`. A ledger row without effort reads as before.
- Effort raised at round 3 with an explicit `askOwnerAfterFixRounds: 3` in an older config: the owner is asked after round 3 without a model raise. CHANGELOG says so.

### 2. One gate per implementer round

- The implementer still runs the gate before it reports `DONE` (its completion check).
- After each `DONE` (first implementation and each fix round), Node runs the gate on the branch HEAD:
  - fails: its failing lines (last 20, as the finish-gate path does today) go straight to a fix round; no review session runs. This counts as a fix round.
  - passes: the reviewer prompt carries the result line and the commit it ran on; the reviewer does not run the gate.
- `reviewer.md`, `security-reviewer.md` and the specialist's review mode drop "run the gate"; the report's last line is no longer the gate result. Re-check and security prompts in `run.mjs` and `model-routing` drop "run the gate once". Report parsing (`report.mjs` `gateLine`, `approvedBlocking`) no longer depends on a gate line from the reviewer.
- `task finish` still runs the gate on the merge commit; it stays the deciding check.
- Interactive: after the implementer's `DONE`, the main session runs `df gate` and reads only its result line; on failure it sends the failing lines to the same implementer as a fix round.

### 3. Real limits in the session

- `runSession` appends to the system file, after the run policy: the start time, the deadline (`start + timeout`, local clock time with offset), the dollar cap when `run.sessionMaxUsd` > 0, and: "Use what the task needs. Commit work that passes its tests before the deadline."
- Nothing is shown when a limit is not set. Limits stay enforced by Node as today.

## Docs

README (the "One task" diagram and its escalation bullets, config defaults), `docs/config.md`, `docs/user-guide.md`, CHANGELOG.

## Measurement

Before and after on the e2e project (`docs/testing/e2e-checklist.md`): tokens per task, fix rounds, raises (effort and model), timeouts, gate failures at `task finish`. Ship only if cost falls and fix rounds and finish-gate failures do not rise.

## Existing projects (owner decision)

`init` writes the whole config, so existing projects have every routing entry spelled out without `effort` and `askOwnerAfterFixRounds: 3`. When a config is loaded:
- a routing entry that equals the old default for its risk exactly (same agent and model as 0.11.0's defaults) gets that risk's new default effort;
- `askOwnerAfterFixRounds: 3` (the old default) is read as 4, but only in a config that names no `effort` anywhere, i.e. one written by 0.11.0. Once a config names an effort, 3 is the owner's choice and is kept (ruling made during implementation, so an owner can still choose 3).

Values the owner changed stay as written. An entry that names its own `effort` is never touched. The deep merge must not add `effort` to an entry that differs from the old default. The CHANGELOG states the rule and how to opt out: write your own values. The same rule applies to `~/.darkforge/defaults.json`.

## Measurement and shipping (owner decision)

Claude runs both e2e runs, a baseline on 0.11.0 and then this branch, and reports the numbers to the owner before the merge. Each of the three changes can be dropped on its own: a change whose numbers get worse (cost up, or fix rounds or finish-gate failures up) is reverted, and the rest ship.

## Calls made after the builder check (author's, open to owner correction)

- **Model raise keeps the raised effort.** The task already proved hard at the lower effort.
- **Effort unset or already `max`:** round 3 raises the model; round 4 is a plain fix round, followed by the specialist switch as today.
- **Specialist switch** keeps the current effort. **Escalated security review** uses `routing.high.reviewer.effort`.
- **Interactive mode:** `SendMessage` cannot change effort, so an effort raise dispatches a fresh implementer (same agent and model, the package path, the branch and the open defects only), as a model raise does today. `task begin` writes the effort to state, and the `progress.md` row records model and effort. Ledger rows show effort in `df run` only; interactive rows come from transcripts that carry no effort.
- **The model-guard hook does not require effort.** A call without it runs at the model default, which is harmless.
- **Ledger effort lives in its own field**, so the price lookup by model is unchanged.

## Left to the builder

Names of helpers and state fields, test layout, the exact wording of prompt lines, how `df gate` prints its one-line result, and where the effort ladder lives in code (a helper next to `raiseTier` is the natural place).
