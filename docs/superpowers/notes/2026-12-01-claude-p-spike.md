# Spike: `claude -p` behaviour for the run engine

Date 2026-12-01, Claude Code 2.1.333, Windows 11, Node 24. Throwaway darkforge project made with `applyInit`; probes used `--model haiku`. Answers spec §6.

## 1. Plugin hooks and environment in `claude -p`

- `SessionStart` and `Stop` hooks run in `-p` sessions. A `--settings` Stop hook received `hook_event_name: "Stop"`, a `transcript_path`, and saw `DARKFORGE_RUN_PHASE=review` exported by the parent: **hooks inherit the environment**.
- The installed darkforge plugin's `Stop` hook recorded the `-p` session in `.darkforge/ledger.jsonl` as `phase: "orchestrator"` (current behaviour), confirming the review finding.
- `--plugin-dir <dir>` replaces the installed darkforge for that session (`darkforge@inline` in `init.plugins`).
- **Every other enabled user plugin also loads** (here 12 plugins, 56 skills, 5 SessionStart hooks). `--settings '{"enabledPlugins":{"<name>@<marketplace>":false}}'` removes them for the session: cache-write tokens for a trivial session fell from 15,609 to 12,545. `--strict-mcp-config` skips MCP servers.

Env inheritance was observed with a `--settings` Stop hook (same hook mechanism as the plugin ledger hook, which failed to load in the first probe only because of a broken debug edit).

Command: `claude -p "reply ok" --model haiku --output-format stream-json --verbose --settings <file>` with `DARKFORGE_RUN_PHASE` exported.

## 2. `--resume` with `--model`

`claude -p "<question about earlier turn>" --resume <session_id> --model sonnet` kept the conversation (answered `CLAUDE.md`), kept the same `session_id`, and switched model (`init.model` = sonnet; `result.modelUsage` lists haiku and sonnet). **Resume with a model change works.**

## 3. `stream-json` shapes (one JSON object per line)

- `{"type":"system","subtype":"init","session_id","model","permissionMode","plugins":[{name,source,...}],"skills":[...]}`; also `system` subtypes `hook_started`, `hook_response`, `thinking_tokens`, `notification`, `ui_panes`.
- `{"type":"assistant","message":{"content":[{type:"thinking"}|{type:"text",text}|{type:"tool_use",id,name,input}]},"session_id"}`.
- `{"type":"user","message":{"content":[{type:"tool_result",tool_use_id,content,is_error?}]},"tool_use_result":{...}}`; `is_error: true` on failure or denial, absent on success. `tool_use_result` carries file contents: never log it.
- `{"type":"rate_limit_event","rate_limit_info":{"status":"allowed","resetsAt","rateLimitType":"five_hour","unifiedWindows":{"five_hour":{"utilization":0.2,"resetsAt","status"},"seven_day":{"utilization":0.48,...}}}}`: the **Max plan quota utilisation** is available on every session.
- `{"type":"result","subtype":"success","is_error":false,"session_id","result":"<final text>","usage":{input_tokens,output_tokens,cache_creation_input_tokens,cache_read_input_tokens,cache_creation:{ephemeral_5m_input_tokens,ephemeral_1h_input_tokens}},"modelUsage":{...},"permission_denials":[...],"api_error_status":null,"terminal_reason":"completed","total_cost_usd"}`.
- Trimmed fixture (no contents, no secrets): `test/fixtures/stream/approved.jsonl`.

## 4. Spawning and killing on Windows

- `claude` here is a native `claude.exe` (`~/.local/bin`): `spawn("claude", args)` without a shell works. `spawn("claude.cmd")` fails with `EINVAL` (Node refuses `.cmd` without a shell). npm installs that only provide `claude.cmd` need `run.claudeCommand` pointing at an executable; the engine reports that on `ENOENT`/`EINVAL`.
- `taskkill /pid <pid> /T /F` killed claude and its `bash.exe` children (the `sleep` they ran was gone afterwards).
- Without stdin, `claude -p` waits 3 s and warns "no stdin data received"; spawn with stdin `ignore`.
- The user's default `permissionMode` was `auto`; run sessions must pass `--permission-mode acceptEdits` and allow `Bash`, or tool calls are refused headless.

## 5. Do `--settings` deny rules cover shell reads?

With `permissions.deny: ["Read(**/.env*)"]`:
- Read tool on `.env`: **denied**.
- Bash `cat .env`: **denied** (read deny rules apply to simple shell reads).
- Bash `node -e "...readFileSync('.env')..."`: **allowed** (indirect reads pass).
PowerShell reads (`Get-Content`, `type`) were not probed: unverified. So deny rules are a good first layer, not a guarantee. **Add a PreToolUse guard for run sessions** (only when `DARKFORGE_RUN_ID` is set) that denies Bash/PowerShell commands whose text names a secret pattern, `git push`, `gh `, `npm publish`, and denies Read/Edit/Write on secret paths. Still bypassable by obfuscation; documented as such.

## 6. Usage-limit and auth errors

Not triggered (quota was 20% / 48%). Signals available: `rate_limit_event.rate_limit_info.status` (`"allowed"` normally) with `resetsAt`, and `result.is_error`, `result.api_error_status`, `result.terminal_reason`. Engine rule (inferred, not observed): limit hit when a `rate_limit_event` status is `rejected` (other non-`allowed` values are a warning), or `result.is_error` with `api_error_status` 429 or result text matching `/usage limit|rate limit|quota/i`; auth when text matches `/log ?in|authenticat|credential/i`. The reset time comes from `resetsAt` (epoch seconds).

## Changes forced in the plan

- Task 4: primary option (env) confirmed; no fallback.
- Task 6: spawn `config.run.claudeCommand` without a shell, stdin ignored; `taskkill /T /F` on Windows; `--permission-mode acceptEdits`, `permissions.allow` Bash/Read/Edit/Write/Glob/Grep; `--strict-mcp-config`; `enabledPlugins` false for every plugin seen in `init.plugins`-style config except `run.keepPlugins` (default `["darkforge", "superpowers"]`), read from the user's `~/.claude/settings.json` `enabledPlugins`; `toEvent` emits `{kind:"quota", fiveHour, sevenDay, resetsAt, status}` from `rate_limit_event`; limit and auth detection as in §6.
- New Task 6b: `hooks/run-guard.mjs` PreToolUse guard for run sessions (§5).
- Task 2: config adds `run.keepPlugins`.
- Task 10: dashboard shows the last quota utilisation (5-hour, 7-day, reset time).
