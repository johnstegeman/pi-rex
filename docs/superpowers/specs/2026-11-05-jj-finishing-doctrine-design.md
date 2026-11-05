# pi-rex: the finishing doctrine for a jj repo — design

Date: 2026-11-05
Molecule: `pi-rex-mol-693` (superpowers-workflow, poured in the pi-rex database)
Inputs: bead `pi-rex-wd0` and its handoff snapshot comment (the preserved repo state);
`docs/superpowers/specs/2026-11-04-pi-superpowers-plus-jj-design.md` §2, §3.5, §9; a measured
probe in a throwaway GitHub repo on 2026-11-05 (§2).

## Intent

Two conversion sessions each ended with an unclear finish. `finishing-a-development-branch` was
translated from git command-by-command, but nothing decided how a PR is merged in this repo, what
a PR should contain, or what happens to the local store once it is merged. Two merges later the
store held four divergent commits under two change ids, five merged bookmarks, and a workspace
parked on an already-merged change.

The point of this work is that finishing becomes boring: a short, verified sequence that keeps
`main` readable on GitHub (one commit per PR) and leaves nothing behind locally that a human has
to remember to sweep.

## Goals

1. `main` reads as one commit per PR, and the mechanism is GitHub's squash merge — not a local
   pre-squash by an agent.
2. After a merge, `divergent()` is empty, no bookmark points at a merged change, the primary
   `main` workspace sits on current `main@origin`, and the session workspace is disposable.
3. The finishing skill states the doctrine in prose short enough to follow, and every step whose
   safety depends on a fact ("are these two commits the same tree?") is mechanically checked.
4. `finishing-a-development-branch` no longer contains a flow that produces divergence, and no
   longer asks the human a question whose answer is fixed by this doctrine.
5. The doctrine is runnable from a cold start: the human names the skill and says "that PR was
   merged last week", and the agent audits and cleans up from what the store and the forge can
   answer — without having watched the merge. (The skill keeps `disable-model-invocation: true`,
   so a cold start is the human typing the command, not an agent selecting it unasked.)

## Non-goals

- **Retiring git and `wt`.** §9 of the earlier design stands unchanged: `wt`'s `post-start` and
  `post-remove` hooks are the last git in the workflow and a separate session's problem.
- **rex-config's tear-down.** Deleting a worktree/workspace (and its Rex tab) belongs to that
  repo, which owns session start. This design only requires that the store be clean *before* a
  directory disappears.
- **Workspace reuse across beads.** Settled in conversation: one bead = one workspace = one
  session. Carrying context between cycles is a bead comment, not a long-lived directory.
- **Rewriting the two historical merges**, other merge strategies, and the two packages that
  this doctrine does not touch.
- **Making fresh workspaces cheaper** (`.worktreeinclude` carrying `node_modules`) — worth doing,
  belongs with `ginit`/`gws`, recorded here only as a follow-up.

## Anti-goals

- **A doctrine that only works if the human remembers it.** Every "and then nobody noticed" step
  in the bead's evidence was a step with no owner. Each one becomes either a skill step, a script
  check, or an explicitly human act, written down.
- **Cleanup clever enough to lose something wanted.** Deleting or abandoning is gated on a
  mechanical proof of tree identity, and `jj op log` is named as the way back.
- **A script that hides what it did.** The audit script answers questions and prints the commands;
  the agent runs the destructive ones, in the open, one at a time.
- **Prose that teaches one thing while the script does another** — the failure mode the earlier
  package conversion was designed against.
- **A test that passes vacuously.** The audit script's tests build real jj repos with real
  divergence, not mocks of jj's output.

## Constraints

- **jj 0.46.0** on this machine. `git.write-change-id-header = true` is set in the human's
  **global** `~/.config/jj/config.toml`, and it writes a `change-id <id>` **commit header** (a git
  header line, not a message trailer).
- **Wrapper layout, as `ginit` builds it**: the wrapper holds the bare `.git` and the shared `.jj`
  store; `main` and every feature workspace are colocated jj workspaces. `bd`'s root is the
  wrapper; `jj workspace root` is the workspace.
- **The human merges on GitHub.** The skill never runs `gh pr merge`; it acts on the human's word
  that a PR is merged. Pushing, and every PR operation, happens on the human's explicit request.
