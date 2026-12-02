# VCS-agnostic pi-rex — design

Date: 2026-12-02
Molecule: `pi-rex-mol-ls6` (superpowers-workflow)
Beads: `pi-rex-0qhx` (this epic, settled with the human on 2026-12-01), `rex-config-826` (the
twin epic in `~/Projects/_ai/rex-config/main`, read for the cross-repo contract)
Inputs: the two beads above; the checkout at `feat-0qhx` on 2026-12-02 (no `packages/pi-vcs`,
`packages/pi-subagents/src/worktree.ts` = 205 lines, `using-git-worktrees` present,
`.config/wt.toml` + `.worktreeinclude` present, no `no-git` guard test, 113 raw `git` mentions
across `packages/` and `scripts/`); probes run on **jj 0.47.1** and git 2.x, recorded in the bead
and reproduced in the twin epic's scratch wrappers.

## Intent

A developer who works in jj uses pi-rex exactly as a git developer does: the same skills, the same
agent prompts, the same results. Nothing is configured, no README step is performed, and no agent
ever reads "if git do X, if jj do Y". This is a feature, not a repair — the human's words: *"I want
my whole setup to work the same way regardless of whether the developer prefers git or jj."* Today
they use git only because the harness expects it; they will switch to jj once the whole harness,
rex-config included, supports it.

So the deliverable is not a jj conversion. It is one code path whose VCS is *discovered* from the
checkout.

## Why this shape, and not the earlier ones

Two jj attempts were built and reverted: a full jj-only conversion (`49da486`, `48581bf`,
`b027edc`, reverted by `b2044b1 9eec9c8 7ba07ea 79b8f04 0f71c34`; rationale in closed epic
`pi-rex-40k0`), and rex-config's dojjo era. Both wrote a second set of instructions. This design
leans on a measured fact instead:

> In a colocated jj repo every checkout is also a git checkout, so the git plumbing is the
> intersection of the two VCSs.

| probe | colocated jj workspace | git worktree | plain git |
|---|---|---|---|
| `jj workspace add <dir>` | creates `.jj` **and** a real git worktree (`.git` → `<primary>/.git/worktrees/<name>`) | n/a | n/a |
| `git rev-parse --show-toplevel` | workspace root | worktree root | root |
| `git rev-parse --git-common-dir` | primary `.git` | primary `.git` | `.git` |
| `git status --porcelain` | the `@` diff | the index diff | the index diff |
| `git log/diff A..B` on jj commits | works (shared object store) | works | works |
| `git commit` | works; jj imports it | works | works |
| `bd where` | same DB as primary | same DB | own DB |
| `git checkout -b foo` | works; jj imports `foo` as a bookmark | works | works |

Where the intersection fails, and what this design does about it:

| divergence | measured behaviour | consequence |
|---|---|---|
| `git rev-parse HEAD` | returns `@-` in a colocated jj checkout, always | recording BASE as HEAD silently drops the working-copy commit → BASE comes from `vcs.head` |
| `git worktree add --detach <dir> HEAD` inside a jj repo | succeeds, produces a checkout with **no `.jj`**, at `@-` | the isolated agent sits in a non-jj checkout and the developer's in-flight change is not in the copy → workspaces are created by the module, jj creates jj workspaces |
| landing / merging | git: checkout base + merge + push -u; jj: a **merge commit** (`jj new <base-head> <ref>`), then move the base's bookmarks onto it, then `jj new`; push with `jj git push -b` | no shared command sequence → the `land` verb owns the four outcomes |
| committing | raw `git commit` in a jj workspace leaves a duplicate change in the log | commits go through `vcs.commit` |

## Goals

1. `vcs.status` resolves `{vcs, root, base}` in one place, with no configuration, from a plain git
   repo, a linked git worktree, a git wrapper with a `main` worktree, a colocated jj workspace, a
   non-colocated jj checkout, and a jj wrapper.
2. Every write path that used to shell `git` now asks the module, and the module refuses to mutate
   git in a jj checkout.
3. A model-facing surface (skill text, agent template, prompt string, script) never names a VCS or
   asks an agent to choose one — enforced by CI, not by review.
