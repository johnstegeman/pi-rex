# Changelog

All notable changes to pi-superpowers-plus are documented here.

Format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/).
Versioning follows [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

---

## [Unreleased]

### Changed

- **The molecule pane names itself after the molecule, and leaves the tab when it has nothing to
  show.** The pane's title is `Superpowers: <topic>` — the widget's first row moved into the title,
  with the phase dropped rather than kept — so the body spends its ten rows on content, a finished
  molecule renders no rows at all, and an empty body is never published as a frame (the controller
  asks for idle instead). Because the label *is* the ownership key (any block in our own Rex window
  whose label starts with `Superpowers: `), the title travels with the frame that produced it: a
  pane is born already inside the registry, a changed topic relabels the live block instead of
  re-creating it, and a title that would not carry the prefix is refused with one warning rather
  than renaming our own block out of the key — which would have left the next claim free to put a
  second pane in the tab. A title is clamped to Rex's 128-character label limit, so a long topic
  ends in `…` instead of failing to be set. A pane also lives only while there is something to
  show: a body with no rows means idle, the pane retires after a four-second grace unless a frame
  arrives first, and the grace is a deadline rather than a countdown — further empty renders do not
  restart it. The next frame with content claims a fresh pane, with its geometry watch live again
  and its height re-solved from the bounds it is really at, so a comeback is not the two-row pane a
  stale calibration would have given it.

- **`set_phase` is a direct tool call, never part of a codemode script.** The three SDD prompt
  templates introduced it in prose and switched to "from a codemode script" in the next line, so
  models merged the call into the script and pi answered `ReferenceError: set_phase is not
  defined` — 54 times in a 21-day session sweep, 39 of them in task-reviewers. Every template now
  marks it as its own call, and `agent-templates/verifier.md` and `code-reviewer.md` gain the
  "reaching the beads tools" note the prompt templates already carried (verifiers resolved 90
  `bd` calls through bash rather than the compact tools).

- **`finishing-a-development-branch` finishes without surprises on a jj repo whose GitHub history
  is squash-merged.** Option 2 offers one PR shape — push the branch's real commits and let the
  forge squash them, because a tip squashed locally is a sibling of the old one and a rebase-merge
  of that pair is how this repo grew divergent commits — and it names the merge as the human's.
  A new Step 8 runs after they say the PR merged: `jj-finish-audit pair` proves tree identity
  before anything is deleted, `jj-finish-audit state` prints the cold-start inventory, and the
  workspace is reported and handed off instead of removed.

- **The package speaks jj, not git.** pi-rex runs on jj — a wrapper directory holding a bare git
  store, with one colocated jj workspace per checkout — so every workflow instruction now names
  jj: `jj workspace add` and `jj workspace root` for `git worktree add` and `git
  rev-parse --show-toplevel`, `jj commit -m` for `git add -A && git commit`, `jj bookmark set` plus
  `jj git push -b` for the branch-and-push pair, `jj git fetch` + `jj rebase -b @ -o main@origin`
  for `git pull`. The isolation skill is renamed `using-git-worktrees` →
  **`using-jj-workspaces`**, and `wave-parallel` gives each wave item its **own** workspace instead
  of N agents committing into one shared checkout — under jj that would snapshot all of them into a
  single `@`, so the parallel model is re-expressed rather than verb-substituted. `review-package`,
  `fix-loop` and `sdd-workspace` shell out to `jj` and **record change ids, never commit shas**: an
  amend rewrites a commit id, so a sha-based BASE would not survive the fix round it was recorded
  for, while a change id does. The two extensions that discover a root (`beads-molecule-widget`,
  `formula-seed`) probe `jj workspace root` and `.jj/repo` and stay advisory on failure. The
  ignored-file gap a fresh workspace has is documented in `using-jj-workspaces` rather than left to
  a git command, and a new `scripts/ci/no-git.test.mjs` fails on any git invocation reintroduced
  into the skills, the agent templates, the extensions or the SDD scripts.

- **Worktrunk is retired; `djo` replaces it, and the no-git guard now covers the whole repo.** The two
  human-only git lines the entry above kept are gone: `.config/wt.toml` keeps its filename (dojjo reads
  it) and now carries `[hooks.post-start] copy = "djo copy-ignored --from main"` with no `[post-remove]`,
  because dojjo forgets the workspace itself. The workspace skills name `djo switch`, `djo remove` and
  `djo copy-ignored --from main` where they used to name `wt`, `.worktreeinclude` is named as the file
  that decides what a copy brings in, and `jws` is described as the human's shim — not something an
  agent runs. `scripts/ci/no-git.test.mjs` scans every package's `src`, `test`, `extensions`, `pane`,
  `skills`, `agent-templates` and `scripts`, plus the root `package.json`, `mise.toml`, `.gitignore`,
  `.worktreeinclude` and `.config`, for a `git` or `wt` invocation; nothing is allowlisted by file. The
  occurrences that still name a real `git` binary are allowlisted one by one, each with the reason: a
  fixture that needs git's object plumbing to manufacture a divergent state, and three `git` shims whose
  whole point is to prove nothing shells out. Docs, READMEs and changelogs stay out of the scan, each
  with its reason recorded — they describe the past rather than instruct an agent.

- **Review prompts bound how much diff they read at once.** The prompts said "read the diff file
  once … the full diff with surrounding context", and reads of `.superpowers/sdd/**` reached
  710 KB in a single result (~177k tokens), with 87 results over 60k chars carrying 45% of that
  flow. The three workflow scripts' prompts and the three templates now say: check the line count
  first, and past 600 lines read the stat summary and then 400-line slices, never re-reading a
  slice. The `git diff` fallbacks are bounded the same way.

- **The `brainstorming` skill is rebuilt on upstream superpowers v7.0.0's spine** (upstream PRs
  #2463/#2482/#2483). The skill draws out what the human actually wants before it proposes
  anything, then sizes the work — fast task, small change, or project — instead of routing and
  gating up front. The beads mechanics (molecule pour, per-step claim/close, human gates) survive
  as an orthogonal tracking layer in `## Tracking This Session`, so `SKILL.md` stays diffable
  against upstream. A document under `docs/superpowers/specs/` is written for a project only; a
  small change agrees its description in chat, closes the document steps as skipped (resolving the
  `spec-approved` gate), and is built directly in the `implement` step. Upstream's
  visual-companion sections are dropped (no visual companion in pi).

- **The rebuilt `brainstorming` skill makes decision coverage explicit, not question count.**
  The `conversation` step now closes only when every line of **Ground to cover** is accounted
  for — something the human said, a call the skill names in its close reason, and (from the
  v3 entry below) what the document `explore` read says, so scope and other load-bearing
  decisions are settled before the work is sized — while a request that
  already states every decision that matters ("make the icon cornflower blue") still needs
  no questions at all. A local addition: upstream leaves the count to the model's
  judgement, and its "propose 2-3 approaches" round stays dropped (measured upstream as
  strawman options that steered the human instead of drawing them out).

- **The workflow formula is v2: `explore`/`clarify`/`approaches` fold into one `conversation`
  step and `design` becomes `playback`.** Nine steps become seven, matching upstream's single
  continuous conversation phase. *(Superseded by the v3 entry below — the shipped formula is
  v3, with `explore` back as step 1.)* `formulas/superpowers-workflow.formula.toml` is updated
  in place; molecules poured under v1 keep working (see Fixed).

- **The workflow formula went to v3: the molecule pour is unconditional again, and `explore`
  returns as formula step 1.** The v7.0.0 re-base had made the pour conditional on the agent's own
  private pre-check and folded
  `explore` into `conversation`. A request that *pointed at* a document — "the intent is fully
  documented in the bead" — then read as self-contained, so the agent skipped the molecule entirely
  and edited files unapproved. Now the pour happens before anything is read, `explore` reads what
  the request points at before the agent's first message, and the pre-check keeps a pointer out of
  the self-contained branch. The fast route survives, but only on explicit human approval: its
  skipped steps are closed as skipped and both human gates are resolved. `conversation`'s close
  condition also gains a third coverage source — what the document `explore` read says — so a
  documented intent is confirmed rather than re-litigated. The `quick task` size is renamed
  **fast task**, and it is taken only when the human says so. Supersedes §6.1 and §7 of the
  v7.0.0 port spec.

- **`writing-plans` picks up the v7.0.0 rework.** A new `## What a Step Contains` replaces
  `## No Placeholders`, and `reference/red-flags.md` is rewritten around the two opposite failure
  modes — a *gap* (a line that decides nothing) and a *transcript* (a body the signature and
  tests already determine) — inverting the old "code blocks required" bullet. `## Overview` is
  reworded, `## Self-Review` gains upstream's **Review Focus** item (item 4; the local
  lifecycle-duplicate check moves to item 6).

