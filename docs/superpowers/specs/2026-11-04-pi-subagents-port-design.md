# pi-rex: port pi-subagents — design

Date: 2026-11-04
Molecule: `pi-rex-mol-6mb` (superpowers-workflow, poured in the pi-rex database)
Feature inventory: `pi-packages/main/docs/redevelopment/06-pi-subagents.md`

## Intent

pi-rex is the new home for the tightly-coupled cluster of four extensions. Two are
already in (`codemode-bootstrap`, `pi-beads`, 2026-11-03). This spike lands the third:
`pi-subagents`, the vendored fork of `tintinweb/pi-subagents` (v0.19.0 base) that every
superpowers skill dispatches through — `Explore` for broad read-only hunting, and
implementers/reviewers/verifiers in the SDD loops, including the `fix-loop.js`,
`wave-parallel.js` and `final-review.js` workflow scripts.

This is a **port**, not a redesign: 27,266 lines of `src` and 123 test files come across
as they are. Five things change, all of them consequences of decisions taken here: the
Rex-pane failure posture, the pane's geometry, the `watchExit` timeout classification,
one small refactor, and one flaky test's headroom. Five beads travel with the code and
close in pi-packages.

## Goals

1. `packages/pi-subagents/` in pi-rex behaves as it does in pi-packages, with its full
   suite green (`biome check` + `tsc --noEmit` + `vitest run`, 123 files).
2. pi-rex's root grows what the package needs: the `pi` manifest entry, `croner` and
   `nanoid` mirrored into root `dependencies`, the dep-mirror gate's first non-vacuous
   run, and the package gate discovering a third package.
3. Inside Rex, a subagent that cannot get a pane **fails loudly** instead of silently
   running in-process. Outside Rex, in-process remains the ordinary path.
4. A pane that is un-minimized is a **readable terminal**, not a 42%-wide sliver.
5. Every bug fixed here has a test that fails before and passes after; every carried bead
   resolves in pi-rex and closes in pi-packages with a reason naming its successor.

## Non-goals

- No jj conversion of `worktree.ts`. It stays git, verbatim (human decision: done after
  the pi-superpowers-plus port, no bead — the item is tracked there).
- No UI drop. AgentWidget, FleetView, ConversationViewer, the workflow card/dialog/menu,
  scheduling, `@` mentions, cross-extension RPC and memory all come across and stay
  reachable (the trim was measured at 5,308 src + 9,832 test lines and declined).
- No bump of `@earendil-works/*` devDeps (stay 0.99.1) or of the `>=0.99.0` peer floor,
  even though the machine runs pi 1.5.0. Carrying the drift is a port decision; closing
  it is a separate spike.
- No conversion of this package's scripts to `node --test`. The gate composes whatever a
  package declares, so vitest/biome/tsc stay.
- No changes to pi-packages beyond closing beads.

## Anti-goals

- **A quiet downgrade.** Any path that, inside Rex, discovers it cannot run an agent the
  way the stack promises and runs it another way without failing, is a failure of this
  spike — that is the posture change, restated as a prohibition.
- A silently weaker test suite. Deleting a suite, weakening an assertion, or
  quarantining a package needs a reason and a bead id. Where this design *does* delete a
  tested surface (`paneFallback`), §6.1 says exactly what replaced it.
- A port that improves behaviour in passing, so the two repos can no longer be diffed.
- Two `pi-subagents` registrations in one session (install stays manual and sequential).

## Constraints

- **Hard stack**: pi + beads + rex, no fallbacks for missing tooling at repo level. The
  package's internal fallbacks are ported unchanged *except* where §6 changes them.
- **VCS**: pi-rex is a jj-backed repo (`main` + `feat/init`); work happens in `feat/init`,
  commits via `jj commit` plus the `wt` re-attach step, exactly as the 2026-11-03 port did.
- **Node 22** (`mise.toml`); the package needs ≥ 22.6 for TS type stripping in tests.
- **Registry reachable**: `@earendil-works/*@0.99.1`, `vitest@4.0.18`, `@biomejs/biome@2.4.14`,
  `croner@10`, `nanoid@5` all resolve (verified 2026-11-04). The package's `npm ci` is
  therefore viable in CI.
- **`~/.pi/agent/settings.json` is not touched.** The human installs pi-rex and removes
  pi-packages' entries by hand.

## 1. What the human decided

These are not the builder's to revisit:

