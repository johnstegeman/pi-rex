// scripts/ci/check-deps-mirror.test.mjs
// The gate resolves the repo root from its own file location, so every case copies the real script
// into a scratch repo skeleton and runs it there as a child process. That is the only way to prove
// the failure paths: the real repo has no package with runtime dependencies yet, so a run against
// it passes vacuously.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { EXPECTED_PACKAGES } from './packages.mjs';

// Normalised through `resolve`: `fileURLToPath` keeps the directory's trailing separator, which
// would make the containment check below compare against `…/feat-warm-ember//`.
const REPO_ROOT = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SCRIPT_SRC = new URL('./check-deps-mirror.mjs', import.meta.url);
const SCRIPT = 'scripts/ci/check-deps-mirror.mjs';

function run(cwd, env) {
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8', env: { ...process.env, ...(env ?? {}) } });
  } catch (e) {
    code = e.status ?? 1;
    out = e.stdout ? `${e.stdout}\n${e.stderr ?? ''}` : String(e.stderr ?? e);
  }
  return { code, out };
}

// `packages` maps a directory under packages/ to its `dependencies` object, to a raw manifest string
// (an unparseable one, or a full manifest for the non-runtime dependency kinds), or to `null` for a
// directory with no manifest at all.
// `rootManifest: null` omits the root manifest entirely; `omitPackagesDir` omits the packages/
// directory entirely (the scan has nowhere to look). `dirs` creates empty directories (relative to
// the scratch repo) — a `file:` spec's target has to exist as a directory, and `file` makes it a
// regular file instead. `borrowInstall: false` leaves the checkout's hoisted tree out, which is the
// only way to reach the gate's exit-2 path for an unresolvable `semver`.
function runInScratch({
  rootDeps,
  packages,
  rootManifest,
  omitPackagesDir,
  dirs = [],
  file,
  env,
  borrowInstall = true,
} = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'depmirror-'));
  mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
  if (rootManifest !== null) {
    writeFileSync(join(dir, 'package.json'), rootManifest ?? JSON.stringify({ name: 'root', dependencies: rootDeps }));
  }
  for (const [pkgDir, deps] of Object.entries(omitPackagesDir ? {} : (packages ?? {}))) {
    mkdirSync(join(dir, 'packages', pkgDir), { recursive: true });
    if (deps === null) continue;
    writeFileSync(
      join(dir, 'packages', pkgDir, 'package.json'),
      typeof deps === 'string' ? deps : JSON.stringify({ name: pkgDir, dependencies: deps }),
    );
  }
  for (const relative of dirs) mkdirSync(join(dir, relative), { recursive: true });
  if (file) writeFileSync(join(dir, file), "");
  // The scratch skeleton has no install, and the gate's one dependency (`semver`) has to come from
  // somewhere: it borrows the checkout's hoisted tree, which is exactly where a real run of the gate
  // finds it. Without a tree the gate exits 2 — honestly, and for every case at once.
  const installed = join(REPO_ROOT, 'node_modules');
  if (borrowInstall && existsSync(installed)) symlinkSync(installed, join(dir, 'node_modules'), 'dir');
  cpSync(SCRIPT_SRC, join(dir, SCRIPT));
  const result = run(dir, env);
  rmSync(dir, { recursive: true, force: true });
  return result;
}

const MIRRORED = { croner: '^10.0.1', nanoid: '^5.1.16' };

test('every dependency of every package mirrored: exit 0', () => {
  const { code, out } = runInScratch({
    rootDeps: MIRRORED,
    packages: { alpha: MIRRORED, bravo: { croner: '^10.0.1' } },
  });
  // The names ride along with the count, so a pass says which packages it saw.
  assert.match(out, /\(2 packages: alpha, bravo\)/);
  assert.equal(code, 0, out);
});

test('a dep missing from root fails with MISSING <package>/<dep>', () => {
  const { code, out } = runInScratch({
    rootDeps: { nanoid: '^5.1.16' },
    packages: { alpha: MIRRORED, bravo: { croner: '^10.0.1' } },
  });
  assert.equal(code, 1);
  assert.match(out, /MISSING alpha\/croner/);
  assert.match(out, /MISSING bravo\/croner/);
});

test('a root range narrower than the package range fails with NOT PERMITTED', () => {
  const { code, out } = runInScratch({
    rootDeps: { croner: '^9.0.0' },
    packages: { alpha: { croner: '>=9 <11' } },
  });
  assert.equal(code, 1);
  assert.match(out, /NOT PERMITTED alpha\/croner/);
});

test('a range at least as wide as the package range passes', () => {
  const { code, out } = runInScratch({
    rootDeps: { croner: '>=10' },
    packages: { alpha: { croner: '^10.0.1' } },
  });
  assert.equal(code, 0, out);
});

