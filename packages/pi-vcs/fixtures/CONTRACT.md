# Directory shapes — the shared contract

`vcs-shapes.json` beside this file describes the checkout shapes pi-rex treats as supported, as
**recipes** rather than trees: each shape is the sequence of commands that builds it in an empty
directory. Nothing here is a fixture tree on disk, because a git or jj checkout cannot be committed
as data — only the instructions that produce it can be shared. `ShapeRecipe` in `src/shapes.ts` is
the same contract as a type, so a consumer can parse the file against declared field names.

The file is meant to be consumed by more than one repository. A consumer fetches it **at a pinned
commit with a sha256 check**, then builds each shape in its own temporary directory and asserts what
its own detection/status reports against the `expect` block. The pin keeps the repositories
independent — a commit here cannot redden a consumer's suite — and the checksum catches a divergent
copy the moment either side bumps.

Field names, the meaning of `expect` and the rules in this document are the API. They are plain on
purpose: no absolute paths, no machine-specific values, nothing that depends on where the file was
read from.

## The container

Three rules, in this order. They are load-bearing, not advice: a consumer that gets them wrong
builds something that is not the shape.

1. **Each shape gets its own empty temporary parent** — `mkdtemp` or equivalent, one per shape.
2. **Create the build directory inside that parent and run `build` there.** The directory is the
   shape's `buildDir`, or `main` when the shape does not declare one. Every command runs **in** that
   directory, and every path the recipe writes — `files` keys, `probe`, the `../x` arguments a
   sibling recipe creates — is relative to it.
3. **Shapes never share a parent.** `linked-git-worktree` and `jj-workspace` both write `../feat` —
   a path *outside* the build directory — so a shared parent makes the second shape's
   `git worktree add` collide with the first one's directory, and building straight in
   `mkdtempSync(...)` writes to one `<tmp>/feat` shared by the whole machine.

`git-bare-with-siblings` declares `"buildDir": "seed"` for the same reason: it builds a commit in
`seed`, clones it bare into the sibling `../repo`, and adds the sibling worktree `../feat` the shape
then probes — this repository's own layout, where the main checkout is a **bare** repository beside
every feature checkout.

`git-wrapper-main` is the other shape a version-1 consumer could not build: the repository is the
build directory and the checkout in use is nested at `<build>/main`, so the probe is `.` and the
base it must report is `./main` (rule 2 of the `base` resolution below). It reports `dirty: true`
because that nested checkout is an untracked directory of the outer repository — the layout's own
consequence, and what makes the wrapper's `status` honest about it.

Those two shapes declare `"buildDir": "main"`, which is why `expect.base: "../main"` resolves to the
main checkout: from the probe directory (`../feat` inside the parent), `..` is the parent and
`main` is the build directory beside it. A consumer may name the build directory as it likes for the
other shapes — their base is `.` — but for these two the name is part of the expectation.

The recipes pass `-c commit.gpgsign=false`, so a machine with commit signing configured globally
builds the same tree, and a failure is about the shape and never about a signing key.

## The recipe format

```jsonc
{
  "version": 1,
  "shapes": [
    {
      "name": "jj-workspace",                  // unique, stable; used in failure messages
      "buildDir": "main",                      // optional: the build dir inside the temporary
                                               // parent, default "main"
      "build": [["git", "init", "-q", "-b", "main", "."], …],  // argv lists, run in order
      "files": { "untracked.txt": "…" },       // optional: files written after `build`
      "probe": "../feat",                      // the directory detection is asked about
      "expect": { "vcs": "jj", "root": ".", "base": "../main" },
      "expectDirty": true,                     // optional: uncommitted work; absent means clean
      "expectNotices": 1,                       // optional: notices on the first detection
      "expectGitVisible": true                 // optional: git resolves expect.root afterwards
    }
  ]
}
```

- `build` is a list of argv arrays, not shell lines: each is executed directly (no shell) with the
  shape's build directory as the working directory. A non-zero exit is a failure that names the
  shape and the command.
- `files` maps a path relative to the build directory to its contents, written after `build`.
- `probe` is a path relative to the build directory: the directory the consumer must hand to its
  probe code.
- `expect` paths (`root`, `base`) are **relative to the probe directory**: `.` is the probed
  directory itself, `..` its parent. A consumer resolves them against its own absolute probe path
  before comparing, so no absolute path ever enters this file.
- `expectDirty` is `dirty` (below) after the build; a shape that omits it must report `dirty: false`.
- `expectNotices` counts the notices of the **first** detection after `build` — the one that may
  convert a non-colocated checkout. Detect the same directory a second time and it converts
  nothing, so the second call's notices are empty; this field says nothing about that call.
- `expectGitVisible` runs `git --no-optional-locks rev-parse --show-toplevel` at the probe after
  detection and requires its output to equal the resolved `expect.root`.

## The three states

Detection asks two questions — is this a jj checkout, is this a git checkout — and no configuration,
environment variable or setting changes the answer.

