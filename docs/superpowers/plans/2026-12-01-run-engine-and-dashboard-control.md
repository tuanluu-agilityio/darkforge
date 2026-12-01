# Run engine and dashboard control Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** `df run` runs one task or a whole phase unattended (Node orchestrates, one `claude -p` session per role), and the live dashboard starts, stops, watches and steers runs.

**Architecture:** New pure modules (`next.mjs`, `runmemory.mjs`, `report.mjs`, `session.mjs`) feed one engine (`run.mjs`) whose only side effects go through injected deps (session runner, clock, notifier), so the engine is tested with fakes. The dashboard server gains an allow-listed POST API that writes request files the engine applies; the engine is the only writer of `run.json` while a run is active. Existing code is reused: `beginTask`, `finishTask`, `startTask`, `mergeTask`, `runGate`, `route`, `raiseTier`, `writeState`, the ledger `Stop` hook.

**Tech Stack:** Node ≥18 ESM, no dependencies, `node --test`, Claude Code CLI `claude -p` (2.1.333 verified locally).

**Spec:** `docs/superpowers/specs/2026-12-01-run-engine-and-dashboard-control-design.md` (approved 2026-12-01). Section references below (§5.4 etc.) point into it.

## Global Constraints

- Node ≥18, ESM, no npm dependencies; tests with `node --test`; must pass on Windows, macOS and Linux (CI matrix ubuntu/macos/windows × Node 18/22).
- Files, code, agents and skills are written in English. Skills: ≤ 4600 bytes, must mention `ownerLanguage`, no forbidden words (`test/skills.test.mjs`). Agents: ≤ 2560 bytes (`test/agents.test.mjs`).
- Subprocesses only through `scripts/lib/exec.mjs` (so tests inject fakes); never `shell: true` with request text.
- The manual `/darkforge:next-task` flow keeps working; manual sessions' ledger records are unchanged.
- No model session may push, run `gh`, publish or deploy; Node does merge/push in `finishTask` only with push permission (§5.8).
- Event logs and summaries never contain file contents, tool output or secrets (§5.9).
- `.darkforge/run.json`, `.darkforge/runs/`, `.darkforge/run-requests/` are gitignored (added to `GITIGNORE_LINES` in `init.mjs`).

## Review Focus

1. **Windows spawning and killing `claude`** (`claude.cmd`, process tree): a timeout or Stop must not leave an orphan session writing to the repo. Test: Task 6 `kill tree on timeout` (fake child that ignores SIGTERM) and the Task 1 spike finding.
2. **A crash mid-task leaves a dirty tree or a stale lock**: the next `df run` must resume, not refuse forever or start a second copy. Test: Task 8 `stale run.json with dead pid resumes current task` and `live pid refuses`.
3. **Secrets leaking through the event log**: commands like `curl -H "Authorization: Bearer …"` or `export API_KEY=…` in a Bash tool call. Test: Task 6 `redacts bearer, key=, sk-, ghp_, long base64` and `never logs tool_result content`.
4. **Cross-site POST to the dashboard** from another page in the owner's browser: refused even with a guessed port. Test: Task 10 `POST without matching Origin is 403` and `text/plain simple request is refused`.
5. **Manual and auto disagree on "next task"** after a skip or a pending auto-merge. Test: Task 3 `auto-merge pending is not done`, `skipped task and dependents excluded`; Task 3 skill test that `next-task` step 1 calls `df task next`.

---

## File structure

| File | Responsibility |
|---|---|
| `scripts/lib/next.mjs` (new) | `nextTask()` and `df task next` |
| `scripts/lib/runmemory.mjs` (new) | memory-bank writes done by Node (rows, Q-NN, D-NN) |
| `scripts/lib/report.mjs` (new) | parse builder, reviewer and decision reports |
| `scripts/lib/session.mjs` (new) | build `claude -p` args and settings, stream events, redaction, event log |
| `scripts/lib/run.mjs` (new) | run state/lock, engine loop, requests, summary, notify, `df run` CLI |
| `scripts/lib/exec.mjs` | add async streaming spawn + kill tree, injectable |
| `scripts/lib/config.mjs` | `run` block defaults and validation |
| `scripts/lib/ledger.mjs` | `recordStop` honours `DARKFORGE_RUN_*` |
| `scripts/lib/flow.mjs`, `scripts/lib/task.mjs` | resume an existing branch; `noPush`; `parkTask` |
| `scripts/lib/dashboard-server.mjs`, `scripts/lib/dashboard.mjs`, `templates/dashboard.html` | POST API, run data, controls and live view |
| `templates/run-policy.md` (new) | owner policy appended to every run session |
| `agents/builder.md`, `agents/specialist.md`, `agents/scaffolder.md` | report lines `BLOCKED:`/`QUESTION:`/`Decisions:`/`How to try:`, 3-approach stop rule |
| `skills/next-task/SKILL.md`, `skills/status/SKILL.md` | use `df task next`; mention the dashboard and `df run` |
| docs, CHANGELOG, versions | release 0.7.0 |