### Removed

- **The in-TUI molecule widget is gone — it is a Rex floating pane now (breaking).**
  `ui.setWidget("beads-mol", …)`, the widget factory that fed it and the "no Rex, no widget"
  fallback are deleted: the active workflow step is drawn in **one floating pane per Rex tab**,
  top right, ten rows — one of them the `+N more…` tail when the steps overflow — created on the
  first frame there is something to show rather than at pi startup, and nothing appears in any pi
  TUI — not the root session, not an extra split, not a subagent child. The tab's pane is owned by
  one process at a time and ownership is re-asserted before every frame, through `rex whoami --json`
  and `session.new_layer`/`session.view` (`pi-superpowers-plus/pane/`) — the pane itself is the
  registry, so the next process to draw takes the tab once its owner's pane exits. The
  owner renders the lines with `ctx.ui.theme` and writes them to `frame.json`, and the pane reports
  its own size back in `geometry.json` under `$TMPDIR/pi-rex/widgets/window-<uuid>/<pid>/`. The
  triggers, the `bd` queries, the multi-worktree guard, the contention gate, the coalescer and the
  per-turn `agent_start` backstop are unchanged, as is the `jj workspace root` scope. `session_shutdown`
  closes the pane, and a pane whose owner died closes itself. `pane/` now ships in the package, and
  `test/no-tui-widget.test.mjs` fails if `setWidget` reappears under `extensions/`.

### Added

- **Plan-level Global Constraints and Review Focus on the plan-approval gate bead.**
  `writing-plans` authors both blocks into the gate bead's description; the list lives once at
  plan level and each Review Focus line's test goes into the owning task. Reviewers and
  implementers read the gate bead as their attention lens.

### Fixed

- **A pane's birth label is one Rex's trim cannot ruin.** Rex trims whitespace from both ends of a
  block label, and ownership is matched with `startsWith("Superpowers: ")`, so the bare
  `Superpowers: ` prefix is the one shape that cannot be a label: stored as `Superpowers:`, it
  carries no trailing space, matches no key, and the process reads its own fresh pane as gone —
  abandoning the widget on the verification read that exists to catch duplicates. So a pane is
  born under `Superpowers: widget` (the prefix and one fallback word), the real title reaches the
  bridge before the claim rather than as a relabel after it, and `setLabel` refuses a title whose
  *trimmed* form does not carry the prefix, because writing one would rename our own block out of
  the registry key.
