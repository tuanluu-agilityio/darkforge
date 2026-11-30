# darkforge: optional UI prototype and technical spike in plan-phase

Date: 2026-11-30 · Status: approved by owner 2026-11-30

## 1. Why

darkforge has no way to try something before committing it to a task package. Every task follows the same path: package → test-first build → review → gate → merge. Two kinds of unknown slip through:

- **What to build** (screens, flows): the owner sees the result only after tasks merge, so a wrong screen costs a re-plan and rework of merged code.
- **Whether and how it can be built** (an external API, performance, a library, a platform behaviour): the planner guesses an interface or a limit, the builder discovers it is wrong mid-task, reports Blocked, and the package (and often its siblings) must be rewritten.

The owner asked whether a prototype could sit between the task package and the test-first build. Review found that this is the most expensive place for it (§4). The owner agreed on 2026-11-30 to the alternative below: resolve each unknown **before the point where it is frozen into a contract**.

## 2. Goals, non-goals, anti-goals

Goals
- `plan-phase` can run an optional **UI prototype** after requirements are clarified and before the phase plan is written. The owner sees and approves it; its decisions feed the plan's Goal and Acceptance.
- `plan-phase` can run an optional **technical spike** per unknown found by `grill` plan mode, before task packages are written. Its findings feed Interfaces, Requirements and Tests of the packages.
- Prototype and spike code never reaches the base branch as product code. Only documents do.
- `next-task`, the builder, the reviewer and the gate keep working as they do today. Every product line is still written test-first from a package.

Non-goals
- A prototype step inside `next-task` or inside a task package.
- A new ledger phase or dashboard column. Prototype and spike tokens are recorded under the plan task (`P<N>`), as other planning tokens are.
- Hosting prototypes outside the repo (web pages, artifacts). A prototype is files under `docs/prototypes/`.
- A "tracer bullet" mechanism. An early, kept, working slice is an ordinary task 001 built test-first.

Anti-goals
- Prototype or spike code merged into the product, or copied into it without the package's tests.
- A package that says "make it like the prototype" instead of exact requirements.
- Test-first weakened for any task.
- A spike that runs without the owner agreeing to its cost, or that never ends.

## 3. Constraints

- Skills are Markdown; mechanics are Node scripts (Node >= 18, no dependencies, `node --test`, Windows/macOS/Linux).
- Skill files: at most 4600 bytes each, must mention `ownerLanguage`, no forbidden words (`test/skills.test.mjs`). `plan-phase` is 3085 bytes today, so the new steps cannot all live in it.
- Agent files: at most 2560 bytes each (`test/agents.test.mjs`).
- `grill` asks one question at a time and records answers in `memory-bank/decisions.md` and open questions as `Q-NN`.
- Planning runs on branch `task/P<N>-plan` and is merged by `df task finish P<N>` (same `mergeTask` as tasks).
- The model-guard hook denies darkforge dispatches without an explicit model or with a banned or below-floor model, and sets the ledger phase from `PHASE_OF` in `scripts/lib/guard.mjs`.

## 4. Approaches

Where the step sits:
- A. Between task package and build (package → prototype → test-first). Rejected: the package is already a contract (exact interfaces and tests), and `plan-phase` writes all packages of a phase at once, so a prototype that disagrees forces rewriting the package, its siblings and often the plan. It also breaks builder rules (listed files only, test-first), gives the reviewer nothing to check against, puts an owner-approval wait inside the autonomous task loop, and invites prototype code into the product.
- **B. Inside `plan-phase`, before the contract that would freeze the unknown (chosen).** UI prototype before the phase plan (it decides Goal and Acceptance); spike after `grill` plan mode and before packages (it decides Interfaces and Requirements). `next-task` is unchanged.
- C. A separate discovery phase of spike-only tasks. Kept only for a spike too large for one planning session (§5.3); too heavy as the default.

Who builds the prototype:
- **A. A new agent `prototyper` (chosen).** Its rules say throwaway, no tests, no gate, write only where told. The builder's test-first rules stay without exceptions.
- B. Reuse `builder` with an exception for prototypes. Rejected: it muddies the one rule that must never bend.

Where the instructions live:
- **A. A new model-only skill `prototype` with two modes, `ui` and `spike`, loaded by `plan-phase` only when needed (chosen).** Keeps `plan-phase` within budget and costs nothing in phases without unknowns.
- B. Everything in `plan-phase`. Rejected: exceeds the size budget and every planning session would read it.

