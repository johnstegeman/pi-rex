// scripts/ci/no-vcs-writes.test.mjs
// The guard resolves the repo root from its own file location, so most cases copy the real script
// into a scratch repo skeleton and run it there as a child process — the same shape as
// check-deps-mirror.test.mjs, and the only way to prove the failure paths: the real repo is clean,
// so a run against it can only ever show the pass.
//
// Every fixture carries one harmless scanned file (`packages/probe/src/clean.ts`) so that a case
// testing a *different* root does not trip the "the scan found no files" configuration error.
//
// The one case that imports the guard instead of copying it is the jj command-list drift check: it
// needs `jjCommandsFromHelp` itself, and the guard's `main()` is behind an `import.meta` comparison
// so the import does not run a scan and call `process.exit`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const { JJ_COMMANDS, jjCommandsFromHelp } = await import('./no-vcs-writes.mjs');
const SCRIPT_SRC = new URL('./no-vcs-writes.mjs', import.meta.url);
const SCRIPT = 'scripts/ci/no-vcs-writes.mjs';
const CLEAN = 'export const nothing = 1;\n';

function run(cwd) {
  let out = '';
  let code = 0;
  try {
    out = execFileSync(process.execPath, [SCRIPT], { cwd, encoding: 'utf8' });
  } catch (e) {
    code = e.status ?? 1;
    out = `${e.stdout ?? ''}\n${e.stderr ?? ''}`;
  }
  return { code, out };
}

// `files` maps a repo-relative path to its content. A path whose content is `null` is created as a
// directory, so a case can make a scan root a file and prove the walk reports it as broken.
/** `files` whose paths are made unreadable after writing, so a broken scan can be proven. */
function runInScratch(files, { omitPackagesDir = false, sibling = null, probe = true, lock = [] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'novcswrites-'));
  if (!omitPackagesDir) {
    mkdirSync(join(dir, 'packages'), { recursive: true });
    if (probe) {
      mkdirSync(join(dir, 'packages/probe/src'), { recursive: true });
      writeFileSync(join(dir, 'packages/probe/src/clean.ts'), CLEAN);
    }
  }
  // The guard must not care what sits above the checkout: a stray `.jj` in a parent directory is
  // this workspace's own shape, and a guard that probed a VCS for its root would be fooled by it.
  if (sibling !== null) mkdirSync(join(dir, sibling), { recursive: true });
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    if (content === null) mkdirSync(join(dir, path), { recursive: true });
    else writeFileSync(join(dir, path), content);
  }
  for (const path of lock) chmodSync(join(dir, path), 0o000);
  mkdirSync(join(dir, 'scripts/ci'), { recursive: true });
  cpSync(SCRIPT_SRC, join(dir, SCRIPT));
  const result = run(dir);
  rmSync(dir, { recursive: true, force: true });
  return result;
}

