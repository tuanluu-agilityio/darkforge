# Configuration

Project config lives in `.darkforge/config.json`. Only `schemaVersion` is required; every other field falls back to the default below. Objects merge field by field; arrays and scalars in the file replace the default. Unknown extra fields are kept. A field with the wrong type, or a value outside its allowed list, makes the config invalid (the error names the dotted path, for example `models.requireExplicit`). Hooks then fail open with a warning on stderr; CLI commands fail closed with exit 1.

| Field | Type | Default | Meaning |
|---|---|---|---|
| `schemaVersion` | number | `1` | Must be `1`. Anything else is rejected. |
| `project.name` | string | `""` | Project name used in generated text. |
| `project.ownerLanguage` | string | `"en"` | Language skills use when talking to the owner. |
| `gate.command.windows` | string | `""` | Quality gate command on Windows. |
| `gate.command.unix` | string | `""` | Quality gate command on macOS/Linux. |
| `gate.successMarker` | string | `"ALL CHECKS PASSED"` | A line the gate stdout must contain, matched as a whole line after trimming whitespace, to count as passed. |
| `gate.quiet` | boolean | `true` | Show only a short summary of passing gate output. |
| `constraintsPath` | string | `"docs/plans/constraints.md"` | Project global-constraints file, relative to the project root. |
| `riskAreas` | array | `[]` | Areas of the project that always route to high risk. |
| `routing.<risk>.implementer` / `.reviewer` | `{agent, model, effort}` | see below | Agent, model and effort per risk level (`low`, `medium`, `high`). `effort` is one of `low`, `medium`, `high`, `xhigh`, `max`; left out, the session runs at the model's default. |
| `prices` | object | absent | Per-model USD per million tokens override `{input, output, cacheWrite5m, cacheWrite1h, cacheRead}`. Keys are `<family>-<version>` like `opus-5-5`, or a full model id; see the user guide. Only `<family>-<version>` ids (e.g. `claude-opus-5-5`) can be priced; older ids like `claude-3-5-sonnet-…` cannot. |
| `models.tiers` | array of string | `["haiku","sonnet","opus","fable"]` | Model order, lowest to highest. |
| `models.banned` | array of string | `[]` | Models subagents must never use. |
| `models.requireExplicit` | `"darkforge"` \| `"all"` \| `"off"` | `"darkforge"` | Which Agent calls must pass an explicit `model`: darkforge agents only, all agents, or none. |
| `models.floors` | object (agent -> model) | `{"specialist":"sonnet","security-reviewer":"sonnet"}` | Minimum model per agent short name. Compared by tier order only: a model or floor not listed in `models.tiers` (or a missing model) is never treated as below the floor. Missing models are caught by `requireExplicit`, banned ones by `models.banned`. |
| `escalation.raiseAfterFixRounds` | number | `2` | Fix rounds before raising the implementer's effort one level; one round later its model tier is raised. |
| `escalation.askOwnerAfterFixRounds` | number | `4` | Fix rounds before asking the owner. |
| `git.baseBranch` | string | `"main"` | Branch tasks merge into. |
| `git.remote` | string or null | `"origin"` | Remote name; `null` means local merges only. |
| `git.prFlow` | boolean | `true` | Merge through pull requests. `false` merges locally; with a remote set, the base branch is pulled (`--ff-only`) before and pushed after the merge. |
| `git.requiredChecks` | array | `[]` | Names of the CI checks you expect. darkforge waits on checks GitHub marks as required (branch protection); if GitHub reports no checks at all and this list is non-empty, the merge is refused. Mark these checks as required in branch protection. |
| `git.mergeMethod` | `"merge"` \| `"squash"` \| `"rebase"` | `"merge"` | How pull requests are merged. |
| `git.autoMerge` | boolean | `false` | Merge automatically when checks pass. |
| `superpowers` | `"auto"` \| `"off"` | `"auto"` | Use the superpowers plugin when installed, or never. |
| `run.projectBudgetTokens` | number | `0` | Token limit for the whole project; `0` = none. Written by `darkforge project approve`. A whole-project run (`darkforge run --all`) counts the tokens in the ledger since the first `--all` start after the approval, across stops and restarts and including plain runs in between, and stops with `project budget reached` when they reach it. Raise it to go on. |
| `run.spikes` | `"ask"` \| `"auto"` | `"ask"` | Written by `darkforge project approve`. Meant to let a whole-project run spike unknowns while it plans a phase (`"auto"`) or ask first (`"ask"`). `"auto"` has no effect yet: an unknown becomes a question, as with `"ask"`. |
| `run.chiefModel` | string | `""` | Model of the chief sessions of a whole-project run; empty = the model of `routing.high.reviewer`. |
| `run.waitOnLimit` | boolean | `true` | Only with `darkforge run --all`: when a session hits the usage limit, the run waits (status `waiting`) and then starts the same session again. It waits until one minute after the known reset time, or, without one, 30 minutes doubling up to 5 hours; a reset more than 8 days ahead is ignored, and the waits for one session stop after 8 days in all. You are notified when a wait starts. The run stops if the checkout changes during the wait. `false`, or a run without `--all`, stops with `usage limit`. See the user guide, "Running a whole project". |
| `run.mergeWaitMinutes` | number | `60` | How long a whole-project run waits for a pull request that merges later (auto-merge, merge queue), looking once a minute, before it stops with `waiting for PR merge`. |
| `run.maxPhaseReviews` | number | `3` | Reviews of one phase that did not pass, counted since the owner was last asked about it, before a whole-project run asks the owner instead of writing more fix tasks. |
| `dashboard.address` | string | `""` | How the dashboard greets you, e.g. `"sir"` gives "Good evening, sir". Empty = a greeting without a name. At most 24 characters, no control characters; anything else is refused with an error naming `dashboard.address`. |

The other `run` fields are described in the [user guide](user-guide.md). Keep `.darkforge/runs/` out of `run.denyRead`: run sessions read the long parts of their prompts from `.darkforge/runs/<run id>/`. `darkforge doctor` warns about a glob that covers it.

Default routing:

| Risk | Implementer | Reviewer |
|---|---|---|
| low | builder / sonnet / medium | reviewer / sonnet / medium |
| medium | builder / sonnet / medium | reviewer / opus / high |
| high | specialist / sonnet / high | security-reviewer / opus / high |

High-risk tasks default to a Sonnet implementer: Sonnet costs half of Opus per token, the Opus reviewer stays, and escalation raises the implementer after `escalation.raiseAfterFixRounds` failed rounds: first its effort, in the same session, then, one round later, its model.

**Configs from 0.11.0.** `init` writes the whole config, so a project set up with 0.11.0 has its routing spelled out without `effort`. When darkforge reads a config, a routing entry that still equals the 0.11.0 default for its risk (same agent and model) gets the new default effort; an entry you changed gets none, and an entry that names its own `effort` keeps it. In a config that names no `effort` anywhere, `askOwnerAfterFixRounds: 3` (the old default) is read as `4`. To keep the old behaviour, write `effort` into your routing entries and `askOwnerAfterFixRounds: 3`; both are then kept as written.

## Known limits

See [Known limits in the user guide](user-guide.md#known-limits).
