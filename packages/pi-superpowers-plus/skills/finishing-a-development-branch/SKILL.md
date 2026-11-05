---
name: finishing-a-development-branch
description: Use when implementation is complete, all tests pass, and you need to decide how to integrate the work
disable-model-invocation: true
---

> **Related skills:** Verify tests pass with `/skill:verification-before-completion`. Consider `/skill:requesting-code-review` before merging.

# Finishing a Development Branch

## Overview

**Core principle:** Verify tests → Detect environment → Present options → Execute choice → Report and hand off.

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
# Capture now, while still inside the workspace — Step 7 needs these after you cd out
WORKSPACE=$ROOT
jj workspace list
jj bookmark list -r @     # does @ carry a bookmark?
```

The workspace's position decides how cleanup works; the bookmark list only tells you whether the work still needs naming.

| State | Menu | Cleanup |
|-------|------|---------|
| `WORKSPACE` is the wrapper or `<wrapper>/main` | Standard 3 options | No workspace of ours to hand off |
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

The branch merges, not the working copy — every committed change of this branch. A rebase would
move all of it: `jj rebase -b @ -o main@origin`, where `-b` takes the change and its ancestors and
`-s @` would move only the empty `@` and strand the committed changes below it, and the destination
flag is `-o`/`--onto`, never `-d`. This path does not rebase, though: a local merge has no forge
to squash for it, so the branch collapses first, and `main` must read as one commit.

One recipe, and every step of it is visible in the log. Capture the branch's tip before you start
— it is what you abandon afterwards — then rebuild the branch's tree as one change on the current
remote base. Commit anything uncommitted in `@` first: `jj new` folds the working copy's dirty
snapshot into the branch, and this path abandons the branch's originals, so uncommitted work
would be discarded with them.

```bash
jj git fetch
TIP=<tip-commit-or-change-id>   # the branch's last committed change, captured before anything moves
jj new main@origin              # a fresh change on the current remote base
jj restore --from "$TIP"        # the whole branch's tree, collapsed into that one change
jj commit -m "<message>"        # compose the message with your human partner first

# Verify tests on the collapsed change, in this workspace
<test command>
```

Confirm the base (Step 3): this path moves it.

If tests fail on the collapsed change: stop, leave the branch's changes and bookmark where they
are, and investigate — nothing has been pushed, and the collapse is one `jj undo` away from
being gone.

Once the collapsed change is green, move the base bookmark onto it and push it:

```bash
jj bookmark set main -r @-
jj git push -b main
```

Once the push has landed, drop the originals and the name that pointed at them. Abandoning the
change that carried the feature bookmark takes the bookmark with it; delete it only if the
abandon left one behind:

```bash
jj log -r "main@origin..$TIP" --no-graph -T 'change_id.short() ++ "\n"'   # the branch's changes
jj abandon <those change ids>          # tip first, and every one the list printed
jj bookmark delete <feature-bookmark>  # only if the abandon left one behind
```

If the list printed nothing — `main@origin` already contains the branch — there is nothing for
`jj abandon` to take, so skip it and delete the bookmark by name.

No divergence arises on this path: the collapsed change *is* the commit that lands, so there is
never a second copy of it. That is also why there is no second recipe — an in-place collapse
leaves emptied changes behind and needs its own abandon step, for no gain here. Then run Step 7's
hand-off.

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

This path exists only as a response to an explicit request to throw the work away. Confirm first:

```
This will permanently delete:
- Bookmark <name> (if any)
- Changes <change-list>   (change ids, tip first)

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

Then run Step 7 and follow its hand-off.

## Step 6: Clear the phase

 call `set_phase({ phase: "" })`

## Step 7: Report and Hand Off the Workspace

**Runs for Option 1 and confirmed discards.** Options 2 and 3 always preserve the workspace. Use
the `WORKSPACE` value captured in Step 2, from before any `cd`.

**Report, do not remove.** This skill makes the store clean. The directory is somebody else's to
delete: rex-config creates a session's workspace, so rex-config tears it down; where it is not in
use, the directory belongs to whoever created it — your host environment or your human partner.
What is left to do here is the check that must be reported, and the rule about whose workspace
it is.

```bash
WORKSPACE=/path/step-2-printed      # ← substitute the path Step 2 printed
(cd "$WORKSPACE" && jj diff --from @- --to @ --name-only)
```

**The dirty check is not optional, and it is a report, not a gate.** Uncommitted work lives in
`@`: it is outside every bookmark and outside every `@-` range, so an Option-1 push that succeeds
still leaves it only in this directory — and a directory that is deleted takes it with it. If the
check prints paths, report them, with the paths, before you hand the directory off. On a confirmed
discard, report them anyway: the work is part of what the human asked to lose, and the paths are
their last chance to say stop. Commit them or carry them over only if they asked.

**Whose workspace it is decides who deletes it.** A workspace in the standard placement — a
sibling of `main` under the wrapper — is the one the hand-off below covers. If `WORKSPACE` is
the wrapper or `<wrapper>/main`, there is no isolated workspace at all, so the hand-off is the
store report alone. If it lies outside the wrapper layout, your host environment or your human
partner created it: never forget a workspace you did not create, and leave it in place.

**End with the hand-off**, in every case: say where the workspace is, that the store is clean —
no bookmark of ours, no change of ours left behind — and that the directory may now be deleted by
whoever owns it. The store is what this skill makes clean; the directory is not this skill's to
remove.

## Integration

- **`/skill:subagent-driven-development`** - After all tasks complete, this skill finishes the work
- **`/skill:executing-plans`** - After all batches complete, this skill finishes the work
- **`/skill:using-jj-workspaces`** - Creates the isolated workspace this skill reports on and hands off

## Reference material

- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping tests, merging without consent, or over-cleaning workspaces, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the option-by-option summary of merge, push, workspace, and bookmark-cleanup behavior.