4. A wave of subagents gets one isolated workspace per item in both VCSs, each gate runs in its own
   workspace, and teardown never destroys uncommitted work.
5. Finishing a development branch names outcomes, not commands.

## Non-goals

- A jj-only mode, a `--vcs` flag, or a second instruction set for jj.
- Keying anything on jj change ids. After `vcs.commit`, `git rev-parse HEAD` names the task commit
  in both VCSs, so git ranges stay correct and unchanged.
- Making rex-config depend on pi-rex, or the reverse. rex-config answers VCS questions
  independently; the only shared thing is the contract artifact (§ Shared contract).
- Publishing pi-vcs to npm, or any new CLI surface for non-TS callers. pi-vcs is used by pi and by
  nothing else; rex-config's Lua does its own detection.

## Anti-goals (a failure even if it works)

- **A silent degraded mode.** An old jj, or a colocation that fails, is a loud error naming the
  remedy — never "carry on as if git".
- **A config knob.** No `.pi` setting, no env var, no README step whose absence breaks a jj user.
- **No setup a repo has to declare.** Dependencies in a fresh workspace come from the lockfiles
  already in it, never from a hook file or a task runner the repo must adopt (§ Provisioning).
- **"Works in jj" that quietly rewrote the developer's history.** `jj git colocation enable` is
  verified non-destructive (history identical, dirty `@` intact); nothing else converts anything.

## Constraints

- **jj ≥ 0.47** — the version with `jj git colocation` and colocate-by-default.
- **Start from a commit, never a dirty tree — and refuse, do not warn.** `jj workspace add`
  branches off the primary's `@-`; `git worktree add HEAD` branches off HEAD. Both silently drop
  uncommitted work, so any caller that creates a workspace (an automatic subagent spawn, the
  isolation skill, a wave item) is refused when `changed()` is non-empty, unless it passes an
  explicit revision. Ignored files never count, so the rule is identical in both VCSs.

  The remedy is one command, and the error names it (`vcs.commit`, or pass a revision), because a
  jj checkout has a non-empty `@` most of the time — that is jj's model, not a dirty developer —
  so this refusal fires far more often in jj than in git. It is deliberate: refusal costs one
  command, and the alternative is an agent editing a workspace that quietly lacks the work it was
  asked to continue from.
- **Commit through the module.** After `jj commit -m`, `git rev-parse HEAD` in that workspace equals
  the task commit and `git status` is clean (verified). That single fact keeps `review-package`,
  `sdd-workspace`, `git log A..B` and `git diff A..B` unchanged.
- **Reads must not write.** `git status` refreshes `.git/index` by default; every read passes
  `--no-optional-locks`.
- **pi-rex is now a public repo** (`johnstegeman/pi-rex`, verified public on 2026-12-02), which is
  what makes § Shared contract fetchable by rex-config without a token.

## Detection

Two probes, no config read, no prose parsing:

- `jj workspace root` — exits 1 outside a jj repo.
- `git rev-parse --show-toplevel` — exits non-zero outside a git repo.

| jjRoot | gitRoot | state | what the module does |
|---|---|---|---|
| — | yes | `git` | git backend; nothing to fix |
| yes | yes | `jj` (colocated) | jj for creation/commit/land; git for reads |
| yes | — | `jj` (non-colocated) | run `jj git colocation enable` once with a one-line notice, then re-probe |

`jj git colocation enable` is idempotent ("Workspace is already colocated with Git." on a second
run) and verified non-destructive on a repo with commits **and** a dirty `@`.
`jj git init --colocate` in an existing repo fails ("The target repo already exists") — which is
why the `colocation` subcommand is the one used.

**The two roots must be the same directory.** Both probes walk upward, so a `.jj` in a parent
directory (a stray one, or a repo someone converted higher up the tree) answers for a checkout
that is really git. Found in implementation: `/Users/jstegeman/Projects/_ai/.jj` exists, and
`jj workspace root` answers for this very repo's worktree. So the probes alone are not enough:
- **Roots equal** — the table above applies unchanged. This is every legitimate shape: a colocated
  repo has `jjRoot == gitRoot`, and a jj workspace's own root carries both `.jj` and `.git`.