// The fail set, one row per rule the acceptance criteria name. `match` is the finding line's
// discriminator: file, line, and the verb to use instead.
const FAIL_CASES = [
  {
    name: 'a mutating git command in a skill fails with file, line and the verb to use',
    files: { 'packages/x/skills/alpha/SKILL.md': 'Intro.\n\nRun `git commit -m "x"` to save.\n' },
    match: /packages\/x\/skills\/alpha\/SKILL\.md:3: git commit — use vcs commit instead/,
  },
  {
    name: 'a mutating git command in an agent template fails',
    files: { 'packages/x/agent-templates/t.md': 'git merge feature\n' },
    match: /packages\/x\/agent-templates\/t\.md:1: git merge — use vcs land instead/,
  },
  {
    name: 'a mutating git command in a model-facing source string fails',
    files: { 'packages/x/src/prompt.ts': 'export const p = "first, git add -A, then go";\n' },
    match: /packages\/x\/src\/prompt\.ts:1: git add — use vcs commit instead/,
  },
  {
    name: 'a mutating git command in an extensionless script fails',
    files: { 'scripts/alpha': '#!/bin/sh\ngit checkout -b feat\n' },
    match: /scripts\/alpha:2: git checkout — use the vcs workspace\.new and commit verbs instead/,
  },
  {
    name: 'a mutating git command behind a global flag fails',
    files: { 'scripts/beta.sh': 'git -c user.name=scratch commit -m "x"\n' },
    match: /scripts\/beta\.sh:1: git commit — use vcs commit instead/,
  },
  {
    name: 'any jj command outside pi-vcs fails',
    files: { 'scripts/gamma.mjs': 'const cmd = `jj workspace add --name w /tmp/w`;\n' },
    match: /scripts\/gamma\.mjs:1: jj workspace — use the vcs tool instead/,
  },
  {
    name: 'a git worktree command outside pi-vcs fails the verb rule',
    files: { 'packages/x/skills/beta/SKILL.md': 'Use `git worktree add ../w` for isolation.\n' },
    match: /packages\/x\/skills\/beta\/SKILL\.md:1: git worktree — use the vcs workspace\.new and workspace\.rm verbs instead/,
  },
  {
    // The verb rules skip packages/pi-vcs, so its model-facing strings are where the phrase rule
    // earns its place: a refusal that tells a model to run a git command must fail.
    name: 'a git worktree phrase in a pi-vcs refusal fails the prose rule',
    files: { 'packages/pi-vcs/src/refusal.ts': 'export const failure = "retry git worktree prune";\n' },
    match: /packages\/pi-vcs\/src\/refusal\.ts:1: "git worktree" in model-facing text/,
  },
  {
    name: 'a Git repository: yes stamp fails',
    files: { 'packages/x/agent-templates/stamp.md': '- Git repository: yes\n' },
    match: /packages\/x\/agent-templates\/stamp\.md:1: "Git repository: yes" — the checkout facts come from pi-vcs/,
  },
  {
    name: 'a Branch: stamp with no value fails',
    files: { 'packages/x/skills/gamma/SKILL.md': 'Branch:\nnext line\n' },
    match: /packages\/x\/skills\/gamma\/SKILL\.md:1: the "Branch:" stamp is empty/,
  },
  {
    // `next`, `prev` and `restore` exist on the pinned floor (jj 0.47.1) and were missing from the
    // first, hand-written list — the reason the list is regenerated from `jj help` now.
    name: 'a jj subcommand that only exists on the pinned floor fails',
    files: { 'scripts/delta.sh': 'jj unsign @-\njj converge\njj diffedit\n' },
    match: /scripts\/delta\.sh:1: jj unsign — use the vcs tool instead/,
  },
  {
    name: 'a jj alias fails like the command it names',
    files: { 'scripts/epsilon.sh': 'jj ci -m wip\n' },
    match: /scripts\/epsilon\.sh:1: jj ci — use the vcs tool instead/,
  },
  {
    name: 'a path-qualified git binary fails',
    files: { 'scripts/zeta.sh': '/usr/bin/git commit -m x\n' },
    match: /scripts\/zeta\.sh:1: git commit — use vcs commit instead/,
  },
  {
    name: 'a git command whose verb is on the next line, after a continuation, fails',
    files: { 'scripts/eta.sh': 'set -e\ngit \\\n  commit -m x\n' },
    match: /scripts\/eta\.sh:2: git commit — use vcs commit instead/,
  },
  {
    // The shape this repo's own TypeScript writes commands in: a copied argv call is the likeliest
    // way pi-vcs's tables reach another package, and a text-only lint cannot see it.
    name: 'an argv-form git write in a source file fails',
    files: {
      'packages/x/src/run.ts': "execFileSync('git', ['commit', '-m', 'x']);\nconst r = await pi.exec(`git`, [`push`]);\n",
    },
    match: /packages\/x\/src\/run\.ts:1: git commit — use vcs commit instead/,
  },
  {
    name: 'a mutating git form in a package AGENTS.md fails — it is the model rules file',
    files: { 'packages/x/AGENTS.md': '## Git\n\n- Never run `git commit --amend` on a pushed branch.\n' },
    match: /packages\/x\/AGENTS\.md:3: git commit — use vcs commit instead/,
  },
  {
    // The repo-root rules file is the same kind of text as a package's, and it has its own root.
    name: 'a mutating git form in the repo-root AGENTS.md fails',
    files: { 'AGENTS.md': '# Rules\n\n- Commit with `git commit -m x` when asked.\n' },
    match: /^AGENTS\.md:3: git commit — use vcs commit instead/m,
  },
  {
    // The shape a rules file is written in: a command at the end of an English sentence.
    name: 'a command ending an English sentence is still a command',
    files: { 'packages/x/skills/delta/SKILL.md': 'Never run git push.\nNever run git push!\nDo not run [git push]\n' },
    match: /packages\/x\/skills\/delta\/SKILL\.md:1: git push — use vcs land instead/,
  },
  {
    // pi-vcs writes jj commands in exactly this shape, so a copy of them is the likeliest leak.
    name: 'an argv-form jj command in a source file fails',
    files: {
      'packages/x/src/jj.ts': "execFileSync('jj', ['commit', '-m', 'x']);\nconst r = await pi.exec(`jj`, [`workspace`, `add`]);\n",
    },
    match: /packages\/x\/src\/jj\.ts:1: jj commit — use the vcs tool instead/,
  },
];

