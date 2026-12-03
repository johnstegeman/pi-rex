# Directory Selection

Follow this priority order. An explicit user preference always beats observed filesystem state.

1. **Check your instructions for a declared workspace-directory preference.** If the user has
   already specified where workspace copies live, use it without asking.

2. **Check for an existing project-local workspace directory:**
   ```bash
   ls -d .workspaces 2>/dev/null     # Preferred (hidden)
   ls -d workspaces 2>/dev/null      # Alternative
   ```
   If found, use it. If both exist, `.workspaces` wins.

3. **If there is no other guidance available**, default to `.workspaces/` at the project root.

Copies get a directory of their own, rather than a name beside the project's files, because that is
what makes them one thing to find, one thing to remove, and one thing to keep out of the parent
checkout's changed set.

The copy goes directly inside the chosen directory, one subdirectory per workspace copy: `dir` is
the full path to that subdirectory. Only the subdirectory has to be new — `workspace.new` creates
the chosen directory itself if it is not there yet, so a first run needs no `mkdir`.

## Safety Verification (project-local directories only)

**MUST verify the directory is covered by the ignore rules before creating a copy:**

```bash
git --no-optional-locks check-ignore -q -- .workspaces/ 2>/dev/null || git --no-optional-locks check-ignore -q -- workspaces/ 2>/dev/null
```

The paths end in a slash, and that is load-bearing: the question is about the **rule**, not about
the directory's existence. The chosen directory is expected to be new on a first run, and a
directory-only ignore pattern (`.workspaces/` in the ignore file) cannot be matched against a path
that is not on disk — asked without the slash, the command answers "not ignored" for a directory
that is already covered, which would send you into the remedy below for no reason.

This is a read, and it is the one command here that names a version control system: the ignore rule
it consults is the same file in either kind of checkout, so it answers identically in both. Nothing
about the answer is specific to one of them.

**If the check fails — the directory is not ignored:** add it to the project's ignore file, commit
that change through the tool (`tools.vcs({ verb: "commit" })`), then proceed. A directory that is
already covered needs nothing.

**Why critical:** An unignored copy directory puts the entire copy inside the parent checkout's
changed set, and the next commit records every file in it.