- **One root contains the other** — **the deeper root is the checkout**, and the mismatch is an
  anomaly carried as a notice. A git checkout nested inside a jj-covered tree is used as **git**,
  never as jj: writing through the parent's jj would mutate a repo the user is not standing in. The
  notice names the parent and the decision (`a parent jj repo at <path> covers this checkout; using
  git for <root>`). The mirror image — jj deeper than git — is used as **jj**, with the notice
  `the git repo at <path> above this checkout; using jj for <root>`: that git repo is not
  necessarily unrelated (for a linked jj workspace whose primary is colocated, git answers with the
  primary's root, which is the same jj repo), so the notice says where it is, not what it is. No
  conversion runs in either direction.
- **Neither root contains the other** — both probes answered for the same directory, so one of them
  is talking about a different repository (a symlink, a bind mount, a `cwd` that no longer exists).
  Detection throws a `VcsError` naming both roots and the directory: there is nothing to choose
  between them, and guessing would point every later verb at the wrong repository.

**Before any conversion**, three things must hold, or `jj git colocation enable` would mutate a
repo the caller is not standing in — the failure mode the stray parent `.jj` above produces:
- git must not report `rev-parse --is-bare-repository` = `true` for the directory: a bare
  repository has no work tree, which is why `--show-toplevel` failed — the enclosing jj repo is not
  the caller's checkout (this repo's own main worktree is exactly this shape);
- no directory between the jj root and the directory may hold a `.git`: the checkout below belongs
  to that git repository, and git's failure to answer is its own problem;
- otherwise the jj repo owns the directory, and the conversion runs once, with a notice.
All three refusals are loud `VcsError`s, all before anything mutates.

