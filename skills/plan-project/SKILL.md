---
name: plan-project
description: Plan a whole darkforge project once - a detailed interview, then spec, roadmap and prototype or walkthrough, ending in one owner approval. Use when the owner wants to plan a whole project, or to change the approved spec.
user-invocable: true
---

# Plan a project

`df <args>` means `node "${CLAUDE_PLUGIN_ROOT}/scripts/darkforge.mjs" <args>`. Talk to the owner in `project.ownerLanguage` from `.darkforge/config.json`; write files in English. You plan; you do not write product code.

## 1. Context
Read `memory-bank/activeContext.md`, `memory-bank/progress.md`, the constraints file (`constraintsPath`), the names of `docs/plans/phase-*.md`, and `docs/spec.md` and `docs/roadmap.md` if they exist. With an approved spec (`df project status`), ask only about what the owner wants to change. A `docs/spec.md` whose requirements table has no `Auto checks` column is the project's own file: ask the owner whether to convert it or move it before you touch it (the same for its `docs/roadmap.md`).

## 2. Branch
`df task start P0 plan`. When it prints `continued on task/P0-plan`, an interview was left unfinished: go on from what the spec already holds. If `git status --porcelain -- docs/superpowers` prints a line: `git stash push -u -- docs/superpowers` first, `git stash pop` after.

## 3. Interview
Load the `grill` skill in project mode. Its answers go into `docs/spec.md`: copy `${CLAUDE_PLUGIN_ROOT}/templates/spec.md` there if it is missing, and leave no `<placeholder>` behind. Requirement ids are never reused or renumbered.

## 4. Roadmap
Copy `${CLAUDE_PLUGIN_ROOT}/templates/roadmap.md` to `docs/roadmap.md` if it is missing. One `## Phase N: <name>` section per phase, with every field of the template:
- A new roadmap lists only phases still to do, numbered after the highest existing phase plan. On a re-run every section stays, built ones included; new work gets a new phase. A phase number is never reused.
- Scope: every requirement is in exactly one phase, or under `## Out of scope` in the spec.
- Depends: exact phase numbers or `none`. Blocked by: `Q-NN` or `none`.
- Estimate: tokens as the ledger counts them (input, output, cache writes and cache reads; cache reads are usually most of them), from the task count and risk; say it is a guess.
- Aim for at most about 8 tasks per phase.

## 5. Prototype
Screens: load the `prototype` skill in `ui` mode, with the brief at `docs/prototypes/project/README.md`. No screens: write `## Walkthrough` in the spec, as that skill says.

## 6. Unknowns
For each unknown from the interview that decides the shape of the roadmap, offer a spike (`prototype` skill, `spike` mode), then update spec and roadmap from its findings. An unknown not spiked becomes a `Q-NN` in Blocked by, or a risk note, on the phases it touches. Never guess.

## 7. Check
`df memory lint` must print `memory: ok` apart from the `P0` row of step 9 (rule 4). Fix what it names.

## 8. Approval
Show the owner a summary: phases in order, number of requirements, open questions, the decision rights, the files to open. Ask for approval with `AskUserQuestion`. On no, change what the owner names, repeat step 7 and ask again. Never go on without a yes.

## 9. Record and merge
- `memory-bank/decisions.md`: one line per new decision. `memory-bank/progress.md`: add a row `| P0 | task/P0-plan | orchestrator | - | done | - |` (a new row on every re-run). `memory-bank/activeContext.md`: `## Where we are` = project planned; `## Next` = the first phase; keep open `Q-NN` rows.
- Stage only `git add docs/spec.md docs/roadmap.md docs/prototypes docs/spikes` (those that exist; plus `docs/superpowers/` if step 2 stashed it, and the constraints file if it changed); never `git add -A` or `.`. Commit `docs: project plan`.
- `df task finish P0 --title "Project plan"`. If it stops, fix what it names and re-run. If the pull request is still waiting to merge, wait, then switch to the base branch and pull.
- `df project approve`, on the base branch: it records the approval, copies the decision rights into the config and merges both. Never write `.darkforge/approval.json` yourself.

## 10. Tell the owner
Briefly: what was approved, the open questions and the phases they block, and the next step: `df run --all` in a terminal runs every phase unattended (plan, tasks, review, verification); or `/darkforge:plan-phase` for the first phase, to go phase by phase.
