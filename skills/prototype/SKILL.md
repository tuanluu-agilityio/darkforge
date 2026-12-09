---
name: prototype
description: Use from plan-phase or plan-project to run an optional UI prototype (ui mode, before the phase plan) or a technical spike (spike mode, before task packages). Throwaway work that settles an unknown before it is frozen into the plan or a package.
user-invocable: false
---

# Prototype and spike

Talk to the owner in `project.ownerLanguage` from `.darkforge/config.json`; files stay in English. Nothing starts without the owner's yes through `AskUserQuestion`: one line on why, the agent and model, and (spike) the `## Access` line. Work happens on the plan branch `task/P<N>-plan`; only documents are committed there.

## ui mode
From `plan-project` (branch `task/P0-plan`): the brief is `docs/prototypes/project/README.md` (use this path below too), its `R#` are the requirement ids of `docs/spec.md`, not renumbered, and it covers the flows of every roadmap phase. A project with no screens gets no HTML and no agent: the caller writes `## Walkthrough` in `docs/spec.md` (per flow, sample commands or API calls with the expected output, failures included; written, not executed).
1. Brief: write `docs/prototypes/phase-N/README.md` with `## Requirements to show` (numbered `R1`, `R2`, ... from the `grill` summary, each naming its flow or screen), `## Sample data` (invented, never real user data), `## Out of scope`, and `## Skills` only if the project has a design-system or UI skill the prototype must use.
2. Dispatch `darkforge:prototyper`, model `routing.low.implementer.model`, no isolation (it writes into this checkout): `UI mode. Brief: docs/prototypes/phase-N/README.md.` Keep its agent id.
3. Coverage check before the owner sees it (its report has an `R# -> file / screen` table, `Not shown` and `Assumptions`): every R# is in the table, and `Not shown` is empty or has a reason the owner must hear. Otherwise send only the gaps to the same agent with `SendMessage`; this does not count as an owner round.
4. Owner review: tell the owner which files to open. Ask them to confirm or change each assumption by number (`A1`, `A2`, ...) and for other feedback; relay changes with `SendMessage`. After 3 owner rounds without approval, ask: accept as is, continue, or drop.
5. Accepted: add `## Decisions` to the README (one line per confirmed assumption and per owner decision; have the agent remove the assumption labels) and one line each to `memory-bank/decisions.md`. Dropped: delete the folder; one line in `decisions.md` saying why.

## spike mode
One spike per unknown from `grill` plan or project mode.
1. Question first: write `docs/spikes/P<N>-<slug>.md` with `## Question` (one question answered by yes/no or a value), `## Why` (which tasks, and which interface, limit or acceptance depend on it), `## Access` (network and package installs inside the worktree are allowed; real credentials, real user data, paid or metered services and writes to shared systems only when the owner names them in their yes), `## Stop rule` (what counts as answered; at most 3 approaches, then report what was learned).
2. Dispatch `darkforge:prototyper` with `isolation: "worktree"`, model `routing.<risk>.implementer.model` for the highest risk among the tasks it informs. The worktree holds only committed files, so the prompt is `Spike mode.` followed by the full text of the spike file. If worktree isolation is unavailable, tell it to work in a fresh temporary directory outside the repository.
3. Write its report under `## Findings`: answer, evidence (real command output, trimmed), recommended interface, limits or values, key snippets (at most 30 lines), risks. Spike code is never merged or copied into the repository.
4. Clean up at once, if the result names one: `git worktree remove --force <path>` and `git branch -D <branch>`, or delete the temporary directory it reports. Then `git worktree list` no longer shows it, and `git status` shows only planning docs and `memory-bank/` changes.
5. Inconclusive: never guess. Record a `Q-NN` under `## Waiting on owner` in `memory-bank/activeContext.md`, task ids in its Blocks cell, or raise the dependent tasks' risk, or (owner's choice) move the question to a separate discovery phase of spike tasks.
6. Update the phase plan (interfaces, risk, acceptance), or from `plan-project` the spec and roadmap, from the findings and add one line per decision to `memory-bank/decisions.md`.

## Backstop
`df task finish P<N>` refuses a plan branch that changes anything outside `docs/`, `memory-bank/` and the constraints file. If it does, remove the stray files; never move code into `docs/` to pass.
