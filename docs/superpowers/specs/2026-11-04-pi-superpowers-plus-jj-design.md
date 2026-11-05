# pi-rex: pi-superpowers-plus on jj — design

Date: 2026-11-04
Molecule: `pi-rex-mol-cwm` (superpowers-workflow, poured in the pi-rex database)
Inputs: the carried package itself; `pi-packages/main/docs/redevelopment/02-vcs-considerations.md`
(the measured git-coupling inventory and the live-probe findings); the port design's §9
(`docs/superpowers/specs/2026-11-04-pi-superpowers-plus-port-design.md`).

## Intent

pi-rex runs on jj: a wrapper directory holding a bare git store, a colocated jj repo per
workspace, and workspaces created by `gws`. Rex itself is not opinionated about the VCS, so the
only thing still pointing agents at git is this package — its prose teaches `git worktree`,
`git rev-parse`, `git merge-base` and `git commit`, and three of its scripts shell out to git.

This session standardizes **pi-superpowers-plus** on jj. After it, an agent following these
skills inside a pi-rex workspace never needs a git command, and no script in the package
invokes git. Two places are not renames and get a real design (§3): `wave-parallel`'s
shared-branch concurrency model, and the review range's identity, which becomes a **change
id** so a fix round's rewrites cannot invalidate it.

This is **not** a port or a bug hunt. Nothing here is being repaired; the behaviour is being
re-expressed on one VCS.

## Goals

1. Every workflow instruction in the package names jj (workspaces, commits, ranges, pushes),
   and no workflow script invokes `git`.
2. The two extensions that discover a root do it through jj, and their tests fake jj instead
   of git.
3. `wave-parallel` keeps working in parallel under jj: one workspace per wave item, each with
   its own change, integrated back onto the wave base by the controller.
4. A contract test fails when workflow prose or a workflow script names git, so the doctrine
   cannot drift back the way a comment can.
5. The package's own suite is green throughout, with no test deleted, skipped, or weakened.

## Non-goals

- **`pi-subagents`' `src/worktree.ts`.** Subagent isolation still uses git worktrees; that is a
  separate session (its own port explicitly deferred the VCS question). Nothing in this design
  touches the other three packages.
- **`wt`'s hooks.** `post-start` (copy-ignored) and `post-remove` (`jj workspace forget`) are
  git-adjacent tooling that the human runs at project setup. They stay exactly as they are.
  They are the only git left in the surrounding workflow, and they are not this package's —
  except where §3.1 reuses the copy-ignored step for a workspace an agent created.
- No new dependencies, no version-floor change, no reformatting of files this change does not
  otherwise touch.

## Anti-goals

- **A verb-swap that leaves jj-hostile behaviour.** `wave-parallel` telling N agents to commit
  their own files into one shared working copy is the canonical case: under jj, one workspace
  snapshots the whole tree into a single `@`, so concurrent agents capture each other's edits
  into one commit. A mechanical translation would look finished and be wrong.
- **Losing the review contract.** Per-task, per-wave-item review ranges are the reason the SDD
  loop works; a conversion that makes the reviewer diff more than the task's own work is a
  failure of this session, not a simplification.
- **Prose that teaches one thing and scripts that do another.** If a skill says jj and
  `review-package` still shells to git, the package is worse than before.
- **A test that needs a tool the gate does not have**, or a suite that silently skips itself
  when jj is missing. §6 settles which tool the gate may require.
- A compliance-shaped test that passes vacuously — e.g. one that greps for a string nobody
  would write. §4's test has to fail on a plausible reintroduction.

## Constraints

- **jj 0.46.0** (on this machine). Its `rebase` destination flag is `-o/--onto`;
  `-d/--destination` is an alias of that flag, not a different one.
  `--context N` replaces `-U N`; `jj diff --from A --to B -- <paths>` is the range diff;
  `fork_point(main | @)` is the branch point.