| Decision | Answer |
|---|---|
| Trim or carry? | **Carry everything.** The trim sheet (UI trio, workflow UI, scheduling, mentions, RPC, memory = 19% of src) was declined: the settings already have off switches, and every drop is a redesign decision. |
| Inside Rex, pane creation fails | **Hard error on the `Agent` call.** "If we can't create a pane, something is seriously wrong — this whole repo banks on Rex." |
| Outside Rex (plain terminal, `pi -p`, CI, e2e) | **In-process, as the ordinary path** — not a fallback, because there is no pane to be had. Refusing there would delete the test suite and CI. |
| `runInRexPanes: "off"` | **Kept** as an explicit escape hatch. A deliberate user choice is not a fallback. |
| Pane legibility | Curiosity, not a blocked decision — so the fix is geometry, not a dashboard: a bigger pane, which un-minimizes to something readable. |
| `worktree.ts` / jj | **Carry the git code as-is.** No bead; the human converts it after pi-superpowers-plus. |

## 2. What lands in pi-rex

`packages/pi-subagents/` — carried verbatim:

- `src/` — 64 files, 27,266 lines: `index.ts` (4,608), `agent-manager.ts` (1,905),
  `agent-runner.ts` (1,373), `workflow/` (12 files, ~5,800), `rex/` (7 files, 4,204),
  `ui/` (10 files), the three companion tools, agent types, custom agents, model
  resolution, invocation config, nested tools, prompts, output files, structured output,
  memory, skill loading, scheduling, mentions, RPC, `worktree.ts`.
- `test/` — 112 suites at `test/*.ts` (~44,000 lines), 8 in `test/e2e/`, 3 perf suites, 166
  tracked files in all with benches and `test/fixtures/` including the fake-Rex harness.
- `examples/` — `agent-tool-description.md` (byte-pinned by a test) and the five
  `examples/workflows/*.js` (all executed by tests).
- `docs/{workflows,rpc,rex-panes}.md`, `README.md`, `CHANGELOG.md`, `CONTRIBUTING.md`,
  `SECURITY.md`, `AGENTS.md`, `LICENSE`.
- `package.json`, `package-lock.json`, `biome.json`, `tsconfig.json`, `vitest.config.mts`,
  `.gitignore`, `.npmignore`, `.pi/agents/auditor.md` (a test fixture).

**Not carried:** `media/demo.mp4` + `media/screenshot.png` (8.3 MB; `package.json`'s
`image`/`video` keys already point at upstream GitHub URLs) and `.github/` (the package's
own CI + FUNDING — repo CI is the authority here, and its stale `compat-floor-pi` job at
0.84.0 contradicts the `>=0.99.0` peers).

Repo-level changes:

- Root `package.json` → `pi.extensions` gains `./packages/pi-subagents/src/index.ts`
  **after** the pi-beads entries (codemode-bootstrap stays first; it activates `codemode`
  for everything loaded after it, and `get_subagent_result`/`steer_subagent`/
  `SubagentWorkflow` are codemode-only).
