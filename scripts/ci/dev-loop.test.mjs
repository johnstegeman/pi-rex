// scripts/ci/dev-loop.test.mjs
// Pins the loop itself. `mise.toml` is now the only statement of the toolchain, so a pin
// dropped from it, a "latest" that stops locking, or an experimental setting removed makes
// the developer loop and CI quietly stop matching what the repo claims. This reads the
// committed files — no network, no mise invocation, no dependencies — the way
// `manifest.test.mjs` reads `package.json`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import { tableBody, tableEntries, taskNames, toolPins } from './mise-toml.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (path) => readFileSync(join(REPO, path), 'utf8');

// The lines a `run = '''…'''` block scalar actually executes, in order, comments and blank lines
// dropped: `tableBody` keeps the `run =` key and the closing quotes, and those are not commands.
const runLines = (toml, task) => {
  const lines = tableBody(toml, `tasks.${task}`).split('\n');
  const open = lines.findIndex((line) => line.trim() === "run = '''");
  assert.notEqual(open, -1, task + ' has no run block');
  const close = lines.findIndex((line, index) => index > open && line.trim() === "'''");
  assert.notEqual(close, -1, task + "'s run block is never closed");
  return lines
    .slice(open + 1, close)
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'));
};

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
  // Leading whitespace is tolerated so the assertion survives a lock written with indented
  // tables; the trade is that a *nested* `[[tools.x]]` at any depth would count — mise's writer
  // emits them flush left, so today it cannot.
  const names = [...read('mise.lock').matchAll(/^\s*\[\[tools\.([^\]]+)\]\]\s*$/gm)]
    .map((m) => m[1])
    .sort();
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
      new RegExp('^version = "' + pin.replace(/\./g, '\\.') + '(\\.[0-9]+)*"$', 'm'),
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

test('guards is pinned line for line, and check still delegates to it', () => {
  // The whole loop rests on one claim: a new guard cannot be missed from `check`. That holds only
  // while `check` delegates to `guards` and `guards` still runs every guard — and it was the one
  // claim nothing tested: deleting a line from `guards` left every suite and the whole gate green.
  // A new guard now costs an edit here too, which is the point.
  assert.deepEqual(runLines(read('mise.toml'), 'guards'), [
    'set -e',
    'node --test scripts/ci/check-deps-mirror.test.mjs',
    'node scripts/ci/check-deps-mirror.mjs',
    'node --test scripts/ci/mise-toml.test.mjs',
    'node --test scripts/ci/doctor.test.mjs',
    'node --test scripts/ci/dev-loop.test.mjs',
    'node scripts/ci/manifest.test.mjs',
    'node --test scripts/ci/package-gate.test.mjs',
    'node --test scripts/ci/no-vcs-writes.test.mjs',
    'node scripts/ci/no-vcs-writes.mjs',
    'jactionlint .github/workflows/*.yml',
  ]);
  assert.deepEqual(runLines(read('mise.toml'), 'check'), [
    'set -e',
    'PATH="${MISE_INSTALLS_DIR}/bin:${__MISE_ORIG_PATH:-$PATH}" mise run guards',
    'node scripts/ci/package-gate.mjs --all',
  ]);
});