- **`gh` 2.103 is available**, with `squashMergeAllowed`, `rebaseMergeAllowed` and
  `mergeCommitAllowed` all true on `johnstegeman/pi-rex` today.
- **The package's existing contracts bind this work**: `test/no-git.test.mjs` (no workflow prose or
  script names git), `test/skills-contract.test.mjs`, and `test/jj-scripts.test.mjs`, whose
  fixture is a real jj repo with a `git` shim first on `PATH`.
- `biome check .` is the lint gate; tests are plain `node:test` scripts run from the package's
  `npm test` chain.

## 1. What the human decided

| Decision | Answer |
|---|---|
| Shape of `main`'s history | **One commit per PR**, permanently. It was chosen after `pmm-iris` reached thousands of commits and looked out of whack beside other repos. |
| Who merges | **The human**, on GitHub. The agent never merges a PR. |
| When cleanup runs | **On the human's word — "the PR is merged".** Not at session end, not on a schedule. |
| Workspace lifetime | **One bead.** A session that ships two beads is two workspaces and two PRs; context that must survive is written onto the next bead as a comment. |
| Repository boundary | **rex-config** creates and deletes workspaces/tabs. **This repo** owns everything jj/git. |
| Pre-squashing by an agent | **No.** Pushing the branch's real commits and letting GitHub squash is the doctrine (§2, §3). |

## 2. What the probe measured

A throwaway private repo (`johnstegeman/pi-rex-squash-probe-1793892649`), a colocated jj repo with
the human's global config, three commits on a bookmark, one PR per merge shape. Every line below
is an observed result, not an inference.

**The change id travels as a git commit header.** A pushed jj commit carries
`change-id zkwuuvss…` between its `committer` and its message. This is why a message-level model of
the earlier divergence was wrong: GitHub's rebase-merge replays the commit object, and the header
comes along.

**Squash merge — no divergence.** `gh pr merge --squash` made GitHub author the commit itself:
committer `GitHub <noreply@github.com>`, **no `change-id` header**, message = the PR title and body
verbatim. After `jj git fetch`, `divergent()` was empty, `main@origin` carried a freshly minted
change id, and its tree was identical to the pushed tip's tree.

**Rebase merge — one divergence per commit.** `gh pr merge --rebase` replayed each of the two
commits with its `change-id` header intact. Both change ids then existed twice —
`qlwwzrkqrynk` as `807259c3` (on `main@origin`) and as `d299c321` (local) — so `divergent()`
listed four commits under two change ids. Abandoning the two local copies left `divergent()` empty;
the merged copies stayed.

**This explains the real repo.** `49da486d` (on `main@origin`) and `643bcccc` (pushed) have the
identical tree, parent, author and `change-id zkwuuvss…`; only the committer timestamp differs.
That is a rebase-merge of a single locally squashed commit — the worst of both flows: a local
squash that forced a sideways bookmark move, then a rebase that preserved the header. PR #3 is the
same pattern under `oqslppyl`.

