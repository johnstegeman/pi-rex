# Pane title, pane lifecycle, pour vars and isolated workspaces — design

Date: 2026-11-10
Molecule: `pi-rex-mol-x2x` (superpowers-workflow)
Beads: `pi-rex-rko` (the widget pane names itself with the widget's first line),
`pi-rex-ve8` (`beads_mol_pour` cannot take a topic containing a comma),
`pi-rex-gfu` (isolation: create the workspace through `djo` so hooks run and ignored files are
copied)
Inputs: `docs/superpowers/specs/2026-11-06-superpowers-widget-rex-pane-design.md` (the pane this
amends); the live pane code (`pane/pane-bridge.mjs`, `pane/widget-pane.mjs`,
`extensions/beads-molecule-widget{,.ts,-controller.mjs}`, `pane/pane-layout.mjs`);
`packages/pi-beads/src/index.ts` (`molPour`, `molKeyToId`); `packages/pi-subagents/src/workspace.ts`;
`bd show rex-config-qvy` in `Projects/_ai/rex-config`; live `rex api list` / `rex api describe
session.set_block_label` on the running Rex.

## Intent

Three pieces of work the human wants in one PR, none of them a repair of something broken:

1. **The pane's title is redundant.** It says `superpowers-widget` while the widget's own first
   row says `Superpowers: <topic> · <Phase> · 3/7`. The title should carry the topic and the body
   should stop repeating it — *"its literally fine, i just think the current pane title is
   redundant, so moving the first line from the widget to become the title is nice fit-and-finish"*.
   The title is `Superpowers: <topic>`: the phase is dropped, not moved.
2. **A finished workflow leaves an empty pane behind.** From the same smoke test: *"the floating
   pane should close when the widget has nothing to show"*. The pane should go away and come back
   by itself when a workflow starts again. This was originally recorded as a second ask on `rko`
   and now rides along in this change.
3. **Two tooling warts hit live this session.** `beads_mol_pour` cannot take a topic containing a
   comma — this design session hit it on its first pour — and an isolated agent's workspace has no
   dependency tree, so a gated subagent cannot run `npm test`.

## Goals

- The pane's visible title reads `Superpowers: <topic>`, and the widget body draws no such row.
- The ten-row budget is still ten rows: the row the header gave up becomes a content row.
- Exactly one widget per Rex tab still holds, including under a raced double-create, with the new
  ownership key pinned by tests.
- Nothing to show ⇒ the pane leaves the tab within a grace period; the next workflow's first frame
  brings it back with no pi restart.
- `beads_mol_pour` accepts a topic containing a comma, and a comma-bearing string `vars` fails
  with a message that explains itself instead of quoting bd.
- An isolated agent's workspace gets the repo's post-start hooks and ignored-file payload when
  `djo` is configured, and behaves exactly as it does today when it is not.

## Non-goals

- **A second surface.** No in-TUI widget comes back; the pane is the only place the widget exists.
- **Making the pane interactive.** No clicking, no keys, no steering.
- **A config switch for the grace period.** One number, chosen here, not a knob.
- **Adopting `djo switch`.** It is the bug the `rex-config` workaround exists for, and its fix is
  in unmerged PR tjarvstrand/dojjo#2. Nothing here builds on it.
- **`djo remove` in teardown.** Teardown stays `jj workspace forget` + `rm`, which needs no `djo`.
- **Reinstalling dependencies for every agent in every repo.** The install lives in *this* repo's
  hook, where the human put it.

## Anti-goals

- **Two panes in one tab.** The whole point of the ownership rule; a title that changes must not
  weaken it.
- **A pane that flickers.** Closing on empty must not turn a two-second gap between pours into a
  visible flash.
- **A widget that lies.** A frame on screen after its owner is dead, or a title that outlives the
  workflow it names.
- **A spellable-in-two-ways var format.** The string and object forms must derive byte-identical
  `--var` flags, or the dry run and the real pour diverge.
- **Isolation that fails because a tool is missing.** An absent `djo` must be silent, not an error
  at spawn time.

## Constraints (measured, not assumed)

- **The block label is the registry key.** `pane-bridge.mjs` finds its pane by scanning
  `session.view` for a block whose `label` equals the bridge's `label` (`labelledBlocks`, the
  `block.label !== label` comparison), and every process in the tab uses exactly that comparison to
  decide "someone else owns this tab". A label that varies per process needs a matching rule that
  varies the same way.