The owner picked placement B on 2026-11-30. The agent and skill choices are Claude's calls, made for the reasons above.

## 5. Design

### 5.1 Flow

```
plan-phase
  1  context            2  branch task/P<N>-plan
  2a grill requirements (summary now says: UI prototype recommended yes/no, why)
  2b [optional] prototype ui    -> owner approves -> docs/prototypes/phase-N/, decisions.md
  3  phase plan                 (Acceptance may cite approved screens)
  4  grill plan mode            (new check 6: unknowns -> spike candidates)
  4b [optional] prototype spike -> docs/spikes/P<N>-<slug>.md, plan updated
  5  task packages              (Read first may cite prototype README / spike findings)
  6  record and merge           (stages docs/prototypes, docs/spikes too; finish refuses non-doc files)
next-task: unchanged
```

Each optional step starts only after the owner says yes through `AskUserQuestion`, with one line on why it is recommended and what it will cost (agent and model).

### 5.2 UI prototype (`prototype` skill, mode `ui`)

- Trigger: `grill` requirements summary says the phase changes or adds screens the owner has not seen, and there is no approved design for them (no `docs/prototypes/phase-N/` and nothing the owner points to).
- With a superpowers plan as input, `grill` requirements mode does not run and the plan's acceptance is already approved (superpowers brainstorming has its own mockups and spikes). The UI prototype is then not offered; the owner can still ask for it, and if it contradicts the superpowers plan, the owner decides which changes before step 3. (Claude's call.)
- Brief: the orchestrator writes `docs/prototypes/phase-N/README.md` first. Sections:
  - `## Requirements to show`: numbered `R1`, `R2`, … taken from the `grill` requirements summary, each naming the flow or screen that must show it. This list, not a design skill, is what keeps the prototype on the owner's requirements.
  - `## Sample data`: invented, never real user data.
  - `## Out of scope`.
  - `## Skills` (optional): skills the prototyper must load, e.g. the project's design-system skill.
- Build: dispatch `darkforge:prototyper` with the README path, model `routing.low.implementer.model`. It writes static HTML/CSS/JS under `docs/prototypes/phase-N/` only: no dependencies, no network, no build step, opens from the file system. The product stack does not matter. Every flow can be clicked through, and each screen shows its empty, loading and error states where they exist.
- Skills, in order (Claude's call, same pattern as the builder's optional test-driven-development skill; darkforge never requires a skill the user may not have):
  1. skills named under `## Skills`: required; if one is missing, the agent stops and reports it;
  2. otherwise a general UI or design skill available in the session (and a charting skill when a screen has charts), loaded if present;
  3. otherwise the minimum rules above.
  The report names the skills used.
- Agent report, mapped to the brief:
  - a table `R# → file / screen`;
  - `Not shown`: each R# not shown, with the reason;
  - `Assumptions`: each point the brief left open that the agent decided, numbered `A1`, `A2`, …; each assumption is also marked on the screen with a small visible "assumption A<n>" label.
- Coverage check (orchestrator, before the owner sees it): every R# appears in the table and `Not shown` is empty or has a reason the owner must hear. Otherwise send the gaps back to the same agent with `SendMessage`; this does not count as an owner review round.
- Review loop: the owner opens the files. The orchestrator asks the owner to confirm or change each assumption by number (not "is it OK?"), plus any other feedback, and relays changes to the same agent with `SendMessage`. After 3 owner rounds without approval, ask the owner whether to accept as is, continue, or drop the prototype.
- Accepted: the README gains `## Decisions` (one line per confirmed assumption and per decision the owner made while reviewing), and each line also goes to `memory-bank/decisions.md`. Assumption labels are removed or turned into decisions. Dropped: delete the folder; nothing is recorded except a decisions line saying it was dropped and why.
- The files are committed on the plan branch as documentation.

### 5.3 Technical spike (`prototype` skill, mode `spike`)

