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
| `routing.<risk>.implementer` / `.reviewer` | `{agent, model}` | see below | Agent and model per risk level (`low`, `medium`, `high`). |
| `prices` | object | absent | Per-model USD per million tokens override `{input, output, cacheWrite5m, cacheWrite1h, cacheRead}`. Keys are `<family>-<version>` like `opus-5-5`, or a full model id; see the user guide. Only `<family>-<version>` ids (e.g. `claude-opus-5-5`) can be priced; older ids like `claude-3-5-sonnet-…` cannot. |
| `models.tiers` | array of string | `["haiku","sonnet","opus","fable"]` | Model order, lowest to highest. |
| `models.banned` | array of string | `[]` | Models subagents must never use. |
| `models.requireExplicit` | `"darkforge"` \| `"all"` \| `"off"` | `"darkforge"` | Which Agent calls must pass an explicit `model`: darkforge agents only, all agents, or none. |
| `models.floors` | object (agent -> model) | `{"specialist":"sonnet","security-reviewer":"sonnet"}` | Minimum model per agent short name. Compared by tier order only: a model or floor not listed in `models.tiers` (or a missing model) is never treated as below the floor. Missing models are caught by `requireExplicit`, banned ones by `models.banned`. |
| `escalation.raiseAfterFixRounds` | number | `2` | Fix rounds before raising the implementer's model tier. |
| `escalation.askOwnerAfterFixRounds` | number | `3` | Fix rounds before asking the owner. |
| `git.baseBranch` | string | `"main"` | Branch tasks merge into. |
| `git.remote` | string or null | `"origin"` | Remote name; `null` means local merges only. |
| `git.prFlow` | boolean | `true` | Merge through pull requests. `false` merges locally; with a remote set, the base branch is pulled (`--ff-only`) before and pushed after the merge. |
| `git.requiredChecks` | array | `[]` | Names of the CI checks you expect. darkforge waits on checks GitHub marks as required (branch protection); if GitHub reports no checks at all and this list is non-empty, the merge is refused. Mark these checks as required in branch protection. |
| `git.mergeMethod` | `"merge"` \| `"squash"` \| `"rebase"` | `"merge"` | How pull requests are merged. |
| `git.autoMerge` | boolean | `false` | Merge automatically when checks pass. |
| `superpowers` | `"auto"` \| `"off"` | `"auto"` | Use the superpowers plugin when installed, or never. |
| `run.projectBudgetTokens` | number | `0` | Token limit for the whole project since its approval; `0` = none. Written by `darkforge project approve`; used by whole-project runs (a later release). |
| `run.spikes` | `"ask"` \| `"auto"` | `"ask"` | `"auto"`: a whole-project run may spike unknowns while planning a phase; `"ask"`: it asks first. Written by `darkforge project approve`; used by whole-project runs (a later release). |
| `run.chiefModel` | string | `""` | Model of the chief sessions of a whole-project run; empty = the model of `routing.high.reviewer`. |
| `run.waitOnLimit` | boolean | `true` | When the usage limit is hit, wait for it to reset and go on; `false` stops the run. |
| `run.mergeWaitMinutes` | number | `60` | How long a whole-project run waits for a pull request to merge before it stops and asks. |
| `run.maxPhaseReviews` | number | `3` | Reviews of one phase before the run asks the owner. |

The other `run` fields are described in the [user guide](user-guide.md).

Default routing:

| Risk | Implementer | Reviewer |
|---|---|---|
| low | builder / sonnet | reviewer / sonnet |
| medium | builder / sonnet | reviewer / opus |
| high | specialist / sonnet | security-reviewer / opus |

High-risk tasks default to a Sonnet implementer: Sonnet costs half of Opus per token, the Opus reviewer stays, and escalation raises the implementer after `escalation.raiseAfterFixRounds` failed rounds.

## Known limits

See [Known limits in the user guide](user-guide.md#known-limits).
