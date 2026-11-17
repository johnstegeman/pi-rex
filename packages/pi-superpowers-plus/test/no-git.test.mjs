// Contract test: no workflow surface in this package tells an agent to run git.
// (docs/superpowers/specs/2026-11-04-pi-superpowers-plus-jj-design.md §4)
//
// pi-rex runs on jj, and this package is what an agent reads while working in a pi-rex
// workspace. One `git commit` left in a skill is an instruction the next agent follows, so
// the doctrine is pinned here instead of trusted: every surface below is scanned for a git
// invocation, and a finding fails with the file, the line, and the §2 mapping-table row that
// says what to write instead.
//
// Two things are deliberately NOT findings:
//   - jj's own remote namespace (`jj git push`, `jj git fetch`, `jj git clone`, `jj git init`).
//     Those are jj subcommands; the token `git` inside them is not a git command.
//   - `skills/systematic-debugging/**`, whose reference files quote `git init` inside
//     illustrative bug stories (§1). That is history being told, not workflow being taught.
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// §4's surface list is the scope of record. The SDD scripts directory is inside `skills/**`
// and is named again by §4 because it is where the shell scripts live; the scan de-duplicates
// by path, so naming it twice costs nothing and keeps the list recognisable against the design.
const SURFACES = [
  { dir: "skills", exclude: ["skills/systematic-debugging"] },
  { dir: "agent-templates" },
  { dir: "extensions" },
  // The widget's Rex pane: the renderer, the bridge, the layout arithmetic and the state
  // protocol. They ship and they run on the user's tab, so they are a workflow surface too.
  { dir: "pane" },
  { dir: "skills/subagent-driven-development/scripts" },
];

// A git invocation: the token `git` followed by one of its subcommands (§4's list). git's global
// options may sit between the two, and this package's own git-era prose is full of
// `git -C "$dir" rev-parse …`, so each option-shaped word is stepped over — with at most one
// non-option value after it — before the subcommand. Nothing else is skipped: a line that merely
// mentions git ("the git repository …") still has to name a subcommand to be a finding.
const GIT_SUBCOMMANDS =
  "add|commit|diff|rev-parse|rev-list|worktree|merge-base|push|pull|branch|status|log|checkout|reset|stash|init|merge";
const GIT_GLOBAL_OPTIONS = "(?:\\s+-{1,2}[\\w-]+(?:=\\S+)?(?:\\s+[^\\s-]\\S*)?)*";
const GIT_INVOCATION = new RegExp(`\\bgit${GIT_GLOBAL_OPTIONS}\\s+(${GIT_SUBCOMMANDS})\\b`, "gi");

// jj's own subcommands, removed before matching so `jj git push` cannot read as `git push`.
// jj's global options step over exactly as git's do — `jj -R "$WS" git push -b main` is a jj
// command, and reading it as `git push` would be a false positive. Text that begins `jj` is jj's
// namespace by construction, so widening this costs no true finding.
// Removed in place (no newline inserted), so line numbers stay true.
const JJ_GIT_SUBCOMMAND = new RegExp(`\\bjj${GIT_GLOBAL_OPTIONS}\\s+git\\b`, "gi");

