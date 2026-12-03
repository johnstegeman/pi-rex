#!/usr/bin/env node
// scripts/ci/no-vcs-writes.mjs
// The VCS-neutrality guard: the proof that the VCS-agnostic work stayed done.
//
// The product has one code path for git and jj developers. Every check in this file exists so a
// future edit fails here — in CI, on the line that broke the rule — rather than in review, or worse
// in a jj developer's checkout where a `git commit` quietly does the wrong thing.
//
// WHAT IS SCANNED (see LEAVES, AGENTS_FILES)
//   AGENTS.md, packages/*/AGENTS.md  the rules file a coding agent is handed
//   packages/*/skills/**             the model's instructions
//   packages/*/agent-templates/**    the prompts every subagent is built from
//   packages/*/.pi/agents/**         package-local agent templates
//   packages/*/src/**                prompt strings and tool descriptions
//   packages/*/extensions/**         tool descriptions and the model-facing strings they carry
//   packages/*/formulas/**           the workflow prose a model follows
//   scripts/**                       everything a human runs
// The plan pinned skills, agent-templates and src. The rest are the same kind of text — a tool
// description or an AGENTS.md rule is read by a model exactly like a prompt — and cost nothing to
// cover. Leaving AGENTS.md out was a hole found in review: pi-subagents/AGENTS.md held eight
// mutating git forms in a "## Git: never commit" section.
// Deliberately *not* scanned, and this is a decision rather than geometry: package `README.md`s,
// `CHANGELOG.md`s, `docs/` and `docs/superpowers/specs/`. They describe the product instead of
// instructing a model — a changelog entry quoting a command is describing what a past version did,
// a design spec quoting one is the measured fact the module was built on — and linting history is
// red forever, which is how a guard gets switched off. The line is *text given as instruction*,
// plus *everything a human runs*.
// Excluded by path: the *verb* rules skip packages/pi-vcs/** (the one implementation, where git and
// jj are the subject); its prose is still held to the prose rules. Also skipped anywhere: a `test/`
// or `fixtures/` directory, and any `*.test.*` file. Tests build real git repositories on purpose —
// packages/pi-subagents/test does — and a lint over them would be a lint over the fixtures that
// exist to exercise the very commands it forbids.
//
// THE FAIL SET
//   1. A *mutating* git subcommand anywhere outside packages/pi-vcs. The fail set is the closed
//      list `GIT_WRITES` and nothing else: a read-only verb (`log`, `diff`, `show`, `rev-parse`,
//      `rev-list`, `merge-base`, …) is simply not in it, so it passes. That is deliberate — the SDD
//      ranges, `review-package`, `sdd-workspace` and the range diffs the review prompts hand a
//      reviewer are all read-only git reads, and they work in a jj checkout because jj is colocated
//      with git; forbidding them would forbid the mechanism the skills depend on. It is also why a
//      *new* writing verb has to be added to `GIT_WRITES` to be caught.
//   2. *Any* jj subcommand outside packages/pi-vcs. There is no read-only half to allow: jj is the
//      VCS that owns a jj checkout, and the module is the only thing allowed to speak it.
//   3. Three model-facing prose shapes, which the verb rules cannot see:
//      - "git worktree" — the product's word for an isolated copy is "isolated workspace copy";
//      - "Git repository: yes" — the old env stamp; the checkout is described from pi-vcs now;
//      - an empty "Branch:" stamp — a model reads it as a fact and repeats it back.
//
// HOW A COMMAND IS RECOGNISED (and the three landmines earlier reviews found)
//   A hit needs a command form, in either of the two shapes a command is written in here:
//   - **text** — the token `git`/`jj` in command position (start of line, or after whitespace, a
//     quote, a backtick, `$(`, `;`, `|`, `&&`, or a path's `/`, so `/usr/bin/git` is caught) followed
//     by a subcommand from the closed verb lists below, once trailing sentence punctuation is
//     stripped (`Never run git push.` is a command — that is the shape a rules file is written in).
//     A line ending in `\` is folded with the next one first, so `git \` + `commit -m x` is one
//     command reported on the line it starts;
//   - **argv** — `"git", ["commit", …]` adjacent in a JS/TS body (`argvFormsIn`).
//   Four deliberate consequences:
//   - **Bare nouns are words, not commands.** "the commits exist in git", "a jj developer", "re-run
//     git commands" all pass, because `developer` and `commands` are not verbs. A `\bgit\b` lint
//     would flag them and be turned off within a week.
//   - **Comments are not model-facing.** In JS/TS-family files comments are masked before scanning,
//     so the *design notes* that explain this epic — "a `git merge` in a colocated checkout records
//     the work twice" — do not fail the guard. String literals are not masked, because those are
//     what a model or a shell receives.
//   - **An adjacent `"git", [...]` literal is matched, call or table.** The regex cannot tell the
//     two apart, and the finding is worth more than the distinction: `execFileSync("git", ["commit",
//     …])` and a bare `"git", ["commit"]` table both fail, in git and in jj alike (a git argv read
//     stays clean — read verbs are not in `GIT_WRITES`; any jj argv subcommand fails). What is *not*
//     matched: a flat `["git", "commit"]` (git inside the array, so no adjacent pair), a multi-line
//     argv call (the verb is past the end of the line), and `["worktree", "add"]` (pi-vcs's own
//     tables, which have no `git` token at all).
//   One line yields one finding: the prose rules run only where the verb rules did not fire. For a
//   non-pi-vcs file that makes the phrase "git worktree" a *verb* finding, which is the same fix
//   (`git worktree` is a mutating git form, so the verb rule owns it there); the phrase rule earns
//   its place on the text the verb rules skip — pi-vcs's own model-facing strings.
// THE ALLOWLIST (one mechanism, five rows)
//   `ALLOW` below is the whole mechanism: a reviewed (file, rule, reason) table. It is not a path
//   wildcard — it names the *verb* too, so `git commit` added to a file that is allowed `git merge`
//   still fails. Every suppression is counted and reported; a row that suppresses nothing is itself
//   a finding, so a stale exemption cannot sit there looking like coverage. Rows exist for exactly
//   one product behaviour:
//   - `packages/pi-subagents/src/worktree.ts` — `describeClosure` renders the sentence that tells a
//     human how to bring the work back, and by design it names the command of *that* checkout:
//     `git merge` on git, and on jj the verb (`vcs land merge`) plus the merge spelled by hand —
//     `jj new <base-head> <ref>` and `jj bookmark set <branch> -r @`. Handing a jj developer a git
//     command is the bug this epic fixed, so these strings are branch-on-vcs product behaviour and
//     not a violation. `pi-vcs` is where they would ideally live; that move is out of this task's
//     scope, and the rows keep the surface visible until it happens. (The `jj:rebase` row that used
//     to sit here was removed with the sentence it excused: a rebase rewrites the commit the note
//     names, so the note points at the verb and spells the merge instead.)
//   - the two `systematic-debugging` reference files, for `git init` only: they teach a bug class
//     ("a constructor that ran `git init` in the source tree") about the *reader's own* codebase.
//     They are not instructions for this checkout, and rewriting the example would delete the
//     lesson. Scoped to `git:init`, so anything else in those files still fails.
//
// THE STRAY `.jj` ABOVE THIS CHECKOUT
//   This tree sits under /Users/jstegeman/Projects/_ai/.jj. The guard is immune by construction: it
//   resolves the repo root from its own file location and never asks git or jj where it is, so no
//   parent repository can redirect the scan. Nothing here runs a VCS command, and no test touches
//   that directory.
//
// Exit codes:
//   0 = clean
//   1 = findings (each printed as <file>:<line>: <what> — <what to do>)
//   2 = configuration error: no packages directory, a scan root that cannot be read, or a scan that
//       found no files (a broken scan must never look like a pass)
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../..', import.meta.url));

