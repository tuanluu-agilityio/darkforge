# Backlog

Deferred findings. Items marked (T<N>) come from the 0.1.0 build review.

- E2E checklist run B (with superpowers) not done yet; run A passed on 2026-11-25 (see docs/testing/e2e-checklist.md).
- Re-measure phase-review and plan-phase under 0.2.0 (only next-task was re-measured, see docs/testing/e2e-checklist.md); a remaining extra main-session call comes from compound shell commands the permission rules deny.
- (T2) test gaps (banned middle tier, custom tiers, BOM, object wrong type) + temp dirs not removed; duplicated unknown-field copy logic
- (T3) matcher "Agent|Task" for older Claude Code
- (T5) FAIL_RE matches "0 errors" (display only); quiet:false and CLI --full untested
- (T6) last model wins per window; phase:null not in a column; orchestrator-phase subagents confusing in kind split; offsets never trimmed
- (T7) no CRLF test; tab after task id not accepted
- (T8) skeleton created even when custom gate command configured; .gitignore equivalent entries not recognised; existing constraints.md untouched test
- (T9) gateFresh could return the SHA it validated (tiny race between gateFresh and rev-parse)
- (T10) builder/scaffolder/specialist share steps (3 places to fix); "model is a default" line costs tokens
- (T11) phase-review third-review id detection relies on P<N>R2 progress row
- dashboard --open on Windows: explorer.exe treats a comma as a separator, so a path with a comma may not open (fails safely; the path is printed).

## Planning and starting a project from the dashboard (deferred 2026-12-10)

Agreed with the owner while designing the new dashboard (spec 2), then moved out of spec 2: spec 2 is only the new HUD dashboard. Analysis and the interview screen sketch are in `docs/superpowers/notes/2026-12-10-hud-style-reference.md` ("Deferred: planning from the dashboard").

- Interview on the dashboard (`grill` project mode): one open question at a time with why it matters, options with a recommendation, free answer, "ask back" to clarify (not counted as an answer), "decide for me" (recommendation recorded as delegated), coverage of the 10 interview areas, live `docs/spec.md` beside it, edit an earlier answer with the affected spec parts shown.
- The rest of `plan-project` on the dashboard: roadmap view, prototype viewer, spike approval, APPROVE then `df project approve` then `run --all`.
- Reuse the same conversation screen for change requests and for answering `Q-NN` during a run.
- New project from nothing: a launcher outside any repo (folder, name, description, `git init`, config inferred, gate commands chosen once the stack is known).
- Challenges to settle first: turn-by-turn `claude -p --resume` (10-60 s and context tokens per turn; spike the cost), a JSON schema for grill questions checked by Node with a plain-text fallback, free text from the browser reaching a session that can write (planning sessions limited to `docs/` and `memory-bank/`; remote access in spec 3 needs strong authentication), resuming an interview after the browser closes (`.darkforge/plan/`).
- Limits to state to users: the product is only as good as the spec; accounts, keys, payments and publishing stay with the owner; manual checks still need the owner's eyes.