test('the AGENTS.md task table names every task, so it cannot rot', () => {
  // The table is hand-kept and had already missed `gate:list`. A generated second copy of it would
  // be another thing to drift, so instead the table is pinned to the task list it describes.
  // A *table row*, not a mention: six of the task names also appear in the prose around the table,
  // so a looser match would keep passing after the row it pins was deleted.
  const agents = read('AGENTS.md');
  for (const task of taskNames(read('mise.toml'))) {
    const escaped = task.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      agents,
      new RegExp('^\\| `mise run ' + escaped + '(?![A-Za-z0-9:._-])', 'm'),
      'AGENTS.md has no table row for mise run ' + task,
    );
  }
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
  // reader now follows these files — the same walked set the tests at the bottom of this file
  // read — so a non-frozen install in one of them is the same defect this test exists to catch.
  const spoken = [
    read('mise.toml'),
    JSON.stringify(JSON.parse(read('package.json'))),
    ...DOCS.map(read),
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

// One job of the workflow, from its two-space key to the next line dedented to a key or the file
// root: the same indentation walk `runBlocks` and `stepOf` do.
const jobOf = (yaml, name) => {
  const start = yaml.indexOf(`\n  ${name}:\n`);
  assert.notEqual(start, -1, `the workflow has no job "${name}"`);
  const rest = yaml.slice(start + 1);
  const end = rest.slice(1).search(/\n {0,2}\S/);
  return end === -1 ? rest : rest.slice(0, end + 1);
};

test('CI drives mise, and installs no tool by hand', () => {
  const workflow = read('.github/workflows/ci.yml');
  // Three jobs, so at least three blocks; the old workflow's seven jobs each hand-installed
  // their own tool, which is what this floor used to count.
  const blocks = runBlocks(workflow);
  assert.ok(blocks.length >= 3, 'every job should have at least one run block');
  for (const body of blocks) {
    assert.match(body, /mise run [A-Za-z0-9:._-]+/, 'a run block must drive a mise task: ' + body.trim());
    // *Only* a mise task, plus shell plumbing: a block that drives one and then hand-runs `npm
    // install` of its own is the workflow this test exists to forbid. The one exception is pinned
    // to its exact text below — the inventory step parses the task's own stdout with `node -e`,
    // installs nothing, and has its own test.
    const withoutTheParse = body.replace(/^\s*node -e 'JSON\.parse\(process\.argv\[1\]\)' "\$packages"$/m, '');
    assert.doesNotMatch(
      withoutTheParse,
      /^\s*(?:node|npm|npx|curl|wget|sudo|apt-get|brew)\b/m,
      'a run block may not run a command of its own: ' + body.trim(),
    );
  }
  for (const forbidden of ['actions/setup-node', 'npm ci', 'npm install', 'npx ', 'curl ', 'sudo ']) {
    assert.ok(!workflow.includes(forbidden), 'the workflow still contains: ' + forbidden);
  }
  // Pinned to a commit SHA, with the tag left readable beside it: an unpinned `@v5` is a
  // moving target, and a bare SHA is a mystery.
  assert.match(workflow, /jdx\/mise-action@[0-9a-f]{40} +# v5/);
  // One pinned checkout per job, and every one of them keeps its credentials out of the tree: a
  // count catches a job added without either, which a presence match cannot.
  assert.equal([...workflow.matchAll(/actions\/checkout@[0-9a-f]{40} +# v4/g)].length, 3, 'one pinned checkout per job');
  assert.equal(
    [...workflow.matchAll(/^\s*persist-credentials: false$/gm)].length,
    3,
    'every checkout keeps its credentials out of the tree',
  );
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
  // And *which* task each job runs, so a swap between the two is a failure here rather than a
  // pipeline that lints nothing and gates packages with the repo guards.
  const guardsJob = jobOf(jobSection, 'guards');
  const gateJob = jobOf(jobSection, 'package-gates');
  assert.match(guardsJob, /^ +- run: mise run guards$/m);
  assert.doesNotMatch(guardsJob, /test:package/, 'the guards job runs no package suite');
  assert.match(gateJob, /^ +- run: mise run test:package \$\{\{ matrix\.package \}\}$/m);
  assert.doesNotMatch(gateJob, /mise run guards/, 'the package job runs the guard set once, in its own job');
});

// One step of the workflow, from its `- name:` to the next line dedented to job or file level: only
// the indentation says where a step ends, the same walk `runBlocks` does.
const stepOf = (yaml, name) => {
  const start = yaml.indexOf(`- name: ${name}`);
  assert.notEqual(start, -1, `the workflow has no step named "${name}"`);
  const rest = yaml.slice(start);
  const end = rest.slice(1).search(/\n {0,4}\S/);
  return end === -1 ? rest : rest.slice(0, end + 1);
};

test('the matrix inventory step prints JSON and installs nothing first', () => {
  // `$GITHUB_OUTPUT` reads the task's stdout verbatim, and on a cold runner — every CI runner, since
  // `node_modules` is never cached — the first `mise run` triggers `[deps.npm]`, whose install lines
  // land in that same stdout. Three lines where the matrix expects JSON is a red pipeline whose
  // error names `fromJSON`, not the pollution. `--no-deps` keeps the value to the array, and the
  // parse makes any future pollution fail here, in the step, rather than in the matrix expression.
  const step = stepOf(read('.github/workflows/ci.yml'), 'List gated packages');
  assert.match(step, /mise run --no-deps gate:list/);
  assert.doesNotMatch(
    step,
    /mise run gate:list/,
    'without --no-deps the install lands in the value',
  );
  assert.match(step, /JSON\.parse/, 'a polluted value must fail this step');
  assert.match(step, />> "\$GITHUB_OUTPUT"/);
});

// The prose a reader of this repo acts on: the root documents, the repo's own `docs/`, and — for
// each package — the `*.md` at its root plus everything under its `docs/`. Walked, never listed:
// a hand-kept set is how `packages/pi-superpowers-plus/ROADMAP.md` went on telling readers
// `npm test` while the loop had not used it for months. Out of scope by construction, each for a
// reason: `skills/` and `agent-templates/` are generic consumer prose about someone else's project,
// `examples/` and `test/fixtures/` are sample and test data, vendored `node_modules` is not this
// repo's writing, and `CHANGELOG.md` is release history — it records what a command was called the
// day it shipped, exactly like the dated specs pinned above.
const packageDocs = (pkg) => {
  const dir = join(REPO, 'packages', pkg);
  const docsDir = join(dir, 'docs');
  const underDocs = existsSync(docsDir)
    ? readdirSync(docsDir, { recursive: true })
        .filter((name) => name.endsWith('.md'))
        .map((name) => join('packages', pkg, 'docs', name))
    : [];
  return [
    // `withFileTypes`, so a stray file beside the documents — a `.DS_Store`, an editor's
    // swap file — is skipped rather than read as a package whose directory does not exist:
    // `readdirSync` on `packages/.DS_Store` is an ENOTDIR crash, not a readable failure.
    ...readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'CHANGELOG.md')
      .map((entry) => join('packages', pkg, entry.name)),
    ...underDocs,
  ];
};
// A directory, or a symlink that resolves to one: a linked package is still a package, and the walk
// must read its documents rather than drop them silently. A link to nothing is not a package —
// `throwIfNoEntry: false` says so instead of turning the walk into a crash.
const isPackageDirectory = (dir) => (entry) =>
  entry.isDirectory() ||
  (entry.isSymbolicLink() &&
    statSync(join(dir, entry.name), { throwIfNoEntry: false })?.isDirectory() === true);
const DOCS = [
  'README.md',
  'AGENTS.md',
  ...readdirSync(join(REPO, 'docs'), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.md'))
    .map((entry) => join('docs', entry.name)),
  ...readdirSync(join(REPO, 'packages'), { withFileTypes: true })
    .filter(isPackageDirectory(join(REPO, 'packages')))
    .map((entry) => entry.name)
    .flatMap(packageDocs),
].sort();

test('the doc rule reads every package document, not a hand-kept handful', () => {
  // The canary for the walk: these two are what the old list left out — a package's roadmap and a
  // package's `docs/` — so a future narrowing back to README/CONTRIBUTING fails here.
  assert.ok(
    DOCS.includes('packages/pi-superpowers-plus/ROADMAP.md'),
    'every *.md at a package root is read: ' + DOCS.join(', '),
  );
  assert.ok(
    DOCS.includes('packages/pi-subagents/docs/workflows.md'),
    'every *.md under a package docs/ is read: ' + DOCS.join(', '),
  );
});
test('a linked package directory is read, not silently dropped', () => {
  // `entry.isDirectory()` is false for a symlink, so a package reached through one would vanish
  // from the walk with nothing reported — the same silent narrowing the DOCS canary exists to
  // catch, one level down. A link to nothing is not a package, and must not crash the walk.
  const root = mkdtempSync(join(tmpdir(), 'dev-loop-doc-walk-'));
  // The link's target lives outside the walked directory, so the only directory the walk can see
  // twice is the one it reaches through the link.
  const target = mkdtempSync(join(tmpdir(), 'dev-loop-doc-walk-target-'));
  try {
    mkdirSync(join(root, 'real-package'));
    symlinkSync(target, join(root, 'linked-package'));
    symlinkSync(join(root, 'gone'), join(root, 'broken-link'));
    writeFileSync(join(root, 'notes.md'), '');
    const names = readdirSync(root, { withFileTypes: true })
      .filter(isPackageDirectory(root))
      .map((entry) => entry.name)
      .sort();
    assert.deepEqual(names, ['linked-package', 'real-package']);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(target, { recursive: true, force: true });
  }
});
test('every mise run in the docs names a task that exists', () => {
  const tasks = taskNames(read('mise.toml'));
  for (const doc of DOCS) {
    for (const [, name] of read(doc).matchAll(/mise run ([A-Za-z0-9:._-]+)/g)) {
      assert.ok(tasks.includes(name), doc + ' names mise run ' + name + ', which is not a task');
    }
  }
});
// An npm command that is not this repo's: a `gate` takes a command handed to a child agent to run in
// *its* project — `gate: "npm test"` in the `agent()` docs, and the quotes of what a user says
// around it — and a blockquote is somebody talking rather than an instruction to the reader.
//
// Structural, not "the line mentions a gate": a line with the word `gate` in it is not thereby
// somebody else's — "The gate runs `npm test` for you" is an instruction to this repo's reader, and
// it is exactly what a bare `\bgate\s*:` waved through.
//
// A quote is read by *position*, not by a "quoted npm command" pattern: an exemption for a line that
// merely contains one applied to the whole line, so `Put "npm test" in your CI config.` and
// `- run: "npm ci"` passed — the first is an instruction to this repo's reader with a phrase in
// quotes, the second a CI step. What separates the two kinds of quotation is what is *inside* it: a
// quotation that consists of a command is a command being handed to something (a CI step, a child
// agent's gate), and one that is a sentence is somebody talking (a user telling their agent what
// they want, which is what the workflows doc's table of utterances records). So the sentence is
// blanked before matching and the command is left in. Backticks deliberately stay: a backticked
// `npm test` in prose is this repo's own instruction wearing code formatting.
//
// The gate exemption is earned by the gate's *value*: a gate whose value is a command is a command
// handed to that child, so the line is prose about the child. `gate: "lint"` earns nothing —
// `Then set gate: "lint" and also run npm test.` still instructs this repo's reader.
const npmCommand = /\b(?:npm\s+(?:-\S+|i|install|ci|run|test|pack|publish|exec|init|link|ls)\b|npx\s)/;
const commandOnly = /^\s*(?:npm\s+(?:-\S+|i|install|ci|run|test|pack|publish|exec|init|link|ls)\b|npx\s)[^"]*$/;
const unquoted = (line) =>
  line.replace(/"([^"]*)"/g, (span, inner) => (commandOnly.test(inner) ? span : '""'));
const gateValue = /\bgate\s*:\s*(['"`])([^'"`]*)\1/g;
const gateCommand = (line) =>
  [...line.matchAll(gateValue)].some(([, , value]) => commandOnly.test(value));
const belongsToSomeoneElse = (line) => gateCommand(line) || /^\s*>/.test(line);

test('the npm rule reads what a line instructs, not what it quotes', () => {
  const namesNpm = (line) => !belongsToSomeoneElse(line) && npmCommand.test(unquoted(line));
  // The whole table, so this is measured once instead of re-derived by each reviewer: the lines a
  // reader of this repo acts on (true), and the commands handed to something else (false).
  for (const [line, expected] of [
    // An instruction carrying a phrase in quotes, and a CI step.
    ['Put "npm test" in your CI config.', true],
    ['- run: "npm ci"', true],
    // The gate exemption, narrowed: only a gate whose *value is a command* is somebody else's.
    ['- **Scripted workflows** — `agent()` also takes `gate: "npm test"` to verify a child', false],
    ["Recognize it by `gate: 'npm test'` on the fix agent.", false],
    ['`agent(prompt, { gate: "npm test" })` runs the command after the agent finishes', false],
    ['Then set gate: "lint" and also run npm test.', true],
    // Somebody talking, and this repo's own instruction wearing code formatting.
    ['| "fix the failing test until `npm test` passes" | a gate on the fix agent |', false],
    ['> npm test is what the loop did for months', false],
    ['The gate runs `npm test` for you', true],
    ['run npm ci at the root', true],
  ]) {
    assert.equal(namesNpm(line), expected, (expected ? 'must flag: ' : 'must not flag: ') + line);
  }
});

test('no doc tells a reader to install or test with npm', () => {
  // Every subcommand, so `npm i`, `npm -w` and `npm --prefix` are as loud as `npm ci`, and `npx`
  // too: the workflow check bans it for the same reason — `npx biome` resolves a stale cached
  // binary and reports a false green — so the document rule cannot be looser than the workflow one.
  for (const doc of DOCS) {
    read(doc).split('\n').forEach((line, index) => {
      if (belongsToSomeoneElse(line)) return;
      const hit = unquoted(line).match(npmCommand);
      assert.equal(hit, null, doc + ':' + (index + 1) + ' still names npm: ' + line.trim());
    });
  }
});
