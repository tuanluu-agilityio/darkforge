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
- (run, seen 2026-12-05 in darkrec with 0.8.0) A reviewer session wrote a scratch file (`gate013.log`) into the repository root; `task finish` then refused on the dirty tree, the engine committed the file in `wip: blocked` and set the approved task aside. Fix ideas: tell reviewers (read-only agents) to write scratch output outside the repository; before refusing, `task finish` lists the untracked files it found; the wip commit stages only tracked changes.