for (const c of FAIL_CASES) {
  test(c.name, () => {
    const { code, out } = runInScratch(c.files);
    assert.equal(code, 1, out);
    assert.match(out, c.match);
  });
}

const PASS_CASES = [
  {
    name: 'read-only git reads pass — the SDD ranges depend on them',
    files: {
      'packages/x/skills/alpha/SKILL.md': 'Run `git log --oneline main..HEAD`, `git diff --stat A..B`, `git rev-parse --show-toplevel`.\n',
      'scripts/read.sh': 'root=$(git rev-parse --show-toplevel)\ngit rev-list --count "$a".."$b"\n',
    },
  },
  {
    name: 'a git command inside packages/pi-vcs passes — that is the one implementation',
    files: { 'packages/pi-vcs/src/commit.ts': 'const argv = ["commit", "-m", message]; // git commit here\nexport const s = "git commit";\n' },
  },
  {
    name: 'test files and their fixtures are not scanned',
    files: {
      'packages/x/test/alpha.test.ts': 'it("commits", () => exec("git commit -m x"));\n',
      'packages/x/src/alpha.test.ts': 'exec("git commit -m x");\n',
      'packages/x/skills/alpha/fixtures/repo.md': 'git commit -m x\n',
      'packages/x/test/fixtures/git-commit.md': 'Branch:\n',
    },
  },
  {
    name: 'comments in a source file are not model-facing text',
    files: {
      'packages/x/src/notes.ts':
        '/**\n * A jj workspace and a git worktree are different things; never `git commit` here.\n */\n// also: git push, jj rebase\nexport const a = 1; // and git stash\n',
    },
  },
  {
    name: 'bare git and jj nouns in prose are words, not command forms',
    files: {
      'packages/x/skills/alpha/SKILL.md':
        'The ledger is your recovery map: the commits it names exist in git even after a rewrite.\n' +
        'A jj developer has no branch, and a git developer does; trust the ledger.\n' +
        'Do not re-run git commands beyond that script.\n' +
        'It records the git HEAD it started from.\n' +
        'Path: ~/.pi/agent/git/github.com/x/y.md and git:github.com/x/y\n',
    },
  },
  {
    name: 'a command form split across argv strings is not a VCS command',
    files: { 'packages/x/src/argv.ts': 'const argv = ["worktree", "add", "--detach"];\nconst list = ["git", "rev-parse"];\n' },
  },
  {
    // The argv rule reads the *verb*: a read through argv is a read, and pi-vcs's own tables are
    // not adjacent literals at all.
    name: 'an argv-form git read passes',
    files: { 'packages/x/src/read.ts': "execFileSync('git', ['rev-parse', '--show-toplevel']);\nconst s = await pi.exec('git', ['status', '--porcelain']);\n" },
  },
  {
    // Intent, not geometry: a changelog entry or a design spec that quotes a command is describing
    // the product, not instructing a model. Linting history would be red forever.
    name: 'documentation that describes the product is not scanned',
    files: {
      'docs/superpowers/specs/design.md': '| `git worktree add <dir>` | the shape measured |\n',
      'packages/x/CHANGELOG.md': '- `git commit` used to run here; it goes through pi-vcs now.\n',
      'packages/x/README.md': 'Set `isolation` to run in a throwaway copy.\n',
    },
  },
  {
    name: 'a stray .jj above the checkout does not change the answer',
    files: { 'packages/x/skills/alpha/SKILL.md': 'Run `git log --oneline`.\n' },
    sibling: '.jj',
  },
];