Workspace creation does not depend on the user's `git.colocate` setting: `jj workspace add
--colocate` forces a git worktree and was verified to produce a git-visible workspace even when the
*primary* is non-colocated.

## The mutation invariant

**In a jj checkout, only jj may mutate VCS state** — commits, refs/bookmarks, the index, workspace
registrations. Git gets read verbs only. A plain-git checkout is unchanged: git does everything.

"VCS state" only: writing project files, `.superpowers/` scratch dirs and `.gitignore` is ordinary
filesystem work in both.

Enforced in two layers, so a future edit cannot quietly reintroduce the problem:

1. **In the module.** Every mutating git subcommand is gated on `state === "git"`; called from a jj
   checkout it throws an error naming the intended verb.
2. **In CI.** A guard test outside `packages/pi-vcs` fails on, with file, line and the verb to use
   instead:
   - **any mutating git subcommand** — `add`, `commit`, `branch`, the mutating `worktree` forms,
     `checkout`, `merge`, `push`, `reset`, `stash`, `apply`, `init`, `ls-files`;
   - **any `jj` subcommand at all**.

   Read-only git (`log`, `diff`, `show`, `rev-parse`, `for-each-ref`, `cat-file`, `merge-base`,
   `check-ref-format`, `status --no-optional-locks`) stays allowed in scripts: the bead keeps the
   SDD ranges as git, and a colocated jj repo answers those correctly. A second, narrower lint
   covers prose rather than commands — it fails on the phrases that make git the frame for an
   agent: "use git worktree", "Git repository: yes", a "Branch:" stamp with no value, and
   `git merge <x>` offered to a human as the next step. Prose is the half a subcommand list
   cannot see.

**Scan set.** The guard reads skills, agent templates, model-facing prose in `packages/*/src`
(prompt strings, tool descriptions), and non-test scripts. It does **not** read test files or
fixtures: `packages/pi-subagents/test` builds real git repos on purpose (about 100 `git` mentions),
and a guard that forbade that would rewrite the fixtures rather than the product.

## `packages/pi-vcs`

One importable module (dependency-injected `exec`, so unit tests need no VCS) plus one extension
registering a codemode tool, following pi-beads' shape: `main`/`exports` = `./src/index.ts`,
`pi.extensions` in the package manifest, registered in root `package.json` `pi.extensions`, added to
`EXPECTED_PACKAGES` in `scripts/ci/packages.mjs` and the pinned array in
`scripts/ci/manifest.test.mjs`, and mirrored in the root dependency list per
`scripts/ci/check-deps-mirror.mjs`.

| verb | plain git | jj | consumers |
|---|---|---|---|
| `status` → `{vcs, root, base, dirty, worktree, branch?, notices}` | `rev-parse --show-toplevel` + `--no-optional-locks worktree list --porcelain` (base), `--no-optional-locks status --porcelain` (dirty), `symbolic-ref --short HEAD` (branch) | `jj workspace root` + `jj workspace list` (base, workspace name) + `jj diff --from @- --to @ --name-only` (dirty) + `jj log -r @ -T bookmarks` (branch) | isolation skill Step 0, widget, pi-beads key, subagent env, guard test fixtures |
| `workspace.new(dir, from?)` | `git worktree add --detach <dir> <from\|HEAD>` | `jj workspace add --colocate --name <n> [-r <from>] <dir>` | isolation skill, pi-subagents `worktree.ts` |
| `workspace.rm(dir)` | `git worktree remove --force` + `prune` | `jj workspace forget <name>` **then** `rm -rf <dir>` | same |
| `changed(where)` | `status --porcelain --no-optional-locks` | `jj diff --from @- --to @ --name-only` | teardown lost-work guard, dirty-start check |
| `commit(message, where)` | `add -A` + `commit --no-verify` | `jj commit -m` | implementer prompts, wave-parallel |
| `head(where)` → `{vcs, id, changeId?}` | `rev-parse HEAD` | `jj log -r @- -T commit_id` + change id | SDD ledger / BASE |
| `mergeBase(where)` → revision | `merge-base <base-rev> HEAD` (`origin/main`, else `main`) | `jj log -r 'heads(::@- & bookmarks("main") | trunk())'` — one revision, resolved by the module | review path ranges, `land`'s merge target, wave N+1 base |
| `land(outcome, …)` | merge / push+PR / squash recipes | merge commit (`jj new <destination> <ref>`) + bookmark advance + settle / `jj git push -b` / squash | finishing skill |

> **Amended (2026-12-02, after measuring on jj 0.47.1).** jj's `land` recipe is a **merge commit**,
> not a rebase and not a squash: `jj new <the commit the base checkout is on> <ref>`, then
> `jj bookmark set <the base's bookmarks> -r @`, then `jj new` to leave the checkout empty above the
> landed work. A rebase rewrites the folded item's commit — so the id its implementer reported goes
> stale — and leaves the item's bookmark on the head the base then names, so the next fold cannot
> tell the base's names from the item's. The measurement and every guard it needs (which commit the
> checkout is on, an empty-vs-uncommitted `@`, a merge that records a conflict) live in
> `packages/pi-vcs/src/land.ts`'s header, `foldBase` and `assertFoldClean`. The `land` verb is still
> the only place a jj developer's landing sequence is spelled: the `describeClosure` note in
> pi-subagents points at it (`vcs land merge` with the reported ref) and its manual fallback spells
> the same merge.

`land`'s four outcomes, each with a git recipe and a jj recipe: **merge locally**, **push + PR**
(all commits, and squashed), **keep the workspace**, **discard with confirmation**.

`workspace.rm` refuses on a dirty workspace. `git worktree remove` does that for free; `jj workspace
forget` does not (verified: it unregisters the git worktree and leaves the directory), so the guard
is the module's job.

### `status` returns `{vcs, root, base}` — the shared contract

`base` is a **directory**, not a revision: `base = <root>/main` when that workspace exists, else
`<root>`. This is rex-config's convention and this epic adopts it verbatim.

It is not enough on its own, and the doc says so here rather than leaving it to be discovered: this
repo's own checkouts are **linked worktrees** (`feat-0qhx`), where `main` is a sibling directory and
`<root>/main` never exists — so the rule alone would name the feature checkout as its own base.
Resolution order is therefore: **the main worktree of the common git dir** (`git worktree list
--porcelain`, the entry flagged main/bare) → `<root>/main` (rex-config's wrapper layout) → `<root>`.
rex-config's rule is the wrapper case of this one, so the two never disagree on the shapes either
repo tests.

`status` also carries `notices: string[]`, straight from detection and usually empty: a parent
`.jj` that covers the checkout, or the one-line colocation notice a conversion just produced. It is
the only signal of either shape, so it travels with the fields rather than behind a second call.
It is **not** one of the contract fields shared with rex-config (those are `vcs`, `root`, `base`,
and the consumers of `dirty`, `worktree`); it is additive and may be empty.

A **revision** for a range never comes from `base`. `mergeBase(where)` resolves it (git:
`merge-base <base-rev> HEAD`; jj: the module's own revset), and that is what the review path and
`land` consume. Conflating the two was the builder check's first question, and the answer is two
fields, not one.

The same rules rex-config states and this module must match:

- the three-state probe, and the one-line notice on colocation;
- `base` as above;
- a branch/bookmark name is sanitized to a directory name the same way (`feat/x` → `feat-x`);
- `git check-ref-format --branch` remains the name validator in both VCSs (verified: it works in a
  colocated jj checkout, and is stricter than jj's own bookmark parser);
- the jj floor of 0.47.

### `packages/pi-vcs/fixtures/` — the shared artifact

One file of directory shapes (git wrapper with `main`, plain git repo, linked git worktree,
colocated jj wrapper, jj workspace, non-colocated jj checkout), each a **recipe** (the commands that
build it in a temp dir) plus the expected `{vcs, root, base}` expressed relative to the probe
directory, and a short prose contract beside it. Only a recipe can be shared: the trees themselves
are built by running git and jj.

rex-config fetches this at a **pinned commit with a sha256 check**. A pin is deliberate: it keeps
the repos independent (a pi-rex commit cannot redden rex-config's suite), and the check catches a
divergent copy the moment either side bumps.

## How pi-subagents reaches pi-vcs

There are no npm workspaces in this repo and no cross-package import anywhere today, while
`packages/pi-subagents` has `rootDir: "src"`, a `dist` build and its own gate — so a bare relative
import would fail its typecheck and reshape its published `dist`.

**Decision:** `packages/pi-subagents` declares `"pi-vcs": "file:../pi-vcs"` in `dependencies` and
imports `pi-vcs` by name; the root `package.json` mirrors the same `file:` entry, which is what
`scripts/ci/check-deps-mirror.mjs` requires. If the mirror gate rejects a `file:` range, the fallback
is a relative import plus `"include": ["src/**/*.ts", "../pi-vcs/src/**/*.ts"]` and a `rootDir` of
`"."` in pi-subagents' tsconfig — a build-layout change, which is why it is second.