/**
 * The git verbs that write VCS state, and the `vcs` tool answer for each.
 *
 * A Map, not a Set, so every finding tells the reader what to do instead — a lint that only says
 * "no" is a lint people route around. **This list is the whole rule:** a git verb that is not in it
 * is not a finding, whether it reads (`log`, `diff`, `rev-parse`) or is not a verb at all ("git
 * commands"). There is no read-only allowlist to keep in sync — the absence of a verb *is* the
 * allowance, and the closed list is what keeps bare nouns out.
 *
 * `ls-files` is in the write set although it reads: the plan pinned it there (it refreshes the
 * index cache), and nothing in this repo needs it.
 *
 * **Audited against `git help -a` three times, and seventeen verbs were missing.** The first pass
 * found `revert`, `commit-tree`, `hash-object`, `checkout-index`, `update-server-info` and `hook`;
 * the second found `commit-graph`, `multi-pack-index`, `mktag`, `mktree` and `remote`; the third
 * found `config`, `fast-import`, `index-pack`, `pack-objects`, `unpack-objects` and `diff-index`.
 * All seventeen write VCS state and all passed, and every one is on the list below with a FAIL case
 * beside it in `no-vcs-writes.test.mjs`. The class is the point — a closed list is only as good as
 * the pass that built it — so **the previous version of this paragraph claimed more than any pass
 * had checked**: it said the list held *every* main porcelain, ancillary and plumbing command that
 * writes a ref, the index, an object, a hook, or the repository's own config, and the third pass
 * falsified that in the same file (`config` was named while missing). The claim this file can
 * support is the narrow, checkable one: the list holds **every writing command the three audits
 * found** in `git help -a`'s porcelain, ancillary and plumbing sections — 60 of the 171 commands it
 * lists, the rest being reads. That is not a proof of completeness, and it is not offered as one: a
 * verb found missing belongs on this list with a FAIL case beside it, and three passes finding
 * seventeen is the standing evidence that finding one is normal rather than surprising.
 *
 * Several verbs are dual-use — `branch`, `stash`, `tag`, `notes`, `worktree`, `reflog`,
 * `symbolic-ref`, `read-tree` all have read or listing forms. This list judges the *verb*, not the
 * flags, so any use of one of them fails and an `ALLOW` row is the escape hatch if a legitimate read
 * form ever appears. Erring that way is deliberate: a guard that under-matches is the one that lets
 * the epic's invariants rot.
 */
