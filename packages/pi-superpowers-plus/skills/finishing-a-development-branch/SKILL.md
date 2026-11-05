---
name: finishing-a-development-branch
description: Use when implementation is complete, all tests pass, and you need to decide how to integrate the work
disable-model-invocation: true
---

> **Related skills:** Verify tests pass with `/skill:verification-before-completion`. Consider `/skill:requesting-code-review` before merging.

# Finishing a Development Branch

## Overview

**Core principle:** Verify tests → Detect environment → Present options → Execute choice → Clean up.

**Announce at start:** "I'm using the finishing-a-development-branch skill to complete this work."

**At the start of the skill**, call `set_phase({ phase: "development" })`.

## Step 1: Verify Tests

Run the project's full test suite (`npm test` / `cargo test` / `pytest` / `go test ./...`).

**If tests fail**, report the failures and stop — the menu comes after a green suite:

```
Tests failing (<N> failures). Must fix before completing:

[Show failures]
```

**If tests pass:** continue to Step 2.

## Step 2: Detect Environment

```bash
ROOT=$(jj workspace root)
# <root>/.jj/repo is a pointer FILE in a linked workspace, the store DIRECTORY in the wrapper.
if [ -f "$ROOT/.jj/repo" ]; then
  SHARED=$(cd "$ROOT/.jj" && cd "$(cat repo)" && pwd -P)
else
  SHARED=$(cd "$ROOT/.jj/repo" && pwd -P)
fi
WRAPPER=$(dirname "$(dirname "$SHARED")")
# Capture now, while still inside the workspace — Step 7 removes the directory
WORKSPACE=$ROOT
jj workspace list
jj bookmark list -r @     # does @ carry a bookmark?
```

The workspace's position decides how cleanup works; the bookmark list only tells you whether the work still needs naming.

| State | Menu | Cleanup |
|-------|------|---------|
| `WORKSPACE` is the wrapper or `<wrapper>/main` | Standard 3 options | No workspace of ours to forget |
| `WORKSPACE` is any other path | Standard 3 options | Provenance-based (see Step 7) |

**A change without a bookmark is not a second menu.** In git a detached HEAD forced a reduced
menu, because merging needed a branch. Here `@` is always a change and one
`jj bookmark create` names it, so the menu stays the menu and the only thing a missing
bookmark changes is that the option you choose creates it.

## Step 3: Determine Base Bookmark

The base is whatever this work forked from — usually named in the plan, the conversation, or the
bookmark the workspace sits on. In jj terms it is a bookmark, local or remote (`main`, or
`main@origin`), and the branch point is the change
`jj log -r 'fork_point(main | @)' -n 1 --no-graph -T 'change_id.short()'` names. If it is not
already known, ask: "This change split from <your best guess> - is that correct?"
Confirm before integrating: moving the wrong base bookmark forward is expensive to undo.

## Step 4: Present Options

**Present exactly these 3 options:**

```
Implementation complete. What would you like to do?

1. Merge back to <base-bookmark> locally
2. Push and create a Pull Request
3. Keep the change as-is (I'll handle it later)

Which option?
```

