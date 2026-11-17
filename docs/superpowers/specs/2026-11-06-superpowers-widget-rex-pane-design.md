# pi-superpowers-plus: the molecule widget in a Rex floating pane — design

Date: 2026-11-06
Molecule: `pi-rex-mol-1n9` (superpowers-workflow)
Inputs: `pi-packages/main/docs/redevelopment/00-context-and-goals.md` §1b and Q12;
`07-pi-superpowers-plus.md` §5 and §9; the live widget code
(`extensions/beads-molecule-widget{,.mjs,-controller.mjs}`); live probes of Rex
`0.0.1793910724-g2e71f8`, api_revision 11 (`rex whoami`, `session.view`,
`session.describe_block`, `api describe session.new_layer`).

> **Amended 2026-11-10.** §1's label (`superpowers-widget`, compared for equality), §5's
> blanked-pane bullet and §9's last bullet are superseded by
> `2026-11-10-pane-title-lifecycle-and-tooling-design.md`: the label is `Superpowers: <topic>`
> matched by prefix, the widget body no longer draws a header row, and an idle widget closes its
> pane after a grace window. Everything else here stands.

## Intent

Rex exists now, and the superpowers widget should feel like it belongs to Rex rather than to a
pi TUI. The human's framing: *"it doesn't fail — I am just trying to create a cool ux now that
Rex is here."*

So this is not a repair. It is a change of home for a surface that already works.

With a workflow running, the tab shows: four subagents as minimized Rex panes, exactly as
today, and **one small floating pane toward the top right** holding the widget. The main pi
session shows no widget. Opening any subagent pane shows no widget either. One widget, in the
whole tab, in a place that is Rex's and not pi's.

The widget stays what it is today: a **status surface**. Nothing is clicked, nothing is
steered from it — *"it's just a status thing. I can converse in the pi session."*

## Scope key: the tab, not the session

One widget **per Rex tab**. In Rex's vocabulary a *session* holds *windows*, and a window is
the tab; a session may hold several tabs at once, each its own working directory, each with its own
widget. `rex whoami --json` carries `session_id`, `window_id` and `block_id`, so "per tab" is a
per-`window_id` fact that every pi process already knows about itself.

Consequence, stated by the human: **a tab with several pi pane splits still gets exactly one
widget.** Any pi process in that tab that is not the owner draws nothing at all — no pane, no
in-TUI widget.

## Goals

1. One floating pane per Rex window carries the widget; **no widget appears in any pi TUI** —
   not the root session, not a split, not a subagent child.
2. Exactly one widget per window, no matter how many pi processes run there, and no matter how
   many subagents they dispatch.
3. The colours are the pi theme's colours, by construction — not a copy that can drift.
4. About **ten lines including the header**, overflow folded away the way the widget already
   folds it (`└── +N more…`), with the pinned rows — the active step and the
   `⏸ Waiting on you` line — always surviving the cut.
