# Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Tests passed earlier this session" | Run the suite on the tree you are about to integrate. A green run only proves the tree it ran on. |
| "They obviously want it merged" | Integration is your human partner's decision. Present the menu and wait. |
| "They seem done with this feature — I'll offer to discard it" | The menu is complete as written. Discard happens only when your human partner asks for it in so many words. |
| "'Yeah, get rid of it' counts as confirmation" | Only the typed word `discard` authorizes deletion. |
| "The PR is up, so the workspace is clutter now" | PR feedback gets fixed in that workspace, and rex-config created the directory, so rex-config deletes it. What this skill makes clean is the store — no bookmark of ours, no change of ours left behind — and then it hands the directory off. |
| "This other workspace looks stale — I'll forget it too" | Report it and remove nothing: this skill deletes no workspace, and the directory belongs to whoever created it. |
| "Merged workspaces are piling up — `djo prune` exists, so run it" | Prune is the teardown this skill refuses: it deletes directories, and the directory belongs to whoever created it (here rex-config). A merged bookmark is not proof the working copy holds no uncommitted work. |
| "The store looks cluttered, so sweep everything not on main" | Leftovers are history; a sweep is neither proof nor this branch's business — and the operand also matches an unmerged PR's changes. |
| "The diff printed nothing, so the leftover holds no work" | Empty output is not the test — the exit status is. A diff that failed prints nothing too, so only `verdict: safe-to-delete` with exit 0 passes, and non-zero never does. |
| "The merged-result failure is probably flaky" | A failing collapsed result stops everything: nothing has been pushed, one `jj undo` takes the collapse back, and the branch's changes and its bookmark stay where they are. |
| "The base bookmark is obviously main" | Confirm the branch point or ask. Moving the wrong base bookmark forward is expensive to undo. |
| "The push was rejected — a force flag will fix it" | jj's push has no force flag; its lease check is built in. A rejected push means the remote moved — fetch and resolve, and push only on your human partner's explicit request. |
