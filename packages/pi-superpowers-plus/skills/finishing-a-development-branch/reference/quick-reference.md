# Quick Reference

| Option | Merge | Push | Workspace | Bookmark cleanup |
|--------|-------|------|-----------|------------------|
| 1. Merge locally | yes, locally | yes (the base bookmark) | handed off, never deleted | yes |
| 2. Create PR | on the forge, squashed | yes | kept for PR feedback, then handed off | after Step 8's proof |
| 3. Keep as-is | - | - | kept | - |
| Discard (explicit request only) | - | - | handed off | yes (every change, tip first) |

Option 1 does not rebase — a local merge has no forge to squash for it, so the branch collapses
first and `main` must read as one commit. One recipe, every step of it visible in the log. Commit
anything dirty in `@` first, then capture the tip: `jj new` folds that snapshot into the branch
and this path abandons the branch's originals, so `$TIP` has to include it.

```bash
jj git fetch
# commit what is uncommitted in @ first, then capture the tip
TIP=<tip-commit-or-change-id>
jj new main@origin
jj restore --from "$TIP"        # the whole branch's tree, collapsed into one change
jj commit -m "<message>"        # composed with your human partner first
```

Run the suite on the collapsed change; if it fails, stop with the branch's changes and bookmark
where they are — nothing has been pushed, and one `jj undo` takes the collapse back. Then
`jj bookmark set main -r @-` and `jj git push -b main`. Once the push lands, abandon the originals:
`jj log -r "main@origin..$TIP" --no-graph -T 'change_id.short() ++ "\n"'` lists them, `jj abandon`
takes every change id it printed, tip first, and `jj bookmark delete` takes the feature bookmark if
it is still there — an empty list means there is nothing to abandon, so the delete is the whole
cleanup.

Option 2 has one shape, not two. Run the repo's CI checks locally first, if `.github/workflows`
holds any, and open no PR until they pass. Then push the branch's real commits —
`jj bookmark set <name> -r @-`, `jj git push -b <name>` — and let GitHub squash them; a tip squashed
locally is a sibling of the old one, and a rebase-merge of that pair is how a local squash turns
into divergence. The PR title and body become the commit body GitHub copies onto `main`, so compose
them and show them to your human partner before `gh pr create`, with no heredoc. Capture the pushed
tip's commit id before the merge — after a `--delete-branch` fetch its change id stops resolving,
and that commit id is what Step 8's proof still compares. Check the merge shapes the forge allows
(`gh repo view --json squashMergeAllowed,rebaseMergeAllowed`) before you tell them to merge; if
rebase is allowed, the no-divergence guarantee rests on squash alone. The merge is theirs:
`gh pr merge <n> --squash --delete-branch`, or the green button with squash selected — and Step 8
runs on their word that it happened.

Step 8's proof is `jj-finish-audit pair <merge-commit> <leftover>`, invoked as
`bash <this skill's directory>/scripts/jj-finish-audit …` from the workspace whose store it
audits, after a `jj git fetch`: `verdict: safe-to-delete` with exit 0 is the only pass, and
non-zero never is. The script is read-only, and the `jj bookmark delete` and `jj abandon` stay with
the agent, one command at a time. A `--delete-branch` fetch can revert the tree that holds the
script before it runs, so extract it by its **repo-root-relative** path, with the extraction joined
to the run by `&&` — a failed extraction still creates the file, and `bash` exits 0 on an empty
script: `jj file show -r main@origin <skill-dir>/scripts/jj-finish-audit > "$STAGED" &&
bash "$STAGED" pair <merge-commit> <leftover>`. "Not on `main`" is not the sweep operand — old
leftovers are history unless `pair` has proven them, and a clean end state is one `@` per workspace
(a dirty `@` reported, never swept) plus the dolt remote-info commit, which nothing removes. Cold,
`jj-finish-audit state` prints the inventory of divergence, bookmarks and workspaces and judges
nothing — but a `divergent:` count above zero is what signals a replayed merge, and non-empty stderr
means the inventory is incomplete: stop and report. A dirty workspace, an `@origin`-only bookmark and
a repo with no `main@origin` are each a stop and a report, not a judgment call.

jj's push is lease-guarded by itself and has **no** force flag — not `--force`, not
`--force-with-lease`. A rejected push means the remote moved, so fetch and resolve.

No bookmark on `@` is not a reduced menu: `jj bookmark set <name> -r @-` names the work, and
every option above starts there. The git "detached HEAD" state has no jj equivalent worth its
own menu.