5. The pane shows only while a superpowers workflow is active in that tab's workspace
   (today's rule, unchanged); it blanks when the molecule finishes.
6. Everything the widget does today survives: the `bd` query, the multi-worktree guard, the
   Dolt contention gate, the coalescer, the per-turn `agent_start` backstop. **Never a timer,
   never a query at pi startup.**
7. The package suite stays green, with new tests for the renderer, the bridge, ownership and
   geometry; nothing deleted or weakened.

## Non-goals

- **Interactivity.** No clicking steps, no focus-jumping, no keys beyond the terminal's own.
- **Any non-Rex surface.** By the human's direction the in-TUI path is deleted outright, so the
  widget exists only in Rex. The consequence is real and accepted: pi-beads and the in-process
  subagent path still work in a plain terminal, and there the workflow shows no progress at all.
- **A second process language or runtime.** No Rust, no Go, no bundled binary, no new
  dependency — the image pi already runs on is enough.
- **Subagent progress.** The four capsules are pi-subagents' business and stay untouched.
- **Moving `bd` into the pane.** The pane never reads beads.

## Anti-goals

- **Too tall.** A ten-line pane that grows to fifteen has failed, even if every line is true.
- **Wrong colours.** A widget in close-enough colours reads as a foreign object in the tab.
- **A widget that lies.** A frame still on screen after the pi that drew it is dead is worse
  than no widget.
- **Duplicates.** Two widgets in one tab, or one pane plus one in-TUI ghost, is the failure
  this design exists to prevent.
- **A pane that polls `bd`.** It would put the Dolt lock contention back into a second process
  and buy nothing.
- **A surface that demands attention.** It must be ignorable; the pi session remains where the
  work happens.

## Constraints (measured, not assumed)

- **A pane is a floating layer, and only ever a terminal.** `session.new_layer` takes fractional
  `bounds` and a layout whose blocks carry a flavor; at api_revision 11 the only usable flavor
  is `com.superlogical.terminal.shell`. There is no custom-UI block, so the widget is drawn by
  a program printing ANSI to a terminal.
- **`session.view` is the only listing surface,** and it reports layers with fractional `bounds`
  and blocks with `label`, `owner`, `flavor` — and **no cell metrics.** Nothing tells a parent
  how many columns or rows its pane really has.
- **`pi.events` is in-process only.** A separate renderer process cannot subscribe to
  `beads:changed` or `superpowers:phase`; a bridge is required.
- **The theme is available to the parent** as `ctx.ui.theme`, independent of `setWidget`.
- **Blocks can be labelled and are closed by their program exiting** (`exit.on_completion`), the
  pattern pi-subagents already relies on for its panes.

## The design

### 1. Ownership: the pane is the registry

Before doing anything else, a pi process asks Rex whether **this window** already contains a
block labelled `superpowers-widget`, and asks again before every frame it publishes. Found means
it is not the owner: it creates nothing and draws nothing, and the first, read-only form of the
question — asked before the process binds a controller at all — is also what keeps it from
issuing any `bd` query. That single check covers all three duplicate cases the human named —
subagent children (which run in the parent's own window by construction), extra splits in the
same tab, and a second workflow started elsewhere in the tab. The first check is read-only: it
makes no layer, because the pane is born on the first frame there is something to show (§5), not
at pi startup.

A process that bound first and later stood down is the one exception, and it is deliberate: it
keeps its controller and keeps refreshing `bd` on each trigger, because that is what lets it
notice the tab is free and adopt the widget without a restart. Standing down costs it the frames,
not the queries.

There is no lockfile and no stale-lock recovery, because the lock *is* the thing being locked.
When the pane's program exits, the block is gone and the next process may claim. The check runs
on the same triggers as a render, so a pane lost to a crash is re-created on the next turn
rather than waiting for a restart.

Creation is check-then-create-then-verify, and the check is never trusted to stay true: **the
owner re-asserts before every render.** Before each frame it re-reads `session.view`; if its own
block is gone, it re-claims (the pane died, and a fresh one is warranted); if a labelled block
that is not its own exists too, it closes its own and goes silent.

Creation is the one moment two processes are provably racing — both found nothing, so both
created — and it is therefore the one place that needs an ordering rule: the verification read
sees both panes, and the **larger block id** closes its own layer and goes silent while the
smaller one keeps the tab. Rex's ids carry a ULID/UUIDv7 prefix, so lexical order is creation
order and the two processes agree on who gives way without a further round trip; both
directions are tested. Every later check is the other rule — *assert* — where both processes
are provably looking, so a foreign labelled block in our own window simply wins and no ordering
is needed at all.

Each owner also gets its own state directory (`window-<uuid>/<pid>/`), so even a transient
duplicate cannot make two panes watch one frame file and print it twice.

Deliberately not used: `session.own_block`. A client-level claim adds a failure mode (a client
that disconnects mid-run) without adding a guarantee the label check does not already give.

*Consequence worth naming:* if a subagent pane is the first process in the tab to pour a
molecule, the subagent's process owns the widget. That is the cheap rule, and it is correct —
the widget renders the workspace's molecule, not the process's — so it stands.

### 2. Creation and geometry

The owner creates one layer in its own window: bounds starting near the top right (a working
default of `[0.63, 0.02, 0.36, 0.35]`), `focus: false`, one block labelled
`superpowers-widget`, whose `options.command` is the renderer (below) with `cwd` set to the
workspace root and `exit.on_completion`.

Height is the one thing fractions cannot express, and the map from a fractional `bounds` height
to terminal rows is not guaranteed to be a pure scale — a layer border or a snapped rect adds a
constant. So the height is **solved, not scaled**: measure rows at the initial bounds, resize to
a second bounds height, measure again, and solve the line through the two points for the fraction
that yields exactly ten rows. Two `resize_layer` calls, three measurements, and the third lands
on ten unless the mapping is not affine at all — in which case the closest result stands. Each
`SIGWINCH` drives the next measurement, and a resize that never reports is a failed calibration
rather than an infinite wait.

Width is not calibrated at all: the renderer reports its own `cols`, and the owner renders to
that width. This also means the widget truncates exactly once, at the width it is actually
displayed at, which is what the current `moleculeWidgetLines(state, width, theme)` already
does — the pure renderer needs no change but a `maxLines` parameter (ten for the pane, fifteen
stays the default the existing tests pin).

On a later window resize the renderer reports new `cols`/`rows` on `SIGWINCH` and the owner
re-renders and re-calibrates — bounded, and coalesced with the existing change coalescer so a
drag-resize cannot storm the state directory.

### 3. The feed: a state file and a handshake

State lives under a directory owned by exactly one process —
`$TMPDIR/pi-rex/widgets/window-<uuid>/<pid>/` — which the owner creates before launching the
renderer. Per owner, not per window, so a duplicate pane can never watch someone else's frame.
Two files, each written atomically (temp file + rename):

**`frame.json` — owner to pane.** `{ version, seq, cols, pid, close, lines: [ansi…] }`.
`lines` are the widget's rows, already styled with the live theme and already truncated to
`cols`. `pid` is the owner's; `close` is the teardown signal.

**`geometry.json` — pane to owner.** `{ seq, cols, rows }`, written on start and on `SIGWINCH`.

The pane is therefore a *dumb printer*: it needs no `bd`, no theme object, no molecule
knowledge, no formatting rules. The owner keeps rendering with the real theme — `accent`,
`text`, `muted`, `warning` resolved by `theme.fg(...)` — which is how the colour requirement is
satisfied permanently rather than approximated.

A file plus `fs.watch` is chosen over a unix socket deliberately: no listener lifecycle, no
connect/retry state machine, the last frame is inspectable when something goes wrong, and a
crashed owner leaves evidence rather than a dead socket.

### 4. The renderer

`packages/pi-superpowers-plus/pane/widget-pane.mjs` — plain ES modules, shipped in the package's
`files`, **not** an extension entry point, and adding no dependency.

The interpreter is resolved, not assumed. On this machine pi is a bun-compiled binary, so
`process.execPath` is `pi` itself — `pi script.mjs` starts an agent rather than running a
printer, while `BUN_BE_BUN=1 <pi> <script.mjs>` runs it (measured); under an npm install the
same line would be Node. One small resolver therefore picks the argv: a `node`-shaped
`process.execPath` runs the file directly, a bun-compiled host runs it with `BUN_BE_BUN=1`. Both
branches are unit-tested with injected values, and the renderer's own tests run on both
runtimes — `fs.watch` coalescing and `SIGWINCH` delivery are exactly what the pane depends on
and they are not identical across the two.

Its whole job: watch `frame.json`; on change, clear, home, and print `lines`; clamp any line
wider than `cols` defensively; write `geometry.json`; on `SIGWINCH` rewrite `geometry.json`; on
`close: true` exit; and — for honesty — poll the owner's `pid` every five seconds and, once it
is gone, print a final `Superpowers: session ended` line and exit, which `exit.on_completion`
turns into a closed block.

Rejected alternatives: driving the pane with `rex send` keystrokes (the payload travels as typed
input — echo and line-editing hazards for a status surface), and running a second `pi` in the
pane (a whole agent process to draw ten lines).

### 5. Lifecycle

- **Born** on the first frame there is something to show — the same trigger set the widget has
  today: `beads:changed`, a non-empty `superpowers:phase`, or the per-turn `agent_start`
  backstop. Not at pi startup.
- **Blanked** when the molecule finishes and the workspace has no other active molecule. *Amended
  2026-11-10:* a blank widget no longer stays as an empty pane — the pane closes after a four-
  second grace window cancelled by the next frame, and the next frame with content re-creates it
  (§1.4 of `2026-11-10-pane-title-lifecycle-and-tooling-design.md`). The grace exists so
  back-to-back pours do not flicker.
- **Closed** on `session_shutdown` (the owner writes `close: true`), and self-closed by the
  renderer if the owner dies without saying goodbye.
- **Never reclaimed across processes.** The block ids are deliberately not persisted, so no later
  pi process "reclaims" a pane it did not create: one left behind by a hard kill is the human's to
  close, exactly as with pi-subagents' panes. That is not in tension with §1's rule that a lost
  pane is re-created by the tab's processes — that re-creation is *within* a live session and it
  is the label check that does it: the owner re-reads `session.view` on the same triggers as a
  render, finds no block labelled `superpowers-widget` in its own window, and makes a fresh pane.
  Nothing is remembered between processes; a process finds its pane by asking, or it makes one.

### 6. What the owner keeps

Everything the widget does today, unchanged in substance: the workspace-scoped
`bd list --type molecule --label ws:<key>` probe, `bd mol current --json` per root, the
`pickWorkspaceMolecule` selector, the multi-worktree guard, the additive lock, the contention
gate with its cooldown and one forced probe per user turn, and the coalescer. The workspace key
still comes from `git rev-parse --show-toplevel` and is still the molecule's scope; the Rex window is only
the *dedupe* key. Only the surface changes: instead of `ui.setWidget(...)` the controller writes
`frame.json`.

### 7. Removing the in-TUI path

`ui.setWidget("beads-mol", …)` and its `render` path are deleted, along with the widget factory
in the adapter. The adapter keeps exactly what the pane needs: the controller lifecycle, the
theme from `ctx.ui.theme`, the workspace key probe, and the Rex window identity from
`rex whoami --json`.

No fallback branch is added for "Rex not available": pi-rex's posture is Rex-only, so a branch
that cannot run in practice is a branch that cannot be tested.

A pane that cannot be created — Rex probe failed, `new_layer` refused, renderer would not start
— logs a single clear warning per session and is not retried in a loop. **No in-TUI fallback,
and no hard failure of the workflow:** the widget is a status surface, and the work it reports
on must not stop because the report cannot be shown. This is the one place this design softens
the repo's hard-fail posture, and it is deliberate: hard-fail is for dependencies the work needs,
not for a dashboard.

### 8. Tests

- **Renderer** (`pane/widget-pane.mjs`): frame in, exact clear/home/print bytes out against a
  fake stdout; defensive width clamp; `close` exits; a dead `pid` ends the pane honestly;
  `SIGWINCH` rewrites geometry.
- **Bridge**: claim decision from an injected `session.view` (no label → owner; label → silent);
  post-create verification and the re-assert rule; `new_layer` argument shape (label, bounds,
  `focus: false`, `command`, `exit.on_completion`); the two-point calibration solve; teardown
  writes `close: true`.
- **Dedupe interleaving**: two processes racing to claim end with one pane — one creates while
  the other verifies, and the larger block id (the loser, whichever order the two verify in)
  closes its own layer and is silenced.
- **Runtime resolver**: a node-shaped and a bun-compiled `process.execPath` produce the two argv
  shapes.
- **Calibration**: an affine rows/fraction map with a non-zero constant lands on exactly ten
  rows; a non-affine map stops at the closest result within the two-resize budget.
- **Yes/no contract test**: the package registers no `setWidget` — the in-TUI widget cannot come
  back by accident.
- **Unchanged and must stay green**: the pure renderer's 15-line default and every existing
  widget, controller, contention-gate and widget/formula-coupling test, plus a new
  `maxLines: 10` case proving pinned rows survive the smaller cut.

### 9. What is left to the builder

- Exact default bounds and how they feel at common window sizes; whether the layer should be
  lowered while a pi TUI has focus (not asked for — default is in front).
- The redraw strategy inside the renderer (full clear versus diffed lines) — whatever does not
  flicker on a slow terminal.
- Cleaning up stale state directories, and whether the final "session ended" line is worth
  keeping (the five-second poll interval is the design's answer, not a knob to rediscover).
- ~~Where the pane's label reads best: a human-facing `superpowers` label versus the
  `superpowers-widget` the dedupe check keys on.~~ **Settled 2026-11-10:** the label is the
  human sentence `Superpowers: <topic>` and ownership matches that prefix within our own window;
  see `2026-11-10-pane-title-lifecycle-and-tooling-design.md` §1.
