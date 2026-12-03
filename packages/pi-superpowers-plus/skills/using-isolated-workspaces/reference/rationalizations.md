# Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'm obviously not in a copy of another checkout — no need to read anything" | Run Step 0. A copy made by a harness, by another skill, or by hand is an ordinary directory, and so is the checkout `main` lives in. `status` settles it: `root` set against `base`. |
| "Building the copy myself is quicker than a tool call" | `workspace.new` is the only way to get a copy the rest of the workflow can see. It records the copy with whatever owns the checkout, provisions it from its own lockfiles, and `workspace.rm` can find it again. A directory assembled by hand has none of that: no provisioning, nothing recording it, and the work in it invisible to every later step. |
| "My uncommitted work matters — the copy will pick it up" | It will not. A copy starts from a commit, which is why `workspace.new` refuses a dirty source. Commit the work through the tool, or pass `from` the revision you mean. |
| "The directory is surely ignored already" | Run the ignore check. An unignored copy directory puts the whole copy into the parent checkout's changed set, and the next commit records every file in it. |
| "Any directory name works" | Explicit instructions beat an existing project-local directory, which beats the `.workspaces/` default. |
| "The workspace is fresh — baseline tests can wait" | A dirty baseline makes every later failure ambiguous. Run the tests now; proceeding past failures is your human partner's call. |
| "Teardown refused, so I'll delete the directory myself" | That is the one thing teardown is guarding. The refusal names work that would be destroyed: commit it (the commit is what survives the copy) or discard it deliberately — then remove the copy through the verb. |
