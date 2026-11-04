---
name: beads
description: Operating manual for working with beads (bd) tasks in a multi-repo umbrella workspace — how to read across repos, create in the owning repo, and update/close/link via the in-process beads_* tools (pi-beads-lean). Use whenever finding, creating, updating, closing, linking, or triaging beads issues/epics/tasks in this workspace.
---

# Beads — Operating Manual (multi-repo umbrella)

Tasks are tracked in **beads** (`bd`), exposed to you as compact in-process tools prefixed
`beads_` (from the **pi-beads-lean** extension). There is **no MCP** for beads — call the
tools directly: `beads_ready({…})`, `beads_create({…})`, etc.

## The model — read this first

Some workspaces use beads as a **multi-repo umbrella**:

- one umbrella/root holds an **aggregate** beads DB — the unified **READ** view;
- each repo keeps its **own** beads DB as the source of truth for writes and sync.

If the current workspace is in that mode, the `beads_*` tools already know how to:
- read from the aggregate view,
- route writes to the owning repo,
- refresh the aggregate after writes.

⚠️ **Never try to merge, move, renumber, or "reorganize tasks by files" across repos.** The
split is intentional. Mixing repos breaks per-project ownership and sync.

An issue's **id prefix tells you the owning project/repo**. Use `/beads-mode` to inspect the
live umbrella path, prefix routes, and current default-create repo for this session.

## The tools
High-frequency subset — see the pi-beads README for the full reference (all 23 tools).

> **Reaching these tools:** every `beads_*` tool has `codemode`/`deferred` exposure, so it is
> **not** in your tool list. Call them from a `codemode` script — `await tools.beads_ready({ ... })` —
> and find the deferred ones with `await searchTools("beads")` or by filtering `ALL_TOOLS`.
>
> **Reads are an index; `beads_show` is the body.** Inside a codemode script `tools.beads_list(...)`
> resolves to the structured payload, and the listing tools (`beads_ready`, `beads_list`, `beads_deps`,
> `beads_stale`) omit each issue's `description` so a list stays cheap. When you need the text of an
> issue, call `beads_show({ id, full: true })` — do not expect a body in a list row.

### Read — always span ALL repos (from the aggregate by default)
| tool | use |
|---|---|
| `beads_ready({ limit?, repo?, label?, labelAny?, claim? })` | ready issues (open + unblocked, **wisps/ephemeral included** so a brainstorming batch stays visible; **template protos are excluded**). Optional `repo` narrows to one project; `label` / `labelAny` filter by labels; `claim: true` claims the first non-template match |
| `beads_list({ status?, limit?, repo?, label?, labelAny? })` | list issues across every repo; `status` = `open,in_progress,blocked,deferred,closed`; optional project/label filters — an index: no `description` per row |
| `beads_show({ id })` | full details of one issue: status, **blocker ids** (`blocked_by:` + `BLOCKED` marker), and for epics **children + progress** (`children: done/total`) |
| `beads_deps({ ids, direction? })` | dependency view: ONE id → the blocker/dependent **tree**; SEVERAL ids → one compact line each. `direction` = `blockers` (default) or `dependents` |
| `beads_comments({ id })` | read the comments on one issue in time order — read-back after `beads_comment` |
| `beads_stale({ days?, status?, limit? })` | list stale (not-updated-recently) issues across every repo — surfaces abandoned in-progress work; `status` = `open\|in_progress\|blocked\|deferred` |
| `beads_lint({ ids?, status?, type? })` | check issues for missing template sections (e.g. Acceptance Criteria); pass `ids` to lint specific issues, or `status`/`type` filters to lint a set |
| `beads_mol_show({ id })` | show a molecule/proto structure (`bd mol show ... --json`), read-only |
| `beads_mol_current({ id })` | current position in a molecule's workflow (`bd mol current ... --json`), read-only |
| `beads_mol_ready({ id })` | ready frontier of one molecule's steps (`bd ready --mol <id>`), read-only |