const GIT_WRITES = new Map([
  ['add', 'use vcs commit instead'],
  ['am', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['apply', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['bisect', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['branch', 'use vcs commit instead — the commit names the work'],
  ['bundle', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['checkout', 'use the vcs workspace.new and commit verbs instead'],
  ['checkout-index', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['cherry-pick', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['clean', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['clone', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['commit', 'use vcs commit instead'],
  ['commit-graph', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['commit-tree', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['config', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['diff-index', 'use vcs changed for the read — diff-index refreshes the index it compares against'],
  ['fast-import', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['fetch', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['filter-branch', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['gc', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['hash-object', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['hook', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['index-pack', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['init', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['ls-files', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['maintenance', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['merge', 'use vcs land instead'],
  ['mergetool', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['mktag', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['mktree', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['multi-pack-index', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['mv', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['notes', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['pack-objects', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['pack-refs', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['prune', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['pull', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['push', 'use vcs land instead'],
  ['read-tree', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['remote', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['rebase', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['reflog', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['repack', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['replace', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['reset', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['restore', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['revert', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['rm', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['sparse-checkout', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['stash', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['submodule', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['switch', 'use the vcs workspace.new and commit verbs instead'],
  ['symbolic-ref', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['tag', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['update-index', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['update-ref', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['unpack-objects', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['update-server-info', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
  ['worktree', 'use the vcs workspace.new and workspace.rm verbs instead'],
  ['write-tree', 'no vcs verb does this; nothing outside packages/pi-vcs may write VCS state'],
]);

/**
 * Every jj subcommand, because *any* of them outside packages/pi-vcs is a violation.
 *
 * A closed list rather than "any word after jj": "a jj developer" and "in a jj checkout" are prose,
 * and the second word of a sentence about jj is not evidence of a command.
 *
 * **Regenerated from `jj help`, not from memory.** The first version of this list was hand-written
 * and was missing twelve commands that exist on the pinned floor (jj 0.47.1) — `next`, `prev`,
 * `restore`, `revert`, `redo`, `converge`, `diffedit`, `operation`, `unsign`, `gerrit`, `help`,
 * `version` — and aliases (`ci` was not in it at all), so `jj ci -m wip` passed. To regenerate:
 *
 *   node -e 'const h=require("node:child_process").execFileSync("jj",["help"],{encoding:"utf8"});
 *   console.log([...new Set([...h.matchAll(/^  ([a-z][a-z-]*)\s{2,}/gm)].map(m=>m[1]),
 *   ...h.matchAll(/alias: (?!-)([a-z-]+)/g).map(m=>m[1])])].sort().join(" "))'
 *
 * and paste the result below, alphabetized. The alias group needs the `(?!-)`: jj 0.47.1 prints
 * `[alias: --at-op]` for a *global option*, and without the guard the recipe emits `--at-op` as if
 * it were a command. (Aliases are one group for the whole command set — `b`, `ci`, `st`, `desc`,
 * `op`, `evolution-log`; `op` was already in the hand-written list.) A jj newer than the floor that
 * adds a command has to be added here — that is the cost of not flagging bare nouns.
 */
const JJ_COMMANDS = new Set([
  'abandon', 'absorb', 'arrange', 'b', 'bisect', 'bookmark', 'ci', 'commit', 'config', 'converge',
  'desc', 'describe', 'diff', 'diffedit', 'duplicate', 'edit', 'evolog', 'evolution-log', 'file',
  'fix', 'gerrit', 'git', 'help', 'interdiff', 'log', 'metaedit', 'new', 'next', 'op', 'operation',
  'parallelize', 'prev', 'rebase', 'redo', 'resolve', 'restore', 'revert', 'root', 'run', 'show',
  'sign', 'simplify-parents', 'sparse', 'split', 'squash', 'st', 'status', 'tag', 'undo', 'unsign',
  'util', 'version', 'workspace',
]);

/** The three model-facing prose shapes, as [rule id, pattern, message]. */
const PROSE = [
  [
    'prose:git-worktree',
    /\bgit\s+worktree\b/i,
    '"git worktree" in model-facing text — say "isolated workspace copy" and let pi-vcs run the command',
  ],
  [
    'prose:git-repository',
    /\bGit\s+repository:\s*yes\b/i,
    '"Git repository: yes" — the checkout facts come from pi-vcs',
  ],
  ['prose:empty-branch', /Branch:[ \t]*$/, 'the "Branch:" stamp is empty — print the fact pi-vcs reported, or omit the line'],
];

/**
 * The whole allowlist: a reviewed (file, rule, reason) table. See the header for why each row is
 * here and why the list is this short. `rule` is `git:<verb>`, `jj:<command>` or a `PROSE` id.
 */
const ALLOW = [
  {
    file: 'packages/pi-subagents/src/worktree.ts',
    rule: 'git:merge',
    reason: 'describeClosure names the command of the checkout the work came from; on git that is the merge',
  },
  {
    file: 'packages/pi-subagents/src/worktree.ts',
    rule: 'jj:bookmark',
    reason: 'the same sentence on jj moves the bookmark; branch-on-vcs product behaviour',
  },
  {
    file: 'packages/pi-subagents/src/worktree.ts',
    rule: 'jj:new',
    reason:
      'the same sentence spells the jj merge by hand (a merge commit on the base head); branch-on-vcs product behaviour',
  },
  {
    file: 'packages/pi-superpowers-plus/skills/systematic-debugging/defense-in-depth.md',
    rule: 'git:init',
    reason: "teaches a bug class about the reader's own code (a constructor that ran git init), not a command for this checkout",
  },
  {
    file: 'packages/pi-superpowers-plus/skills/systematic-debugging/root-cause-tracing.md',
    rule: 'git:init',
    reason: "the same worked example, tracing a git init that ran in the source tree; illustrative, not instructional",
  },
];

/** Directories never descended into, and file names never scanned. */
const SKIP_DIRS = new Set(['node_modules', 'test', 'fixtures', 'dist', 'coverage', '.git', '.jj']);
const SKIP_FILE = /\.test\.[^./]+$/;
/** Binary-ish files: present under a scan root but never prose. */
const SKIP_EXT = /\.(?:png|jpe?g|gif|webp|ico|pdf|zip|gz|tgz|woff2?|ttf|mp4|so|node|wasm)$/i;
/** Files whose comments are not model-facing and are masked before scanning. */
const HAS_COMMENTS = /\.(?:ts|mts|cts|tsx|js|jsx|mjs|cjs)$/;
/** A file larger than this is data, not prose, and is skipped rather than read into memory. */
const MAX_BYTES = 1_000_000;
/**
 * This file is the rule, and it necessarily quotes every form it forbids — in the pattern table, in
 * the finding messages, and in the reasons on the allowlist below. It is the one file the scan
 * skips by name; everything else under scripts/ is scanned.
 */
const SELF = 'scripts/ci/no-vcs-writes.mjs';
/**
 * The per-package directories that hold prose: instructions a model reads (skills, agent
 * templates, `.pi/agents`), prompt strings and tool descriptions (src, extensions), and the
 * workflow formula. The plan pinned skills, agent-templates and src; `extensions`, `formulas` and
 * `.pi/agents` carry the same kind of text — a tool description or a package-local agent template
 * is read by a model exactly like a prompt — and covering them costs nothing today.
 */
const LEAVES = ['skills', 'agent-templates', 'src', 'extensions', 'formulas', '.pi/agents'];

/**
 * The instruction files that live *outside* those directories: `AGENTS.md` is the rules file a
 * coding agent is handed, at the repo root and per package. Leaving it out was a hole found in
 * review: `packages/pi-subagents/AGENTS.md` held eight mutating git forms in a "## Git" section
 * that says "never commit, the user commits manually" — instruction text by any reading.
 *
 * What is deliberately *not* here: package `README.md`s, `CHANGELOG.md`s, `docs/` and
 * `docs/superpowers/specs/`. Those describe the product rather than instructing a model — a
 * changelog entry quoting `git worktree add` is describing what a past version did, and a design
 * spec quoting it is the measured fact the module was built on. Linting history would be red
 * forever, which is how a guard gets disabled. The line is *text given as instruction* (AGENTS.md,
 * skills, templates, prompts, tool descriptions, formulas) and *everything a human runs* (scripts).
 */
const AGENTS_FILES = ['AGENTS.md'];
/** The non-package scan roots, relative to the repo root. */
const SCRIPT_ROOTS = ['scripts'];

// ---------------------------------------------------------------------------------------------
// Walking

function fail(message) {
  console.error(`ERROR: ${message}`);
  process.exit(2);
}

function* walk(dir) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch (error) {
    fail(`cannot scan ${dir} (${error.message})`);
  }
  for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (SKIP_DIRS.has(entry.name)) continue;
      yield* walk(path);
      continue;
    }
    if (!entry.isFile()) continue;
    if (SKIP_FILE.test(entry.name) || SKIP_EXT.test(entry.name)) continue;
    yield path;
  }
}

/** The package directories, or a configuration error naming what is missing. */
function packageDirs() {
  const packagesDir = join(repoRoot, 'packages');
  if (!existsSync(packagesDir)) fail(`no packages directory at ${packagesDir}.`);
  return readdirSync(packagesDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
}

/**
 * Every file the guard reads, as absolute paths, in a stable order.
 *
 * A scan root that exists but is not a directory is a broken scan, not an empty one: silently
 * skipping it would turn "someone moved packages/x/skills" into a green run.
 */
/** The `AGENTS.md` files of one directory, if any: they are the model's rules file, not a doc. */
function agentFiles(dir) {
  return AGENTS_FILES.map((name) => join(dir, name)).filter((file) => existsSync(file));
}

function scanSet() {
  const files = [];
  for (const pkg of packageDirs()) {
    for (const leaf of LEAVES) {
      const root = join(repoRoot, 'packages', pkg, leaf);
      if (!existsSync(root)) continue;
      if (!statSync(root).isDirectory()) fail(`cannot scan ${root}: it is not a directory.`);
      files.push(...walk(root));
    }
    files.push(...agentFiles(join(repoRoot, 'packages', pkg)));
  }
  files.push(...agentFiles(repoRoot));
  for (const root of SCRIPT_ROOTS) {
    const path = join(repoRoot, root);
    if (!existsSync(path)) continue;
    if (!statSync(path).isDirectory()) fail(`cannot scan ${path}: it is not a directory.`);
    files.push(...walk(path).filter((file) => relative(repoRoot, file).split(sep).join('/') !== SELF));
  }
  if (files.length === 0) {
    fail(`the scan found no files under ${repoRoot} — a guard that reads nothing proves nothing.`);
  }
  return files.sort();
}

// ---------------------------------------------------------------------------------------------
// Masking and matching

/**
 * Blank out comments in a JS/TS-family source, keeping every other character and every newline in
 * place so line numbers stay exact. Comments are for maintainers; the rules are about text a model
 * or a shell receives.
 *
 * Strings and template literals are left intact (a `//` inside one is not a comment). Regex
 * literals are not modelled: a regex containing `/*` would mask the rest of the file. None exists
 * in this repo, and the cost of being wrong is a missed finding, never a false one.
 */
function maskComments(text) {
  const out = text.split('');
  let state = 'code';
  let quote = '';
  for (let i = 0; i < text.length; i += 1) {
    const c = text[i];
    const next = text[i + 1];
    if (state === 'code') {
      if (c === '/' && next === '/') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'line';
        i += 1;
      } else if (c === '/' && next === '*') {
        out[i] = ' ';
        out[i + 1] = ' ';
        state = 'block';
        i += 1;
      } else if (c === '"' || c === "'" || c === '`') {
        state = 'string';
        quote = c;
      }
      continue;
    }
    if (state === 'string') {
      if (c === '\\') {
        i += 1;
      } else if (c === quote) {
        state = 'code';
      }
      continue;
    }
    if (state === 'line') {
      if (c === '\n') {
        state = 'code';
      } else {
        out[i] = ' ';
      }
      continue;
    }
    // Block comment: the closing delimiter is consumed as a pair and normal code resumes after it.
    if (c === '*' && next === '/') {
      out[i] = ' ';
      out[i + 1] = ' ';
      state = 'code';
      i += 1;
    } else if (c !== '\n') {
      out[i] = ' ';
    }
  }
  return out.join('');
}

/**
 * A token in command position: not glued to a word, a module name (`my.git`), or a hidden
 * directory (`.git`).
 *
 * A `/` before it is *not* excluded, so a path-qualified binary (`/usr/bin/git commit`) is caught.
 * A path that merely contains the word (`~/.pi/agent/git/github.com/...`) still passes, because what
 * follows such a `git` is `/github.com/...`, not a subcommand.
 */
const commandAt = (name) => new RegExp(`(^|[^A-Za-z0-9_.])${name}\\b`, 'g');

const GIT_AT = commandAt('git');
const JJ_AT = commandAt('jj');

/** Options that take the *next* token as their argument, so it is not the subcommand. */
const GIT_VALUE_FLAGS = new Set(['-c', '-C']);
const JJ_VALUE_FLAGS = new Set(['-R', '--repository', '--at-op']);

/**
 * The subcommand of a `git …`/`jj …` occurrence: the first bare token, with git's global options
 * skipped (`-c key=value`, `-C <dir>`, `--no-optional-locks`, `--literal-pathspecs`).
 *
 * `TRAILING` is why a command at the end of an English sentence is still a command: "Never run git
 * push." hands the token `push.`, and `[git push]` hands `push]`. No git or jj verb contains any of
 * those characters, so stripping them can only ever reveal a verb — and a rules file is written in
 * exactly that shape ("Never run git push."), which is the text this guard exists to read.
 */
const TRAILING = /[`"'),;:.!?\]}>]+$/;

function subcommandOf(rest, valueFlags = GIT_VALUE_FLAGS) {
  const tokens = rest.trim().split(/\s+/).filter(Boolean);
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (valueFlags.has(token)) {
      i += 1;
      continue;
    }
    if (token.startsWith('-')) continue;
    return token.replace(TRAILING, '').toLowerCase();
  }
  return undefined;
}

/**
 * A line with its shell continuations folded in: `git \` + `commit -m x` on the next line is one
 * command, and the finding is reported against the line the command starts on.
 */
function folded(lines, index) {
  let text = lines[index];
  let next = index;
  while (/\\\s*$/.test(text) && next + 1 < lines.length) {
    next += 1;
    text = `${text.slice(0, -1)} ${lines[next]}`;
  }
  return text;
}

/** Every command-form finding on one line, as [rule id, message]. */
function commandsIn(line) {
  const found = [];
  for (const [name, pattern, classify, valueFlags] of [
    ['git', GIT_AT, gitRule, GIT_VALUE_FLAGS],
    ['jj', JJ_AT, jjRule, JJ_VALUE_FLAGS],
  ]) {
    pattern.lastIndex = 0;
    for (const match of line.matchAll(pattern)) {
      const at = match.index + match[1].length;
      const verb = subcommandOf(line.slice(at + name.length), valueFlags);
      const rule = verb === undefined ? undefined : classify(verb);
      if (rule !== undefined) found.push(rule);
    }
  }
  return found;
}

function gitRule(verb) {
  const remedy = GIT_WRITES.get(verb);
  if (remedy !== undefined) return [`git:${verb}`, `git ${verb} — ${remedy}`];
  // Not a writing verb: a read (`rev-parse`) or a noun ("git commands"). Both pass.
  return undefined;
}

/**
 * The argv form a JS/TS body writes a command in: `execFileSync("git", ["commit", …])`,
 * `pi.exec("jj", ["workspace", "add"])`, `` exec(`jj`, [`commit`]) ``.
 *
 * This is the shape the repo's own TypeScript uses, so it is the likeliest way pi-vcs's command
 * tables reach another package — the regression a text-only lint cannot see. Symmetric on purpose:
 * a git call is judged by `GIT_WRITES` and passes if the verb only reads, while a jj call is judged
 * by `JJ_COMMANDS` and fails on any subcommand, exactly like the text rules.
 *
 * An *adjacent* `"git", [...]` literal is matched whether it is a call or a table: the regex cannot
 * tell a call from a table, and the finding is worth more than the distinction. A flat
 * `["git", "commit"]` (git inside the array) and a multi-line argv call are **not** matched — the
 * first has no adjacent pair, the second puts the verb past the end of the line.
 *
 * git's global options are skipped the same way `subcommandOf` skips them (`-c`/`-C` take a value),
 * and so are jj's (`-R`/`--repository`/`--at-op`).
 */
const ARGV_AT = /(['"`])(git|jj)\1\s*,\s*\[\s*/g;

function argvFormsIn(line) {
  const found = [];
  ARGV_AT.lastIndex = 0;
  for (const match of line.matchAll(ARGV_AT)) {
    const [, , name] = match;
    const rest = line.slice(match.index + match[0].length);
    const close = rest.indexOf(']');
    const valueFlags = name === 'git' ? GIT_VALUE_FLAGS : JJ_VALUE_FLAGS;
    const verb = firstVerbLiteral(close === -1 ? rest : rest.slice(0, close), valueFlags);
    const rule = verb === undefined ? undefined : (name === 'git' ? gitRule : jjRule)(verb);
    if (rule !== undefined) found.push(rule);
  }
  return found;
}

/**
 * The first string literal of an argv array that is not a flag: the subcommand.
 *
 * The array body is already bounded, and only the first few literals are read, so a second call
 * later on the same line cannot contribute a verb.
 */
function firstVerbLiteral(body, valueFlags) {
  const literals = [...body.matchAll(/(['"`])([^'"`\\]*)\1/g)].slice(0, 8);
  for (let i = 0; i < literals.length; i += 1) {
    const value = literals[i][2];
    // `-c key=value` / `-R <dir>` take the next literal as their argument, not as the subcommand.
    if (valueFlags.has(value)) {
      i += 1;
      continue;
    }
    if (value.startsWith('-')) continue;
    return value.toLowerCase();
  }
  return undefined;
}

function jjRule(verb) {
  if (!JJ_COMMANDS.has(verb)) return undefined;
  return [`jj:${verb}`, `jj ${verb} — use the vcs tool instead`];
}

/**
 * Every finding in one file: command forms first, then the prose rules on lines the command rules
 * did not already report, so a `git worktree add` line produces one finding rather than two.
 */
function findingsFor(path, text) {
  const file = relative(repoRoot, path).split(sep).join('/');
  // packages/pi-vcs is the one place git and jj are the subject: its command strings are the
  // implementation the whole epic routes through. It is held to the prose rules only, because a
  // model reads its refusals and notices even though it may spell the commands behind them.
  const isModule = file.startsWith('packages/pi-vcs/');
  // One body, and both rule families read it: comments are a note to maintainers, not text a
  // model or a shell receives, so a design note that says "git merge" is not a violation —
  // while the sentence a user reads is a string literal and cannot hide behind a comment.
  const isSource = HAS_COMMENTS.test(file);
  const body = isSource ? maskComments(text) : text;
  const findings = [];
  const lines = body.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = i + 1;
    // The argv form is a JS/TS shape, so it is asked only of JS/TS bodies.
    const commands = isModule
      ? []
      : [...commandsIn(folded(lines, i)), ...(isSource ? argvFormsIn(lines[i]) : [])];
    for (const [rule, message] of commands) findings.push({ file, line, rule, message });
    if (commands.length > 0) continue;
    // Prose only on a line the command rules did not already report, so one line yields one
    // finding (`git worktree add` is reported as the command, not twice).
    for (const [rule, pattern, message] of PROSE) {
      if (pattern.test(lines[i])) findings.push({ file, line, rule, message });
    }
  }
  return findings;
}


// ---------------------------------------------------------------------------------------------
// Running the guard

const allowed = new Map(ALLOW.map((entry) => [`${entry.file}\u0000${entry.rule}`, { ...entry, used: 0 }]));
const findings = [];
const sawFiles = new Set();
let scanned = 0;

for (const path of scanSet()) {
  let text;
  try {
    const size = statSync(path).size;
    if (size > MAX_BYTES) continue;
    text = readFileSync(path, 'utf8');
  } catch (error) {
    fail(`cannot read ${path} (${error.message})`);
  }
  scanned += 1;
  sawFiles.add(relative(repoRoot, path).split(sep).join('/'));
  for (const finding of findingsFor(path, text)) {
    const exemption = allowed.get(`${finding.file}\u0000${finding.rule}`);
    if (exemption === undefined) {
      findings.push(finding);
      continue;
    }
    exemption.used += 1;
  }
}

// An exemption that suppressed nothing is a claim nobody re-checked: report it as a finding so a
// stale row cannot sit in the table looking like coverage. Checked only for a file the scan
// actually read — in a partial tree (the guard's own tests build one per case) a row points at a
// path that is simply not there, and a row whose file has been deleted is review's business, not
// something a walk can tell apart from a checkout that only carries part of the repo.
const stale = [...allowed.values()].filter((entry) => entry.used === 0 && sawFiles.has(entry.file));

if (findings.length === 0 && stale.length === 0) {
  const excused = [...allowed.values()].reduce((sum, entry) => sum + entry.used, 0);
  const rows = [...allowed.values()].filter((entry) => entry.used > 0).length;
  console.log(
    `OK: no VCS writes or VCS-specific prose outside packages/pi-vcs (${scanned} files scanned, ` +
      `${excused} finding${excused === 1 ? '' : 's'} excused by ${rows} reviewed ` +
      `exemption${rows === 1 ? '' : 's'}).`,
  );
  process.exit(0);
}

for (const finding of findings) console.log(`${finding.file}:${finding.line}: ${finding.message}`);
for (const entry of stale) {
  console.log(
    `${entry.file}: stale exemption ${entry.rule} — nothing matched it, so it no longer covers ` +
      `anything (${entry.reason}). Remove the row from ALLOW.`,
  );
}

console.error(
  `\nVCS-neutrality gate FAILED: ${findings.length} finding${findings.length === 1 ? '' : 's'}` +
    `${stale.length === 0 ? '' : `, ${stale.length} stale exemption${stale.length === 1 ? '' : 's'}`}. ` +
    'Nothing outside packages/pi-vcs may write VCS state, and model-facing text must not name a ' +
    'VCS command: route the work through the `vcs` tool (or the pi-vcs module API) instead.',
);
process.exit(1);