- **The molecule pour now refuses — and reports — when the workspace already has an unfinished
  molecule**, so a session never silently creates a second one. The refusal names the existing
  molecule's root id, the bead it is linked to, and how far along it is, then offers both ways
  forward: carry on with it (the refusal's `resume here` line names the step to resume at), or
  clear it with `bd delete <root> --cascade --force` and pour a fresh one. When the existence
  check itself fails, the pour proceeds with a warning note instead.
- **The molecule widget follows the live molecule** instead of staying pinned to the first one it
  ever saw, so an idle molecule left over from an earlier session no longer hides the one you are
  working on.
- **The molecule widget is re-keyed from step titles onto the pour-time `step:` labels**, so a
  step rename can no longer silently detach the widget from the formula. Molecules poured under
  formula v1 (labels `step:explore`/`step:clarify`/`step:approaches`/`step:design`) fall back to
  those legacy keys — and to the v1 `explore` title for the topic — so an in-flight v1 molecule
  keeps its leading rows and marks the real current step.
- **Three upstream one-line fixes**: `executing-plans` no longer records `→ (no output)` for a
  silently-passing command; `requesting-code-review` uses `cut -d' ' -f1` instead of
  `awk '{print $1}'`; `systematic-debugging` reports only *whether* the identity variable is set.

---

## [0.10.0] — 2026-10-09

### Added

- **A cycle now wraps up its own findings instead of filing them.** The workflow molecule gains a
  `wrap-up` step between `implement` and `verify`, so the whole-branch review's non-blocking
  findings are dispositioned before `verify` runs — fixed in-session, dropped as a non-issue with a
  recorded reason, or deferred to the human as one batched question and filed only on approval.
  Previously the only exit for such a finding was a new bead, because the SDD ledger is deleted
  when `implement` closes; the ledger now outlives the step that reads it. The policy lives in
  `skills/subagent-driven-development/reference/disposition.md` and covers all five channels that
  park work: task-review minors, fix-loop cap residuals, `DONE_WITH_CONCERNS` observations,
  reviewer `Recommendations`, and plan-level observations. Molecule-driven runs only — a standalone
  `/requesting-code-review` keeps "note Minor issues for later". Molecules poured before this
  release have no `wrap-up` step and are skipped. The task-reviewer and code-reviewer templates now
  require each minor to be reported with `file:line` and the concrete fix. Requires re-copying
  `agent-templates/task-reviewer.md` and `agent-templates/code-reviewer.md` — templates are copy-in
  and are never overwritten by an update.

- **Per-agent-type subagent model config (M28)** — an optional `subagent-models.json` (`{ "models": { "<type>": "<model>" } }`) sets the model for an `Agent` dispatch by subagent type. Read from global `~/.pi/agent/subagent-models.json` then project `.pi/subagent-models.json`, merged per key with the project winning. Only the supported types (`implementer`, `task-reviewer`, `code-reviewer`, `verifier`, `worker`, `explore`) are honored; malformed JSON is ignored, and a caller-supplied `model` always wins over the config.
- **Explore override template** — `agent-templates/explore.md` overrides the built-in `Explore` (`name: Explore`) with the same read-only toolset and fast-recon prompt but no `model:` pin, so it inherits the session model instead of the built-in `anthropic/claude-haiku-4-5` default. Copy-in like the other five templates.
- **Context-cost recommendation (`toolDescriptionMode: "compact"`)** — measured tool-spec context with workflows enabled (SubagentWorkflow ≈ 4.9k tokens of prose, fixed; `Agent` full ≈ 1.1–1.4k → compact ≈ 250 tokens, ~0.9k saved per turn) and documented the recommendation in README § Subagent Dispatch: prefer `compact` over `custom` because pi-subagents' CI contract test keeps its load-bearing guardrails in lockstep (no drift to maintain); `custom` remains the documented escape hatch for your own prose. Recommended config shipped in `config-examples/subagents.global.json` / `subagents.project.json` (l8x9.10).
- **Gated fix loop** — when a task's implementer report names a re-runnable covering-test command, SDD fix rounds run as a `SubagentWorkflow` (`scripts/fix-loop.js`) that gates the fix agent on that command (one `gate` call, one `resume: 'fix'`, one re-gated verify), then runs the round's scoped re-review as the pipeline's second stage. `{ passed: false }` triggers the existing breaker adjudication immediately. The prose-path fix loop is unchanged for tasks without a covering-test command. `implementer-prompt.md` now requires a `Covering-test command` line in the report contract.
- **Final whole-branch review as a SubagentWorkflow** — `scripts/final-review.js` fans parallel dimension reviewers over the whole-branch diff, adversarially verifies each finding in bounded waves, and persists the schema-validated findings to a JSONL (`findingsFile`) so large reviews return a compact envelope; degraded/dimStatus coverage reporting and a single-reviewer fallback.
- **Wave-parallel implementation** — SDD can batch ready, disjoint-file tasks as waves: `scripts/wave-parallel.js` runs `pipeline(implement, review)` per task (engine-managed concurrency, review pipelined behind implementation), gated on task-declared `**Gate:**` commands, with file-scoped review packages (`review-package -- files`) so concurrent commits on the shared branch can't contaminate reviews. Controller claims all wave task beads at dispatch and processes the envelope after the run; fix rounds stay controller-side. Waves waive per-task cost attribution by design; the sequential loop is unchanged when `SubagentWorkflow` is absent.
- **Named implementer dispatches + @handle recovery path** — every per-task implementer is dispatched with a deterministic `name: "task-<sanitized-task-id>-impl"` (ledger dispatch and fix-round lines record `agent:` + `handle:`), and SDD documents the `@handle` path as a second recovery route within the live session: sessions persist by default (`rememberAgents`), tombstones keep the handle resolving after record eviction and reopen from disk, the handle works in `steer_subagent` / `get_subagent_result` by name, with the session-scoped boundary (forgotten on `/new` — the ledger stays the cross-session map) and the `run_in_background`-on-resume nuance documented. New structural guard `scripts/named-agents.test.mjs` pins the contract into `npm test`.

- **Narrow nested delegation for the task reviewer** — the `task-reviewer`
  template sets `allowed_subagents: Explore`, so a reviewer can settle a
  bounded, named question with one nested read-only lookup and fold the answer
  into its verdict instead of bouncing it to the controller. `Explore` only (no
  write-capable agents), one child per question, and the report names each
  lookup. Hosts without nesting (`maxSubagentDepth` ≤ 1, a pi-subagents build
  that predates nested delegation, or a stale copied template) fall back to
  today's `⚠️`. Requires re-copying
  `agent-templates/task-reviewer.md`.
- **Nested delegation for the code reviewer** — the `code-reviewer` template
  sets `allowed_subagents: Explore` (same bounded contract as `task-reviewer`:
  one `Explore` child per named question, folded into the verdict, `⚠️`
  fallback). The scoped re-review prompt allows the same for finding/fix-diff
  questions. Workflow children behave the same way: the workflow host spawns through
  `agent-manager.ts:800` too, so a `SubagentWorkflow`-spawned agent whose type
  declares `allowed_subagents` does receive the nested tools — an earlier
  revision of this entry claimed the opposite, from a code trace that read the
  sole construction site as an unreached one. Grandchildren sit outside the run's
  agent count, cap and progress tree; nested spend still rolls into the child's
  totals. Pinned by pi-subagents' `test/e2e/workflow.e2e.test.ts`. Requires re-copying `agent-templates/code-reviewer.md`.

### Fixed

- **The widget no longer reports "finishing" while the branch is still changing.** `phaseFor` stays
  on `implementing` until `wrap-up` is done, so the phase label matches the work.

- **Workflow children no longer close beads they do not own** — `scripts/fix-loop.js`, `scripts/wave-parallel.js` and `scripts/final-review.js` build their own prompts and never carried the "do not create, update, or close any beads" guardrail `implementer-prompt.md` has always had, so a gated fix round could close its own task bead (observed 2026-10-05, `pi-packages-2ik53`). Every prompt those scripts emit, both prose-path prompt templates, and all five non-explore agent templates now carry one canonical guardrail (a byte-identical core plus an audience tail), pinned by `test/skills-contract.test.mjs` — which also fails when a new prompt source is added without it. The guardrail is advisory: `reference/fix-loop.md` and `reference/subagent-workflows.md` now require the controller to re-read a task bead before closing it and ledger a `DEVIATION` if a child closed it first. Requires re-copying the five changed `agent-templates/*.md` into `~/.pi/agent/agents/` (or `.pi/agents/`) — templates are copy-in and are never overwritten by an update.

---

## [0.9.0] — 2026-09-04

### Added

- **Phase commands** — `/brainstorming` (or `/brainstorm`), `/plan`, `/verify`, `/review`, `/finish` each load the corresponding phase skill on demand via an `input` transform (`extensions/phase-commands.mjs`) that rewrites the command to `/skill:<name>` before pi's native skill expansion; extra arguments are preserved (`/brainstorm build a chat app` → `/skill:brainstorming build a chat app`). `/execute` stages the implementation phase and presents the Subagent-Driven Development vs Executing Plans choice in the editor instead of rewriting to a single skill.

### Changed

- **The 11 phase + supporting skills are hidden from the system prompt again** (`disable-model-invocation: true`): the 7 phase skills (`brainstorming`, `writing-plans`, `executing-plans`, `subagent-driven-development`, `verification-before-completion`, `requesting-code-review`, `finishing-a-development-branch`) plus 4 supporting skills (`test-driven-development`, `using-git-worktrees`, `dispatching-parallel-agents`, `receiving-code-review`). `using-superpowers` and `systematic-debugging` stay visible. Hidden skills remain loadable via `/skill:<name>` any time.
- **Phase handoffs print the exact command for the user to run** (`Type /plan to continue`, `/finish`, `/verify`, ...). The next skill always loads via pi's native expansion — never improvised. Close-as-you-go reminders added at handoffs.

### Removed

- **Stale workflow-monitor / runtime-warning references scrubbed** from `test-driven-development`, `subagent-driven-development`, the `implementer` template, and the `worker` template — there is no runtime monitor (reaffirmed); discipline lives in skill instructions.


### Changed

- **Structural persistence moved from markdown plan files to a beads molecule.**
  Brainstorming pours a `superpowers-workflow` formula into a real epic; plan tasks are
  beads with full instructions in their descriptions (no more
  `docs/superpowers/plans/*.md`); execution reads `bd ready --mol`/`bd mol current`
  instead of parsing checkboxes. Spec documents remain markdown files for diffability,
  linked from their bead via `--spec-id`. See
  `docs/superpowers/specs/2026-09-02-beads-as-persistence-layer-design.md`.
- **Task tracking migrated from `@tintinweb/pi-tasks` to beads (a `pi-beads` fork).** Durable plan-step tracking (`executing-plans`, `subagent-driven-development`) now creates **persistent beads issues** per plan step (`beads_create`, `beads_update`, `beads_close`, `beads_dep`) — repo-owned, synced, auditable. Session phase bookkeeping (`brainstorming` checklist items; the "Planning"/"Implement"/"Verify" phase markers in `writing-plans`, `test-driven-development`, `verification-before-completion`) now uses **self-owned wisps** (`beads_create({ ..., ephemeral: true })`) created at phase start and closed at completion — ephemeral, excluded from sync, purged via `bd purge` once closed. `pi-tasks` is removed as a prerequisite; `pi-subagents` (`Agent` tool) is unaffected. **Requires** the forked pi-beads: upstream v0.2.2 lacks the `ephemeral` flag on `beads_create` that wisps depend on.
- **Beads WIP visibility + guaranteed closure.** Phase wisps (`"Planning"`, `"Implement"`, `"Verify"`, brainstorming checklist items) are marked `in_progress` immediately after creation so the pi-beads widget shows what's being worked on (`◐`), closed on graceful exit (blocker/redirect/stop) as well as on completion, and the session's done wisps are purged at phase end via `bd mol wisp gc --closed --force` (wisp-only; persistent issues untouched). `using-superpowers` gains a Session Start rule reaping hard-kill leftovers via `bd mol wisp gc --dry-run` / `--age 24h --force` (a stopped/restarted session cannot close its own wisps). `executing-plans` / `subagent-driven-development` mark blocked plan-step tasks `blocked` instead of leaving them silently open, and re-mark them `in_progress` on resume. Uses stock `bd mol wisp gc` — no pi-beads fork change required; the widget's accumulated session done-panel is user-side.
- **New molecule widget** (`extensions/beads-molecule-widget.ts`) renders the active
  superpowers molecule's pipeline state (current phase, current/next step, pending
  count) above the editor — shells out to `bd mol current --json` directly via
  `pi.exec`, refreshed at session start and every turn (no polling).
