---
name: model-routing
description: Use before every darkforge subagent dispatch and after each failed fix round, to pick the agent and model for a task from the project's routing config and to escalate.
user-invocable: false
---

# Model routing

Source of truth: `.darkforge/config.json` (`riskAreas`, `routing`, `models`, `escalation`). Read it once per task. Talk to the owner in `project.ownerLanguage`.

## Pick
1. Risk = the `Risk:` field in the package header (`low`, `medium`, `high`). Use `high` instead when the task touches an area listed in `riskAreas`. Never lower the stated risk.
2. Implementer = `routing.<risk>.implementer`, reviewer = `routing.<risk>.reviewer` (each `{agent, model, effort}`; `effort` may be absent). If the package header names an agent or model, use it only when it passes the checks below and its model is not below routing's; otherwise use routing.
3. Checks, in order (tier order = `models.tiers`, lowest first):
   - the model is not in `models.banned`;
   - the model is not below `models.floors[<agent>]`;
   - the reviewer agent differs from the implementer agent;
   - for `high` risk the reviewer model is not below the implementer model.
   If a check fails, stop and show the owner the failing rule and the config line to change. Do not improvise another model.

## Dispatch
Always set `model` explicitly on the Agent call, even when it equals the agent's default: `subagent_type: "darkforge:<agent>"`, `model: "<model>"`, and `effort: "<effort>"` when the routing entry has one (none: leave `effort` out, the model default). The model-guard hook denies darkforge calls without a model and calls with a banned or below-floor model; if it denies, read its reason and fix the choice, never retry the same call.

## Escalate
Count fix rounds per task (a round = defects sent to the implementer, then a re-review that is not APPROVED).
Effort levels, lowest first: `low`, `medium`, `high`, `xhigh`, `max`. A running agent cannot change model or effort, so each raise dispatches a fresh implementer (same agent) with the package path, the branch name and the open defect list only.
- After `escalation.raiseAfterFixRounds` failed rounds: raise the implementer's effort one level, same model. Effort already `max` or absent: raise the model instead.
- One round later, if the model was not raised yet: raise it one tier in `models.tiers`, skipping banned models, keeping the effort. No higher allowed tier: go on without raising.
- After `escalation.askOwnerAfterFixRounds` failed rounds: stop. Give the owner the open defects and the options (raise the model, change the package, take it over) and wait.

## Security escalation
A review report whose second line is `ESCALATE: security - ...` (never from `security-reviewer` itself) means the task touches a security surface its risk did not predict. Once that reviewer reports `APPROVED`, dispatch `darkforge:security-reviewer` with `routing.high.reviewer.model` and `routing.high.reviewer.effort`: `Security-only review of branch task/NNN-<slug> against docs/tasks/NNN-<slug>.md. Base ref: <base>. The general review is done: apply only your Security additions. The gate passed on <short HEAD>. Do not run it again.` Its `blocking` defects go through fix rounds with it as the re-checker; `should-fix` items go to the backlog. Once per task.

Record each model/effort actually used in the task's `progress.md` row.