- Root `package.json` → new `dependencies`: `croner ^10.0.1`, `nanoid ^5.1.16`. Typebox
  stays peer-only with `"*"` (host-provided; `pi-packages-s77l`'s shape).
  This makes `scripts/ci/check-deps-mirror.mjs` non-vacuous for the first time.
- `scripts/ci/package-gate.test.mjs` → the real-repo assertion re-pins to
  `['codemode-bootstrap', 'pi-beads', 'pi-subagents']` (sorted).
- `scripts/ci/manifest.test.mjs` → it deep-equals the exact `pi.extensions` array and
  asserts in a comment that order past `[0]` is not load-bearing. This design makes order
  after the pi-beads entries load-bearing (pi-subagents' tools are codemode-exposed, so it
  must load after the activator), so both the expectation and the comment change. The root
  `npm test` fails until they do.
- **No root install is added.** pi installs a package's `dependencies` when it installs an
  npm or git source (`docs/packages.md`, "Declare dependencies"), so the root mirror is
  what a `pi install git:…` consumer resolves; a local checkout resolves `croner`/`nanoid`
  from `packages/pi-subagents/node_modules`, which the gate's own `npm ci` creates. No root
  lockfile, no new CI job.
- `docs/pi-subagents-local-patch.md` — the divergence record comes across from
  pi-packages, so the 28 in-code `// LOCAL PATCH (pi-packages)` markers keep a live
  target. The marker *text* is carried verbatim: it is provenance, and rewriting 28
  markers across the tree is churn no test would catch.
- The `pi` manifest gains no `skills` entry (the package ships none) and no theme/prompt.

## 3. Behaviour change 1 — inside Rex, a pane that cannot be built is an error

Three places currently answer "run it in-process instead":

1. **`src/index.ts`, `getPaneRunner()`** (~line 633). Today it returns `undefined` for
   four different reasons, and `undefined` means the `AgentManager` uses the in-process
   runner. Split them:
   - `rexTerminalMarkers()` false (no `REX_SESSION`/`REX_BLOCK`, or stdout is not a TTY)
     → `undefined`. Unchanged: this is "there is no Rex here".
   - setting is `"off"` → `undefined`. Unchanged: the escape hatch.
   - **everything else** — markers present but `rexPanesEnabled()` false (probe failed),
     a missing id, or `resolveWindowId()` returning nothing → **throw** with the reason.
2. **`src/rex/pane-run.ts`, `createPaneRunner()`** — three downgrades become errors:
   - `:253` `could not get a pane (creating it failed)`
   - `:519` `could not be given a model for its pane`
   - `:538` `could not be handed its structured-output schema (…)`

   `inProcess()` (`:206-220`) and `PaneRunDeps.fallback` (`:172`) go with them. The
   resume path already refuses (`:889` `the pane … could not be created; the agent was not
   resumed`) and is the model for the new messages: name the agent/label, name the
   reason, and say the agent did not run.

3. **`src/agent-manager.ts`, `resolveRunner()`** (~:801-820) — the downgrade's other
   half, and the one that would still swallow a throw from (1). Its contract today is
   *"Never rejects… a spawn that could not answer this question must still run —
   in-process, which is the path that always works"*, and it implements that by catching a
   provider's throw and by mapping a rejected promise onto `this.runner`. Invert the last
   two cases: a provider that throws or rejects fails the spawn. `this.runner` stays the
   answer only when `runnerFor` is absent or returns `undefined` — which is exactly the
   outside-Rex and setting-off case from (1). Without this, (1)'s throw is swallowed one
   frame later and nothing changes.
**Two things this change must also fix.** Each is a place where "not being able to ask"
is still indistinguishable from "the answer is no":

- **The detector answers a boolean, not a reason.** `src/rex/detect.ts`'s `detectRexPanes()`
  returns `false` for no markers, setting `"off"`, `loadSettings()` throwing, *and* a
  `rex whoami` probe that overran its 1500 ms ceiling — and `rexPanesEnabled()` memoizes
  that one boolean per process. The split in (1) is therefore a change to detection's
  contract (it must say *why*), and §3.1's three-way split must be fed by it. Shape is the
  builder's; the distinction is not optional.
- **The memo caches failure.** One transient probe timeout would fail every later `Agent`
  call in the session until `/new`. So: cache a *success*; re-probe after a failure.

**Consequence — `paneFallback` and `getModalityNote()` lose their only subject.** With no
downgrade left inside Rex, and nothing to report outside it (in-process *is* the ordinary
path there, and `status-note.ts`'s own doctrine is that no surface grows a clause it never
needs), the field is unreachable. So: remove `record.paneFallback` (`types.ts`,
`agent-runner.ts`, `agent-manager.ts:1091`), remove `getModalityNote()` and its two call
sites (`index.ts:219`, `index.ts:3325`), and replace `test/status-note-wiring.test.ts`'s
cases with cases pinning the three new error messages. The same posture reaches beyond
that file: `paneFallback` is asserted in `test/rex-pane-run.test.ts:243,647,662` and in a
whole `describe` plus the `inProcessStub` helper in `test/rex-pane-integration.test.ts`
(`:327-341`). Those become error-message assertions — convert, never delete — under the
same "no silently weaker suite" rule as everything else. **This supersedes what was agreed
in chat**: bead `1q1ez` (surface the note in the widget and fleet detail) dissolves,
because the silent downgrade it described can no longer happen. The alternative — keeping
the field alive by labelling every non-Rex spawn — was rejected: in a plain terminal that
clause is on every result the parent reads.

Error text is the builder's to word; what it must carry is: which agent, that it did not
run, and why.

**Where it surfaces.** Two different sites, two different existing contracts — and one of
them needs a small addition:

- **Before the run exists** (no runner, or no pane target): the throw happens in
  `startAgent()` *before* `record.promise` is assigned, which is exactly the shape of the
  worktree-startup failure (#179). `awaitStartup()` rejects, so the `Agent` tool call fails
  for a foreground **and** a background spawn — the `Agent` tool awaits startup either way
  — and a *queued* spawn lands as `status: "error"` plus the completion notification.
- **Inside the run** (pane creation, model, schema): `runner.start()`'s rejection settles
  the record as `status: "error"`, which a background spawn reports through the
  notification. A foreground caller must not receive that as a result string — pi only
  marks a tool result failed when `execute` throws, so a returned diagnostic reads to the
  parent model as "a subagent ran and told me this" (the exact failure #179 closed). So
  `startAgent`'s error path sets `record.startupFailure` when the run died with no
  `record.session`, and `spawnAndWait()` rethrows it.

A test must pin all three surfaces — tool rejection (both modes), queued record error, and
foreground rethrow — so "no silent downgrade" cannot regress into "no answer".

**Two more roads to the in-process runner must close too.** The posture is a prohibition,
not a one-site fix:

- **A pane child's own children** — `src/rex/child-mode.ts`, `childPaneProvider()`. It
  returns `undefined` for a missing `REX_BLOCK`, for `resolveWindowId()` finding no window,
  and for the user's `"off"`. Inside a pane child, Rex is present by construction, so the
  first two are errors and only `"off"` is the escape hatch.
- **A resume.** `agent-manager.ts` `runnerForRecord(record) ?? this.runner` (`:1403`,
  `:1507`, `:1853`, `:1889`) hands any record without a remembered runner to the
  in-process runner — a record rehydrated from disk, or a queued one whose resume was
  replaced. A record that ran in a pane must never resume in-process: re-derive the
  modality the way a spawn does, and fail if the pane cannot be made (the resume path
  already does exactly this at `:889`).

**The docs must follow the code.** Five carried passages state the behaviour this design
removes: `README.md:247-255` (the "choosing the path" table and the in-process sentence),
`docs/rpc.md:50`, `docs/rex-panes.md:77` and `:153`, and `CHANGELOG.md:11`. They are
carried as-is in §2 and corrected here — shipping documentation that promises a quiet
downgrade is the anti-goal wearing a different hat. The divergence record
(`docs/pi-subagents-local-patch.md`) gains the posture change as a new numbered
divergence.

## 4. Behaviour change 2 — pane geometry

`src/rex/launcher.ts` creates the pane (`session.new_layer`) and then minimizes it
(`session.set_layer_state`). The bounds given at creation become the pane's real bounds
for its whole life, so un-minimizing a capsule yields a 42%-wide, 12%-tall terminal —
prompt line and status line, nothing else. That is the reported symptom.

New geometry (from `PANE_ORIGIN [0.55, 0.08]`, `PANE_SIZE [0.42, 0.12]`, `PANE_STACK 6`,
`PANE_STEP_X 0.005`, `PANE_STEP_Y 0.14`):

```
PANE_ORIGIN   [0.40, 0.05]
PANE_SIZE     [0.55, 0.50]
PANE_STACK    6
PANE_STEP_X   0.008
PANE_STEP_Y   0.03
```

Create-then-minimize stays (capsules keep the layout clean); only the rectangle changes.
The new test is the invariant the old code never had: for every lane `0..PANE_STACK-1`,
`x + w <= 1` and `y + h <= 1` — "fits inside the window" — plus a lower bound on both
dimensions so a future edit cannot quietly shrink back to a sliver. The capsules settle
and give their slot back exactly as today (`paneBoundsForIndex` contract unchanged).

12%-height capsules also make the *steering* gate worth a look (`rex send` +
`send-key enter`), but that is unchanged: steering is by block id, not by pixel.

## 5. Behaviour change 3 — `watchExit` stops calling a healthy run unreachable

`src/rex/pane-run.ts` `watchExit()` (~:1054). `rex wait … --for 30000ms --json` on a
still-running child exits **1**, empty stdout, stderr `Error: wait timed out after 30s:
context deadline exceeded`. Today that falls through `replyBody()` (no `exit_code`) and
`readProcessState()` (`last_exit: null` = running, but read as "no answer") into the warn
branch, so **every pane run longer than 30 s prints a false "could not be reached"
warning**. The run itself settles correctly from the result file; only the warning is
wrong.

Fix: classify the wait result before warning.

- non-zero exit **and** empty stdout **and** stderr matching
  `/wait timed out|context deadline exceeded/i` → normal window expiry. Keep the
  `readProcessState()` fallback read (its `last_exit` still wins when present), but never
  warn on `last_exit: null`; loop.
- A genuine failure (non-timeout error, or the fallback read also failing) with no pane
  gone signal → warn, once, as today.

Tests: the fake-Rex harness answering `wait` with the timeout-error shape must produce no
warning and still settle from the result file; a genuine connection error with a failing
fallback read must still warn.

## 6. Change 4 — the two carried beads (a refactor and a decision)

- **`12gcd` — split the pane lifecycle out of `launcher.ts`.** `src/rex/launcher.ts` (831
  lines) holds pure value-in/value-out builders *and* ~200 self-contained lifecycle lines
  (create/minimize/close, the serializing create→minimize queue, the process and capture
  readers). Move the lifecycle to `src/rex/pane-lifecycle.ts`; keep the public names the
  runner imports (`launchPane`, `minimizePane`, `closePane`, `CloseResult`, `PaneDeps`)
  importable exactly as today — re-export from `launcher.ts` so the move is mechanical and
  the tests do not change. No behaviour change; `launcher.ts`'s header then tells the truth
  about being builders only.
- **`8w1ek` — `requestedThinking` seeding: keep it.** A spawn whose invocation named no
  level seeds `requestedThinking` from the resolved model, so an agent whose pinned level
  pi clamps renders `thinking: high (asked max)` rather than only the clamped level. That
  is more truthful and matches the intent of upstream #182. No code change; the CHANGELOG
  entry stays; close the bead with the decision.

## 7. Behaviour change 5 — the stall-watchdog flake

`test/workflow-runtime.test.ts` > "does not fail a run whose only child is long but silent
to the parent" uses `runStallTimeoutMs: 50` against a worker whose cold start measures
15–35 ms locally and exceeds 50 ms on a 2-core saturated runner (2 failures in 20 CI runs).
The test accidentally measures worker boot latency.

Fix (option A from the bead): `runStallTimeoutMs: 500`, child `sleep(2000)`,
`stallCheckIntervalMs: 50` — the window stays far shorter than the child, the intent
survives, and the cost is ~2 s. Keep the sibling test that pins the
constructor→seed ordering. Verify by running the suite repeatedly (≥20×, in parallel with
the rest) with zero failures.

## 8. The suite must not depend on the ambient Rex

`detectRexPanes()` reads the *process* environment and `process.stdout.isTTY`. Under
today's silent-downgrade posture, running `npm run check` from inside a Rex pane made
suites that boot real sessions take the pane path and quietly fall back; under §3 that
becomes a hard error. The pin is **one mechanism, not twenty edits**: `test.env` in
`vitest.config.mts` clears `REX_SESSION`/`REX_BLOCK`, plus a scratch agent dir whose
`subagents.json` says `runInRexPanes: "off"`. The three suites that legitimately exercise
detection (`rex-detect`, `rex-pane-integration`, `rex-cli`) keep their own injected-deps
seam and the `resetRexPanesMemo` test hook, so a global pin cannot blind them. Verify by
running the full suite **from inside a Rex pane** and asserting no panes are created and
nothing fails.

## 9. Bead migration

New in pi-rex, each linked `discovered-from` to `pi-rex-mol-6mb`, each carrying the
original's title/description/labels/type:

| pi-rex bead | from | what it is |
|---|---|---|
| pane bounds are unreadable (42% × 12%) | 00 §Q11 user feedback | geometry fix + the fit test (§4) |
| `watchExit` misreads `rex wait` window timeout | `pi-packages-ywf8o` | §5 |
| split the Rex pane lifecycle out of `launcher.ts` | `pi-packages-12gcd` | §6 |
| stall-watchdog test flakes on a saturated runner | `pi-packages-jt0nv` | §7 |

Closed in pi-packages with a reason naming the successor — and, per Q8, no cross-repo link
is possible, so the close reason is the only bridge:

- `ywf8o` → pi-rex watchExit bead
- `12gcd` → pi-rex lifecycle bead
- `jt0nv` → pi-rex stall bead
- `1q1ez` → **dissolved**: the silent in-process downgrade it wanted surfaced is removed
  by design (§3)
- `8w1ek` → **decided**: keep the seeding (§6)

`pi-packages-s77l` (root typebox in dependencies) is already closed and does not recur:
pi-rex declares host-provided packages peer-only.

## 10. Verification

1. `npm test` at the repo root — package-gate self-test, then `--all`: three packages
   discovered, three suites run, none quarantined.
2. `node --test scripts/ci/check-deps-mirror.test.mjs` and
   `node scripts/ci/check-deps-mirror.mjs` — passes non-vacuously with `croner`/`nanoid`
   mirrored, and still fails on a missing mirror (its suite proves that).
3. `cd packages/pi-subagents && npm ci && npm run check` — biome, `tsc --noEmit`, and all
   123 test files green (112 at `test/*.ts` + 8 e2e + 3 perf); `test:coverage` unchanged
   (no thresholds).
4. The five change-specific proofs: pane-failure errors (§3, unit + fake-Rex), the bounds
   fit invariant (§4), no-warning-on-timeout and warn-on-real-failure (§5), the lifecycle
   split with tests untouched (§6), and 20× stall-watchdog repeats (§7).
5. The suite run **from inside a Rex pane** (§8): no panes created, nothing failing.
6. actionlint on the repo's `.github/workflows/ci.yml`.
7. Live smoke, human-in-the-loop, in a scratch `PI_CODING_AGENT_DIR` (no settings edit):
   (a) from a plain terminal, an `Agent` spawn runs in-process and says nothing about it;
   (b) from inside Rex, a run longer than 30 s produces no `could not be reached` warning
   and its un-minimized pane is readable; (c) inside Rex with the probe made to fail, the
   `Agent` call fails with the reason instead of running in-process.
8. The final proof is the human's install.

## 11. Calls made while porting (check these while reading)

1. **`media/` and `.github/` are not carried** (§2). The images are already referenced by
   upstream URL, and the package's CI job contradicts the peers we ship.
2. **DevDeps stay at 0.99.1 and the peer floor at `>=0.99.0`** while the machine runs pi
   1.5.0. Recorded as a known gap with its own follow-up, not as part of a port.
3. **Name and version stay** `@tintinweb/pi-subagents` 0.19.0 — the same provenance call
   pi-beads made by staying `@abix5/pi-beads`. Renaming is a later decision.
4. **`LOCAL PATCH (pi-packages)` marker text carried verbatim**, with the divergence doc
   ported beside it so the pointer resolves.
5. **`paneFallback`/`getModalityNote` are deleted** and `1q1ez` dissolves with them — a
   correction to what was agreed in chat, argued in §3.
6. **`worktree.ts` is carried as git** and `worktreeIsolation` keeps its `true` default,
   so pi-rex behaves as pi-packages does today (including the jj/`git worktree` hazard 02
   §2 names). The human converts it after pi-superpowers-plus.
7. **vitest/biome/tsc stay the package's declared scripts**; the gate composes them and no
   suite is converted to `node --test`.
8. **The carried docs are corrected, not carried verbatim** (README, `docs/rpc.md`,
   `docs/rex-panes.md`, CHANGELOG, plus a new numbered divergence entry): five passages
   describe the quiet downgrade this design removes.
9. **Detection gains a reason and keeps only successes in its memo** — a sub-decision of
   the posture, taken here so a transient `rex whoami` timeout fails one spawn rather than
   the whole session.
10. **The ambient-Rex pin for tests is one global mechanism** (`vitest.config.mts` `env` +
    a scratch agent dir), not a per-suite edit, with the detection suites keeping their
    own seam.

## 12. What is left to the builder

- **Task order**: root wiring before or after the package copy, and whether the first
  commit lands the package green-but-unwired.
- **Exact wording** of the three pane-failure errors and of the `watchExit` warning.
- Whether `launcher.ts` re-exports the moved lifecycle symbols or the runner's import site
  is updated instead (re-export is recommended; tests then stay untouched).
- The precise bounds numbers within the §4 shape (the five constants are a starting
  point), and how loud the fit test's floor is.
- How a workflow `agent()` child's pane failure surfaces through `SubagentWorkflow`
  (the run-level `failed` path vs a thrown tool error) — the same posture, but the
  workflow runtime's error surface needs its own test.
- `runInRexPanes`'s row survives unchanged: the setting is `"auto" | "off"`, there is
  deliberately no `"on"`, and `"auto"` keeps meaning "panes wherever Rex answers" — the
  only change is what happens when it answers and the pane then cannot be built.
- The PLAN shape: how many task beads, and whether the package copy is one commit or one
  per area (the 2026-11-03 port landed scaffolding and both packages in one commit).