- **Renamed `agents/` → `agent-templates/`.** The 4 specialized roles (`implementer`, `worker`, `task-reviewer`, `code-reviewer`) are now copy-in templates, not auto-loaded agents. `pi-subagents` discovers custom agents from `.pi/agents/`, `.agents/agents/`, or `$PI_CODING_AGENT_DIR/agents/` — not from an installed package's own directory. Copy the templates into one of those locations to use them (see README Install). Frontmatter reformatted to the `pi-subagents` schema: `name:` dropped (type derived from filename), invalid `lsp` tool dropped.

- **Skill files rewritten** to the new tools' real call shapes: `subagent({agent, task})` → `Agent({subagent_type, prompt, description})`; `plan_tracker({action, ...})` → `TaskCreate({...})` / `TaskUpdate({...})`. The `subagent-driven-development` fix loop now uses a real `resume: <agent_id>` parameter (rounds 1-3) instead of an unimplemented "resume this agent" instruction. No abstraction layer — skills show concrete call syntax (per the design spec's Decision 6).

- **Build/test infrastructure trimmed** to match the package's new shape (skills + templates, no compiled code): `tsconfig.json`, `vitest.config.ts`, `tests/`, and the `@earendil-works/*` / `typebox` / `typescript` / `vitest` devDependencies removed. The quality gate is now `biome check .` (the `test`, `lint`, and `check` npm scripts and CI/publish workflows all run it). `package.json` `pi.extensions` dropped; `pi.skills` retained.