## The model-facing surface

The codemode tool exposes `detect`, `status`, `changed`, `head`, `mergeBase`, `workspace.new`,
`workspace.rm`, `commit` — and `land`. Landing rewrites history or pushes it, so `land` is the one
verb that carries a gate of its own: it requires an `outcome` the human chose in the finishing flow
and `confirm: true`, and refuses without them. The skill prints the four outcomes, the human picks
one, and only then does anything call `land`. An agent cannot pick an outcome on its own, because
`outcome` is not a value it invents — it is the answer it was just given.

## Provisioning a fresh workspace

worktrunk ran a repo's setup hooks on create. That hook file (`.config/wt.toml`) is being deleted,
and what replaces it must not be a new file every repo has to write. Two policies were on the
table; one is rejected:

- **Rejected — "gates go through `mise run`, mise installs".** It makes a mise task a prerequisite
  for a hook file's deletion, which is the same prerequisite wearing a new name; this repo's own
  `mise.toml` declares only `[tools]` and has no `[tasks]`, so today the policy has nothing to run,
  and `mise` is not even on the PATH here.
- **Chosen — derive dependencies from the lockfiles already present.** When `workspace.new`
  creates a checkout, pi-vcs provisions it: for every directory in the new workspace holding a
  `package.json` **and** a lockfile, run the matching frozen install (`npm ci`,
  `pnpm install --frozen-lockfile`, `yarn install --immutable`, `bun install --frozen-lockfile`),
  plus `uv sync` where a `uv.lock` exists. The presence of a lockfile is the entire configuration;
  a workspace whose files match no known lockfile is created with no installs and **says so** in
  the creation result rather than failing silently.