- Trigger: `grill` plan mode check 6 (§5.4) lists an unknown. One spike per unknown.
- Question first: the orchestrator writes `docs/spikes/P<N>-<slug>.md` with `## Question` (one question that has a yes/no or a value as answer), `## Why` (which tasks and which interface, limit or acceptance depend on it), `## Access` (what outside the worktree the spike needs: network, package installs, an account or service), `## Stop rule` (what counts as answered; at most 3 approaches tried, then report what was learned).
- Access (Claude's call, safe default): network and package installs inside the worktree are allowed. Real credentials, real user data, paid or metered services and anything that writes to a shared system are allowed only when the owner names them in their yes to the spike; the `AskUserQuestion` shows the `## Access` line. Without that, the agent uses public or local stand-ins and says so in its report.
- Run: dispatch `darkforge:prototyper` with the spike file path, model `routing.<risk>.implementer.model` where risk is the highest risk among the tasks it informs, and `isolation: "worktree"`, so all spike code lives in a throwaway worktree. If worktree isolation is unavailable, the agent works in a fresh temporary directory outside the repository.
- Report (from the agent): answer; evidence (commands run and their real output); the interface, limits or values it recommends; at most ~30 lines of key snippets; risks found. The orchestrator writes it under `## Findings` in the spike file. The spike code is never merged or copied into the repo.
- Cleanup (Claude's call): right after Findings are written, the orchestrator removes the spike worktree and its branch (`git worktree remove --force <path>`, `git branch -D <branch>`), or the temporary directory in the fallback. Findings are the evidence; the code is not kept. This keeps the main tree clean, so `gate` and `task finish` need no exclusion; the clean-tree check is not weakened.
- Inconclusive: record a `Q-NN` for the owner, or raise the dependent tasks' risk, or (owner's choice) move the question to a separate discovery phase made of spike tasks (approach C). Never guess the interface.
- After findings: update the phase plan (interfaces, risk, acceptance) before step 5.

### 5.4 `grill` changes

- Requirements mode, item 6: UI. Does the outcome add or change screens the owner has not seen? The summary ends with `UI prototype recommended: yes/no` and one reason.
- Plan mode, check 6: Unknowns. An interface, limit, format or acceptance that depends on behaviour nobody has verified (external API, performance, library, platform) and that the repo cannot answer. Each becomes a spike candidate with its question. Not a guess, not a default.

### 5.5 `prototyper` agent (new)

`agents/prototyper.md`, default model sonnet, all tools. Rules:
- Throwaway work: no tests, no gate, no commits to product code; never create, switch, merge or push branches; never dispatch subagents.
- UI mode: write only under the `docs/prototypes/phase-N/` folder named in the dispatch. Static files, invented data, no network. Load skills in the order of §5.2. Cover every `R#`; never decide an open point silently: record it as an assumption and label it on screen. Report the `R# → screen` table, `Not shown`, `Assumptions` and skills used.
- Spike mode: work only in the worktree or temporary directory; use only the access the spike file's `## Access` allows; answer the question and stop by its stop rule; report real command output, never claimed results.
- Report short: what was built or found, files written, open points.
- `scripts/lib/guard.mjs` `PHASE_OF` maps `prototyper` to `implement`, so its tokens land in the plan task's implement column.

### 5.6 Packages and review

- `task-package-writing`: "Read first" may cite `docs/prototypes/phase-N/README.md § Decisions` or `docs/spikes/P<N>-<slug>.md § Findings`. A prototype is a visual reference: the package still states exact requirements and tests, never "match the prototype". No code is copied from a prototype or spike; the implementer rebuilds it test-first.
- `reviewer` and `security-reviewer`: one added check: product code must not import, ship or copy files from `docs/prototypes/` or spike snippets without the package's tests covering them.

### 5.7 Mechanical guard

`df task finish` on a planning branch (`task/<id>-plan`) refuses to merge when the branch changes any path outside `docs/`, `memory-bank/` and the configured `constraintsPath` against the base, naming the paths. This stops prototype or spike code from reaching the base through the plan. Task branches and phase-review branches are not affected.

### 5.8 Docs and release

- `docs/user-guide.md`: a short section on when to use a prototype or a spike and what each produces.
- `CHANGELOG.md` `[Unreleased]`: the new skill, agent, grill checks and the plan-branch guard. Release as 0.6.0.
- Tests: skill list (9 skills), agent list (7 agents), `PHASE_OF` for `prototyper`, the plan-branch guard (refuses a non-doc path, allows `docs/` and `memory-bank/`, ignores non-plan branches), size budgets.

## 6. Left to the builder

- Exact wording of the skill and agent files within their size budgets.
- How the plan-branch guard lists changed paths (`git diff --name-only <base>...HEAD`) and its error text.
- Whether `plan-phase` step numbering becomes 2a/2b/4b or is renumbered.