- **README rewritten**: the bundled-extensions section is replaced by a Prerequisites section naming both companion packages; the Subagent Dispatch section uses `Agent(...)` call shapes and points custom-agent instructions at `.pi/agents/`; the architecture tree drops `extensions/` and renames `agents/` → `agent-templates/`.

### Removed

- **Removed the bundled `subagent` and `plan_tracker` extensions entirely** (`extensions/` directory, `agents/` bundled definitions, and `tests/`). These are replaced by two companion packages the user installs separately: [`@tintinweb/pi-subagents`](https://github.com/tintinweb/pi-subagents) (in-process subagent dispatch via `createAgentSession` — no subprocess, no stdout parsing, no hand-rolled inactivity watchdog) and [`@tintinweb/pi-tasks`](https://github.com/tintinweb/pi-tasks) (dependency-graph task tracking with `TaskCreate`/`TaskUpdate`/`TaskList`). This eliminates the inactivity-timeout bug class by construction (no subprocess lifecycle left in this repo) and brings UX upgrades the bundled tools lacked: a persistent widget, FleetView, mid-run steering, session resume, background/scheduled dispatch, and bidirectional task dependencies. **Breaking change:** skills now reference `Agent(...)` / `TaskCreate(...)` / `TaskUpdate(...)` directly with no fallback path — both prerequisite packages must be installed. See the README Prerequisites section for install commands.
- **Removed `lsp` from agent template `tools:` frontmatter** — it was a silent no-op (not a real pi built-in tool in either the old system or `pi-subagents`). A real LSP extension is deliberately out of scope for this package (see `pi-packages-egut`); if built, it belongs as its own standalone extension, not a superpowers follow-up.

### Added

- **`agent-templates/` directory** with the 4 reformatted agent definitions (copy-in only — never auto-loaded, never clobbered by a package update).

### Removed

- **Removed the Workflow Monitor extension entirely** (`extensions/workflow-monitor.ts` and `extensions/workflow-monitor/`), along with its TDD/debug/verification monitors, workflow phase tracker, branch-safety notices, `/superpowers`, `/workflow-next`, `/workflow-reset` commands, and the `workflow_reference` tool. Dogfooding surfaced that `plan_tracker` init calls (e.g. brainstorming creating a todo per checklist item) were misread by the phase tracker as "entering the execute phase," auto-completing the brainstorm phase and reporting "Brainstorming complete, Execute in progress" after a single clarifying question — a confusing, incorrect status that undermined trust in the whole feature. Rather than patch around that specific bug, the extension is gone: discipline (TDD, investigate-before-fix, verify-before-claiming-done, branch safety) now lives entirely in the skill instructions the agent reads and follows, with no separate runtime layer trying to infer workflow state from tool calls. `plan_tracker` (flat task list) and `subagent` are unaffected and remain. *(Both were subsequently removed in the `@tintinweb` migration — see the Removed section above.)*
- Reference content previously served through the `workflow_reference` tool (TDD/debug rationalizations, examples, etc.) still exists as plain markdown files in each skill's directory (e.g. `skills/test-driven-development/reference/rationalizations.md`); skills now point at these files directly instead of a tool call.

### Changed

- **Removed the spontaneous "What next?" boundary transition prompts** (Kind A) from the workflow-monitor's workflow tracker. These prompted the agent at every phase boundary with Next step / Fresh session / Skip / Discuss options, but the premise was false in practice — the agent doesn't need to be told to keep going, and the prompt UI collided with the plan-tracker's own end-of-task UX. Phase transitions are now driven entirely by the workflow skills themselves (e.g. `brainstorming` invoking `writing-plans`) and by explicit user commands (`/brainstorm`…`/finish`, `/superpowers stage`, `/workflow-next`); the tracker only tracks state and renders the phase strip in the TUI widget. The skip-confirmation gate (asking whether to do/skip/cancel a still-pending phase before it's skipped) is unaffected and remains the only prompt fired without explicit user action.
- The finish-phase reminder (nudging the agent to consider doc updates and capture learnings before shipping) is preserved, relocated from the removed boundary-prompt logic into the `/finish` command handler.

### Fixed

- **Artifact-based phase tracking now uses relative paths.** Detection of spec/plan writes under `docs/superpowers/specs/` and `docs/superpowers/plans/` was comparing against absolute paths, so phase advancement silently failed to fire; fixed to normalize against the workspace-relative path.
- **Extensions aligned with pi 0.82.1 core packages and API.** Imports rewritten from the deprecated `@mariozechner/*` + `@sinclair/typebox` specifiers to the `@earendil-works/*` + `typebox` names pi 0.82.1 bundles (per `packages.md`), and 0.52.9→0.82.1 API drift a pure rename would have left broken:
  - `session_switch`/`session_fork` events removed in 0.82.1; reconstruction now uses `session_start` (reason `new`/`resume`/`fork`) + `session_tree`, registered per-event so `pi.on`'s per-literal overloads match.
  - `tool_call` handler returns `{ block: true }` (was `{ blocked: true }`, which pi ignores — tool blocking silently never worked).
  - Subagent `AgentConfig.timeout` now parsed from frontmatter; the absolute kill timer no longer always falls back to the 10-minute default.
  - Type drift: `InputEventResult` on the input `finish()` helper, dropped dead `event.input` fallback (`InputEvent.text`), `Record<TransitionBoundary, Phase>` and `Record<string, ThemeColor>` for the lookup maps.

### Added

- **`tsc --noEmit` typecheck gate** (`tsconfig.json`, scoped to `extensions/`) added to the `check` script and CI, so core API drift is caught going forward.
- Regression tests for the 0.82.1 session-event contract and subagent `timeout` frontmatter parsing.

### Changed

- `package-lock.json` regenerated from stale `@mariozechner/*@0.52.9` / `typebox@0.34.48` to `@earendil-works/*@0.82.1` + `typebox@1.1.38` (pinned in `devDependencies` so CI typechecks against exactly what pi ships). Core packages listed in `peerDependencies` as `"*"` per pi's packaging guidance.

---

## [0.7.0] — 2026-07-29

### Summary

Command-driven workflow: the 7 phase skills leave the system prompt (context-clean) and are entered via `/brainstorm`-style commands that load them on demand. Heuristic skill detection removed (command-only).

### Added

