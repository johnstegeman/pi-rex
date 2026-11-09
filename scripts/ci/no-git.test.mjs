// Contract test: nothing in this repo's workflow surfaces tells an agent to run git or wt.
// (docs/superpowers/specs/2026-11-06-pi-rex-retire-git-design.md §5)
//
// pi-rex runs on jj, and its packages are what an agent reads while working in a pi-rex
// workspace. One `git commit` left in a skill is an instruction the next agent follows, so the
// doctrine is pinned here instead of trusted: every surface below is scanned for a git or wt
// invocation, and a finding fails with the file, the line, and the mapping-table row that says
// what to write instead (§2 for git, §6 for worktrunk).
//
// Deliberately NOT findings:
//   - jj's own remote namespace (`jj git push`, `jj git fetch`, `jj git clone`, `jj git init`).
//     Those are jj subcommands; the token `git` inside them is not a git command.
//   - `wt` as a filename: `.config/wt.toml` survives (§6) and names no subcommand.
//   - the paths in EXCLUSIONS, each asserted below: docs, changelogs, readmes, the
//     systematic-debugging stories that quote `git init`, dependencies, and this file itself.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../..", import.meta.url));

// The workflow directories every package is scanned for, whether or not it has them: §5's
// surface list, one glob per directory name. A package that grows a `scripts/` dir is covered
// without touching this file.
const PACKAGE_DIRS = ["src", "test", "extensions", "pane", "skills", "agent-templates", "scripts"];

const SURFACES = [
  { name: "packages/*/{src,test,extensions,pane,skills,agent-templates,scripts}", dir: "packages", globs: PACKAGE_DIRS },
  // An AGENTS.md is agent-facing prose — the same standard as a skill, and the
  // file an agent working in that package reads first.
  { name: "packages/*/AGENTS.md", dir: "packages", fileNames: ["AGENTS.md"] },
  { name: "scripts", dir: "scripts" },
  {
    // `.worktreeinclude` is optional: `djo copy-ignored` reads it as a list of literal paths and
    // copies every ignored entry when it is absent, so a checkout without it is legitimate and
    // the surface skips it (see `surfaceFiles`). Every other file listed here must exist.
    name: "package.json, mise.toml, .gitignore, .worktreeinclude (when present)",
    dir: ".",
    files: ["package.json", "mise.toml", ".gitignore", ".worktreeinclude"],
  },
  // `.config/wt.toml` keeps its filename — dojjo reads it (§6) — so the directory is scanned
  // and the file has to stay clean by content, not by being skipped.
  { name: ".config", dir: ".config" },
];

// Excluded by path, each with the reason it is not a workflow surface (§5). These are not
// permissions for git calls — the allowlist is, below — they are paths a scan has no business
// in: history being told, dependencies, jj's own store, and this file's own patterns.
const EXCLUSIONS = [
  {
    what: "docs/",
    // Root-level only: a package that grew `src/docs/` must not inherit the
    // exclusion, or an invocation could hide in the one place the walk skips.
    pattern: /^docs\//,
    why: "specs and design records are history (§5)",
    samples: ["docs/superpowers/specs/2026-11-06-pi-rex-retire-git-design.md"],
  },
  {
    what: "**/CHANGELOG.md",
    pattern: /(?:^|\/)CHANGELOG\.md$/,
    why: "entries already written describe the past (§5)",
    samples: ["packages/pi-subagents/CHANGELOG.md", "packages/pi-superpowers-plus/CHANGELOG.md"],
  },
  {
    what: "**/README.md",
    pattern: /(?:^|\/)README\.md$/,
    why: "package readmes describe a published package, not this repo's workflow (§5)",
    samples: ["packages/pi-subagents/README.md", "packages/pi-beads/README.md"],
  },
  {
    what: "skills/systematic-debugging/",
    pattern: /(?:^|\/)skills\/systematic-debugging\//,
    why: "its reference files quote `git init` inside bug stories — history being told (§5)",
    samples: ["packages/pi-superpowers-plus/skills/systematic-debugging/defense-in-depth.md"],
  },
  {
    what: "node_modules/",
    pattern: /(?:^|\/)node_modules\//,
    why: "dependencies are installed, not authored here (§5)",
    samples: ["packages/pi-subagents/node_modules/vitest/package.json"],
  },
  {
    what: ".jj/",
    pattern: /^\.jj\//,
    why: "jj's own store, not a workflow surface (§5)",
    samples: [".jj/repo/store/type"],
  },
  {
    what: ".beads/",
    pattern: /^\.beads\//,
    why: "issue-tracker state, not a workflow surface (§5)",
    // A sample path only: `.beads/` is gitignored tracker state, so it is absent on a clean
    // checkout. The predicate is what this asserts — no scanned file may sit under it.
    samples: [".beads/interactions.jsonl"],
  },
  {
    what: "scripts/fixtures/",
    pattern: /^scripts\/fixtures\//,
    why: "test fixtures carry recorded data, not instructions (§5)",
    samples: ["scripts/fixtures/workspace-key-vectors.json"],
  },
  {
    what: "scripts/ci/no-git.test.mjs",
    pattern: /^scripts\/ci\/no-git\.test\.mjs$/,
    why: "the guard contains every pattern it hunts, and a scan that flagged its own matcher would be unusable (§5)",
    samples: ["scripts/ci/no-git.test.mjs"],
  },
];