Reads are already cross-repo — **do not** shell out to raw `bd list`, `bd dep tree`, `bd show | grep blocked_by`, or inspect `.beads/issues.jsonl` / umbrella JSON files directly for task state. `beads_show` already carries blocker ids and epic progress; `beads_deps` gives the tree and batch blocker triage. Use the id prefix to know which project a result belongs to.

### Write — routed to the OWNING repo, then the aggregate refreshes itself
| tool | use |
|---|---|
| `beads_create({ title, repo?, type?, priority?, description?, acceptance?, parent?, labels?, notes?, design?, ephemeral? })` | create in the owning repo; `parent` must be in the same repo; `acceptance` passes `--acceptance` (the task's acceptance criteria, so `bd lint` is clean); `ephemeral: true` (or `"true"`) passes `--ephemeral`, creating a wisp |
| `beads_create_list({ parent, gate?, tasks })` | create an optional gate bead + human gate, then each task bead in plan order under `parent`, then wire the blocks-chain; each `tasks[]` item may carry `acceptance` (`--acceptance`) so every task bead passes `bd lint` |
| `beads_update({ id, status?, priority?, title?, type?, acceptance?, parent?, notes?, appendNotes?, addLabels?, removeLabels? })` | update one issue; auto-routed by id prefix; `type`/`acceptance` mirror create's (`bd update --type` / `--acceptance`) |
| `beads_close({ ids \| id, reason?, continue?, suggestNext?, claimNext?, noAuto? })` | close one or many (ids space/comma separated, or a single `id` — `ids` wins when both are given); `continue` auto-advances to the next molecule step, `suggestNext` shows newly unblocked issues, `claimNext` claims the next highest-priority ready issue (chosen client-side with template protos excluded), `noAuto` shows the next step without claiming it |
| `beads_reopen({ ids \| id, reason? })` | reopen one or more closed ids (ids space/comma separated, or a single `id` — the same alias `beads_close` takes, and `ids` wins when both are given), with an optional reason |
| `beads_dep({ issue, blocker })` | `blocker` must be done before `issue` |
| `beads_undep({ issue, blocker })` | remove a dependency |
| `beads_comment({ id, text })` | add a progress note / comment |
| `beads_gate_create({ blocks, type?, reason?, timeout?, awaitId? })` | open an async gate (`human\|timer\|gh:run\|gh:pr`) blocking an issue until resolved |
| `beads_gate_resolve({ id })` | resolve a gate and close the gated step(s) it was blocking in one call |
| `beads_mol_pour({ proto, vars?, repo? })` | instantiate a proto formula as a persistent molecule (`bd mol pour`) |
| `beads_promote({ id, reason? })` | promote a wisp (ephemeral issue) to a permanent bead |
| `beads_memories({ action: "remember", content: "...", key: "..." })` | store a persistent memory (`forget` with `key` removes one; remember/forget are writes) |
| `beads_memories({ action: "list" })` | list memories (`recall` with `key` reads one back) — reads run against the umbrella aggregate |

## Writing codemode scripts

The codemode sandbox is **QuickJS — JavaScript only**. TypeScript syntax is a `SyntaxError`, not a
slower path: `as any`, type annotations, and nested backticks that a template literal swallows
while you embed prose all fail to parse. Build prose strings with `["…", value].join("")` or `+`
concatenation instead.

A script must never await an **unbounded wait**. `get_subagent_result({ wait: true })` has no
timeout of its own; the script header `// @options: {"timeout_ms": N}` is the only hard deadline,
and it covers the whole script, waiting for a free worker included. Waiting blocks the turn with no
progress output — observed costs of 1,334 s and 196 s, both aborted. Start the agent, end the
script, and let the completion notification arrive on its own.

At most **two codemode workers** run at once per pi process (`PI_CODEMODE_MAX_WORKERS`, default 2;
each worker may use up to 256 MB). A nested long script waits for a free worker, and fails without
running if none frees up within 60 seconds — keep scripts short and let the outer turn continue.

## Rules that matter

1. **Creating — pick the right project.**
   - Pass **`repo`** = repo folder name **or** id prefix (e.g. `repo:"crm-backend"` or
     `repo:"crmback"`).
   - If you omit `repo`, it defaults to the repo of the **session cwd**. From the **umbrella
     root** there is no default → `repo` is **required** (the tool will tell you the choices).
   - **Never create into the aggregate** (`prod-`). Tasks must live in a real repo.
   - Create **before** starting non-trivial work; pick `type` (`task|bug|feature|chore|epic|
     decision|spike|story`) and `priority` (0 highest … 4).

2. **Updating / closing — just pass the id.** Routing to the owning repo is automatic from the
   id prefix. `beads_close` accepts ids from **different repos** at once. Close issues when the
   work is done, before reporting completion.

3. **Dependencies are within ONE repo.** beads cannot link issues across repos. If work in repo
   A must precede work in repo B, write that ordering in the **description**, don't use
   `beads_dep`. Epics use parent/child within their own repo.

4. **Epics & hierarchy.** Epics are `type:"epic"`; children are created in the **same repo** and
   linked under the epic. Keep an epic and its tasks in one repo.

## Typical flows

**Triage / pick work**
```
beads_ready({ limit: 15, label: "onboarding" })
beads_list({ repo: "main-orchestrator", status: "open,in_progress" })
beads_show({ id: "crmback-8qpl" })
beads_deps({ ids: "argocd-97g apps-cwq orch-9ll cab-8rx" })
beads_update({ id: "crmback-8qpl.2", status: "in_progress" })
```

**Capture new work in the right project / epic**
```
beads_create({
  repo: "main-orchestrator",
  parent: "orch-9ll",
  title: "Add provisioning retry guard",
  type: "task",
  priority: 1,
  labels: "onboarding,epic::F",
  description: "Retry only failed external calls, not the whole flow",
  notes: "Keep retries idempotent"
})
```
**One-off / ephemeral (wisp)**
```
beads_create({
  repo: "main-orchestrator",
  title: "Release check QA pass",
  type: "task",
  ephemeral: true,
})
```
`ephemeral: true` passes `--ephemeral`, creating a **wisp** — a real bead that
stays out of federation sync and is purged wholesale once closed (`bd mol wisp gc`
or `bd purge --force`). Promote one to permanent with `bd promote <id>` (or the `beads_promote` tool).

**Link / unlink / annotate**
```
beads_dep({ issue: "orch-9ll", blocker: "orch-gct" })
beads_undep({ issue: "orch-9ll", blocker: "orch-gct" })
beads_comment({ id: "orch-9ll", text: "Blocked pending vault-writer contract review" })
beads_comments({ id: "orch-9ll" })
beads_update({ id: "orch-9ll", appendNotes: "Need retry semantics agreed before coding" })
```

**Finish**
```
beads_close({ ids: "apps-xyz lguard-09d818c2", reason: "done" })
beads_close({ ids: "proj-m1-imp.2", reason: "done", continue: true })
```

Claim the next ready issue in one call (instead of `beads_ready` + `beads_update`):
```
beads_ready({ claim: true })
```

## Slash commands (operator, no context cost)
- `/beads` — compact board (in-progress + ready) across all repos
- `/beads-sync` — re-hydrate the aggregate from every repo now
- `/beads-mode` — show umbrella path, prefix routes, default-create repo
- `/beads-init` — `bd init` in the current folder (for a brand-new repo)

## Deeper / maintenance
Use `/beads-mode` for the live routing view. For repo-specific administration (sync, backups,
adding a repo, local conventions), consult the workspace's own documentation such as `BEADS.md`
if present. Use this skill for day-to-day task work via the `beads_*` tools.
