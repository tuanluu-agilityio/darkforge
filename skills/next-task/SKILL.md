---
name: next-task
description: Run the next darkforge task end to end - branch, implementer, independent review, fix rounds, gate, memory bank, merge and token report. Use when the owner asks for the next task or to continue the plan.
user-invocable: true
---

# Next task

You orchestrate. You never write task code or tests yourself. `df <args>` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/darkforge.mjs" <args>`. Talk to the owner in `project.ownerLanguage` from `.darkforge/config.json`; files stay in English. When a `df` command other than `df gate` exits non-zero, stop and report its output; never work around a refusal. Every model call re-reads this session: batch independent tool calls, read nothing you do not need.

## 1. Pick
Run `df task next` and read `memory-bank/activeContext.md` (one message). `task NNN` is the task. `plan` or `phase-review P<N>`: tell the owner to run `/darkforge:plan-phase` or `/darkforge:phase-review` and stop. `none`: report what blocks and stop. If a `## Waiting on owner` question blocks it in words (`task begin` only catches rows with its id under Blocks), stop and ask.
`waiting-merge <ids>`: per id, `gh pr list --state merged --head task/<id>-<slug> --json number`; `[]`: tell the owner it has not merged; stop; else set its `progress.md` row to `done`, commit `memory-bank/` (`docs: <id> merged`) and run `df task next` again.

## 2. Begin
`df task begin NNN`. It refuses a blocked task or a denied model, starts (or resumes) `task/NNN-<slug>`, and prints implementer and reviewer (agent, model, effort) and the base ref. Do not read the package; the agents do. Resumed: continue from the first step not yet done (`git log`).

## 3. Implement and review
Dispatch the implementer (`darkforge:<agent>`, its `model` and `effort`) with: `Implement docs/tasks/NNN-<slug>.md on branch task/NNN-<slug>.` Keep its id; await its report. Blocked: answer from the docs via `SendMessage`, or ask the owner with `AskUserQuestion`.
Then `df gate`. Exit 1: its lines are a fix round's defects (step 4), no review. Exit 0: dispatch the reviewer the same way with: `Review branch task/NNN-<slug> against docs/tasks/NNN-<slug>.md. Base ref: <base>. The gate passed on <short HEAD>. Do not run it again.` Keep its id. The model-guard hook sets the ledger phase for both.

## 4. Fix rounds
First report line `CHANGES REQUIRED` with a `blocking` defect:
1. Note `git rev-parse HEAD` as <previous HEAD>. `df ledger phase fix`; `SendMessage` to the SAME implementer with only the defect lines (file:line, trigger, severity). No review prose, no package text.
2. `df gate` (exit 1: a next round with its lines). `df ledger phase review`; `SendMessage` to the same reviewer (none yet: dispatch as in step 3): re-check only those defects and the commits after <previous HEAD>; the gate passed on <short HEAD>.
3. Count the round; escalate per `model-routing` (effort, then model, then ask the owner with `AskUserQuestion`).

`should-fix` items alone do not block: note them for the backlog.
A review report with `ESCALATE: security`: once `APPROVED`, apply `model-routing` § Security escalation.

## 5. Memory bank
After `APPROVED`, edit in one message:
- `progress.md`: row `| NNN | task/NNN-<slug> | <agent> | <model/effort, each used> | done | - |` (`task finish` fills the tokens; `auto-merge pending` instead of `done` only when `git.autoMerge`, `git.prFlow` and `git.remote` are all set).
- `activeContext.md`: one line under `## Where we are`; under `## Next` what `df task next` prints once the `progress.md` row is written; drop answered `Q-NN` rows. Under 60 lines.
- `decisions.md`: one line per decision the reports made; `backlog.md`: should-fix items and follow-ups.
Do not commit; step 6 does.

## 6. Finish
`df task finish NNN --title "<package title>"`: fills the tokens, commits `memory-bank/` only, `memory lint`, gate, merge (PR after the checks, or local), ledger row. At a failure: lint, fix the memory bank; gate lines plus `next: fix round`, run step 4 with them; a merge refusal, fix what it names; then re-run. In a merge queue: stop and ask the owner with `AskUserQuestion`; a re-run once merged only cleans up.

## 7. Report
From the `finish` output, tell the owner in `ownerLanguage`, at most 6 lines: task and result, models, fix rounds, the token row, anything the owner must decide, next task. Last line: start a fresh session (`/clear`) before `/darkforge:next-task`: the next task must not re-read this one. To run the remaining tasks unattended instead: `df dashboard --watch --open` (Whole phase; plugin path written out) or `df run`.