- **Wrapper layout**, as `ginit` builds it: the wrapper holds `.git` (bare) and `.jj` (the
  shared store); `main` and feature workspaces are colocated jj workspaces. `bd`'s root is the
  wrapper; `jj workspace root` is the workspace. Both are needed (§3.3).
- **`SubagentWorkflow` scripts run in a `node:vm` sandbox** with `args/agent/parallel/pipeline/`
  `phase/log/console` and nothing else — no `fs`, no `child_process`. A workflow script cannot
  run `jj`. §3.1 is shaped by that fact.
- **Node 22**; the package's tests are plain `node:test` scripts; `biome check .` is the lint
  gate; the composed gate stays `npm run check && npm test`.
- **The existing contract tests bind this work**: `skills-contract.test.mjs`,
  `agent-dispatch-guard.test.mjs`, and the four SDD script tests — including
  `wave-parallel.test.mjs`, which today builds a real git fixture repo and runs `review-package`
  against it.

## 1. What the human decided

| Decision | Answer |
|---|---|
| Why this at all | **Standardize on jj**, not repair anything. Rex is not opinionated to git, so the package should not be either. |
| `wave-parallel` | **jj-native**: one `jj workspace add --colocate` per wave item, integrated back onto the wave base. The serial fallback was offered and declined. |
| The `wt` re-attach bridge | **Leaves the agent workflow.** `git checkout` after a jj commit exists only to keep `wt`'s branch view; `jj git push -b` does not need it. It becomes one documented line for humans. |
| git's remaining role | **Only `wt`'s setup hooks**, human-side. A later session may find or fork a jj-native hooks utility and retire git entirely — recorded in §9, not work here. |
| Kept as git, deliberately | `systematic-debugging`'s reference files (they mention `git init` inside illustrative bug stories, not workflow) and `CHANGELOG.md` history. |

## 2. The command mapping

Every construct the package uses today, with its jj replacement. This table is the reference the
builder works from; §5 says which file each row lands in.

