// scripts/ci/manifest.test.mjs
// Guards the root package manifest against the vacuous pass the CI job's inline check
// allowed: that check iterated `pkg.pi?.[section] ?? []`, so a missing or empty `pi`
// block printed "manifest OK" while registering nothing.
//
// One invariant here is load-bearing: codemode-bootstrap must be the FIRST extension.
// It activates codemode, and every beads_* tool is codemode/deferred-exposed — move it
// later and all 23 tools go unreachable while a bare path-resolution check stays green.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EXPECTED_PACKAGES } from './packages.mjs';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
const SECTIONS = ['extensions', 'themes', 'skills', 'prompts'];

test('root manifest: the pi block exists', () => {
  assert.ok(
    pkg.pi && typeof pkg.pi === 'object' && !Array.isArray(pkg.pi),
    'package.json has no `pi` block, so nothing is registered and every registered-path check is vacuous',
  );
});

test('root manifest: every registered path resolves', () => {
  const registered = SECTIONS.flatMap((section) => {
    const paths = pkg.pi?.[section];
    if (paths === undefined) return [];
    assert.ok(Array.isArray(paths), `pi.${section} must be an array`);
    return paths.map((p) => [section, p]);
  });
  assert.ok(registered.length > 0, 'the manifest registers nothing, so resolution cannot be checked');
  const missing = registered.filter(([, p]) => typeof p !== 'string' || !existsSync(join(REPO_ROOT, p)));
  assert.deepEqual(missing, [], `pi.* paths do not exist: ${JSON.stringify(missing)}`);
});

test('root manifest: codemode-bootstrap is the first extension', () => {
  const extensions = pkg.pi?.extensions;
  assert.ok(
    Array.isArray(extensions) && extensions.length > 0,
    'pi.extensions is missing or empty, so extensions[0] cannot be pinned',
  );
  assert.equal(
    extensions[0],
    './packages/codemode-bootstrap/index.ts',
    'codemode-bootstrap must register first: it activates codemode, and every beads_* tool ' +
      '(12 inline + 11 deferred) is exposed through it — registered later, all 23 go unreachable',
  );
});

test('root manifest: the whole registered surface is pinned', () => {
  // `[0]` is the only load-bearing position (see above). This pins the REST so a path
  // dropped from the array — an extension that stops loading while every path-resolution
  // check stays green — is a red test instead of a session that quietly lost a tool. The
  // skills entry is pinned for the same reason.
  assert.deepEqual(
    pkg.pi?.extensions,
    [
      './packages/codemode-bootstrap/index.ts',
      './packages/pi-beads/src/index.ts',
      './packages/pi-beads/src/cost-tracking.ts',
      './packages/pi-subagents/src/index.ts',
      './packages/pi-vcs/src/index.ts',
      './packages/pi-superpowers-plus/extensions/set-phase.ts',
      './packages/pi-superpowers-plus/extensions/phase-commands.ts',
      './packages/pi-superpowers-plus/extensions/beads-molecule-widget.ts',
      './packages/pi-superpowers-plus/extensions/formula-seed.ts',
      './packages/pi-superpowers-plus/extensions/subagent-models.ts',
    ],
    'pi.extensions must register codemode-bootstrap, both pi-beads extensions, then pi-subagents, ' +
      'then pi-vcs, then the five pi-superpowers-plus extensions. ' +
      'Only [0] is load-bearing by position (the codemode activator has to come first); every ' +
      'entry is load-bearing by membership — a dropped one stops an extension from loading, ' +
      'with no failing path check to show it',
  );
  // The list and the registration cannot drift apart: a package added under packages/ but
  // never registered loads nothing, and every count-based check stays green.
  const registered = pkg.pi?.extensions ?? [];
  for (const name of EXPECTED_PACKAGES) {
    assert.ok(
      registered.some((path) => path.startsWith(`./packages/${name}/`)),
      `${name} is a package under packages/ but registers no extension path`
    );
  }
  assert.deepEqual(
    pkg.pi?.skills,
    ['./packages/pi-beads/skills', './packages/pi-superpowers-plus/skills'],
    'pi.skills must register the bundled beads and pi-superpowers-plus skill directories',
  );
});

test('root manifest: the divergence record the LOCAL PATCH comments point at exists', () => {
  // 28 `// LOCAL PATCH (pi-packages)` comments across packages/pi-subagents/src name this
  // file as where the divergence is described, and nothing else checks that it is there.
  assert.ok(
    existsSync(join(REPO_ROOT, 'docs/pi-subagents-local-patch.md')),
    'docs/pi-subagents-local-patch.md is the target of every `// LOCAL PATCH (pi-packages)` ' +
      'comment in packages/pi-subagents/src and must exist',
  );
});

test('root manifest: declares the node floor the packages need', () => {
  // All four packages import `.ts` sources directly (node 22 type stripping) and this root
  // gate runs them, so a wrong-node run must complain by version instead of failing with a
  // loader error that names no remedy. The floor is >=22.18.0 rather than >=22.6.0 because
  // pi-superpowers-plus declares >=22.18.0 and the root manifest is what loads its five `.ts`
  // entry files.
  assert.deepEqual(
    pkg.engines,
    { node: '>=22.18.0' },
    'package.json must declare engines.node >=22.18.0 (all four packages load .ts directly, ' +
      'and pi-superpowers-plus, whose five entries the root manifest registers, needs the higher ' +
      'floor)',
  );
});