Present the menu exactly as written — concise, with every option coming
from the list above. Discarding the work happens only in response to your
human partner explicitly asking for it (see "If your human partner asks to
discard the work" below). Wait for their answer; the integration decision
is theirs.

## Step 5: Execute Choice

### Option 1: Merge Locally

The rebase happens in this workspace: the **branch** moves onto the current remote base — every committed change of this branch, not just the working copy — and nothing is pushed until the rebased result is green:

```bash
jj git fetch
# -b moves the branch (the change and its ancestors) onto the new base. -s @ would move only
# the empty @ and strand the committed changes below it. The destination flag is -o/--onto, never -d.
jj rebase -b @ -o main@origin

# Verify tests on the rebased result, in this workspace
<test command>
```

If tests fail on the rebased result: stop, leave the change and its bookmark where they are,
and investigate — nothing has been pushed, and the rebase is one `jj undo` away from being gone.

Once the rebased result is green: move the base bookmark forward onto it and push it:

```bash
jj bookmark set main -r @-
jj git push -b main
```

Then clean up the workspace (Step 7), and drop the feature bookmark — `main` now contains
that change, so the bookmark is redundant:

```bash
jj bookmark delete <feature-bookmark>   # only when the change carried one
```

### Option 2: Push and Create PR

If there are any CI checks set up in Github, (eg in .github/workflows), you must execute those checks locally before proceeding. If any of the steps fails, fix
them and re-run the checks before continuing. Do not create a PR until the checks succeed. If you
cannot get the steps to succeed, stop and ask the user for advice.

**Ask nothing about PR shape.** There is one shape: push the branch's real commits and let
GitHub squash them. Squashing locally makes a new tip that is a sibling of the old one, and a
rebase-merge of that pair is exactly how this repo ended up with four divergent commits under two
change ids. GitHub's own squash writes the commit itself, with no `change-id` header, so nothing
diverges.

**Compose the PR title and body first, and show them to your human partner before creating the
PR.** GitHub copies them into the squash commit verbatim, so they *are* the permanent message on
`main` — the subject from the plan or the spec, the body for the why and the notable pieces, as
today. No heredoc for the PR body.

Then name the work and push it:

```bash
jj bookmark set <name> -r @-    # create-or-move; the branch keeps its real commits
jj git push -b <name>
```

jj's push is lease-guarded on its own — it moves the remote bookmark only if the remote's state
matches what jj last fetched, the same guarantee git spells with a lease-guarded force push — and
**jj has no force flag to pass**, not even a leased one. If a push is rejected, the remote moved:
`jj git fetch`, resolve, push again.

Then create the PR against the base bookmark with `gh pr create`, following the repo's PR template
and conventions if present, and report the URL to your human partner — that is where the review
happens.

**The merge is theirs.** Say so when you report the URL: the human merges, with
`gh pr merge <n> --squash --delete-branch` or the green button with squash selected. Never run it
yourself — the skill acts on their word that a PR is merged, not on its own.

Keep the workspace — your human partner iterates on PR feedback there.

### Option 3: Keep As-Is

Report: "Keeping change <change-id> (<bookmark>, if `@` carries one). Workspace preserved at <path>."

### If your human partner asks to discard the work

This path exists only as a response to an explicit request to throw the
work away. Confirm first:

```
This will permanently delete:
- Bookmark <name> (if any)
- Changes <change-list>   (change ids, tip first)
- Workspace at <path>

Type 'discard' to confirm.
```

Wait for that exact confirmation. When it arrives, abandon **every change the confirmation listed**
— `jj abandon` rebases descendants onto the parent and never reaches ancestors, so abandoning only
the tip leaves the rest of the branch behind. Abandoning the change that carries the bookmark
deletes the bookmark too, so there is nothing extra to delete:

```bash
cd "$WRAPPER"
jj abandon <change-list>   # every change id from the confirmation, not just the tip
```

Then clean up the workspace (Step 7) — which forgets it and removes its directory.

## Step 6: Clear the phase

 call `set_phase({ phase: "" })`

## Step 7: Cleanup Workspace

**Runs for Option 1 and confirmed discards.** Options 2 and 3 always
preserve the workspace. Use the `WORKSPACE`/`WRAPPER` values captured in Step 2, from before
any `cd`.

**If `WORKSPACE` is the wrapper or `<wrapper>/main`:** not an isolated workspace — there is
nothing of ours to forget. Done.

**If `WORKSPACE` is a sibling of `main` under the wrapper** — the placement the
`/skill:using-jj-workspaces` Step 1 creates — we own cleanup. Forgetting the workspace is a
repository operation; removing the directory is a filesystem one, and it must happen from
outside the directory:

```bash
WRAPPER=/path/step-2-printed      # ← substitute both paths Step 2 printed
WORKSPACE=/path/step-2-printed
DIRTY=$(cd "$WORKSPACE" && jj diff --from @- --to @ --name-only)
if [ -n "$DIRTY" ]; then
  printf 'NOT deleting %s — uncommitted work:\n%s\n' "$WORKSPACE" "$DIRTY"
  exit 1                          # report these paths; the human decides what to do with them
fi
jj workspace forget <name>        # the workspace name from `jj workspace list`
cd "$WRAPPER" && rm -rf -- "$WORKSPACE"   # only the workspace path, never the wrapper or main
```

**The dirty check is not optional.** `rm -rf` refuses nothing, and uncommitted work lives in
`@`: it is outside every bookmark and outside every `@-` range, so an Option-1 push that
succeeds still leaves it only in this directory. If the check reports paths, stop and report
them instead of deleting; commit or carry them over first, deliberately. On a confirmed discard
that advice is not for you to follow — the work is part of what the human asked to lose — so the
check is there to show it to them once more, paths and all, while they can still say stop.

**Otherwise** the workspace lives outside the wrapper layout — your host environment or your
human partner created it. Leave it in place, and never `jj workspace forget` a workspace you
did not create. If your platform provides a workspace-exit tool, use it.

## Integration

- **`/skill:subagent-driven-development`** - After all tasks complete, this skill finishes the work
- **`/skill:executing-plans`** - After all batches complete, this skill finishes the work
- **`/skill:using-jj-workspaces`** - Cleans up the workspace created by that skill

## Reference material

- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping tests, merging without consent, or over-cleaning workspaces, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the option-by-option summary of merge, push, workspace, and bookmark-cleanup behavior.