// A `"git"` literal in a code file: `spawn("git", …)` shells out, and so does the same literal
// parked in a variable (`const cmd = "git"`) for a call one line later — the target is the
// finding, not the shape of the call, so the literal is what is matched. The one exception is a
// line that also names `jj`: `jj("git", "init", "--colocate")` passes it as a jj argument, which
// is the correct jj spelling and must not be flagged. That is a property of the line, not of the
// file, so a `"git"` cannot hide behind a `jj` mentioned elsewhere in the same file.
const GIT_LITERAL = /["'`]git["'`]/g;
const NAMES_JJ = /\bjj\b/;
const CODE_FILE = /\.(?:c|m)?(?:j|t)s$/;

// §2's command mapping, as the remedy each finding carries. Narrow rows first: the first row
// whose pattern matches the offending line wins, so the fallback can stay generic.
const REMEDIES = [
  [/["'`]git["'`]/, "no shelling out to git: call `jj` instead — `jj workspace root`, `jj diff`, `jj log -r @-`"],
  [/rev-parse\s+--show-toplevel/, "`jj workspace root`"],
  [
    /rev-parse\s+--git-common-dir/,
    "`jj workspace root`, then take the dirname twice of `<root>/.jj/repo` — the checkout (wrapper) root",
  ],
  [
    /rev-parse\s+--show-superproject/,
    "nothing: jj has no submodule concept, so the guard has nothing to guard against — drop it",
  ],
  [/rev-parse\s+HEAD/, "`jj log -r @- --no-graph -T 'change_id.short()'` — a change id, never a commit sha"],
  [/rev-list/, "`jj log -r 'A..B' --no-graph -T '\"x\"' | wc -c`"],
  [/branch\s+--show-current/, "`jj bookmark list` (the bookmark whose target is `@`)"],
  [/status/, "`jj status` (the working copy is always the diff against `@-`); `jj diff --from @- --to @ --name-only`"],
  [/worktree/, '`jj workspace add --colocate "<path>"`, then `jj bookmark create "<name>" -r @`'],
  [/merge-base/, "`jj log -r 'fork_point(main | @)' -n 1 --no-graph -T 'change_id.short()'` — the branch point"],
  [/log\b.*--oneline/, "`jj log -r 'A..B' --no-graph -T 'change_id.short() ++ \" \" ++ description.first_line()'`"],
  [/push/, "`jj bookmark set <name> -r <change>`, then `jj git push -b <name>`"],
  [/pull/, "`jj git fetch`, then `jj rebase -b @ -o main@origin` (`-b` rebases the branch; `-o` is `--onto`)"],
  [/checkout/, "`jj new <rev>` to start work on top of it, or `jj edit <rev>` to amend it"],
  [/reset/, "`jj restore --from <rev> [-- <paths>]`, or `jj abandon` to drop a change"],
  [/stash/, "nothing to stash: the working copy is already a change — `jj new` shelves it"],
  [/add/, 'nothing to stage: `jj commit -m "msg"` describes the whole working copy'],
  [/commit/, '`jj commit -m "msg"` (describes the working copy and creates the next empty one)'],
  [/init/, "`jj git init --colocate` — or, in a pi-rex wrapper, the workspace `gws` already made"],
  [/merge\b/, "move the base bookmark forward: `jj bookmark set main -r <change>` (a fast-forward)"],
  [/diff/, "`jj diff` (against `@-`), or `jj diff --from A --to B --context N [-- <paths>]`"],
];
const REMEDY_FALLBACK =
  "`jj` — see the command mapping table in docs/superpowers/specs/2026-11-04-pi-superpowers-plus-jj-design.md §2";

// The allowlist holds occurrences, not files (§4): an allowlist of files would let a git call
// come back inside a file that was already listed. Both entries are required — each must appear
// exactly once in its file, so deleting or rewording one fails this test rather than quietly
// leaving a stale permission behind.
const ALLOWED_OCCURRENCES = [
  {
    file: "skills/using-jj-workspaces/reference/quick-reference.md",
    text: "git checkout <name>",
    why: "the `wt` re-attach bridge, for humans only: `wt` reads the branch, `jj git push` does not need it (§1, §3.1.1)",
  },
  {
    file: "skills/using-jj-workspaces/SKILL.md",
    text: "wt step copy-ignored --require-include",
    why: "`wt`'s own setup hook, reused for a workspace an agent created by hand; `wt` stays as it is (§3.1.1, Non-goals)",
  },
];

/** Every file under `dir`, recursively, skipping node_modules. */
function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.name === "node_modules") return [];
    const path = join(dir, entry.name);
    return entry.isDirectory() ? walk(path) : [path];
  });
}

/** Each surface's scanned files, as paths relative to the package root. */
function scannedSurfaces() {
  return SURFACES.map((surface) => ({
    dir: surface.dir,
    files: walk(join(root, surface.dir))
      .map((path) => relative(root, path))
      .filter((rel) => !(surface.exclude ?? []).some((prefix) => rel.startsWith(`${prefix}/`))),
  }));
}

