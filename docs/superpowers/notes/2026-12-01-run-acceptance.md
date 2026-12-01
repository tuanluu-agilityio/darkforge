# Acceptance: unattended run on a sample project

Date 2026-12-01, Windows 11, Claude Code 2.1.333, darkforge branch `feat/run-engine` loaded with `run.pluginDir`. Sample project `sum-demo`: Node gate (`node --test && echo ALL CHECKS PASSED`), no remote, phase 1 with 001 "Add sum" and 002 "Check input" (depends on 001; its package leaves the error wording open and tells the builder to ask when the repo has no convention). Packages route builder/haiku and reviewer/sonnet.

## What ran

| Run | Started by | Budget | Result |
|---|---|---|---|
| 1 | dashboard `POST api/run-phase` (page origin) | 400k | 001 implemented, reviewed, gated and merged. 002 implemented; the builder reported `QUESTION:`. Stopped `budget reached` (625k counted) before the decision. |
| 2 | `darkforge run --budget 500000` | 500k | Resumed 002 at implement (the bug fixed in `fac2f83`; it now resumes at the decision). Decision session answered `NEEDS OWNER` (no wording convention in the repo). 002 parked as `wip`, `Q-01` committed on main, stopped `nothing runnable`. |
| - | dashboard `POST api/answer` (no run active) | - | `Q-01` answered; `docs: owner answer to Q-01` committed on main. |
| 3 | `darkforge run --budget 600000` | 600k | Resumed the parked branch, merged main into it cleanly, implemented with the answer (commit names D-001), approved, merged. Stopped `phase done`; `## Next` = `phase-review P1`. |

## Evidence

- Git: `Merge task/001-add-sum`, `docs: Q-01 waiting on owner (task 002)`, `docs: owner answer to Q-01`, `Merge branch 'main' into task/002-check-input`, `feat: name the bad argument in sum TypeError (D-001)`, `Merge task/002-check-input`. `node --test` in the sample: 4 pass, 0 fail. `src/sum.js` uses the owner's wording.
- Ledger: every session recorded as `kind: "run"` with the right phase and agent (`implement/builder`, `review/reviewer`, `orchestrator/decider`) and the run id.
- Event logs (`.darkforge/runs/*.jsonl`): tool name and target only; no file contents (`export function sum` never appears); quota events carried 5-hour 0.38–0.39 and 7-day 0.50 utilisation.
- `init.plugins` in run sessions: darkforge plus Claude Code's built-in `cc-plugin-*` plugins; the user's own plugins (superpowers, tokeneconomizer, ...) were off.
- Summaries written per run with result, evidence (gate marker, tests), models, tokens, skipped tasks and reason.

## Findings (fixed on the branch)

- Long file paths were redacted as tokens in the event log (`C:[redacted]`): fixed in `c426b67` (paths stay readable).
- A run stopped between the builder's question and the decision re-ran the implementation on resume (171k tokens wasted): fixed in `fac2f83` (resumes at the decision with the saved question).
- `## Next` on main still named a task that had just been set aside: fixed in `fac2f83`.

## Findings (open)

- Token counts are dominated by cache reads (about 90% of each session: 220–330k recorded per builder session on a two-file task). The budget counts recorded tokens, so a 400k budget ends after about two sessions, and it is checked between sessions, so one session can overshoot it. A budget in weighted tokens or estimated cost would match quota use better (0.8.0 cost work).
- The built-in `cc-plugin-*` plugins still load in run sessions (they are not in `enabledPlugins`).

## Not verified here (pending)

- The dashboard page in a browser (controls and live view were exercised through the same HTTP API and the collected data, not by clicking).
- The Windows desktop notification (called; not observed).
- Live paths not triggered by this sample: `DECIDED` (automatic decision), fix rounds and escalation, owner rejection and follow-up package, PR flow and push permission, macOS/Linux process-group kill.
