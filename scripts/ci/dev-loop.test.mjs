// scripts/ci/dev-loop.test.mjs
// Pins the loop itself. `mise.toml` is now the only statement of the toolchain, so a pin
// dropped from it, a "latest" that stops locking, or an experimental setting removed makes
// the developer loop and CI quietly stop matching what the repo claims. This reads the
// committed files — no network, no mise invocation, no dependencies — the way
// `manifest.test.mjs` reads `package.json`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tableBody, tableEntries, toolPins } from './mise-toml.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(REPO, path), 'utf8');

test('mise pins exactly the tools the loop runs, and nothing else', () => {
  const pins = toolPins(read('mise.toml'));
  assert.deepEqual(pins, { node: '22', jj: '0.47.1', actionlint: '1.7.12' });
  for (const [name, version] of Object.entries(pins)) {
    assert.notEqual(version, 'latest', name + ' must be pinned, not "latest"');
  }
});
test('the deps provider can work: min_version and experimental are set', () => {
  assert.match(read('mise.toml'), /^min_version = "2026\.12\.2"$/m);
  assert.deepEqual(
    tableEntries(tableBody(read('mise.toml'), 'settings')),
    [['experimental', 'true']],
    'settings carries experimental and nothing else; a new setting is a deliberate act',
  );
});
test('mise.lock locks exactly the pinned tools', () => {
  const names = [...read('mise.lock').matchAll(/^\[\[tools\.([^\]]+)\]\]$/gm)].map((m) => m[1]).sort();
  assert.deepEqual(names, ['actionlint', 'jj', 'node']);
});

test('the dated design documents are not rewritten', () => {
  const specs = readdirSync(join(REPO, 'docs/superpowers/specs')).sort();
  assert.deepEqual(specs, [
    '2026-11-03-pi-rex-bootstrap-port-design.md',
    '2026-11-04-pi-subagents-port-design.md',
    '2026-11-04-pi-superpowers-plus-port-design.md',
    '2026-11-06-superpowers-widget-rex-pane-design.md',
    '2026-11-10-pane-title-lifecycle-and-tooling-design.md',
    '2026-12-02-vcs-agnostic-pi-rex-design.md',
    '2026-12-07-pi-rex-mise-dev-loop-design.md',
  ], 'a new dated spec is a deliberate act; editing an old one is not');
});