---

### Task 1: Spike — verify `claude -p` behaviour (no product code)

**Files:**
- Create: `docs/superpowers/notes/2026-12-01-claude-p-spike.md`

Answers spec §6. Throwaway scripts go in the session scratchpad, not the repo. Each probe uses a tiny prompt and `--model haiku` to spend little quota.

- [ ] **Step 1:** In a temp darkforge project (`applyInit`) with the plugin loaded (`--plugin-dir <repo>`), run `claude -p "say ok" --model haiku --output-format stream-json --verbose` with env `DARKFORGE_RUN_PHASE=review DARKFORGE_RUN_AGENT=reviewer`; add a temporary debug line to a copy of `hooks/ledger.mjs` (in the temp plugin copy, not the repo) that dumps `process.env.DARKFORGE_RUN_PHASE` to a file. Record: does the Stop hook fire, does it see the env vars.
- [ ] **Step 2:** Capture the stream: save the full `stream-json` output to scratch; record the exact shapes of `system/init` (session id field), assistant `tool_use` blocks, user `tool_result` blocks (`is_error`), and the final `result` (usage fields, `session_id`, `is_error`, `subtype`). Copy a trimmed version (no secrets, no file contents) into `test/fixtures/stream/` as `approved.jsonl` for later tasks.
- [ ] **Step 3:** `--resume <session_id> --model sonnet -p "what did I ask before?"`: does it keep the conversation and switch model (check `result`'s model usage keys)?
- [ ] **Step 4:** `--settings '{"permissions":{"deny":["Read(./.env)","Bash(cat:*)"]}}'` with a `.env` file: ask it to read `.env` with Read and with `cat`/`type`/`Get-Content`. Record which are blocked.
- [ ] **Step 5:** From Node on Windows: `spawn("claude", args)` vs `spawn("claude.cmd", args)` vs `shell:false` with resolved path; how to kill the tree (`taskkill /pid <pid> /T /F`). Record what works.
- [ ] **Step 6:** Usage-limit and auth error shape: search the captured docs/CLI help or `result.subtype`/`is_error` text; if it cannot be triggered, record "not observed; match `result.is_error` + text /limit|quota|rate/i".
- [ ] **Step 7:** Write the notes file: one section per question with the observed answer and the command used. List every change it forces in this plan (e.g. "ledger fallback needed: Task 4 uses option B").
- [ ] **Step 8:** Apply those changes to this plan file (edit the affected task text), commit both.

```bash
git add docs/superpowers/notes/2026-12-01-claude-p-spike.md test/fixtures/stream docs/superpowers/plans/2026-12-01-run-engine-and-dashboard-control.md
git commit -m "docs(spike): claude -p behaviour for the run engine"
```

---

### Task 2: Config `run` block, run policy, agent report lines

**Files:**
- Modify: `scripts/lib/config.mjs` (DEFAULT_CONFIG, ENUMS, STRING_ARRAYS)
- Create: `templates/run-policy.md`
- Modify: `agents/builder.md`, `agents/specialist.md`, `agents/scaffolder.md`
- Modify: `scripts/lib/init.mjs` (`GITIGNORE_LINES`)
- Test: `test/config.test.mjs`, `test/agents.test.mjs`, `test/init.test.mjs`

**Interfaces:**
- Produces: `config.run = { autonomy: "decide-safe"|"ask", budgetTokens: 0, sessionTimeoutMinutes: 45, stallWarnMinutes: 10, allowPush: false, allowWeb: false, denyRead: [], keepPlugins: ["darkforge"], sessionMaxUsd: 0, pluginDir: "", claudeCommand: "claude" }` (spike review: `keepPlugins` defaults to darkforge only, since superpowers hooks can redirect a headless session; `sessionMaxUsd` caps one session, 0 = none).
- Produces: builder-family report contract: first line `DONE`, `BLOCKED: <what is missing; condition to continue>` or `QUESTION: <the decision needed; options>`; lines `Decisions: <one per line or none>` and `How to try: <how the owner sees it working>`.

- [ ] **Step 1: Failing tests**
  - `config: run defaults` → `loadConfig` of an empty config gives exactly the object above.
  - `config: run.autonomy enum` → `"yolo"` gives error `run.autonomy must be one of "decide-safe", "ask"`.
  - `config: run.denyRead must be string array` → `[1]` is an error.
  - `agents: builder family reports DONE/BLOCKED/QUESTION, Decisions, How to try` → each of builder/specialist/scaffolder contains `BLOCKED:`, `QUESTION:`, `Decisions:`, `How to try:` and `3 approaches`.
  - `init: gitignore lists run files` → `.darkforge/run.json`, `.darkforge/runs/`, `.darkforge/run-requests/` in `.gitignore`.
- [ ] **Step 2:** Run `node --test test/config.test.mjs test/agents.test.mjs test/init.test.mjs` → the new tests FAIL.
- [ ] **Step 3:** Implement. `run-policy.md` = spec §3 bullets verbatim plus one closing line: "In a run there is no owner to ask: when you need the owner, report `QUESTION:` or `BLOCKED:` as your first line and stop." Agent text: replace the Blocked/Report sections with the contract above and the rule "after 3 approaches that fail for the same requirement, stop and report `BLOCKED:` with what you tried". Keep every agent ≤ 2560 bytes.
- [ ] **Step 4:** Run `npm test` → all PASS.
- [ ] **Step 5:** Commit `feat(config): run block, run policy and agent report contract`.

---

### Task 3: `df task next`

**Files:**
- Create: `scripts/lib/next.mjs`
- Modify: `scripts/lib/dashboard.mjs` (export `phasePlans` and `tableRows`; no behaviour change)
- Modify: `scripts/lib/task.mjs` (`taskCommand`: `next` sub-command)
- Modify: `skills/next-task/SKILL.md` (steps 1 and 5 use `df task next`)
- Test: `test/next.test.mjs`, `test/skills.test.mjs`

**Interfaces:**
- Consumes: `phasePlans(root)`, `tableRows(lines)`, `blockingQuestions(root, id)`.
- Produces: `nextTask(root, { skipped = [] } = {}) → { kind: "task", id } | { kind: "waiting-merge", ids } | { kind: "none", skipped } | { kind: "phase-review", phase } | { kind: "plan" }`. CLI `df task next` prints `task <id>`, `waiting-merge <ids>`, `none`, `phase-review P<N>` or `plan`, exit 0. When a run is active it reads `skipped` from `.darkforge/run.json` (Task 8 writes it; until then the file is absent and `skipped` is empty).

Current phase = the lowest-numbered phase plan that has a `P<N>` progress row `done` and no `P<N>R*` row `done` (planned, not yet reviewed); none → `plan`. (Ruling: the spec says "highest-numbered"; lowest unreviewed is the same in normal use and also returns `phase-review` for an older phase left unreviewed.)

- [ ] **Step 1: Failing tests** (fixture: phase-1 plan with 001 none, 002 depends 001, 003 none, 004 depends 002; `P1` row done)
  - `first task in table order` → no rows → `{kind:"task", id:"001"}`.
  - `dependency not done is skipped over` → 001 done → `002`; 001 running (no row) and `skipped:["001"]` → `003`.
  - `auto-merge pending is not done` → 001 row `auto-merge pending`, 003 done → `{kind:"waiting-merge", ids:["001"]}`.
  - `skipped task and dependents excluded` → `skipped:["002"]`, 001 and 003 done → `{kind:"none", skipped:["002"]}` (004 depends on 002).
  - `waiting-on-owner row blocks` → `| Q-01 | ... | 001 |` → next is `003`.
  - `all done gives phase-review` → all four done → `{kind:"phase-review", phase:1}`.
  - `no plan gives plan` → empty `docs/plans` → `{kind:"plan"}`; `P1` row missing → `plan`.
  - `cli prints task 001` → `main(["task","next"])` stdout `task 001\n`, exit 0.
  - skills: `next-task step 1 and 5 call df task next` → SKILL.md contains `df task next` twice or more, still ≤ 4600 bytes.
- [ ] **Step 2:** `node --test test/next.test.mjs` → FAIL (module missing).
- [ ] **Step 3:** Implement `nextTask` and the CLI branch; edit the skill (step 1: "The task is what `df task next` prints"; step 5: "`## Next` = the output of `df task next` after the merge").
- [ ] **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(task): df task next as the single next-task rule`.

---

### Task 4: Ledger records run sessions by role

**Files:**
- Modify: `scripts/lib/ledger.mjs` (`recordStop`)
- Test: `test/ledger.test.mjs`

**Interfaces:**
- Produces: when `env.DARKFORGE_RUN_PHASE` ∈ `PHASES` and `env.DARKFORGE_RUN_AGENT` is a lowercase name, `recordStop(root, input, now, env = process.env)` writes `{ task: state.task, phase: <env phase>, kind: "run", agent: <env agent>, run: env.DARKFORGE_RUN_ID ?? null }` and does not touch `lastTask`. Otherwise unchanged.

(Spike confirmed: Stop fires in `-p` sessions and hooks inherit the environment.)

- [ ] **Step 1: Failing tests**
  - `run env records phase and agent` → env `{DARKFORGE_RUN_PHASE:"review", DARKFORGE_RUN_AGENT:"reviewer", DARKFORGE_RUN_ID:"r1"}` → record `phase:"review", kind:"run", agent:"reviewer", run:"r1"`.
  - `bad run env falls back to orchestrator` → phase `"deploy"` → `phase:"orchestrator", kind:"orchestrator"`.
  - `manual stop unchanged` → no env → same record as before (existing tests still pass).
  - `taskTokens counts run records by phase` → one run review record of 100 → `review: 100`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(ledger): record run sessions by phase and agent`.

---

### Task 5: Git support — park, resume an existing branch, local mode

**Files:**
- Modify: `scripts/lib/task.mjs` (`startTask(root, id, slug, { noPush })`, `mergeTask(root, id, { title, noPush })`, new `parkTask`)
- Modify: `scripts/lib/flow.mjs` (`beginTask(root, id, { noPush })`, `finishTask(root, id, { title, noPush })`)
- Test: `test/task.test.mjs`, `test/flow.test.mjs`

**Interfaces:**
- Produces: `parkTask(root, id, { reason }) → {ok, message}`: on `task/<id>-*` and active; commits all changes as `wip: blocked (<reason cut to 60 chars>)` if the tree is dirty (`git add -A -- . ':!memory-bank'`), switches to the base branch (local base in local mode), `writeState({task:null, phase:null})`.
- Produces: `beginTask` resume rule: when `state.task` is null and exactly one local branch `task/<id>-<slug>` exists for the package, `git switch` to it, `writeState({task:id, phase:"implement", implementer, reviewer})`, message `task <id> resumed on <branch>`.
- Produces: `noPush: true` → `startTask` branches from local `<base>` without fetch; `mergeTask` takes the local-merge path, skips `pull` and `push`, message `merged <branch> into <base> (local mode, not pushed)`. `prFlow` projects never get `noPush` (the engine refuses them before start, Task 8).

- [ ] **Step 1: Failing tests** (existing fake-git harness in `test/task.test.mjs`)
  - `parkTask commits wip and returns to base` → dirty fake tree → calls `git add`, `git commit -m "wip: blocked (needs Q-03)"`, `git switch main`; state task null.
  - `parkTask clean tree makes no commit`.
  - `parkTask refuses off the task branch`.
  - `beginTask resumes an existing branch with no active task` → branch list returns `task/001-sum` → `git switch task/001-sum`, message contains `resumed`.
  - `beginTask still refuses a second branch for the id` → two branches listed → refused.
  - `noPush start branches from local base without fetch` → no `fetch` call, `switch -c task/001-sum main`.
  - `noPush merge does not pull or push` → calls contain no `pull`/`push`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(task): park and resume task branches, local mode`.

---

### Task 6: Session runner — `claude -p` args, settings, events, redaction

**Files:**
- Modify: `scripts/lib/exec.mjs` (add `spawnStream`, `setStreamRunner`, `resetStreamRunner`)
- Create: `scripts/lib/session.mjs`
- Test: `test/session.test.mjs`, fixtures `test/fixtures/stream/*.jsonl` (from Task 1)

**Interfaces:**
- Produces (exec): `spawnStream(cmd, args, { cwd, env, onLine, timeoutMs }) → Promise<{ code, timedOut }>`; on timeout kills the process tree (Windows `taskkill /pid <pid> /T /F`, else `process.kill(-pid)` with `detached:true`). Spawns `cmd` without a shell, stdin `ignore`; an `ENOENT`/`EINVAL` spawn error rejects with `cannot start <cmd>; set run.claudeCommand in .darkforge/config.json to the claude executable`. Kill on Windows: `taskkill /pid <pid> /T /F` (spike-verified).
- Produces (session):
  - `runSettings(config) → object` — `permissions.deny` with `Read(**/.env*)`, `Read(**/*.pem)`, `Read(**/*.key)`, `Read(**/id_rsa*)`, `Read(**/id_ed25519*)`, `Read(**/credentials*)`, `Read(**/*.p12)`, each `config.run.denyRead` glob as `Read(<glob>)`, `Bash(git push:*)`, `Bash(gh:*)`, `Bash(npm publish:*)`, `PowerShell(git push:*)`, `PowerShell(gh:*)`, `PowerShell(npm publish:*)`, plus `WebFetch` and `WebSearch` unless `config.run.allowWeb`; `permissions.allow`: `Bash`, `PowerShell`, `Read`, `Edit`, `Write`, `Glob`, `Grep`; `enabledPlugins`: every key of the merged `enabledPlugins` of `~/.claude/settings.json`, `<root>/.claude/settings.json` and `<root>/.claude/settings.local.json` (read by `readEnabledPlugins(root, home)`, passed in as `userPlugins`) whose name part is not in `config.run.keepPlugins` set to `false`. Signature `runSettings(config, { userPlugins = {} } = {})`.
  - `sessionArgs({ prompt, model, systemFile, settingsFile, resume, readOnly, maxUsd, pluginDir }) → string[]` — `-p <prompt> --model <model> --output-format stream-json --verbose --append-system-prompt-file <systemFile> --settings <settingsFile>`; `--resume <id>` when given; always `--permission-mode acceptEdits --permission-prompts none --strict-mcp-config`; `--max-budget-usd <n>` when `config.run.sessionMaxUsd > 0` (passed as `maxUsd`); `--plugin-dir <dir>` when `config.run.pluginDir` is set (passed as `pluginDir`, for testing a branch build); `readOnly` adds `--disallowedTools Edit Write NotebookEdit MultiEdit`.
  - `redact(text) → string` — replaces with `[redacted]`: `Bearer \S+`, `(key|token|secret|password)=\S+` (case-insensitive), `sk-[A-Za-z0-9_-]{8,}`, `gh[pousr]_[A-Za-z0-9]{20,}`, `xox[abprs]-\S+`, any `[A-Za-z0-9+/=_-]{40,}`.
  - `toEvent(line, ctx) → event | null` — `ctx = {task, step, role}`; tool_use → `{at, task, step, role, kind:"tool", tool, target}` where target = `file_path`/`path`/`pattern` for file tools, `redact(command)` cut to 120 chars for Bash/PowerShell; tool_result → `{kind:"result", ok: !is_error}` (no content); `rate_limit_event` → `{kind:"quota", status, fiveHour, sevenDay, resetsAt}` (utilisations 0–1) and `limitHit` only when status is `rejected` (other non-`allowed` values set `quotaWarning:true`, shown on the dashboard; inferred, never observed); final result → `{kind:"status", sessionId, usage, isError, limitHit, authError}` where `limitHit` = `is_error` and (`api_error_status` 429 or text /usage limit|rate limit|quota/i), `authError` = `is_error` and (`api_error_status` 401 or 403, or, when that is null, text /not logged in|authenticat/i); anything else null.
  - `runSession(root, opts, deps = { spawnStream }) → Promise<{ code, timedOut, sessionId, reportText, usage, limitHit, authError, quota }>` — writes the system file (agent body without frontmatter + `templates/run-policy.md`) and settings file under `.darkforge/runs/<runId>/`, sets env `DARKFORGE_RUN_ID/PHASE/AGENT`, appends each event to `.darkforge/runs/<runId>.jsonl`, returns the final assistant text as `reportText`.
  - `pruneRuns(root, keep = 20)`.

- [ ] **Step 1: Failing tests**
  - `sessionArgs builds the documented flags` and `readOnly disallows edit tools`, `resume adds --resume`.
  - `runSettings denies secrets, push, gh, web` and `allowWeb keeps web tools`, `denyRead adds globs`.
  - `redacts bearer, key=, sk-, ghp_, long base64` → each sample becomes `[redacted]`; `npm test -- merge` unchanged.
  - `never logs tool_result content` → events for the fixture's tool_result lines (one ok with a `tool_use_result` field, one `is_error: true`) contain neither content string.
  - `bash target cut to 120 chars`.
  - `runSession replays approved.jsonl` → fake `spawnStream` feeds the fixture; result has the session id and usage from the fixture; event log has one line per tool call.
  - `limit error sets limitHit` (synthetic `rate_limit_event` with status `rejected`, and synthetic result `is_error` + 429); `allowed_warning sets quotaWarning, not limitHit`.
  - `sessionArgs adds permission-prompts none and max-budget-usd`.
  - `runSettings denies PowerShell push, gh, publish`.
  - `readEnabledPlugins merges user, project and local`.
  - `quota event carries utilisation` → fixture `rate_limit_event` → `fiveHour 0.2`, `sevenDay 0.48`.
  - `runSettings disables plugins not kept` → userPlugins `{"a@m":true,"darkforge@d":true}` → `enabledPlugins` `{"a@m":false}`.
  - `spawn EINVAL names run.claudeCommand`.
  - `kill tree on timeout` → fake child ignores the first signal → `timedOut:true` and the kill command was issued.
  - `pruneRuns keeps 20`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(run): claude -p session runner with redacted event log`.

---

### Task 6b: Run guard hook (from the spike)

**Files:**
- Create: `hooks/run-guard.mjs`, `scripts/lib/runguard.mjs`
- Modify: `hooks/hooks.json` (PreToolUse matcher `Bash|PowerShell|Read|Edit|Write|Grep|Glob`)
- Test: `test/runguard.test.mjs`

**Interfaces:**
- Produces: `guardRunTool(input, env, config) → { allow: true } | { allow: false, reason }`. Active only when `env.DARKFORGE_RUN_ID` is set (manual sessions: always allow). Denies: Read/Edit/Write/Grep/Glob whose `file_path`, `path` or `pattern` basename matches the secret patterns of `runSettings` (plus `config.run.denyRead`); Bash/PowerShell whose command text contains a secret file name token with a boundary before it (`(?<![w$]).env`, `.pem`, `(?<![w$.]).key` as a file suffix like `server.key` only when preceded by a name char and followed by a boundary or quote, `id_rsa`, `id_ed25519`, `credentials`, `.p12`) or a command token `(^|[s;&|(])gits+push`, `(^|[s;&|(])ghs`, `(^|[s;&|(])npms+publish`. Hook output: `{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":<reason>}}`; silent on allow and on malformed input.

- [ ] **Step 1: Failing tests** — `manual session allows everything`; `run denies node readFileSync .env`; `run denies git push and gh pr`; `run allows npm test`; `run allows node -e process.env.X`; `run allows grep "high " src`; `run allows obj.key in node -e`; `run denies cat server.key`; `run denies Grep on .env`; `run denies Read of id_rsa`; `hook prints deny JSON` (spawn the hook with a sample input).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(run): guard hook for run sessions`.

---

### Task 7: Report parsing and memory-bank writes by Node

**Files:**
- Create: `scripts/lib/report.mjs`, `scripts/lib/runmemory.mjs`
- Test: `test/report.test.mjs`, `test/runmemory.test.mjs`

**Interfaces:**
- Produces (report):
  - `parseBuilderReport(text) → { status: "done"|"blocked"|"question"|"unknown", detail, decisions: string[], howToTry: string }` (first non-empty line decides; `unknown` when none of the three).
  - `parseReviewReport(text) → { approved: boolean, blocking: string[], shouldFix: string[], gateLine }` (first line `APPROVED`/`CHANGES REQUIRED`; defect lines containing `blocking` / `should-fix`). Unparseable → `approved:false, blocking:["reviewer report unreadable"]`.
  - `parseDecision(text) → { kind:"decided", choice, reason, alternatives, assumptions } | { kind:"needs-owner", what }`; anything else → `needs-owner` with `what: "decision report unreadable"`.
- Produces (runmemory), each keeps `memory lint` passing:
  - `recordTaskDone(root, { id, branch, agent, models, status, where, skipped = [] })` — progress row `| id | branch | agent | models | status | - |`; `## Where we are` gets one line; `## Next` = output of `nextTask(root, { skipped })`.
  - `addQuestion(root, { text, blocks, condition }) → "Q-NN"` — next free number, row in `## Waiting on owner` table (`| Q-NN | <text>; continue when: <condition> | <blocks> |`).
  - `answerQuestion(root, q, text) → "D-NNN"` — decision row `Answer to Q-NN: <text>` (source `owner`), removes the Q row.
  - `addAutoDecision(root, { task, choice, reason, alternatives, assumptions }) → "D-NNN"` — row text starts `(auto, pending owner)`.
  - `setDecisionVerdict(root, id, "approve"|"reject", note)` — replaces the `(auto, pending owner)` tag with `(auto, confirmed)` or `(auto, rejected: <note>)`.
  - `appendBacklog(root, lines)`, `appendDecisions(root, task, lines)`.

- [ ] **Step 1: Failing tests** — one per function, including: `unknown builder first line`, `reviewer unreadable is blocking`, `decision without DECIDED is needs-owner`, `addQuestion numbers Q-03 after Q-01,Q-02`, `answerQuestion removes the row and lint passes`, `setDecisionVerdict reject keeps note`, `recordTaskDone row matches next-task format` (exact row string), `activeContext stays under 60 lines` (lint).
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(run): report parsing and memory-bank writes`.

---

### Task 8: Run engine core — state, lock, happy path, stops, CLI

**Files:**
- Create: `scripts/lib/run.mjs`
- Modify: `scripts/darkforge.mjs` (register `run`)
- Test: `test/run.test.mjs`

**Interfaces:**
- Consumes: Tasks 3–7.
- Produces:
  - `readRun(root) → object|null`, `writeRun(root, patch)` (atomic), `runLock(root) → { held:boolean, pid, stale:boolean }` (`process.kill(pid, 0)` liveness).
  - `runEngine(root, { once, budget, allowPush }, deps) → Promise<{ status, reason, summaryFile }>`, `deps = { runSession, now, notify, sleep, pid }`.
  - `run.json` shape: `{ id, mode:"once"|"phase", startedAt, budget, spentStart, status:"running"|"stopping"|"stopped"|"done", reason, pid, heartbeat, current:{ task, step:"begin"|"implement"|"review"|"fix"|"decide"|"finish", round, model, implementerSession, reviewerSession }, skipped:[{task, reason, q}], autoDecisions:[{id, task, state:"pending"|"confirmed"|"rejected"}], tasks:[{id, result, rounds, models, tokens, howToTry}] }`.
  - Stop reasons (exact strings): `phase done`, `task done (once)`, `nothing runnable`, `waiting for PR merge`, `stopped by owner`, `budget reached`, `usage limit`, `needs push permission`.
  - `applyRequests(root)` — reads `.darkforge/run-requests/*.json` in name order, applies, deletes each (Task 10 writes them; `stop`, `answer`, `decision`).
  - `writeSummary(root, run) → path` — `.darkforge/runs/<id>-summary.md` per spec §5.10 last paragraph.
  - `notify(title, body)` — best effort per platform via `exec.run`; errors swallowed.
  - CLI: `df run [--once] [--budget <n>] [--allow-push]`, `df run stop [--now]` (writes a stop request; `--now` also kills the engine pid tree), `df run status` (prints status, current task/step/round, spent/budget, skipped).
- Engine loop per task (§5.2) in this task: pick → begin → implement session → review session → approved → `recordTaskDone` + decisions/backlog from reports → `finishTask` → next. Pre-flight: `git.prFlow && git.remote && !allowPush` → stop `needs push permission` before any session; `git.remote && !prFlow && !allowPush` → local mode (`noPush:true` on begin/finish). Budget and requests are checked between sessions; `limitHit` stops at once with `usage limit`.

- [ ] **Step 1: Failing tests** (temp project with two packages 001, 002; fake `runSession` returning scripted reports; fake git via `setRunner`)
  - `once runs one task to merged` → sessions called `[implement 001, review 001]`, `finishTask` called, run status `done`, reason `task done (once)`, `tasks[0].result === "merged"`.
  - `phase runs until phase-review` → both tasks, reason `phase done`.
  - `live pid refuses` → `run.json` with `pid: process.pid` status running → `runEngine` rejects with `another run is active (pid …)`.
  - `stale run.json with dead pid resumes current task` → current `{task:"002", step:"review"}` → first session is `review 002`.
  - `budget reached stops between sessions` → budget 100, ledger already +150 after implement → reason `budget reached`, no review session.
  - `usage limit stops at once` → implement returns `limitHit` → reason `usage limit`, notify called.
  - `prFlow without allowPush refuses before any session`.
  - `remote without prFlow runs in local mode` → `beginTask`/`finishTask` called with `noPush:true`; summary lists the unpushed merge and `git push <remote> <base>`.
  - `stop request ends after current session` → request file `stop` present after implement → reason `stopped by owner`.
  - `summary has result, how to try, evidence, decisions, skipped, reason`.
  - `cli status prints current step`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(run): df run engine core with lock, budget and stops`.

---

### Task 9: Run engine — fix rounds, escalation, blocked, decide, skip, reject

**Files:**
- Modify: `scripts/lib/run.mjs`
- Test: `test/run.test.mjs`

**Interfaces:**
- Consumes: Task 8 engine, `raiseTier`, `parkTask`, `addQuestion`, `addAutoDecision`, `setDecisionVerdict`.
- Produces behaviour (§5.2 step 5, §5.4, §5.10 reject):
  - Review `CHANGES REQUIRED` → fix round: `resume` implementer session with only the blocking lines (prompt starts `Fix these blocking defects:`), then `resume` reviewer with `Re-check only these defects and the commits after <sha>; run the gate once.` Round counted in `current.round`.
  - After `escalation.raiseAfterFixRounds` rounds: next fix is a **new** implementer session on `raiseTier(model)` with the defects; after that fails once more, a new session with agent `specialist` (if not already). At `escalation.askOwnerAfterFixRounds`: blocked `fix rounds exhausted`.
  - `finishTask` gate failure → one fix round with the gate lines, then re-run `finishTask`.
  - Builder `QUESTION:` with `autonomy:"decide-safe"` → decision session (`role:"decider"`, reviewer model, readOnly, prompt contains the question, package path, and the four conditions of §5.4 step 2, and the required output forms) → `decided`: `addAutoDecision`, resume implementer with `Owner policy decision D-NNN: <choice>. Continue.` → `needs-owner` or `autonomy:"ask"` or builder `BLOCKED:` or `unknown` status: skip.
  - Skip: `addQuestion` → `parkTask` → `skipped.push({task, reason, q})` → continue with `nextTask({skipped})`.
  - Answer request for a Q that skipped a task → remove it from `skipped`; the task is picked again by table order; the new implementer session prompt includes `Owner answer to Q-NN: <text>. The branch already has your earlier commits; continue from them.`
  - Decision request `reject` while its task is current → note appended to the next fix prompt; task merged → package-writer session (`role:"package-writer"`, prompt: load the `darkforge:task-package-writing` skill, write `docs/tasks/<next id>-<slug>.md` to change decision D-NNN per the note, add the row to the current phase plan with Depends = original task) then continue. With no run active the server starts `df run --package-only <D-NNN>` which only does this and exits.

- [ ] **Step 1: Failing tests**
  - `one fix round then approved` → sessions `[impl, review(CHANGES), fix(resume impl), review(resume)]`, approved.
  - `escalates model after raiseAfterFixRounds` → third fix session has `model: "opus"` and no `resume`.
  - `fix rounds exhausted skips the task` → Q added, `parkTask` called, next task runs.
  - `gate failure in finish runs one fix round`.
  - `question decided continues the task` → decision session readOnly, D row `(auto, pending owner)`, implementer resumed with the D id.
  - `question needs owner skips task and dependents` → 002 depends on 001 → reason `nothing runnable`, both in summary.
  - `ask autonomy never runs a decision session`.
  - `answer request un-skips and resumes with the answer`.
  - `reject while current goes into next fix prompt`.
  - `reject after merge writes a follow-up package first`.
  - `session timeout skips the task as BLOCKED: timeout` → implement returns `timedOut` → Q added with `timeout`, task parked, next task runs.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(run): fix rounds, escalation and decide-or-skip for blocked tasks`.

---

### Task 10: Dashboard control and live run view

**Files:**
- Modify: `scripts/lib/dashboard-server.mjs`, `scripts/lib/dashboard.mjs`, `templates/dashboard.html`
- Test: `test/dashboard-server.test.mjs`, `test/dashboard.test.mjs`

**Interfaces:**
- Consumes: `readRun`, `runLock`, `answerQuestion`, `setDecisionVerdict`, event log files.
- Produces:
  - `POST <base>api/<action>` for `run-next`, `run-phase`, `stop`, `answer`, `decision` (bodies per spec §5.10). Checks in order: token path (404), method (405), Host (421), `Origin` === `http://127.0.0.1:<port>` or `http://localhost:<port>` (403), `Content-Type` starts `application/json` (415), body ≤ 16384 bytes (413), JSON object with only the action's keys and right types (400), unknown action (404). Response `{ ok, message }` JSON.
  - With a run active: every action becomes `.darkforge/run-requests/<Date.now()>-<action>.json`; `run-next`/`run-phase` → 409 `a run is already active`. With no run: `answer` and `decision approve` applied directly; `decision reject` and `run-*` start the engine detached (`spawn(process.execPath, [darkforge.mjs, "run", ...flags], { detached:true, stdio:"ignore", cwd:root }).unref()` through an injectable `startEngine` option for tests).
  - `collect()` gains `run: { status, reason, mode, current, elapsedMs, spent, budget, skipped, autoDecisions, stalled, quota: last quota event or null, activity: last 30 events, summary }` (null when no `run.json`); `WATCHED` adds `.darkforge/runs` and `signature()` includes `run.json` and the current event log.
  - Page: pipeline row, activity list, queue/skipped, auto decisions with Approve/Reject (+ note), questions with answer box, buttons Run next task / Run phase / Stop, budget field, "allow push for this run" checkbox, stall banner, summary panel. Buttons use `fetch` POST JSON with the page origin; text only through `textContent`. Static `--out` render has no controls (`live:false`).
- [ ] **Step 1: Failing tests**
  - `POST without matching Origin is 403`, `text/plain simple request is refused` (415), `oversized body is 413`, `unknown action is 404`, `extra key is 400`, `GET api is 405`.
  - `run-phase starts the engine once` → injected `startEngine` called with `["run","--allow-push"]` when `allowPush:true`; second call while `run.json` live → 409.
  - `answer with no run edits memory bank` → Q row gone, D row added.
  - `stop with a run active writes a request file`.
  - `collect includes run activity without contents` → events from a fixture log appear; `stalled:true` when the last event is older than `stallWarnMinutes`.
  - `static render has no controls` → `render(data, {live:false})` contains no `api/`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `feat(dashboard): run controls and live run view`.

---

### Task 11: Docs, skills and release 0.7.0

**Files:**
- Modify: `docs/user-guide.md` (new section "Running a phase unattended": dashboard first, then `df run`; policy; permissions and push; stop reasons; reading the summary; reviewing auto decisions), `README.md` (flow mention), `CHANGELOG.md` (`## [0.7.0] - <date>`), `skills/status/SKILL.md` and `skills/next-task/SKILL.md` (one line each: unattended runs via the dashboard or `df run`), `.claude-plugin/plugin.json`, `package.json`, `site/index.html` (FACTS), `test/smoke.test.mjs` (version)
- Test: `test/skills.test.mjs` (mentions `df run`), `test/smoke.test.mjs`

- [ ] **Step 1:** Failing tests: `status and next-task mention df run`; smoke version `0.7.0`.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Write docs and bump versions. **Step 4:** `npm test` → PASS.
- [ ] **Step 5:** Commit `release: 0.7.0`.

---

### Task 12: Acceptance run on a sample project (real `claude -p`)

**Files:**
- Create: `docs/superpowers/notes/2026-12-01-run-acceptance.md`

- [ ] **Step 0:** Run sessions use the installed darkforge unless `--plugin-dir` is passed; for this acceptance run set `run.pluginDir` to this repo, so the new ledger and guard hooks are the ones that fire. Also check whether superpowers hooks were excluded (`init.plugins` in the event log) and the session did not stall on brainstorming.
- [ ] **Step 1:** In a temp git repo: `applyInit` with a Node gate, a phase-1 plan with 001 (add `sum(a,b)`), 002 (depends 001, package leaves one choice open: error message wording), `P1` progress row done, no remote.
- [ ] **Step 2:** Start `dashboard --watch`, press **Run phase** (or POST the same request with the page origin), budget 400000, models haiku/sonnet to save quota.
- [ ] **Step 3:** Expected: 001 merged; 002 makes an auto decision (or skips with a Q), merged or skipped with the reason; summary file written; ledger records with `kind:"run"` and the right phases; event log has no file contents; desktop notification shown (or noted as not shown on this OS).
- [ ] **Step 4:** Record the evidence (commands, `df run status`, summary excerpt, ledger lines, screenshot path if taken) in the notes file; anything not verified is listed as pending with the reason.
- [ ] **Step 5:** Commit `docs: run engine acceptance evidence`.
