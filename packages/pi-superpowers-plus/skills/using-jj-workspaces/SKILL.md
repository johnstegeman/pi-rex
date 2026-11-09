---
name: using-jj-workspaces
description: Use when starting feature work that needs isolation from the current workspace or before executing implementation plans - ensures an isolated jj workspace exists, created from a full workspace and named by a bookmark
disable-model-invocation: true
---

> **Related skills:** Set up after `/skill:brainstorming`. Execute with `/skill:executing-plans` or `/skill:subagent-driven-development`. Clean up with `/skill:finishing-a-development-branch`.

# Using jj Workspaces

## Overview

Ensure work happens in an isolated jj workspace: its own directory, its own working-copy change, the same repo store.

**Core principle:** Detect existing isolation first, from `jj workspace root`. Counting workspaces never answers the question — the baseline layout already has several, and `main` among them is the shared checkout, not isolation.

**Announce at start:** "I'm using the using-jj-workspaces skill to set up an isolated workspace."

## Step 0: Detect Existing Isolation

**Before creating anything, work out where this directory sits relative to the wrapper** — the directory that holds the repo store and, in a wrapper layout, the `main` and feature workspaces beside it.

```bash
ROOT=$(jj workspace root 2>/dev/null)
if [ -z "$ROOT" ]; then
  echo "not a jj workspace — say so and stop"
else
  # <root>/.jj/repo is a pointer FILE in a linked workspace, the store DIRECTORY in the wrapper itself.
  if [ -f "$ROOT/.jj/repo" ]; then
    SHARED=$(cd "$ROOT/.jj" && cd "$(cat repo)" && pwd -P)
  else
    SHARED=$(cd "$ROOT/.jj/repo" && pwd -P)
  fi
  WRAPPER=$(dirname "$(dirname "$SHARED")")
  echo "WRAPPER=$WRAPPER"
  if [ "$ROOT" = "$WRAPPER" ] || [ "$ROOT" = "$WRAPPER/main" ]; then
    echo "not isolated"
  else
    echo "isolated workspace at $ROOT"
  fi
fi
```

Two roots are **not** isolation:

- **the wrapper itself** — the workspace that owns the store (`default` in a wrapper layout, intentionally empty);
- **`<wrapper>/main`** — the directory-level primary workspace.

Anything else is an isolated workspace. How many workspaces `jj workspace list` prints is not the test: the baseline layout already has several.

**The block printed `WRAPPER=<path>` — carry that path forward.** Each fenced block runs in its own shell, so nothing you set in one is set in the next; Step 1 spells the value back out rather than assuming it.

**If not isolated:** ask for consent before creating a workspace, unless your instructions already state a preference:

> "Would you like me to set up an isolated jj workspace? It keeps your current work untouched."

Honor a declared preference without asking. If the human declines, work in place and skip to Step 2.

**If isolated:** you are already in a feature workspace. Skip to Step 2 (Project Setup). Do NOT create another one. Report its bookmark state (`jj bookmark list -r @`):

- `@` carries a bookmark: "Already in isolated workspace at `<path>` on bookmark `<name>`."
- no bookmark on `@`: "Already in isolated workspace at `<path>` (no bookmark yet; one is created at finish time)."

## Step 1: Create Isolated Workspace

> **Read now:** [reference/directory-selection.md](reference/directory-selection.md) — where a workspace may live (wrapper-relative) and the full-sparse rule for the workspace you run `add` from.

**Run `add` from a full workspace.** The new workspace inherits the sparse patterns of the one you run it from, so `cd` to `main` first: `add` from the wrapper's sparse-cleared workspace would hand the feature an empty tree.

```bash
WRAPPER=/path/step-0-printed   # ← substitute the path Step 0 printed
cd "$WRAPPER/main" && jj workspace add "$WRAPPER/<dir>" --name=<name> && cd "$WRAPPER/<dir>"
```

`<dir>` is `<name>` with every `/` flattened to `-` — a bookmark may be `feat/x`, a directory path may not, and `jj workspace add` does not create parent directories. Pass the raw name as `--name` so the workspace is still looked up by its bookmark name.

The chain is deliberate: if the `cd` into `main` fails, nothing after it runs. A workspace added from the wrong context, or a bookmark created on the wrong change, is worse than a failed command.

