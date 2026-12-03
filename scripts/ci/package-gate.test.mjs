// scripts/ci/package-gate.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PACKAGES_DIR, covers, discoverPackages, gateSteps, isGated, main, planRun, runGate, selectGate, summarize } from './package-gate.mjs';
import { EXPECTED_PACKAGES } from './packages.mjs';

// ---------- isGated ----------
test('isGated: only a non-empty test script counts', () => {
  assert.equal(isGated({ test: 'node --test' }), true);
  assert.equal(isGated({ test: '' }), false);
  assert.equal(isGated({ test: '   ' }), false);
  assert.equal(isGated({ build: 'tsc' }), false);
  assert.equal(isGated(undefined), false);
});

// ---------- covers ----------
test('covers: matches npm invocations, not other words or extended script names', () => {
  assert.equal(covers('npm test', 'test'), true);
  assert.equal(covers('npm run test', 'test'), true);
  assert.equal(covers('npm run typecheck && npm test', 'typecheck'), true);
  assert.equal(covers('npm run typecheck && npm test', 'test'), true);
  assert.equal(covers('biome check .', 'test'), false);
  assert.equal(covers('npm run test:coverage', 'test'), false);
  assert.equal(covers(undefined, 'test'), false);
});

// ---------- selectGate: the recorded composed-gate shapes of the seven real packages ----------
const SHAPES = [
  ['pi-superpowers-plus', { check: 'biome check .', test: 'biome check . && node test/a.test.mjs' }, 'npm run check && npm test'],
  ['hashline-edit', { check: 'biome check . && npm run typecheck && npm test', typecheck: 'tsc --noEmit', test: 'node --import tsx --test test/*.test.ts' }, 'npm run check'],
  ['statusline', { check: 'biome check . && npm run typecheck && npm test', typecheck: 'tsc --noEmit', test: 'node --import tsx --test test/statusline.test.ts' }, 'npm run check'],
  ['pi-subagents', { check: 'npm run lint && npm run typecheck && npm run test', lint: 'biome check src/ test/', typecheck: 'tsc --noEmit', test: 'vitest run' }, 'npm run check'],
  ['langfuse', { typecheck: 'tsc --noEmit', test: 'node --import tsx --test test/*.test.ts' }, 'npm run typecheck && npm test'],
  ['bifrost', { test: 'node --import tsx --test test/*.test.ts' }, 'npm test'],
  ['pi-beads', { test: 'node test/a.test.mjs && node test/b.test.mjs' }, 'npm test'],
];

for (const [name, scripts, expected] of SHAPES) {
  test(`selectGate: ${name} -> ${expected}`, () => {
    assert.equal(selectGate(scripts), expected);
  });
}

test('selectGate: a check that covers test but not typecheck is composed, not replaced', () => {
  assert.equal(
    selectGate({ check: 'npm test', typecheck: 'tsc --noEmit', test: 'x' }),
    'npm run typecheck && npm run check',
  );
});

test('selectGate: composing keeps steps a check performs beyond test', () => {
  const gate = selectGate({ check: 'biome check . && npm test', typecheck: 'tsc --noEmit', test: 'x' });
  assert.equal(gate, 'npm run typecheck && npm run check');
  assert.match(gate, /check/, 'the lint-bearing check script must still run');
});

test('selectGate: check that covers test with no typecheck script is used as-is', () => {
  assert.equal(selectGate({ check: 'npm test', test: 'x' }), 'npm run check');
});

test('selectGate: not gated -> null', () => {
  assert.equal(selectGate({ build: 'tsc' }), null);
});

// ---------- selectGate: exhaustive at-least-once property over the input space ----------
// The rule's whole input space is small enough to enumerate, so the invariant is proven rather
// than spot-checked. Each case asserts two independent things: the exact selected string, and
// the invariant that every declared script appears in it at least once.
const CHECK_FIXTURES = {
  'test+tc': 'npm run typecheck && npm test', // invokes the test script AND the typecheck script
  testOnly: 'npm test', // invokes the test script only
  tcOnly: 'npm run typecheck', // invokes the typecheck script only
  neither: 'biome check .', // invokes neither
};

