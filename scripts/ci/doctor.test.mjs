// scripts/ci/doctor.test.mjs
// `diagnose()` is handed facts and answers with lines — no filesystem, no spawn, no mise — so
// every case below is a machine state written out in full. That is the point: the interesting
// states (a Homebrew jj ahead of the pin, a copy that never ran `setup`) are exactly the ones
// this machine cannot be put into, and a doctor whose advice was only ever tried on a healthy
// laptop is advice nobody has read.
//
// Each expectation is one line a developer can paste. A finding without a command is a
// complaint, so every case asserts the whole line, em dash included: the advice is the
// product here, not the detection.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { diagnose, pickInstalled } from './doctor.mjs';

const facts = (over = {}) => ({
  pinned: { node: '22', jj: '0.47.1', actionlint: '1.7.12' },
  installed: { node: '22.23.5', jj: '0.47.1', actionlint: '1.7.12' },
  lockfilePresent: true,
  nodeModulesMtime: 200,
  lockMtime: 100,
  nodeVersion: 'v22.23.5',
  enginesNode: '>=22.18.0',
  hasBd: true,
  hasPi: true,
  ...over,
});

test('a machine with everything installed reports nothing', () => {
  assert.deepEqual(diagnose(facts()), { fatal: [], advisory: [] });
});
test('a missing pinned tool is fatal and names mise install', () => {
  assert.deepEqual(diagnose(facts({ installed: { node: '22.23.5', jj: null, actionlint: '1.7.12' } })).fatal, [
    'jj is not installed — run: mise install',
  ]);
});
test('a version off the pin is fatal and names both versions', () => {
  assert.deepEqual(
    diagnose(facts({ installed: { node: '22.23.5', jj: '0.48.0', actionlint: '1.7.12' } })).fatal,
    ['jj 0.48.0 does not match the pinned 0.47.1 — run: mise install'],
  );
});
test('missing node_modules is fatal and names setup', () => {
  assert.deepEqual(diagnose(facts({ nodeModulesMtime: null })).fatal, [
    'node_modules is missing — run: mise run setup',
  ]);
});
test('node_modules older than the lockfile is fatal and names setup', () => {
  assert.deepEqual(diagnose(facts({ nodeModulesMtime: 50 })).fatal, [
    'node_modules is older than package-lock.json — run: mise run setup',
  ]);
});
test('a missing root lockfile is fatal, and silences the tree it cannot explain', () => {
  // Without the lock there is nothing to install from, so `node_modules is missing — run: mise run
  // setup` names a command that cannot work yet. The lockfile line is the only actionable one.
  const { fatal } = diagnose(facts({ lockfilePresent: false, nodeModulesMtime: null, lockMtime: null }));
  assert.deepEqual(fatal, [
    'package-lock.json is missing — mise run setup cannot install; restore it from the repo',
  ]);
});
test('bd and pi are advisory, and the advice is a mise use -g line', () => {
  const { fatal, advisory } = diagnose(facts({ hasBd: false, hasPi: false }));
  assert.deepEqual(fatal, []);
  assert.deepEqual(advisory, [
    'bd is not on PATH — run: mise use -g github:gastownhall/beads',
    'pi is not on PATH — run: mise use -g npm:@earendil-works/pi-coding-agent',
  ]);
});
test('a node below the engines floor is fatal and names the floor', () => {
  assert.deepEqual(diagnose(facts({ nodeVersion: 'v22.12.0' })).fatal, [
    'node v22.12.0 is below the declared floor >=22.18.0 — run: mise install',
  ]);
});
test('fatal findings come in the order the loop is blocked in', () => {
  // The lockfile case carries no node_modules mtime of its own: a missing lock suppresses the tree
  // finding, which has its own case above and would be a fix that cannot work here.
  assert.deepEqual(
    diagnose(facts({ installed: { node: '22.23.5', jj: null, actionlint: '1.7.12' }, nodeVersion: 'v22.12.0' })).fatal,
    [
      'jj is not installed — run: mise install',
      'node v22.12.0 is below the declared floor >=22.18.0 — run: mise install',
    ],
    'toolchain, then the lockfile, the installed tree, then the node floor — in that order',
  );
  assert.deepEqual(
    diagnose(facts({ lockfilePresent: false, nodeModulesMtime: null, lockMtime: null })).fatal,
    ['package-lock.json is missing — mise run setup cannot install; restore it from the repo'],
    'the lockfile speaks for the tree underneath it',
  );
});

// A sample of the shape `mise ls --current --json` actually answers with (mise 2026.12.2, measured on
// this machine): one array per tool, the active entry not necessarily first, every global tool
// present beside the repo's three. `diagnose` is only as honest as this reading, so the reading
// gets its own case instead of three tool pins standing in for it.
const LISTING = {
  node: [
    {
      version: '22.23.5',
      requested_version: '22',
      install_path: '/opt/m/node/22.23.5',
      source: { type: 'mise.toml', path: '/repo/mise.toml' },
      installed: true,
      active: true,
    },
  ],
  jj: [
    { version: '0.46.0', requested_version: '0.46.0', installed: true, active: false },
    { version: '0.47.1', requested_version: '0.47.1', installed: true, active: true },
  ],
  actionlint: [{ version: '1.7.12', requested_version: '1.7.12', installed: false, active: false }],
  terraform: [{ version: '1.17.3', requested_version: 'latest', installed: true, active: true }],
};
test('pickInstalled reads the active entry of each pinned tool and nothing else', () => {
  assert.deepEqual(
    pickInstalled(LISTING, { node: '22', jj: '0.47.1', actionlint: '1.7.12', ripgrep: '16.0.0' }),
    {
      node: '22.23.5',
      jj: '0.47.1',
      actionlint: null, // listed, but not installed — `diagnose` calls that missing
      ripgrep: null, // pinned and absent from the listing
      // terraform is not pinned: the listing answers for global tools too, and they are not ours
    },
  );
});
