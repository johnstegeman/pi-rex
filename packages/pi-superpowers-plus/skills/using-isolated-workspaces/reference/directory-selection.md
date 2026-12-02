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

The copy goes directly inside the chosen directory, one subdirectory per workspace copy: `dir` is
the full path to that subdirectory, and it must not exist yet.

## Safety Verification (project-local directories only)

**MUST verify the directory is covered by the ignore rules before creating a copy:**

```bash
git --no-optional-locks check-ignore -q .workspaces 2>/dev/null || git --no-optional-locks check-ignore -q workspaces 2>/dev/null
```

This is a read, and it is the one command here that names a version control system: the ignore rule
it consults is the same file in either kind of checkout, so it answers identically in both. Nothing
about the answer is specific to one of them.

**If NOT ignored:** add the directory to the project's ignore file, commit that change through the
tool (`tools.vcs({ verb: "commit" })`), then proceed.

**Why critical:** An unignored copy directory puts the entire copy inside the parent checkout's
changed set, and the next commit records every file in it.