**`--delete-branch` finishes the local cleanup by itself.** After
`gh pr merge --squash --delete-branch`, the next `jj git fetch` printed
`bookmark: feat/probe3@origin [deleted] untracked`, forgot the local bookmark, and abandoned the
now-unreachable local commit. Two consequences: (a) the local branch can be gone before anyone
audits it, and (b) an abandoned commit's **change id stops resolving** (`Revision doesn't exist`)
while its **commit id still diffs** — so the tree proof survives only if the tip's commit id was
recorded before the merge.

**`jj bookmark delete` is two-phase.** The bookmark becomes a `(deleted)` marker with an `@origin`
entry pointing at a hidden commit; `jj git push --deleted` removes it on the remote,
`jj bookmark forget` drops the marker locally.

**A tracked `main` fast-forwards itself.** With `main` tracking `main@origin`, `jj git fetch`
moved the local bookmark forward on its own. Cleanup therefore *verifies* `main == main@origin`
rather than setting it.

**Not measured, deliberately:** the merge-commit shape (banned by the doctrine and disabled in
settings, §5), and `--delete-branch` against a PR that is *closed unmerged* — where the same
machinery would abandon the work, recoverable only from `jj op log`. That case is called out in
the prose as a hazard rather than exercised.

## 3. The finishing doctrine

### 3.1 Option 2 (push and create a PR) — the default shape

1. Run the repo's CI checks locally first, exactly as the skill already requires. A green local
   suite that differs from CI's environment is still a fail (the `diff-formatter`/`--git` lesson).
2. **Ask nothing about PR shape.** There is one shape: push the branch's real commits and let
   GitHub squash them.
3. **Compose the PR title and body, and show them to the human before creating the PR.** This is
   the one prompt that survives the pre-squash machinery: GitHub copies the title and body into
   the squash commit verbatim, so they *are* the permanent message on `main`. Subject from the
   plan or the spec, body for the why and the notable pieces, as today; no heredoc.
4. Name the work and push: `jj bookmark set <name> -r @-`, `jj git push -b <name>`.
5. Create the PR with `gh pr create` against the base bookmark, report the URL, and tell the human
   the merge is theirs: `gh pr merge <n> --squash --delete-branch` (or the green button with
   squash selected). Keep the workspace; PR feedback is fixed there.

What goes is the *squash* machinery, not the message prompt: the rebuild shape, the
`jj squash --from … --into …` collapse, and the `--allow-backwards` bookmark move. Those existed
because a local squash made the new tip a sibling of the old one and left emptied changes behind;
with GitHub squashing, none of it happens.

### 3.2 Option 1 (merge locally) — the no-forge path

A local merge pushes whatever commits it has, so it must collapse first. **One recipe survives
here — the rebuild shape**, because every step is observable:

```bash
TIP=<tip-commit-or-change-id>   # capture before the rebuild; it is what gets abandoned
jj new main@origin             # a fresh change on the current remote base
jj restore --from "$TIP"        # the whole branch's tree, rebased and collapsed in one step
jj commit -m "<message>"        # compose it with the human first
```

Then run the suite on the collapsed change, `jj bookmark set main -r @-`, and
`jj git push -b main`. Once the push has landed, abandon the originals (`jj abandon <change ids>`
— every committed change of the branch) and delete the feature bookmark. No divergence arises on
this path: the collapsed change *is* the commit that lands, so there is never a second copy of
it. `jj squash --from … --into …` is not offered as a second recipe — it leaves emptied changes
in place and needs its own abandon step for no gain here.

### 3.3 Options 3 and discard

Unchanged. "Keep as-is" reports the change id and the workspace path and changes nothing;
discarding requires the typed word `discard` and abandons every change the confirmation listed.

### 3.4 The post-merge path is a step of its own

Option 2 ends in §4, on the human's word that the PR is merged. Option 1 has neither a PR nor
such a word, so its cleanup is in-line and never waits: push `main`, abandon the originals, delete
the feature bookmark, confirm `divergent()` is empty and `main == main@origin`. Option 3 ends with
a report and changes nothing. §4.6 is the third entry — a merge that happened in an earlier
session.

## 4. The post-merge cleanup doctrine

Runs in the workspace whose PR merged, on the human's word. Every destructive step is preceded by
its proof, and the agent stops and reports rather than guessing.

### 4.1 Name the two commits the proof compares

- **The merge commit** — the commit GitHub wrote. Immediately after a merge it is `main@origin`;
  for an older merge it is the PR's `mergeCommit.oid`, read from the forge
  (`gh pr list --state merged --json number,headRefName,mergeCommit`) and fetched so the object
  exists locally.
- **The leftover** — the local branch tip: by change id, or by commit id when a `--delete-branch`
  fetch already abandoned the change and its change id stopped resolving (§2).

Comparing against `main@origin` is right only for the most recent merge, because `main@origin`
moves: `jj diff --from main@origin --to 40c8f035` prints ten files today, while the same branch
against its own twin `3e297463` prints none. That mistake would fail every leftover but the
newest one — and a squash leftover is invisible to the other two criteria anyway: it is not
`divergent()`, it is not an ancestor of `main@origin`, and without `--delete-branch` its
`@origin` still exists. `feat/subagents-port` (`463cdb9c`) is exactly that shape today.

### 4.2 Prove, then delete

```bash
jj git fetch
jj diff --from <merge-commit> --to <leftover> --name-only
```

**Empty output and exit status 0 is the pass.** Non-zero is never a pass, even when stdout is
empty — a failed diff prints nothing, and reading that as clean is the one way this doctrine
could lose work. Anything printed means the merge is not what was expected: stop, report the
paths, and let the human decide. If the fetch already abandoned the branch (a merge with
`--delete-branch`), there is nothing left to prove and nothing left to delete — say so instead of
reconstructing it.

### 4.3 Verify the base bookmark

`jj log -r 'main | main@origin'` — a tracked `main` fast-forwards on fetch. If it lagged,
`jj bookmark set main -r main@origin`. Never move `main` back.

Moving a *workspace* is a different question. The skill moves the primary `main` workspace onto
`main@origin` only when it is provably empty (`jj diff --from @- --to @ --name-only` prints
nothing and `@` has no description); every other workspace is reported, never touched — it may
hold work this agent did not write, and forgetting a workspace it did not create is already
forbidden here.

### 4.4 Delete the leftovers

```bash
jj bookmark delete <feature-bookmark>     # after the proof, only the branch's own bookmark
jj abandon <change-id>…                   # every change the proof covered, tip first
```

`jj abandon` rebases descendants and never reaches ancestors, so the whole branch is listed. A
history branch the human chose to keep is never touched. Removing the remote branch is either
`--delete-branch` at merge time or an explicit request (`jj git push --deleted`) — it is a push,
and pushes are the human's call.

### 4.5 What the doctrine does *not* do

It deletes no directory, forgets no workspace, and removes no tab — that is rex-config's tear-down,
and the store is clean before it runs. It leaves the workspace's working copy on `main@origin` so
the directory can be deleted or ignored without consequence.

### 4.6 Cold start

A merge that happened in an earlier session has no recorded state, so the audit works from what
the store and the forge can still answer:

1. `jj git fetch`, then
   `gh pr list --state merged --limit 50 --json number,headRefName,mergeCommit`, so each merged
   PR's merge commit and head bookmark are known.
2. Every bookmark not on `main@origin` whose tree equals its PR's merge-commit tree is a leftover
   (§4.1's proof, exit 0 required). A squash leftover answers to no other test: it is not
   `divergent()`, it is not an ancestor of `main@origin`, and its `@origin` may still exist.
3. Divergence is the second, distinct symptom — one change id twice — and is swept by abandoning
   the local copy (§2).
4. Report before acting: `divergent()`, every proven leftover, every bookmark whose `@origin` is
   gone, and every workspace whose `@` is not `main@origin` together with its dirty state. Then
   sweep only what was proven, one command at a time.

Today's four divergent commits and five merged bookmarks exercise both halves of this path —
including `feat/subagents-port`, the squash-shaped leftover §4.1 describes.

### 4.7 The skill stops deleting directories

Step 7's `jj workspace forget` plus `rm -rf` leaves the skill. What survives is the cheap half:
the dirty check (`jj diff --from @- --to @ --name-only` in the workspace) becomes a *report*, the
ownership rule stays as the reason not to touch what we did not create, and the ending says the
directory may now be deleted by whoever owns it. The discard path keeps its typed confirmation and
its `jj abandon` list, and its closing line about the workspace changes to the same hand-off.
Rationalizations.md is updated to match: the excuse "the workspace is clutter now" is answered by
"rex-config removes it; the store is what this skill makes clean".

This is a package that ships to the human's own machines, where rex-config exists. If it is ever
used somewhere without it, the loss is a `rm -rf` the human runs themselves — the safe direction
to fail.

## 5. Where it lives: prose, script, or the human

| Thing | Home | Why |
|---|---|---|
| The menu, the single PR shape, the ordering | **Prose** in `finishing-a-development-branch` | These are decisions and consent, not mechanics. |
| The tree proof, the bookmark/divergence/workspace audit, the end-state report | **A read-only script** in the package, next to `review-package` and `sdd-workspace`, called by the skill | A safety gate should be mechanical and testable, and the package already tests its jj scripts. |
| `jj bookmark delete`, `jj abandon` | **The agent**, in the open, one command at a time | Irreversible-looking, recoverable only via `jj op log`; the human should see it happen. |
| The merge-mode check (`gh repo view --json squashMergeAllowed,rebaseMergeAllowed`) | **A prose step in the skill**, before it tells the human to merge | It is a property of the forge, not of the store; keeping it out of the script keeps the script jj-only and offline-testable. A repo that permits rebase-merge gets a warning that the doctrine's no-divergence guarantee rests on squash. |
| The merge, deleting the remote branch, the one-time squash-only repo setting, the global `write-change-id-header` question, keeping a history branch, rex-config's tear-down | **The human** | Each is a preference or an authority the agent does not hold. |
| `reference/quick-reference.md`, `reference/rationalizations.md` | **Prose**, updated with this doctrine | They currently summarize the pre-squash flow. |

The script is read-only on purpose: it prints the commands it would run and never runs them. That
keeps the anti-goal "a script that hides what it did" out of reach.

**One human action is requested by this design, not performed by it:** setting `johnstegeman/pi-rex`
to allow squash merges only, so a stray click cannot rebase-merge and recreate the divergence.

## 6. Verification

- **Behavioural tests** for the audit script, in the shape `test/jj-scripts.test.mjs` already uses:
  a real jj repo per case, `git` shimmed to fail, jj required rather than skipped. Cases:
  a squash leftover whose tree matches its merge commit (proven), the same with a differing tree
  (refuses), `divergent()` empty, `divergent()` present, a bookmark whose `@origin` is gone, and a
  workspace whose `@` is behind `main@origin`.
- **The exit code is part of the contract under test**: a failed `jj diff` must be reported as a
  failure, never as a clean verdict — the test asserts non-zero is never a pass.
- **The divergence fixture is real, not mocked.** Fabricating a divergent pair needs a second
  commit carrying an existing change id — one route is importing a hand-built git commit that
  carries a `change-id` header; the builder picks the mechanism, and the requirement is that
  `divergent()` genuinely reports the fixture.
- **Prose contracts** stay green: `test/no-git.test.mjs` (nothing new names git),
  `test/skills-contract.test.mjs` (the skill's front matter and structure), and
  `test/jj-scripts.test.mjs`.
- **A cold-start run on this repo** is the acceptance test the bead asks for: after the script
  lands, the four divergent commits and five merged bookmarks are swept with it, and the report is
  pasted into the bead.

## 7. Calls made while designing (check these)

1. **Push the true history, squash on GitHub.** The single most consequential call, and the one
   that deletes the most skill text.
2. **Option 1 keeps a collapse step** rather than disappearing, because a local merge has no forge
   to squash for it. If Option 1 is never used in practice, deleting it is a later, cheaper change
   than adding it back.
3. **The audit script is read-only.** The alternative — an `--apply` flag — was rejected: consent
   and visibility matter more than brevity on the destructive steps.
4. **`write-change-id-header` stays.** The probe shows squash-merge does not preserve the header,
   so the global setting no longer causes divergence in this flow. Dropping it globally would
   change every repo the human pushes from, for no benefit here.
5. **The change id may not survive the merge**, so the tree proof accepts either the tip's change id
   or its commit id.
6. **The proof compares two named commits** — the forge's merge commit and the leftover — never
   "against `main@origin`". The builder check showed that form fails every merge but the newest,
   and that a squash leftover is invisible to divergence and ancestry tests alike.
7. **The script stays jj-only and offline.** The forge query belongs to the prose, so the script
   needs no `gh`, no network, and no fixtures that fake GitHub.
8. **Three entries, not two**: Option 2's post-merge, Option 1's in-line cleanup, and the cold
   start.
9. **The composed PR title and body prompt survives** the deletion of the squash machinery — the
   message it produces is now the permanent commit on `main`, so it keeps its human gate.
10. **The skill stops deleting directories**, and keeps only the dirty check and the ownership rule
    (§4.7).
11. **The cold start is human-initiated.** `disable-model-invocation: true` stays on the skill, so
    goal 5 is met by the human typing `/skill:finishing-a-development-branch` and saying the PR was
    merged — not by a new model-invocable skill, which would be new surface for the same words.
12. **Other workspaces are reported, not moved**, unless the primary `main` workspace is provably
    empty (§4.3).
13. **The old design doc is left as a record.** §3.5 of the 2026-11-04 conversion design describes
    the pre-squash flow; this document supersedes it, and a one-line pointer is added there rather
    than rewriting history.

## 8. What is left to the builder

- The audit script's name, flags and output format, and how much of §4 it can check in one call.
- How the divergent fixture is fabricated for the tests (§6).
- Whether the post-merge doctrine is a new numbered step in the skill or a rewrite of Step 7.
- How much of `reference/quick-reference.md` survives once the PR-shape question is gone.
- Whether the repo-settings tightening and today's sweep become follow-up beads or the session's
  own last acts.
