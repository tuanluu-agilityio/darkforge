import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'skills');
// Per code.claude.com/docs/en/skills: `user-invocable` defaults to true; `false` hides the skill from the / menu.
const USER = ['init', 'plan-project', 'plan-phase', 'next-task', 'phase-review', 'status'];
const MODEL_ONLY = ['grill', 'task-package-writing', 'model-routing', 'prototype'];
const FORBIDDEN = ['fable', 'dark clipboard', 'darkshot', 'clipboard'];
const MAX_BYTES = 4600;

function parse(text) {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text);
  assert.ok(m, 'frontmatter present');
  const fm = {};
  for (const line of m[1].split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) fm[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return fm;
}

const read = (n) => readFileSync(join(dir, n, 'SKILL.md'), 'utf8');

test('exactly the ten skills exist', () => {
  const names = readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(names, [...USER, ...MODEL_ONLY].sort());
  for (const n of names) assert.ok(existsSync(join(dir, n, 'SKILL.md')), `${n}/SKILL.md`);
});

for (const n of [...USER, ...MODEL_ONLY]) {
  test(`${n}: name and description`, () => {
    const fm = parse(read(n));
    assert.equal(fm.name, n);
    assert.ok(fm.description && fm.description.length > 20, 'description says when to use it');
  });
  test(`${n}: no forbidden words, owner language, size budget`, () => {
    const text = read(n);
    const lower = text.toLowerCase();
    for (const w of FORBIDDEN) assert.ok(!lower.includes(w), `${n} contains "${w}"`);
    assert.ok(text.includes('ownerLanguage'), `${n} does not mention ownerLanguage`);
    assert.ok(Buffer.byteLength(text) <= MAX_BYTES, `${n} is ${Buffer.byteLength(text)} bytes`);
  });
}

for (const n of USER) {
  test(`${n}: user-invocable`, () => {
    assert.equal(parse(read(n))['user-invocable'], 'true');
  });
}

for (const n of MODEL_ONLY) {
  test(`${n}: not user-invocable`, () => {
    assert.equal(parse(read(n))['user-invocable'], 'false');
  });
}

test('next-task: task begin/finish, same implementer via SendMessage, fix-round phases, fresh session', () => {
  const t = read('next-task');
  for (const s of ['df task begin NNN', 'df task finish NNN --title', 'SendMessage', 'ledger phase review', 'ledger phase fix',
    'memory lint', 'next: fix round', 'model-routing', '/clear']) {
    assert.ok(t.includes(s), `next-task lacks "${s}"`);
  }
  // Mechanical steps belong to the CLI now: the skill must not run them one by one.
  // df gate is the one check it runs: before each review, so no reviewer runs it (task finish gates the merge).
  for (const s of ['df task start', 'df task merge', 'df ledger report', 'git add memory-bank']) {
    assert.ok(!t.includes(s), `next-task still runs "${s}" itself`);
  }
});

test('hooks.json registers session-brief on SessionStart in exec form', () => {
  const h = JSON.parse(readFileSync(join(root, 'hooks', 'hooks.json'), 'utf8'));
  const entry = h.hooks.SessionStart?.[0]?.hooks?.[0];
  assert.ok(entry, 'SessionStart entry');
  assert.equal(entry.type, 'command');
  assert.equal(entry.command, 'node');
  assert.deepEqual(entry.args, ['${CLAUDE_PLUGIN_ROOT}/hooks/session-brief.mjs']);
});

test('specialist points to the reviewer method inside the plugin', () => {
  assert.ok(readFileSync(join(root, 'agents', 'specialist.md'), 'utf8').includes('${CLAUDE_PLUGIN_ROOT}/agents/reviewer.md'));
});

test('next-task: auto-merge pending only in the PR flow; merge-queue stop is explained', () => {
  const t = read('next-task');
  assert.match(t, /`auto-merge pending` instead of `done` only when `git\.autoMerge`, `git\.prFlow` and `git\.remote` are all set/);
  assert.match(t, /merge queue/);
});