- **The block label is also what the human reads as the pane's title.** That is the premise of the
  bead, and the human confirmed it in describing the redundancy ("the current pane title").
- **`session.set_block_label` exists** (`rex api list`), takes `{ session_id, block_id, label }`,
  and caps the label at 128 characters. So a live pane can be retitled; there is no need to close
  and re-create it when the topic changes.
- **`session.view` reports `label`, `owner`, `flavor()` per block and no title.** The label is the
  only human-facing string a block has at api_revision 11.
- **The pane is a dumb printer.** It never reads beads and never knows the topic; anything the
  title says has to come from the owner, which is where the render already happens.
- **`molPour` splits `vars` on `,` unconditionally** and pushes one `--var` per fragment, and
  `molKeyToId` repeats the same split for the dry run. `bd mol pour --var` is repeatable
  `key=value` with no quoting and no file form.
- **`djo` 0.2.2 on this machine, with the wrapper-layout bug** (`rex-config-qvy`): `djo switch`
  creates the workspace and then dies; `djo hook` works but writes its logs one level above the
  wrapper. `jj workspace add` + `djo hook post-start` + `djo remove -y` is the known-good shape.
- **`djo copy-ignored` reads `.worktreeinclude` as literal top-level paths, no globs.** A nested
  `packages/*/node_modules` cannot be named there, so copying cannot substitute for installing.

---

# Part 1 — the pane's title, and the pane's exit (`pi-rex-rko`)

## 1.1 The title is the label, and the label is a prefix-keyed registry entry

The owner sets the block's label to the human sentence:

```
Superpowers: <topic>
```

`<topic>` is what `topicFor(state)` already yields. There is no phase and no `done/total`; the
human's instruction was explicit — *"you can just remove the phase from the title and make it
Superpowers: <topic>"*.

Ownership stops being an equality test and becomes a **prefix** test:

```
const WIDGET_LABEL_PREFIX = "Superpowers: ";
```

`labelledBlocks()` matches any block in **our own window** whose label starts with that prefix.
That keeps the property the design exists for: two processes in one tab with different topics —
after a second pour, or one process mid-`bd update` — still see each other's widget, so exactly one
pane survives. Every rule built on `labelledBlocks` is unchanged in shape:

- `mayOwn()` — nothing prefixed in our window means this process may own a widget.
- `claimByCreate()` — after creating, re-read the view; if a rival prefixed block exists, the
  larger block id closes its own layer and goes silent. The two directions stay tested.
- `claimFrom()` — a prefixed block that is not ours wins; ours gone means claim again.

*Accepted consequence, stated rather than discovered later:* the label prefix is now the only
discriminator visible in `session.view`. A subagent pane whose description begins with
`Superpowers: ` would be read as a widget, and the widget owner would stand down. pi-subagents
labels its panes with the task description; the collision is unlikely and the failure is "no
widget", not "two widgets", but it is a real narrowing of the key and belongs in the ownership
section, not in a comment nobody reads.

## 1.2 The bridge takes the title from the frame

The pane is created on the first frame there is something to show, and that frame already knows the
topic. So the title rides with the frame:

```
publish(lines, title?)      // both may change; both are applied before anything is drawn
```

The bridge keeps the last title it applied. Before a create it uses it as the block's `label`; for
an existing pane whose title differs, it calls `session.set_block_label` **once per change**. A
frame that carries no title keeps the previous one — the pane never loses its name to a render that
forgot to pass one.

Two details, both about not lying:

- **Overlong topics are clamped** to the 128-character cap on our side (ellipsis at the end), so a
  topic never makes the relabel call fail.
- **A failed relabel is one warning, never a stand-down.** The pane keeps its old title and keeps
  drawing; the widget is a status surface.

Three more rules, all of them about the bridge and the pane agreeing on one name:

- **Renames are serialised.** Two frames published in the same tick each want a title, and two
  `session.set_block_label` calls in flight at once can land in either order — Rex may apply the
  older one last, leaving the pane showing a title the bridge has already moved past, after which
  re-publishing the newer one sends nothing. Each rename queues behind the one before it, so the
  last title asked for is the last one sent.
- **A refused rename is retried.** The bridge names the pane before the reply arrives, so a failure
  that left the new name in place would keep the shown title and the bridge divergent for the life
  of the process. The previous name goes back on a failure, and the next frame carrying that title
  tries again.
