# Pi Tool Prerequisites

Skills speak in actions ("dispatch a subagent", "create a task", "read a file"). On Pi these resolve to tools provided by the companion packages bundled with the [pi-rex](https://github.com/johnstegeman/pi-rex) install.

## How the tools are provided

All four packages ship in the pi-rex install — no separate `pi install` is needed:

```bash
pi install git:github.com/johnstegeman/pi-rex
```

| Action skills request | Package | Tool |
| --- | --- | --- |
| Dispatch a subagent (`Agent({ subagent_type, prompt, description, ... })`) and run workflow scripts via `SubagentWorkflow(...)` | [`pi-subagents`](../../../../pi-subagents) | `Agent`, `get_subagent_result`, `steer_subagent`, `SubagentWorkflow` |
| Task tracking (`beads_create`, `beads_update`, `beads_close`, `beads_dep`) | forked [`pi-beads`](https://github.com/abix5/pi-beads) (requires the fork's `ephemeral` support — upstream v0.2.2 lacks it) | `beads_ready`, `beads_list`, `beads_show`, `beads_deps`, `beads_create`, `beads_create_list`, `beads_update`, `beads_close`, `beads_dep`, `beads_undep`, `beads_comment`, `beads_comments`, `beads_reopen`, `beads_gate_create`, `beads_gate_resolve`, `beads_mol_pour`, `beads_mol_show`, `beads_mol_current`, `beads_mol_ready`, `beads_promote`, `beads_memories`, `beads_stale`, `beads_lint` |

There is **no fallback** if the tools aren't present (they ship in the pi-rex install) — skills reference the tools directly. For each tool's full parameter schema, see the package's own README (linked above); skills show the concrete call shapes you'll use day to day.

> **Reaching these tools (code-mode exposure).** All 23 `beads_*` tools are registered with
> `codemode`/`deferred` exposure, so **none appears in your tool list** — and neither do
> `get_subagent_result`, `steer_subagent` or `SubagentWorkflow` from pi-subagents
> (`Agent` stays direct). Read a skill's `beads_show({ ... })`-style call shape as the
> arguments to make from inside a `codemode` script:
>
> ```js
> return await tools.beads_show({ id: "<task-id>", full: true });
> ```
>
> Deferred tools are the same `tools` methods, callable by name with no lookup first —
> deferred only means the prompt does not list the name (`await searchTools("beads")` lists
> them if a name ever misses). `codemode` itself is direct when the pi-rex install is present
> (its `pi-codemode-bootstrap` extension activates it). Every call shape in the skills below is
> written in the shorter direct form — wrap it in a script as above.

- **Pass `ephemeral: true` to `beads_create` for wisps** (session phase bookkeeping — excluded from sync, purged via `bd purge` when closed); omit it for persistent issues (durable plan-step work).
- **Repo routing:** pi-rex has one beads database, so `repo` is simply omitted on `beads_create` — it targets the session cwd's repo. Skills never hardcode a repo name.
- **An undeclared argument is not filtered out for you.** pi itself does not filter a tool's arguments (probe, pi 0.99.2 — it passes undeclared keys through on both the direct and the codemode paths; what keeps them off a direct call is the strict tool schema pi asks the *provider* for, and that request defaults off, so it depends on the model), so a field that is not on a tool's surface is a silent no-op on the direct path; a codemode script gets the object through intact, and the beads write tools reject undeclared keys by name. Either way, check the surface (the `beads_create` vs `beads_update` field table in the pi-beads README) before reporting a field as applied.
- **Structural workflow:** brainstorm → design → plan → implement → verify → finish is
  modeled as a beads molecule poured from the bundled `superpowers-workflow` formula
  (`bd mol pour`), not tracked via ad hoc wisps. Skills advance it with the
  beads_* tools (`beads_mol_current`, `beads_mol_ready`, `beads_list({ label: "step:<key>", mol: "<root-id>" })`,
  `beads_gate_resolve`,
  `beads_close`, `beads_update`); bare `bd` is only for raw/read-only `bd` where no tool
  exists, and pouring the workflow from the bundled formula by name is the path.
- `pi-beads` registers its own `beads` skill — see it for the full tool reference rather than re-documenting the API here.

## Skill prompt `location` attribute

When pi loads a skill, it wraps the SKILL.md content in a prompt that includes a `location` attribute pointing at the skill's install path (e.g. `~/.pi/agent/git/.../pi-superpowers-plus/skills/<name>/SKILL.md`). This path exists **only** so you can resolve relative file references inside the skill (e.g. `references/foo.md`). It is **not** a working directory. Never `cd` there, never run `git log` or `ls` there, and never treat it as the user's project. The user's project is their current working directory — always work there.