const GATE_CASES = [
  { n: 1, label: 'no check, no typecheck', scripts: { test: 'node --test' }, expected: 'npm test' },
  {
    n: 2,
    label: 'no check, typecheck declared',
    scripts: { typecheck: 'tsc --noEmit', test: 'node --test' },
    expected: 'npm run typecheck && npm test',
  },
  {
    n: 3,
    label: 'check covers test+typecheck, typecheck declared',
    scripts: { check: CHECK_FIXTURES['test+tc'], typecheck: 'tsc --noEmit', test: 'node --test' },
    expected: 'npm run check',
  },
  {
    n: 4,
    label: 'check covers test+typecheck, no typecheck script',
    scripts: { check: CHECK_FIXTURES['test+tc'], test: 'node --test' },
    expected: 'npm run check',
  },
  {
    n: 5,
    label: 'check covers test only, typecheck declared',
    scripts: { check: CHECK_FIXTURES.testOnly, typecheck: 'tsc --noEmit', test: 'node --test' },
    expected: 'npm run typecheck && npm run check',
  },
  {
    n: 6,
    label: 'check covers test only, no typecheck script',
    scripts: { check: CHECK_FIXTURES.testOnly, test: 'node --test' },
    expected: 'npm run check',
  },
  {
    n: 7,
    label: 'check covers typecheck only, typecheck declared',
    scripts: { check: CHECK_FIXTURES.tcOnly, typecheck: 'tsc --noEmit', test: 'node --test' },
    expected: 'npm run check && npm test',
  },
  {
    n: 8,
    label: 'check covers neither, typecheck declared',
    scripts: { check: CHECK_FIXTURES.neither, typecheck: 'tsc --noEmit', test: 'node --test' },
    expected: 'npm run typecheck && npm run check && npm test',
  },
  {
    n: 9,
    label: 'check covers neither, no typecheck script',
    scripts: { check: CHECK_FIXTURES.neither, test: 'node --test' },
    expected: 'npm run check && npm test',
  },
  { n: 10, label: 'not gated', scripts: { build: 'tsc' }, expected: null },
  {
    n: 11,
    label: 'typecheck already invoked by the test script',
    scripts: { typecheck: 'tsc --noEmit', test: 'npm run typecheck && node --test' },
    expected: 'npm test',
  },
];

for (const { n, label, scripts, expected } of GATE_CASES) {
  test(`selectGate case ${n}: ${label}`, () => {
    const selected = selectGate(scripts);
    assert.equal(selected, expected, `case ${n} selected gate`);
    if (selected === null) return;

    // the invariant, asserted independently of the exact string above
    const { check, typecheck, test: testScript } = scripts;
    if (check) assert.ok(selected.includes('npm run check'), `case ${n}: declared check must run`);
    else assert.ok(selected.includes('npm test'), `case ${n}: the test script must run`);

    const typecheckCovered = (check && covers(check, 'typecheck')) || covers(testScript, 'typecheck');
    if (typecheck && !typecheckCovered) {
      assert.ok(selected.includes('npm run typecheck'), `case ${n}: declared typecheck must run`);
    }

    // the runner splits on ' && ' into npm-rooted argv; the rule must stay inside that vocabulary
    for (const argv of gateSteps(selected)) {
      assert.equal(argv[0], 'npm', `case ${n}: every step must be an npm invocation`);
    }
  });
}

// Known limitation, documented in the spec's "Residual limitation": coverage is inferred from
// script TEXT, so a script that merely mentions `npm test` counts as running it. This pins the
// current (accepted) behaviour so a change to it is deliberate rather than accidental.
test('selectGate: a textual false positive suppresses a step (known, documented limitation)', () => {
  assert.equal(
    selectGate({ check: 'echo npm test && biome check .', test: 'node --test' }),
    'npm run check',
  );
});

test('gateSteps: splits npm-only gates into argv arrays, one per step', () => {
  assert.deepEqual(gateSteps('npm test'), [['npm', 'test']]);
  assert.deepEqual(gateSteps('npm run check'), [['npm', 'run', 'check']]);
  assert.deepEqual(gateSteps('npm run typecheck && npm run check'), [
    ['npm', 'run', 'typecheck'],
    ['npm', 'run', 'check'],
  ]);
  for (const gate of ['npm test', 'npm run check', 'npm run typecheck && npm run check']) {
    assert.equal(gateSteps(gate)[0][0], 'npm');
  }
});