// A git invocation: the token `git` followed by one of its subcommands (§2's list). git's global
// options may sit between the two, and this repo's own git-era code and prose is full of
// `git -C "$dir" rev-parse …`, so each option-shaped word is stepped over — with at most one
// non-option value after it — before the subcommand. Nothing else is skipped: a line that merely
// mentions git ("the git repository …") still has to name a subcommand to be a finding.
const GIT_SUBCOMMANDS =
  "add|commit|diff|rev-parse|rev-list|worktree|merge-base|push|pull|fetch|clone|remote|show|rebase|cherry-pick|branch|status|log|checkout|switch|restore|reset|stash|init|merge|rm|mv|tag|config|submodule|reflog|clean|blame|gc|apply|am|format-patch";
const GIT_GLOBAL_OPTIONS = "(?:\\s+-{1,2}[\\w-]+(?:=\\S+)?(?:\\s+[^\\s-]\\S*)?)*";
const GIT_INVOCATION = new RegExp(`\\bgit${GIT_GLOBAL_OPTIONS}\\s+(${GIT_SUBCOMMANDS})\\b`, "gi");

// jj's own subcommands, removed before matching so `jj git push` cannot read as `git push`.
// jj's global options step over exactly as git's do — `jj -R "$WS" git push -b main` is a jj
// command, and reading it as `git push` would be a false positive. Text that begins `jj` is jj's
// namespace by construction, so widening this costs no true finding.
// Removed in place (no newline inserted), so line numbers stay true.
const JJ_GIT_SUBCOMMAND = new RegExp(`\\bjj${GIT_GLOBAL_OPTIONS}\\s+git\\b`, "gi");

// Worktrunk is gone (§6), and `wt remove` / `wt step` / `wt hook` are invocations the git regex
// cannot see. `wt` as a filename is not an invocation: `.config/wt.toml` has no space after the
// name, so it cannot match here.
const WT_SUBCOMMANDS = "remove|step|hook|list|switch|prune|merge";
const WT_INVOCATION = new RegExp(`\\bwt\\s+(${WT_SUBCOMMANDS})\\b`, "g");

