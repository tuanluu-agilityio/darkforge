# Measurement: effort routing, one gate per round, session limits

Date: 2026-12-10. Windows 11, Node 24.20.0, Claude Code 2.1.341, models claude-sonnet-5-5 and claude-opus-5-5.

## Setup

- **Fixture:** a small Node library (`textstats`) with a passing `node --test` gate. It has one phase of three tasks:
  - 001 word count, risk `low`;
  - 002 sentence split, risk `low`;
  - 003 readability score, risk `medium`. Its package names an edge case in Requirements but not in Tests, so a first-attempt defect is likely.
- **Run settings:** local mode, `run.sessionMaxUsd` 5, `darkforge run` (whole phase).
- **Config:** written by `init` of 0.11.0. The branch run reads the same file, so it also goes through the 0.11.0 migration: the routing entries gain effort, and `askOwnerAfterFixRounds` 3 is read as 4.
- **Baseline:** `main` at a95c9aa (0.11.0).
- **Branch:** `feat/effort-gate-limits` at 0f6cd36, frozen in a separate worktree for the run.
- **Sample size:** one run per side. Treat differences under about 15% as noise.

## Results

| | 0.11.0 | branch |
|---|---:|---:|
| Result | phase done | phase done |
| Tokens, total | 1,099,974 | 1,110,961 (+1%) |
| Tokens, implement | 487,756 | 524,159 (+7%) |
| Tokens, review | 505,506 | 401,530 (-21%) |
| Tokens, fix | 106,712 | 185,272 (+74%) |
| Fix rounds (001 / 002 / 003) | 0 / 0 / 2 | 0 / 0 / 1 |
| Review sessions of 003 | 4 | 3 |
| Raises (effort / model) | 0 / 0 | 0 / 0 |
| Finish-gate failures | 0 | 0 |
| Timeouts | 0 | 0 |
| Wall time | 252 s | 526 s |

Per task (tokens): 001 253,718 vs 257,010; 002 258,153 vs 255,345; 003 588,103 vs 598,606.

## First branch run (set aside)

The first branch run (at 6293c2a) merged 001 and 002, then set 003 aside with "the implementer report was unreadable".

The fix was correct, and its gate had passed. The cause:
- The builder session left a hung background shell command (`python -` heredoc). That kept `claude -p` alive for 10 minutes.
- When the command was killed, Claude wrote a second turn, and the engine took that turn's text as the report.

This bug predates this branch; 0.11.0 has it too. It is fixed in 0f6cd36: the first result is the report, and a session that outlives it is stopped after 60 s. The numbers above come from a clean second run.

## Verdict per change

- **Node gate (reviewers no longer run it):** review tokens fell 21%. 003 needed one review session fewer. No finish-gate failures. **Keep.**
- **Session limits:** no timeouts on either side, and nothing measurable from one run. **Keep** (no cost).
- **Effort routing:**
  - Total cost is flat (+1%).
  - The `high` effort on the medium-risk implementer made its fix round much larger (one round cost 185k tokens; two rounds cost 107k under 0.11.0), and the run took about twice as long.
  - 003 needed one fix round instead of two.
  - The escalation ladder was not exercised: no task reached round 3.
  - **Inconclusive.** The default efforts, especially `high` for the medium-risk implementer, decide the result.

**Owner decision:** the medium-risk implementer now starts at `medium`. The escalation ladder raises it to `high` when a fix round fails.
