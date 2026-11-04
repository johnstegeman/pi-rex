# Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Tests passed earlier this session" | Run the suite on the tree you are about to integrate. A green run only proves the tree it ran on. |
| "They obviously want it merged" | Integration is your human partner's decision. Present the menu and wait. |
| "They seem done with this feature — I'll offer to discard it" | The menu is complete as written. Discard happens only when your human partner asks for it in so many words. |
| "'Yeah, get rid of it' counts as confirmation" | Only the typed word `discard` authorizes deletion. |
| "The PR is up, so the workspace is clutter now" | PR feedback gets fixed in that workspace. It stays until the work lands. |
| "This other workspace looks stale — I'll forget it too" | Forget only workspaces that are siblings of `main` under the wrapper. Everything else belongs to the host. |
| "The merged-result failure is probably flaky" | A failing rebased result stops everything. The change and its bookmark stay put while you investigate. |
| "The base bookmark is obviously main" | Confirm the branch point or ask. Moving the wrong base bookmark forward is expensive to undo. |
| "The push was rejected — a force flag will fix it" | jj's push has no force flag; its lease check is built in. A rejected push means the remote moved — fetch and resolve, and push only on your human partner's explicit request. |
