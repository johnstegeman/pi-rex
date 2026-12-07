// scripts/ci/dev-loop.test.mjs
// Pins the loop itself. `mise.toml` is now the only statement of the toolchain, so a pin
// dropped from it, a "latest" that stops locking, or an experimental setting removed makes
// the developer loop and CI quietly stop matching what the repo claims. This reads the
// committed files — no network, no mise invocation, no dependencies — the way
// `manifest.test.mjs` reads `package.json`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tableBody, tableEntries, taskNames, toolPins } from './mise-toml.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(REPO, path), 'utf8');

test('mise pins exactly the tools the loop runs, and nothing else', () => {
  const pins = toolPins(read('mise.toml'));
  assert.deepEqual(pins, { node: '22', jj: '0.47.1', jactionlint: '2.7.0', shellcheck: '0.11.0' });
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
  assert.deepEqual(names, ['jactionlint', 'jj', 'node', 'shellcheck']);
});
test('mise.lock records the version each pin resolves to', () => {
  const lock = read('mise.lock');
  for (const [name, pin] of Object.entries(toolPins(read('mise.toml')))) {
    const at = lock.indexOf('[[tools.' + name + ']]');
    assert.notEqual(at, -1, name + ' is not locked');
    const block = lock.slice(at);
    assert.match(
      block,
      // A pin may be a minor (`node = "22"`), so the lock's resolved version only has to
      // start with it: that is what "resolves to" means, and equality would fail on every
      // minor pin while still catching a lock that names a different release.
      new RegExp('^version = "' + pin.replace(/\./g, '\\.'), 'm'),
      name + ' resolves to a version its pin does not name',
    );
  }
});

test('the task surface is exactly the documented set', () => {
  assert.deepEqual(taskNames(read('mise.toml')).sort(), [
    'bd:sync', 'check', 'doctor', 'format', 'format:check', 'gate:list', 'guards',
    'pkg', 'setup', 'tasks:docs', 'test:package', 'test:packages',
  ]);
});
test('every mise run inside a task body names a task that exists', () => {
  const tasks = taskNames(read('mise.toml'));
  const bodies = [...read('mise.toml').matchAll(/mise run ([A-Za-z0-9:._-]+)/g)].map((m) => m[1]);
  for (const nested of bodies) assert.ok(tasks.includes(nested), nested + ' is not a declared task');
});

test('[deps.npm] is the one install: frozen, and sourced from the lock', () => {
  const body = tableBody(read('mise.toml'), 'deps.npm');
  assert.match(body, /^auto = true$/m);
  assert.match(body, /^run = "npm ci --no-audit --no-fund"$/m);
  assert.doesNotMatch(body, /npm install/);
  assert.match(
    body,
    /sources = \[[^\]]*"package\.json"[^\]]*"package-lock\.json"[^\]]*"packages\/\*\/package\.json"[^\]]*\]/,
  );
});
test('one committed lockfile, at the root', () => {
  assert.ok(existsSync(join(REPO, 'package-lock.json')), 'the root lockfile is the install source');
  const strays = readdirSync(join(REPO, 'packages'))
    .filter((dir) => existsSync(join(REPO, 'packages', dir, 'package-lock.json')));
  assert.deepEqual(strays, [], 'package lockfiles belong to the root now');
  const ignored = read('.gitignore').split('\n').map((line) => line.trim());
  assert.ok(!ignored.includes('package-lock.json'), '.gitignore must not hide the root lockfile');
});
test('no task or doc tries to install with a non-frozen npm', () => {
  const spoken = [read('mise.toml'), JSON.stringify(JSON.parse(read('package.json')))].join('\n');
  assert.doesNotMatch(spoken, /npm install\b/);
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