const has = (n, list) => {
  const t = read(n);
  for (const s of list) assert.ok(t.includes(s), `${n} lacks "${s}"`);
};

test('prototype skill: ui brief and coverage', () => {
  has('prototype', ['Requirements to show', 'Sample data', 'Out of scope', '## Skills', 'routing.low.implementer.model', 'darkforge:prototyper',
    'Not shown', 'Assumptions', 'does not count', '3 owner rounds', '## Decisions', 'AskUserQuestion']);
});

test('prototype skill: spike cleanup and access', () => {
  has('prototype', ['## Question', '## Why', '## Access', '## Stop rule', '## Findings', 'isolation: "worktree"',
    'git worktree remove --force', 'git branch -D', 'Q-NN', 'never merged']);
});

test('plan-phase: optional prototype and spike', () => {
  has('plan-phase', ['`prototype` skill in `ui` mode', '`prototype` skill in `spike` mode', 'UI prototype recommended: yes',
    'With a superpowers plan', 'git add docs/plans docs/tasks docs/prototypes docs/spikes', 'refuses']);
});

test('grill: UI and unknowns checks', () => {
  has('grill', ['UI prototype recommended', '6. Unknowns', 'spike']);
});

test('task-package-writing: prototype is reference', () => {
  has('task-package-writing', ['docs/prototypes/', 'docs/spikes/', 'never "match the prototype"']);
});

test('prototype skill: spike agent gets its file text; ui runs in this checkout; cleanup matches the tree', () => {
  has('prototype', ['full text of the spike file', 'no isolation', 'git worktree list', 'if the result names one']);
  assert.ok(!read('prototype').includes('must show only the spike file'), 'cleanup check contradicts the planning tree');
});

test('plan-phase: a declined spike is never guessed', () => {
  has('plan-phase', ['On no, record a `Q-NN` or raise the dependent tasks\' risk']);
});