for (const c of PASS_CASES) {
  test(c.name, () => {
    const { code, out } = runInScratch(c.files, { sibling: c.sibling });
    assert.equal(code, 0, out);
  });
}

test('every mutating git verb found missing in review is a FAIL, with its remedy', () => {
  // The header's claim is that nothing outside packages/pi-vcs may write VCS state. Three reviews
  // found seventeen real writers passing — six in the first, five more (`commit-graph`,
  // `multi-pack-index`, `mktag`, `mktree`, `remote`) in the re-review that asked whether "every
  // command in `git help -a`" was true, and six more (`config`, `fast-import`, `index-pack`,
  // `pack-objects`, `unpack-objects`, `diff-index`) in the audit that called that completeness claim
  // false in the same file. Each is in GIT_WRITES with a remedy and a case here, so the list cannot
  // lose one again without a red test.
  const GENERIC = 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state';
  const missing = new Map([
    ['revert', GENERIC],
    ['commit-tree', GENERIC],
    ['hash-object', GENERIC],
    ['checkout-index', GENERIC],
    ['update-server-info', GENERIC],
    ['hook', GENERIC],
    ['commit-graph', GENERIC],
    ['multi-pack-index', GENERIC],
    ['mktag', GENERIC],
    ['mktree', GENERIC],
    ['remote', GENERIC],
    ['config', GENERIC],
    ['fast-import', GENERIC],
    ['index-pack', GENERIC],
    ['pack-objects', GENERIC],
    ['unpack-objects', GENERIC],
    // The one with a read that supersedes it: this verb refreshes the index it compares against.
    ['diff-index', 'use vcs changed for the read — diff-index refreshes the index it compares against'],
  ]);
  assert.equal(missing.size, 17, 'three audit passes found seventeen verbs; the header says so');
  for (const [verb, remedy] of missing) {
    const { code, out } = runInScratch({ 'packages/x/skills/alpha/SKILL.md': `git ${verb} HEAD\n` });
    assert.equal(code, 1, `git ${verb} must fail the guard: ${out}`);
    const escaped = remedy.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      out,
      new RegExp(`SKILL\\.md:1: git ${verb} — ${escaped}`),
      out,
    );
  }
});

test('the reviewed verbs fail in argv form too', () => {
  // The shape the repo's own TypeScript uses — a verb added to the text list and not to the argv
  // path would be half a guard.
  const { code, out } = runInScratch({
    'packages/x/src/write.ts': "await pi.exec('git', ['hash-object', '-w', 'a.ts']);\n",
  });
  assert.equal(code, 1, out);
  assert.match(out, /write\.ts:1: git hash-object/);
});

test('every jj command on a line chain is reported, not just the first', () => {
  // The exact line that exited 0 before the list was regenerated from `jj help`.
  const { code, out } = runInScratch({ 'scripts/delta.sh': 'jj next && jj prev && jj restore .\n' });
  assert.equal(code, 1, out);
  for (const verb of ['next', 'prev', 'restore']) {
    assert.match(out, new RegExp(`scripts/delta\\.sh:1: jj ${verb} — use the vcs tool instead`), out);
  }
});

