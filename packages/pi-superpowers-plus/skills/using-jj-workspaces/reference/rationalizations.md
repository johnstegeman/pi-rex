# Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'm obviously in a feature workspace — no need to check" | Run Step 0. `main` and the wrapper both look like ordinary checkouts and neither is isolation; the root comparison settles it. |
| "`jj workspace list` shows several workspaces, so I'm isolated" | The baseline layout already has several. Only `jj workspace root` compared against the wrapper and `<wrapper>/main` answers the question. |
| "`jj workspace add` is enough — the workspace exists now" | The bookmark is the branch-equivalent. Without `jj bookmark create <name> -r @` there is nothing for finish to push or merge. |
| "I'll create it from here, the sparse patterns don't matter" | They do: the new workspace inherits them, and `add` from the wrapper's sparse-cleared workspace yields an empty tree. Run it from `main`. |
| "The workspace is fresh — baseline tests can wait" | A fresh workspace has tracked files only, so the gate often cannot even run yet. Set it up and run the tests now; proceeding past failures is your human partner's call. |
| "The change is small — I'll just work in `main`" | That is the shared checkout. Isolation is what keeps a half-finished change out of everyone else's baseline; ask, and accept no for an answer only from the human. |
| "A second workspace from the same base is harmless" | One feature, one workspace. Two working copies on one change means two places to fix, and the finish step can only clean up the one it knows. |