| Today (git) | Replacement (jj 0.46) |
|---|---|
| `git worktree add "$path" -b "$BRANCH"` | `jj workspace add --colocate "$path"` (creates the workspace; the bookmark comes next) then `jj bookmark create "$BRANCH" -r @` |
| `git rev-parse --show-toplevel` | `jj workspace root` |
| `git rev-parse --git-common-dir` then dirname | the checkout (wrapper) root: `jj workspace root`, then take the dirname twice of `<root>/.jj/repo` — a pointer *file* in a linked workspace, the store *directory* in the wrapper's own workspace and in any plain jj project (§3.3) |
| `GIT_DIR` vs `GIT_COMMON` (worktree detection) | `jj workspace root` compared against the wrapper and against `<wrapper>/main` (§3.4) |
| `git rev-parse --show-superproject-working-tree` (submodule guard) | dropped: jj has no submodule concept to confuse it with. The guard's *purpose* — not mistaking a submodule for a worktree — cannot arise. |
| `git branch --show-current` | `jj bookmark list` (the bookmark whose target is `@`; by this repo's convention its name is the workspace name from `jj workspace list`) |
| `git status --porcelain` | `jj status` (the working copy is always the diff against `@-`); for a machine check, `jj diff --from @- --to @ --name-only` |
| `git add -A && git commit -m "msg"` | `jj commit -m "msg"` (describes the working copy and creates the next empty one) |
| `git rev-parse HEAD` (record BASE) | `jj log -r @- --no-graph -T 'change_id.short()'` — a **change id**, stable across rewrites (§3.2) |
| `git log --oneline A..B` | `jj log -r 'A..B' --no-graph -T 'change_id.short() ++ " " ++ description.first_line() ++ "\n"'` |
| `git rev-list --count A..B` | `jj log -r 'A..B' --no-graph -T '"x"' \| wc -c` |
| `git diff --stat A..B` | `jj diff --from A --to B --stat` |
| `git diff -U10 A..B` | `jj diff --git --from A --to B --context 10` — `--git` is not optional: jj's default diff formatter is the user's `diff-formatter` config (commonly set for a pager), so without the flag the package's body is whatever their machine produces. `--stat` needs no such flag (its output is formatter-independent) and `--git --stat` together print the diff twice. |
| `git diff A..B -- <paths>` | `jj diff --from A --to B -- <paths>` |
| the literal `HEAD` as a range operand | `@-` — the last **committed** change. Uncommitted work lives in `@` and is invisible to a range, which is what keeps the empty-package guard meaningful (§3.2) |
| `git diff --literal-pathspecs` (scoped-exactness) | dropped as a flag, **kept as a behaviour**: jj's bare filesets are `prefix-glob:` patterns, so a declared path containing a wildcard would widen a scoped diff (`jj diff -- 'd/*.md'` matches by pattern; `jj diff -- 'f*'` matches a file named `f*`). `review-package` therefore prefixes every declared path with `cwd:`, a literal-prefix matcher — `cwd:packages/*.ts` matches nothing, `cwd:packages` recurses exactly as git did. A test pins it. The empty-path guard stays (§5, `review-package`). |
| `git merge-base origin/main HEAD` | `jj log -r 'fork_point(main \| @)' -n 1 --no-graph -T 'change_id.short()'` |
| `git merge <feature>` | move the base bookmark forward: `jj bookmark set main -r <change>` (a fast-forward; `main` is immutable, which forbids rewriting it, not advancing it) |
| `git push -u origin <branch>` | `jj bookmark set <name> -r <change>` (creates or moves — `create` errors when a workspace already gave the change a bookmark) then `jj git push -b <name>` |
| `git pull` | `jj git fetch` then `jj rebase -b @ -o main@origin` — `-b` rebases the **branch** (the change and its ancestors onto the new base); `-s @` would rebase only `@` and strand the commits below it. Destination flag is `--onto`. |
| squash to one commit | `jj squash --from <tip> --into <first>`, or the rebuild shape: `jj new main` then `jj restore --from <tip>` |
| `git branch -d/-D <branch>` | `jj bookmark delete <name>` |
| `git worktree remove` / `prune` | `jj workspace forget <name>` (then the directory is the human's to delete) |
| discard the work | `jj abandon <change-list>` — it rebases descendants onto the parent and never reaches ancestors, so discarding a whole branch means naming every change |
| recovery | `jj op log`, `jj undo` (replaces the reflog paragraph) |

## 3. Behaviour changes — where this is a design, not a rename

### 3.1 `wave-parallel` — one workspace per wave item, owned by the controller

Today: ready frontier → filter unclaimed → require `Files:` sections → pairwise-disjoint file
sets per wave → claim all → dispatch N implementers that **commit to the shared branch**, retry
once on `index.lock` → per-task review packages scoped by path.

Under jj the shared-working-copy model cannot be preserved, but the script itself cannot run jj
either — it executes in the `node:vm` sandbox with no `fs` and no `child_process`. So the work
splits by capability, and the design says exactly which layer does what:

**The controller** (the model, which has bash; or a human following the reference) does every jj
step, around the `SubagentWorkflow` call:

1. Create one workspace per wave item, from a **full-sparse** workspace (main or the current
   feature workspace — never the sparse-cleared `default`):
   `jj workspace add --colocate <wrapper>/<task-slug>`.
2. Run the workspace setup step (§3.1.1 — the ignored-file gap), and record each item's base
   change id: `jj log -r @- --no-graph -T 'change_id.short()'`.
3. Dispatch the workflow, passing each item its workspace path and base change id.
4. When the envelope returns, integrate in plan order:
   `jj rebase -s <item-change> -o <previous>`, resolving conflicts itself and reporting a
   conflicted item as BLOCKED rather than silently picking a side.
5. Forget each item's workspace once its change is integrated:
   `jj workspace forget <name>`; the directory is the controller's to remove.

**`wave-parallel.js`** keeps everything it can do in-sandbox and loses only the shared-branch
choreography: the item-shape guard before any dispatch, the per-item dispatch prompt (which now
names the workspace path and base change id, and demands `jj commit -m "<task>"` plus the
reported change id instead of `git add`), the review stage's `review-package` invocation, the
gate-conditional, the non-done short-circuit, and the envelope. It still never files or closes
beads.

**The gate must run in the item's workspace.** A workflow child's `gate` command runs in the
**controller's** cwd unless the command itself says otherwise, and the child's own cwd applies
only to an isolated (`worktree`) spawn — which neither script uses. A plain gate therefore
verifies the trunk instead of the tree the implementer edited: either every item reports
`gate-failed`, or a gate that still passes there is a false green. Both scripts prefix each gate
with `cd '<workspace>' && ` — one string, used both as the child's gate and printed in the
implementer's covering-test block — and `fix-loop.js` does the same through its `workspace`
argument. `workspace` must therefore be absolute, and both scripts reject a relative one.

**Wave-to-wave threading.** Wave *N*'s base is the accumulated tip from wave *N−1* (the feature
workspace's `@-` after integration), and every item's base change id is recorded against it, so
a later wave never gates against a tree missing an earlier wave's work. The item rebases do not
move the feature workspace: after the last item is integrated the controller moves it itself —
`jj new <accumulated-tip>` in it, or `jj rebase -s @ -o <accumulated-tip>` — **before** recording
`@-` as the next wave's base. Skip that and wave *N+1*'s workspaces are added on the old wave
base, so those items gate against a tree missing wave *N*.

**Fix rounds** happen in the item's own workspace, after its review and **before** integration —
so `FIX_BASE..@-` is a range in that workspace, and the workspace is forgotten only once the
change is integrated. A conflicted rebase is the one case that needs the controller's judgement.

**Bookmarks.** No bookmark per wave item. Bookmarks are for human-facing branches; a wave of N
items would otherwise leave N bookmarks that `jj workspace forget` does not delete, and would
pollute the finish skill's "does `@` carry a bookmark" check.

**Costs, stated plainly:** a workspace per item, a rebase step that did not exist, conflict
handling that used to be git's job at commit time, and one workspace-setup step per item
(§3.1.1). **Kept:** the frontier filtering, the pairwise-disjoint file sets (now a safety net
rather than a requirement — workspaces already isolate), the item-shape guard, the engine's
`min(16, cpus−2)` concurrency cap, and per-item review packages.

#### 3.1.1 The ignored-file gap

`jj workspace add` materializes **tracked files only**: no `node_modules`, no build cache. In
pi-rex the implementers' declared gate is usually `npm test`, which needs them. So a workspace
the controller creates needs the same setup the isolation skill already prescribes for a new
workspace:

- If the repo declares ignored payload it wants copied (pi-rex has `.worktreeinclude`), run the
  repo's copy-ignored step — `wt step copy-ignored --require-include` — the same hook a human
  worktree gets. This is the documented exception to "no git in the agent workflow": `wt` is
  the tolerated tooling (the human's stated reason for keeping git at all).
- Otherwise run the project's own setup step (`npm ci` in the package that will be gated, and so
  on), exactly as the isolation skill's Step 2 says.

Naming this openly matters: a fresh workspace whose gate cannot run is a wave that fails for a
reason nobody wrote down.

### 3.2 Review ranges record **change ids**

`git rev-parse HEAD` returns a commit id, which jj rewrites on every amend — so a fix round
would invalidate the BASE the controller recorded, and the review package would diff against a
commit that no longer exists. jj's change id survives rewrites, so:

- **BASE** = the change id of `@-` at dispatch time, with an empty working copy (a freshly added
  workspace starts empty on the wave base, so there BASE is simply that empty change's parent;
  in a shared workspace the doctrine requires `jj new` before a task if the working copy is
  dirty).
- **HEAD** = the change id the implementer reports after `jj commit` (it is that same change,
  now described and committed) — and wherever a range previously said `HEAD`, it says `@-`.
  Uncommitted work lives in `@` and is deliberately outside any range: that is what makes
  `fix-loop`'s "the package is empty, so the fixer never committed" guard keep firing.
- **Every** recorded reference becomes a change id, not only review ranges: the SDD ledger's
  `commits <base>..<head>` lines, implementer and reviewer reports, the final-review payload's
  `head`, and `sdd-workspace`'s bookkeeping. The wave rebase rewrites every commit id it
  touches, so a commit-id ledger is dead exactly when recovery needs it.
- Every range in the SDD loop is `jj diff --from <base-change> --to <head-change>`, and a
  pre-rewrite BASE keeps working after a fix round amends the change.

### 3.3 Two roots, and which consumer needs which

- **Workspace root** (`jj workspace root`) — the directory the agent is working in. The molecule
  widget uses it to scope its molecule query, replacing `git rev-parse --show-toplevel`.
- **Checkout root** (the wrapper, where `bd` keeps `.beads`) — `formula-seed` needs it to check
  the repo-local formula that would shadow the seed. There is no single jj command for the
  wrapper, so: `jj workspace root` first (it answers from any subdirectory, which `process.cwd()`
  often is), then **dirname twice of `<root>/.jj/repo`** — which covers both shapes jj writes:
  a small *file* holding a relative path to the shared store (a linked workspace, where the
  dirname twice is the wrapper) and the store *directory* itself (the wrapper's own workspace
  and any plain jj project, where the dirname twice is the project root). One rule, two shapes —
  and the directory case is not optional: the wrapper is where `bd`'s search-path-#2
  `.beads/formulas` actually lives, so a derivation that only handles the file case silently
  disables the shadow warning exactly where it matters. That is one command plus one
  stat/read and two `dirname` calls: testable with a fake `jj` exec and a fake filesystem, and
  exactly what `git rev-parse --git-common-dir`'s dirname gave.

Both are advisory: a failure keeps today's posture (the widget keeps its last good frame;
`formula-seed` reports `skipped-error` and never throws).

**Widget binding on a failed first probe:** with the `cwd` fallback gone, nothing binds at
`session_start` if `jj workspace root` fails — the widget shows no frame at all until a later
`agent_start` gets a good probe. It never binds to a guessed root.

### 3.4 The isolation skill becomes a jj workspace skill

`skills/using-git-worktrees/` is renamed **`skills/using-jj-workspaces/`**, frontmatter `name`
included, and rewritten:

- **Detect first**: `jj workspace root`, compared against two known non-isolated roots — the
  wrapper itself, and `<wrapper>/main` (the directory-level repo's primary workspace). Anything
  else is an isolated workspace: skip creation. Counting workspaces is *not* the test: the
  `ginit` baseline already has `default` and `main`, so a count or a naive "path is not the
  wrapper" would report isolation to an agent standing in `main` and never create the workspace
  it was asked for. The `GIT_DIR`/`GIT_COMMON` comparison and the submodule guard are replaced
  outright by this check.
- **Create**: `jj workspace add --colocate <path>`, run from a full-sparse workspace, then
  `jj bookmark create <name> -r @` for the branch-equivalent. This repo's `gws` wrapper exists
  for humans; the skill teaches the raw commands so it works in any shell, and names `gws` as
  the shorthand.
- **Setup and baseline tests**: unchanged in substance (Step 2's setup now also covers the
  ignored-file gap of §3.1.1).
- **The `wt` bridge**, documented once, for humans: `wt` tolerates a detached worktree; to give
  it back its branch view, `jj bookmark set <name> -r @-` then `git checkout <name>`. Agents
  never run it.
- Every reference to the old skill name is updated: the "Related skills" lines in
  `brainstorming`, `executing-plans`, `subagent-driven-development`, `writing-plans` and
  `finishing-a-development-branch`, plus README's skill table, tree and command list.

### 3.5 `finishing-a-development-branch`

Same four options, same sequencing (tests → environment → base → menu → execute → clean up),
expressed in jj:

| Option | jj |
|---|---|
| Merge back locally | `jj git fetch`, `jj rebase -b @ -o main@origin`, run the suite on the rebased result, `jj bookmark set main -r @-`, `jj git push -b main` |
| Push and create a PR | `jj bookmark set <name> -r <change>` then `jj git push -b <name>`, then `gh pr create`; the squash shape is `jj squash --from <tip> --into <base>` (or the rebuild shape), shown to the human before pushing, and afterwards the bookmark must be **moved** to the squashed change (`jj bookmark set <name> -r @-`) or the push ships the pre-squash chain. jj's push is lease-guarded on its own — there is no `--force`/`--force-with-lease` flag, and a rejected push means the remote moved, so fetch and resolve; when the squashed change is a sibling of the old tip, jj refuses a backwards bookmark move unless `--allow-backwards` is passed |
| Keep as-is | report the workspace and the bookmark; change nothing |
| Discard (explicit request only) | `jj abandon <change-list>`, then `jj workspace forget` and delete the directory |

Environment detection becomes `jj workspace list` + `jj bookmark list` — which workspace am I in,
and does `@` carry a bookmark — and the "detached HEAD" case disappears as a concept: a change
without a bookmark is the jj equivalent, and the menu stays a menu.

**Superseded in part:** this section's pre-squash flow is superseded by
`docs/superpowers/specs/2026-11-05-jj-finishing-doctrine-design.md` §3, and its discard path by
the same document's §4.

## 4. Keeping the doctrine executable

A new `test/no-git.test.mjs` in the package:

- Scans the **workflow surfaces** — `skills/**` except `systematic-debugging/`, plus
  `agent-templates/**`, plus `extensions/**`, plus `skills/subagent-driven-development/scripts/**`
  — for git *invocations*: the token `git` immediately followed by a subcommand (`git add`,
  `git commit`, `git diff`, `git rev-parse`, `git worktree`, `git merge-base`, `git push`,
  `git pull`, `git branch`, `git status`, `git log`, `git checkout`, `git reset`, `git stash`,
  `git init`), and for `"git"` as a subprocess command in `.js`/`.mjs`/`.ts` sources.
- Has an explicit allowlist of **occurrences**, not files. Two are expected: the `wt`-bridge
  line in the jj skill's reference (a `git checkout` for humans), and the `wt step copy-ignored`
  mention in the same skill's setup step (§3.1.1). Both are matched by exact text, so removing
  or rewording either fails the test and forces a deliberate update.
- Fails with the file, line, and the mapping-table row that says what to write instead.

This is the same shape the package already uses for guardrails and phase vocabulary: prose the
tests can hold onto. **§4's surface list is the scope of record** — §5 enumerates the files I
know change, and a file §5 misses is still in scope if §4 scans it.

## 5. Files touched

**Scripts (the behaviour)**

| File | Change |
|---|---|
| `skills/subagent-driven-development/scripts/review-package` | jj ranges (§2); commit list via `jj log`, stat/diff via `jj diff`; the empty-path guard, the scoped-paths mode, the output path and the "wrote … N commit(s)" line all stay |
| `skills/subagent-driven-development/scripts/sdd-workspace` | `jj workspace root` instead of `git rev-parse --show-toplevel` |
| `skills/subagent-driven-development/scripts/wave-parallel.js` | the in-sandbox half of §3.1: dispatch prompts name the workspace and base change id, `jj commit` replaces `git add`/commit, the review stage diffs change ids; no shared-branch choreography |
| `skills/subagent-driven-development/scripts/wave-parallel.test.mjs` | the source-shape assertions that pin `git rev-parse HEAD` / `git add <your files>` now pin the jj prompts; its live `review-package` scoping check needs a jj fixture (§6) |
| `skills/subagent-driven-development/scripts/final-review.js`, `fix-loop.js` | the `HEAD` operand and the ranges they quote become change ids; the diff file is still the review package |
| `test/*` helpers | whatever fixture the jj-backed script tests need (§6) |

**Extensions and their tests**

| File | Change |
|---|---|
| `extensions/beads-molecule-widget.ts` | `jj workspace root` for the scope probe; the cwd fallback is **dropped** (§3.3) |
| `extensions/formula-seed.ts` | `jj workspace root` + the `.jj/repo` derivation of §3.3 replaces `git rev-parse --git-common-dir` |
| `test/beads-molecule-widget-adapter.test.mjs`, `test/formula-seed-shadow.test.mjs` | fake `jj` (and the `.jj/repo` file) instead of `git` |

**Prose**

| File | Change |
|---|---|
| `skills/using-git-worktrees/` → `skills/using-jj-workspaces/` | renamed, rewritten (§3.4). `reference/directory-selection.md` becomes workspace-placement guidance (where a workspace may live, and the wrapper-relative rule); `reference/rationalizations.md` keeps its table shape with jj excuses; `reference/quick-reference.md`'s situation→action rows are rewritten against `jj workspace list` |
| `skills/finishing-a-development-branch/SKILL.md` + `reference/quick-reference.md` | rewritten (§3.5) |
| `skills/subagent-driven-development/SKILL.md`, `implementer-prompt.md`, `task-reviewer-prompt.md`, `re-review-prompt.md`, `reference/recovery.md` | git → jj in the dispatch/commit step, the BASE recording, the reviewer's fallback diff commands, and recovery (`jj op log`/`jj undo` replace the reflog paragraph) |
| `skills/subagent-driven-development/reference/subagent-workflows.md` | the controller's wave steps become jj (§3.1): base threading, workspace creation, integration, cleanup |
| `skills/subagent-driven-development/reference/fix-loop.md` | the `review-package … FIX_BASE HEAD` command and every fix-round ledger form become change ids |
| `skills/subagent-driven-development/reference/final-review.md` | the payload's `head` is a change id |
| `skills/requesting-code-review/SKILL.md`, `code-reviewer.md` | `fork_point` base; jj diff fallbacks |
| `skills/verification-before-completion/SKILL.md` | the pre-commit line names `jj commit` / `jj git push` |
| `skills/writing-plans/reference/task-template.md` | the commit step |
| `skills/executing-plans/SKILL.md`, `skills/brainstorming/SKILL.md`, `skills/writing-plans/SKILL.md` | the "Related skills" references to the renamed skill |
| `agent-templates/explore.md`, `implementer.md`, `task-reviewer.md`, `verifier.md` | tool-policy and commit lines name jj commands |
| `README.md`, `ROADMAP.md` | the skill name and the git-facing description |
| `test/skills-contract.test.mjs` | reference-link and vocabulary pins follow the rename |
| `package.json` | the `test` chain gains `test/no-git.test.mjs`; `CHANGELOG.md` gains an entry |

## 6. Verification

1. `cd packages/pi-superpowers-plus && npm test` green — 23 steps (the 21 at the base plus
   `test/jj-scripts.test.mjs` and `test/no-git.test.mjs`) — with no test deleted, skipped, or
   weakened.
2. `node test/no-git.test.mjs` fails when a git invocation is reintroduced into a workflow file
   (demonstrated once by hand during the work, then reverted).
3. `review-package` smoked against a real jj range: a two-change range and a path-scoped range,
   producing a package whose diff a reader can follow.
4. `sdd-workspace` prints the workspace-local `.superpowers/sdd/<slug>` from a jj workspace.
5. The two extension tests pass against their jj fakes; `biome check .` clean.
6. Root `npm test` green.
7. The human's smoke: run one real molecule in a pi-rex workspace and note any place the agent
   still reaches for git.

**The suite's jj dependency (settled in §7):** the SDD script tests that currently shell out to
git — `wave-parallel.test.mjs` builds a fixture repo and runs `review-package` against it — will
shell out to jj instead, which means the package gate needs a real `jj` on PATH. This design
takes the hard-stack position: jj is part of the world now, so CI installs a pinned jj
(checksum-verified download, the same pattern the workflow-lint job already uses for
actionlint) rather than the tests faking a VCS. The two *extension* tests keep their fakes —
they test our parsing, not jj's behaviour.

## 7. Calls made while designing (check these)

| Call | Why |
|---|---|
| The **controller** runs every jj step of a wave; the workflow script cannot | `SubagentWorkflow` scripts run in a `node:vm` sandbox with no `fs`/`child_process` — a script that "runs jj" is impossible, so the design puts the mechanics where bash lives |
| Change ids everywhere a commit is referenced — ranges, ledger, reports, final-review payload | jj rewrites commit ids on every amend, and the wave rebase rewrites every id it touches; a commit-id ledger dies exactly when recovery needs it |
| `HEAD` in a range means `@-` | Uncommitted work lives in `@`; keeping it out of ranges is what preserves the "fixer never committed → empty package" guard |
| Wave items get no bookmark; integration is a rebase onto the accumulated tip | `jj workspace forget` does not delete bookmarks, and bookmarks are for human-facing branches |
| The isolation predicate compares the workspace root against the wrapper and `<wrapper>/main` | The naive "more than one workspace" or "path is not the wrapper" tests are already true in the baseline `ginit` layout |
| The isolation skill is renamed, not just rewritten | A skill named `using-git-worktrees` that teaches jj workspaces misleads every model that reads its name |
| `jj workspace add` is taught raw, with `gws` named as the shorthand | `gws` is a fish function; agents run bash and must have a command that works |
| The copy-ignored step is the one place `wt` may appear in a workspace the agent created | A fresh workspace has tracked files only, and a wave whose gate cannot run is a wave that fails silently |
| The widget's `cwd` fallback is dropped rather than translated | Under jj there is no "not a repo" state worth guessing about, and a guessed molecule scope is a wrong frame, which the widget promises never to show |
| `systematic-debugging`'s references are left alone | They illustrate a bug (`git init` in the wrong directory), not a workflow step |
| CI installs a pinned jj instead of the script tests faking one | The hard-stack position; a fake VCS in a script test proves our fixture, not the script |

## 8. What is left to the builder

- The order of work. I would run the enforcement test first (so every later file is written
  against it), then the two extensions with their tests, then the scripts, then the prose, then
  the skill rename last (it touches the most references), then CI's jj install.
- The exact CI shape for the jj install: which job(s) need it (the package-gates matrix at
  minimum), which pinned version (0.46.0 to match this machine, or newer), and whether
  `actionlint` and the manifest job stay untouched.
- How the wave fixture test builds a jj repo in a temp dir (`jj git init --colocate` plus two
  commits), and whether it needs a `user.name`/`user.email` config override.
- How the `reference/` files under the renamed skill are split, and whether
  `rationalizations.md`'s content is folded into the SKILL body.
- Any wording where the mapping table's construct has no natural jj sentence.

## 9. Recorded for the next session: retiring git entirely

Git survives in the surrounding workflow only because `wt`'s hooks do: `post-start`
(copy-ignored into a new worktree) and `post-remove` (`jj workspace forget`). The human's note:
*"maybe the next step will be to find/fork a utility that does just the hooks with jj and we can
retire git for good."* Two known obstacles, from the measured findings — `wt` hooks cannot
create jj workspaces (jj refuses to adopt a worktree `wt` made, and `wt` refuses to switch to a
jj-created detached worktree), and a `pre-remove` jj hook sabotages `wt`'s own cleanup, which is
why the seeded hook is `post-remove`. Any replacement must reproduce that ordering, not just the
copy step. If that lands, §3.1.1's copy-ignored step and §3.4's `wt` bridge lose their only
reason to exist.