test('every finding prints, not just the first', () => {
  const { code, out } = runInScratch({
    'packages/x/skills/alpha/SKILL.md': 'git commit -m a\ngit push origin HEAD\n',
  });
  assert.equal(code, 1, out);
  assert.match(out, /SKILL\.md:1: git commit/);
  assert.match(out, /SKILL\.md:2: git push/);
});

test('no packages directory exits 2 — a broken scan never looks like a pass', () => {
  const { code, out } = runInScratch({}, { omitPackagesDir: true });
  assert.equal(code, 2, out);
  assert.match(out, /ERROR: no packages directory at/);
});

test('a scan root that is not a directory exits 2 naming it', () => {
  // The scan set is inverted now — every package is walked whole — so a mistyped root is harder to
  // produce, and `packages` is the one that is still a root in its own right. A file where the
  // directory should be must not read as "nothing to find": a broken scan and a clean one look the
  // same from a green line, which is what this case exists to keep apart.
  const { code, out } = runInScratch({ packages: 'not a directory\n' }, { omitPackagesDir: true });
  assert.equal(code, 2, out);
  assert.match(out, /ERROR: cannot scan .*packages: it is not a directory/);
});

test('a scan that finds no files exits 2 rather than passing vacuously', () => {
  // An empty packages directory (and a scripts/ holding only the guard itself, which the scan
  // skips) is a scan with nothing to read — indistinguishable from a guard that walks nothing.
  const { code, out } = runInScratch({}, { probe: false });
  assert.equal(code, 2, out);
  assert.match(out, /ERROR: the scan found no files/);
});

test('the real repo is clean and the pass line reports what it scanned', () => {
  const { code, out } = run(REPO_ROOT);
  assert.equal(code, 0, out);
  assert.match(out, /OK: no VCS writes or VCS-specific prose outside packages\/pi-vcs/);
  const scanned = out.match(/(\d+) files scanned/);
  assert.ok(scanned, `the OK line must report the file count: ${out}`);
  assert.ok(Number(scanned[1]) > 100, `the scan must cover the repo: ${out}`);
  // The reviewed exemptions are printed, so a stale one is visible rather than silent.
  assert.match(out, /\d+ reviewed exemption/);
});

test('an exemption that suppresses nothing is a finding, not coverage', () => {
  // Every row points at a file the scan read; a file that no longer contains the exempted verb
  // means the row excuses nothing, and the guard says so instead of passing.
  const { code, out } = runInScratch({
    'packages/pi-superpowers-plus/skills/systematic-debugging/defense-in-depth.md':
      'A worked example with no command in it.\n',
  });
  assert.equal(code, 1, out);
  assert.match(out, /defense-in-depth\.md: stale exemption git:init/);
});

const ROOT = typeof process.getuid === 'function' && process.getuid() === 0;
test(
  'an unreadable file exits 2 — a broken scan never looks like a pass',
  { skip: ROOT ? 'running as root: mode 0000 is still readable' : false },
  () => {
    const { code, out } = runInScratch(
      { 'packages/x/src/locked.ts': 'export const a = 1;\n' },
      { lock: ['packages/x/src/locked.ts'] },
    );
    assert.equal(code, 2, out);
    assert.match(out, /ERROR: cannot read .*packages\/x\/src\/locked\.ts/);
  },
);

