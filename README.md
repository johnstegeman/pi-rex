# pi-rex

Four [pi](https://github.com/badlogic/pi-mono) extensions that turn `pi` into a working
development stack: skills that drive the workflow, beads molecules that persist it, subagents
that execute it, and codemode bootstrap that makes the tool surface reachable. One
`pi install` gets all four — pi + rex, the stack that takes the heat.

## Philosophy

This is what makes the repo a repo rather than four folders that happen to share a clone.

- **The stack is hard.** pi + beads + rex, and no graceful-degradation paths for missing
  tooling at repo level. A missing dependency should fail loudly, not quietly run a lesser
  path.
- **Rex panes over in-TUI subagent surfaces.** Inside Rex each subagent is a real `pi`
  process in a floating pane: glanceability comes from the pane capsule, inspection from
  opening it.
- **Beads is the persistence layer.** The workflow — brainstorm → design → spec → plan →
  implement → wrap-up → verify → finish — is a beads molecule with human gates, not a
  markdown checklist, and plan tasks *are* task beads.
- **Doctrine is executable.** Every rule the skills state has a test that pins it (the skills
  contract, the agent-dispatch guard, the widget/formula coupling), so the prose cannot rot
  away from the code.
- **Deterministic and gated.** One committed root lockfile, from which `mise` installs the whole
  workspace in a frozen install — never `npx`, which resolves whichever stale cached binary happens
  to be first — and one gate, `mise run check`, that runs every package's declared
  `check`/`typecheck`/`test`: a package whose suite nobody runs is a bug. The workflow linter is
  pinned the same way (`jactionlint` 2.7.0, with `shellcheck` 0.11.0 beside it), so a workflow
  cannot lint clean only on the one machine that happened to install the tool.

## The packages

| Directory | Package | What it provides |
|---|---|---|
| `packages/codemode-bootstrap` | `pi-codemode-bootstrap` | Activates pi's `codemode` tool in every session, including nested/subagent ones; everything codemode-exposed depends on it being loaded first. |
| `packages/pi-beads` | `@abix5/pi-beads` | The `beads_*` tools over the `bd` CLI, a once-per-segment lean prime, the bundled `beads` skill, and per-molecule cost tracking. |
| `packages/pi-subagents` | `pi-subagents` | `Agent`, `get_subagent_result`, `steer_subagent`, `SubagentWorkflow`; agent types and templates; Rex-pane execution; isolated workspace copies. |
| `packages/pi-superpowers-plus` | `pi-superpowers-plus` | 13 workflow skills (brainstorming through finishing), the `superpowers-workflow` formula, the molecule widget, phase commands, formula seeding, agent templates. |

`pi-superpowers-plus`'s skills are the consumer of the other three: they pour the molecule,
dispatch the agents, run the SDD scripts, and read the widget back.

## Version control: git or jj, one code path

A developer's checkout is git or [jj](https://jj-vcs.github.io/jj/), and nothing in the stack asks
them to choose: detection is automatic and takes no configuration. Every checkout question goes
through `pi-vcs`, which asks the directory itself (`jj workspace root`, then
`git --no-optional-locks rev-parse --show-toplevel`); a directory that is neither is one loud
error rather than a quiet degraded run, and a jj checkout that is not yet colocated with git is
converted once, with the result saying so.

| | git checkout | jj checkout |
|---|---|---|
| isolated workspace copy | a detached checkout | a colocated jj workspace |
| what names the work | a branch | a bookmark |
| folding it back | `merge` / `push` | merge the item into the commit the base checkout is on, advance that checkout's bookmark, `push` |

The model reaches all of it through one codemode tool, `vcs`, whose verbs are `detect`, `status`,
`changed`, `head`, `mergeBase`, `workspace.new`, `workspace.rm`, `commit` and `land`. `land` is the
verb that takes the outcome a human chose (`merge`, `push`, `keep` or `discard`), and the mutating
outcomes require `confirm: true` on top.

An isolated copy starts from a commit: `workspace.new` refuses a source checkout holding
uncommitted work — uncommitted work is not copied — and `workspace.rm` refuses to remove a copy
that holds some. Both refusals carry the remedy: commit through `vcs commit` first, or name the
revision to start from. `land merge` never rewrites the base checkout's own history: both VCSs
merge, into the commit that checkout is **on** — `git merge --no-edit <ref>` on git,
`jj new <head> <ref>` (a merge commit) on jj — and the bookmark that was on its head moves onto the
fold, the same outcome a git branch advancing gives, so a second fold lands on top of the first
instead of replacing it. No commit is rewritten, so the id an implementer's `commit` reported keeps
naming its own work. `land discard` is the one place the
uncommitted-work refusal is lifted, because the human's confirmation is the authorization. Nothing outside `packages/pi-vcs` writes VCS state, and
`scripts/ci/no-vcs-writes.mjs` — which runs under `mise run guards` — fails the build when a
skill, prompt, AGENTS.md rule, script or formula names a git write or any jj command.

## Install

Two audiences, two entry points.

**Develop this repo.** Install [mise](https://mise.jdx.dev) — the only prerequisite — then:

```bash
mise install     # node, jj and the workflow linters, at the versions mise.lock resolved
mise run setup   # the workspace tree from the root lockfile, then doctor
mise run check   # the gate: guards, workflow lint, every package's lint/typecheck/test
```

`mise run doctor` prints one actionable line per problem. `mise run test:package <name>` runs one
package's gate and `mise run pkg <name> <script> [args]` runs any single script from one package's
manifest; the table below is generated from `mise.toml`, so a task that is not listed there does
not exist. `bd` and `pi` are your own mise tools (`mise use -g github:gastownhall/beads`,
`mise use -g npm:@earendil-works/pi-coding-agent`); the suites do not need them.

**Use the extensions.** `pi install git:github.com/johnstegeman/pi-rex`

<!-- mise-tasks -->
## `bd:sync`

- **Usage:** `bd:sync`

Commit and push the beads database - the same command under git and jj

## `check`

- **Usage:** `check`

The gate - run this before handing off a change

## `doctor`

- **Usage:** `doctor`

Check the local environment and print one actionable line per problem

## `format`

- **Usage:** `format`

Biome, writing changes, for every package that defines a lint:fix script (a package without one is skipped)

## `format:check`

- **Usage:** `format:check`

Biome, checking only, for every package that defines a lint script (pi-subagents and pi-superpowers-plus do, and their own gates lint too; codemode-bootstrap, pi-beads and pi-vcs define none)

## `gate:list`

- **Usage:** `gate:list`

The gated package list as a JSON array (what the CI matrix consumes)

## `guards`

- **Usage:** `guards`

Repo guards and workflow lint - no package suites (a cold tree installs first, through [deps.npm])

## `pkg`

Run one script from one package's manifest; a trailing argument reaches the script


- **Usage:** `pkg <ARGS>…`

### Arguments
- **`<name>`**
- **`<script>`**
- **`[args]…`**

## `setup`

- **Usage:** `setup`

One-step onboarding: install the workspace tree from the root lockfile, then run doctor

## `tasks:docs`

- **Usage:** `tasks:docs`

Regenerate the README task table from mise.toml (README carries the &lt;!-- mise-tasks --> markers)

## `test:package`

- **Usage:** `test:package`

One package's composed gate, e.g. mise run test:package pi-beads

## `test:packages`

- **Usage:** `test:packages`

Every package's composed gate
<!-- /mise-tasks -->

Design history lives in `docs/superpowers/specs/`, one dated document per feature. Beads must
be initialized in a project (a `.beads/` directory) for the tracking tools to work.
