# Quick Reference

| Option | Merge | Push | Keep Workspace | Cleanup Bookmark |
|--------|-------|------|----------------|------------------|
| 1. Merge locally | yes | yes (the base bookmark) | - | yes |
| 2. Create PR | - | yes | yes | - |
| 3. Keep as-is | - | - | yes | - |
| Discard (explicit request only) | - | - | - | yes (abandon every change) |

Option 1 in jj: `jj git fetch`, `jj rebase -b @ -o main@origin` (`-b` moves the **branch** — the
change and its ancestors; `-s @` would move only the empty `@` and strand the committed changes
below it — and the destination flag is `-o`/`--onto`, never `-d`), the suite on the rebased
result, then `jj bookmark set main -r @-` and `jj git push -b main` — and the workspace is
forgotten afterwards (`jj workspace forget <name>`).

Option 2 in jj: `jj bookmark set <name> -r @-` (create-or-move; after a squash add
`--allow-backwards`, because the squashed change is a sibling of the old tip), then
`jj git push -b <name>`, then the forge's PR command (`gh pr create` or equivalent).

jj's push is lease-guarded by itself and has **no** force flag — not `--force`, not
`--force-with-lease`. A rewritten branch pushes normally; a rejected push means the remote moved,
so fetch and resolve.

PR shape (asked when a PR option is chosen): **all changes** (push as-is) or
**squashed** — collapse to one change before pushing (the rebuild shape: `jj new <base>`,
`jj restore --from <tip>`, `jj commit -m "<composed message>"`, shown to the human first,
or `jj squash --from <tip> --into <first>` with the emptied changes abandoned). Never squash an
already-open PR.

No bookmark on `@` is not a reduced menu: `jj bookmark set <name> -r @-` names the work, and
every option above starts there. The git "detached HEAD" state has no jj equivalent worth its
own menu.