| state | how it looks | result |
| --- | --- | --- |
| plain git | `git --no-optional-locks rev-parse --show-toplevel` answers, jj does not | `vcs: "git"`, no notice |
| colocated jj | both answer, and with the same root | `vcs: "jj"`, no notice |
| non-colocated jj | `jj workspace root` answers, git sees no repository at all | `vcs: "jj"`, **exactly one** notice |

A non-colocated jj checkout is converted in place, once: `jj git colocation enable`, and the notice
records that it happened (`jj-non-colocated` in this file is the shape that pins it). The
conversion is jj's own command, so even here git never mutates VCS state. Afterwards
`git --no-optional-locks rev-parse --show-toplevel` resolves the same root — that is the
`expectGitVisible` assertion — because every later git read in a jj checkout depends on it.

In a jj checkout only jj mutates VCS state (commits, refs/bookmarks, the index, workspace
registrations); git is read-only there and every git command is spelled
`git --no-optional-locks <verb> …`.

## The result fields

- `vcs` is `"git"` or `"jj"` — whichever owns the directory.
- `root` is the **absolute** checkout root: jj's workspace root, or git's toplevel.
- `base` is a **directory**, never a revision: where `main` lives, so a caller can compare work
  against it. Resolution order:
  1. the **main worktree of the common git dir** — `git --no-optional-locks rev-parse
     --git-common-dir`, whose parent is the main checkout (or, when that path's basename is not
     `.git`, the path itself, which is how a repository whose git dir *is* the repository answers).
     Never a position in `git worktree list --porcelain`: that order is not a contract, and a
     repository with no `bare` entry read positionally makes the base the copy being worked in. In
     a jj checkout the primary workspace is that main worktree, so a secondary workspace —
     `jj-workspace` — is based on the primary, never on itself, exactly as a linked git worktree
     is (`linked-git-worktree`). That answer is used only when the directory it names is one of
     **this jj repo's workspaces**: a jj checkout that is a linked git worktree of another
     repository's (a bare wrapper with a worktree beside it, `jj git init` run inside that
     worktree) gets a common dir belonging to the wrapper, which holds no `.jj` and no working
     copy, and a base there is a directory no jj command can run in. A jj checkout git does not
     see (a jj repo nested inside a git repo, the one shape detection reports as not colocated)
     resolves no main checkout at all: git's answer there belongs to the enclosing repository, so
     the base falls through to rule 2 and never leaves the checkout;
  2. a directory at `<root>/main`, or a jj workspace named `main` — the wrapper layout, where the
     repository is the parent and the checkout is `<root>/main`;
  3. otherwise `root` itself, which is the plain-git, `jj-colocated` and `jj-non-colocated` answer.
- `dirty` is `true` exactly when the VCS itself reports uncommitted work: git
  `--no-optional-locks status --porcelain` with any output, jj `diff --from @- --to @
  --name-only` with any output. It is never inferred from a timestamp or a directory listing, and a
  probe that failed is an error rather than `dirty: false` — a teardown guard acts on this field.
- `notices` are one line per state change the call had to make, and they belong to the call that
  made them: converting a non-colocated jj checkout (one line), or a parent `.jj` that covers this
  checkout while the checkout itself is git (one line). A detection that changed nothing returns
  none, which is the ordinary answer.

A revision for a range never comes from `base`; it comes from the VCS's own merge-base question
(git `merge-base`, jj's equivalent revset). `base` names a directory so that both repositories can
agree on it without agreeing on how ranges are computed.

The result also carries `worktree` (the jj workspace name, or the git root path) and, when the work
has a single name, `ref` — the git branch that is checked out, or the jj bookmark the work carries.
Those are local to this repository's consumers and are not part of the shared contract.

## Names

A branch or bookmark name becomes a directory name the same way in both VCSs: `/` is replaced by
`-`, so `feat/x` becomes `feat-x`. `git check-ref-format --branch` is the validator for a name in
both VCSs: it works in a colocated jj checkout, and it is stricter than jj's own bookmark parser, so
a name git accepts is a name both accept.

## Versions

**The artifact version is `2`.** Version 2 adds `git-wrapper-main` and `git-bare-with-siblings` —
the two shapes version 1 described in prose and no consumer could build — and changes nothing else:
the field names, the recipe format and every expectation in version 1 are unchanged, so a consumer
that pins version 1 reads this file with the same parser. What a version-1 consumer must not do is
tell its human it has verified shapes it has not built; the bump is the signal to add them.

jj **0.47** or newer. `jj git colocation enable` and its idempotence, and workspace creation with
`--colocate`, are what the three states and the `jj-workspace` recipe rely on. An older jj, or a
conversion that fails, is a loud error naming the remedy — never a degraded mode. git **2.28** or
newer: the recipes use `git init -b`, and every git read is spelled `git --no-optional-locks`.

This repository's own suite (`test/shapes.test.mjs`) builds every shape here with real git and jj
and asserts the same conclusions, and its CI installs jj 0.47.1 with the tarball's sha256 checked —
so a shape cannot rot into a silent skip on either side.