- **A title that is the bare prefix is no title at all.** A molecule with no topic yet titles as
  `Superpowers: ` alone, which Rex's trim would store as the bare registry key — a name no process
  can see. That is refused, and the refusal is in the bridge (`setLabel`); the two callers that
  offer a title — the wiring, before the claim that may create the pane, and `publish` with the
  topic it drew for — skip that one shape through `namesTopic`, so a widget without a topic keeps
  the birth label and never spends the process's single warning on a rename nobody asked for.

The extension's `Surface.publish(lines)` grows the title argument; the controller passes the title
it derived from the same molecule state it rendered, so title and body can never describe two
different molecules.

## 1.3 The header row leaves the renderer

`moleculeWidgetLines()` stops emitting the `Superpowers: … · <Phase> · <done>/<total>` row. It is
not hidden behind an option: the in-TUI path was deleted in the 2026-11-06 design, the pane carries
the title, and a header nothing can draw is a branch nothing can run.

Consequences, all deliberate:

- Every row the function returns is a content row, so the header no longer takes one of the
  `maxLines` slots: the pane's `maxLines: 10` holds ten widget rows where it used to hold nine plus
  a header, and the pane gains that row without growing. The `+N more…` tail still costs one line on
  overflow, exactly as today, so the pane still totals ten rows either way.
- The `allDone` branch — `✓ Superpowers: <topic> — finished` — becomes an **empty body**. With the
  title already naming the topic, a one-line body repeating it is the redundancy this change
  exists to remove, and "finished" is exactly the state whose pane should go away (§1.4).
- The `done/total` fraction no longer appears anywhere. **Settled:** the human asked for the title
  `Superpowers: <topic>` and nothing else, so the fraction is dropped with the phase rather than
  moved into the title. The per-step rows still carry the progress.

The rows' existing pinned-row behaviour, the `+N more…` tail and the width truncation are
untouched.

**An empty body is never a frame.** The controller asks the surface to retire whenever the body it
would publish has no rows, and that is one condition, not three: the clean-not-found path, an
all-done molecule (`allDone` now renders nothing), and a state that resolves to zero rows all arrive
at `surface.idle()`. Publishing an empty array is not a publish at all — it draws nothing, creates
nothing, and does not cancel a pending retirement. The rule the pane's birth already followed
tightens to match: **a pane is born on the first frame that has a row**, never on an empty one.

## 1.4 Nothing to show ⇒ the pane leaves, and comes back by itself

Today an empty widget writes an empty frame: `surface.clear()` on the controller's clean-not-found
path, and the pane stays on screen showing nothing. New rule: **an idle widget retires its pane
after a grace period, and the next frame with content re-creates it.**

**Bridge side.** `clear()` becomes `retire()`, which:
1. does nothing when this process owns no pane (a process that owns nothing has nothing to retire,
   and the tab stays free for whoever draws next);
2. writes the goodbye frame — `close: true` — so the renderer exits and `exit.on_completion` closes
   the block, which is what removes the label from `session.view`;
3. closes the layer through the owned-layer path as well (`session.close_layer`), because the pane
   leaving is the property we promise and the goodbye frame alone relies on the renderer being
   healthy;
4. stops the frame watcher, **deletes `frame.json` and `geometry.json`**, **returns the feed to its
   unopened state so the next create re-arms the watcher**, **forgets the last report the owner was
   told about** (`reported = null`, the dedupe key that decides one re-render per report), drops
   `own`, and leaves the process able to claim again — no latch, no `abandoned` flag. The
   re-creation is then the ordinary path: the next `assert()` finds no prefixed block and calls
   `claimByCreate()`, whose `open()` starts watching again.

The controller-facing name is `Surface.idle()` — it takes the place of the `surface.clear()` call in
`render()`'s clean-not-found branch — and `retire()` is the bridge primitive it reaches.

The two deletions in step 4 are not housekeeping. A fresh renderer reads `frame.json` as it starts,
so a `close: true` frame left behind would end the next pane the instant it was born; and
`geometry.json` is the dead pane's size — a line through a point the new pane was never at, whose
row count a calibration then reads as the pane's own. Retire completes inside the owner's frame
queue, so both unlinks always land before the frame that re-creates the pane, and the renderer
already tolerates having no frame to read — that is its state before the first publish. `seq` keeps
counting across panes within one process; only monotonicity matters, and a fresh file starting at a
larger number is still monotonic.

