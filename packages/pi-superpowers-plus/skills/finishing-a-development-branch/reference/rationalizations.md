# Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "Tests passed earlier this session" | Run the suite on the tree you are about to land. A green run only proves the tree it ran on. |
| "They obviously want it merged" | Integration is your human partner's decision. Present the outcomes and wait. |
| "I'll pass `confirm: true` — they said finish it" | The confirmation is the human's answer to the outcome question, not a formality. Landing an outcome nobody chose is exactly what the gate exists to stop. |
| "The outcome was obvious, so I picked it" | `outcome` is the answer they gave, in their words. Merge, push, keep and discard are four different futures for their work. |
| "They seem done with this feature — I'll offer to discard it" | The list is complete as written. Discard happens only when your human partner asks for it in so many words. |
| "'Yeah, get rid of it' counts as confirmation" | Only the typed word `discard` authorizes deletion. |
| "The PR is up, so the copy is clutter now" | PR feedback gets fixed in that copy. It stays until the work lands. |
| "This other copy looks stale — I'll remove it too" | Remove only the copy this flow created, named by its own `root`. Everything else belongs to whoever made it. |
| "The merged-result failure is probably flaky" | A failing merged result stops everything. The copy and the name stay put while you investigate. |
| "The base is obviously `main`" | `status.base` says which directory a merge lands in, and the human confirms it. Landing in the wrong checkout is expensive to undo. |
| "The push was rejected — a force-push will fix it" | A rejected push means the remote moved. Investigate. No outcome rewrites a remote, and none is a way past a refusal. |
| "The copy has uncommitted work, so I'll remove it with the teardown and be done" | The teardown refuses it for a reason: uncommitted work is not in the merge. Commit it and land again, or discard it deliberately. |