This is the moment worktrunk's post-start hooks fired, so a repo keeps the behaviour it had and
loses only the file it had to write. It runs at creation, not at first gate, so a gate never
fails for a reason that has nothing to do with the change under test. Installs touch `node_modules`
and `.venv`, which are ignored, so provisioning leaves `changed()` empty — if it ever does not, the
workspace reads as dirty and the teardown guard refuses, which is the loud answer we want.

It is not VCS work; it is workspace lifecycle, and it lives in pi-vcs only because pi-vcs is the
module both `pi-subagents` and the wave runner can reach.
`workspace.new(dir, from, { provision: false })` skips it.

## Change map

| surface | today | after |
|---|---|---|
| `packages/pi-subagents/src/worktree.ts` (205 lines) | every operation is `git` | delegates to pi-vcs; the workspace identity replaces `Info.branch`; teardown guarded by `changed` |
| `pi-subagents/src/agent-manager.ts` (3 sites + error text), `prompts.ts`, `invocation-config.ts`, `types.ts`, `index.ts` (3 strings), `workflow/tool-description.ts` | "git worktree" in model-facing prose | "isolated workspace copy"; no VCS named |
| `pi-subagents/src/env.ts`, `prompts.ts:66` | every subagent prompt stamped "Git repository: yes / Branch: `<branch>`" — an empty branch in a colocated jj checkout | `detectEnv` moves onto `vcs.status`: git reports the branch, jj reports the workspace and bookmark |
| `pi-subagents/src/agent-manager.ts:1187` | result string "Changes saved to branch `X`. Merge with: `git merge X`" | derived from the module: git names the branch and the merge command, jj names the workspace/bookmark and the rebase step |
| `skills/using-git-worktrees/` (9 + 3 refs) | GIT_DIR/GIT_COMMON detect, `git worktree add -b`, detached-HEAD reporting | renamed **`using-isolated-workspaces`**: Step 0 = `vcs.status`, Step 1 = `vcs.workspace.new`, branch-state reporting dropped |
| `skills/finishing-a-development-branch/SKILL.md` (16) + refs | checkout/merge/push/reset/worktree remove | outcomes only; each executed by `vcs.land` |
| `skills/requesting-code-review/code-reviewer.md:42` (and `re-review-prompt.md`) | reviewer runs `git worktree add /tmp/review-[SHA] [SHA]`, range from `git merge-base origin/main HEAD` | no worktree in the review path (the review package is already mandatory); the range ends at `vcs.head` and starts at `vcs.mergeBase`; the range diff itself stays git |
| SDD `scripts/review-package` (4), `sdd-workspace` (2) | `git rev-parse` + ranges | **no change** once commits go through `vcs.commit` |
| SDD `scripts/wave-parallel.js` (3) | N implementers commit to one shared branch, `$(git rev-parse HEAD)` | one workspace per item, item base from `vcs.head`, per-item gate prefixed `cd '<ws>' && ` (a child's gate otherwise runs in the controller's cwd) |
| `writing-plans/reference/task-template.md` (2), `verification-before-completion` (1) | `git add`/`git commit` steps | `vcs.commit` |
| `extensions/beads-molecule-widget.ts`, `pi-beads/src/index.ts:281`, `extensions/formula-seed.ts` | `git rev-parse` probes | rewire to `vcs.status` so a non-colocated repo works too |
| `agent-templates/explore.md`, `default-agents.ts:54` | "use git status/log/diff" | "inspect history with the vcs tool" |
| `.config/wt.toml`, `.worktreeinclude` | worktrunk-only (copy-ignored, `.env*`) | deleted; dependencies come from the lockfiles already in the workspace (§ Provisioning) |
| new `scripts/ci/` guard test | none | fail on a mutating `git` subcommand or any `jj` subcommand outside `packages/pi-vcs` (read-only git allowed), plus a prose lint; report file, line, verb |
| `.github/workflows/ci.yml` | no jj | install a pinned jj so the pi-vcs e2e runs rather than skips |