**`create()` performs the same hand-back, not only `retire()`.** A pane also vanishes without a
goodbye — a renderer crash, the human closing the floating block — and `claimByCreate()` is the one
place every comeback passes through. So create deletes `geometry.json` and resets `reported` before
it asks for the layer: a retire is only one of the two ways a pane comes back, and the next
calibration must not read the previous pane's rows either way. (The file names and their removal
live in `pane-protocol.mjs`, beside `writeFrame`/`writeGeometry`: `FRAME_FILE`, `GEOMETRY_FILE`,
`removeFrame()`, `removeGeometry()` — one home, so the bridge never spells them out.)

Three resets belong to the same step, and all are invisible in a test that stubs the feed until the
pane is actually re-created:

- **The watcher.** `open()` starts the geometry watcher on its first call only, so a retire that
  stopped it without reopening the feed would leave the re-created pane permanently deaf: no
  `geometry.json`, no `SIGWINCH` repaint, and every calibration pass timing out on a report that
  never comes. Retire therefore reopens the feed, and the comeback watches it again.
- **The calibration origin.** `calibrate()` solves from the height it believes the pane is at, and
  `create()` puts every new layer at the default `bounds`. A comeback that kept the previous pane's
  solved height would solve a line from a point the pane is not at, and a realistic slope lands it
  on the minimum: a pane one or two rows tall. Create resets that height to `bounds[3]`.
- **The re-render dedupe key.** `reported` is the last report the owner was told about, and reports
  are compared by what they say rather than by their `seq` because a fresh renderer's counter starts
  again. A comeback at the same bounds writes a report byte-identical to the dead pane's last one, so
  a key left set would swallow it and the owner would never repaint at the pane it just made. The key
  goes with the file, in `forgetGeometry()`.

**Extension side.** The grace timer lives here, not in the bridge. The bridge is documented as
having no timers, and that property is worth keeping: it is what makes it testable with an injected
`exec` alone. The wiring file already owns a task queue (`createTaskChain`) and a clock
(`OWNER_GRACE_MS` uses `Date.now()`), so it also owns "idle long enough":

- `surface.idle()` arms a timer for `IDLE_GRACE_MS = 4000`; the timer body enqueues
  `reassert({ fresh: true })` followed by `retire()`, so a pane that changed hands in the meantime
  is not retired out from under its new owner.
- `surface.publish(lines, title)` cancels any armed timer before it queues its frame.
- After a retire, `ownsPane` is false, so the next publish's `reassert()` performs a real
  `assert()` (the 250 ms verdict cache is only ever reused for an `owner` verdict) and the pane is
  made afresh.
- Retiring is not abandoning: `abandoned` stays false, so a later frame can always create.

**Why 4000 ms.** Back-to-back pours are the case that motivates a grace at all — a workflow that
finishes and is re-poured is a second or two, not ten. Four seconds covers a re-pour and a
`bd update` that briefly empties the query, and is short enough that a finished workflow's pane is
gone before the human looks twice. One number, in the wiring file, next to the reason.

**What the human sees.** Workflow finishes (or the molecule is closed): the pane holds its last
state for four seconds, then vanishes. Pour again inside the grace: nothing happens at all. Pour
again after it: the pane comes back on the next `beads:changed` frame — a new layer, a fresh
calibration, no restart.

**Interaction with the existing lifecycle.** `session_shutdown` drains the queue and closes
whatever pane this process owns, as now; a pending grace timer is cancelled on shutdown rather than
racing the close. The renderer's five-second owner-pid poll still covers the case the grace does
not: an owner killed without a goodbye.

## 1.5 Ownership section, stated once

The registry key is the **`Superpowers: ` label prefix within our own window**, and nothing else.
Restating what that implies, because the title change makes the registry key human-behaviour
dependent for the first time:

- A block labelled `Superpowers: <topic>` in our window means "a widget is here"; ours is the one
  whose `block_id` we created.
- Creation is check-then-create-then-verify with the larger block id giving way; every later check
  is _assert_, where a foreign prefixed block simply wins.
- `session.own_block` remains deliberately unused: a client-level claim adds a disconnect failure
  mode without adding a guarantee the prefix check does not give.
- Relabelling is the owner's alone (`set_block_label` on `own.blockId`), and it never changes who
  owns: the prefix is what other processes read, and it does not change when the topic does.
