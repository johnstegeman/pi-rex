// scripts/ci/mise-toml.test.mjs
// The reader `dev-loop.test.mjs` asserts the loop with: it has to see the tools table, the
// settings table and the task headers of a real `mise.toml` without a TOML dependency. Each
// case below is a shape the committed file (or a later task's edit of it) can take — a
// comment naming a key, an inline comment after a value, both quote styles, an indented
// header, a task sub-table, and a quoted task name with a colon in it.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tableBody, tableEntries, taskNames, toolPins } from './mise-toml.mjs';

const TOML = [
  'min_version = "2026.12.2"',
  '[tools]',
  '# a comment naming a key is not an entry',
  'node = "22"',
  "jj = '0.47.1'",
  '',
  '[settings]',
  'experimental = true',
  '',
  '[tasks.check]',
  'run = "echo hi"',
  '[tasks.check.env]',
  'KEY = "not a task"',
  '[tasks."test:packages"]',
  'run = "echo hi"',
].join('\n');

test('tableBody stops at the next header and keeps comments', () => {
  assert.equal(tableBody(TOML, 'tools').trim(), [
    '# a comment naming a key is not an entry',
    'node = "22"',
    "jj = '0.47.1'",
  ].join('\n'));
});
test('tableBody on an absent header is empty', () => {
  assert.equal(tableBody(TOML, 'deps.npm'), '');
});
test('tableEntries drops comments and strips both quote styles', () => {
  assert.deepEqual(tableEntries(tableBody(TOML, 'tools')), [['node', '22'], ['jj', '0.47.1']]);
});
test('toolPins is an object of the tools table', () => {
  assert.deepEqual(toolPins(TOML), { node: '22', jj: '0.47.1' });
});
test('taskNames reads bracketed and bare task headers in file order', () => {
  assert.deepEqual(taskNames(TOML), ['check', 'test:packages']);
});
test('a task sub-table is not a task', () => {
  assert.deepEqual(taskNames('[tasks.check]\n[tasks.check.env]\nKEY = "x"\n'), ['check']);
});
test('an inline comment after a value is not part of the value', () => {
  const annotated = [
    '[tools]',
    'node = "22" # minor-pinned; mise.lock holds the patch',
    "jj = '0.47.1' # the floor the guard regenerates from",
    '',
    '[settings]',
    'experimental = true # required by [deps.*]',
  ].join('\n');
  assert.deepEqual(tableEntries(tableBody(annotated, 'tools')), [['node', '22'], ['jj', '0.47.1']]);
  assert.deepEqual(tableEntries(tableBody(annotated, 'settings')), [['experimental', 'true']]);
});
test('an indented header still opens its table', () => {
  const indented = ['  [tools] # the pinned toolchain', '  node = "22"', '', '[settings]'].join('\n');
  assert.deepEqual(toolPins(indented), { node: '22' });
});
test('a header whose comment has no space before it still opens its table', () => {
  // `[tools]#the pinned toolchain` is a header with a comment glued to it. It opened nothing while
  // the strip needed whitespace before the `#`, and the pins it holds then read as absent.
  const tight = ['[tools]#the pinned toolchain', 'node = "22"', '', '[settings]'].join('\n');
  assert.deepEqual(toolPins(tight), { node: '22' });
});
test('a # inside a bare value is part of the value', () => {
  // The other half of the header fix: a value is only stripped of a comment that follows
  // whitespace, so `a#b` — a bare value with a `#` in it — keeps every character.
  assert.deepEqual(toolPins(['[tools]', 'flag = a#b', ''].join('\n')), { flag: 'a#b' });
});
test('a multi-line value reads as its opener line', () => {
  // The header promises the *opener line* for a `"""` block, as it already gives for
  // `sources = [`. Reading the opener as a closed empty string broke that promise.
  const block = ['[tools]', 'description = """', 'still part of it', '"""', ''].join('\n');
  assert.deepEqual(tableEntries(tableBody(block, 'tools')), [['description', '"""']]);
});