## Traps (measured, do not re-derive)

- `git commit -- <paths>` (the obvious "commit only my files" hardening) fails on untracked files:
  `fatal: pathspec 'd.txt' did not match any file(s) known to git`. There is no portable "commit
  exactly these files" — one workspace per item is the answer.
- `git worktree remove --force` on a jj workspace leaves a stale `jj workspace list` entry;
  `jj workspace forget` leaves the directory. Teardown is both, in that order, after the dirty check.
- `jj workspace add` from a **linked git worktree of a jj store** must never happen (two repos over
  one store): that is a checkout with no `.jj` of its own whose git dir leads into a store that has
  one. A checkout that *is* a jj workspace (its `.jj/repo` points at the shared store) is the
  opposite case and must be allowed — real jj adds a workspace from another workspace of the same
  repo, and `pi-subagents` creates from whatever cwd a session or subagent stands in. The module
  creates jj workspaces only from a jj checkout, and git worktrees only from a git checkout.
- A fresh workspace has no `node_modules`, and an implementer's gate fails there. The fix is not a
  repo-owned hook: `workspace.new` provisions from the lockfiles the workspace already has
  (§ Provisioning), which is what lets `.config/wt.toml` go with nothing replacing it.

## Prior art in this repo's history

Reverted jj-only conversion: `49da486` (`2026-11-04-pi-superpowers-plus-jj-design.md`, the full
git→jj mapping table), `48581bf` (`2026-11-05-jj-finishing-doctrine-design.md`), `b027edc`
(isolation in workspaces + `scripts/ci/no-git.test.mjs`, 701 lines). Reverted by
`b2044b1 9eec9c8 7ba07ea 79b8f04 0f71c34`.

Reuse: the mapping table, the wave-per-item analysis (including the gate-cwd bug), the
"prove before delete" instinct, and the guard-test shape. Do **not** revive: jj-only prose,
change-id-keyed ranges, or per-VCS shell-outs scattered across three scripts.

## Decisions made for the builder

These are calls, not agreements — check them while reading:

1. **Contract artifact lives in `packages/pi-vcs/fixtures/`**, fetched by rex-config at a pinned
   commit with a sha256 check, rather than in a third repo or an npm package. pi-rex being public is
   what makes it work; nothing is published.
2. **`status` carries `base`**, adopting rex-config's `<root>/main`-else-`<root>` convention instead
   of the bead's bare `root`.
3. **Provisioning is derived from lockfiles, at creation** — not from `mise run`, not from a hook
   file. The rejected alternative made a mise task the price of deleting a hook file, and this
   repo's own `mise.toml` declares no tasks at all. `rex-config-826` states the opposite policy for
   its own flow ("gates go through `mise run`"); rex-config runs no gates, so nothing breaks, but
   that epic's text carries the same stale premise and will want the correction.
4. **Fixtures are recipes, not trees**, because the shapes only exist after git and jj build them.
5. **The guard's fail set is split by intent**, resolving the bead's "fails on any `git`
   subcommand" (which would fail the SDD ranges the bead keeps as git): mutating git and any `jj`
   outside pi-vcs fail; read-only git is allowed; prose is caught by a second, phrase-level lint.
6. **`base` is a directory, a range's revision is `mergeBase`'s job** — two fields, because a
   range needs a revision and `land` needs a directory. Base resolution order is main worktree
   → `<root>/main` → `<root>`, which makes rex-config's rule the wrapper case of the same rule.
7. **pi-subagents takes a `file:../pi-vcs` dependency**, mirrored at root, rather than a relative
   import — the repo has no workspaces and pi-subagents builds to `dist`.
8. **`land` is gated, not hidden.** It is in the tool, because nothing else can execute it, and it
   requires the human's chosen `outcome` plus `confirm: true`. Hiding it would have left the
   finishing flow either printing VCS commands to a human — the thing this epic removes — or unable
   to land at all.
9. **The guard does not scan tests or fixtures** — `pi-subagents/test` builds real git repos on
   purpose, and rewriting those fixtures is not what this epic is for.