- **A pane with no prefix is nobody's widget** and is left alone — which is what keeps pi-agents'
  panes, and a human's own shell, out of the registry.

## 1.6 Tests for Part 1

- **Claim, prefix:** a block labelled `Superpowers: foo` in our window makes a second process
  silent; a block labelled `superpowers-widget` (the old constant) no longer does; a foreign
  prefixed block makes the owner close its own layer. Both racing orders of the double-create,
  now with two *different* topics, still end with exactly one pane.
- **Relabel:** a publish whose title differs calls `session.set_block_label` once with the exact
  text; an identical title calls it zero times; a 400-character topic is clamped to 128 characters
  and still relabels.
- **Retire:** idle → grace → `close: true` frame plus `session.close_layer`; a publish inside the
  grace cancels it and no close is written; idle with no pane calls nothing; an empty publish neither
  creates a pane nor cancels a pending retire; a publish after a retire re-creates (one `new_layer`,
  the new label is the new title, and the geometry watcher is live again — a `geometry.json` write
  after the comeback reaches `onGeometry`).
- **Renderer:** the header row is gone (the existing header assertions are rewritten, not deleted);
  a finished state renders zero rows; `maxLines: 10` yields ten widget rows when the view fits, and
  the pinned row and the tail still survive the smaller cut as they do today.
- **Yes/no contract:** the package still registers no `setWidget`, and `PANE_ROWS` is still 10 with
  exactly one ten-row frame.

---

# Part 2 — `beads_mol_pour` takes a topic with a comma (`pi-rex-ve8`)

## 2.1 The shape

`vars` accepts **an object** as well as the string:

```
vars: string | { [key: string]: string }
```

An object maps 1:1 onto repeated `--var key=value` flags, so a comma needs no escaping and no
quoting convention has to be invented. The string form stays, unchanged, for `topic=foo,owner=bar`.

## 2.2 One parser, two callers, and a message that explains itself

A single helper turns the parameter into `string[]` of `key=value` fragments, and **both** the real
pour and `molKeyToId`'s dry run take that array — the parity requirement is not enforced by a
second copy of the splitting logic but by there being only one.

Rejections, all before `bd` is called:

- A string fragment with no `=` fails with a message that names the fragment in full, says that
  commas separate pairs, and shows the object form as the way to pass a comma. The model that hits
  this sees why, not bd's `invalid variable format 'PR flow'`.
- An object value that is not a string fails naming the key (`vars.topic must be a string, got
  number`), because `--var` cannot carry anything else.
- An empty or absent `vars` stays legal: a formula with no variables is a real case.

Splitting a fragment on its **first** `=` keeps `topic=a=b` working, as it does today.

## 2.3 Tests

- The object form with a comma in the value reaches `bd` as exactly `["--var", "topic=a, b"]`, and
  the dry run derives byte-identical `--var` flags (the test that fails if the two paths diverge).
- The string form with a comma-bearing value is rejected before any `bd` call — the stub records
  zero invocations — and the message names the fragment.
- A non-string object value is rejected by key.
- `topic=foo,owner=bar` still produces two flags.
- A fragment with two `=` splits once, at the first.

---

# Part 3 — isolated workspaces run the repo's hooks (`pi-rex-gfu`)

## 3.1 What changes, and what does not

`createWorkspace()` keeps `jj workspace add <path> --name <name> -r @-` as the create path. After a
successful add, and before the workspace is returned, it makes two **optional** calls in the new
workspace directory:

1. `djo hook post-start` — runs whatever the repo configured under `[hooks.post-start]` in
   `.config/wt.toml`. In this repo that becomes `djo copy-ignored --from main` **and**
   `npm install` (§3.3).
2. `djo copy-ignored --from <source>` — carries the `.worktreeinclude` payload across, where
   `<source>` is **the workspace `createWorkspace` was called from**, derived by matching
   `jj workspace root` against `jj workspace list` (`-T 'name ++ "\t" ++ root ++ "\n"'`): the
   caller is the line whose root is the caller's root, never a literal name `main` and never
   "the first line". `--from` takes a workspace name, and pi-rex ships into repos whose primary
   workspace is called something else; a hardcoded `main` would make every isolated spawn in
   those repos log a warning and copy nothing. Deliberately not the ` (current)` marker the
   human-facing listing prints: jj 0.46 prints no marker at all, so a marker-keyed reader
   answers "unknown" for every caller there and silently skips every copy. A detail of that
   listing is load-bearing: a name jj printed quoted is unquoted before use — `my feature`
   reaches `djo copy-ignored` as one argument, not as a quoted spelling that names no
   workspace. A source that cannot be derived skips the copy silently — there is nothing to copy
   from, which is not a failure.

