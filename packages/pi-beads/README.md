# @abix5/pi-beads

[![npm](https://img.shields.io/npm/v/%40abix5%2Fpi-beads)](https://www.npmjs.com/package/@abix5/pi-beads)
[![license: MIT](https://img.shields.io/npm/l/%40abix5%2Fpi-beads)](https://github.com/abix5/pi-beads/blob/main/LICENSE)

A context-lean bridge between the [pi coding-agent](https://github.com/earendil-works/pi)
and the [beads](https://github.com/steveyegge/beads) issue tracker (`bd`). The agent
gets compact in-process `beads_*` tools instead of a beads MCP server, a short prime
once per segment instead of once per turn, reads that span every repository of an
umbrella workspace, and writes routed to the owning repository by issue-id prefix.
There is no always-on board next to the editor; `/beads` prints the ready +
in-progress view on demand, and the `beads_*` tools cover every query.

> [!TIP]
> You need the `bd` binary on `PATH` and a `.beads/` directory in the project.
> Without `.beads/` the extension stays quiet — `bd✗` in the status line, tools
> answer with a refusal — so it is safe to install globally and forget about it
> in projects that do not use beads.

## Why

There are two usual ways to put an agent in front of beads, and both are paid for in
context: either a full `bd prime` is poured into every turn, or a beads MCP server is
started and its tool schemas occupy context for as long as the session lives. This
package does neither.

| Approach | Context cost |
|---|---|
| Full `bd prime` every turn | ~1065 tokens × N turns |
| beads MCP server | tool schemas resident for the whole session |
| `@abix5/pi-beads` | `bd prime --mcp` ~141 tokens once per segment, plus ~16–208 token digests per read |

The beads MCP server is skipped deliberately: by the beads documentation it exists for
clients that have no shell. pi has a shell, so calling `bd` directly and folding its
JSON into a digest is the lighter path. Writes go through `bd` directly too — they are
cheap either way.

The numbers above are the estimates recorded in the header of `src/index.ts` during
development, not a measurement on your project; the order of magnitude is right.

## What a session looks like

The status line shows `bd✓` when beads is ready and `bd✗` when the project has no
`.beads/` directory. There is no board drawn beside the editor — run `/beads` to see the
ready + in-progress view, or use the `beads_*` tools.

## Umbrella mode: many repositories, one list

If an umbrella workspace is nearby — a directory whose `bd` aggregates several
repositories — the extension finds it on its own. It can also be named explicitly with
`PI_BEADS_ROOT`.

Reads (`beads_ready`, `beads_list`, `beads_show`, `beads_deps`,
`beads_comments`, `beads_stale`, `beads_lint`) run
against the aggregate, so the agent sees the issues of every repository at once, and an
issue's owner is read off its id prefix: `crmback-1a2` belongs to `crm-backend`.

Writes (`beads_create`, `beads_create_list`, `beads_update`, `beads_close`,
`beads_reopen`, `beads_dep`, `beads_undep`, `beads_comment`, `beads_gate_create`,
`beads_gate_resolve`, `beads_mol_pour`, `beads_promote`) are routed to the owning repository by
that same prefix; afterwards the repository's JSONL is re-exported, the aggregate
re-synced, and the `beads:changed` event published (see Events). Writing straight
into the aggregate is not allowed: what lives there are throw-away copies.

With no umbrella around, the extension quietly works in ordinary single-repo mode. The
current mode and the routing table are always one `/beads-mode` away.

## How it works

**Prime.** Instead of a full `bd prime` on every turn, the extension injects a short
`bd prime --mcp` block once per context segment, plus one line naming the id prefixes
and the repositories they route to. It is asked from the **session's own directory**, not
the aggregate: `bd` picks the block by the workspace it runs in, and a linked git worktree
gets a different close-protocol paragraph than the primary checkout (which asserts there is
no git remote at all). Injecting the primary's version into an agent working in a worktree
would state a rule about someone else's checkout. The aggregate answers only when the
session's directory is in no workspace at all, where a prime from cwd has nothing to say.

**Reads.** Every read runs `bd` in-process and returns a digest — the fields an agent
acts on — rather than raw JSON.

**Writes.** Each write is dispatched to the owning repository by id prefix, then the
aggregate is re-hydrated so the next read cannot show a stale list.

## Install

```bash
pi install npm:@abix5/pi-beads
```

Then restart pi or `/reload`. The bundled `beads` skill — how to read across
repositories, where to create, how to link — ships inside the package and registers
itself; there is nothing to copy by hand.

## Requirements

- **pi** — the extension declares `@earendil-works/pi-coding-agent` in
  `peerDependencies`, as the pi packages documentation prescribes.
- **Node.js 22.6 or newer** — the code is ESM with `node:` prefixes and the extension is
  loaded as `.ts` through built-in type stripping.
- **The `bd` binary on `PATH`** — this is a wrapper, not an implementation of beads.
  Verified against `bd version 1.2.2`. The extended flags used by the tools here
  (`--claim`, `--set-metadata`, `--description`, the gates, and the molecule
  commands) were added against and verified on 1.2.2; the read/write core dates
  from the 1.0.x line.
- **A `.beads/` directory in the project** — created by `/beads-init` or `bd init`.

## Configuration

| Variable | Default | Meaning |
|---|---|---|
| `PI_BEADS_ROOT` | auto-detected | Directory of the umbrella aggregate; understands `~`. Unset, the umbrella is searched for; not found, the extension runs in ordinary single-repo mode |

There is nothing else to configure: the rest is worked out at session start.

## Commands & tools

Commands are run by a person and their output never reaches the model's context.

| Command | What it does |
|---|---|
| `/beads` | A compact board: what is in progress and what is ready, across all repositories |
| `/beads-sync` | Re-hydrate the umbrella aggregate from every repository right now |
| `/beads-init` | Quiet initialization of beads in the current project (see below) |
| `/beads-mode` | Current mode, umbrella, default repository, prefix table, context economics |

The agent gets twenty-three tools. All of them are direct in-process `bd` calls with no
MCP transport, and what comes back is a digest rather than raw JSON.

**Reads are an index; `beads_show` is the body.** Every `beads_*` tool has
`codemode`/`deferred` exposure, so the only surface a model sees is the codemode one — and
codemode resolves `tools.beads_list(...)` to the *structured* payload, not the digest text.
A raw `bd ... --json` row carries the whole `description`; measured on four ready issues that
was 9,460 chars against 446 for the digest (21×), with the body 80% of it, and list reads that
big came back truncated. So the listing tools (`beads_ready`, `beads_list`, `beads_deps`,
`beads_stale`) omit `description` from their payloads and `beads_show` is the one tool that
returns one. Read the body with `beads_show({ id, full: true })`.

| Tool | What it does |
|---|---|
| `beads_ready` | Issues ready to work (open and unblocked) across all repositories; **template protos are excluded**; `claim: true` claims the first non-template match (not bd-atomic), read-only when omitted |
| `beads_list` | A list filtered by status (`open,in_progress,blocked,deferred,closed`) — an index: no `description`, use `beads_show` for the body |
| `beads_show` | The essential fields of one issue: status, priority, type, dependencies; `full: true` includes the whole description body |
| `beads_deps` | Blockers or dependents: a tree for one id, compact lines for several |
| `beads_stale` | Stale issues (not updated recently); surfaces abandoned work; optional `days`, `status` (`open\|in_progress\|blocked\|deferred`), `limit` |
| `beads_lint` | Check issues for missing template sections (e.g. Acceptance Criteria); optional `ids`, `status`, `type` filters |
| `beads_create` | Create an issue in the right repository (`repo` is a folder name or a prefix), return its id; optional `type` and `acceptance` (`bd create --acceptance`) |
| `beads_create_list` | Create an optional gate bead + its human gate, then the task beads sequentially under one parent in declared (plan) order, then wire the blocks-chain; each task may carry `acceptance` (`--acceptance`); returns `gate:`/`human-gate:` ids and `t1:..tN:` in plan order |
| `beads_update` | Status, priority, title, **type**, parent, notes, labels; plus `acceptance` (`bd update --acceptance`), `claim`, `setMetadata` (`key=value,...`), `description` (replaces the body); routed by id prefix |
| `beads_close` | Close one or more ids (or a single id), with a reason; optional `continue`, `suggestNext`, `noAuto` map to the matching `bd close` flags, and `claimNext` claims the next ready issue **client-side, with template protos excluded** |
| `beads_reopen` | Reopen one or more closed ids (or a single `id` — the same alias `beads_close` takes, and `ids` wins when both are given), with an optional `reason` |
| `beads_dep` | Add a dependency (blocker blocks issue) within one repository; `type` is `blocks\|tracks\|related\|parent-child\|discovered-from` |
| `beads_undep` | Remove a dependency |
| `beads_comment` | Add a progress comment to an issue |
| `beads_comments` | Read the comments on one issue (`bd comments <id> --json`) — read-back for `beads_comment` |
| `beads_gate_create` | Open an async gate (`human\|timer\|gh:run\|gh:pr`) blocking an issue until resolved |
| `beads_gate_resolve` | Resolve a gate and close the gated step(s) it was blocking in one call (see below) |
| `beads_mol_pour` | Instantiate a proto formula as a persistent molecule (`bd mol pour`); **refuses** when the workspace already has an unfinished molecule, reporting its root id, linked bead, and progress so the human can choose: carry on with it, or clear it with `bd delete <root> --cascade --force` |
| `beads_mol_show` | Show a molecule/proto structure (`bd mol show ... --json`), read-only |
| `beads_mol_current` | Show the current position in a molecule's workflow (`bd mol current ... --json`), read-only |
| `beads_mol_ready` | Show the ready frontier of one molecule's steps (`bd ready --mol <id>`); accepts a molecule or a step id, read-only; aggregate-aware |
| `beads_promote` | Promote a wisp (ephemeral issue) to a permanent bead |
| `beads_memories` | Persistent memories (remember/recall/list/forget); injected at prime time |

### Writing codemode scripts

The sandbox is QuickJS and **JavaScript only** — TypeScript syntax (`as any`, annotations) and
template literals with nested backticks are `SyntaxError`s, so build prose with `join` or `+`.
Never await an unbounded wait: `get_subagent_result({ wait: true })` has no timeout of its own, and
the script header `// @options: {"timeout_ms": N}` is the only hard deadline — it covers the whole
script, waiting for a free worker included. Ending the script and waiting for the completion
notification is the path. Two codemode workers run at once (`PI_CODEMODE_MAX_WORKERS`); a nested
long script waits for a free worker, and fails without running if none frees up within 60 seconds.

### `beads_create` vs `beads_update` fields

<!-- fields:surface-table: kept in sync with the schemas by test/tool-surface.test.mjs -->
| tool | fields |
|---|---|
| `beads_create` | `title`, `repo`, `type`, `priority`, `description`, `acceptance`, `parent`, `labels`, `notes`, `design`, `ephemeral` |
| `beads_update` | `id`, `status`, `priority`, `title`, `parent`, `notes`, `appendNotes`, `addLabels`, `removeLabels`, `claim`, `setMetadata`, `description`, `type`, `acceptance` |

`repo`, `design` and `ephemeral` are create-only; `labels` **is** updatable, but only through
`addLabels` / `removeLabels` — it has no same-named counterpart. A field missing from a
surface is unusable on a direct call, but not because pi drops it: pi passes undeclared
arguments through on both paths, and what keeps them off a direct call is the strict tool
schema pi asks the provider for — a request that defaults off, so it depends on the model.
From a codemode script the object arrives intact and the tool's own guard rejects an
undeclared key by name. Either way the two surfaces must not drift - which is what the table
above and its test are for.

### Gate resolve and close semantics

On current bd (1.2.2) `bd gate resolve` already closes the gate bead — it is
`bd close <gate>` under a more explicit name. `beads_gate_resolve` then looks up
the gate's open, non-gate dependents with `bd dep list` and closes each one, so a
resolved gate never leaves its gated step open to fail a later `beads_close`. If
that lookup comes back unusable (dep list failed), the tool says so instead of
reporting a success it did not achieve.

`beads_close` closes exactly the ids you pass and never cascades: closing the last task
bead under a step leaves that step open. The `implement` step of a `superpowers-workflow`
molecule is closed explicitly by the controller, after the final whole-branch review
(`subagent-driven-development` / `executing-plans`).

## Events

The extension publishes a cross-extension event any other extension can subscribe to
with `pi.events.on("beads:changed", handler)`:

- **`beads:changed`** — emitted with no payload after every successful mutating
tool call: `beads_create`, `beads_create_list`, `beads_update`, `beads_close`,
`beads_reopen`, `beads_dep`, `beads_undep`, `beads_comment`, `beads_gate_create`,
`beads_gate_resolve` (once for the resolve, plus once per gated step it closes),
`beads_mol_pour`, `beads_promote`, and `beads_memories` (remember/forget). Read tools (`beads_ready`, `beads_list`, `beads_show`,
`beads_deps`, `beads_stale`, `beads_lint`, `beads_comments`, `beads_memories` recall/list, `beads_mol_show`, `beads_mol_current`) never emit.

It is a generic change signal: consumers should re-fetch whatever they display.
Extensions keeping steady state across a burst of mutations (e.g. the
superpowers-plus molecule widget) should coalesce their refresh — the widget
refreshes on a leading-edge + 10-second-trailing schedule.

## Quiet init

`/beads-init` runs `bd init --skip-agents --skip-hooks`. Those two flags mean `bd` will
not write `AGENTS.md`, `CLAUDE.md`, the `.claude/`, `.codex/` and `.agents/` directories,
and will not point `core.hooksPath` at its own git hooks. Your instructions to agents stay
as you wrote them.

> [!NOTE]
> What the flags do not cancel: outside a repository `bd init` still runs `git init`, it
> still appends its lines to the root `.gitignore`, and it commits the files it created.
> That is `bd`'s own behaviour and the extension has no say in it.

## Limitations

beads dependencies live inside a single repository, so `beads_dep` across repositories is
impossible — that is how the storage works. For the same reason writing directly into the
umbrella aggregate is not allowed: routing by id prefix is the only path.

Finally, `bd`'s output format is not a stable contract. Verified against 1.2.2; on other
versions the parsing may drift away from reality.

### Live-database smoke checklist

The test suites in **Development** below run against a fixture `bd`, not the real binary. Before relying
on dashed-prefix routing in a hydrated umbrella, verify against live `bd` (1.2.2) with a
dashed native prefix (e.g. `pi-packages`):

- [ ] The umbrella's `bd where` reports the dashed native prefix; a member's `bd where`
      reports its own prefix.
- [ ] Creating an issue for a member routes to that member; the umbrella's prefix mapping
      is not overwritten.
- [ ] A member whose `bd where` resolves upward does not steal the umbrella's prefix.
- [ ] `beads_create_list` writes bulk-dep edges `from = dependent`, `to = blocker`, and
      `bd` accepts them.

## Cost tracking

A second registered extension (`src/cost-tracking.ts`) attributes subagent spend to
task beads. It subscribes to pi-subagents' lifecycle events; when a top-level
agent settles, it reads the `bead: <id>` token from the agent's description and
merges `cost.*` metadata onto that bead — it never writes status, parent, or any
other field.

Nested and workflow (`SubagentWorkflow`) children emit no lifecycle events, so
only top-level agents are recorded. Recording is independent of pi-subagents'
`showCost` / `reportUsage` settings (those govern display and per-session totals).

Keys written (merged, not overwritten):

- `cost.agents.<agent-id>.total`, `.tokens.input`, `.tokens.output`, `.tokens.cacheRead`, `.role`, `.status`
- derived: `cost.total`, `cost.tokens.input`, `cost.tokens.output`, `cost.tokens.cacheRead`, `cost.agents.count`

Read them back with `beads_show({ id })` (or `bd show <id> --json`). Design:
`docs/superpowers/specs/2026-09-10-cost-tracking-on-task-beads-design.md`.

## Not to be confused with

npm carries an older `pi-beads` package by a different author, depending on the retired
`@mariozechner/*` namespace. That is not this project.

## Development

There is no build step. `mise run test:package pi-beads` runs six lightweight `node:assert` suites:
`test/pi-beads.test.mjs` (every tool's `bd` argv construction and the
`beads:changed` emit in single-repo and umbrella modes against a fixture `bd`
binary), `test/cost-tracking.test.mjs` (the cost-attribution handler),
`test/tool-surface.test.mjs` (a structural guard that the enumerated tool tables
in the README/pi-tools.md/SKILL.md stay in sync with the registered surface),
`test/tool-exposure.test.mjs` (the codemode-inline vs deferred exposure split),
`test/lock-retry.test.mjs` (the dolt-lock and transient-failure retry helper),
and `test/packaging.test.mjs` (the packed tarball carries every transitively
imported module and every entry point imports cleanly). The fixture `bd` lives in
`test/helpers/fake-bd.mjs` and is shared by the suites that shell out to it.
After editing, `/reload` in pi.

Licensed [MIT](https://github.com/abix5/pi-beads/blob/main/LICENSE).
