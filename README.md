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
- **Deterministic and gated.** Committed lockfiles, `npm ci`, never `npx`, and a package gate
  that runs every package's declared `check`/`typecheck`/`test` — a package whose suite
  nobody runs is a bug.

## The packages

| Directory | Package | What it provides |
|---|---|---|
| `packages/codemode-bootstrap` | `pi-codemode-bootstrap` | Activates pi's `codemode` tool in every session, including nested/subagent ones; everything codemode-exposed depends on it being loaded first. |
| `packages/pi-beads` | `@abix5/pi-beads` | The `beads_*` tools over the `bd` CLI, a once-per-segment lean prime, the bundled `beads` skill, and per-molecule cost tracking. |
| `packages/pi-subagents` | `@tintinweb/pi-subagents` | `Agent`, `get_subagent_result`, `steer_subagent`, `SubagentWorkflow`; agent types and templates; Rex-pane execution; worktree isolation. |
| `packages/pi-superpowers-plus` | `pi-superpowers-plus` | 13 workflow skills (brainstorming through finishing), the `superpowers-workflow` formula, the molecule widget, phase commands, formula seeding, agent templates. |

`pi-superpowers-plus`'s skills are the consumer of the other three: they pour the molecule,
dispatch the agents, run the SDD scripts, and read the widget back.

## Install

```bash
pi install git:github.com/johnstegeman/pi-rex
```

Node 22 comes from `mise` (`mise.toml`).

Run the suites from the repo root with `npm test` — the manifest tests, the package gate's
self-test, and every package's gate. A single package's suite is
`cd packages/<name> && npm test`.

Design history lives in `docs/superpowers/specs/`, one dated document per feature. Beads must
be initialized in a project (a `.beads/` directory) for the tracking tools to work.
