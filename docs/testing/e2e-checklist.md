# End-to-end checklist (manual, before each release)

CI runs only the `node:test` suites. Before each release, run this once on Windows and once on Linux or macOS, in a live Claude Code session, and record the results below. Do not edit plugin files during the run; any needed edit is a defect.

## Setup

1. Create an empty fixture repository with one source file and a test command that passes (any stack). Optional: a GitHub remote with branch protection on `main` and one required check.
2. Install the plugin from the branch or tag under test.
3. Note: date, OS, Node version (`node --version`), Claude Code version (`claude --version`), plugin commit.

## Run A: without superpowers

Disable or uninstall superpowers first.

- [ ] `/darkforge:init`: questions come one at a time with reasons; "not decided yet" becomes a `Q-NN`; `.darkforge/config.json`, `memory-bank/`, constraints file, `CLAUDE.md` block written; gate prints the marker. Put one model in `models.banned`. Commit and push the init files to the base branch, as the skill asks; `.darkforge/ledger.jsonl` is in `.gitignore`.
- [ ] Session restart shows the three-line brief.
- [ ] `/darkforge:plan-phase` for a tiny phase with two tasks (one `low`, one `medium` risk): phase plan and two packages written, plan merged.
- [ ] `/darkforge:next-task` (first task): branch created, implementer and a different reviewer dispatched with explicit models, gate passes, memory bank updated, merged; report shows ledger numbers.
- [ ] `/darkforge:next-task` (second task): same; if a fix round happens, it goes to the same implementer via `SendMessage` with only the defect list.
- [ ] Manually ask for a subagent with the banned model: denied with an actionable reason.
- [ ] `/darkforge:phase-review`: security-reviewer dispatched with an explicit model (`routing.high.reviewer.model`), checklist ticked with evidence, review merged.
- [ ] `/darkforge:status`: brief, read-only, numbers match `ledger report`.
- [ ] A second repository without `.darkforge/`: no brief, no hook output, normal agent calls work.

## Run A2: whole-project planning

In the repository of run A, or a fresh one after `/darkforge:init`:

- [ ] `/darkforge:plan-project`: one question at a time; answers appear in `docs/spec.md` during the interview; every requirement ends with an automated check.
- [ ] `docs/roadmap.md` numbers its phases after the highest existing phase plan; a prototype or a `## Walkthrough` exists.
- [ ] `darkforge memory lint` prints `memory: ok`; with a requirement removed from its phase's Scope it names the requirement (rule 7). Put it back.
- [ ] After your yes, `task/P0-plan` and `task/P0A-approve` are merged; `.darkforge/config.json` holds the decision rights you gave.
- [ ] `darkforge project status` prints `approval: valid (A1, ...)`; after an edit to `docs/spec.md` it prints `approval: changed (docs/spec.md)`. Undo the edit.

## Run C: whole-project run

A small project, planned and approved as in run A2: two phases, one requirement whose choice is on the `Never decide alone` list and left open, `run.sessionMaxUsd` 8. It costs tokens.

- [ ] `darkforge run --all --budget 3000000` from a terminal: the chief's phase start, the manager, the plan checker and the tasks of phase 1 run; `task/P1-plan` is merged; no `task/RM<nn>-roadmap` branch is left unless the roadmap changed.
- [ ] The open choice ends with `waiting on owner: Q-NN`, the question blocks its phase or task (Blocks cell), and `docs/spec.md` is unchanged.
- [ ] Answer in the dashboard's "Waiting on you" card, then `darkforge run --all` again: the step continues with the answer, and the run ends with `project done`.
- [ ] Each phase has a `done` review row, `docs/testing/phase-N-acceptance.md`, a `## After phase N` handoff in `memory-bank/systemPatterns.md` and `memory-bank/archive/phase-N.md`; phase 2's evidence also holds phase 1's checks; `darkforge memory lint` prints `memory: ok`.
- [ ] The run summary has a section per phase with the manual checks "for you to check".
- [ ] Record the time, the tokens per role (`darkforge ledger report`) and every deviation in the spec's live findings.

## Run D: dashboard

On the demo project (`node scripts/dev/readme-shots.mjs --serve` prints its live URL) and, where it says so, on the project of run C. Look at every tab at a window width of 1440px and below 1100px (stacked): no overlap, no clipped label, amber only on what needs the owner or is near a limit.

