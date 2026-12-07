# AGENTS.md

The rules for working in this repository. The developer loop is `mise`: every command below is a
task in `mise.toml`, and `mise.toml` is the only statement of the toolchain — the task list, the
pinned versions and the install step all live there, and this file describes it rather than
duplicating it.

## First run

```bash
mise install     # node, jj and the workflow linters, at the versions mise.lock resolved
mise run setup   # the workspace tree from the root lockfile, then doctor
mise run check   # the gate
```

Install [mise](https://mise.jdx.dev) and nothing else: it brings the node, the jj and the workflow
linters this repo runs at the versions `mise.lock` resolved. `mise run doctor` prints one
actionable line per problem, and `mise run setup` ends by running it.

## The gate

`mise run check` is the gate. It is what CI runs — the workflow invokes the same tasks
(`mise run guards`, `mise run test:package <name>`), so a green run locally and a green run in CI
cannot mean different things. It runs the repo guards, the workflow lint, and every package's own
composed gate (that package's `check`/`typecheck`/`test` from its manifest).

Run it before handing off a change, and fix what it reports. A package whose suite nobody runs is
a bug, not a saving.

## The tasks

| Task | What it does |
|---|---|
| `mise run check` | The gate: guards, workflow lint, every package's gate. Run this before handing off. |
| `mise run guards` | The repo guards and the workflow lint alone — no package suites (a cold tree installs first, through `[deps.npm]`). |
| `mise run test:package <name>` | One package's composed gate. |
| `mise run test:packages` | Every package's composed gate — the suites half of `check`, without the guards. |
| `mise run gate:list` | The gated package list as a JSON array — what the CI matrix consumes. |
| `mise run pkg <name> <script> [args]` | One script from one package's manifest; a trailing argument reaches the script. |
| `mise run format` | Biome, writing changes, for every package that defines a `lint:fix` script. |
| `mise run format:check` | Biome, checking only. |
| `mise run doctor` | Check the local environment; one actionable line per problem. |
| `mise run setup` | One-step onboarding: install the workspace tree from the lockfile, then doctor. |
| `mise run bd:sync` | Commit and push the beads database. |
| `mise run tasks:docs` | Regenerate the README task table from `mise.toml`. |

The one thing this table does not cover is a workflow's own lint binary: `jactionlint` and
`shellcheck` are pinned in `mise.toml` and run inside `mise run guards`.

## Package scripts

A script that belongs to one package is reached through `mise run pkg <name> <script>`, from the
repo root — `mise run pkg pi-subagents test`, `mise run pkg pi-subagents bench:ab main`. Never by
invoking the package manager directly in a package directory: the install is the root workspace
from the one committed lockfile, and `pkg` is what keeps a script's name and its package aligned
with the gate.

A trailing argument is appended to the script, so a single test file is
`mise run pkg pi-subagents test -- test/<file>.test.ts`.

## Version control

`packages/pi-vcs` is the only code that writes VCS state. No skill, doc, script or formula may
name a git or jj write: `scripts/ci/no-vcs-writes.mjs` (run by `mise run guards`) fails the build
when one does.

Commits go through the `vcs` tool — `vcs({ verb: "commit", … })` — never a VCS command run by
hand. Use `vcs detect`/`status`/`changed`/`head` for checkout questions and
`vcs workspace.new`/`workspace.rm` for an isolated copy; nothing here assumes git or jj.

## Machine prerequisites

`bd` (beads) and `pi` are your own tools, installed for your machine, not pinned by this repo:

```bash
mise use -g github:gastownhall/beads
mise use -g npm:@earendil-works/pi-coding-agent
```

The suites do not need either of them — every test runs on the faux provider with no network and
no keys.
