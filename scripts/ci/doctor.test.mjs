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
import { diagnose } from './doctor.mjs';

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
test('a missing root lockfile is fatal', () => {
  assert.deepEqual(diagnose(facts({ lockfilePresent: false })).fatal, [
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
