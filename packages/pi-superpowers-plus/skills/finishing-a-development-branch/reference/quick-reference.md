# Quick Reference

| Outcome | Merges | Pushes | Copy after | Removes the copy | Confirmation |
|---------|--------|--------|------------|------------------|--------------|
| `merge` | yes, into `base` | - | removed (Step 7) | yes, once the merged result is green | `confirm: true` |
| `push` | - | yes, the named ref | kept, for PR feedback | - | `confirm: true` |
| `keep` | - | - | kept | - | none — it changes nothing |
| `discard` (explicit request only) | - | - | removed by the outcome itself | yes | `confirm: true`, plus the typed word `discard` |

Every one of them is one call: `tools.vcs({ verb: "land", outcome, ref, confirm })`.

- `outcome` is the human's answer from Step 4 — merge, push, keep or discard. It is never chosen by
  the agent.
- `ref` is the name of the work: `status.branch`, or `commit.bookmark` when the work was just named.
  Without it the checkout's own name is used; with no name at all the call refuses.
- `confirm: true` is required by `merge`, `push` and `discard`, and each is refused by name without
  it. `keep` returns a sentence and runs no command.

Reading the checkout is Step 2's single call — `tools.vcs({ verb: "status" })` — and it answers
which fields matter: `root` (where the work is), `base` (where a merge lands), `branch` (the name the
work carries) and `dirty` (whether anything is uncommitted).

Two shapes decide the menu, not the other way round:

- `root` differs from `base`: the work is in an isolated workspace copy, and Step 7 removes it after
  a merge.
- `root` equals `base`: the checkout you are in *is* the base checkout, there is no copy to remove,
  and a `discard` refuses. A `merge` there lands on a different branch or is refused: naming the
  branch the checkout already has checked out is a no-op, and the tool says so instead of merging it.

No outcome rewrites history: a `push` publishes the commits the copy recorded, exactly as recorded.
If the work needs one commit for the PR, say so — a local rewrite is not one of the four outcomes.