10. **`status` growing more fields is expected** (`dirty`, `worktree`, and later `notices`), and the
    five contract fields shared with rex-config are `vcs`, `root`, `base`, and those two. `notices`
    is ours alone: additive, usually empty, and never a substitute for a contract field.

## What is left to the builder

- The exact argv and error text of `land`'s four outcomes in each VCS.
- Verb signatures and the `status` field set beyond the five contract fields.
- How the guard test's allowlist is expressed (a path allowlist, a per-line pragma, or both).
- Where the jj e2e tests live and how they skip — with the rule that a skip must be visible, not
  silent.

## Acceptance

- With no configuration anywhere, a git checkout, a linked git worktree, a colocated jj workspace
  and a non-colocated jj checkout all reach the same state: `vcs.status` resolves a root and a base,
  and a workspace created by the flow is visible to git.
- In a jj checkout no git command that writes VCS state is ever executed: the module gates every
  mutating git call on a plain-git checkout and throws naming the verb otherwise, and the guard test
  fails on a mutating git invocation outside pi-vcs.
- Read-only git is genuinely read-only: probes pass `--no-optional-locks`, and no review path ever
  creates a worktree.
- A non-colocated jj repo is converted once by `jj git colocation enable` with a one-line notice,
  a second run is a no-op, and history plus a dirty working copy survive.
- pi-subagents isolation works in a colocated jj repo without leaving a non-jj checkout; teardown
  never destroys uncommitted work in either VCS; the merge/next-step line in the result is derived
  from the module.
- Subagent prompts describe the checkout from `vcs.status` and never assert "Git repository: yes"
  with an empty branch.
- Any workspace creation — automatic subagent spawn, the isolation skill, a wave item — refuses
  when `changed()` is non-empty, and the error names `vcs.commit` or an explicit revision.
- A fresh workspace has its dependencies provisioned from the lockfiles it contains, with no file
  the repo must add and no task runner it must adopt; a workspace with no known lockfile is
  created with no installs and says so.
- `review-package`, `sdd-workspace` and the fix-loop ranges need no VCS branching: after
  `vcs.commit`, `git rev-parse HEAD` names the task commit in both.
- No skill, agent template, prompt string or script tells an agent to choose a VCS: the guard test
  fails on any mutating `git` subcommand and on any `jj` subcommand outside pi-vcs, and its prose
  lint fails on the phrases that make git the frame, with file, line and verb.
- wave-parallel runs one workspace per item in both VCSs, each gate runs in that item's workspace,
  and wave N+1 bases on wave N's accumulated tip.
- The finishing skill names outcomes only; `vcs.land` implements merge-locally, push+PR (all
  commits and squashed), keep, and discard-with-confirmation, with jj doing the mutating on a jj
  checkout.
- The repo contains no VCS-specific automation: `.config/wt.toml` and `.worktreeinclude` are gone,
  no hook is a prerequisite, and no script names a branch/bookmark.
- CI runs the pi-vcs suite with jj installed (pinned), so nothing silently skips; root `npm test`
  and every package gate stay green.

## Work breakdown

One plan carries all eight, in this order. Each is a plan task, not a separate epic.

1. `packages/pi-vcs`: detection (+ self-colocation), `status`/`changed`/`head`, the fixtures
   artifact and its prose contract, fake-exec unit tests, real-jj e2e, registry edits.
2. `workspace.new`/`workspace.rm` with the dirty refusal and lockfile provisioning;
   `pi-subagents/src/worktree.ts` delegates; model-facing prose de-gitted.
3. `commit` verb + SDD implementer prompts; verify `review-package`/fix-loop unchanged.
4. `using-git-worktrees` → `using-isolated-workspaces`, its refs, README and cross-skill "Related
   skills" lines.
5. `wave-parallel`: one workspace per item, wave base threading, gate cwd prefix.
6. `land` verb + `finishing-a-development-branch` rewritten to outcomes; delete `.config/wt.toml`
   and `.worktreeinclude`.
7. VCS-neutrality guard test + CI (pinned jj install so the e2e is not skipped).
8. Docs: one short VCS section in README (detection is automatic; what each VCS gives you) and the
   remaining registry/dep-mirror edits.