// Guard against manifest drift: assert the real packages/*, not a frozen copy.
  const gates = Object.fromEntries(discoverPackages(PACKAGES_DIR).map((pkg) => [pkg.name, pkg.gate]));
  // The keys come from EXPECTED_PACKAGES so a package added under packages/ cannot be pinned
  // here by nothing at all.
  assert.deepEqual(Object.keys(gates), [...EXPECTED_PACKAGES]);
  assert.deepEqual(gates, {
    'codemode-bootstrap': 'npm test',
    'pi-beads': 'npm test',
    'pi-subagents': 'npm run check',
    'pi-superpowers-plus': 'npm run check && npm test',
    'pi-vcs': 'npm test',
  });

// ---------- runGate: no gate is a failure, never a false PASS ----------
test('runGate: an un-gated package fails without running anything', () => {
  const dir = scratchPackages({ alpha: { scripts: { test: 'node -e "process.exit(0)"' } } });
  try {
    const result = runGate('ghost', { packagesDir: dir });
    assert.equal(result.status, 'FAIL');
    assert.match(result.output, /ghost/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- discoverPackages ----------
// A manifest written verbatim instead of JSON.stringify'd, so a test can plant a malformed file.
// A sentinel rather than a bare string: gatedPackages' values are already strings (test scripts),
// so "a string means raw" would collide there. `null` still means "no package.json at all".
const rawManifest = (text) => ({ raw: text });
const isRaw = (value) => typeof value === 'object' && value !== null && typeof value.raw === 'string';

function scratchPackages(pkgs) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-gate-'));
  for (const [name, manifest] of Object.entries(pkgs)) {
    mkdirSync(join(dir, name), { recursive: true });
    if (manifest === null) continue; // no package.json at all
    writeFileSync(join(dir, name, 'package.json'), isRaw(manifest) ? manifest.raw : JSON.stringify(manifest));
  }
  return dir;
}

test('discoverPackages: sorted, skips non-gated dirs and dirs without a manifest', () => {
  const dir = scratchPackages({
    zeta: { scripts: { test: 'npm test' } },
    ayu: { scripts: { build: 'tsc' } },
    empty: null,
    alpha: { scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } },
  });
  try {
    assert.deepEqual(
      discoverPackages(dir).map((p) => p.name),
      ['alpha', 'zeta'],
    );
    assert.equal(discoverPackages(dir)[0].gate, 'npm run typecheck && npm test');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverPackages: the real repo holds exactly the ported packages, stays sorted', () => {
  const names = discoverPackages(PACKAGES_DIR).map((p) => p.name);
  assert.deepEqual(names, [...EXPECTED_PACKAGES]);
  assert.deepEqual(names, [...names].sort());
});

// ---------- discovery: an unreadable manifest is one entry, never a thrown scan ----------
test('discoverPackages: a malformed manifest is an errored entry, not a thrown scan', () => {
  const dir = scratchPackages({ broken: rawManifest('{ "name": "broken", ') });
  try {
    const found = discoverPackages(dir);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'broken');
    assert.equal(found[0].gate, null);
    assert.match(found[0].error, /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverPackages: a malformed manifest leaves healthy neighbours unchanged', () => {
  const dir = scratchPackages({
    alpha: { scripts: { test: 'vitest run', typecheck: 'tsc --noEmit' } },
    broken: rawManifest('{ "name": "broken", '),
    zeta: { scripts: { test: 'npm test' } },
  });
  try {
    const found = discoverPackages(dir);
    assert.deepEqual(found.map((pkg) => pkg.name), ['alpha', 'broken', 'zeta']);
    assert.deepEqual(found.map((pkg) => pkg.gate), ['npm run typecheck && npm test', null, 'npm test']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverPackages: valid JSON of the wrong shape is errored, never dropped', () => {
  const dir = scratchPackages({
    array: rawManifest('[]'),
    empty: rawManifest(''),
    nul: rawManifest('null'),
    scalar: rawManifest('"nope"'),
    scriptsNotObject: rawManifest('{"name":"x","scripts":"biome check ."}'),
  });
  try {
    const found = discoverPackages(dir);
    assert.deepEqual(found.map((pkg) => pkg.name), ['array', 'empty', 'nul', 'scalar', 'scriptsNotObject']);
    assert.ok(found.every((pkg) => pkg.gate === null && typeof pkg.error === 'string'));
    assert.match(found.find((pkg) => pkg.name === 'scriptsNotObject').error, /"scripts" is not an object/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverPackages: a package.json that cannot be read is errored, not skipped', () => {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-gate-'));
  try {
    // A directory named package.json passes existsSync and fails readFileSync with EISDIR.
    mkdirSync(join(dir, 'unreadable', 'package.json'), { recursive: true });
    const found = discoverPackages(dir);
    assert.equal(found.length, 1);
    assert.equal(found[0].name, 'unreadable');
    assert.equal(found[0].gate, null);
    assert.match(found[0].error, /cannot read package\.json:/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('discoverPackages: a no-manifest directory and an ungated package still contribute nothing', () => {
  const dir = scratchPackages({
    gated: { scripts: { test: 'npm test' } },
    ungated: { scripts: { build: 'tsc' } },
    manifestless: null,
  });
  try {
    assert.deepEqual(discoverPackages(dir).map((pkg) => pkg.name), ['gated']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- planRun ----------
const GATED = [
  { name: 'alpha', dir: '/x/alpha', gate: 'npm test' },
  { name: 'beta', dir: '/x/beta', gate: 'npm test' },
];

// An inventory entry whose manifest could not be read: no gate, an error instead.
const INVENTORY = [
  { name: 'alpha', dir: '/x/alpha', gate: 'npm test' },
  { name: 'beta', dir: '/x/beta', gate: 'npm test' },
  { name: 'broken', dir: '/x/broken', gate: null, error: 'package.json is not valid JSON: nope' },
];

test('planRun: an unreadable manifest is errored, never runnable, even when quarantined', () => {
  const plan = planRun(INVENTORY, { broken: 'silence it - bead: pi-packages-zzz' });
  assert.deepEqual(plan.runnable, ['alpha', 'beta']);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.errored, [{ name: 'broken', error: 'package.json is not valid JSON: nope' }]);
  assert.equal(plan.rotWarnings.length, 1);
  assert.match(plan.rotWarnings[0], /broken is quarantined but is not a gated package/);
});

test('planRun: a broken manifest alone leaves the other buckets empty, not undefined', () => {
  const plan = planRun([INVENTORY[2]], {});
  assert.deepEqual(plan.runnable, []);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.rotWarnings, []);
  assert.deepEqual(plan.errored, [{ name: 'broken', error: 'package.json is not valid JSON: nope' }]);
});

test('planRun: splits runnable from skipped and flags quarantine rot', () => {
  const plan = planRun(GATED, { beta: 'known red - bead: pi-packages-zzz', ghost: 'stale - bead: pi-packages-yyy' });
  assert.deepEqual(plan.runnable, ['alpha']);
  assert.deepEqual(plan.skipped, [{ name: 'beta', reason: 'known red - bead: pi-packages-zzz' }]);
  assert.equal(plan.rotWarnings.length, 1);
  assert.match(plan.rotWarnings[0], /ghost/);
});

test('planRun: an empty quarantine map runs everything', () => {
  const plan = planRun(GATED, {});
  assert.deepEqual(plan.runnable, ['alpha', 'beta']);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.rotWarnings, []);
});

// ---------- summarize ----------
test('summarize: renders every status and counts only FAIL as failed', () => {
  const { lines, failed } = summarize([
    { name: 'alpha', status: 'PASS', gate: 'npm test', ms: 1234 },
    { name: 'beta', status: 'FAIL', gate: 'npm run check', ms: 99 },
    { name: 'gamma', status: 'SKIPPED', reason: 'known red - bead: pi-packages-zzz' },
  ]);
  assert.equal(failed, 1);
  assert.equal(lines.length, 3);
  assert.match(lines[0], /^PASS\s+alpha/);
  assert.match(lines[1], /^FAIL\s+beta/);
  assert.match(lines[2], /^SKIPPED\s+gamma/);
  assert.match(lines[2], /bead: pi-packages-zzz/);
});

test('summarize: a clean run is all-pass with failed = 0', () => {
  const { failed } = summarize([{ name: 'alpha', status: 'PASS', gate: 'npm test', ms: 1 }]);
  assert.equal(failed, 0);
});

test('summarize: an errored FAIL row renders its error and counts as failed', () => {
  const { lines, failed } = summarize([
    { name: 'alpha', status: 'PASS', gate: 'npm test', ms: 12 },
    { name: 'broken', status: 'FAIL', gate: null, ms: 0, error: 'package.json is not valid JSON: nope' },
  ]);
  assert.equal(failed, 1);
  assert.equal(lines.length, 2);
  assert.match(lines[1], /^FAIL\s+broken\b/);
  assert.ok(lines[1].includes('package.json is not valid JSON: nope'), lines[1]);
});


// ---------- process-level: the real script executed in a scratch repo ----------
// House pattern (see check-deps-mirror.test.mjs): the script resolves the repo root from
// its own location, so copy it into a scratch skeleton and run it with cwd = scratch.
const SCRIPT_SRC = new URL('./package-gate.mjs', import.meta.url);

// A dependency-free fixture installs with no network. `npm ci` needs a lockfile that
// matches package.json; this minimal v3 lock does. If npm ever rejects it, replace the
// writeFileSync with:
//   execFileSync('npm', ['install', '--package-lock-only', '--ignore-scripts'], { cwd: pkgDir })
const minimalLock = (name) =>
  JSON.stringify({ name, version: '1.0.0', lockfileVersion: 3, requires: true, packages: { '': { name, version: '1.0.0' } } });

function scratchRepo(pkgs) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-gate-repo-'));
  mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
  cpSync(SCRIPT_SRC, join(dir, 'scripts/ci/package-gate.mjs'));
  for (const [name, testScript] of Object.entries(pkgs)) {
    const pkgDir = join(dir, 'packages', name);
    mkdirSync(pkgDir, { recursive: true });
    if (isRaw(testScript)) {
      // No lockfile on purpose: if anything executed this package, npm would fail with a different
      // error than the parse error the tests assert on.
      writeFileSync(join(pkgDir, 'package.json'), testScript.raw);
      continue;
    }
    if (testScript === null) {
      writeFileSync(join(pkgDir, 'package.json'), JSON.stringify({ name, version: '1.0.0' }));
      continue;
    }
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', dependencies: {}, scripts: { test: testScript } }),
    );
    writeFileSync(join(pkgDir, 'package-lock.json'), minimalLock(name));
  }
  return dir;
}

function runCli(dir, args) {
  let stdout = '';
  let stderr = '';
  let code = 0;
  try {
    stdout = execFileSync('node', ['scripts/ci/package-gate.mjs', ...args], { cwd: dir, encoding: 'utf8' });
  } catch (err) {
    code = err.status ?? 1;
    stdout = err.stdout ?? '';
    stderr = err.stderr ?? '';
  }
  // `out` keeps the merged view the existing assertions were written against; `stdout` and `stderr`
  // are separate so a JSON payload can be parsed independently of the stderr signal.
  return { code, out: `${stdout}\n${stderr}`, stdout, stderr };
}

test('cli --all: a passing package exits 0 and prints PASS', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"' });
  try {
    const { code, out } = runCli(dir, ['--all']);
    assert.equal(code, 0);
    assert.match(out, /PASS\s+alpha/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --all: a failing package exits 1, prints FAIL and the output tail', () => {
  const dir = scratchRepo({ alpha: 'node -e "console.error(\'boom-marker\'); process.exit(3)"' });
  try {
    const { code, out } = runCli(dir, ['--all']);
    assert.equal(code, 1);
    assert.match(out, /FAIL\s+alpha/);
    assert.match(out, /boom-marker/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --all: a package with no lockfile fails rather than being skipped', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"' });
  rmSync(join(dir, 'packages/alpha/package-lock.json'));
  try {
    const { code, out } = runCli(dir, ['--all']);
    assert.equal(code, 1);
    assert.match(out, /FAIL\s+alpha/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --list --json: emits only the runnable names, as JSON', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"', beta: 'node -e "process.exit(0)"', gamma: null });
  try {
    const { code, out } = runCli(dir, ['--list', '--json']);
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(out.trim()), ['alpha', 'beta']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: an unknown package exits 2', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"' });
  try {
    const { code, out } = runCli(dir, ['nope']);
    assert.equal(code, 2);
    assert.match(out, /unknown package/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli: no arguments exits 2 with usage', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"' });
  try {
    const { code, out } = runCli(dir, []);
    assert.equal(code, 2);
    assert.match(out, /usage/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('the module never invokes npx in code', () => {
  const src = readFileSync(new URL('./package-gate.mjs', import.meta.url), 'utf8');
  const code = src
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
  assert.ok(!/\bnpx\b/.test(code), 'package-gate.mjs must not invoke npx in code (the header comment may explain why not)');
});

// ---------- direct-call seam: injected quarantine map covers the SKIPPED paths ----------
// `main` takes a `quarantined` map (defaulting to QUARANTINED). QUARANTINED is empty and a
// scratch-repo copy of the script can never populate it, so the one exclusion mechanism
// has no other regression protection. Drive main directly with an injected map instead.
function capture() {
  const out = [];
  const err = [];
  return { out, err, outFn: (line) => out.push(String(line)), errFn: (line) => err.push(String(line)) };
}

function gatedPackages(pkgs) {
  const dir = mkdtempSync(join(tmpdir(), 'pkg-gate-inject-'));
  for (const [name, testScript] of Object.entries(pkgs)) {
    const pkgDir = join(dir, name);
    mkdirSync(pkgDir, { recursive: true });
    if (isRaw(testScript)) {
      // No lockfile on purpose: if anything executed this package, npm would fail with a different
      // error than the parse error the tests assert on.
      writeFileSync(join(pkgDir, 'package.json'), testScript.raw);
      continue;
    }
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({ name, version: '1.0.0', scripts: { test: testScript } }),
    );
    writeFileSync(join(pkgDir, 'package-lock.json'), minimalLock(name));
  }
  return dir;
}

test('main --list: a quarantined package prints SKIPPED with its reason and no runnable line', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', beta: 'node -e "process.exit(0)"' });
  const cap = capture();
  try {
    const code = main(['--list'], {
      out: cap.outFn,
      err: cap.errFn,
      packagesDir: dir,
      quarantined: { beta: 'known red - bead: pi-packages-zzz' },
    });
    assert.equal(code, 0);
    assert.ok(cap.out.some((line) => /^SKIPPED beta\s+known red - bead: pi-packages-zzz$/.test(line)), cap.out.join('\n'));
    assert.ok(cap.out.some((line) => /^alpha\s/.test(line)), 'the healthy package still prints its gate');
    assert.ok(!cap.out.some((line) => /^beta\s/.test(line)), 'beta must not appear as a runnable line');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --list --json: the quarantined name is omitted from the runnable array', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', beta: 'node -e "process.exit(0)"' });
  const cap = capture();
  try {
    const code = main(['--list', '--json'], {
      out: cap.outFn,
      err: cap.errFn,
      packagesDir: dir,
      quarantined: { beta: 'known red - bead: pi-packages-zzz' },
    });
    assert.equal(code, 0);
    assert.deepEqual(JSON.parse(cap.out[0]), ['alpha']);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --all: a quarantined package is a SKIPPED row, the healthy one still runs, exit 0', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', beta: 'node -e "process.exit(0)"' });
  const cap = capture();
  try {
    const code = main(['--all'], {
      out: cap.outFn,
      err: cap.errFn,
      packagesDir: dir,
      quarantined: { beta: 'known red - bead: pi-packages-zzz' },
    });
    assert.equal(code, 0);
    assert.ok(cap.out.some((line) => /^PASS\s+alpha/.test(line)), cap.out.join('\n'));
    assert.ok(cap.out.some((line) => /^SKIPPED\s+beta/.test(line)), cap.out.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main: a stale quarantine key names no gated package and produces a rot WARNING on stderr', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"' });
  const cap = capture();
  try {
    const code = main(['--list'], {
      out: cap.outFn,
      err: cap.errFn,
      packagesDir: dir,
      quarantined: { ghost: 'stale - bead: pi-packages-yyy' },
    });
    assert.equal(code, 0);
    assert.ok(cap.err.some((line) => /^WARNING:.*ghost/.test(line)), cap.err.join('\n'));
    assert.equal(cap.out.length, 1, 'the healthy package is still listed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------- an unreadable manifest is a FAIL in every mode ----------
const BROKEN = rawManifest('{ "name": "broken", ');

test('runGate: a broken manifest fails without executing anything', () => {
  const dir = scratchPackages({ broken: BROKEN });
  try {
    const result = runGate('broken', { packagesDir: dir });
    assert.equal(result.status, 'FAIL');
    assert.equal(result.gate, null);
    assert.match(result.output, /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --list: an unreadable manifest is a FAIL line naming the error, exit 1', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', broken: BROKEN });
  const cap = capture();
  try {
    const code = main(['--list'], { out: cap.outFn, err: cap.errFn, packagesDir: dir });
    assert.equal(code, 1);
    assert.ok(cap.out.some((line) => /^alpha\s+npm test$/.test(line)), cap.out.join('\n'));
    assert.ok(
      cap.out.some((line) => /^FAIL broken\s+package\.json is not valid JSON/.test(line)),
      cap.out.join('\n'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --list --json: the broken package is on stderr and the payload stays a bare array', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', broken: BROKEN });
  const cap = capture();
  try {
    const code = main(['--list', '--json'], { out: cap.outFn, err: cap.errFn, packagesDir: dir });
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(cap.out[0]), ['alpha']);
    assert.ok(
      cap.err.some((line) => /^FAIL broken\s+package\.json is not valid JSON/.test(line)),
      cap.err.join('\n'),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --list --json: a lone broken package yields an empty array and exit 1', () => {
  const dir = gatedPackages({ broken: BROKEN });
  const cap = capture();
  try {
    const code = main(['--list', '--json'], { out: cap.outFn, err: cap.errFn, packagesDir: dir });
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(cap.out[0]), []);
    assert.ok(cap.err.some((line) => /^FAIL broken/.test(line)), cap.err.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main --all: the broken package is a FAIL row and the healthy package still runs', () => {
  const dir = gatedPackages({ alpha: 'node -e "process.exit(0)"', broken: BROKEN });
  const cap = capture();
  try {
    const code = main(['--all'], { out: cap.outFn, err: cap.errFn, packagesDir: dir });
    assert.equal(code, 1);
    assert.ok(cap.out.some((line) => /^PASS\s+alpha/.test(line)), cap.out.join('\n'));
    // The summary row is a padded table line ("FAIL broken  0ms  <detail>"), so the detail is not
    // adjacent to the name.
    assert.ok(
      cap.out.some((line) => /^FAIL\s+broken\b.*package\.json is not valid JSON/.test(line)),
      cap.out.join('\n'),
    );
    assert.ok(cap.err.some((line) => /--- broken output tail ---/.test(line)), cap.err.join('\n'));
    assert.ok(cap.err.some((line) => /not valid JSON/.test(line)), cap.err.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('main: a named broken package fails with the parse error, not a bogus null command', () => {
  const dir = gatedPackages({ broken: BROKEN });
  const cap = capture();
  try {
    const code = main(['broken'], { out: cap.outFn, err: cap.errFn, packagesDir: dir });
    assert.equal(code, 1);
    assert.ok(cap.out.some((line) => /^FAIL\s+broken/.test(line)), cap.out.join('\n'));
    assert.ok(!cap.err.some((line) => /unknown package/.test(line)), cap.err.join('\n'));
    assert.ok(cap.err.some((line) => /not valid JSON/.test(line)), cap.err.join('\n'));
    assert.ok(!cap.err.some((line) => /ENOENT/.test(line)), cap.err.join('\n'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --all: a malformed manifest fails that package alone', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"', broken: BROKEN });
  try {
    const { code, out } = runCli(dir, ['--all']);
    assert.equal(code, 1);
    assert.match(out, /PASS\s+alpha/);
    assert.match(out, /FAIL\s+broken/);
    assert.match(out, /not valid JSON/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cli --list --json: the broken package is signalled without breaking the JSON', () => {
  const dir = scratchRepo({ alpha: 'node -e "process.exit(0)"', broken: BROKEN });
  try {
    const { code, stdout, stderr } = runCli(dir, ['--list', '--json']);
    assert.equal(code, 1);
    assert.deepEqual(JSON.parse(stdout.trim()), ['alpha']);
    assert.match(stderr, /FAIL broken/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});