test('next-task: steps 1 and 5 take the next task from df task next', () => {
  const t = read('next-task');
  assert.ok((t.match(/df task next/g) ?? []).length >= 2, 'df task next in step 1 and step 5');
  assert.match(t, /## 1\. Pick[\s\S]*df task next[\s\S]*## 2\./);
  assert.match(t, /## 5\. Memory bank[\s\S]*df task next[\s\S]*## 6\./);
});

test('status and next-task mention unattended runs (df run, dashboard)', () => {
  for (const n of ['status', 'next-task']) {
    const t = read(n);
    assert.ok(t.includes('run'), n);
    assert.match(t, /dashboard --watch/, `${n} names the dashboard`);
    assert.match(t, /scripts\/darkforge\.mjs" run|df run/, `${n} names df run`);
  }
});

test('final #6: next-task settles waiting-merge rows from merged PRs before stopping', () => {
  const t = read('next-task');
  assert.match(t, /`waiting-merge <ids>`: per id, `gh pr list --state merged[^\n]*set its `progress\.md` row to `done`[^\n]*`df task next` again/);
});

test('init, plan-phase, status and next-task point the owner at the live dashboard with a pasteable command', () => {
  for (const n of ['init', 'plan-phase', 'status', 'next-task']) {
    const t = read(n);
    assert.ok(t.includes('dashboard --watch --open'), `${n} lacks the live dashboard command`);
    assert.ok(t.includes('plugin path written out'), `${n} does not ask for the plugin path written out`);
  }
});

test('security escalation: next-task hands an ESCALATE: security report to model-routing, which dispatches the security reviewer', () => {
  const n = read('next-task');
  assert.ok(n.includes('ESCALATE: security'), 'next-task does not react to the escalate line');
  assert.ok(n.includes('Security escalation'), 'next-task does not name the model-routing section');
  const m = read('model-routing');
  for (const s of ['## Security escalation', 'ESCALATE: security', 'darkforge:security-reviewer', 'routing.high.reviewer.model', 'Security-only review', 'Once per task']) {
    assert.ok(m.includes(s), `model-routing lacks "${s}"`);
  }
});

test('phase-review: the whole-phase prompt asks for a cross-task security sweep', () => {
  const t = read('phase-review');
  for (const s of ['security across tasks', 'untrusted input', 'secrets']) assert.ok(t.includes(s), `phase-review lacks "${s}"`);
});

test('phase-review: a review with blocking defects is recorded as changes required, not done', () => {
  const t = read('phase-review');
  for (const s of ['changes required', 'review again', 'rule 6', '`changes required` when step 4 added fix tasks']) assert.ok(t.includes(s), `phase-review lacks "${s}"`);
  assert.ok(!/\| <RID> \| task\/<RID>-review \| security-reviewer \| <model> \| done \| - \|/.test(t), 'the progress row template still hard-codes done');
});

test('grill: project mode covers the whole project and writes answers as it goes', () => {
  const t = read('grill');
  for (const s of ['## Project mode', 'docs/spec.md', 'at least one automated check', '`manual`', 'Decision rights', 'Security sketch', 'spike candidate', 'as it is given'])
    assert.ok(t.includes(s), `grill lacks "${s}"`);
});

test('prototype: ui mode can cover the whole project', () => {
  const t = read('prototype');
  for (const s of ['docs/prototypes/project/', 'docs/spec.md', '## Walkthrough']) assert.ok(t.includes(s), `prototype lacks "${s}"`);
});

test('plan-project: interview, documents, prototype, spikes, approval, in that order', () => {
  const t = read('plan-project');
  const order = ['df task start P0 plan', 'project mode', 'templates/spec.md', 'templates/roadmap.md', 'docs/prototypes/project/', 'spike', 'df memory lint', 'AskUserQuestion', 'df task finish P0 --title "Project plan"', 'df project approve'];
  let at = -1;
  for (const s of order) { const i = t.indexOf(s, at + 1); assert.ok(i > at, `plan-project lacks "${s}" after the previous step`); at = i; }
  for (const s of ['never `git add -A`', 'exactly one phase', 'Estimate', 'df run --all']) assert.ok(t.includes(s), `plan-project lacks "${s}"`);
});

test('plan-project: live D6: an Estimate counts tokens as the ledger does, cache reads included', () => {
  assert.match(read('plan-project'), /^- Estimate: tokens as the ledger counts them \(input, output, cache writes and cache reads;/m);
});

test('plan-phase: a roadmap section is the input when the project has a roadmap', () => {
  assert.ok(read('plan-phase').includes('docs/roadmap.md'));
});

test('plan-project: a re-run keeps built phases, a foreign spec is asked about, stashed and constraint files are staged', () => {
  has('plan-project', ['built ones included', '`Auto checks` column', 'continued on', 'the constraints file if it changed', 'plus `docs/superpowers/`']);
});

test('effort and the gate: routing dispatches with effort, next-task runs the gate before the reviewer', () => {
  const m = read('model-routing');
  const n = read('next-task');
  for (const t of [m, n]) assert.ok(!t.includes('run the gate once'), 'a skill still asks the reviewer for the gate');
  const section = (t, h) => t.split(`## ${h}`)[1]?.split('\n## ')[0] ?? '';
  assert.ok(section(m, 'Dispatch').includes('effort'), 'model-routing Dispatch does not set effort');
  assert.ok(section(m, 'Escalate').includes('effort'), 'model-routing Escalate does not raise effort');
  assert.ok(m.includes('routing.high.reviewer.effort'), 'the security escalation has no effort');
  assert.ok(n.includes('df gate'), 'next-task does not run the gate');
  assert.ok(n.includes('Do not run it again'), 'next-task does not tell the reviewer the gate result');
});
