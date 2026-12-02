---
name: finishing-a-development-branch
description: Use when implementation is complete, all tests pass, and you need to decide how to integrate the work
disable-model-invocation: true
---

> **Related skills:** Verify tests pass with `/skill:verification-before-completion`. Consider `/skill:requesting-code-review` before merging.

# Finishing a Development Branch

## Overview

**Core principle:** Verify tests → Read the checkout → Ask which outcome → Land the answer → Clear up.

Landing is a decision, not a recipe. You ask your human partner which of four **outcomes** they want,
and the `vcs` tool carries the one they chose out in whichever version-control system owns the
checkout:

| Outcome | What it does |
|---------|--------------|
| `merge` | folds the work into the checkout `main` lives in |
| `push` | publishes the work so a pull request can be opened |
| `keep` | changes nothing, and says where the work is |
| `discard` | removes the isolated workspace copy — only on an explicit request |

`vcs` has `codemode` exposure, like the `beads_*` tools, so it is not in your tool list: call it from
a script (`await tools.vcs({ verb: "status" })`). It works out from the directory itself which
version-control system owns the checkout, so you never choose one, and nothing in this skill depends
on which one is there.

**Announce at start:** "I'm using the finishing-a-development-branch skill to complete this work."

**At the start of the skill**, call `set_phase({ phase: "development" })`.

## Step 1: Verify Tests

Run the project's full test suite (`npm test` / `cargo test` / `pytest` / `go test ./...`).

**If tests fail**, report the failures and stop — the outcomes come after a green suite:

```
Tests failing (<N> failures). Must fix before completing:

[Show failures]
```

**If tests pass:** continue to Step 2.

## Step 2: Read the Checkout

```js
const { status, error } = await tools.vcs({ verb: "status" })
```

**If the result carries `error` rather than `status`, report that message verbatim and stop.**
`vcs` returns its refusals as results, not rejections. Nothing has been landed at this point.

Read these four fields; do not infer them from the shape of the directory:

| Field | What it tells you |
|-------|-------------------|
| `root` | the checkout the work is in |
| `base` | the directory `main` lives in — where a `merge` lands |
| `branch` | the name the work carries (absent when nothing names it) |
| `dirty` | `true` when the checkout holds uncommitted work |

**`root` differs from `base`:** you are in an isolated workspace copy of `base`. Step 7 removes it
after a merge; `push` and `keep` leave it in place.

**`root` equals `base`:** the checkout you are in *is* the base checkout — the one `main` is
checked out in. There is no copy to remove, and a `discard` will refuse rather than delete the
checkout you are standing in. A `merge` here can only land the work on a *different* branch: naming
the branch this checkout already has checked out is refused, because that merge is a no-op that
would otherwise report success.

**`branch` absent:** the checkout itself reports no name. That is **not** the same as the work
having no name — a copy that committed through the tool carries its name on the commit (`commit.ref`),
not on the checkout — so ask before deciding:

- **A name is already known** (you committed in this copy, or a report told you its `ref`): use it.
  Do not commit again — a second commit records a second commit. Present the three-outcome menu in
  Step 4 and pass the name as `ref` (Step 5).
- **No name anywhere**: the work is not recorded at all, so `merge` and `push` both have nothing to
  name and neither will guess. Present the reduced menu in Step 4; its first outcome is to name and
  push the work:

```js
const { commit } = await tools.vcs({
  verb: "commit",
  where: "<root>",
  message: "<one message for the work>",
  bookmark: "<name for this work>",
})
```

`commit.ref` is the name to pass as `ref`; a name already in use comes back with a suffix, so take
the name that exists.

## Step 3: Confirm the Base

`status.base` is where a `merge` lands, and it is the module's answer — the directory `main` lives
in, not a guess from the path. Say which directory that is out loud before you ask for a decision:

> "This work is based on `<base>` — is that where it should land?"

If it is not, stop and let your human partner tell you where the work belongs. A merge into the
wrong checkout is expensive to undo.

## Step 4: Present the Outcomes

**Named work — `branch` present, or the work's commit reported a `ref` — present exactly these three
outcomes:**

```
Implementation complete. What would you like to do?

1. Merge it into <base> locally
2. Push it and open a pull request
3. Keep it as it is (I'll handle it later)

Which outcome?
```

**No name anywhere — neither `branch` nor a name the work's last commit reported — present exactly
these two:**

```
Implementation complete. Nothing names this work yet.

1. Name it and push it, then open a pull request
2. Keep it as it is (I'll handle it later)

Which outcome?
```

The three outcomes above are for work that **has** a name: `branch` reporting one is one way to know
that, and a `ref` the work's commit reported is the other. Only when both are absent is the work
genuinely unnamed — presenting the reduced list to work that is merely unnamed *on the checkout*
offers your human partner no way to merge it.