- [ ] Live run: during `darkforge run` (run C, or a phase of run A) the Overview's ring draws a beam for each new handoff (implementer to gate, gate to reviewer, reviewer back with findings); old beams are not replayed after a reload or after the tab was hidden; Activity and the Sessions tab gain lines within about a second; a typed answer, an open task detail and a selected session survive the updates.
- [ ] Approvals: answer a `Q-NN` and approve or reject a `D-NN` with a note on the Approvals tab; each shows the server's reply; the answer lands in `memory-bank/decisions.md`, and an approved decision leaves "Waiting on you".
- [ ] Whole project: with an approved spec, **▶▶▶ Project** is shown in the top bar and the Project tab; pressing it starts `darkforge run --all` with the gear's budget and allow-push. After an edit to `docs/spec.md` the button is hidden and the Project tab says the spec changed since approval; with a run going it is hidden too.
- [ ] Static snapshot: `dashboard --open` (no `--watch`) shows the same six tabs with no controls, no motion and no network request (browser devtools), and "READ-ONLY SNAPSHOT" in the footer.

## Run B: with superpowers

Install superpowers; write a two-task plan with its planning skill into `docs/superpowers/plans/` and leave it uncommitted.

- [ ] `/darkforge:plan-phase` uses that plan as input instead of the requirements interview; it stashes the uncommitted plan file around `task start`, and the plan file is committed on `task/P<N>-plan` and reaches the base branch with the merge.
- [ ] `/darkforge:next-task` ×2 and `/darkforge:phase-review` as in run A.

## Results

| Date | OS | Node | Claude Code | Plugin commit | Run | Result | Notes |
|---|---|---|---|---|---|---|---|
| 2026-11-25 | Windows 11 | 24.20.0 | 2.1.332 | 5a5efbd | A | pass, all 9 items | Run headless: `claude -p --plugin-dir <clone>`, owner answers given with `--resume`; superpowers installed but `superpowers: "off"`; local merge, no remote; `core.autocrlf=true`. Found: merged task branches kept after local merges (fixed after the run); init applied before the owner OK'd the summary (skill wording fixed); this checklist named the wrong phase-review agent (fixed). |
| 2026-11-26 | Windows 11 | 24.20.0 | 2.1.332 | 3c6b87e | A (next-task only) | pass, next-task ×2 | 0.2.0 re-measure: same fixture reset to the plan-phase merge, same packages, models and tool permissions as the run above; `task begin` / `task finish`. See "0.2.0 re-measure" below. |
| | | | | | B | | |

Paste the final `darkforge ledger report` for each run:

```
(ledger report)
```

Run A, 2026-11-25 (after `/darkforge:status`):

```
task       implement  review  fix  orchestrator    total
(no task)          0       0    0       1196857  1196857
P1                 0       0    0       1097297  1097297
001           285025   40454    0       1021700  1347179
002           350729   24512    0        603822   979063
P1R                0  109540    0        507492   617032

claude-opus-5-5    4577162
claude-sonnet-5-5   660266

orchestrator  4427168
subagents      810260
total         5237428
total breakdown: input 244, output 43575, cache write 339000, cache read 4854609
```

The ledger matched Claude Code's own usage for the next-task 001 session (opus cache reads 1,006,021 = orchestrator 982,028 + reviewer 23,993).

### 0.2.0 re-measure (2026-11-26)

`next-task` for tasks 001 and 002 again, each in a fresh session, on a copy of the run-A fixture reset to the commit that merged the phase plan. Plugin at 3c6b87e (`task begin` / `task finish`, ledger phase set by the hook). One run per task; model output varies between runs, so read these as one measurement, not a benchmark.

| Task | Main-session model calls | Orchestrator tokens | Task total tokens | Session cost (list) |
|---|---|---|---|---|
| 001, run A (0.1.1) | 21 | 1,021,700 | 1,347,179 | 0.835 USD |
| 001, 0.2.0 | 8 | 347,040 (−66%) | 637,400 (−53%) | 0.594 USD (−29%) |
| 002, run A (0.1.1) | not counted | 603,822 | 979,063 | 0.608 USD |
| 002, 0.2.0 | 8 | 346,080 (−43%) | 718,855 (−27%) | 0.486 USD (−20%) |

Subagent tokens were about the same (implement 285 k → 250 k and 351 k → 348 k; review 40 k → 40 k and 25 k → 24 k). Costs fall less than tokens because most orchestrator tokens are cache reads, the cheapest kind.
