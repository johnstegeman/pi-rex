# Directory shapes — the shared contract

`vcs-shapes.json` beside this file describes the checkout shapes pi-rex treats as supported, as
**recipes** rather than trees: each shape is the sequence of commands that builds it in an empty
directory. Nothing here is a fixture tree on disk, because a git or jj checkout cannot be committed
as data — only the instructions that produce it can be shared.

The file is meant to be consumed by more than one repository. A consumer fetches it **at a pinned
commit with a sha256 check**, then builds each shape in its own temporary directory and asserts what
its own detection/status reports against the `expect` block. The pin keeps the repositories
independent — a commit here cannot redden a consumer's suite — and the checksum catches a divergent
copy the moment either side bumps.

Field names, the meaning of `expect` and the rules in this document are the API. They are plain on
purpose: no absolute paths, no machine-specific values, nothing that depends on where the file was
read from.

## The recipe format

```jsonc
{
  "version": 1,
  "shapes": [
    {
      "name": "jj-workspace",                  // unique, stable; used in failure messages
      "build": [["git", "init", "-q", "-b", "main", "."], …],  // argv lists, run in order
      "files": { "untracked.txt": "…" },       // optional: files written after `build`
      "probe": "../feat",                      // the directory detection is asked about
      "expect": { "vcs": "jj", "root": ".", "base": "../main" },
      "expectDirty": true,                     // optional: the checkout holds uncommitted work
      "expectNotices": 1,                       // optional: exactly this many notices
      "expectGitVisible": true                  // optional: git resolves the same root afterwards
    }
  ]
}
```

- `build` is a list of argv arrays, not shell lines: each is executed directly (no shell) with the
  shape's **build directory** as the working directory. A non-zero exit is a failure that names the
  shape and the command.
- The build directory is a fresh directory the consumer creates; the shapes that need a sibling
  create it at `../feat`, inside the same temporary parent, never inside the consumer's own
  checkout. The two shapes whose base is `../main` (`linked-git-worktree`, `jj-workspace`) therefore
  call their build directory `main`: the main checkout is a sibling of the probed one, and that is
  the directory `base` names.
- `files` maps a path relative to the build directory to its contents, written after `build`.
- `probe` is a path relative to the build directory: the directory the consumer must hand to its
  probe code.
- `expect` paths (`root`, `base`) are **relative to the probe directory**: `.` is the probed
  directory itself, `..` its parent. A consumer resolves them against its own absolute probe path
  before comparing, so no absolute path ever enters this file.

## The three states

Detection asks two questions — is this a jj checkout, is this a git checkout — and no configuration,
environment variable or setting changes the answer.

| state | how it looks | result |
| --- | --- | --- |
| plain git | `git rev-parse --show-toplevel` answers, jj does not | `vcs: "git"`, no notice |
| colocated jj | both answer, and with the same root | `vcs: "jj"`, no notice |
| non-colocated jj | `jj workspace root` answers, git sees no repository at all | `vcs: "jj"`, **exactly one** notice |

A non-colocated jj checkout is converted in place, once: `jj git colocation enable`, and the notice
records that it happened (`jj-non-colocated` in this file is the shape that pins it). The
conversion is jj's own command, so even here git never mutates VCS state. Afterwards git resolves
the same root — that is the `expectGitVisible` assertion — because every later git read in a jj
checkout depends on it.

In a jj checkout only jj mutates VCS state (commits, refs/bookmarks, the index, workspace
registrations); git is read-only there and every git command is spelled
`git --no-optional-locks <verb> …`.

## `vcs`, `root` and `base`

- `vcs` is `"git"` or `"jj"` — whichever owns the directory.
- `root` is the **absolute** checkout root: jj's workspace root, or git's toplevel.
- `base` is a **directory**, never a revision: where `main` lives, so a caller can compare work
  against it. Resolution order:
  1. the **main worktree of the common git dir** (`git worktree list --porcelain`, the entry flagged
     main/bare). In a jj checkout the primary workspace is that main worktree, so a secondary
     workspace — `jj-workspace` — is based on the primary, never on itself, exactly as a linked git
     worktree is (`linked-git-worktree`);
  2. a directory at `<root>/main`, or a jj workspace named `main` — the wrapper layout, where the
     repository is the parent and the checkout is `<root>/main`;
  3. otherwise `root` itself, which is the plain-git, `jj-colocated` and `jj-non-colocated` answer.

A revision for a range never comes from `base`; it comes from the VCS's own merge-base question
(git `merge-base`, jj's equivalent revset). `base` names a directory so that both repositories can
agree on it without agreeing on how ranges are computed.

## Names

A branch or bookmark name becomes a directory name the same way in both VCSs: `/` is replaced by
`-`, so `feat/x` becomes `feat-x`. `git check-ref-format --branch` is the validator for a name in
both VCSs: it works in a colocated jj checkout, and it is stricter than jj's own bookmark parser, so
a name git accepts is a name both accept.

## Versions

jj **0.47** or newer. `jj git colocation enable` and its idempotence, and workspace creation with
`--colocate`, are what the three states and the `jj-workspace` recipe rely on. An older jj, or a
conversion that fails, is a loud error naming the remedy — never a degraded mode. git **2.28** or
newer: the recipes use `git init -b`, and every git read is spelled `git --no-optional-locks`.

This repository's own suite (`test/shapes.test.mjs`) builds every shape here with real git and jj
and asserts the same conclusions, and its CI installs jj 0.47.1 — so a shape cannot rot into a
silent skip on either side.