- **Phase commands** — `/brainstorm`, `/plan`, `/execute`, `/verify`, `/review`, `/finish`: advance the workflow tracker and load the corresponding skill (via an `input` transform that rewrites `/brainstorm` → `/skill:brainstorming` before skill expansion; args preserved). `/execute` presents the SDD-vs-executing-plans choice. Skip-confirmation fires when a command jumps past unresolved phases.
- **`disable-model-invocation: true`** on the 7 phase skills — they no longer appear in the system prompt; only loadable via `/skill:` or the phase commands. Supporting skills (TDD, debugging, worktrees, etc.) stay model-invocable.

### Changed

- **Skip-confirmation rewired** into the `input` transform (single entry point for phase advancement; recognizes both the new commands and direct `/skill:` invocations).

### Removed

- **`WorkflowTracker.onInputText` + `onSkillFileRead`** — heuristic skill detection removed (command-only; hidden skills can't be auto-detected). `parseSkillName`/`SKILL_TO_PHASE` kept as utilities; `onFileWritten` (artifact detection) kept.

---

## [0.6.0] — 2026-07-29

### Summary

Unified `/superpowers` user command for inspecting and controlling workflow state, subsuming `/workflow-next` and `/workflow-reset`. The plan-tracker migrates to `appendEntry` persistence so slash-command task mutations are durable across session restore/fork.

### Added

- **`/superpowers` command** — unified user command for workflow state:
  - `/superpowers` — full status dashboard (workflow stage, tasks, TDD phase, debug state, verification).
  - `/superpowers tasks [list|add|remove|complete|reset|rewind]` — manipulate plan-tracker tasks directly (mutations persist via `plan_tracker_state` appendEntry).
  - `/superpowers stage [show|<phase>|reset]` — view or advance the workflow stage in place (non-session-spawning counterpart to `/workflow-next`).
  - `/superpowers reset` — reset all workflow state (workflow + TDD + debug + verification + tasks).
- **`plan_tracker` tool: `add`/`remove`/`rewind` actions** — the tool can now append a task, remove a task by index, and rewind a task + all later tasks to `pending` (in addition to the existing init/update/status/clear).
- **`plan-tracker-state.ts` shared module** — the single source of truth for the task list, imported by both the `plan_tracker` tool and the `/superpowers tasks` command. Exports mutators + `persistTasks` (appendEntry) + `reconstructTasksFromBranch` (with legacy tool-result-details fallback).
- **`plan-tracker-render.ts`** — shared TUI widget renderer used by both the tool and the command.
- **`resetWorkflowOnly()` handler method** — resets the workflow tracker only (distinct from `resetState`, which resets the monitors too); used by `/superpowers stage reset`.

### Changed

- **Plan-tracker persistence migrated to `appendEntry`** — task state now persists via `pi.appendEntry("plan_tracker_state", tasks)` (mirroring the workflow-monitor's `superpowers_state` pattern), making slash-command task mutations durable across session restore/fork. The `plan_tracker` tool's existing tool-result `details` are preserved for backward compatibility; old sessions reconstruct from legacy `details` until a new mutation appends a `plan_tracker_state` entry.
- **`plan-tracker.ts` refactored** to a thin wrapper over the shared `plan-tracker-state` module (removed duplicate state/types/reconstruction).
- **Package version** bumped to `0.6.0`.

### Deprecated

- **`/workflow-next`** — subsumed by `/superpowers stage <phase>` (still works; deprecation notice in its description).
- **`/workflow-reset`** — subsumed by `/superpowers reset` (still works; deprecation notice in its description). Removal is a future change.

---

## [0.5.0] — 2026-07-28

### Summary

Synced skill content with the original [`obra/superpowers`](https://github.com/obra/superpowers) @ v6.2.0 (commit `3dcbd5c`), with deliberate fork adaptations. Adds a new skill (`using-superpowers`), reworks Subagent-Driven Development to upstream's unified-reviewer model, and ports substantive content into all remaining skills. Driven by the gap analysis in `docs/upstream-sync-analysis.md`.

### Added

- **`using-superpowers` skill** — the bootstrap/meta skill for skill-invocation discipline (Red Flags rationalization table, Skill Priority, User Instructions precedence). Ported Option B trimmed: drops the aggressive "invoke before ANY response" mandate + `<EXTREMELY-IMPORTANT>`/`<SUBAGENT-STOP>` blocks to keep context clean and align with the roadmap's command-driven direction. Includes a pi-specific `references/pi-tools.md` mapping skill actions to the fork's bundled `subagent`/`plan_tracker` tools. Skill count 12 → 13.
- **Reworked Subagent-Driven Development** — replaces the fork's two-stage spec-then-quality review with upstream's model: unified `task-reviewer` (spec + quality in one pass), scoped `re-review` for fix rounds, 5-round fix loop with breaker + adjudication, plan-scoped progress ledger (compaction-survival), context-hygiene scripts (`sdd-workspace`/`task-brief`/`review-package`), pre-flight plan-conflict scan, and a Global Constraints lens for reviewers. Fork adaptations: `subagent({agent, task})` dispatch shape, model selection stripped (deferred to a future change), `plan_tracker` kept alongside the ledger, and the end-of-plan user checkpoint preserved.
- **SDD helper scripts** — `scripts/sdd-workspace` (per-plan git-ignored scratch dir), `scripts/task-brief` (extract one task's text to a file), `scripts/review-package` (commit list + diff to a file). Adapted the `sdd-workspace` comment to drop a Claude-specific rationale.
- **`task-reviewer-prompt.md` + `re-review-prompt.md`** — unified task reviewer and scoped re-reviewer prompt templates, adapted to the fork's `subagent({agent, task})` dispatch form.
- **`writing-good-tests.md`** — replaces `testing-anti-patterns.md` with upstream's two-principle rewrite: Name the Break (derive expectations independently, no change detectors, behavior not text) + Exercise the Real Thing (mock earns no assertions, mock at the right level, mirror real data) + a Mutation Check. The `tdd-anti-patterns` `workflow_reference` topic is repointed to this file (topic name kept for backward compatibility).
- **brainstorming process enforcement** — HARD-GATE (no implementation skill/code until design approved), "Anti-Pattern: This Is Too Simple To Need A Design" callout, 8-item Checklist, Process Flow graphviz, Spec Self-Review, and a User Review Gate between spec and plan. Drops visual-companion + elements-of-style references (fork lacks those assets).
- **using-git-worktrees restructured model** — Step 0 (detect existing isolation via `GIT_DIR`/`GIT_COMMON` + submodule guard), Step 1a (native worktree tools, preferred) / Step 1b (git worktree fallback), sandbox fallback, and a Common Rationalizations table replacing the old Common Mistakes/Red Flags/Example Workflow guard sections.
- **finishing-a-development-branch reworked model** — 6-step process with the worktree-path-capture fix (Step 2 captures `WORKTREE_PATH` before Step 5 changes directory, so Step 6 cleanup can use it), forge-agnostic PR creation (detect remote platform, no hardcoded `gh`), discard only on explicit typed `discard` confirmation, and a Common Rationalizations table.
- **writing-plans structural improvements** — Task Right-Sizing section, Global Constraints header in the plan template, per-task Interfaces blocks (Consumes/Produces), checkbox (`- [ ]`) step syntax, 4-backtick nested fences, and a Self-Review section. Drops the stale "created by brainstorming skill" line (replaced with "at execution time via `/skill:using-git-worktrees`").
- **`[DIFF_FILE]` placeholder in `code-reviewer.md`** — optional placeholder for a pre-generated review package path, resolving the contract gap where the SDD final-review dispatches the template "passing the printed package path" but the template had no placeholder for it. Inline `git diff` fallback preserved for ad-hoc reviews.
- **Upstream-sync documentation** — the gap analysis (`docs/upstream-sync-analysis.md`) plus per-tier design specs and implementation plans under `docs/superpowers/{specs,plans}/`.

### Changed

- **Subagent dispatch shape** — all skills/prompt templates now use the fork's `subagent({ agent, task })` form instead of upstream's `Subagent (general-purpose):` template. No `Subagent (general-purpose):` references remain in `skills/`.
- **Skill references** — all `superpowers:X` syntax converted to `/skill:X` (fork convention). No `superpowers:` references remain in `skills/`.
- **`agents/spec-reviewer.md` → `agents/task-reviewer.md`** — renamed to match the unified task-reviewer role (spec + quality in one pass). Read-only tool set unchanged. README Bundled Agents table + directory tree updated.
- **`pi-tools.md` dispatch ref** — the mapping table now references the fork's `subagent({ agent, task })` form instead of upstream's `Subagent (general-purpose):` template.
- **`implementer-prompt.md`** — replaced with upstream's richer version: report-file contract (write full report to a file, return a <15-line status), structured TDD evidence (RED/GREEN), "When You're in Over Your Head" escalation, and code-organization guidance.
- **`requesting-code-review` + `code-reviewer.md`** — adopted upstream's Common Rationalizations table (review-guards) and context-isolation principle.
- **`dispatching-parallel-agents`** — adopted the context-isolation principle (agents never inherit session context) and converted dispatch examples to `subagent({ agent, task })`.
- **`systematic-debugging`** — dropped the overview filler line, added a Phase 4 `/skill:verification-before-completion` cross-ref.
- **README + ROADMAP** — skill count references bumped 12 → 13 (3 README spots + 1 ROADMAP spot) and the directory-tree markdown-file count 24 → 26.
- **Package version** bumped to `0.5.0`.

### Fixed

- **`find-polluter.sh`** — accepts `./`-prefixed test patterns and matches top-level test files (patterns like `src/**/*.test.ts` no longer skip `src/top.test.ts`). Verbatim port of two upstream bug fixes.
- **`root-cause-tracing.md`** — anonymized an example path (`/Users/jesse/project/...` → `~/project/...`) for privacy/portability.

### Removed

- **`spec-reviewer-prompt.md` + `code-quality-reviewer-prompt.md`** — superseded by the unified `task-reviewer-prompt.md` + `re-review-prompt.md`.
- **`agents/spec-reviewer.md`** — role subsumed by `agents/task-reviewer.md`.
- **`testing-anti-patterns.md`** — replaced by `writing-good-tests.md`.
- **Recap / social-proof sections** — dropped carryover sections the original trimmed, consistent with the fork's own philosophy: "The Bottom Line" (receiving-code-review, verification-before-completion), "Remember" (writing-plans), "Why This Matters" (verification-before-completion). Rationalization tables and red-flags/checklists (the fork's "grew" content) are preserved.
- **Dangling `superpowers:writing-skills` cross-reference** — removed from `writing-good-tests.md` (the `writing-skills` skill is not ported to this fork).

### Deliberate fork choices (not adopted from upstream)

- **executing-plans keeps batch-with-checkpoints** — the fork frames executing-plans as the checkpointed alternative to SDD's continuous execution; removing batching would contradict the fork's own writing-plans/SDD framing.
- **Brainstorming visual companion not ported** (Tier 3) — the fork lacks `visual-companion.md`.
- **Per-role model selection deferred** — the SDD rework keeps one model across all 5 fix rounds — **shipped**: see per-agent-type models (`subagent-models.json`).
- **`writing-skills` meta-skill not ported** — it's a skill-authoring guide, low priority for end-users.

---

## [0.4.0] — 2026-02-20

### Changed

- **Specs/plans path convention** — Design/spec documents now live in `docs/superpowers/specs/` and implementation plans in `docs/superpowers/plans/` (previously both under `docs/plans/`). Skills (`brainstorming`, `writing-plans`), the workflow tracker, thinking-phase write enforcement, and user-facing docs all point at the new locations. Existing artifacts under `docs/plans/` are not moved.
- **Strict per-phase write boundaries** — During **Brainstorm**, writes are restricted to `docs/superpowers/specs/` only; during **Plan**, to `docs/superpowers/plans/` only. Previously any file under `docs/plans/` was allowed during either thinking phase. Cross-directory writes during a thinking phase now trigger a process violation.
- **Directory-based artifact detection** — The workflow tracker now detects phase artifacts by directory (`docs/superpowers/specs/` → brainstorm, `docs/superpowers/plans/` → plan) instead of by filename suffix.

### Fixed

- **Plan artifacts going undetected** — The previous `*-implementation.md` suffix rule did not match the `YYYY-MM-DD-<feature>.md` naming that `writing-plans` instructs agents to use, so most plan writes were never recorded as artifacts and the workflow phase did not advance. Directory-based detection resolves this.

### Removed

- **`tdd-guard` extension** — TDD enforcement is now handled via runtime warnings in `workflow-monitor` and three-scenario TDD instructions embedded in agent profiles and skill text. Agent profiles no longer need `extensions: ../extensions/tdd-guard.ts` in their frontmatter.

---

## [0.3.0] — 2026-02-18

### Summary

Hardening and skill boundary enforcement. Security fixes, resilient subagent lifecycle, and fixes for three behavioral gaps where the agent ignores skill boundaries.

### Security

- **Environment variable filtering** — subagent spawn now uses an allowlist instead of `{ ...process.env }`. Only safe vars (PATH, HOME, SHELL, NODE_*, PI_*, etc.) are forwarded. Secrets like API keys, database URLs, and cloud credentials are no longer leaked to subagent processes.
- **`PI_SUBAGENT_ENV_PASSTHROUGH`** — escape hatch for users who need to forward specific vars (comma-separated names).
- **CWD validation** — subagent spawn now validates the working directory exists before spawning, returning a clear error instead of a cryptic ENOENT.

### Added

- **Configurable subagent timeout** (`PI_SUBAGENT_TIMEOUT_MS`, default 10 min) — absolute timeout that kills subagents regardless of activity. Agent definitions can override via `timeout` field.
- **Cancellation propagation** — active subagent processes are tracked and killed (SIGTERM → SIGKILL) when the parent session exits.
- **Concurrent subagent cap** (`PI_SUBAGENT_CONCURRENCY`, default 6) — semaphore-based limit on parallel subagent spawns. When the cap is hit, new invocations queue until a slot opens.

### Fixed

- **SDD orchestrator codes on subagent failure** — Promoted subagent failure handling from buried bullet points to a gated section with hard rules. Explicit: the orchestrator does NOT write code, only dispatches subagents. 2 failed attempts = stop and escalate to user.
- **Review subagents apply fixes** — Added explicit read-only `## Boundaries` sections to `code-reviewer.md` and `spec-reviewer-prompt.md`. Reviewers produce written reports — they never touch code.
- **SDD auto-finishes without asking** — Added user checkpoint after all tasks complete. Orchestrator must summarize results and wait for user confirmation before dispatching final review or starting the finishing skill.
- Silent catch blocks in workflow-monitor now log warnings via `log.warn` instead of silently swallowing failures (state file read/write errors).

### Changed

- **Package version** bumped to `0.3.0`.

---

## [0.2.0-alpha.1] — 2026-02-13

### Summary

First-class subagent support. Skills now dispatch implementation and review work via a bundled `subagent` tool instead of shell commands. Four default agent definitions ship with the package. The workflow monitor and TDD enforcement both received important correctness fixes.

### Added

- **Subagent extension** (`extensions/subagent/`) — vendored from pi's example extension. Registers a `subagent` tool that spawns isolated pi subprocesses for implementation and review tasks. Supports single-agent and parallel (multi-task) modes.
- **Agent definitions** (`agents/`) — four bundled agent profiles:
  - `implementer` — strict TDD implementation with the tdd-guard extension
  - `worker` — general-purpose task execution
  - `code-reviewer` — production readiness review (read-only)
  - `spec-reviewer` — plan/spec compliance verification (read-only)
- **Agent frontmatter `extensions` field** — agent `.md` files can declare extensions (e.g. `extensions: ../extensions/tdd-guard.ts`), which are resolved and passed as `--extension` flags to the subprocess.
- **TDD guard extension** (`extensions/tdd-guard.ts`) — lightweight TDD enforcement designed for subagents. Blocks production file writes until a passing test run is observed. Tracks violations via `PI_TDD_GUARD_VIOLATIONS_FILE` env var. Exits after 3 consecutive blocked writes.
- **Structured subagent results** — single-agent mode returns `filesChanged`, `testsRan`, `tddViolations`, `agent`, `task`, and `status` fields in tool result details.
- **Shared test helpers** (`tests/extension/workflow-monitor/test-helpers.ts`) — `createFakePi()`, `getSingleHandler()`, `getHandlers()` extracted and shared across all workflow-monitor test files.
- **`parseSkillName()` utility** (`extensions/workflow-monitor/workflow-tracker.ts`) — centralized `/skill:name` and `<skill name="...">` extraction, replacing duplicated regexes.

### Fixed

- **Input event text field** — Workflow monitor now reads `event.text` (primary) with fallback to `event.input` for skill detection in user input. Previously only checked `event.input`, missing skills delivered via the `text` field.
- **Completion gate phase scoping** — Interactive commit/push/PR prompts now only fire during execute+ phases. Previously they could fire during brainstorm/plan, interrupting early-phase work (e.g. committing a design doc).
- **docs/plans allowlist path traversal** — The brainstorm/plan write allowlist now resolves paths against `process.cwd()` and requires the resolved path to be under `${cwd}/docs/plans/`. Previously, an absolute path like `/tmp/evil/docs/plans/attack.ts` would pass the substring check.
- **TDD guard pass/fail semantics** — The tdd-guard extension now requires a *passing* test result (exit code 0) to unlock production writes. Previously, any test command execution — including failures — would unlock writes.

### Changed

- **Skills updated for subagent dispatch** — `subagent-driven-development`, `dispatching-parallel-agents`, and `requesting-code-review` skills now show `subagent()` tool call examples instead of `pi -p` shell commands.
- **Package version** bumped to `0.2.0-alpha.1`.
- **`package.json` `files`** now includes `agents/` directory.
- **`package.json` `pi.extensions`** now includes `extensions/subagent/index.ts`.

### Internal

- Deduplicated ~180 lines of test helper boilerplate across 6 workflow-monitor test files.
- Added 8 new test files (67 new tests) covering subagent discovery, frontmatter extensions, structured results, tdd-guard behavior, completion gate phasing, path traversal, and input event handling.
- Total test count: **29 files, 251 tests**.

---

## [0.1.0-alpha.3] — 2026-02-12

### Summary

Warning escalation guardrails, branch safety, workflow tracking with phase boundaries, and the initial release of active enforcement extensions.

### Added

- Workflow Monitor extension with TDD, debug, and verification enforcement
- Plan Tracker extension with TUI widget
- 12 workflow skills ported and trimmed from pi-superpowers
- Branch safety notices (current branch on first tool result, confirm-branch on first write)
- Workflow phase tracking with boundary prompts and `/workflow-next` command
- Warning escalation: soft → hard block → user override
- `workflow_reference` tool for on-demand TDD/debug reference content

---

## [0.1.0-alpha.1] — 2026-02-10

Initial alpha release. Skills only, no extensions.
