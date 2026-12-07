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
  assert.deepEqual(pins, { node: '24', jj: '0.47.1', jactionlint: '2.7.0', shellcheck: '0.11.0' });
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
      // A pin may be a minor (`node = "24"`), so the lock's resolved version only has to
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
  // Widened once the documentation pass caught up with the loop: the docs taught `npm install`
  // when this assertion was written, so it could only read what the loop itself declares. A
  // reader now follows these files, so a non-frozen install in one of them is the same defect
  // this test exists to catch. Dated specs (docs/superpowers/specs/**) are history and are
  // pinned by the test below; the skills under packages/pi-superpowers-plus/skills/** are
  // generic consumer prose about someone else's project, so neither is read here.
  const docs = [
    'README.md',
    'AGENTS.md',
    ...readdirSync(join(REPO, 'packages'))
      .flatMap((dir) => ['README.md', 'CONTRIBUTING.md', 'AGENTS.md'].map((name) => join('packages', dir, name)))
      .filter((path) => existsSync(join(REPO, path))),
    ...readdirSync(join(REPO, 'docs'))
      .filter((name) => name.endsWith('.md'))
      .map((name) => join('docs', name)),
  ];
  const spoken = [
    read('mise.toml'),
    JSON.stringify(JSON.parse(read('package.json'))),
    ...docs.map(read),
  ].join('\n');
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

// Every `run:` block in the workflow, whether the command sits on the key's own line
// (`- run: mise run guards`) or under a block scalar (`run: |`). A line walk, not a regex:
// only the indentation says where one step's block ends and the next one begins.
const runBlocks = (yaml) => {
  const lines = yaml.split('\n');
  const blocks = [];
  for (let i = 0; i < lines.length; i += 1) {
    const key = lines[i].match(/^(\s*)(?:-\s+)?run:[ \t]*(.*)$/);
    if (!key) continue;
    const [, indent, first] = key;
    const body = [first];
    if (/^\|[-+\d]*$/.test(first.trim())) {
      for (let j = i + 1; j < lines.length; j += 1) {
        if (lines[j].trim() !== '' && lines[j].match(/^\s*/)[0].length <= indent.length) break;
        body.push(lines[j]);
      }
    }
    blocks.push(body.join('\n').trim());
  }
  return blocks.filter((block) => block !== '');
};

test('CI drives mise, and installs no tool by hand', () => {
  const workflow = read('.github/workflows/ci.yml');
  // Three jobs, so at least three blocks; the old workflow's seven jobs each hand-installed
  // their own tool, which is what this floor used to count.
  const blocks = runBlocks(workflow);
  assert.ok(blocks.length >= 3, 'every job should have at least one run block');
  for (const body of blocks) {
    assert.match(body, /mise run [A-Za-z0-9:._-]+/, 'a run block must drive a mise task: ' + body.trim());
  }
  for (const forbidden of ['actions/setup-node', 'npm ci', 'npm install', 'npx ', 'curl ', 'sudo ']) {
    assert.ok(!workflow.includes(forbidden), 'the workflow still contains: ' + forbidden);
  }
  // Pinned to a commit SHA, with the tag left readable beside it: an unpinned `@v5` is a
  // moving target, and a bare SHA is a mystery.
  assert.match(workflow, /jdx\/mise-action@[0-9a-f]{40} +# v5/);
  assert.match(workflow, /MISE_LOCKED: "1"/);
  assert.match(workflow, /version: "2026\.12\.2"/);
  // Counted under `jobs:` only: the `on:` block has two-space keys of its own (`push:`),
  // which are triggers, not jobs.
  const jobSection = workflow.slice(workflow.indexOf('\njobs:\n'));
  const jobs = jobSection
    .split('\n')
    .filter((line) => /^  [a-z][a-z-]*:$/.test(line))
    .map((line) => line.trim());
  assert.deepEqual(jobs, ['gates-list:', 'guards:', 'package-gates:'], 'three jobs, not seven');
});

// The documents that describe the developer loop, each of which a reader acts on. Dated specs
// (docs/superpowers/specs/**) are history and are pinned by the test above; the skills under
// packages/pi-superpowers-plus/skills/** are generic consumer prose about someone else's
// project, so neither is in this list.
const DOCS = [
  'README.md', 'AGENTS.md',
  'packages/pi-subagents/README.md', 'packages/pi-subagents/CONTRIBUTING.md',
  'packages/pi-subagents/AGENTS.md', 'packages/pi-subagents/SECURITY.md',
  'packages/pi-superpowers-plus/README.md', 'packages/pi-superpowers-plus/CONTRIBUTING.md',
  'packages/pi-beads/README.md',
  'docs/pi-subagents-local-patch.md',
];
test('every mise run in the docs names a task that exists', () => {
  const tasks = taskNames(read('mise.toml'));
  for (const doc of DOCS) {
    for (const [, name] of read(doc).matchAll(/mise run ([A-Za-z0-9:._-]+)/g)) {
      assert.ok(tasks.includes(name), doc + ' names mise run ' + name + ', which is not a task');
    }
  }
});
test('no doc tells a reader to install or test with npm', () => {
  for (const doc of DOCS) {
    read(doc).split('\n').forEach((line, index) => {
      if (line.includes('gate: "npm test"')) return;   // the agent() example, not an instruction
      const hit = line.match(/\bnpm (install|ci|run|test|--workspace)\b/);
      assert.equal(hit, null, doc + ':' + (index + 1) + ' still names npm: ' + line.trim());
    });
  }
});
