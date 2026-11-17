# Quick Reference

Run `jj workspace root` first; `jj workspace list` only tells you which workspaces exist, never whether this one is isolated. `<wrapper>` below is the path `SKILL.md` Step 0 prints as `WRAPPER` — nothing is carried between fenced blocks.

| Situation | Action |
|-----------|--------|
| `jj workspace root` is the wrapper | Not isolated — create (Step 1) |
| `jj workspace root` is `<wrapper>/main` | Not isolated — `main` is the shared checkout (Step 1) |
| `jj workspace root` is any other path | Already isolated — skip to Step 2 |
| `jj workspace list` shows several workspaces | No answer — the baseline layout has several; compare the root |
| `jj workspace list` shows no `main` | The wrapper is the only non-isolated root |
| `jj workspace root` fails | Not a jj workspace — say so, do not guess a root |
| Running `add` from the wrapper's `default` workspace | Wrong — the new workspace inherits sparse patterns and starts empty; run `add` from `main` |
| New workspace has no `node_modules` | Expected — tracked files only; run Step 2 |
| `.worktreeinclude` present | Run the copy-ignored step (Step 2) |
| `jj workspace add` permission error | Sandbox fallback, work in place |
| No bookmark on `@` | `jj bookmark create <name> -r @` |
| Tests fail during baseline | Report failures + ask |
| No package.json/Cargo.toml | Skip dependency install |

## The `wt` bridge — for humans only

`wt` tolerates a detached worktree. To give it back its branch view, the human runs these two
commands in the workspace:

```bash
jj bookmark set <name> -r @-
git checkout <name>
```

An agent never runs this. An agent's workspace is finished with `jj` alone.
