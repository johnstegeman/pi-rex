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
# Capture now, while this shell is still in the workspace — Step 7 reads these from a (cd …)
# subshell, and the discard path cds to $WRAPPER before it abandons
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

One recipe, and every step of it is visible in the log. Commit anything uncommitted in `@` first,
then capture the branch's tip — it is what you abandon afterwards — because `jj new` folds that
dirty snapshot into the branch and this path abandons the branch's originals, so `$TIP` has to
include it. Then rebuild the branch's tree as one change on the current remote base.

```bash
jj git fetch
# commit what is uncommitted in @ first, then capture the tip
TIP=<tip-commit-or-change-id>   # the branch's last committed change, once @ is clean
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
rebase-merge of that pair is how a local squash turns into divergence. GitHub's own squash
writes the commit itself, with no `change-id` header, so nothing diverges.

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

**Before you tell your human partner to merge, check the merge shape the forge allows**, because
everything Step 8 does rests on squash: `gh repo view --json squashMergeAllowed,rebaseMergeAllowed`.
If `rebaseMergeAllowed` is true, say that the no-divergence guarantee rests on squash alone and let
them decide — a rebase-merge replays the commits and writes new ones, which is exactly the
divergence Step 8 then has to sort out.

**Capture the pushed tip's commit id before the merge**, while the name still resolves:

```bash
jj log -r <name> -T 'commit_id' -n 1   # the branch's tip, before the merge
```

It is the only name that survives a `--delete-branch` fetch, which abandons the local change and
leaves its change id unresolvable.

**The merge is theirs.** Say so when you report the URL: the human merges, with
`gh pr merge <n> --squash --delete-branch` or the green button with squash selected. Never run it
yourself — the skill acts only on their word that the PR is merged.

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
partner created it: this skill forgets no workspace at all, whose ever it is, and leaves it in
place.

**End with the hand-off**, in every case: say where the workspace is, that the store is clean —
no bookmark of ours, no change of ours left behind — and that the directory may now be deleted by
whoever owns it. The store is what this skill makes clean; the directory is not this skill's to
remove.

## Step 8: After the Merge

**Runs at the end of Option 2, when your human partner says the PR is merged**, and cold when they
name this skill and say an earlier one merged. It touches the store only: it deletes no directory,
forgets no workspace, and removes no tab.

**Fetch first, then read the merge-mode evidence from the store, not from the forge.** The fetch
is what makes `main@origin` and any divergence visible; `gh repo view` reports what the forge
permits — Option 2 asked it before the merge, when the answer could still change what happened —
never what this PR did, so a repo that allows both shapes says nothing here. What does say it: a
`divergent:` count above zero from `jj-finish-audit state`, or the branch's change id still
sitting on `main@origin` — `jj log -r main@origin --no-graph -T 'change_id.short()'` against the
same read of the commit id you captured. Equal means the merge replayed the commit; a fresh change
id means the forge squashed it. There is no `change-id` header to check instead: jj consumes it on
import, so the comparison is the whole of that evidence. On a replay, report it and stop before
deleting anything.

**Name the two commits the proof compares.** The merge commit is the one the forge wrote:
`main@origin` immediately after a merge, and for an older one the PR's own `mergeCommit.oid`, from
`gh pr list --state merged --limit 50 --json number,headRefName,mergeCommit`, fetched so the object
is local. The leftover is this branch's local tip — by change id, or by the commit id you captured
before the merge in Option 2.

The script is not on `PATH`. Invoke it by path, from the workspace whose store you are auditing —
the store it answers for is the one it runs in:

```bash
# in the workspace
jj git fetch
bash <this skill's directory>/scripts/jj-finish-audit pair <merge-commit> <leftover>
```

**A `--delete-branch` fetch can take the audit with it.** That fetch abandons the branch's changes
and reverts the working copy to `main`, so the path above answers `No such file or directory`
(exit 127) whenever the tree it resolved into held the only copy — a workspace copy of this skill,
or a package checkout older than the script. Nothing committed is lost: the merge is what put the
script on `main@origin`, and a squash carries the branch's tree there, so the copy to run is the
one in the merged commit. Extract it by the same path **relative to the repo root** — `jj file
show` takes a fileset, so an absolute path outside the repo (which is where pi loads this skill
from, in its installed package) fails with `Failed to parse fileset`:

```bash
# in the workspace, after the fetch; <skill-dir> is this skill's directory from the repo root
STAGED=$(mktemp)
jj file show -r main@origin <skill-dir>/scripts/jj-finish-audit > "$STAGED" &&
  bash "$STAGED" pair <merge-commit> <leftover>