// A `"git"` literal in a code file: `spawn("git", …)` shells out, and so does the same literal
// parked in a variable (`const cmd = "git"`) for a call one line later — the target is the
// finding, not the shape of the call, so the literal is what is matched. The one exception is a
// line that also names `jj`: `jj("git", "init", "--colocate")` passes it as a jj argument, which
// is the correct jj spelling and must not be flagged. That is a property of the line, not of the
// file, so a `"git"` cannot hide behind a `jj` mentioned elsewhere in the same file.
const GIT_LITERAL = /["'`]git["'`]/g;
const NAMES_JJ = /\bjj\b/;
// The same rule for worktrunk's own name: a shell-out spelled `spawn("wt", …)` is the same
// shell-out one line later when the literal is parked in a variable. A line that also names
// `jj` or `djo` is exempt, as with `"git"`: those are the sanctioned spellings, and a line that
// carries one is passing `wt` as an argument rather than building a command out of it.
const WT_LITERAL = /["'`]wt["'`]/g;
const NAMES_JJ_OR_DJO = /\b(?:jj|djo)\b/;
const CODE_FILE = /\.(?:(?:c|m)?(?:j|t)s|sh|bash|zsh|py|jsx|tsx)$/;

// §2's command mapping, as the remedy each finding carries, plus §6's worktrunk row. Narrow rows
// first: the first row whose pattern matches the offending line wins, so the fallback can stay
// generic.
const REMEDIES = [
  [
    /\bwt\s+merge\b/,
    "worktrunk is gone: bring the work in with `jj rebase -r <rev> -d main`, or move the base bookmark forward",
  ],
  [
    /(?:\bwt\s+(?:remove|step|hook|list|switch|prune|merge)\b|["'`]wt["'`])/,
    "`djo remove <name> -y`, `djo copy-ignored --from main`, `djo switch <name>` — worktrunk is gone (design §6)",
  ],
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
  [/worktree/, '`jj workspace add "<path>"`, then `jj bookmark create "<name>" -r @`'],
  [/merge-base/, "`jj log -r 'fork_point(main | @)' -n 1 --no-graph -T 'change_id.short()'` — the branch point"],
  [/log\b.*--oneline/, "`jj log -r 'A..B' --no-graph -T 'change_id.short() ++ \" \" ++ description.first_line()'`"],
  [/push/, "`jj bookmark set <name> -r <change>`, then `jj git push -b <name>`"],
  [/fetch/, "`jj git fetch`, then `jj rebase -b @ -o main@origin`"],
  [/clone/, "`jj git clone <url>`"],
  [/pull/, "`jj git fetch`, then `jj rebase -b @ -o main@origin` (`-b` rebases the branch; `-o` is `--onto`)"],
  [/checkout/, "`jj new <rev>` to start work on top of it, or `jj edit <rev>` to amend it"],
  [/\bswitch\b/, "`jj new <rev>` to start work on top of it, or `jj edit <rev>` to amend it — there is no branch to switch to"],
  [/\brestore\b/, "`jj restore --from <rev> [-- <paths>]`, or `jj abandon` to drop a change"],
  [/(?:^|\s)rm\s/, "nothing to stage: delete the file and jj records it — `jj file untrack <path>` stops tracking one"],
  [/(?:^|\s)mv\s/, "just move the file: jj follows the rename, there is no move command"],
  [/(?:^|\s)tag\s/, "`jj bookmark create <name> -r <rev>` — jj's movable name for a revision, and it can move"],
  [/(?:^|\s)config\s/, "`jj config set --repo <name> <value>` (or `--user`) for configuration"],
  [/(?:^|\s)clean\s/, "nothing to clean: the working copy is already a change — `jj abandon` drops it, `jj restore --from <rev>` puts files back"],
  [/(?:^|\s)blame\s/, "`jj log -p -r <rev> -- <path>` shows who changed which line"],
  [/\breflog\b/, "`jj op log` is the reflog, and `jj undo` / `jj op restore <op>` undoes anything it lists"],
  [/\bsubmodule\b/, "nothing: jj has no submodule concept — vendor the files or track the other repo separately"],
  [/(?:^|\s)(?:apply|am|format-patch)\s/, "`jj log -p --git -r <rev>` prints a patch, and `jj git fetch` brings changes in — there is no patch-apply step"],
  [/reset/, "`jj restore --from <rev> [-- <paths>]`, or `jj abandon` to drop a change"],
  [/stash/, "nothing to stash: the working copy is already a change — `jj new` shelves it"],
  [/add/, 'nothing to stage: `jj commit -m "msg"` describes the whole working copy'],
  [/commit/, '`jj commit -m "msg"` (describes the working copy and creates the next empty one)'],
  [/init/, "`jj git init --colocate` — or, in a pi-rex wrapper, the workspace `djo` already made"],
  [/merge\b/, "move the base bookmark forward: `jj bookmark set main -r <change>` (a fast-forward)"],
  [/diff/, "`jj diff` (against `@-`), or `jj diff --from A --to B --context N [-- <paths>]`"],
];
const REMEDY_FALLBACK = "`jj` — see the REMEDIES table in this file for the command mapping";

// The allowlist holds occurrences, not files (§5): an allowlist of files would let a git call
// come back inside a file that was already listed. Each entry is required — it must appear
// exactly once in its file, so deleting or rewording one fails this test rather than quietly
// leaving a stale permission behind. Every one of these names git *on purpose*: a real git
// binary is what manufactures a state jj cannot, or a `git` shim is what proves nothing ran it.
const ALLOWED_OCCURRENCES = [
  {
    file: "packages/pi-superpowers-plus/test/finish-audit.test.mjs",
    text: 'const gitPath = resolveBinary("git", "the divergence fixture needs git\'s object plumbing");',
    why: "a real divergent() state cannot be manufactured with jj's own commands: the fixture needs git's object plumbing to rewrite a commit header, and a test that cannot build the state it audits is not testing the audit",
  },
  {
    file: "packages/pi-superpowers-plus/test/beads-molecule-widget-adapter.test.mjs",
    text: 'writeFileSync(join(SHIM_DIR, "git"), `#!/bin/sh\\ntouch ${JSON.stringify(GIT_MARKER)}\\nexit 1\\n`, { mode: 0o755 });',
    why: "the shim is the runtime proof that nothing shells out to git; deleting it to satisfy the guard would cost more than the guard is worth",
  },
  {
    file: "packages/pi-superpowers-plus/test/formula-seed-shadow.test.mjs",
    text: 'writeFileSync(join(SHIM_DIR, "git"), `#!/bin/sh\\ntouch ${JSON.stringify(GIT_MARKER)}\\nexit 1\\n`, { mode: 0o755 });',
    why: "the shim is the runtime proof that nothing shells out to git; deleting it to satisfy the guard would cost more than the guard is worth",
  },
  {
    file: "packages/pi-superpowers-plus/test/jj-scripts.test.mjs",
    text: 'const gitShim = join(shim, "git");',
    why: "the shim is the runtime proof that nothing shells out to git; deleting it to satisfy the guard would cost more than the guard is worth",
  },
];

/** True when `rel` — a path relative to the repo root — sits on an excluded path. */
function excluded(rel) {
  return EXCLUSIONS.some((entry) => entry.pattern.test(rel));
}

/**
 * Every file under `relDir`, recursively, as paths relative to the repo root. Excluded
 * directories are pruned rather than filtered afterwards: node_modules alone is hundreds of
 * megabytes, and nothing in it could ever be a finding.
 */
function walk(relDir) {
  return readdirSync(join(root, relDir), { withFileTypes: true }).flatMap((entry) => {
    const rel = relDir === "." ? entry.name : join(relDir, entry.name);
    if (excluded(rel)) return [];
    return entry.isDirectory() ? walk(rel) : [rel];
  });
}

/** True when `rel` names a directory in this checkout. */
function isDirectory(rel) {
  try {
    return statSync(join(root, rel)).isDirectory();
  } catch {
    return false;
  }
}

function surfaceFiles(surface) {
  if (surface.files) {
    // A named file that is not in this checkout is not a surface. `.worktreeinclude` is the one
    // optional member: `djo copy-ignored` reads it as a list of literal paths and copies every
    // ignored entry when it is absent, so a workspace without it is a legitimate state — and
    // reading it would be an ENOENT rather than a finding. Existence is decided here, on a file
    // that is meant to exist, instead of being swallowed by a try/catch around the read.
    return surface.files.filter((rel) => existsSync(join(root, rel)) && !excluded(rel));
  }
  if (surface.fileNames) {
    // One file per package directory, when that package has it: the set is
    // optional by nature (no package has to ship an AGENTS.md), so this adds no
    // vacuity — the surface count is still asserted, and at least one package
    // does ship one.
    return readdirSync(join(root, surface.dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !excluded(join(surface.dir, entry.name)))
      .flatMap((entry) =>
        surface.fileNames
          .map((name) => join(surface.dir, entry.name, name))
          .filter((rel) => {
            try {
              return statSync(join(root, rel)).isFile() && !excluded(rel);
            } catch {
              return false;
            }
          }),
      );
  }
  if (surface.globs) {
    return readdirSync(join(root, surface.dir), { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !excluded(join(surface.dir, entry.name)))
      .flatMap((entry) =>
        surface.globs
          .map((name) => join(surface.dir, entry.name, name))
          .filter(isDirectory)
          .flatMap((rel) => walk(rel)),
      );
  }
  return walk(surface.dir);
}

/** Every surface with the files it yields. */
function scannedSurfaces() {
  return SURFACES.map((surface) => ({ name: surface.name, files: surfaceFiles(surface) }));
}

/** The files to read. Surfaces may overlap once a package grows a nested directory, so read each once. */
function scannedFiles(surfaces) {
  return [...new Set(surfaces.flatMap((surface) => surface.files))];
}

// The characters `djo copy-ignored` would have to expand, and does not: a line carrying one matches
// no path literally, so it copies nothing — silently.
const INCLUDE_GLOB_CHARS = /[*?[\]]/;

/**
 * Why `line` of `.worktreeinclude` is not a literal path `djo copy-ignored` can match, or null
 * when it is one (a blank line included). `djo copy-ignored` expands no globs, ignores a
 * non-matching entry silently, and the format has no comments — every line is a path — so a glob
 * or a `#` line copies nothing while looking like it worked.
 */
function includeLineProblem(line) {
  const text = line.trim();
  if (text === "") return null;
  if (text.startsWith("#")) return "a '#' line is a path to djo copy-ignored, not a comment, so it matches nothing";
  const glob = text.match(INCLUDE_GLOB_CHARS);
  if (glob) return `'${glob[0]}' makes it a glob, and djo copy-ignored expands no globs`;
  return null;
}

/** git/wt findings in one file's text, as `{ file, line, match, source }`. */
function scanText(file, text) {
  const isCode = CODE_FILE.test(file);
  const findings = [];
  text.split("\n").forEach((line, index) => {
    const scrubbed = line.replace(JJ_GIT_SUBCOMMAND, "jj-own-subcommand");
    for (const match of scrubbed.matchAll(GIT_INVOCATION)) {
      findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
    }
    for (const match of scrubbed.matchAll(WT_INVOCATION)) {
      findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
    }
    if (!isCode) return;
    if (!NAMES_JJ.test(line)) {
      for (const match of line.matchAll(GIT_LITERAL)) {
        findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
      }
    }
    if (!NAMES_JJ_OR_DJO.test(line)) {
      for (const match of line.matchAll(WT_LITERAL)) {
        findings.push({ file, line: index + 1, match: match[0], source: line.trim() });
      }
    }
  });
  return findings;
}

/** The remedy row that says what to write instead of `source`. */
function remedy(source) {
  const row = REMEDIES.find(([pattern]) => pattern.test(source));
  return row ? row[1] : REMEDY_FALLBACK;
}

/** The failure message: file, line, the offending text, and the fix. */
function report(findings) {
  const detail = findings.map((f) => `${f.file}:${f.line} — ${f.match}\n    write instead: ${remedy(f.source)}`);
  return [
    `git and wt must not appear in this repo's workflow surfaces (design §5: ${findings.length} finding(s)).`,
    "jj's own subcommands (jj git push, jj git fetch, jj git clone) do not count; these are git's or worktrunk's.",
    ...detail,
    "",
    "If an occurrence is deliberate and cannot be replaced, add it to ALLOWED_OCCURRENCES in this file with its reason.",
  ].join("\n");
}

test("no workflow surface names a git or wt invocation", () => {
  const surfaces = scannedSurfaces();
  // Guard against a vacuous pass: a scan that found no files would accept anything.
  for (const surface of surfaces) {
    assert.ok(surface.files.length > 0, `surface '${surface.name}' yielded no files to scan`);
  }

  const allowed = new Set(ALLOWED_OCCURRENCES.map((entry) => `${entry.file}\n${entry.text}`));
  const findings = scannedFiles(surfaces)
    .flatMap((file) => scanText(file, readFileSync(join(root, file), "utf8")))
    .filter((finding) => !allowed.has(`${finding.file}\n${finding.source}`));

  assert.deepEqual(findings, [], report(findings));
});

test("the matcher bites on a plausible reintroduction and not on jj's own subcommands", () => {
  const flags = (file, line) => scanText(file, line).length > 0;
  const prose = "packages/pi-superpowers-plus/skills/brainstorming/SKILL.md";
  const code = "packages/pi-superpowers-plus/extensions/set-phase.mjs";

  // §2's left column, plus the option-carrying shape this repo's own git era used
  // (`git -C "$dir" rev-parse …`), plus §6's worktrunk commands: the lines an agent would
  // actually write again.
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
    "git switch main",
    "git restore .",
    'R=$(git -C "$dir" rev-parse --show-toplevel)',
    "git -c user.email=a@b commit -m y",
    "git --no-pager log --oneline",
    "git fetch origin",
    "git clone https://example.com/x.git",
    // The subcommands with no other coverage: without a line each, dropping one
    // from the alternation would leave every test green.
    "git mv a.txt b.txt",
    "git tag -d v1",
    "git config user.name x",
    "git clean -fd",
    "git blame a.txt",
    "git reflog",
    "git submodule update",
    "git apply p.patch",
    "git am p.mbox",
    "git format-patch -1",
    "wt remove feat-x",
    "wt step copy-ignored --require-include",
    "wt hook post-start",
    "wt merge feat-x",
  ]) {
    assert.ok(flags(prose, line), `the scan must flag a reintroduced git or wt call: ${line}`);
  }
  for (const line of [
    'const out = execFileSync("git", ["rev-parse", "--show-toplevel"]);',
    'spawn("git", args);',
    // The target parked in a variable is the same shell-out one line later: the literal is the
    // finding, not the call shape.
    'const cmd = "git"; spawn(cmd, args);',
    // The jj escape is jj-only: a `djo` mention on the line does not exempt a
    // `"git"` literal, because djo took worktrunk's place, not git's.
    'const cmd = "git"; // djo took over',
    'run("git", args);',
    // §6's worktrunk, spelled as a string: the same shell-out, one variable later.
    'spawn("wt", ["remove", name]);',
  ]) {
    assert.ok(flags(code, line), `the scan must flag a "git" or "wt" literal in code: ${line}`);
  }

  // Not invocations: jj's own namespace (with or without jj's global options between `jj` and
  // `git`), prose that mentions git without naming a command, `wt` as a filename, and a jj call
  // passing "git" as an argument. Each of these is correct today and must stay correct.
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
    "The hook in `.config/wt.toml` survives; dojjo reads it.",
    "worktrunk is gone, so `wt.toml` is a filename and nothing more",
  ]) {
    assert.ok(!flags(prose, line), `a non-invocation must not be flagged: ${line}`);
  }
  // A file that is neither JavaScript nor TypeScript is still a surface that can
  // shell out: `subprocess.run(["git", …])` in a `.py` helper is the same
  // finding, and the literal rule must not stop at the packages' own languages.
  for (const file of ["scripts/ci/thing.sh", "scripts/x.bash", "scripts/y.zsh", "tools/x.py", "ui/app.jsx", "ui/app.tsx"]) {
    assert.ok(flags(file, 'run(["git", "status"])'), `the literal rule must cover ${file}`);
  }
  for (const line of ['jj("git", "init", "--colocate");', "assert.doesNotMatch(src, /\\bgit\\b/);"]) {
    assert.ok(!flags(code, line), `jj's own subcommand in code must not be flagged: ${line}`);
  }
  // The `"wt"` escape: a line that names `djo` is describing the tool that replaced worktrunk,
  // in the same way `jj("git", …)` is passing git an argument rather than running it.
  for (const line of ['const replaced = "wt"; // djo took over']) {
    assert.ok(!flags(code, line), `a "wt" quoted as history must not be flagged: ${line}`);
  }

  // The remedy is the point of the message: each finding has to say what to write instead.
  assert.match(remedy("git commit -m x"), /jj commit -m/);
  assert.match(remedy("git rev-parse --show-toplevel"), /jj workspace root/);
  assert.match(remedy("git rev-parse HEAD"), /change id/);
  assert.match(remedy("git add -A && git commit -m wip"), /nothing to stage/);
  assert.match(remedy('execFileSync("git", ["status"])'), /shelling out to git/);
  assert.match(remedy("wt remove feat-x"), /djo remove <name> -y/);
  assert.match(remedy("wt step copy-ignored --require-include"), /djo copy-ignored --from main/);
  assert.match(remedy('git worktree add "$path" -b "$BRANCH"'), /jj workspace add "<path>"/);
  assert.match(remedy("git push -u origin <branch>"), /jj bookmark set <name> -r <change>/);
  assert.match(remedy("git fetch origin"), /jj git fetch/);
  assert.match(remedy("git clone https://example.com/x.git"), /jj git clone/);
  assert.match(remedy('execFileSync("wt", ["remove", name])'), /djo remove <name> -y/);
  assert.match(remedy("git switch main"), /jj new <rev>/);
  assert.match(remedy("git restore ."), /jj restore --from/);
  assert.match(remedy("git rm a.txt"), /nothing to stage/);
  assert.match(remedy("git tag -d v1"), /jj bookmark create/);
  assert.match(remedy("git config user.name x"), /jj config set --repo/);
  assert.match(remedy("git clean -fd"), /nothing to clean/);
  assert.match(remedy("git blame a.txt"), /jj log -p -r/);
  assert.match(remedy("wt merge feat-x"), /jj rebase -r <rev> -d main/);
});

test("the allowlist is exactly four required occurrences, each present once, each in its own file", () => {
  assert.equal(ALLOWED_OCCURRENCES.length, 4, "design §5 expects exactly four allowed occurrences");

  for (const entry of ALLOWED_OCCURRENCES) {
    const text = readFileSync(join(root, entry.file), "utf8");
    const lines = text.split("\n").filter((line) => line.trim() === entry.text);
    assert.equal(
      lines.length,
      1,
      `the allowed occurrence "${entry.text}" must appear exactly once in ${entry.file} (${entry.why}); found ${lines.length} — update ALLOWED_OCCURRENCES deliberately if the text moved`,
    );
  }

  // The four entries must be in four different files: two permissions for one file would hide a
  // second git call in a file already granted one.
  const files = new Set(ALLOWED_OCCURRENCES.map((entry) => entry.file));
  assert.equal(files.size, ALLOWED_OCCURRENCES.length, "each allowed occurrence lives in its own file");
});

test("the scan covers every surface and every exclusion", () => {
  const surfaces = scannedSurfaces();
  assert.deepEqual(
    surfaces.map((surface) => surface.name),
    [
      "packages/*/{src,test,extensions,pane,skills,agent-templates,scripts}",
      "packages/*/AGENTS.md",
      "scripts",
      "package.json, mise.toml, .gitignore, .worktreeinclude (when present)",
      ".config",
    ],
  );

  const all = scannedFiles(surfaces);
  // Every package that has even one workflow directory must contribute files: a count threshold
  // would still pass with a whole package's surface dropped, so each is checked by name.
  const packages = readdirSync(join(root, "packages"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}`);
  assert.ok(packages.length > 0, "there is at least one package to scan");
  for (const name of packages) {
    const hasSurface = PACKAGE_DIRS.some((dir) => isDirectory(`${name}/${dir}`));
    if (!hasSurface) continue;
    assert.ok(
      all.some((file) => file.startsWith(`${name}/`)),
      `package '${name}' has a workflow directory but yielded no scanned file`
    );
  }

  // `.worktreeinclude` is the one optional member of this list: `djo copy-ignored` copies every
  // ignored entry when the file is absent, so it is required here only when it is in the checkout —
  // and then it must be covered like any other surface. Every other name has to exist.
  for (const file of [
    "packages/pi-beads/src/index.ts",
    "packages/pi-beads/test/pi-beads.test.mjs",
    "packages/pi-beads/skills/beads/SKILL.md",
    "packages/pi-subagents/src/workspace.ts",
    "packages/pi-subagents/AGENTS.md",
    "packages/pi-subagents/test/agent-manager.test.ts",
    "packages/codemode-bootstrap/test/activator.test.mjs",
    "packages/pi-superpowers-plus/extensions/set-phase.mjs",
    "packages/pi-superpowers-plus/pane/widget-pane.mjs",
    "packages/pi-superpowers-plus/agent-templates/implementer.md",
    "packages/pi-superpowers-plus/skills/brainstorming/SKILL.md",
    "packages/pi-superpowers-plus/skills/subagent-driven-development/scripts/review-package",
    "scripts/ci/package-gate.mjs",
    "scripts/ci/package-gate.test.mjs",
    "package.json",
    "mise.toml",
    ".gitignore",
    ".config/wt.toml",
  ]) {
    assert.ok(all.includes(file), `${file} is inside a scanned surface`);
  }
  if (existsSync(join(root, ".worktreeinclude"))) {
    assert.ok(all.includes(".worktreeinclude"), ".worktreeinclude is inside a scanned surface when present");
  }

  // Every exclusion, by path, with the reason recorded — not by luck, and not by the walk
  // happening not to reach it.
  for (const entry of EXCLUSIONS) {
    assert.ok(entry.why.length > 20, `exclusion ${entry.what} must say why it is not a workflow surface`);
    for (const sample of entry.samples) {
      assert.ok(entry.pattern.test(sample), `${entry.what} must exclude ${sample}`);
      assert.ok(!all.includes(sample), `${entry.what} must keep ${sample} out of the scan`);
    }
  }

  // These exist in every checkout and each one names a real git or wt call, so its exclusion is
  // load-bearing: drop the exclusion and the scan would fail on it.
  for (const file of [
    "docs/superpowers/specs/2026-11-06-pi-rex-retire-git-design.md",
    "packages/pi-subagents/CHANGELOG.md",
    "packages/pi-superpowers-plus/skills/systematic-debugging/defense-in-depth.md",
  ]) {
    assert.ok(excluded(file), `${file} is excluded by path`);
    assert.ok(!all.includes(file), `${file} must not be scanned`);
    assert.ok(
      scanText(file, readFileSync(join(root, file), "utf8")).length > 0,
      `${file} names a git invocation and is excluded by path, not by luck`,
    );
  }

  // The subagents README is excluded as a published package's readme, and it no longer needs the
  // exclusion: its isolation docs name `jj workspace add` and `jj rebase`, so the scan would pass
  // on it either way. Asserted clean rather than left to the exclusion, so a git invocation cannot
  // creep back in behind a path the walk never visits. This one README is deliberately held to the
  // workflow standard the rest of `EXCLUSIONS` exempts (`**/README.md`), because it is what an agent
  // reads before running an isolated subagent: the stricter rule here is intended, not a leak.
  assert.ok(excluded("packages/pi-subagents/README.md"), "the subagents README is excluded by path");
  assert.ok(!all.includes("packages/pi-subagents/README.md"), "the subagents README must not be scanned");
  assert.deepEqual(
    scanText("packages/pi-subagents/README.md", readFileSync(join(root, "packages/pi-subagents/README.md"), "utf8")),
    [],
    "the subagents README names no git invocation",
  );

  // `.config/wt.toml` keeps its filename but not its worktrunk commands (§6): it has to exist, and it
  // is scanned and clean — the filename is not an invocation, and the file may not carry one.
  assert.ok(all.includes(".config/wt.toml"), ".config/wt.toml is scanned");
  assert.deepEqual(
    scanText(".config/wt.toml", readFileSync(join(root, ".config/wt.toml"), "utf8")),
    [],
    ".config/wt.toml names no git or wt invocation"
  );
  // `.worktreeinclude` is what `djo copy-ignored` reads. It is scanned and clean when present; when
  // it is absent there is nothing to scan and the copy hook is simply off, which is a pass — the
  // same rule the surface itself follows, so a checkout without it is not an ENOENT.
  if (existsSync(join(root, ".worktreeinclude"))) {
    assert.ok(all.includes(".worktreeinclude"), ".worktreeinclude is scanned when present");
    assert.deepEqual(
      scanText(".worktreeinclude", readFileSync(join(root, ".worktreeinclude"), "utf8")),
      [],
      ".worktreeinclude names no git or wt invocation"
    );
  }
});

test("the guard excludes itself by path", () => {
  const self = "scripts/ci/no-git.test.mjs";
  const all = scannedFiles(scannedSurfaces());
  assert.ok(!all.includes(self), "the guard must not scan its own matcher");
  assert.ok(excluded(self), "the exclusion is by path, not incidental");
  assert.ok(
    scanText(self, readFileSync(join(root, self), "utf8")).length > 0,
    "the guard file contains the patterns it hunts, which is why it excludes itself",
  );

  // Moved, not copied: the per-package scan is gone, and the repo-wide one is what the root
  // chain runs (§5).
  assert.ok(!all.includes("packages/pi-superpowers-plus/test/no-git.test.mjs"), "the per-package guard must be deleted, not left behind");
  const rootPackage = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  assert.match(rootPackage.scripts.test, /^node --test scripts\/ci\/no-git\.test\.mjs && /, "the root test chain starts with the guard");
  const packagePackage = JSON.parse(readFileSync(join(root, "packages/pi-superpowers-plus/package.json"), "utf8"));
  assert.ok(!packagePackage.scripts.test.includes("no-git.test.mjs"), "the package no longer runs its own copy of the guard");
});

test("every line of .worktreeinclude is a literal path djo copy-ignored can match", (t) => {
  const rel = ".worktreeinclude";
  // The conversion runbook may also delete the file, and `djo copy-ignored` copies every ignored
  // entry when it is absent: there is nothing to check, which is a pass rather than a skip of the
  // predicate below (that is asserted on its own data either way).
  if (!existsSync(join(root, rel))) {
    t.diagnostic(`${rel} is absent: nothing to check — without it, djo copy-ignored copies every ignored entry`);
    return;
  }

  const bad = readFileSync(join(root, rel), "utf8")
    .split("\n")
    .map((line, index) => ({ number: index + 1, text: line.trim(), problem: includeLineProblem(line) }))
    .filter((entry) => entry.problem !== null);
  assert.deepEqual(
    bad.map(
      (entry) =>
        `${rel}:${entry.number} — "${entry.text}": ${entry.problem}.\n` +
        "    djo copy-ignored expands no globs and ignores a non-matching entry silently, so this line copies nothing and looks like it worked.",
    ),
    [],
    `${rel} must list literal paths, one per line, and nothing else`
  );

  // The predicate is what bites, so it is asserted on its own data: the file's current content
  // passing must not be the only thing between a `*.env` line and a silent no-op copy.
  for (const line of [".env*", "*.env", "env[0-9]", "# comment", ".env?", "a]b", "  .env*  "]) {
    assert.ok(includeLineProblem(line), `the literal-path rule must reject ${JSON.stringify(line)}`);
  }
  for (const line of [".env", ".env.integration", "packages/pi-beads/node_modules", "", "   "]) {
    assert.equal(includeLineProblem(line), null, `the literal-path rule must accept ${JSON.stringify(line)}`);
  }
});

