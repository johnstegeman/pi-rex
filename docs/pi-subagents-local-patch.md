# pi-subagents: local divergences from upstream

`packages/pi-subagents/` is this repository's own package: a **fork** of
[`tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents), heavily modified
here and published nowhere. Upstream versions no longer apply — this copy is edited
in-tree, directly, like every other package in the repo.

There is **no upstream sync**: no `git subtree`, no nightly
`.github/workflows/sync-pi-subagents.yml`, no `bot/update-pi-subagents` branch, and no
"do not hand-edit" rule. Changes are made here like any other package, and the package's
own gate (`mise run pkg pi-subagents check`) is the authority.

This file is the divergence record: what this repository changed from
`tintinweb/pi-subagents`. It exists so a reader comparing this copy against upstream can
tell an intentional local change from an upstream one. The 28
`// LOCAL PATCH (pi-packages)` comments across `packages/pi-subagents/src` point here.

## Divergence 1 — host-provided typebox declared as peers (`686e30d`)

Upstream declares `@sinclair/typebox` and `typebox` under `dependencies`. pi provides
both to extensions itself (`HOST_PROVIDED_EXTENSION_PACKAGES`), and the root dep-mirror
gate mirrors a package's runtime dependencies into root — so upstream's shape made the
root gate demand that root also depend on packages pi supplies.

We declare them under `peerDependencies` with `"*"` instead, which is what pi's docs
require for host-provided packages. Root no longer mirrors them, and both gates are
satisfied at once.

Only `package.json` and `package-lock.json` are affected. There is no in-code marker: a
JSON manifest has nowhere to carry one, and the change is visible in the diff.

## Divergence 2 — ported to `@earendil-works/*` 0.99.1

Upstream is written against 0.84.2 and does not typecheck or pass its e2e suite against
0.99.1. This fork is ported, so that Tasks 6 and 7 of the code-mode plan can build on
`exposure` / `namespace` / `outputSchema` / `structuredContent` — all of which landed
in 0.99.0, the same release that added `codemode`. There is no intermediate version to pin.

The port is:

- **devDependencies** at `1.8.0` — the version the host runs — with **peer ranges** at
  `>=0.99.0`, which 1.8.0 satisfies. The port itself landed at 0.99.1; the devDeps are
  aligned to the host since, so the suite is tested against the pi the developer has.
- **`src/mention-clone.ts`** adapted to the split extension context and the read-only
  agent system prompt (see the file's own comments).
- **`src/index.ts`** — the `Agent` tool's handler now declares its context as
  `ExtensionContext` rather than the widened `ExtensionToolContext`, which is what
  keeps the clone's `MentionAgentTool` boundary honest.
- **Test harness** adapted to the provider-facing `TranscriptContext` introduced in
  0.86.0: a faux responder now reads tools and prompt through `getCurrentTools()` /
  `getCurrentSystemPrompt()` instead of the removed `Context.tools` /
  `Context.systemPrompt` fields.
- **`test/e2e/usage-reaches-session-stats.e2e.test.ts`** updated for pi's
  projection-based context-usage estimate.

This divergence carries **no** `LOCAL PATCH` markers. We own the file outright, so the
port is simply the state of our copy — not a patch applied on top of somebody else's.

## Divergence 3 — code-mode exposure, namespace and structured output (Task 6)

The code-mode plan (`docs/superpowers/specs/2026-09-30-codemode-adoption-design.md`) moves
three of this package's four tools off `direct` exposure, so their declarations stop shipping
in every prompt. `Agent` is deliberately untouched: its description carries behavioural
guidance the model must keep seeing.

| Tool | Before | After |
|---|---|---|
| `SubagentWorkflow` | `direct` | `exposure: "deferred"` + the `subagents` namespace |
| `get_subagent_result` | `direct` | `exposure: "codemode"` + the namespace + `outputSchema` + `structuredContent` on both return paths |
| `steer_subagent` | `direct` | `exposure: "codemode"` + the namespace |
| `Agent` | `direct` | unchanged |

Files: `src/index.ts` only (the namespace constant, the exposure fields, the output schema, and
the two wrapped returns). The upstream tool implementations, descriptions and parameter
schemas are untouched.

**Consequence, not a bug:** pi auto-activates only `direct`/`model-only` tools, so these three
are *registered but not declared* in any session that has not activated them. Reaching them
without a codemode script — an SDK or print-mode session, a subagent whose loader has no
codemode — answers `Tool not found`. The design accepts that (decision 2), and this package's
own print-mode e2e suites opt the tool back in explicitly (`activateTools` in
`test/helpers/print-mode-runner.ts`) because they script direct calls. Task 7 adds the
activation path for real subagent sessions.

Covered by `test/tool-exposure.test.ts` (instantiates the real extension with a mock `pi` and
inspects the registered tool objects) and by the `structuredContent` assertion in
`test/foreground-result-retrieval.test.ts`.

`Agent` is deliberately **not** in this namespace: measured on pi 1.1.0, adding it admits `Agent`
into a `codemode.mode: "only"` listing at the price of `edit`, a core tool (`pi-packages-graey`,
closed won't-fix).

## Divergence 4 — codemode activation in subagent sessions (Task 7)

`src/agent-runner.ts` builds every subagent session's `DefaultResourceLoader`, and an
SDK-constructed loader never loads the CLI's built-in codemode extension. pi-packages ships
tools with `codemode`/`deferred` exposure, which a subagent can only reach through codemode,
so the runner now injects the factory itself and makes sure it survives the agent's own
`extensions:`/`tools:` filtering. Four edits, each bracketed by the marker:

1. **Load it** — `extensionFactories: [createCodemodeExtension()]` on the subagent loader
   (`agent-runner.ts:849`).
2. **Keep it loaded under an `extensions:` name allowlist** — the `extensionsOverride`
   predicate (`agent-runner.ts:815`) exempts `<inline:*>` entries. Inline factories are
   injected by the runner, not discovered from disk, so the disk-extension allowlist does
   not govern them. Without this, a name allowlist filtered the codemode entry out of the
   loaded set — an unnamed inline factory canonicalizes to `<inline:N>`, which no name
   matches — and no later stage could re-admit a tool that never loaded.
3. **Re-admit it into the active set** — `readmitToolNames` at the
   `installExtensionToolScope` call site gains `"codemode"`. When the agent's `tools:`
   carries any `ext:` selector, `inScope()`'s opt-in branch admits only *named*
   extensions, and codemode's canonical name can never appear in one.
4. **Enforce the scope on the nested path** — the tool-scope veto is registered as an
   extension `tool_call` handler (`createToolScopeVeto`, `agent-runner.ts`) in addition to
   the existing `session.agent.beforeToolCall` wrap. Loading codemode is what made this
   necessary: before Task 7 no subagent could run a script, so no call could bypass the
   scope. It can now, and the two existing enforcement points do not cover it:

   - `beforeToolCall` is a property on the `Agent` instance. The nested path never consults
     it — `ctx.executeTool()` reaches `AgentSession._executeNestedToolCall`, whose
     `runToolCall` is handed the session's own `_beforeToolCall`, which dispatches extension
     `tool_call` handlers and nothing else. A wrap of the property is invisible there.
   - The active set cannot bound it either. `_getCallableTools()` returns the active `direct`
     tools **plus every registered `codemode`/`deferred` tool regardless of the active set**,
     which is exactly the set a script sees. An `ext:<ext>/<tool>` narrowing (or the `ext:`
     opt-in flip) re-narrows the active set, so a deferred tool it excluded stays callable
     from a script.

   The fix re-asserts the same `inScope()` predicate at call time on that path. The factory
   runs at `loader.reload()`, before the session exists and before `inScope()` is
   computable, so it reads the predicate through a holder `installExtensionToolScope` fills
   in. Until it is filled the handler is fail-open for **direct** calls — no prompt can run
   before the scope is installed, and pi's own `beforeToolCall` dispatcher emits this handler
   for direct calls too, so blocking them would freeze every `noExtensions` session — and
   fail-**closed** for **nested** ones: a session that never installs a scope is exactly
   `noExtensions`/`isolated`, where no script should reach a tool at all. The registration
   gate (`tools:` → `allowedToolNames`) is therefore defense in depth, not the only thing
   standing between a script and an out-of-scope tool. Both paths stay covered — the
   `beforeToolCall` wrap is kept, not replaced.

   Pinned by `test/e2e/codemode-nested-scope.e2e.test.ts`, which drives a real codemode
   script (real QuickJS executor, real session) against an agent narrowed by
   `ext:ext-veto-nested.mjs/probe_allowed` and asserts the excluded deferred tool is refused
   while the in-scope one still runs. The spec's risk table records the interaction as R8.

**Rejected alternative, for the record:** `additionalExtensionPaths: ["builtin:codemode"]`
does not work. The `builtin:<name>` code is supplied by the CLI when *it* constructs the
loader; a loader we construct has no code behind the name, so the entry is silently ignored
(`docs/sdk.md:112` implies otherwise; `docs/sdk.md:116` is the accurate statement). Measured
by the plan's spike, recorded in the design spec's §2.

A fifth, comment-only edit belongs to this divergence: the `getAllTools`/`setActiveTools`
`catch` in `src/index.ts` (`:2962`) said the APIs are "unavailable in some hosts (print mode,
RPC)". That is over-conservative — a bound print-mode session exposes both — and the
corrected design spec cites the comment, so it now names the real case: a host that loads
extension definitions without ever binding a session (standalone `discoverAndLoadExtensions`),
where the throwing stubs exist only until `core.bindCore` runs.

Files: `src/agent-runner.ts`, `src/index.ts`. Covered by `test/agent-runner.test.ts`'s
"subagent codemode activation" block, which asserts on the loader's constructor options and
on the session's active tool names — not on source text — and by the tool-scope veto test in
its "agent-runner async extension tool registration" block (`:1551`; the test is at `:1713`),
which drives the veto factory through those same loader constructor options.


## Divergence 5 — the mention clone's transcript seeding (0.99.1 port fallout)

`src/mention-clone.ts` seeds its throwaway session through that session's own
`SessionManager` — canonical for an `AgentSession`'s provider context since
0.87.0 — and forces the parent's live system prompt with a `before_agent_start`
handler that returns `systemPrompt`. That is pi's documented way to force a
run's prompt: the runner turns it into `systemPromptOptions.forceSystemPrompt`,
which the request projects as the provider's leading system message. The handler
rides an inline extension on the clone's own `DefaultResourceLoader`, so it
applies to the clone and nowhere else.

The 0.99.1 port had left the seeding writing to `session.agent.state.messages`
and to the leading transcript system message. Both writes were **discarded**
before the turn — the session refreshes its provider context from the
`SessionManager` and derives the prompt from `systemPromptOptions` — so a spawned
mention ran with no conversation and a prompt rebuilt from cwd/agentDir, the
opposite of what the module exists to do. The suite stayed green because nothing
covered the seeding: the old fake session asserted on the array the module
happened to write to, which passes against a clone that seeds nothing.

Files: `src/mention-clone.ts` only. Covered by `test/mention-clone.test.ts`
(reads the projection the session hands the provider, not the module's own
writes) and `test/e2e/mention-clone-seeding.e2e.test.ts` (a real `AgentSession`
driven through a faux provider, asserting on the transcript the provider was
actually handed).

## Divergence 6 — the workflow `args` shape guard (`pi-packages-x33o`)

Upstream accepts any JSON value as a workflow's top-level `args`, a bare string included. A
caller that passes `args: '{"base":"c311606"}'` gets a string inside the realm, every `args.x`
is `undefined`, and the run dies at the return marshal with *"Cannot pass undefined across the
workflow VM boundary (at the workflow result.base)"* — an error that blames the result for an
input problem. `walk()` permitted it because it returns early for `typeof value === "string"`.

`assertWorkflowArgs` (`src/workflow/runtime.ts`, called from `runWorkflow` immediately before
`assertBoundarySafe`) rejects anything whose `typeof` is not `"object"`, plus `null`;
`undefined` still means "not provided". The worker's nested `workflow(nameOrRef, args)` gets the
same rule, because a child's `args` never crosses to the host.

Files: `src/workflow/runtime.ts`, `src/workflow/worker-source.ts`, `src/index.ts` — every
changed line is bracketed by the marker. The `src/index.ts` hunk is the tool-level pre-flight
that reports the same error synchronously, before a run is created. Covered by
`test/workflow-runtime.test.ts` (the predicate, the pre-worker rejection, the nested boundary)
and, for the tool-level pre-flight, by `test/workflow-tool.test.ts`.

## Divergence 7 — the workflow stall watchdog and `wf_` result lookup (`pi-packages-mol-mr91x`)

Upstream's workflow runtime has no liveness check: a child whose tool call never returns, or a
worker that stops emitting progress, leaves the run `running` forever while the orchestrator waits
on a result that can never arrive. The reported incident — a `sdd-final-review` run that died
silently — is that shape.

This fork adds a watchdog at two levels, plus the settings to tune it:

- **Per-child:** `WorkflowAgentEntry.timedOut` and a `"timed-out"` display state
  (`src/workflow/progress.ts`), surfaced as a distinct row and as a count in the completion
  notification (`src/workflow/task.ts`). A timed-out child is a failure, not a skip: no answer
  ever came, and the orchestrator has to be able to tell a degraded review from one the user
  dismissed.
- **Per-run:** a run that hears nothing from the worker for `runStallTimeoutMs` settles `failed`
  with *"Workflow stalled: no progress for 20m00s."* and the worker is terminated. The check is gated
  on **nothing being in flight** (`inflight.size === 0`): a worker awaiting a child is silent by
  design — it posts one `call` and then hears nothing until the answer — so judging silence while a
  child runs would cap every `agent()` at the run window and throw away the per-child (or per-call
  `agent({ stallTimeout })`) patience. Suspended while the run is `paused`, because a paused run
  makes no progress by design.
- **Configuration:** `workflowStallTimeoutSecs` (settings, default 600, `0` = off) is converted to
  the runtime's `stallTimeoutMs`, with the run window at twice the child window; a per-call
  `agent({ stallTimeout })` overrides both.

**`get_subagent_result` resolves `wf_…` ids.** Upstream's tool only knows agents, so the run id
`SubagentWorkflow` hands the model answered `Agent not found` — the run lives in the in-process
`workflowTasks` map, which no tool exposes, and the run's children are excluded from the agent
lookup. The tool now resolves an agent record first, and only falls into the `wf_` branch when the
string names no live agent — a caller-supplied agent `name` may itself begin with `wf_` — and
returns a status payload (`status`, elapsed, done/total, timed-out labels, and the result once the
run settles), or `No workflow run "…" in this session.` for an unknown id. The agent path is
unchanged — a non-`wf_` id resolves exactly as before — and there is deliberately no `wait: true`
mode for workflows. The tool `description`, `promptSnippet` and `agent_id` parameter doc all name
the new id form.

**Durable terminal state.** A tool-launched run persisted nothing: it lived only in the
in-process `workflowTasks` map, so a reload left `get_subagent_result` answering `No workflow
run …` and the outcome unrecoverable. A settled tool-launched run now appends the same
`subagents:workflow` entry the CLI-flag path already wrote — through one `appendWorkflowEntry`
helper both call — and that snapshot now carries the run `id` and the outcome text. `session_start`
rebuilds a terminal-snapshot map from those entries and `get_subagent_result` reads it for a run
the live map no longer has. It is a **parallel** map, not `workflowTasks`: a recovered run has no
control surface, journal or abort handle, and offering it to the fleet's pause/skip/retry keys or
to `resumeFromRunId` would promise a handle that does not exist. A run the transcript shows was
started but never settled — its tool result is the only trace, since the terminal entry is written
only on settle — is reported `status: unknown` / interrupted rather than the stale `running` the
in-memory map used to leave behind.

Files: `src/index.ts` (the `wf_` branch in `get_subagent_result`, the durability entry +
`session_start` rehydration, the setting applier, the stall-option wiring, the timed-out
surfacing) plus `src/workflow/{runtime,progress,task,entry,worker-source,tool-description}.ts`.
The new `get_subagent_result` branch carries the in-code marker. The watchdog hunks do not, and
neither do the durability helpers — `appendWorkflowEntry`, `rehydrateWorkflowRuns` and
`workflowRunStatusView` — nor the purely additive fields and settings rows: each is an additive
block that is the state of our copy rather than a small surgical edit a reader could mistake for
upstream, so marking every changed line would be noise (see the marker convention below).
Covered by `test/workflow-tool.test.ts`
(the `wf_` resolution, the unknown-id error, the unchanged agent path, the settled-run entry, the
`session_start` rehydration, the interrupted run),
`test/workflow-runtime.test.ts` (the per-child watchdog and run-level liveness),
`test/workflow-stall-wiring.test.ts` (setting → runtime seam),
`test/workflow-{progress,task,dialog,render}.test.ts` (the timed-out row; the `workflowEntryData`
`id`/`result` snapshot), and
`test/settings.test.ts` / `test/documented-defaults.test.ts` (the new default).

## Divergence 8 — the durable id and the resume ladder (`pi-packages-jnr7.5`)

Upstream surfaces a subagent's identity as prose, and only on some paths: the background result
printed `Agent ID:` but the foreground result did not, `get_subagent_result`'s
`structuredContent.agentId` echoed the *queried* string rather than the resolved record id, and no
result named the handle the spawn actually assigned. Past the ten-minute record sweep the handle
resolved to nothing at all — so a controller that had dispatched an implementer could not obtain
its durable id a few minutes after it finished, which is exactly the SDD fix loop's observed
failure (the ledger's `agent:` field was unfillable when it was needed). `Agent({ resume })` was
live-only for the same reason: a task review routinely outlasts the sweep, so the fix loop's
resume answered `Agent not found` on every task.

This fork makes identity obtainable on every dispatch result and lets a resume reopen an evicted
conversation from disk. Four edits, Tasks 1–4, plus the wording changes the spec's §1 also asks for:

1. **`identityLines(record)`** — one module-private helper (now exported from `src/identity.ts`;
   see Divergence 9) printing `Agent ID: <record.id>` and,
   when the record has one, `Handle: <alias ?? handle>`. Used at the foreground spawn and error
   returns, the two background result sites, and both reopen arms. The id is the precise record
   key; the handle is the re-derivable one (`task-<sanitized-task-id>-impl`), and a second dispatch
   under the same `name` is silently suffixed (`-impl-2`) — so the handle reported is the
   authority, not the requested name. The helper carries the marker; its **call sites** do not,
   because each is an insertion into an existing upstream result string (see the marker
   convention below).
2. **`resolveResumeTarget(ref)`** — resolves `Agent({ resume })` by exact id first (unchanged
   behaviour), then a live handle or alias, and returns a three-arm union (`record` / `tombstone` /
   `missing`) so the tombstone arm is not swallowed by the missing-ref message. A tombstone match is
   skipped when a live record currently holds the name that entry points at: a successful reopen
   *keeps* its tombstone while the reopened record carries a new id, so a resume by the pre-reopen
   id would otherwise match the stale entry, reopen the same conversation a second time and take the
   handle from the run that already owns it.
3. **`planReopen(entry)`** — the guards every reopen shares (the session file exists; the recorded
   type still resolves without falling back to general-purpose), returning a reason code so the
   mention path and the resume ladder each keep their own wording. Rung 3 of the ladder reopens an
   evicted conversation with `spawnResolved` (background) or `manager.spawnAndWait` (foreground),
   passing `resumeSessionFile` and `reclaim` so the new record takes the handle back; a missing
   session file drops the tombstone, an unavailable type keeps it.
4. **`get_subagent_result` gains a tombstone branch**, placed ahead of the `wf_…` run-id lookup so a
   tombstoned handle wins exactly as a live record does. It answers identity only —
   `structuredContent` `{ agentId: <entry.id>, status: "evicted" }` plus prose naming the reopen
   route — and never spawns. `resolveAgentRef` stays live-only, because `steer_subagent` shares it and
   a tombstone has nothing to steer. The resolved path now reports `record.id` rather than the queried
   alias, and the resolved `handle`; `outputSchema` declares the optional `handle`.
5. **The `resume` parameter's contract** — Spec §1's second half: the schema description (marked)
   and the Agent-tool guideline that names the parameter both gained the reopen clause. The
   parameter accepts an id **or** a handle, and an agent whose in-memory record has been evicted is
   reopened from disk automatically — the result says `resumed from disk` and reports the new
   record's id and handle. The guideline lives inside the `fullAgentToolDescription` template
   literal, which cannot carry a `//` marker, and its mirror in `examples/agent-tool-description.md`
   is pinned byte-identical to the rendered description by `test/tool-description-mode.test.ts` —
   the two are edited together. The README's `resume` row carries the same contract.

Unchanged by design: the ten-minute eviction cutoff, `MAX_TOMBSTONES`, the tombstone's session-scoped
lifetime, and `steer_subagent`'s live-only resolution.

Files: `src/index.ts` — the four edit sites above and the reopen block (both arms) each carry the
marker. The `identityLines` helper site itself moved to `src/identity.ts` and is marked under
Divergence 9.
Covered by
`test/get-result-evicted.test.ts` (the tombstone answer, no spawn, the resolved live identity, the
unknown ref), `test/foreground-result-retrieval.test.ts` (the resolved-path `structuredContent`
shape), `test/agent-resume-handle.test.ts` (rung 2), `test/agent-resume-from-disk.test.ts` (rung 3,
the reopen and its two failures, the stale-id guard against a forked conversation, and the queued
reopen) and `test/agent-mention-wiring.test.ts` (the mention path's
byte-identical refusals). The README's `get_subagent_result` section documents the evicted answer.

## Divergence 9 — the nested dispatch result carries its child's id (`pi-packages-9ghce`)

Upstream's nested result formatter prints the child's output and, for a non-clean run, an outcome
note — never anything that names the child on the dispatch path. So a parent that spawned a child
through its scoped `Agent` tool could not fill a ledger's `agent:` field, could not
`get_subagent_result` it, and could not resume or steer it, even though every one of those tools
is ownership-scoped and id-based and the child was already the parent's to address. The background
nested spawn was the only nested *dispatch* result that printed an id — a fetched live child
reported its own id only to a caller that already held it.

Two edits:

1. **`identityLines` moved out of `index.ts`'s closure into `src/identity.ts`** (Divergence 8,
   item 1, called it "one module-private helper"). It is now imported by both entry points,
   because `src/nested-tools.ts` cannot import from `index.ts`. The move is verbatim — same body,
   same behaviour; the marker gains the `(Divergence 9)` suffix. `src/status-note.ts` is the
   precedent: a helper both entry points need, in its own module.
2. **`formatRecord` emits it on the inline position only** (`src/nested-tools.ts`). A clean
   inline result becomes `Agent ID: <id>`, a blank line, then the output; a non-clean one puts the
   id line directly after the outcome note, so the note still precedes the output. The error
   branch appends the id line, matching the top-level error result (`index.ts:2399`). Deliberately
   unchanged: the `queued`/`running` branch (it already prints `Agent <record.id> is <status>.`),
   the fetched position on a settled record (the parent supplied that id as an argument), and the
   background nested acknowledgement (`Nested agent started in background. Agent ID: <id>`).

Nested children still get no `Handle:` line — it is omitted by construction, because a nested
record carries no `handle` or `alias` (`src/agent-manager.ts:508-520`) — and still leave no
tombstone, so the `@handle` mention namespace and `takenHandles()` are untouched. Ownership
scoping is unchanged: the id is emitted into a result only the owning parent receives.

This divergence's two markers — in `src/nested-tools.ts` and the new `src/identity.ts` — sit
outside `index.ts`, `agent-runner.ts` and Divergence 6's `src/workflow/` pair.

Covered by `test/nested-tools.test.ts` (the inline shapes, the fetched position, and the absent
`Handle:` line) and `test/identity.test.ts` (the helper's own contract). The top-level contract in
`test/foreground-result-retrieval.test.ts` is unchanged and passes untouched.

Unchanged by design: the `@handle` mention namespace, `takenHandles()`, nested records' absence of
handles and tombstones, and the ten-minute eviction cutoff.

## Divergence 10 — subagents run as real `pi` processes in Rex panes (`pi-packages-mol-hx8zk`)

Upstream has no Rex integration of any kind: every subagent is an in-process SDK session created by
`runAgent()`, and the package never spawns a child process. This fork adds a **second execution
path** — inside Rex, each subagent is a real `pi` in its own minimized floating pane — while
leaving the first one exactly as it was everywhere else. Three parts, and the third is the one that
touches upstream code:

1. **`src/rex/`** — a self-contained subtree, entirely ours, so nothing in it can be mistaken for
   upstream: `detect.ts` (is this process a pane candidate, and the `runInRexPanes` setting),
   `pane-target.ts` (whether a pane should exist, and where — or why it cannot), `launcher.ts` (the
   child's spec, files and argv; the `session.new_layer` request), `pane-lifecycle.ts` (create,
   minimize and close, and the queue that serializes them), `pane-bounds.ts` (pane geometry and the
   cascade), `rex-cli.ts` (every `rex` invocation, and the reads a run needs), `pane-run.ts` (one
   run: compose, launch, minimize, watch, settle, close; resume; steer; abort), `session-tail.ts`
   (the child's session JSONL as messages, turns and usage), `pane-session.ts` (`RunHandle` over
   that file) and `child-mode.ts` (what the child `pi` does with the spec: tool scope, turn cap,
   structured output, the result file, self-shutdown).
2. **Child mode in `index.ts`** — the pane's `pi` reads `PI_SUBAGENTS_CHILD_SPEC` at startup, deletes
   the variable, and returns from `installChildMode()` before any root-manager registration runs.
   That is what keeps a child from being a second session: no `/agents`, no scheduler, no widget, no
   completion nudges, no `subagents:ready`, no pane for itself. It keeps the pieces a run needs — the
   nested delegation tools under the same `allowed_subagents` gate, the depth cap carried across the
   process boundary in the spec, the type's tool scope re-expressed through `pi.setActiveTools()` and
   a `tool_call` veto, the turn cap, and the `StructuredOutput` contract.
3. **The `RunHandle` seam** — the manager stops owning the run loop and owns the record instead.
   `runAgent()`/`resumeAgent()` no longer build a session the rest of the package reaches into; they
   produce a `RunHandle` (messages, subscribe, stats, session file, steer, abort, dispose, plus
   optional model/thinking/extension runner), and a `ManagerRunner` (`start`, `resume`, optional
   `close`/`closeAll`) is chosen per spawn. `AgentRecord.session` is a `RunHandle` rather than an
   `AgentSession`, and every consumer — widget activity, fleet list, conversation viewer,
   `get_subagent_result`, `streamToOutputFile`, usage, nested tools — reads that narrower contract.
   The manager gains a `runnerFor` provider (`resolveRunner`, `startWith`, `runnerForRecord` so a
   resume returns to the runner that served the run), a spawn-time `record.invocation` snapshot (a
   pane run has no session the parent can read labels off), `record.paneFallback` with
   `getModalityNote()` in `status-note.ts` (a fallback to in-process is a fact about where the agent
   ran, and it has to outlive the warning), and a propagate-not-swallow `steerSession()` (a steer can
   be refused after it was accepted, which a dropped message makes indistinguishable from delivery).

Smaller consequences in upstream files, all forced by the above: `settings.ts` gains
`runInRexPanes` and its applier; `model-resolver.ts` gains `resolveDefaultModel` (moved out of
`agent-runner.ts`, because the manager resolves the model too); `RunOptions` gains `handle`,
`description` and `rootSessionId`; `skill-loader.ts` gains `findSkillPath` (a pane child is told its
skills by path, where the in-process path preloads their text); `output-file.ts`, `nested-tools.ts`,
`usage.ts` and `ui/conversation-viewer.ts` take the handle type; `agent-runner.ts` keeps the
in-process semantics and reports `paneFallback` through its result.

**Why the seam rather than a second manager.** The alternative — a parallel pane-specific manager —
would have needed its own copies of handles, statuses, pools, queue, tombstones, settle,
notifications, `/agents`, RPC and schedules, and every one of those would drift. One injectable
runner is the smallest change that admits a second execution model, and it is why a pane agent is
steerable from `steer_subagent`, appears in FleetView, and resumes like any other.

**What is deliberately absent.** No `pi --mode rpc` child (the pane must show a session a human can
type into), no in-pane UI of our own, no pane reuse or pooling, no aggregation of a grandchild into
the parent's `/agents`, and no persistence of a pane's block id across sessions.

**No `LOCAL PATCH` markers.** Every changed line of this divergence lives either in `src/rex/` (new
files with nowhere to point) or inside the seam: a type rename and a call-site sweep through the
manager, the runner and every UI reader. Bracketing those would put a marker on a third of the
package and tell a reader nothing they cannot learn from `RunHandle`'s definition and its usages,
which is the same judgement Divergence 7 records for its additive blocks. The behaviour is pinned
instead: `test/rex-*.test.ts` (detection, launcher argv and confinement fixtures, the CLI seam, the
session tail, the proxy session, child mode, the `RunHandle` seam and the end-to-end pane run) plus the
existing in-process suite, which had to keep passing untouched — that suite is the evidence the seam
did not change the path that was already there. Documented in `packages/pi-subagents/docs/rex-panes.md`,
with the setting in README's settings section and a `### Added` entry in the CHANGELOG.

## Divergence 11 — `engines.node` declared in the package manifest

Upstream's `package.json` declares no `engines` field at all, so it says nothing about which
Node the package needs — even though its suite imports `.ts` sources directly and therefore
needs Node 22's type stripping to run.

This repo's Global Constraints require `engines.node` `>=22.6.0` in **every** manifest, and the
package manifests declare that floor — `packages/pi-beads`, `packages/codemode-bootstrap` and this
copy declare exactly `>=22.6.0`. The root manifest declares `>=22.18.0` instead, as do the two
package manifests written since (`packages/pi-superpowers-plus`, `packages/pi-vcs`), because the pi
host's own engines put that floor on the workspace. This copy declares:

```json
"engines": {
  "node": ">=22.6.0"
},
```

Only `package.json` is affected — no `package-lock.json` churn, since `engines` is not a
dependency edge and a frozen install still satisfies the lockfile unchanged. There is no in-code
marker, for the same reason Divergence 1 gives: a JSON manifest has nowhere to carry one,
and the change is visible in the diff.

This is a deliberate departure from the byte-verbatim copy the port otherwise holds to. The
human ruling behind it: the repo-wide node floor governs over verbatim fidelity for this one
file.

## Divergence 12 — inside Rex, a spawn that cannot get its pane fails (`pi-rex-mol-8c3`)

Divergence 10 gave this fork a second execution path, and carried over the shape upstream has for
the first one: "could not run it the way you asked" and "ran it another way" were the same thing.
In three places a pane that could not be built therefore ran the agent **in-process** with a note on
its record — pane creation, a child with no model to name it, and a schema that could not be handed
over — while detection collapsed its four "no"s into one boolean and memoized that boolean, failure
included, for the life of the process. Inside Rex that is a silent downgrade: the caller believes a
pane was created, and the agent it gets is a different agent from the one it asked for.

This fork makes the pane a requirement wherever Rex is the modality, and `undefined` means only the
two things it should — there is no Rex here, or panes are switched off:

- **`src/rex/pane-target.ts`** (`discoverPaneTarget`) answers `undefined` for `outside-rex` and
  `setting-off` alone. It throws for the other two detection reasons (`settings-unreadable`,
  `probe-failed`), for a `REX_SESSION`/`REX_BLOCK` pair that went missing under a memoized "yes",
  and for a block Rex reports no window for. Messages name the cause where there is one — a probe
  that failed says only that it failed, since the same message covers a deadline, a missing CLI and a
  different `rex` on PATH — and they avoid the agent's own vocabulary — nothing "ran", nothing
  "started" — because a caller may be holding the text in
  place of a result. A `default:` arm asserts the reason union is exhausted, so a reason added
  later fails `tsc --noEmit` rather than falling through to in-process.
- **`src/rex/detect.ts`** answers a reason (`RexPaneDecision`) rather than a boolean, and
  `rexPaneDecision` memoizes a *success* only: a probe that overran its 1500 ms ceiling costs one
  spawn, not every spawn until pi restarts. `detectRexPanes` keeps its boolean signature for the
  suites written against it and is documented as the question nothing in `src/` asks.
- **`src/rex/pane-run.ts`** (`createPaneRunner`) throws out of `start()` where it used to call
  `inProcess()`: a `session.new_layer` that failed, a child that could not be given a model, and a
  `schema` the parent could not write beside the prompt. The record settles `error` with
  `startupFailure` set, so a foreground `Agent` call rejects — pi marks a tool result failed when
  `execute` throws, and a returned string cannot fail it — while a background one reports the same
  message through its completion notification. `record.paneFallback` and `getModalityNote()` were
  retired with the downgrade: with nothing left to report, `status-note.ts` would have grown a
  clause it never needs.
- **`src/agent-manager.ts`** (`resolveRunner`, `runnerForRecord`) reproduces a provider's throw as
  a rejection and propagates it, instead of mapping it onto `this.runner`. `this.runner` remains
  the answer only when the provider is absent or answers `undefined`, which is the outside-Rex and
  `setting-off` case. A resume whose record remembers no runner therefore fails rather than
  continuing in another process; the two shutdown call sites use a documented
  `runnerForShutdown` that never asks, because a live outside run is always remembered and a
  shutdown must finish.
- **`src/rex/child-mode.ts`** (`childPaneProvider`) throws for a pane child that cannot place a
  grandchild — a missing `REX_BLOCK`, an unresolved window — and returns `undefined` only for
  `runInRexPanes: "off"`, which it reads first so the hatch never depends on the environment it
  is escaping.

Unchanged by design, and the line the prose has to keep: **outside Rex** — a plain terminal,
`pi -p`, CI, an RPC-driven parent — in-process *is* the modality, no pane was ever possible, and
nothing is said about it.

This supersedes two sentences of Divergence 10: `record.paneFallback` and `getModalityNote()` no
longer exist, and `pane-run.ts` no longer carries an in-process fallback.

**No `LOCAL PATCH` markers.** Every changed line is either inside `src/rex/` — Divergence 10's new
subtree, which carries none for the reason recorded there — inside the `RunHandle` seam that
same divergence introduced (`resolveRunner`, `runnerForRecord`, `childPaneProvider`, the
`runInRexPanes` comment in `src/settings.ts`), or in **`src/memo.ts`**, a file this divergence
adds at the `src/` root: `memoizeSuccess`, the one keep-or-drop rule both memoized questions use
(`src/rex/detect.ts` and `src/index.ts`). None of it is an upstream line a reader could mistake
for upstream. The behaviour is pinned instead: `test/rex-pane-run.test.ts` and
`test/rex-pane-integration.test.ts` (the three spawn failures, foreground and background),
`test/rex-detect.test.ts` (the reason union, the one-probe-per-process memo) and
`test/rex-child-mode.test.ts` / `test/agent-manager.test.ts` (the grandchild and the resume).
Documented in `packages/pi-subagents/README.md`'s choosing-the-path table, `docs/rpc.md` and
`docs/rex-panes.md`, with a `### Changed` entry in the CHANGELOG.

## In-code marker convention

Divergences 3 — the code-mode exposure/namespace/outputSchema changes from Task 6 — 4 — Task 7's
codemode activation delta — 6 — the workflow `args` shape guard, whose two `src/workflow/` files
are fully marked (`docs/pi-subagents-local-patch.md:201`, Divergence 6's Files line) — 7's
`get_subagent_result` branch, whose `wf_` lookup sits inside a tool upstream knows only as an
agent lookup — 8's identity/resume sites (`resolveResumeTarget`, `planReopen`, the `resume`
schema entry, and the reopen block (both arms)) — and 9's nested formatter change, whose two
markers sit outside `index.ts`, `agent-runner.ts` and Divergence 6's `src/workflow/` pair —
**are** marked, because each is a small, surgical edit a future reader could otherwise mistake for
upstream behaviour. Divergence 8 has two deliberate exceptions, both recorded in its section above:
the `identityLines` **call sites** carry no marker of their own (the helper's marker covers them —
each is an insertion into an existing upstream result string), and the Agent-tool guideline line
lives inside a template literal, which cannot carry a `//` marker at all. The rest of Divergence 7
is not: its watchdog hunks and durability helpers are additive
blocks that are plainly this copy's own state (see its section above). Divergence 10 is not marked
either, for the same reason — a new `src/rex/` subtree plus a type rename swept through every call
site (see its section for why bracketing it would be noise) — and Divergence 12 is not either, its
changed lines living in that same `src/rex/` subtree, in the `RunHandle` seam Divergence 10
introduced, and in the `src/memo.ts` file it adds (see its own section) — so the marker list above
stays what it was. The marker is:

```ts
// LOCAL PATCH (pi-packages) — see docs/pi-subagents-local-patch.md
```

A site may append a `(Divergence N).` suffix naming the divergence that introduced it;
`agent-runner.ts`'s Divergence 4 veto markers (`:235`, `:837`) and Divergence 9's two sites do.

Every changed line of such a divergence is bracketed by that comment, and the delta is
recorded in this file under its own heading. Do not reformat, rename, or "tidy"
neighbouring upstream code while marking one.
