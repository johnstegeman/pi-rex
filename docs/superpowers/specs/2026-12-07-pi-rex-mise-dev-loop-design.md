# pi-rex: a mise-owned dev loop

**Status:** design approved in conversation; this document awaiting review
**Date:** 2026-12-07
**Scope:** tooling and documentation. No extension behaviour changes.

## Intent

A new developer clones pi-rex, installs **one thing** (mise), runs the setup task, and is
productive: the suites run, and every command any document prints is a mise task that
exists. No second install, no node version that only their machine remembers, and no
instruction that has quietly gone out of date.

This is routine tooling hygiene, not a repair. The direction is already settled in two
sibling repositories, and the goal here is the same shape:

- `ci-platform` — `0b9e549` (mise + uv + fnox), `0968d5d` ("one mise gate, ruff, doctor, CI
  and a toolchain lock"), `ded0d9c`, `de3be28`.
- `pmm-iris` — `6972868d` ("mise + fnox dev loop: tools, tasks and secrets owned by the
  repo"), `f698f314` (type-aware lint and three new gates).

Both converged on: `mise.toml` as the only statement of the toolchain, one task per gate
and per dev action, a single umbrella gate, a committed tool lock, CI that runs the same
tasks a developer runs, a `doctor` task, and **a test that pins the loop** so it cannot
erode. This document ports that shape to pi-rex.

## What pi-rex looks like today

Measured, not remembered:

| Fact | Where |
|---|---|
| The toolchain is two lines — `[tools] node = "22"`. No tasks, no deps provider, no lock. | `mise.toml` |
| jj is hand-installed twice by CI (curl + sha256, `0.47.1`) and pinned nowhere for a laptop | `ci.yml` jobs `vcs-neutrality`, `package-gates` |
| actionlint is downloaded by a dedicated CI job | `ci.yml` job `workflow-lint` |
| node comes from mise on a laptop and `actions/setup-node@v4` in CI — two sources | `ci.yml` (five jobs) |
| Five dependency trees, five `packages/*/package-lock.json`, no root lockfile — and `.gitignore` ignores `package-lock.json`, re-including only the per-package ones | `packages/*`, `.gitignore` |
| Nothing in `mise.toml` knows a dependency tree exists | `mise.toml` |
| The gate is a `package.json` string that CI re-derives across seven jobs, so `manifest.test.mjs` and `no-vcs-writes.test.mjs` each run twice | `package.json` `scripts.test`; `ci.yml` |
| No `AGENTS.md`, no `doctor`, no task table, no test pinning the loop | repo root |

Which suites need real tooling, precisely:

- `scripts/ci/no-vcs-writes.test.mjs` regenerates the guard's jj verb list from `jj help`,
  and skips visibly when jj is absent. It is a repo guard, so it runs in the gate; the jj
  pin turns that skip from routine into unreachable.
- `bd` is needed to *work in this repo* (`.beads/` is the workflow's persistence layer).
  The suites fake it (`packages/pi-beads/test/helpers/fake-bd.mjs`).
- **The `pi` binary is needed by no suite.** `test/rex-launcher.test.ts` spawns nothing —
  it asserts argv against `PI_BINARY = "/fake/bin/pi"` — and the `test/e2e/*` suites drive
  faux models in-process (`apiKey: "faux"`), with a live variant behind an opt-in
  `PI_E2E_LIVE=1` env var.

So the gate depends on node, jj and actionlint — all pinned — and on neither `pi` nor `bd`.

## Goals

1. `mise install && mise run setup` on a clean machine is enough to run the suites.
2. `mise run check` is the one gate a developer runs before handing off a change.
3. Every tool the repo's own committed scripts execute is pinned in `mise.toml`, with exact
   versions in a committed `mise.lock`.
4. One dependency tree, installed from one lockfile, by mise.
5. Every documented command is a mise task that exists, and the loop is pinned by a test.
6. Documentation stops asserting things that are no longer true — including that
   `packages/pi-subagents` is somebody else's published package.

## Non-goals

- **Pinning `pi` and `bd`.** They are the developer's own mise tools
  (`mise use -g github:gastownhall/beads`), not the repo's. `doctor` names them and the
  one-line fix; nothing gates on them.
- **Secrets.** No `fnox`, no sealed profiles — nothing in this repo needs credentials.
- **Behaviour changes to extension code.** Source under `packages/*/src` and
  `packages/*/extensions/` is untouched except where a *metadata* change forces it (package
  name, dependency protocol). Test harness edits are in scope where hoisting forces them.
- **Rewriting history.** Dated documents in `docs/superpowers/specs/` describe the repo as
  it was and stay untouched.
- **Skill prose that is not about this repo.** `packages/pi-superpowers-plus/skills/**`
  ships generic examples to consumers; an `npm test` in `task-template.md` is an example of
  a verification command, not an instruction to run in pi-rex.
- Dependabot configuration, release policy, publishing (there is no publish).

## Anti-goals

- A gate that silently skips when a tool is missing. pi-rex's doctrine is that the stack is
  hard and a missing dependency fails loudly. The one sanctioned skip
  (`no-vcs-writes.test.mjs` without jj) survives and stops mattering once jj is pinned.
- CI and the laptop running different commands, or CI installing a tool the repo claims
  mise owns.
- A task that is a thin wrapper around a command nobody runs. The task surface is small on
  purpose: one gate, one guard bundle, one package-scoped escape hatch, and the few actions
  a document names.
- Documentation that is corrected once and rots again: the invariant test is what makes the
  correction durable.

## Constraints

- mise `2026.12.2` (what `ci-platform` pins, and what is on this machine). `[deps.*]` needs
  `[settings] experimental = true` and a `min_version` at least that new; `mise lock`
  resolves download URLs and checksums.
- The repo may be a jj *or* a git checkout, and `pi-vcs` remains the only code that writes
  VCS state (`scripts/ci/no-vcs-writes.mjs` is the rule). New tasks and docs must not teach
  a git or jj write.
- mise strips its own bin dir from a task's `PATH`; reaching mise from inside a task needs
  `PATH="${__MISE_ORIG_PATH:-$PATH}"` (see `ci-platform`'s `upgrade` and `docs:tasks`).
- Node stays `22` (major request; `engines.node` is `>=22.18.0`), exact patch in `mise.lock`.
- The repo is itself a pi package (`pi install git:github.com/johnstegeman/pi-rex`), so the
  root manifest stays installable by pi's `npm install --omit=dev` and nothing introduced
  here may depend on a dev-only resolution.

## The design

### 1. The tool boundary

| Bucket | Tools | Where it lives |
|---|---|---|
| **Repo pins** — the loop cannot run without them | `node` (runtime + npm), `jj` (0.47.1, the floor the guard's verb list was regenerated from), `actionlint` (1.7.12, what CI downloads today) | `[tools]`, versions in `mise.lock` |
| **Machine prerequisites** — the developer's own tools | `pi`, `bd` | `doctor` prints the `mise use -g` line; nothing gates on them |
| **Left alone** | `git` (host VCS), `npm` (bundled with the pinned node) | nowhere; never pinned as a tool |

### 2. `mise.toml`

```
min_version = "2026.12.2"

[tools]
node = "22"
jj = "0.47.1"
actionlint = "1.7.12"

[settings]
experimental = true          # required for [deps.npm]

[deps.npm]
auto = true
run = "npm ci --no-audit --no-fund"
sources = ["package.json", "package-lock.json", "packages/*/package.json"]
```

- `[deps.npm]` is the whole of "dependencies managed by mise": one tree from one lockfile,
  installed by mise before `mise run` and `mise exec` (`--no-deps` is the escape hatch).
  Verified against mise 2026.12.2 — `auto`, `run`, `sources` and `outputs` (`node_modules`)
  are real keys.
- Because the provider is `auto`, `check` does not install: a failed install fails
  `mise run` before the task starts, so "an install failure is never a skip" holds without
  an explicit `npm ci` anywhere.
- `[env]` carries plain configuration only — no model ids, no credentials. If nothing is
  needed it stays absent rather than empty.
- `mise.lock` is generated with `mise lock` and committed.

### 3. Tasks

| Task | Runs | Why it exists |
|---|---|---|
| `setup` | `run = "mise deps install"`, `depends_post = ["doctor"]` (the toolchain itself is `mise install`, which `mise run` performs on its own) | one-step onboarding |
| `check` | the whole gate, inlined one sequential script | what a developer runs before handing off |
| `guards` | `check-deps-mirror.test.mjs`, `check-deps-mirror.mjs`, `manifest.test.mjs`, `package-gate.test.mjs`, `no-vcs-writes.test.mjs`, `no-vcs-writes.mjs`, `actionlint` — one script, `set -e` | CI's fast job, and half of `check` |
| `test:package <name>` | `node scripts/ci/package-gate.mjs <name>` (mise forwards the extra arg) | one cell of the CI matrix |
| `test:packages` | `node scripts/ci/package-gate.mjs --all` | every workspace's gate, on a laptop |
| `gate:list` | `node scripts/ci/package-gate.mjs --list --json` | feeds the CI matrix |
| `pkg <name> <script> [args…]` | `npm --workspace <name> run <script>` | the one escape hatch for a package-scoped script (`bench`, `test:coverage`, `lint:fix`, a single test file) |
| `format` / `format:check` | biome, write / check | a fix path that is a task |
| `doctor` | `node scripts/ci/doctor.mjs` | one actionable line per problem |
| `bd:sync` | `bd dolt commit && bd dolt push` | the same command under git and jj; a task, not a hook (jj never runs git hooks) |
| `tasks:docs` | `mise generate task-docs --inject --output README.md` via `$__MISE_ORIG_PATH` | the README task table is generated, never hand-kept |

`check` is one script rather than `depends`, because a task cannot call `mise run` and the
output must read top to bottom with the first failure stopping the run:

```
set -e
node --test scripts/ci/check-deps-mirror.test.mjs
node scripts/ci/check-deps-mirror.mjs
node scripts/ci/manifest.test.mjs
node --test scripts/ci/package-gate.test.mjs
node --test scripts/ci/no-vcs-writes.test.mjs
node scripts/ci/no-vcs-writes.mjs
actionlint .github/workflows/*.yml
node scripts/ci/package-gate.mjs --all
```

Order is cheapest-and-most-fundamental first: guards, then the suites. The two fragments CI
runs in parallel (`guards`, `test:packages`) are inlined here for the same reason
`ci-platform` inlines its registry gate. `manifest.test.mjs` and `no-vcs-writes.test.mjs`
run **once** — today they appear in more than one CI job.

Per-package biome/tsc/vitest runs come from `package-gate.mjs`, which composes each
package's `typecheck` → `check`/`lint` → `test` and prints a summary table. It keeps that
role; it stops doing the installing (§4). The packages' own `scripts` therefore stay
npm-shaped — `selectGate` reads them — and `pkg` is how a document names one.

There is deliberately **no `test:e2e` task**: every suite is in the default run, and the
live-provider variant is an env var (`PI_E2E_LIVE=1 mise run pkg pi-subagents test`), not a
task. A task that only wraps that variable would be the wrapper this design forbids.

### 4. One dependency tree

- Root `package.json` gains `"workspaces": ["packages/*"]` and a committed root
  `package-lock.json`; the five `packages/*/package-lock.json` files are deleted.
- **`.gitignore` changes**: the `package-lock.json` line and its
  `!packages/*/package-lock.json` re-include are replaced by nothing (the root lock is
  tracked, and `node_modules/` is already ignored). Without this the "one committed
  lockfile" goal silently is not met.
- `packages/pi-subagents`' `"pi-vcs": "file:../pi-vcs"`, root's `"file:./packages/pi-vcs"`
  and root's mirrored runtime deps (`croner`, `nanoid`) stay declarative — the mirror gate
  (`check-deps-mirror.mjs`) keeps its meaning over one tree.
- **`scripts/ci/package-gate.mjs` stops installing.** `runGate()` currently runs
  `npm ci --no-audit --no-fund` in each package directory, which with one root lockfile is
  both wrong (there is no per-package lock) and wasted. It runs each package's gate with
  `cwd = packages/<name>` so npm resolves `.bin` from the hoisted root `node_modules`, and
  leaves the install to mise's provider.
- **Its self-test changes with it.** `package-gate.test.mjs` writes a minimal v3 lock into
  each fixture package and asserts *"a package with no lockfile fails rather than being
  skipped"*. With a root install that case no longer exercises an install, so the suite
  keeps proving what it is for — `selectGate` composition, `--list`/`--json`/`--all`,
  quarantine and rot warnings, an unreadable manifest failing rather than skipping — and the
  install-not-a-skip property moves to `dev-loop.test.mjs` (§7).
- **`check-deps-mirror.test.mjs` absorbs the pi-vcs probe.** Today a CI step installs the
  root's `file:` pi-vcs spec into a throwaway package to prove it resolves; with a workspace
  plus a root lock, `npm ci` proves installability, but the failure it caught — a spec
  pointing outside the repository — is still worth an assertion. It becomes a cheap check in
  the mirror test: the root's `pi-vcs` entry is a `file:` spec whose target is a directory
  inside the repo and a declared workspace member.
- **`packages/pi-vcs/src/provision.ts` gets simpler, not different.** It walks a copy for
  lockfiles and runs each one's frozen install; with a single root lockfile a provisioned
  copy runs one `npm ci` instead of up to five. `packages/pi-vcs/test/provision.test.mjs`
  fixtures are updated to the one-lock shape, and a case pins "one root lockfile, one
  install".
- If hoisting changes the `@earendil-works/pi-ai` duplication that
  `packages/pi-subagents/vitest.config.mts` compensates for (its comment explains the
  two-registries failure), the config is adjusted here rather than fought — that is a
  test-harness edit, not an extension behaviour change.

Rationale for collapsing rather than keeping five trees: only two packages have any
devDependencies (`pi-subagents`: biome, vitest, typescript, `@earendil-works/pi-*` 0.99.1;
`pi-superpowers-plus`: biome), and the other three lockfiles are empty. Five installs for
two dependency sets is overhead with no audience, and one lockfile is what lets
`[deps.npm]` be a single honest statement.

### 5. CI

`ci.yml` becomes `jdx/mise-action@v5` plus mise tasks. Deleted: `actions/setup-node` in five
places, both curl+sha256 jj blocks, the actionlint download job, the throwaway pi-vcs probe
step, and the `npm install --no-save semver --prefix /tmp/depsmirror` cache dance (semver
becomes a pinned devDependency of the root workspace, and the gate's `NODE_PATH` hack goes
with it).

| Job | Steps | Replaces |
|---|---|---|
| `gates-list` | `mise run gate:list` (unchanged output contract for `fromJSON`) | `gates-list` |
| `guards` | `mise run guards` | `manifest`, `deps-mirror`, `vcs-neutrality`, `gate-selftest`, `workflow-lint` |
| `package-gates` | matrix over `gates-list`: `mise run test:package <name>` | `package-gates` |

Three jobs instead of seven, no duplicated command in any of them, and the matrix keeps the
per-package parallelism that names a failure. Every job starts with `actions/checkout` and
`jdx/mise-action` and nothing else; exactly one non-mise step is allowed in the whole
workflow, and the invariant test names it.

`MISE_LOCKED: "1"` in the job env plus a pinned `mise-action` `version:` matching
`min_version`, as `ci-platform` does: a tool whose download URL is not in `mise.lock` fails
instead of re-resolving.

### 6. `doctor`

`scripts/ci/doctor.mjs`, in the repo's dependency-free `node:assert` style, one actionable
line per problem, non-zero exit only for problems that stop the loop:

- `node`/`jj`/`actionlint` not at the pinned version → `mise install`.
- `node_modules` missing, or older than `package-lock.json` → `mise run setup`.
- no root `package-lock.json` → report the broken state (`setup` cannot work).
- `bd` missing → advisory, with `mise use -g github:gastownhall/beads` (the workflow needs
  it; the suites do not).
- `pi` missing → advisory, with `mise use -g npm:@earendil-works/pi-coding-agent` (needed
  to *use* the extensions, and by the opt-in live e2e run).
- node below `engines.node` → the number, the floor, and the fix.

### 7. The test that pins the loop

`scripts/ci/dev-loop.test.mjs`, `node:test`, no dependencies and no network (matching
`manifest.test.mjs`), run by `guards`:

1. `[tools]` pins exactly `node`, `jj`, `actionlint` — every tool the loop runs, nothing
   else (`pi`/`bd`/`git` absent on purpose).
2. `min_version` is present and `[settings] experimental = true` is set, because
   `[deps.npm]` needs both.
3. `[deps.npm]` exists with `auto = true`, `npm ci` in `run`, and `sources` covering the
   root manifest, the root lock and every `packages/*/package.json`.
4. `mise.lock` exists and pins exactly those three tools.
5. Every `mise run <x>` printed in `README.md`, root `AGENTS.md`, and each package's
   `README.md`/`CONTRIBUTING.md`/`AGENTS.md` names a task that exists in `mise.toml`.
6. No doc under those paths tells a reader to run a bare `npm test` / `npm run …` /
   `npm install` at repo or package scope; package-scoped scripts are named
   `mise run pkg <name> <script>`. The allowlist is explicit, not a regex accident:
   `agent()`'s `gate: "npm test"` example inside extension docs, and skill prose.
7. `.github/workflows/*.yml` drives `mise run …`; the one allowlisted non-mise step is the
   only step that isn't.
8. The five `packages/*/package-lock.json` files stay absent, a root `package-lock.json` is
   present, and `.gitignore` does not ignore it.
9. `docs/superpowers/specs/` is not rewritten: the test asserts the directory's file list,
   so a new spec is allowed and editing an old one is a deliberate act.
10. The install-is-never-a-skip property, asserted structurally and offline: the deps
    provider is configured with a frozen install (`npm ci`, never `npm install`) and its
    `sources` include the lock — a shape that cannot quietly become "no install, no
    failure". No nested `mise run` in CI: the guard stays seconds long and network-free.

### 8. Documentation pass

Every claim this change falsifies, corrected — and nothing else:

| File | Change |
|---|---|
| `README.md` | onboarding becomes `mise install` → `mise run setup` → `mise run check`; the "Deterministic and gated" paragraph rewritten (one lockfile, mise tasks, the gate); a task table generated by `mise run tasks:docs`; the **consumer** install line (`pi install git:…`) kept and checked, since it is a different audience from the developer loop |
| `AGENTS.md` (**new**) | the loop for a model: the tasks, what `check` covers, `mise run pkg` for a package script, that `pi-vcs` is the only VCS writer, and that `bd`/`pi` are machine prerequisites |
| `packages/pi-subagents/package.json` | name → repo-owned, `repository` → this repo, `publishConfig` and `prepublishOnly` deleted; `scripts` unchanged (the gate reads them) |
| `packages/pi-subagents/README.md` | title and upstream media links stop claiming to be `@tintinweb/pi-subagents`; one "Forked from `tintinweb/pi-subagents`, heavily modified here" attribution line; commands become the mise surface (`mise run check`, `mise run pkg pi-subagents <script>`) |
| `packages/pi-subagents/{CONTRIBUTING,AGENTS,SECURITY}.md` | the same command rewrite, with `PI_E2E_LIVE=1` documented as the opt-in live run; "what CI runs" corrected |
| `packages/pi-subagents/LICENSE` | unchanged — attribution and copyright stay |
| `packages/pi-subagents/CHANGELOG.md` | history kept, plus a line that this repo owns the package and upstream versions no longer apply |
| `docs/pi-subagents-local-patch.md` | **kept, reframed.** It is the target of 28 `// LOCAL PATCH (pi-packages)` comments across `packages/pi-subagents/src`, and `manifest.test.mjs` asserts it exists — deleting it would force a source sweep the non-goals forbid. The header says what is true (this repo owns the package; the patch list is the record of what was changed from upstream); the entries stay |
| `packages/pi-superpowers-plus/{README,CONTRIBUTING}.md` | `npm install` / `npm test` → the mise surface |
| `packages/pi-beads/README.md` | `npm test` → the mise surface; the note that npm carries an older `pi-beads` by a different author stays (true) |
| this file | the record of the change |

Not touched: dated specs, skill prose, `docs/pi-extension-args-contract.md`, and anything
under `packages/pi-superpowers-plus/skills/`.

### 9. Provenance: `pi-subagents` is ours

`packages/pi-subagents` is a heavily modified fork owned by this repo and published nowhere,
so the metadata that says otherwise comes out:

- name → repo-owned; `repository` → this repo; `publishConfig.access` and `prepublishOnly`
  deleted (there is no publish to gate).
- Attribution kept deliberately: one "Forked from `tintinweb/pi-subagents`" line in the
  README, the LICENSE and its copyright intact, the CHANGELOG's history preserved.
- `pi-beads` is **not** renamed: `@abix5/pi-beads` with `author` and `repository` is a real
  author lineage and its README already frames the situation. Only its commands change.

### 10. Landing it

One branch, one PR against `origin` `main`. Every commit is green, which fixes the order:
the dependency collapse, the `package-gate.mjs` change and the CI rewrite land **together**
(deleting the five lockfiles while CI still caches them would break the tree), giving:

1. mise pins + lock
2. tasks + `setup`/`doctor`
3. dependency collapse + package-gate + its self-test + CI
4. the invariant test
5. docs

The PR body carries the before/after onboarding commands, the tool-boundary table, and one
manual acceptance result: `pi install git:github.com/johnstegeman/pi-rex` into a scratch
`PI_HOME` still installs and loads the extensions. Nothing gates it and nothing should:
this machine is the only one that uses or develops pi-rex, so the consumer path is recorded
as evidence — a guard for an audience of zero is a guard nobody maintains. If a second
machine ever appears, that is the moment to add one.

## What is left to the builder

- The exact spelling of the `pi-subagents` package name.
- How `format`/`format:check` invoke biome across the workspace (root script vs `npm -w`),
  as long as the result is one command per concern.
- Whether `guards`'s actionlint step can rely on `actionlint` from `[tools]` inside CI's
  `mise run` (it can locally; confirm in the runner).
- Whether `pkg` should resolve to `npm --workspace <name> run <script>` or `npm --prefix
  packages/<name> run <script>`; the first is shorter, the second keeps working if the
  workspace glob changes.
- The `doctor` message wording, and whether the `bd`/`pi` advisories print on every run or
  only when missing.

## Superseded during execution

This document is the plan, and it is history. Four of its choices were corrected while it was
executed, so a reader taking commands or task definitions from it will build the wrong thing.
`mise.toml` is the authority for all four:

1. **`setup`** is not `run = "mise deps install"` (§`The task surface`): it carries no `run` at
   all and relies on `[deps.npm] auto = true` with `depends_post = ["doctor"]`, so the install
   is the provider's, from the root lockfile.
2. **`check`** is not the gate inlined as one sequential script: it delegates to `mise run
   guards` and then runs `node scripts/ci/package-gate.mjs --all`, so there is one list of
   guards that a new guard cannot be missed from.
3. **`pkg`** resolves to `npm --prefix packages/<name> run <script>` (forwarding a trailing
   argument), not `npm --workspace <name> run <script>` — the same question this document
   leaves open at its end, closed on the `--prefix` side.
4. **`tasks:docs`** reaches mise through `${MISE_INSTALLS_DIR}/bin` on `PATH`, not through
   `$__MISE_ORIG_PATH`, which is unset outside an activated shell.

Two smaller drifts, for the same reason: the pinned workflow linter is `jactionlint` (2.7.0,
with `shellcheck` 0.11.0 beside it) rather than `actionlint`, and `node` is pinned to `24`.
Read `mise.toml`, not this file, for what the loop runs.