/** The files to read. The surfaces overlap — the SDD scripts live inside `skills/**` — so read each once. */
function scannedFiles(surfaces) {
  return [...new Set(surfaces.flatMap((surface) => surface.files))];
}

/** Git findings in one file's text, as `{ file, line, match, source }`. */
function scanText(file, text) {
  const isCode = CODE_FILE.test(file);
  const findings = [];
  text.split("\n").forEach((line, index) => {
    const scrubbed = line.replace(JJ_GIT_SUBCOMMAND, "jj-own-subcommand");
    for (const match of scrubbed.matchAll(GIT_INVOCATION)) {
      findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
    }
    if (!isCode || NAMES_JJ.test(line)) return;
    for (const match of line.matchAll(GIT_LITERAL)) {
      findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
    }
  });
  return findings;
}

/** The §2 row that says what to write instead of `source`. */
function remedy(source) {
  const row = REMEDIES.find(([pattern]) => pattern.test(source));
  return row ? row[1] : REMEDY_FALLBACK;
}

/** The failure message: file, line, the offending text, and the fix. */
function report(findings) {
  const detail = findings.map((f) => `${f.file}:${f.line} — ${f.match}\n    write instead: ${remedy(f.source)}`);
  return [
    `git must not appear in this package's workflow surfaces (design §4: ${findings.length} finding(s)).`,
    "jj's own subcommands (jj git push, jj git fetch, jj git clone) do not count; these are git's.",
    ...detail,
    "",
    "If an occurrence is deliberate and human-only, add it to ALLOWED_OCCURRENCES in this file with its reason.",
  ].join("\n");
}

test("no workflow surface names a git invocation", () => {
  const surfaces = scannedSurfaces();
  // Guard against a vacuous pass: a scan that found no files would accept anything.
  for (const surface of surfaces) {
    assert.ok(surface.files.length > 0, `surface '${surface.dir}' yielded no files to scan`);
  }

  const allowed = new Set(ALLOWED_OCCURRENCES.map((entry) => `${entry.file}\n${entry.text}`));
  const findings = scannedFiles(surfaces)
    .flatMap((file) => scanText(file, readFileSync(join(root, file), "utf8")))
    .filter((finding) => !allowed.has(`${finding.file}\n${finding.source}`));

  assert.deepEqual(findings, [], report(findings));
});