`djo switch` is not used at all: `rex-config-qvy` shows it dying in the wrapper layout on the
installed 0.2.2, with the workspace half-created, and its fix is unmerged. The two calls above are
the same workaround `rex-config` itself runs.

## 3.2 Optional means silent, and failure means a warning

- **Probe once per process:** `djo --version`. Not found, not executable, or non-zero ⇒ both calls
  are skipped and nothing is said. `djo` is the human's tool, not pi-rex's dependency, and an
  isolation that errors because a tool the package never required is absent would be a
  regression — this is the spec's non-goal.
- **Either call failing is a warning, never a failed spawn.** A hook that exits non-zero or a copy
  that cannot read the parent leaves the agent with an unprepared workspace, which is exactly the
  state isolation has today; it must not fail the agent the workspace was made for.
- **Generous timeouts, different for the two.** `djo hook` runs `npm install` in this repo, so it
  gets the same order of magnitude a real install needs (120 s, recorded as a constant with that
  reason); `copy-ignored` gets a short one (15 s) because it moves a handful of files.
- **Why the hook and then the copy, rather than only the hook:** a repo whose post-start hook does
  something else entirely (generate files, start a service) still needs the ignored payload, and a
  repo with no `[hooks.post-start]` at all still gets its `.worktreeinclude` entries. A repo whose
  hook *also* copies — this one does — pays one redundant, idempotent copy of a few files. That is
  the cheaper mistake than a missing `.env`.

## 3.3 This repo's hook

`.config/wt.toml` gains an install, beside the copy:

```toml
[hooks.post-start]
copy = "djo copy-ignored --from main"
install = "npm install"
```

That is the human's decision: *"we can add npm install to the hooks for this repo"*. The cost is
one dependency install per isolated workspace — seconds on a warm cache, longer cold — and it is
the thing that makes `npm test` runnable inside an isolated agent, which is the bead's acceptance
criterion. `.worktreeinclude` is untouched: it lists only `.env` files, and nesting makes
`node_modules` unnameable there, which is why the install exists at all.

The two keys are written as a plain table because that is how a repo declares them, not because the
order means anything: `djo` 0.2.2 starts a post-start table's keys **concurrently** (measured on one
fixture — three `sleep 1` hooks declared `zzz`/`aaa`/`mmm` all started within 3 ms), so a name that
sorts after the copy buys no ordering. What a concurrent start does need is that the hooks touch
nothing in common, which here is true: `copy` writes the `.worktreeinclude` payload (the repo-root
`.env` files) and `install` writes root `node_modules`. A hook that had to run after another would
have to be a single command.

## 3.4 Teardown stays as it is

`forgetWorkspace()` keeps `jj workspace forget` + `rm`. `djo remove -y` would also work, but it
runs teardown hooks, and a teardown hook that touches the parent wrapper is a side effect an agent's
short-lived workspace has no business triggering; the bead asked the question and this is the
answer. The asymmetry is deliberate and gets one line in the docs: **post-start hooks run, teardown
hooks do not.**

## 3.5 Docs

- `packages/pi-subagents/README.md` and `docs/…` where isolation is described: an isolated
  workspace inherits the repo's `djo` post-start hooks and `.worktreeinclude` payload when `djo` is
  on `PATH`, and is a bare `jj workspace add` copy when it is not — with "run your install" as the
  named fallback.
- The `isolation` tool/agent description says the same in one clause, because that is where a model
  or a human decides whether to ask for isolation.
- `documented-defaults.test.ts` is the gate that keeps the wording married to the code; whatever it
  pins gets updated with the rest.

## 3.6 Tests

- An injected `exec` that answers `djo --version` with 0 records `djo hook post-start` and
  `djo copy-ignored --from <source>` **in that order and in the new workspace's directory**.
- A missing `djo` (non-zero version probe) records no `djo` calls at all and still returns a
  workspace — and says nothing.
- A failing hook (non-zero) still returns the workspace, and says one warning.
- `jj workspace add` failing before the djo calls still forgets the half-made registration, exactly
  as today.
