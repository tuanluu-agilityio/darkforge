import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const dir = join(root, 'agents');
const NAMES = ['builder', 'specialist', 'reviewer', 'security-reviewer', 'scaffolder', 'verifier', 'prototyper'];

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

test('all seven agent files exist', () => {
  const files = readdirSync(dir).filter((f) => f.endsWith('.md')).sort();
  assert.deepEqual(files, NAMES.map((n) => `${n}.md`).sort());
});

for (const n of NAMES) {
  const text = () => readFileSync(join(dir, `${n}.md`), 'utf8');
  test(`${n}: frontmatter name and description`, () => {
    const fm = parse(text());
    assert.equal(fm.name, n);
    assert.ok(fm.description && fm.description.length > 10);
  });
  test(`${n}: no forbidden words, under size budget`, () => {
    const t = text().toLowerCase();
    for (const w of ['fable', 'dark clipboard', 'darkshot', 'clipboard', 'cargo']) {
      assert.ok(!t.includes(w), `${n} contains "${w}"`);
    }
    assert.ok(Buffer.byteLength(t) <= 2816, `${n} is ${Buffer.byteLength(t)} bytes`);
  });
}

for (const n of ['reviewer', 'security-reviewer']) {
  test(`${n}: read-only tools`, () => {
    const fm = parse(readFileSync(join(dir, `${n}.md`), 'utf8'));
    assert.ok(fm.tools, 'tools declared');
    for (const t of ['Edit', 'Write', 'NotebookEdit']) {
      assert.ok(!fm.tools.split(/[,\s]+/).includes(t), `${n} has ${t}`);
    }
  });
}

test('prototyper: throwaway rules', () => {
  const t = readFileSync(join(dir, 'prototyper.md'), 'utf8');
  for (const s of ['no tests', 'no gate', 'docs/prototypes/', 'Requirements to show', 'Assumptions', 'Not shown', '## Access', 'stop rule', 'never create, switch, merge or push branches']) {
    assert.ok(t.includes(s), `prototyper.md lacks "${s}"`);
  }
});

test('reviewers: prototype code is never shipped', () => {
  for (const n of ['reviewer', 'security-reviewer']) {
    assert.ok(readFileSync(join(dir, `${n}.md`), 'utf8').includes('docs/prototypes/'), n);
  }
});

test('no js fixtures under test/', () => {
  const walk = (d) => readdirSync(d, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? walk(join(d, e.name)) : [join(d, e.name)]);
  const bad = walk(join(root, 'test')).filter((f) => /fixtures/.test(f) && /\.(js|mjs|cjs)$/.test(f));
  assert.deepEqual(bad, []);
});

test('prototyper: spike report names its working directory', () => {
  const t = readFileSync(join(dir, 'prototyper.md'), 'utf8');
  assert.ok(t.includes('the worktree or temporary directory path'));
  assert.ok(t.includes("the dispatch contains the spike file's full text"));
});

for (const n of ['builder', 'specialist', 'scaffolder']) {
  test(`${n}: builder family reports DONE/BLOCKED/QUESTION, Decisions, How to try`, () => {
    const t = readFileSync(join(dir, `${n}.md`), 'utf8');
    for (const s of ['`DONE`', 'BLOCKED:', 'QUESTION:', 'Decisions:', 'How to try:', '3 approaches']) assert.ok(t.includes(s), `${n} lacks ${s}`);
  });
}

test('read-only reviewers write scratch output outside the repository', () => {
  for (const n of ['reviewer', 'security-reviewer']) {
    const t = readFileSync(join(dir, `${n}.md`), 'utf8');
    assert.ok(t.includes('outside the repository'), `${n}.md does not say where scratch output goes`);
  }
});

for (const n of ['builder', 'specialist', 'scaffolder']) {
  test(`${n}: security rule for untrusted input, secrets and permissions`, () => {
    const t = readFileSync(join(dir, `${n}.md`), 'utf8');
    for (const s of ['Security:', 'untrusted input', 'shell, SQL', 'secrets', 'permissions']) assert.ok(t.includes(s), `${n} lacks "${s}"`);
  });
}

test('reviewer: security trigger escalates on the second report line, without the word blocking', () => {
  const t = readFileSync(join(dir, 'reviewer.md'), 'utf8');
  for (const s of ['## Security trigger', 'ESCALATE: security', 'Second line', 'untrusted input', 'new dependency']) assert.ok(t.includes(s), `reviewer lacks "${s}"`);
  const line = t.split(/\r?\n/).find((l) => l.includes('ESCALATE: security'));
  assert.ok(!/\bblocking\b/i.test(line), 'the escalate line must not read as a blocking defect to parseReviewReport');
});

test('security-reviewer: wider checklist and a security-only pass', () => {
  const t = readFileSync(join(dir, 'security-reviewer.md'), 'utf8');
  for (const s of ['injection', 'path traversal', 'deserialization', 'authentication', 'crypto', 'user-supplied URLs', 'new dependencies', 'security-only']) {
    assert.ok(t.includes(s), `security-reviewer lacks "${s}"`);
  }
  assert.ok(!t.includes('ESCALATE: security'), 'the security reviewer does not escalate to itself');
});

test('reviewers take the gate result from the orchestrator; implementers still run the gate', () => {
  const read = (n) => readFileSync(join(dir, `${n}.md`), 'utf8');
  for (const n of ['reviewer', 'security-reviewer']) {
    assert.ok(read(n).includes('do not run the gate'), `${n} does not say the gate result is given`);
    assert.ok(read(n).includes('only when the dispatch asks for it'), `${n} runs the gate without being asked`);
    assert.ok(!/^Last line: the gate result/m.test(read(n)), `${n} still ends its report with the gate`);
  }
  for (const n of ['builder', 'specialist']) assert.ok(read(n).includes('darkforge.mjs" gate'), `${n} lost its gate step`);
});
