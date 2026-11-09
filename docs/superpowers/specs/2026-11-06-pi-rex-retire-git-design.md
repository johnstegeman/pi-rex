# pi-rex: retiring git from the package — design

Date: 2026-11-06
Molecule: `pi-rex-mol-o24` (superpowers-workflow, poured in the pi-rex database)
Inputs: bead `pi-rex-wd0` (finishing doctrine, merged in PR #5) and `pi-rex-jr9` (the missing
rationalization row); `docs/superpowers/specs/2026-11-04-pi-superpowers-plus-jj-design.md` §2/§9;
`docs/superpowers/specs/2026-11-05-jj-finishing-doctrine-design.md` (Non-goals: "retiring git and
`wt`"); and four probes run in throwaway jj repos on 2026-11-06 (§2).

## Intent

pi-rex is the tooling an agent reads and runs *inside* a jj workspace. It still carries git in two
shapes: prose that teaches `wt`, and code that shells `git`. The code is the surprise — the
2026-11-04 conversion swept the *skills* and left `pi-subagents` creating real git worktrees for
isolated agents, `pi-beads` finding its root with `git rev-parse`, and `pi-subagents` describing a
repo to every agent by its git branch.

rex-config is landing the jj-only workflow at the same time (worktrunk out, `djo` in). If pi-rex
does not land with it, the first agent after the switch reads a workflow that no longer exists.

The point of this work: **nothing in pi-rex invokes `git` or `wt`** — jj is the only version
control in its vocabulary, `djo` the only workspace tool, and GitHub stays the forge through jj's
own `jj git push` / `jj git fetch`. A guard test fails the build if a git call comes back.

## Goals

1. Subagent isolation runs on **jj workspaces**: `isolation: "workspace"`, a temporary workspace
   created from the parent's parent, and the agent's work returned as a change reachable by a
   bookmark.
2. No package in this repo executes `git`, and no skill, agent template, extension or pane tells
   an agent to.
3. One repo-wide guard test replaces the per-package one, and it cannot be satisfied vacuously.
4. The workspace/teardown prose names `djo`, not `wt`, and the finishing doctrine is re-read
   against the landed rex-config.
5. The rename is a rename, not a break: an existing `isolation: "worktree"` call and an existing
   `worktreeIsolation` setting keep working.

## Non-goals

- **The `.git` directory.** It is jj's git backend in a colocated repo, not a dependency. Nothing
  here removes or relocates it, and `jj git init --colocate` stays the way a repo starts.
- **rex-config.** Session start/teardown, `djo` itself, and the human's `jws` shim belong there.
  This design only requires that pi-rex name the same tools — and it **blocks** on that work
  landing (§8.7).
- **Historical records.** Existing specs, `CHANGELOG` entries already written, and session
  transcripts keep the word "git" where they are describing the past.
- **`djo` as a runtime dependency.** The package is installed in other repos on other machines; a
  missing `djo` must never fail an agent call. `pi-rex-gfu` (p4) is the route to `djo`-created
  workspaces with hooks and copy-ignored payload.
- **Populating ignored files** (`node_modules`, build caches) in an isolated workspace. Accepted
  failure: a gated isolated agent fails on a missing dependency tree.
- **Making isolation the default.** `isolation` stays opt-in per call, as today.

## Anti-goals

- **A rename that reads as churn.** Every `worktree` identifier that survives must be there
  because a human's config or a persisted artefact names it — not because renaming it was work.
- **Losing an agent's work during teardown.** `jj workspace forget` discards unsnapshotted edits
  (§2, probe 3). The teardown path must snapshot first, and a test must pin it.
- **A guard that passes because it scanned nothing.** Surface and finding counts are asserted, as
  the current test does.
- **A guard that cries wolf on jj.** `jj git push`, `jj git fetch`, `jj -R "$WS" git push` and
  `jj("git", "init", "--colocate")` are jj, and must stay clean.
- **Prose that teaches one thing while the code does another.** The skill's workspaces and the
  isolation code's workspaces are the same mechanism; the docs say so or say why not.

## Constraints

- **jj 0.47.1** on this machine (the 2026-11-05 doctrine was written against 0.46.0).
- **Wrapper layout, as `ginit` builds it**: wrapper holds the shared `.jj` store; `main` and each
  feature are colocated workspaces. The beads root is the wrapper; `jj workspace root` is the
  workspace.
- **`jj workspace add` on a colocated repo creates a git worktree automatically** (§2, probe 1),
  and `jj workspace forget` removes that registration (§2, probe 2) — so teardown needs no git.
- **The package's existing contracts**: `test/no-git.test.mjs` (superseded in §5),
  `test/jj-scripts.test.mjs` (fixture is a real jj repo with a `git` shim first on `PATH`), and the
  root `npm test` chain (`scripts/ci/manifest.test.mjs`, `package-gate.test.mjs`, `package-gate.mjs`).
- `biome check .` is the lint gate; tests are `node:test` scripts.

## 1. What the human decided

- **GitHub stays the forge.** `jj git push` / `jj git fetch` are expected and untouched. dojjo is
  not used for push or PR.
- **Isolation is kept, on jj workspaces.** Not dropped now that a bead is a workspace.
- **The value is renamed to `"workspace"`**, with `"worktree"` accepted as a spelling of the same
  thing and only the new name documented.
- **The isolated workspace is created bare.** No copy of ignored files; failure is acceptable.
- **The guard grows repo-wide** and must not flag `jj git fetch` / `jj git push`.
- **`.config/wt.toml` and the `wt` prose go now**, in this change, because rex-config lands
  simultaneously.
- `djo` subcommands in play: `switch`, `list`, `remove`, `hook`, `copy-ignored`, and possibly
  `update-stale` and `prune`.
- wd0's doctrine gets **re-read once rex-config has landed**; jr9's row is part of this work.

## 2. What the probes measured

All four ran in throwaway repos under `$HOME` on 2026-11-06 with jj 0.47.1.

1. **`jj workspace add <dir> --name <n> -r @-` creates a workspace whose working copy sits on the
   parent's parent.** The parent's uncommitted change was invisible inside the new workspace, and
   only the tracked files of `@-` were materialised. `--colocate` is *not* needed to get
   isolation, but jj created a git worktree in the temp workspace anyway (the source repo is
   colocated, so auto-colocation applies) — visible as `.git/worktrees/<dir>` in the wrapper.
2. **`jj workspace forget <name>` removes that git worktree registration** — it printed
   `Removed Git worktree for "<dir>".` and left nothing in `.git/worktrees`. Teardown therefore
   needs no `git worktree prune`, and no git invocation at all.
3. **`jj workspace forget` loses unsnapshotted edits.** A file written in the workspace and never
   snapshotted (no jj command ran there) was gone after forget. Snapshotting from the parent with
   `jj -R <workspacePath> status` brings the change into the store first; `jj -R <path> describe`
   and `jj -R <path> log` work the same way. **This is the teardown hazard.**
4. **The change survives the workspace.** After `describe -r <change>` + `bookmark create
   pi-agent-<id> -r <change>` from the parent, forget + `rm -rf` left the bookmark intact, and
   `jj rebase -r pi-agent-<id> -d @` moved the work onto current `@` conflict-free.

## 3. The isolation contract

### 3.1 Names

| Today | After |
|---|---|
| `isolation: "worktree"` | `isolation: "workspace"` (`"worktree"` still parsed, undocumented) |
| `IsolationMode = "worktree" \| "off"` | `= "workspace" \| "off"` |
| `src/worktree.ts` | `src/workspace.ts` |
| `WorktreeInfo` / `createWorktree` / `cleanupWorktree` / `pruneWorktrees` | `WorkspaceInfo` / `createWorkspace` / `cleanupWorkspace` / `pruneWorkspaces` |
| `WorktreeCleanupResult` | `WorkspaceCleanupResult` |
| `worktreeIsolation` (settings) | `workspaceIsolation`; the old key is still read |
| `record.worktree`, `record.worktreeResult` | `record.workspace`, `record.workspaceResult` |
| `<worktree_isolation>` prompt block | `<workspace_isolation>` |
| widget tag `worktree` | `workspace` |

The error message follows the schema: `Cannot run with isolation: "workspace" — not a jj
workspace, or `jj workspace add` failed.` The old spelling in a caller's argument still produces a
correct run; only the message names the new value.

### 3.2 Creation

Mirror `createWorktree`'s shape, on jj:

1. Probe the repo: `jj workspace root --ignore-working-copy` at the caller's cwd. Failure →
   `undefined` for the non-strict path, the tool-call error for the strict one.
2. Compute `subdir` = cwd relative to the workspace root (realpath both sides), so a
   monorepo-package cwd stays scoped inside the copy.
3. `jj workspace add <tmpdir>/pi-agent-<id>-<suffix> --name pi-agent-<id>-<suffix> -r @-` with a
   generous timeout; failure → the same control flow as today.
4. Record `baseChange` (the change id at `@-`) instead of `baseSha`.
5. `workPath` = the copy's root, or the same subdir inside it.

No `--colocate`: jj decides (§2, probe 1), and either way the workspace is forgotten and its
directory deleted.

### 3.3 Teardown

`cleanupWorkspace` runs from the parent session after the agent settles — the child process and its
cwd are gone, so every command addresses the workspace explicitly with `jj -R <path>`:

1. **Snapshot first.** `jj -R <path> status` (or any `-R` command) so the agent's last edits enter
   the store. Skipping this is the data-loss path of §2 probe 3.
2. **The work predicate is the whole chain, not `@`.** Ask `jj -R <path> diff -r 'baseChange..@'
   --summary`. Empty → nothing to keep. This cannot be `@` alone: a child that runs `jj commit` (which
   this repo's own skills teach) leaves `@` empty and its work in `@-`, and a `@`-only test would
   report "nothing to keep" and destroy it. (Builder check, 2026-11-06.)
3. If there is work: `jj -R <path> describe -r @ -m "pi-agent: <description, truncated>"` for a
   still-undescribed tip, then `jj bookmark set pi-agent-<id> -r 'roots(baseChange..@)'
   --allow-backwards`, with a `-<timestamp>` suffix when the name is taken. **The bookmark names the
   root of the chain, not the tip**: `jj rebase -r <tip>` replays only the tip's diff, so bookmarking
   the tip drops earlier agent changes, while the root carries every descendant. The caller gets
   `{ hasChanges: true, bookmark, changeId, changeIds, baseChange, path }`, where `changeIds` is the
   whole stack in order.
4. `jj workspace forget <name>` (removes the git worktree registration too), then delete the
   directory.
5. Any failure inside cleanup **after the work is durable** — the bookmark is placed, or an empty
   diff proved there is nothing to keep — falls through to a best-effort forget + delete. A failure
   *before* that point is not the same answer: the state was unread, so the workspace is kept with
   its directory and reported as `hasChanges: true` without a bookmark, because the directory is
   then the only copy of the work (the anti-goal in §Anti-goals, and what the builder landed).

The completion message that told a caller to `git merge <branch>` now says: work is on bookmark
`pi-agent-<id>`, a stack of `<n>` change(s) `<first>`..`<tip>`; bring it in with `jj rebase -r
pi-agent-<id> -d @` — the bookmark sits on the stack's root, so the rebase carries the descendants.

### 3.4 Session end

`dispose()`/session teardown calls `pruneWorkspaces` for every repo that received one. It forgets:

1. **Only registrations this manager created**, plus any agent-named one whose directory is already
   gone — real `prune` semantics, never "names that look like an agent's". A name-pattern rule would
   also match a live workspace belonging to a concurrent pi session in the same wrapper, and
   forgetting that one leaves the other session unable to snapshot its own work (its `jj -R <path>`
   errors once the workspace is forgotten).
2. **Only registrations whose record has settled *and whose teardown has finished*.** A record still
   `running` or `queued` at dispose time is aborted a few lines later, so its teardown has not run:
   the workspace directory is the only copy of everything that agent wrote, and `pruneWorkspaces`
   forgets *and deletes* whatever it is handed. Status alone is not enough — it is assigned *before*
   the awaited `cleanupWorkspace`, so a settled-but-mid-teardown record would have its directory
   deleted under its own in-flight `jj -R <path>`, and the caller would be told the work is "still
   only in `<path>`" for a path that no longer exists. `record.workspaceResult` is the "teardown
   finished" flag (set on every path `cleanupWorkspace` returns from), and both conditions withhold
   the name from the prune.

And it **snapshots before it forgets**: a best-effort `jj -R <path> status` ahead of each
`jj workspace forget`, ignored on failure, because `forget` discards anything jj never snapshotted
(§2, probe 3) — the same hazard `cleanupWorkspace` guards, on a path that cannot know whether jj
ever saw the workspace's last write. Directory deletion is best effort (the OS temp dir is not the
repo's business).

### 3.5 Failure modes, stated

- Not a jj workspace → strict call fails with the message above; non-strict runs unisolated.
- No ignored files in the copy → a gated agent fails on `node_modules`; that is the accepted
  behaviour (`pi-rex-gfu`).
- Crash mid-run → a stale workspace registration remains, with a directory under the temp dir, and
  **it is left in place deliberately**. Nothing automatic may touch an agent-named workspace whose
  directory still exists: another pi session's live agent workspace sits under `tmpdir()` too, and
  the two are indistinguishable from outside, so a sweep would delete live work to tidy up after a
  crash. A human drops it: `jj workspace forget <name>` in that repo, then delete the directory. A
  stale registration does not block anything in the meantime. (`packages/pi-subagents/README.md`
  says the same thing to users.)

## 4. The env block and the beads root

**Env block** (`src/env.ts` → `detectEnv`): `git rev-parse --is-inside-work-tree` becomes `jj
workspace root --ignore-working-copy`; `git branch --show-current` becomes the change id and the
bookmark at `@`, read with one `jj log -r @ --no-graph -T`. `EnvInfo` becomes
`{ isJjWorkspace, changeId, bookmarks, platform }`, and the prompt's environment block renders:

```
Working directory: <cwd>
jj workspace: yes
Change: <change-id>  Bookmark: <name|none>
Platform: <platform>
```

The file keeps its name (`env.ts`) — the module detects environment, and the prompt block is the
only thing whose words change.

**pi-beads** (`resolveWorkspaceKey`): `git -C <cwd> rev-parse --show-toplevel` becomes
`jj workspace root` at `cwd`, canonicalised the same way. The workspace key therefore becomes the
jj workspace's root rather than git's top level — identical in an ordinary checkout, and correct
in a workspace, which is what the label is for (`ws:<hash>`).

**Wrapper root**: read `<root>/.jj/repo` — a directory in the wrapper, a one-line relative path in a
workspace — resolve it, then take two `dirname`s (the `repo` directory → `.jj` → the wrapper). The
`using-jj-workspaces` skill already carries this as a shell recipe in its Step 0, and **no code
consumes it today**, so it stays prose: the plan teaches it and does not invent a module for it.

## 5. The repo-wide guard

`packages/pi-superpowers-plus/test/no-git.test.mjs` moves to `scripts/ci/no-git.test.mjs` and is
added to the root `npm test` chain. Its matcher is kept as-is (git invocation regex, the `"git"`
literal rule, the jj-namespace scrub, the per-finding remedy) because it already encodes §2's
command mapping and already tells jj from git. What changes is the scope and the allowlist.

**Surfaces** (each must yield files, each asserted):

- `packages/*/src`, `packages/*/test`, `packages/*/extensions`, `packages/*/pane`,
  `packages/*/skills`, `packages/*/agent-templates`, `packages/*/scripts`, `packages/*/AGENTS.md`
  (agent-facing prose, held to the same standard as a skill)
- `scripts/` at the repo root, `package.json`, `.config/` (which survives — §6), `mise.toml`,
  `.gitignore`

**Excluded, by path, with a test row naming the exclusion:**

- `docs/` **at the repo root only** — specs and design records are history; a future
  `packages/*/src/docs/` must not inherit the exclusion and hide an invocation.
- `**/CHANGELOG.md` — entries already written describe the past; a new entry may say "removed git"
  without being a finding, because it names no subcommand.
- `packages/pi-superpowers-plus/skills/systematic-debugging/**` — quote `git init` inside bug
  stories (unchanged from today).
- `node_modules`, `.jj`, `.beads`, test fixtures under `scripts/fixtures/`.

**The allowlist goes from two entries to four, each pinned with its reason.** The two
`using-jj-workspaces` entries (`wt step copy-ignored`, `git checkout <name>`) are deleted with the
prose they excuse (§6). The four that stay are occurrences whose *purpose* is to name git:

- `packages/pi-superpowers-plus/test/finish-audit.test.mjs` — resolves `git` on `PATH`, because a
  real `divergent()` state cannot be manufactured with jj's own commands; the fixture needs git's
  object plumbing to rewrite a commit header, and a test that cannot build the state it audits is
  not testing the audit.
- `packages/pi-superpowers-plus/test/{beads-molecule-widget-adapter,formula-seed-shadow,jj-scripts}.test.mjs`
  — each writes an executable named `git` ahead of `PATH` and asserts it never ran. That shim is
  the only *runtime* proof that a dependency cannot reintroduce git, so deleting it to satisfy the
  guard would cost more than the guard is worth.

**The guard file excludes itself by path** (`scripts/ci/no-git.test.mjs`): it contains every
pattern it hunts, and a scan that flagged its own matcher would be unusable. The exclusion is
asserted, not incidental.

`packages/pi-subagents/test/perf/ab.mjs` is **rewritten, not exempted** — its `git worktree` path is
the old baseline; the baseline becomes `jj workspace add`.

**A second rule covers worktrunk.** The intent is "nothing invokes `git` or `wt`", and `wt
remove` / `wt step` / `wt hook` are invocations the git regex cannot see. The guard matches
`wt` + one of `remove|step|hook|list|switch|prune` and carries the djo remedy, so the retirement in
§6 is enforced rather than trusted. `wt` as a *filename* (`.config/wt.toml`, which dojjo keeps) is
not an invocation and stays clean.

**jj's namespace stays clean**, pinned by a row: `jj git push -b main`, `jj git fetch`, `jj git
clone https://…/repo.git`, `jj -R "$WS" git push`, `jj("git", "init", "--colocate")`.

**Tests are in scope.** A test that needs a repo builds a real jj repo (`jj git init --colocate`,
as `test/jj-scripts.test.mjs` already does) — that is jj, not git. The git-fixture tests this change
inherits (`worktree.test.ts`, `workflow-gate-worktree.test.ts`, `env.test.ts`) are rewritten to jj
in the same pass, so the guard does not need to grow exemptions for them. Fixture text quoting bd's
`not a git repository` error is prose, not an invocation, and the matcher already treats it so.

## 6. Retiring worktrunk

- **`.config/wt.toml` is converted in place, not deleted.** rex-config's dojjo cut keeps the
  filename (so no repo is left holding a file dojjo half-reads) and names pi-rex's file explicitly:
  the top-level `[post-start] copy = "wt step copy-ignored --require-include"` becomes
  `[hooks.post-start] copy = "djo copy-ignored --from main"`, and the `[post-remove]` forget hook is
  **deleted outright** — dojjo runs its own remove path, and `djo remove` forgets the workspace
  itself. `.worktreeinclude` stays; it is what `copy-ignored` reads.
- **The vocabulary is rex-config's, not guessed.** From `2026-11-06-dojjo-workspace-cut-design.md`
  (feat-2ow): `djo switch <name> -c [-b <rev>]` creates, `djo switch <name>` switches (it *prompts*
  on an unknown name, so the docs warn about that), `djo switch <name> -c --no-bookmark` attaches,
  `djo remove <name> -y` forgets + deletes + drops the bookmark, `djo copy-ignored --from main`
  copies the payload. The human's shim is **`jws`** now, not `gws` — and it is not on an agent's
  `PATH`, exactly as `gws` was not, so the skills teach `djo` directly and say an agent uses raw
  `jj workspace add` when `djo` is absent. What `using-jj-workspaces` actually teaches, as landed:
  raw `jj workspace add <path> --name <name> -r <rev>` **without `--colocate`** (jj decides, §2
  probe 1), plus the measured caveat that `djo switch`'s exit status is not a reliable "did it
  switch" signal — the skill says to confirm with `djo list` / `jj workspace list` instead of
  trusting the code.
- **`reference/quick-reference.md`**: the "`wt` bridge — for humans only" section goes; the
  re-attach line was only there to give worktrunk a branch view, and there is no worktrunk.
  `.worktreeinclude` stays as the file name if rex-config keeps it — that is rex-config's call and
  the re-check confirms it.
- **`reference/directory-selection.md`**: "the human's `wt` hooks" → "the human's djo hooks".
- **`subagent-driven-development/reference/subagent-workflows.md`**: step 3's `wt step
  copy-ignored --require-include` and its "one documented exception to no git" paragraph become
  `djo copy-ignored`, with the honest note that an isolated subagent workspace gets no payload
  (`pi-rex-gfu`).
- **`finishing-a-development-branch`**: re-read against the landed rex-config. The doctrine is
  jj-native already (PR #5); the re-check looks for `wt`/`gws`/`ginit` naming, any step that
  assumed worktrunk's teardown, and whether `djo prune` / `djo update-stale` earn a place in the
  post-merge path.
- **jr9**: `reference/rationalizations.md` gains the blanket-sweep row — "The store looks
  cluttered, so sweep everything not on main" → "leftovers are history; a sweep is neither proof
  nor this branch's business — and the operand also matches an unmerged PR's changes".

## 7. Migration and versions

The rule is **normalise at every boundary, document one name**. Each surface below accepts the old
spelling and stores/compares the new one:

| Surface | Where | Why it matters |
|---|---|---|
| Tool parameter | `invocation-config.ts`'s `Type.Union` **keeps both literals**; the description documents `workspace` only | dropping the literal is a hard schema error for a caller that wrote `worktree` |
| Custom-agent frontmatter | `custom-agents.ts`'s `parseIsolation` accepts both | it accepts only `"worktree"` today, so a stricter rename would parse to `undefined` and run the agent **unisolated — silently** |
| Settings key | `workspaceIsolation` documented, `worktreeIsolation` still read | a `subagents.json` written before this change must keep working |
| Persisted schedule jobs | `ScheduleStore` JSON (`isolation` per job) survives `/resume` | a queued job written before the rename must still isolate |
| Workflow journals | keyed on the isolation value | per-run and short-lived; the CHANGELOG says the old key does not match rather than carrying a migration |
- **Persisted artefacts**: workflow journals key on the isolation value, so a journal written
  before this change will not match a resumed run keyed `"workspace"`. Journals are per-run and
  short-lived; the CHANGELOG says so rather than carrying a migration.
- **CHANGELOG** entries for both packages: pi-subagents is a **breaking-looking but compatible**
  rename (`isolation` value + settings key), pi-superpowers-plus records the `wt` retirement.
- **No version bump decision here** — the repo's release process is unchanged by this work.

## 8. Verification

1. `npm test` at the root: guard, manifest, deps-mirror, package gates, then every package's tests.
2. `biome check .`.
3. **Isolation end-to-end, on a real repo**: an agent spawned with `isolation: "workspace"` from a
   workspace with an uncommitted change (a) cannot see that change, (b) its own edit comes back as
   bookmark `pi-agent-<id>`, (c) `jj workspace list` no longer names the temp workspace, (d) the
   temp directory is gone, (e) no temp-worktree registration survives in `.git/worktrees`.
4. **The hazard test**: an agent that writes a file and exits without running any jj command —
   teardown must still capture it (§2 probe 3), and the bookmark must contain it.
5. **Rename compatibility**: a call with `isolation: "worktree"` and a `subagents.json` carrying
   `worktreeIsolation: false` both behave as documented.
6. **The guard bites**: reintroducing `git worktree add` into `pi-subagents/src`, and
   `spawn("git", …)` into `pi-beads/src`, both fail with the remedy text; `jj git push` and
   `jj -R "$WS" git fetch` pass.
7. **The cold-start re-check — blocking.** This branch does not finish until rex-config's dojjo cut
   has landed on rex-config's `main`. Then: `djo switch`/`djo list` on this repo behave as the
   skills now say, raw `jj workspace add` still works without `djo`, the finishing skill and
   `using-jj-workspaces` name commands that exist, and the `.config/wt.toml` dojjo reads is the one
   in this repo. Any prose written against the *spec* is corrected against what actually landed.

## 9. Calls made while designing (check these)

- **Base is `@-`** — the isolated agent does not see the parent's uncommitted change, matching what
  a git worktree gave. (Decided in conversation; verified by probe 1.)
- **Work is returned as a bookmark**, so it survives the workspace and the GC, and the caller's
  one-line bring-in is `jj rebase -r <bookmark> -d @`. (Probe 4.)
- **Snapshot-from-parent in teardown**, via `jj -R <path>`, because the child process is gone.
  (Probe 3.)
- **The guard moves to `scripts/ci/`** and joins the root `npm test` chain, rather than staying a
  package test that a repo-wide scan does not belong to.
- **`worktree` accepted, never documented** — compatibility for callers, not a promise.
- **`env.ts` keeps its filename**; only the field names and the prompt's words change.
- **CHANGELOG entries are excluded from the guard**, since a release note about removing git must
  be allowed to say git.
- **`.worktreeinclude` is left alone** — rex-config owns whether it survives; the re-check decides.
- **The work predicate spans `baseChange..@`**, and the bookmark names that chain's **root**, so a
  child that commits or stacks changes still comes back whole. (Builder check; rejected as `@`-only
  because that reports "nothing to keep" for a committed child, and rejected as tip-bookmark because
  `jj rebase -r <tip>` drops the earlier changes.)
- **`pruneWorkspaces` forgets only what it created**, and only once that agent's record has settled,
  plus registrations whose directory is gone — never by name pattern, which would reach into a
  concurrent session's live workspace, and never a live agent's workspace, whose teardown has not
  run yet. It snapshots before each forget.
- **The three `git`-shim tests are allowlisted, not deleted** — they are the runtime proof that
  nothing in a dependency reintroduces git.
- **The guard excludes itself by path**, since it contains the patterns it hunts.
- **`.config/wt.toml` survives as a filename**, converted to dojjo's `[hooks.post-start]` table —
  rex-config's cut keeps the name deliberately.
- **Old spellings normalise rather than break**, including `parseIsolation`, which would otherwise
  turn an `isolation: worktree` agent into a silently unisolated one.

## 10. What is left to the builder

- Naming of the temp workspace (`pi-agent-<id>-<suffix>`) and the bookmark collision suffix, which
  follows today's `-<timestamp>` precedent.
- Whether `pruneWorkspaces` also deletes directories at session end, or only forgets registrations
  (the ownership rule itself is fixed by §3.4).
- How much of §3's teardown becomes a helper with its own tests versus staying inline in
  `cleanupWorkspace`.
- The exact wording of the `<workspace_isolation>` prompt block.
- Whether `pi-rex-gfu`'s eventual `djo` path needs a setting, a probe, or detection only.
- The finishing skill's final pre-push/cleanup wording once rex-config's commands are on disk.