The new working copy starts on top of the **parent** of the workspace you ran `add` from, not on top of its uncommitted work. If the feature must start somewhere else, add `-r <rev>`.

**Name the work — the bookmark is the branch-equivalent:**

```bash
WRAPPER=/path/step-0-printed   # ← substitute the path Step 0 printed
cd "$WRAPPER/<dir>" && jj bookmark create <name> -r @
```

`jws`, a fish function in the human's config, does the same job and more: it creates the workspace, names it after the branch, gives it its bookmark, and runs the repo's `post-start` hooks for it through `djo hook post-start`. It is not on an agent's PATH, so use the raw commands.

`djo switch` is not a substitute for them here. In a wrapper its exit status says nothing reliable about the workspace: measured on 0.2.2, `djo switch <name> -c` left a directory holding `.git` and `.jj` and nothing else — no tracked files, no post-start hook — and exited 1 with `PathNotFoundException: Cannot open file, path = '../../.jj/djo-state'`, a run of that same command has also exited 0 having done the whole job, and `djo switch <existing-name>` exits 1 on the same error having done nothing at all. `djo switch <name>` (no `-c`) offers `Create it? [y/N]` for a name it does not know, and there is nobody in an agent's shell to answer. The hooks are fine — `djo hook post-start` runs them from inside the workspace, which is what `jws` does and what Step 2 assumes.

**Sandbox fallback:** if `jj workspace add` fails with a permission error (sandbox denial), tell the human the sandbox blocked workspace creation and you are working in the current directory instead. Then run setup and baseline tests in place.

## Step 2: Project Setup

A fresh workspace materialises **tracked files only** — no `node_modules`, no build cache, no `.env`. A repo hook can carry some of that across: `.config/wt.toml` is a tracked file every workspace therefore has, and pi-rex's carries `copy = "djo copy-ignored --from main"`. Run the same command in the new workspace:

```bash
djo copy-ignored --from main
```

**What arrives is `.worktreeinclude`'s to say.** The file is a list of **literal paths, one per line, with no glob expansion**, and `djo copy-ignored --from main` copies exactly the entries it names — nothing else. pi-rex's own file lists `.env` and `.env.integration` literally, so those come across — and `node_modules` does not: it is nested under `packages/*/node_modules`, and `copy-ignored` only ever takes top-level entries. List what you need by name (`node_modules`, `.env`), and `djo copy-ignored --from main --dry-run` shows what would come before you copy. With no `.worktreeinclude` at all, every ignored entry comes.

Otherwise auto-detect and run the project's own setup:

```bash
# Node.js
if [ -f package.json ]; then npm install; fi

# Rust
if [ -f Cargo.toml ]; then cargo build; fi

# Python
if [ -f requirements.txt ]; then pip install -r requirements.txt; fi
if [ -f pyproject.toml ]; then poetry install; fi

# Go
if [ -f go.mod ]; then go mod download; fi
```

A workspace whose gate cannot run fails for a reason nobody wrote down — run this step, do not skip it.

## Step 3: Verify Clean Baseline

Run tests to ensure the workspace starts clean:

```bash
# Use project-appropriate command
npm test / cargo test / pytest / go test ./...
```

**If tests fail:** Report failures, ask whether to proceed or investigate.

**If tests pass:** Report ready.

### Report

```
Workspace ready at <full-path> on bookmark <name>
Tests passing (<N> tests, 0 failures)
Ready to implement <feature-name>
```

## Integration

**Called by:**
- **`/skill:brainstorming`** - When design is approved and implementation follows
- **`/skill:subagent-driven-development`** - Recommended before executing any tasks
- **`/skill:executing-plans`** - Recommended before executing any tasks

**Pairs with:**
- **`/skill:finishing-a-development-branch`** - REQUIRED for cleanup after work complete

**Cleanup is two different acts.** Forgetting a workspace (`jj workspace forget`) is free — it unregisters the directory and keeps every change. Destroying it is the bare `rm -rf` of its path, which keeps nothing, so confirm the tree is clean first: `jj diff --from @- --to @ --name-only` in the workspace must print nothing.

## Reference material

- [reference/directory-selection.md](reference/directory-selection.md) — where a workspace may live, why it stays wrapper-relative, and the full-sparse rule for the workspace you run `add` from.
- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping isolation checks, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the situation-to-action summary of workspace detection, creation, and baseline verification.