test('an invalid range fails with INVALID RANGE <package>/<dep>', () => {
  const { code, out } = runInScratch({
    rootDeps: { croner: 'not-a-range' },
    packages: { alpha: { croner: '^10.0.1' } },
  });
  assert.equal(code, 1);
  assert.match(out, /INVALID RANGE alpha\/croner/);
});

test('a non-semver range mirror passes when both sides name the same existing directory', () => {
  // Not textual equality: `file:` paths are relative to the manifest that declares them, so the
  // root spells the same directory `./vendor/vendored` and the package spells it `../vendor/vendored`.
  const { code, out } = runInScratch({
    rootDeps: { vendored: 'file:./packages/vendor/vendored' },
    packages: { alpha: { vendored: 'file:../vendor/vendored' } },
    dirs: ['packages/vendor/vendored'],
  });
  assert.equal(code, 0, out);
});

test('a `file:` target that does not exist fails, whatever the two strings say', () => {
  // The class this gate missed: two identical `file:../pi-vcs` strings compared equal, so the gate
  // passed while the root's copy of that spec resolved to a sibling of the repository. `npm install`
  // then creates the dependency as a symlink to nothing, and every import of the name fails later.
  const { code, out } = runInScratch({
    rootDeps: { pi_vcs_fixture: 'file:../pi_vcs_fixture' },
    packages: { alpha: { pi_vcs_fixture: 'file:../pi_vcs_fixture' } },
    dirs: ['packages/pi_vcs_fixture'],
  });
  assert.equal(code, 1, out);
  assert.match(out, /MISSING TARGET pi_vcs_fixture: "file:\.\.\/pi_vcs_fixture" resolves to .*\/pi_vcs_fixture, which does not exist/);
});

test('a `file:` target that is a file fails with the same named reason', () => {
  const { code, out } = runInScratch({
    rootDeps: { vendored: 'file:./vendor' },
    packages: { alpha: { vendored: 'file:../vendor' } },
    file: 'vendor',
  });
  assert.equal(code, 1, out);
  assert.match(out, /MISSING TARGET vendored: .* resolves to .*\/vendor, which is not a directory/);
});

test('two `file:` specs that name different directories do not mirror each other', () => {
  const { code, out } = runInScratch({
    rootDeps: { vendored: 'file:./vendor' },
    packages: { alpha: { vendored: 'file:../elsewhere' } },
    dirs: ['vendor', 'packages/elsewhere'],
  });
  assert.equal(code, 1, out);
  assert.match(out, /NOT PERMITTED alpha\/vendored: root .* resolves to .*\/vendor, package .* resolves to .*\/packages\/elsewhere/);
});

test('a local path on one side and a range on the other is refused', () => {
  const { code, out } = runInScratch({
    rootDeps: { vendored: '^1.0.0' },
    packages: { alpha: { vendored: 'file:../vendored' } },
    dirs: ['packages/vendored'],
  });
  assert.equal(code, 1, out);
  assert.match(out, /INVALID RANGE alpha\/vendored: .*one side is a local path/);
});

test('a dangling `file:` entry in the root alone fails, unmirrored', () => {
  // The root installs its own `dependencies` whether or not a package declares them — a dangling
  // one there is a broken `npm install` at the repo root, which is the documented install path.
  const { code, out } = runInScratch({
    rootDeps: { orphan: 'file:./nowhere' },
    packages: { alpha: {} },
  });
  assert.equal(code, 1, out);
  assert.match(out, /MISSING TARGET orphan: "file:\.\/nowhere" resolves to .*\/nowhere, which does not exist/);
});

test('an unmirrorable non-semver range fails with INVALID RANGE', () => {
  const { code, out } = runInScratch({
    rootDeps: { vendored: '^1.0.0' },
    packages: { alpha: { vendored: 'workspace:*' } },
  });
  assert.equal(code, 1);
  assert.match(out, /INVALID RANGE alpha\/vendored/);
});

test('unmirrored devDependencies and peerDependencies pass', () => {
  const { code, out } = runInScratch({
    rootDeps: {},
    packages: {
      alpha: JSON.stringify({
        name: 'alpha',
        dependencies: {},
        devDependencies: { vitest: '^3.0.0' },
        peerDependencies: { typebox: '*' },
      }),
    },
  });
  assert.equal(code, 0, out);
});

test('an unparseable package manifest exits 2 naming the manifest', () => {
  const { code, out } = runInScratch({
    rootDeps: MIRRORED,
    packages: { broken: '{ "name": "broken", ' },
  });
  assert.equal(code, 2);
  assert.match(out, /packages\/broken\/package\.json/);
});

test('a package manifest that is not a JSON object exits 2 naming the manifest', () => {
  const { code, out } = runInScratch({
    rootDeps: MIRRORED,
    packages: { broken: '[]' },
  });
  assert.equal(code, 2);
  assert.match(out, /packages\/broken\/package\.json is not a JSON object/);
});

