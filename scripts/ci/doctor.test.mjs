// scripts/ci/doctor.test.mjs
// `diagnose()` and `interpretListing()` are handed facts and answer with lines — no filesystem, no
// spawn, no mise — so nearly every case below is a machine state written out in full. That is the
// point: the interesting states (a Homebrew jj ahead of the pin, a copy that never ran `setup`, a
// mise that cannot be asked at all) are exactly the ones this machine cannot be put into, and a
// doctor whose advice was only ever tried on a healthy laptop is advice nobody has read.
//
// The one exception is `treeMatchesLock`, whose subject *is* two files on disk: it compares what the
// tree holds with what the committed lock names, so its case writes those two files in a temp
// directory.
//
// Each expectation is one line a developer can paste. A finding without a command is a
// complaint, so every case asserts the whole line, em dash included: the advice is the
// product here, not the detection.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { diagnose, interpretListing, pickInstalled, treeMatchesLock } from './doctor.mjs';

const facts = (over = {}) => ({
  pinned: { node: '22', jj: '0.47.1', actionlint: '1.7.12' },
  installed: { node: '22.23.5', jj: '0.47.1', actionlint: '1.7.12' },
  lockfilePresent: true,
  nodeModulesMtime: 200,
  lockMtime: 100,
  // `null` is a tree with no `.package-lock.json` of its own to compare: the mtime heuristic is all
  // there is to go on, which is what every case that does not say otherwise is describing.
  treeMatchesLock: null,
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
  // No `.package-lock.json` of the tree's own (the default `treeMatchesLock: null`), so the mtime
  // comparison is the answer: this is the fallback branch of the freshness question.
  assert.deepEqual(diagnose(facts({ nodeModulesMtime: 50 })).fatal, [
    'node_modules is older than package-lock.json — run: mise run setup',
  ]);
});
test('a tree the committed lock agrees with is fresh, whatever the mtimes say', () => {
  // The loop this exists to break: `npm install --package-lock-only` rewrites the lock without
  // changing a byte, so mtimes said stale while the provider's content hash said fresh — `mise run
  // setup` installed nothing and doctor repeated the advice. A tree whose own record matches the
  // committed lock was installed from it, and a later rewrite of that file is not news.
  assert.deepEqual(diagnose(facts({ treeMatchesLock: true, nodeModulesMtime: 50 })).fatal, []);
});
test('a tree the committed lock disagrees with is stale, even with newer mtimes', () => {
  // The other side of the same branch: content beats mtime in both directions, or the fix is only
  // a silence rather than an answer.
  assert.deepEqual(diagnose(facts({ treeMatchesLock: false, nodeModulesMtime: 200 })).fatal, [
    'node_modules does not match package-lock.json — run: mise run setup',
  ]);
});
test('treeMatchesLock compares what the tree holds with what the lock names', () => {
  // The comparison itself, on the files it is about. Not whole-file equality: the tree's copy
  // carries no root entry and no other platform's optional dependencies (35 of them in this
  // repo's own lock), so comparing the two files as text would call every healthy machine stale.
  const dir = mkdtempSync(join(tmpdir(), 'doctor-'));
  const records = join(dir, 'node_modules', '.package-lock.json');
  const write = (path, packages) => writeFileSync(path, JSON.stringify({ lockfileVersion: 3, packages }));
  const lock = (packages) => write(join(dir, 'package-lock.json'), packages);
  const tree = (packages) => write(records, packages);
  const ROOT = { '': { name: 'root', dependencies: { a: '^1' } } };
  const A = {
    'node_modules/a': { version: '1.2.3', resolved: 'https://example.test/a', integrity: 'sha512-a' },
  };
  const ELSEWHERE = { 'node_modules/a-linux': { version: '1.2.3', optional: true } };
  try {
    mkdirSync(join(dir, 'node_modules'));
    lock({ ...ROOT, ...A, ...ELSEWHERE });
    assert.equal(treeMatchesLock(dir), null, 'no record of its own: fall back to mtime');
    tree(A);
    assert.equal(treeMatchesLock(dir), true, 'the root entry and another platform\'s optionals are not the tree\'s');
    tree({ ...A, 'node_modules/a': { ...A['node_modules/a'], version: '1.2.4' } });
    assert.equal(treeMatchesLock(dir), false, 'the tree holds a different version of a package');
    tree({});
    assert.equal(treeMatchesLock(dir), false, 'the lock requires a package the tree does not hold');
    tree({ ...A, 'node_modules/sneaked-in': { version: '9.9.9' } });
    assert.equal(treeMatchesLock(dir), false, 'the tree holds a package the lock does not name');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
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
  // One transcript carrying all three cross-boundary findings — the toolchain, the lockfile, the
  // node floor — because separate cases assert that each line exists, not that the order between
  // them is the order they block in. A missing lockfile suppresses the tree finding (it has its own
  // case above, and would be a fix that cannot work here), so the tree is not in this list.
  assert.deepEqual(
    diagnose(
      facts({
        installed: { node: '22.23.5', jj: null, actionlint: '1.7.12' },
        lockfilePresent: false,
        nodeModulesMtime: null,
        lockMtime: null,
        nodeVersion: 'v22.12.0',
      }),
    ).fatal,
    [
      'jj is not installed — run: mise install',
      'package-lock.json is missing — mise run setup cannot install; restore it from the repo',
      'node v22.12.0 is below the declared floor >=22.18.0 — run: mise install',
    ],
    'the toolchain, then the lockfile, then the node floor — in that order',
  );
});

test('the tree finding sits between the lockfile and the node floor', () => {
  // The ordering case above cannot cover this leg: a missing lockfile suppresses the tree finding,
  // so a transcript carrying every finding is impossible. Here the lockfile is present and the tree
  // is stale, which pins where the tree lands relative to the node floor rather than only that the
  // line exists somewhere.
  assert.deepEqual(
    diagnose(
      facts({ lockfilePresent: true, nodeModulesMtime: 50, lockMtime: 100, nodeVersion: 'v22.12.0' }),
    ).fatal,
    [
      'node_modules is older than package-lock.json — run: mise run setup',
      'node v22.12.0 is below the declared floor >=22.18.0 — run: mise install',
    ],
    'the stale tree, then the node floor — in that order',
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

test('a mise that cannot be asked says why, rather than "nothing installed"', () => {
  // The four shapes `spawnSync` answers with, each of which has to read as a toolchain nobody
  // judged: `{}` here would print three confident `is not installed — run: mise install` lines
  // for a reader whose real problem is mise itself.
  assert.deepEqual(interpretListing({ error: new Error('spawnSync mise ENOENT') }), {
    listing: null,
    problem: 'spawnSync mise ENOENT',
  });
  assert.deepEqual(interpretListing({ status: 2, stdout: '', stderr: 'mise: unknown flag\na usage dump\n' }), {
    listing: null,
    problem: 'mise: unknown flag',
  });
  assert.deepEqual(interpretListing({ status: 3, stdout: '', stderr: '' }), {
    listing: null,
    problem: 'exit 3',
  });
  assert.deepEqual(interpretListing({ status: 0, stdout: 'not json', stderr: '' }), {
    listing: null,
    problem: 'its output was not JSON',
  });
  assert.deepEqual(interpretListing({ status: 0, stdout: '{"node": []}', stderr: '' }), {
    listing: { node: [] },
    problem: null,
  });
});
test('a mise killed by a signal names the signal, not `exit null`', () => {
  // A signalled child has no exit code at all, so the fallback used to read `exit null` —
  // the one piece of information the reader needs was the one the message dropped.
  assert.deepEqual(interpretListing({ status: null, signal: 'SIGKILL', stdout: '', stderr: '' }), {
    listing: null,
    problem: 'killed by SIGKILL',
  });
});
