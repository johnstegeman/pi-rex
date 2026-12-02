// scripts/ci/no-vcs-writes.test.mjs
// The guard resolves the repo root from its own file location, so most cases copy the real script
// into a scratch repo skeleton and run it there as a child process — the same shape as
// check-deps-mirror.test.mjs, and the only way to prove the failure paths: the real repo is clean,
// so a run against it can only ever show the pass.
//
// Every fixture carries one harmless scanned file (`packages/probe/src/clean.ts`) so that a case
// testing a *different* root does not trip the "the scan found no files" configuration error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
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
function runInScratch(files, { omitPackagesDir = false, sibling = null, probe = true } = {}) {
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
  const { code, out } = runInScratch({ 'packages/x/skills': 'not a directory\n' });
  assert.equal(code, 2, out);
  assert.match(out, /ERROR: cannot scan .*packages\/x\/skills/);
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