test('a package manifest whose dependencies is not an object exits 2 naming the manifest', () => {
  for (const badDeps of [[], null, 10, 'croner']) {
    const { code, out } = runInScratch({
      rootDeps: MIRRORED,
      packages: { broken: JSON.stringify({ name: 'broken', dependencies: badDeps }) },
    });
    assert.equal(code, 2, out);
    assert.match(out, /packages\/broken\/package\.json "dependencies" is not an object/);
  }
});

test('a non-string dependency value exits 2 naming the manifest that carries it', () => {
  // Same value on both sides: only a textual match of two declared *string* ranges may pass, so a
  // numeric or null value is a mis-shaped manifest, not a mirror (semver coerces both to a range).
  const root = runInScratch({ rootDeps: { croner: 10 }, packages: { alpha: { croner: 10 } } });
  assert.equal(root.code, 2, root.out);
  assert.match(root.out, /package\.json "dependencies\.croner" is not a range string/);

  const pkg = runInScratch({ rootDeps: { croner: '^10.0.1' }, packages: { alpha: { croner: null } } });
  assert.equal(pkg.code, 2, pkg.out);
  assert.match(pkg.out, /packages\/alpha\/package\.json "dependencies\.croner" is not a range string/);
});

test('no packages directory exits 2 naming it', () => {
  const { code, out } = runInScratch({ rootDeps: MIRRORED, omitPackagesDir: true });
  assert.equal(code, 2);
  assert.match(out, /no packages directory at .*\/packages/);
});

test('a missing root manifest exits 2 naming it', () => {
  const { code, out } = runInScratch({
    rootManifest: null,
    packages: { alpha: MIRRORED },
  });
  assert.equal(code, 2);
  assert.match(out, /cannot read the root manifest at .*\/package\.json/);
});

test('a directory under packages/ with no manifest is not a package', () => {
  const { code, out } = runInScratch({
    rootDeps: MIRRORED,
    packages: { alpha: MIRRORED, notapackage: null },
  });
  assert.match(out, /\(1 package: alpha\)/);
  assert.equal(code, 0, out);
});

test('semver is a declared devDependency, and the gate names no NODE_PATH escape hatch', () => {
  // `semver` is the gate's only dependency, and the repo's one install has to bring it. The old
  // remedy was `npm install --no-save semver@^7 --prefix /tmp/depsmirror` plus a NODE_PATH export:
  // an instruction nobody could follow twice, and one that made the gate's own dependency the one
  // thing the gate could not check.
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.match(root.devDependencies.semver, /^\^7/);
  assert.doesNotMatch(readFileSync(new URL('./check-deps-mirror.mjs', import.meta.url), 'utf8'), /NODE_PATH/);
});

test("the root's pi-vcs entry is a file: spec into a declared workspace member", () => {
  // What the deleted CI probe (`Prove the root's pi-vcs entry installs and resolves`) asserted by
  // hand: a `file:` entry misspelled into a path outside the repository resolves to nothing, and
  // every later import fails naming no manifest. `npm ci` now proves the tree installs; this
  // proves the spec names the directory we meant.
  const root = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  const spec = root.dependencies['pi-vcs'];
  assert.match(spec, /^file:\.\//, 'the root installs pi-vcs from the tree, never from a registry');
  const target = resolve(REPO_ROOT, spec.slice('file:'.length));
  assert.ok(target.startsWith(REPO_ROOT + sep), 'the spec must not point outside the repository');
  assert.ok(existsSync(join(target, 'package.json')), 'the spec must resolve to a real package');
});

test('the real repo passes and reports every ported package', () => {
  const { code, out } = run(REPO_ROOT, {});
  assert.equal(code, 0, out);
  // The count alone would pass for three of anything; the names are the pin,
  // and they come from the one constant every real-repo pin shares.
  const reported = out.match(/\((\d+) packages?: ([^)]+)\)/);
  assert.ok(reported, `the OK line must report the count and the names: ${out}`);
  assert.equal(Number(reported[1]), EXPECTED_PACKAGES.length);
  assert.deepEqual(reported[2].split(',').map((name) => name.trim()), [...EXPECTED_PACKAGES]);
});

test('an unresolvable semver exits 2 with the one install that supplies it, on one line', () => {
  // The gate's only dependency, missing: that is the configuration error (exit 2), not a pass over
  // an empty scan — and the remedy is the repo's one install, because there is no second way to
  // provide `semver`. `err.message` for a failed require carries a three-line Require stack after
  // the reason, so this asserts the whole finding stays one line: a log reader reassembling a
  // message across three lines is exactly what the rest of this file is written to avoid.
  const { code, out } = runInScratch({
    rootDeps: MIRRORED,
    packages: { alpha: MIRRORED },
    borrowInstall: false,
  });
  assert.equal(code, 2, out);
  assert.match(out, /ERROR: semver is not resolvable \(/);
  assert.match(out, /mise run setup/);
  assert.doesNotMatch(out, /Require stack/);
  const reported = out.split('\n').filter((line) => line.startsWith('ERROR:'));
  assert.equal(reported.length, 1, `one finding, one line: ${out}`);
});