test("the matcher bites on a plausible reintroduction and not on jj's own subcommands", () => {
  const flags = (file, line) => scanText(file, line).length > 0;
  const prose = "skills/brainstorming/SKILL.md";
  const code = "extensions/set-phase.mjs";

  // §2's left column, plus the option-carrying shape this package's own git era used
  // (`git -C "$dir" rev-parse …`): the lines an agent would actually write again.
  for (const line of [
    "git commit -m x",
    "Run `git rev-parse --show-toplevel` to find the root.",
    "git add -A && git commit -m wip",
    "git diff -U10 A..B",
    'git worktree add "$path" -b "$BRANCH"',
    "git merge-base origin/main HEAD",
    "Then `git push -u origin <branch>`.",
    "BASE=$(git rev-parse HEAD)",
    "git status --porcelain",
    'R=$(git -C "$dir" rev-parse --show-toplevel)',
    "git -c user.email=a@b commit -m y",
    "git --no-pager log --oneline",
  ]) {
    assert.ok(flags(prose, line), `the scan must flag a reintroduced git call: ${line}`);
  }
  for (const line of [
    'const out = execFileSync("git", ["rev-parse", "--show-toplevel"]);',
    'spawn("git", args);',
    // The target parked in a variable is the same shell-out one line later: the literal is the
    // finding, not the call shape.
    'const cmd = "git"; spawn(cmd, args);',
    'run("git", args);',
  ]) {
    assert.ok(flags(code, line), `the scan must flag a "git" literal in code: ${line}`);
  }

  // Not invocations: jj's own namespace (with or without jj's global options between `jj` and
  // `git`), prose that mentions git without naming a command, and a jj call passing "git" as an
  // argument. Each of these is correct today and must stay correct.
  for (const line of [
    "jj git push -b main",
    "jj git fetch",
    "jj git clone https://example.com/repo.git",
    // jj's global options step over: `-R <dir>` is still jj talking, not git.
    'jj -R "$WS" git push -b main',
    "`jj git push` and `jj git fetch` are jj subcommands.",
    "The working copy is always the diff against `@-`, unlike the git index.",
    "pi install git:github.com/johnstegeman/pi-rex",
    "the same guarantee git spells with a lease-guarded force push",
    "the git-backed store lives in the wrapper",
    "the git repository status is fine here",
    "`.gitignore` excludes `.superpowers/`",
    "    1 file changed, 2 insertions(+)",
    "diff --git a/a.txt b/a.txt",
  ]) {
    assert.ok(!flags(prose, line), `a non-invocation must not be flagged: ${line}`);
  }
  for (const line of ['jj("git", "init", "--colocate");', "assert.doesNotMatch(src, /\\bgit\\b/);"]) {
    assert.ok(!flags(code, line), `jj's own subcommand in code must not be flagged: ${line}`);
  }

  // The remedy is the point of the message: each finding has to say what to write instead.
  assert.match(remedy("git commit -m x"), /jj commit -m/);
  assert.match(remedy("git rev-parse --show-toplevel"), /jj workspace root/);
  assert.match(remedy("git rev-parse HEAD"), /change id/);
  assert.match(remedy("git add -A && git commit -m wip"), /nothing to stage/);
  assert.match(remedy('execFileSync("git", ["status"])'), /shelling out to git/);
});

test("the allowlist is exactly two required occurrences, each present once", () => {
  assert.equal(ALLOWED_OCCURRENCES.length, 2, "design §4 expects exactly two allowed occurrences");

  for (const entry of ALLOWED_OCCURRENCES) {
    const text = readFileSync(join(root, entry.file), "utf8");
    const lines = text.split("\n").filter((line) => line.trim() === entry.text);
    assert.equal(
      lines.length,
      1,
      `the allowed occurrence "${entry.text}" must appear exactly once in ${entry.file} (${entry.why}); found ${lines.length} — update ALLOWED_OCCURRENCES deliberately if the text moved`,
    );
  }

  // The two entries must be in different files: two permissions for one file would hide a
  // second git call in a file already granted one.
  const files = new Set(ALLOWED_OCCURRENCES.map((entry) => entry.file));
  assert.equal(files.size, ALLOWED_OCCURRENCES.length, "each allowed occurrence lives in its own file");
});

test("the scan covers the five surfaces and the systematic-debugging exclusion", () => {
  const surfaces = scannedSurfaces();
  const dirs = surfaces.map((surface) => surface.dir);
  assert.deepEqual(dirs, [
    "skills",
    "agent-templates",
    "extensions",
    "pane",
    "skills/subagent-driven-development/scripts",
  ]);

  const all = scannedFiles(surfaces);
  assert.ok(all.length > 60, `the scan must cover the package's workflow surfaces; found ${all.length} files`);
  assert.ok(
    all.every((file) => !file.startsWith("skills/systematic-debugging/")),
    "systematic-debugging is excluded by path, not by luck",
  );
  // The one surface inside another: the SDD scripts are the part of `skills/**` §4 names twice.
  assert.deepEqual(
    surfaces[4].files.sort(),
    surfaces[0].files.filter((file) => file.startsWith("skills/subagent-driven-development/scripts/")).sort(),
    "the SDD scripts surface is the shell-script corner of skills/**",
  );
  for (const file of [
    "skills/brainstorming/SKILL.md",
    "agent-templates/implementer.md",
    "extensions/set-phase.mjs",
    "pane/widget-pane.mjs",
    "pane/pane-bridge.mjs",
  ]) {
    assert.ok(all.includes(file), `${file} is inside a scanned surface`);
  }
});