- The e2e isolation test (`workspace-isolation-e2e.test.ts`) gains a fake `djo` on `PATH` so the
  ordering and the silence are pinned against the real spawn path, not only the stub.
- The copy is called with the caller's workspace name, and a repo whose workspace is not `main` still
  copies (the test renames it). `jj workspace list` is read through its template form (`name` and
  `root`, no marker) and matched against `jj workspace root`; its quoted names are unquoted, so a
  caller in a workspace called `my feature` hands `djo copy-ignored` the name rather than its quoted
  spelling, and a sibling named `a (current) b` is not mistaken for the caller. A listing that
  cannot be matched — or whose roots name no caller — skips the copy and says nothing. No test
  premise pins the ` (current)` marker: jj 0.46 prints none, and a suite that asserts it fails on
  the version CI installs.

## 3.7 The skill that taught the failing call

`skills/brainstorming/SKILL.md` tells the model to pour with `vars: "topic=<topic>"` — the exact
shape that fails on a comma, and how this session hit the bug — and `skills-contract.test.mjs` gates
that wording. The example moves to the object form (`vars: { topic: "<topic>" }`), and the tool's
`vars` parameter description (`pi-beads/src/index.ts`) says "an object, or comma-separated key=value
pairs". A skill that keeps teaching the broken call is the other half of this bead.

---

## What is left to the builder

- Whether the label clamp is an ellipsis, a hard cut or a middle elision at 128 characters — pick
  whatever a Rex title bar does not make look broken.
- What the pane's title reads during the grace window: it keeps the last title it had, which is the
  only cheap honest answer, but it is worth a look on screen with a real topic.
- The exact redraw on re-create: the new layer starts at the default bounds and re-calibrates, so
  the first frame after a comeback is at the fallback width — the existing geometry report is what
  fixes it, and it is worth confirming it does not visibly flicker.
- The wording of the two `djo` warnings, and whether the 120 s hook timeout is right on a cold
  npm cache (measure once; if it is not, the constant's comment changes, not the design).
- Whether `install` is the hook name that sorts correctly for `djo`, or whether the copy must be
  declared after it. Measured in one fixture, not assumed.
- Cleanup noticed on the way: `PANE_ROWS`'s doc comment is duplicated in `pane-layout.mjs`; the old
  `superpowers-widget` constant should not survive in prose that now means something else.

## Calls I made (check these while reading)

1. **The title is the label; ownership matches a `Superpowers: ` prefix within our window.** The
   alternative — `session.own_block` as the registry — was rejected in the 2026-11-06 design and
   nothing here changes that.
2. **`done/total` disappears with the phase.** Settled, not open: the title is exactly
   `Superpowers: <topic>` as instructed, and the fraction does not come back anywhere.
3. **The header is deleted from the renderer, not hidden behind an option.**
4. **A finished molecule renders an empty body**, which is what lets §1.4 close the pane on it.
5. **4000 ms grace, in the wiring file, not a setting.**
6. **`djo` detection is `djo --version` once per process; no new setting selects the path.** Present
   means used, absent means silent.
7. **pi-rex runs the hook *and* the copy-ignored**, accepting one redundant idempotent copy in this
   repo, rather than trying to detect whether the hook already copies.
8. **`npm install` goes in this repo's `[hooks.post-start]`, not into pi-rex.** Other repos decide
   for themselves, and pi-rex never installs anything.
9. **Teardown keeps `forget` + `rm`; no `djo remove`.** Post-start hooks run, teardown hooks do not.
10. **`vars` keeps both forms.** The object is the comma-safe one; the string stays for the simple
    case and rejects a comma-bearing fragment instead of truncating it.
11. **Empty means idle, everywhere.** One condition at the Surface boundary (no rows ⇒ `idle()`),
    and an empty `publish` neither creates a pane nor cancels a retire. This came out of the builder
    check: without it a finished molecule would have published `[]` and kept resurrecting the pane.
12. **Retire reopens the feed and create resets the calibration origin.** Both were latent bugs the
    builder check found; re-creating a pane is now routine, so they are in scope rather than later.
13. **`djo copy-ignored --from` takes the caller's workspace name, derived, not `main`.**
14. **The brainstorming skill's pour example moves to the object form**, and the tool's parameter
    description with it — a skill that teaches the failing call is half of ve8.
