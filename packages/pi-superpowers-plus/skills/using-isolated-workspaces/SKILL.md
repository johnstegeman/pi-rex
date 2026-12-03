---
name: using-isolated-workspaces
description: Use when starting feature work that needs isolation from the current checkout, or before executing an implementation plan - ensures an isolated workspace copy exists, provisioned and verified, through the vcs tool
disable-model-invocation: true
---

> **Related skills:** Set up after `/skill:brainstorming`. Execute with `/skill:executing-plans` or `/skill:subagent-driven-development`. Clean up with `/skill:finishing-a-development-branch`.

# Using Isolated Workspaces

## Overview

Do the work in its own isolated workspace copy, so the checkout you started from keeps whatever it
holds — uncommitted experiments, another task's edits, a branch someone else is working in.

Every step here is a verb on the `vcs` tool: it reads the checkout, creates the copy, commits in it,
and removes it. The tool has `codemode` exposure, like the `beads_*` tools, so it is not in your
tool list — call it from a script (`await tools.vcs({ verb: "status" })`). It works out from the
directory itself which version control system owns the checkout, so you never choose one and never
have to know which one is there.

**Core principle:** Read the checkout first. Create the copy from a commit, never from uncommitted
work. Record and name the work before the copy goes.

**Announce at start:** "I'm using the using-isolated-workspaces skill to set up an isolated workspace."

## Step 0: Read the checkout

```js
const { status, error } = await tools.vcs({ verb: "status" })
```

**If the result carries `error` rather than `status`, report that message verbatim and stop.**
`vcs` returns its failures as results, not rejections, so a refused read is not something you can
catch — and a missing `status` is not a clean checkout. Nothing has been created at this point.

Three fields decide everything else:

| Field | What it tells you |
|-------|-------------------|
| `root` | the root of the checkout you are standing in |
| `base` | the directory `main` lives in — the checkout this work is based on |
| `dirty` | `true` when the checkout holds uncommitted work |

Read the fields; do not infer from the shape of the directory. Copies created by a harness, by
another skill, or by hand all look like ordinary directories.

**`root` differs from `base`:** you are already in an isolated workspace copy of `base`. Report
where it is and skip to Step 2. Do not create a second copy.

**`root` equals `base`:** this is the checkout `main` lives in. Ask before creating a copy, unless
your instructions already declare a preference:

> "Would you like me to set up an isolated workspace copy? It protects your current checkout from changes."

If the user declines, work in place and skip to Step 2.

**`dirty: true`:** Step 1 will refuse the copy. Either commit the work through the tool first
(Step 2 shows how) or pass `from` deliberately — an uncommitted checkout is a decision to make, not
a hurdle to get around.

## Step 1: Create the copy

> **Read now:** [reference/directory-selection.md](reference/directory-selection.md) — where workspace copies live and the ignore check that keeps one out of the parent checkout. Read before creating the copy.

```js
const { "workspace.new": copy } = await tools.vcs({
  verb: "workspace.new",
  dir: "<workspace-parent>/<name>",
  // from: "<revision>",   // only when starting from something other than the checkout's commit
})
```

- `dir` must not exist yet. Its parent directory does not have to: `workspace.new` creates it, so a
  first run needs no `mkdir`. The copy's name defaults to `dir`'s last path segment, and it is the
  name the creation result reports back as `copy.name`.
- **The copy starts from a commit.** With `dirty: true` and no `from`, the call refuses:

  > refusing to create a workspace from a dirty tree: uncommitted work is not copied. Commit first
  > with the vcs commit verb, or pass an explicit revision in from.

  That message is the remedy, and it names both halves of it: commit the work through the tool
  (`tools.vcs({ verb: "commit" })`, Step 2), or pass `from` the revision you are deliberately
  starting from. Retrying unchanged is not one of the options.
- **The copy provisions itself.** Dependencies are installed from the lockfiles the copy already
  holds, and `copy.provisioned` lists what ran. A copy with no known lockfile is created with
  nothing installed and `copy.notices` says so — never assume a dependency tree exists until you
  have read that.
- A refusal that names another directory is telling you where to run from: run `workspace.new`
  there rather than assembling the copy by hand. A failed creation may leave a partial copy behind —
  or only the empty parent directory `workspace.new` made — and the error names the path to remove
  before retrying.

## Step 2: Work in the copy

Work in the copy's `path`, and **write that path down** — in the ledger, the report, or the task
bead — before the first edit. Step 3 runs later, often in another turn of the conversation, and the
path is the only handle teardown takes. When you skipped Step 1 — you were already in a copy, or the
user declined one — that path is the checkout you are standing in.

**Before the first edit, run the project's test command in the copy.** A fresh copy with a failing
baseline makes every later failure ambiguous. If the baseline fails, report the failures and let
your human partner decide whether to investigate or proceed.

**Commit through the tool, in the copy:**

```js
const { commit } = await tools.vcs({
  verb: "commit",
  where: "<copy path>",
  message: "feat(scope): what changed",
  bookmark: "<name for this work>",
})
```

`commit` records everything the copy holds, so there is nothing to stage by hand. `bookmark` is the
name the work keeps after the copy is gone — it is how review, landing, and your human partner find
what you did. A name already in use comes back with a suffix, so take the name that exists, never
the one you asked for: the result's `named:` line, or `commit.ref` in the structured result.

## Step 3: Tear the copy down

Teardown belongs to the finishing handoff: once the work has landed,
`/skill:finishing-a-development-branch` takes the copy down. Run this step yourself only when the
copy's work is already committed and named and the copy has nothing left to keep — an abandoned
copy, or a second copy you created and did not use.

```js
await tools.vcs({ verb: "workspace.rm", dir: "<copy path>" })
```

- `dir` is the copy's **root** — the `root` field `status` reports for it, or the `path`
  `workspace.new` returned. A path inside the copy is refused, because teardown removes the whole
  copy, not the directory you happened to name.
- It refuses when the copy holds uncommitted work:

  > refusing to remove the workspace at <path>: it holds uncommitted work (<files>). Commit it with
  > the vcs commit verb, or discard it deliberately, and then remove the workspace.

  Both remedies are real ones: commit the work (Step 2) — a commit is what survives the copy — or
  discard it because it is genuinely not wanted. Discarding it to get past the refusal is not one.
- Run it from outside the copy. It removes the directory you name, and a shell sitting inside it is
  left in a directory that no longer exists.
- The copy's work survives only once it is committed **and named**. A commit nothing points at is
  unreachable once the copy is gone, and the copy takes its history with it.

## Integration

**Called by:**
- **`/skill:brainstorming`** - When design is approved and implementation follows
- **`/skill:subagent-driven-development`** - Recommended before executing any tasks
- **`/skill:executing-plans`** - Recommended before executing any tasks

**Pairs with:**
- **`/skill:finishing-a-development-branch`** - Lands the work and tears the copy down

## Reference material

- [reference/directory-selection.md](reference/directory-selection.md) — the directory priority order and the ignore check before creating a copy.
- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping the checkout read or the teardown guard, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the verbs this skill uses and the situation-to-action summary of detection, creation, verification and teardown.