```

The `&&` is what carries the refusal, and it is not decoration: a redirect creates the file even
when `jj file show` fails (`Error: No such path: …` for a wrong path, `Failed to parse fileset` for
one outside the repo), and `bash` runs an empty script happily — exit 0 printing nothing, which is
the silence this step must never read as a verdict. An extraction that failed is a proof that was
not made: fix the path, or stop. Either way nothing is deleted on it. `mktemp` rather than one
fixed name, because two sessions finishing two PRs would otherwise share the staged copy.

The script is **read-only**: it answers for the store of the workspace it runs in, and prints what
it found instead of running anything. It leaves `jj bookmark delete` and `jj abandon` to you, in
the open, one command at a time. **`verdict: safe-to-delete` with exit status 0 is the only
pass.** Anything else stops the run and is reported: `verdict: do-not-delete` exits 1, and so
does every check the script could not run, because a failed diff prints nothing and reading that
nothing as clean is the one way this doctrine loses work. Exit status 2 prints no `verdict:` line
at all — the revision you named does not resolve — so there is no verdict to wait for: fix the
name, or stop.

**If a `--delete-branch` fetch already abandoned the branch**, the tree proof still runs on the
captured commit id and only confirms the abandonment lost nothing; without that commit id there is
nothing left to prove and nothing left to delete, so say so and go to the report. Never delete on
the strength of a change id that no longer resolves.

**Verify the base, and only the base:** `jj log -r 'main | main@origin'`. A tracked `main`
fast-forwards on fetch; if it lagged, `jj bookmark set main -r main@origin`, and never move `main`
back. Move the primary `main` workspace onto `main@origin` only when it is provably empty —
`jj diff --from @- --to @ --name-only` prints nothing and `@` has no description — and move it by
running `jj new main@origin` in that workspace. Every other workspace is a report, not a target.

**Delete only what the proof covered**, one command at a time, saying which one you are running:

```bash
jj bookmark delete <feature-bookmark>
TIP=<the branch's tip — the commit id captured in Option 2, or its change id>   # cold has no capture
jj log -r "main@origin..$TIP" --no-graph -T 'change_id.short() ++ "\n"'   # the whole branch
jj abandon <those change ids>   # every one the list printed, tip first
```

An abandoned tip alone is not enough: `jj abandon` rebases descendants and never reaches ancestors,
so abandoning only the tip leaves the rest of the branch behind while Step 8 goes on to report
success — the list above is what makes the abandon complete. Never delete a history branch your
human partner chose to keep, and never remove the remote branch on your own: that is
`--delete-branch` at merge time or an explicit request, because it is a push.

**Old leftovers are history, and staying is a clean end state.** The list above is the whole of what
this step cleans. A leftover from work that landed before this branch is not this branch's to sweep
without its own `pair` proof; the cold start's inventory is a list you may act on under that rule,
never a list you must clear, and leaving it costs nothing.

**"Not on `main`" is not the sweep operand.** The obvious next command,
`jj abandon 'all() ~ ::main@origin'`, fails on a repo that syncs beads through git, and it refuses
the whole revset rather than the one commit that cannot move:

```
Error: Commit a735aed4e86d is immutable
Hint: Could not modify commit: rululzuq a735aed4 __dolt_remote_info__@origin | dolt remote info
Hint: This operation would rewrite 1 immutable commits.
```

`__dolt_remote_info__@origin` has no local counterpart, so it is an **untracked** remote bookmark —
untracked remote bookmarks and tags are what jj's immutable set holds besides `trunk()`. Nothing
this step does removes it: it is beads' data, and it is expected in a clean end state. The same
revset also matches every workspace's empty `@`, so abandoning one rewrites that workspace,
including the ones you are not standing in. If your human partner asks for a sweep anyway, three
things have to hold and the operand is only the first:

```bash
HEADS=$(jj workspace list -T 'target.change_id().short() ++ "\n"' | paste -sd'|' -)
jj abandon "(all() ~ ::main@origin) & mutable() ~ ($HEADS)"
```

`mutable()` is jj's own name for "outside the immutable set", and the heads come from the store,
not from memory. **Read that list before you run it**: it still contains every change of a branch
that has not merged yet, and a sweep asked for while another PR is in flight abandons that PR's
work. And the exclusion spares the heads from being abandoned, not from being rewritten —
abandoning one of their ancestors rebases them, which leaves any workspace holding unmerged work
stale (`jj workspace update-stale` in each). So this operand is for leftovers `pair` has already
proven, and it is never a substitute for the proof.

What is left after a run like that is the irreducible end state: one empty `@` per workspace —
counted from `jj workspace list`, the one you are standing in included — plus the dolt commit. Read
`jj log` against that and not against "only `main`": a workspace whose `@` is dirty is reported and
left alone, never swept, and calling any of it leftovers is what invites the sweep above.

**Two refusals the live run hit, both around a history branch.** A divergent local copy that a
remote bookmark still names is **immutable**: `jj abandon` refuses it until the remote branch is
gone, and removing a remote branch is a push, so it is your human partner's call —
`jj git push --deleted` only queues deletions jj already tracked, while
`gh api -X DELETE repos/<owner>/<repo>/git/refs/heads/<branch>` is the reliable route. And
abandoning a divergent copy **rewrites its descendants**, which is how a deliberately-kept history
branch came back conflicted: rebase its descendants onto the merged twin first
(`jj rebase -s 'children(<copy>)' -o <merged twin>` — every child of the copy in one source, and
identical trees, so conflict-free), then abandon the now-childless copy. `jj undo` is the way back
if it goes wrong.

**Report the end state and hand the directory off.** Say what the bookmarks and each workspace now
hold, and that the directory may be deleted by whoever owns it: Step 7's hand-off applies unchanged.

Three findings stop the run instead of inviting a judgment call. **A workspace reporting `dirty=yes`
is reported, never moved** — its uncommitted work lives in `@`, outside every bookmark and every
`@-` range, so nothing downstream can recover it. **A bookmark that exists only as an `@origin` twin
is reported, not deleted** — its local copy is already gone, and the remote name is your human
partner's to deal with. `state` cannot tell the two apart, printing one `bookmark: <name>
origin=present` line either way, so `jj bookmark list` is what says a live local bookmark is
there; and that line lingers after your own `jj bookmark delete` until the remote branch is gone
and you fetch again, which is expected and not a reason to keep sweeping. **A repo with no
`main@origin` stops the run** — `state` prints `base=none`, and there is no base to compare
against, so ask instead of inventing one.

### Cold start: a merge you did not watch

When the merge happened in an earlier session, run
`bash <this skill's directory>/scripts/jj-finish-audit state` after the fetch. It inventories the
store: divergent commits with both their ids, every local bookmark with whether its `@origin` is
still present, and every workspace with its `@`, its base and whether it is dirty.
**It is an inventory, not a verdict, and it exits 0 either way** — a read that failed prints nothing
for the lines it could not answer and says why on stderr, so non-empty stderr means the picture is
incomplete. Stop and report that, rather than sweeping a partial one. `main` never appears in its
bookmark list, because `main` is the base it measures against; the dolt `__dolt_remote_info__`
bookmark does, and it is noise, not a leftover.

Then work the inventory one item at a time, and never on the strength of the inventory alone: each
leftover it names gets the same `jj-finish-audit pair` proof against its own merge commit,
same exit-0 rule, before anything is deleted.

## Integration

- **`/skill:subagent-driven-development`** - After all tasks complete, this skill finishes the work
- **`/skill:executing-plans`** - After all batches complete, this skill finishes the work
- **`/skill:using-jj-workspaces`** - Creates the isolated workspace this skill reports on and hands off

## Reference material

- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping tests, merging without consent, or over-cleaning workspaces, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the option-by-option summary of merge, push, workspace, and bookmark-cleanup behavior.
- [scripts/jj-finish-audit](scripts/jj-finish-audit) — the read-only audit behind Step 8: `pair` proves a leftover holds no work its merge commit does not, `state` prints the cold-start inventory.