Present the list exactly as written. Wait for the answer: the outcome is your human partner's
decision, and the value you pass on is the one they gave you — never one you picked for them.
Discarding the work happens only in response to an explicit request (see "If your human partner
asks to discard the work" below).

## Step 5: Land the Outcome

One call, with the answer you were just given and `confirm: true`:

```js
const { land, error } = await tools.vcs({
  verb: "land",
  outcome: "merge",              // the human's answer: merge, push, keep or discard
  // ref: "<name>",              // the branch/bookmark from Step 2 (`status.branch` or `commit.ref`)
  confirm: true,                 // confirms the mutating outcomes; never pre-fill it
})
```

- `ref` is the name of the work. Without it the tool uses the name the work carries — the branch
  this checkout is on, or the bookmark on the copy's own last commit — and refuses rather than guess
  when neither names anything. A copy that has committed nothing has no name of its own: the commit
  it sits on is the base checkout's, and the base's bookmark is not this work's name.
- `confirm: true` is the confirmation, and every `merge`, `push` and `discard` is refused without it,
  by name. `keep` changes nothing and needs none.
- A refusal comes back as `error`, naming what it would not do. Report it verbatim; do not retry the
  same call hoping for a different answer.

### Merge

The work is folded into the checkout `main` lives in — and that checkout may have a branch of its
own checked out, which the fold needs to land on. Then:

1. Run the project's test suite **in the base checkout**. If it fails, stop, leave the copy and the
   name in place, and investigate — nothing has been pushed, so the merge is local and recoverable.
2. Once the merged result is green, remove the copy (Step 7).
3. Tell your human partner what landed and where.

**If the result carries `error`, the merge did not complete** and the base checkout may now be
mid-merge: a merge in progress, possibly with conflicted paths, which any later fold into it
refuses. Do not retry the same call and do not land anything else there. Read `vcs.status` in the
base checkout, report the conflicted paths to your human partner, and finish or abandon that merge
in the checkout before retrying.

One `error` is not that state, and it is the one to recognise before you touch anything: the refusal
that the tip **is already in the base checkout's history**. Nothing was merged and nothing is in
progress — this work has landed there already (a restarted controller folds a second time, and a
hand-landed branch looks the same), so the fold is DONE. Do not retry it, do not read the base
checkout's conflicts, and do not land anything else there for it: report it as already landed and
carry on with the outcome's next step (for `merge`, the test suite in the base checkout, then
Step 7).

### Push

If the repository has CI checks (for example under `.github/workflows`), run those checks locally
before pushing. If a step fails, fix it and re-run before continuing — do not push until they pass.
If you cannot get them to pass, stop and ask your human partner for advice.

**Compose the pull request's title and body and show them before the PR is created.** The message is
what the change will be read as, so it is your human partner's to approve: subject from the plan or
the spec, body for the why and the notable pieces. No heredoc.

The push publishes the commits the copy recorded, exactly as recorded. No outcome rewrites history,
so there is no local squash step: if the PR needs one commit, say so — shaping the history is not
one of the four outcomes, and neither the copy nor the base checkout is rewritten to do it.

Then open the pull request against the base with the forge's tooling — its CLI if one is available,
or the creation URL most forges print when you push — following the repository's PR template and
conventions, and report the URL to your human partner.

**Keep the copy.** Your human partner iterates on PR feedback there; Step 7 skips `push`.

### Keep

Report: "Keeping `<name>`. The copy is at `<root>`." Nothing is merged, pushed or removed.

### If your human partner asks to discard the work

This path exists only as a response to an explicit request to throw the work away. Confirm first:

```
This will remove:
- The workspace copy at <root>
- Any uncommitted work in it — the tool refuses a copy that still holds some

<named>: <name>, and the commits it holds, stay in the repository; removing the copy does not
delete them.

Type 'discard' to confirm.
```

When the copy's work was never named, say that instead of the last line: those commits become
unreachable once the copy is gone, and that is the only case where discarding loses the work.

Wait for that exact confirmation. When it arrives, land the outcome:

```js
await tools.vcs({ verb: "land", outcome: "discard", confirm: true })
```

The copy is removed once it holds no uncommitted work, and never when it is the checkout `main`
lives in. A refusal names which of those it is — report it rather than working around it.

## Step 6: Clear the phase

 call `set_phase({ phase: "" })`

## Step 7: Remove the Copy

**Runs after a `merge` only.** `push` and `keep` always preserve the copy, and `discard` has already
removed it. Run this from outside the copy — a shell sitting inside it is left in a directory that
no longer exists.

**If Step 2's `root` equals `base`:** there is no copy to remove. Done.

**Otherwise** the work landed in `base`, and the copy is the thing to take down:

```js
await tools.vcs({ verb: "workspace.rm", dir: "<root>" })
```

- `dir` is the copy's **root**, as `status` reported it. A path inside it is refused, because the
  teardown removes the whole copy, not the directory you happened to name.
- It refuses a copy that holds uncommitted work. That refusal is information, not an obstacle: the
  work is not committed, so it is not in the merge either — commit it and land again, or discard it
  deliberately.

## Integration

- **`/skill:subagent-driven-development`** - After all tasks complete, this skill finishes the work
- **`/skill:executing-plans`** - After all batches complete, this skill finishes the work
- **`/skill:using-isolated-workspaces`** - Removes the workspace copy that skill created

## Reference material

- [reference/rationalizations.md](reference/rationalizations.md) — the common excuses that lead to skipping tests, landing an outcome nobody chose, or over-cleaning workspace copies, and the reality that counters each.
- [reference/quick-reference.md](reference/quick-reference.md) — the outcome-by-outcome summary of what each one changes, and which of them need confirmation.
