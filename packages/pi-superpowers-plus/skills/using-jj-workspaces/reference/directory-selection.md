# Workspace Placement

Follow this order. An explicit human preference beats the observed layout.

1. **A declared preference in your instructions.** Use it, do not ask again.

2. **A sibling of `main`, under the wrapper** — `<wrapper>/<dir>`, where `<wrapper>` is the path `SKILL.md` Step 0 prints as `WRAPPER`. This is the wrapper layout, and what `jws` builds for a human: one directory per workspace, all under the wrapper whose `.jj` holds the shared store.

3. **Anywhere jj accepts, if the human asked for it.** jj will happily create a workspace outside the wrapper, but the surrounding tooling assumes wrapper-relative: `bd` keeps `.beads` at the wrapper, and the human's djo hooks and the `copy-ignored` payload are per-wrapper. Confirm before doing it.

## Wrapper-relative, and why

The directory's basename is the workspace name (`--name` overrides it), and `jj workspace list` shows every workspace's path relative to yours — the list is how the human sees the layout, so keep it readable:

```bash
jj workspace list
```

## The full-sparse rule

`jj workspace add` **inherits the sparse patterns of the workspace you run it from**. The wrapper's `default` workspace is deliberately sparse-cleared, so `add` run from there produces a workspace with no files in it — a gate that cannot run and no error saying why.

Run `add` from `main`, or from any other full workspace. The block carries the wrapper path itself, because a fenced block starts in its own shell:

```bash
WRAPPER=/path/step-0-printed   # ← substitute the path SKILL.md Step 0 printed
cd "$WRAPPER/main" && jj workspace add --colocate "$WRAPPER/<dir>" --name=<name>
```

`<dir>` is the workspace name with `/` flattened to `-`; `<name>` is the raw name the bookmark will carry. `jj workspace add` does not create parent directories, so `feat/x` must not reach it as a path.

If you must run it from a sparse workspace, pass `--sparse-patterns full`.

## No ignore entry is needed

A sibling workspace never shows up as untracked work: it sits outside `main`'s root, and the one workspace whose root does contain the siblings — the wrapper's `default` — is sparse-cleared, so it has no snapshot to pollute. There is nothing to add to the wrapper's ignore file. The reverse matters: once a workspace is forgotten (`jj workspace forget`) its directory is ordinary untracked payload to whatever workspace contains it, so clean it up at the same time.
