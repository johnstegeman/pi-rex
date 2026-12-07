// scripts/ci/mise-toml.test.mjs
// The reader `dev-loop.test.mjs` asserts the loop with: it has to see the tools table, the
// settings table and the task headers of a real `mise.toml` without a TOML dependency. Each
// case below is a shape the committed file (or a later task's edit of it) can take — a
// comment naming a key, both quote styles, and a quoted task name with a colon in it.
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