test('the dual-use verbs tell the reader what answers the read, not only that nothing writes it', () => {
  // `stash list`, `tag --list`, `worktree list`, `reflog`, `symbolic-ref --short HEAD`,
  // `branch --show-current` and `notes list` are reads the vcs tool answers — the generic "no vcs
  // verb does this" sent a reader looking for a write that does not exist. Every row of the eight
  // now names the vcs verb that answers the read as well as the fact that nothing performs the
  // write, so a run of one is advice rather than a wall.
  const rows = new Map([
    ['branch', /branch --show-current/],
    ['stash', /vcs status/],
    ['tag', /vcs status/],
    ['notes', /vcs status/],
    ['worktree', /vcs status/],
    ['reflog', /vcs head/],
    ['symbolic-ref', /vcs head/],
    ['read-tree', /vcs changed/],
  ]);
  assert.equal(rows.size, 8, 'the header names eight dual-use verbs; the table must hold eight');
  for (const [verb, answeredBy] of rows) {
    const { code, out } = runInScratch({ 'packages/x/skills/alpha/SKILL.md': `git ${verb} list\n` });
    assert.equal(code, 1, `git ${verb} must fail the guard: ${out}`);
    const line = out.split('\n').find((l) => l.includes(`git ${verb} —`)) ?? '';
    assert.match(line, answeredBy, `git ${verb} must name the read's answer: ${out}`);
    assert.doesNotMatch(
      line,
      /^packages\/x\/skills\/alpha\/SKILL\.md:1: git [a-z-]+ — no vcs verb does this;$/,
      `git ${verb} still gives the read the write-only answer: ${out}`,
    );
  }
});

test('a mutating git command behind a value-taking global flag is still the subcommand', () => {
  // `git --git-dir /x/.git commit` put the subcommand two tokens past the verb and the flag's
  // value (`/x/.git`) was read as the subcommand, so the write passed.
  for (const flag of ['--git-dir', '--work-tree', '--namespace', '--config-env']) {
    const { code, out } = runInScratch({ 'scripts/theta.sh': `git ${flag} value commit -m x\n` });
    assert.equal(code, 1, `git ${flag} … commit must fail the guard: ${out}`);
    assert.match(out, /scripts\/theta\.sh:1: git commit — use vcs commit instead/, out);
  }
});

test('a file over the size cap is reported, not skipped silently', () => {
  // A cap that skips without a word is a hole shaped like a pass: the file is uncounted, and the
  // OK line's count is the only number anyone reads.
  const { code, out } = runInScratch({ 'packages/x/src/huge.ts': `${'x'.repeat(1_000_001)}\n` });
  assert.equal(code, 0, out);
  assert.match(out, /1 file over the 1000000-byte cap was not scanned/, out);
  assert.match(out, /packages\/x\/src\/huge\.ts/, out);
});

test('the jj command list is what `jj help` on the pinned floor says', (t) => {
  // A closed list is only as good as the pass that built it, and this one was built once, by hand,
  // and then trusted. The pin is read from the workflow that installs it rather than repeated
  // here: if the floor moves, this test moves with it, and the two cannot disagree. Every `JJV=` in
  // the file has to be the same number, or the next job to install jj tests a different floor.
  const workflow = readFileSync(join(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
  const pins = [...workflow.matchAll(/JJV=(\d+\.\d+\.\d+)/g)].map((m) => m[1]);
  assert.ok(pins.length > 0, 'the pinned jj version must stay findable in .github/workflows/ci.yml as JJV=x.y.z');
  assert.equal(new Set(pins).size, 1, `every job must pin the same jj: ${pins.join(', ')}`);
  const [pin] = pins;

  let help;
  try {
    help = execFileSync('jj', ['help'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    t.skip('SKIP: no jj on PATH, so the list cannot be regenerated');
    return;
  }

  const reported = /^jj (\S+)/.exec(execFileSync('jj', ['--version'], { encoding: 'utf8' }))?.[1] ?? '';
  if (!reported.startsWith(pin)) {
    // Not a failure: a developer's newer jj knows commands this repo has not adopted, and the
    // pinned floor is the version the guard is asserted against. Visible, and said out loud.
    t.skip(`SKIP: jj ${reported || '(unknown)'} is not the pinned floor ${pin}`);
    return;
  }

  const generated = jjCommandsFromHelp(help);
  const missing = [...generated].filter((name) => !JJ_COMMANDS.has(name)).sort();
  const extra = [...JJ_COMMANDS].filter((name) => !generated.has(name)).sort();
  assert.deepEqual(missing, [], `jj ${pin} has commands the list does not: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `the list names commands jj ${pin} does not have: ${extra.join(', ')}`);
  assert.ok(JJ_COMMANDS.size > 40, `the list must still hold the whole command set: ${JJ_COMMANDS.size}`);
});
