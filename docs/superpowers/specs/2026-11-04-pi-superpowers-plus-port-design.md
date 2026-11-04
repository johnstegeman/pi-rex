# pi-rex: port pi-superpowers-plus — design

Date: 2026-11-04
Molecule: `pi-rex-mol-6rg` (superpowers-workflow, poured in the pi-rex database)
Feature inventory: `pi-packages/main/docs/redevelopment/07-pi-superpowers-plus.md`

## Intent

pi-rex is the new home for the tightly-coupled cluster of four extensions. Three are already
in (`codemode-bootstrap` + `pi-beads`, 2026-11-03; `pi-subagents`, 2026-11-04). This session
lands the fourth and last: `pi-superpowers-plus` — 13 vendored Superpowers skills, the five
extensions that make the workflow executable (`set-phase`, `phase-commands`,
`beads-molecule-widget`, `formula-seed`, `subagent-models`), the `superpowers-workflow`
formula, and six agent templates. The skills are the doctrinal consumer of everything the
other three packages provide: they pour the molecule, dispatch the agents, run the SDD
scripts, and read the widget back.

This is a **port**, not a redesign. The package comes across file for file; what changes is
the repo it lands in — the root manifest, the gate pins, and the handful of sentences in
README and `pi-tools.md` that describe a monorepo install with an umbrella beads database.
The molecule widget stays an in-TUI `aboveEditor` widget. The skills stay git-literate. Both
of those are explicit decisions (§1), not oversights.

## Goals

1. `packages/pi-superpowers-plus/` in pi-rex behaves as it does in pi-packages, with its
   declared suite green (`biome check .` + 20 node test scripts) and discovered by the
   package gate as the fourth package.
2. pi-rex's root grows what the package needs: five `pi.extensions` entries, a second
   `pi.skills` directory, and the gate's package pin.
3. A session run against pi-rex — with pi-packages removed — finds all 13 skills, a working
   `/brainstorm` → `/skill:brainstorming` rewrite, `set_phase` as a direct tool, the formula
   seeded from the pi-rex checkout, and the molecule widget rendering the molecule it poured.
4. The package's prose describes the repo it now lives in: no monorepo install command, no
   umbrella repo-routing, no "subagents run in-process" claim that pi-rex's pane mode
   contradicts.
5. The work left for the later jj session is **recorded, not discovered** (§9).

## Non-goals

- No Rex floating-pane renderer and no bridge extension for the molecule widget. Human
  decision, restated in §1: deferred to a later session.
- No jj conversion of anything. Skill prose, `review-package`'s commit ranges,
  `wave-parallel.js`'s shared-working-copy commits, and the two `rev-parse` calls all stay
  git, verbatim. Human decision; the reasoning that makes it the *right* order is in §1.
- No fallback removal. Every graceful path the package carries today (§4) is carried
  unchanged — the hard-stack posture is a repo-level rule, and inverting these is a
  behaviour change this port does not make.
- No version or dependency bumps: `@biomejs/biome ^2.3.15` stays, `engines.node >=22.18.0`
  stays (the machine runs 22.23.4), peer deps stay `"*"`.
- No conversion of the 20 node test scripts to anything else, and no test weakened,
  deleted, or quarantined.
- No root `AGENTS.md`. pi-rex does not have one and this port does not invent doctrine.
- No changes to pi-packages beyond this design document's provenance — nothing there is
  edited, only read.
- No edit to the ported pi-beads `beads` skill. It frames the umbrella as conditional
  ("If the current workspace is in that mode") and single-repo mode as first-class, so it is
  already true of pi-rex.

## Anti-goals

- **A silent second registration.** During the port both pi-packages and pi-rex may be
  installed; two molecule widgets and two formula seeds in one session is not a supported
  state. The install swap stays manual and sequential (the human removes pi-packages'
  entries), exactly as the pi-subagents port left it.
- **Prose that flatters the port.** Rewriting the skills' git commands "while we're here"
  would make this port and the jj session fight over the same files, and would destroy the
  ability to diff pi-rex against pi-packages while the port is being verified.
- **A README rewrite.** README is 396 lines documenting the skills themselves; rewriting it
  is churn nothing tests. Identity sentences only (§3.2).
- **A quiet downgrade.** If a carried test fails in pi-rex, the port is not done; the failure
  is either a missing repo-level wiring item or a genuine port bug, and both get fixed
  rather than skipped.

## Constraints

- **Hard stack**: pi + beads + rex, no fallbacks for missing tooling at repo level.
- **VCS**: pi-rex is a jj repo (wrapper layout, `main` + `feat/init` workspaces). Work
  happens in `feat/init`; commits via `jj commit` plus the `wt` re-attach step, as in both
  earlier ports. No git-command rewrites as a side effect.
- **Node 22** via `mise.toml`; the package needs ≥ 22.18 for the type-stripped `.ts` entries.
- **Registry reachable** for `@biomejs/biome@2.3.15`, which the package's own `npm ci` needs
  (the gate runs it, and CI will too).
- **`scripts/fixtures/workspace-key-vectors.json` already exists in pi-rex** and is the same
  file the widget's tests read at `../../../scripts/fixtures/…` — the relative depth from
  `packages/pi-superpowers-plus/test/` is identical to pi-packages, so the test works
  verbatim.
- **The formula is already seeded** into `~/.beads/formulas/superpowers-workflow.formula.toml`
  as a **live** symlink into the pi-packages checkout. `seedFormula` only relinks a *dangling*
  link: a live link resolving to a different copy returns `skipped-foreign` and is never
  adopted (by design — it never hijacks someone else's file). So the port cannot repoint it;
  the install swap must: `rm ~/.beads/formulas/superpowers-workflow.formula.toml` once the
  pi-rex checkout is the loaded one, and the next session recreates it as `linked` (it reports
  `relinked` instead if you delete the old clone and let the link dangle).

## 1. What the human decided

These are not the builder's to revisit:

| Decision | Answer |
|---|---|
| Rex floating pane for the molecule widget | **No — not this session.** Deferred explicitly by the human. The in-TUI widget is ported as-is. |
| jj conversion | **No — not this session.** Human: "you do not need to convert the convention from git to jj yet … unless you tell me it would be better right now." My read, which the human accepted: deferring is the *correct* order, because pi-subagents' `worktree.ts` stays git and the SDD scripts (`review-package` ranges, `wave-parallel.js`'s shared-working-copy commits) sit on that same model — converting one half leaves the documented "branch on repo kind, don't half-migrate" hazard. |
| Is this a fix session? | **No.** "It's not getting in my way, this is a port to a new repo structure." Nothing in the package is being repaired in passing. |
| Done means | **Suite green + one real use.** "The suite is green and you've used it once for real work" is the human's bar; no further sign-off beyond the molecule's own gates. |
| Who installs and smokes it | **The human, by hand, after this session.** This session ends at "port committed, all suites green". The install swap (`~/.pi/agent/settings.json`: pi-rex in, pi-packages' entries out), the one-time formula-symlink repoint, and the live smoke are the human's, done between sessions — so they are handoff notes (§10), not plan tasks. |

## 2. What lands in pi-rex

`packages/pi-superpowers-plus/` — carried verbatim:

- `skills/` — 62 files, 13 `SKILL.md` (brainstorming, using-superpowers, writing-plans,
  executing-plans, subagent-driven-development, test-driven-development,
  systematic-debugging, verification-before-completion, requesting-code-review,
  receiving-code-review, dispatching-parallel-agents, using-git-worktrees,
  finishing-a-development-branch) and 28 on-demand `reference/` files behind the read-gate
  lines. 11 of the 13 carry `disable-model-invocation: true`.
- `skills/subagent-driven-development/scripts/` — `final-review.js`, `fix-loop.js`,
  `wave-parallel.js`, `run-workflow.mjs` (the `node:vm` harness), the `review-package` and
  `sdd-workspace` executables, and their 4 test scripts (1,430 lines).
- `extensions/` — 14 files, 1,707 lines: five `.ts` entry modules over nine `.mjs` logic
  modules (`beads-molecule-widget` 742 + controller 341, `molecule-contention-gate`,
  `dolt-lock-retry`, `formula-parse`/`formula-seed`, `phase-commands`, `set-phase`,
  `subagent-models`).
- `formulas/superpowers-workflow.formula.toml` — version 3, var `topic`, 12 steps and 3
  human gates.
- `agent-templates/` — `implementer`, `worker`, `code-reviewer`, `task-reviewer`,
  `verifier`, `explore` (copy-in only; filename = agent type).
- `config-examples/` — `subagents.global.json`, `subagents.project.json`,
  `subagent-models.json`.
- `test/` — 15 scripts, 5,608 lines: the widget's pure renderer (2,174) and controller
  (1,423), the adapter wiring, contention gate, lock retry, formula structure, formula
  seed + shadow warning, widget-formula coupling, phase commands, set-phase,
  subagent-models, agent templates, agent-dispatch guard, skills contract.
- `package.json`, `package-lock.json`, `biome.json`, `.gitignore`, `README.md`, `CHANGELOG.md`,
  `CONTRIBUTING.md`, `ROADMAP.md`, `LICENSE`, `banner-plus.jpg` (301 KB — carried so
  README's first line keeps resolving), `docs/learnings.md`,
  `docs/upstream-sync-analysis.md`.

**Not carried:** `docs/reviews/` (two dated review artifacts, 8 KB), and
`.github/` (`ci.yml` + `publish.yml`). Both are pi-packages-specific machinery: the review
files are that repo's history, and repo CI here is the authority — the same reason the
pi-subagents port dropped the package's `.github/`. `package.json`'s `files` field ships
neither, so no consumer loses anything.

**Left verbatim on purpose:** the `pi-packages`-shaped fixture ids in
`test/beads-molecule-widget.test.mjs` (`pi-packages-mol-abc123.1`) and
`named-agents.test.mjs` (`task-pi-packages-l8x9-2-impl`). They are opaque strings in a
fixture; rewriting them is churn no test would thank us for, and they keep the two repos
diffable.

## 3. What changes, and only because the repo changed

### 3.1 Root wiring and gate pins

1. **`scripts/ci/packages.mjs`** — `EXPECTED_PACKAGES` gains `'pi-superpowers-plus'`, kept
   sorted (`pi-subagents` < `pi-superpowers-plus`). One edit moves all four assertions that
   derive from it.
2. **Root `package.json` → `pi.extensions`** gains five entries, appended after the
   pi-subagents entry:
   ```
   ./packages/pi-superpowers-plus/extensions/set-phase.ts
   ./packages/pi-superpowers-plus/extensions/phase-commands.ts
   ./packages/pi-superpowers-plus/extensions/beads-molecule-widget.ts
   ./packages/pi-superpowers-plus/extensions/formula-seed.ts
   ./packages/pi-superpowers-plus/extensions/subagent-models.ts
   ```
   Explicit files, not the package's own `extensions/` directory: pi-rex's root manifest lists
   entry files for every package by convention, while the package's own directory registration
   stays in its `package.json` so a subdirectory install still works — and naming the entries
   here keeps the registered surface greppable and pinned by `scripts/ci/manifest.test.mjs`.
3. **Root `package.json` → `pi.skills`** gains `./packages/pi-superpowers-plus/skills`.
4. **`scripts/ci/manifest.test.mjs`** — the deep-equal of `pi.extensions` and of `pi.skills`
   both move. Its "only `[0]` is load-bearing by position" comment stays true: codemode
   still activates first, and nothing in this package depends on being loaded before
   pi-beads or pi-subagents (the widget shells out to `bd`, it does not call `beads_*`
   tools).
5. **No root `dependencies` change.** The package declares zero runtime dependencies —
   `@biomejs/biome` is a `devDependency`, and the dep-mirror gate mirrors runtime deps only.
   The gate stays green and remains vacuous for this package.
6. **No CI workflow change.** The `package-gates` matrix is built from
   `package-gate.mjs --list --json`, so the fourth package joins automatically, and its npm
   cache key picks up the carried lockfile.
7. **`scripts/ci/package-gate.test.mjs` needs two edits, both pins.** Its recorded-shape
   table already carries a `pi-superpowers-plus` entry whose composed gate is
   `npm run check && npm test`, and the real scripts compose to exactly that (`check: biome
   check .`, no `typecheck` script, `check` does not invoke `test`) — the gate was written
   with this package in mind. But that table only feeds `selectGate`; the file also holds a
   **frozen real-repo pin** at module scope (`assert.deepEqual(gates, { … })`, ~line 189)
   which lists the three packages' composed gates literally. Adding the fourth package makes
   it fail at load. Extend it with `'pi-superpowers-plus': 'npm run check && npm test'` —
   this is wiring, not a weakened assertion.

### 3.2 The four prose surfaces

The package is faithful except where it describes pi-packages instead of pi-rex. Those are
identity sentences, not content:

- **`skills/using-superpowers/references/pi-tools.md`** — the largest edit, and the only one
  that is a rewrite rather than a substitution. It must lose: the `pi install
  git:github.com/johnstegeman/pi-packages` install line and the "monorepo" framing (all four
  packages ship in one `pi install git:github.com/johnstegeman/pi-rex`); the umbrella
  repo-routing bullet (`repo` is required at an umbrella root — pi-rex has one database and
  `repo` is simply omitted); and the pointer to
  `docs/superpowers/specs/2026-09-02-beads-as-persistence-layer-design.md`, which does not
  exist in pi-rex. It keeps, unchanged, the codemode-exposure paragraph (all 23 `beads_*`
  tools plus `get_subagent_result`/`steer_subagent`/`SubagentWorkflow` are codemode-only;
  pi-rex's pi-beads registers the same 23), the undeclared-argument warning, the
  `ephemeral: true` guidance, the structural-workflow bullet, and the `location`-attribute
  section.
- **`README.md`** — identity lines only: three install commands, the "two companion
  packages bundled with the monorepo install" framing (now: the repo *is* the stack, one
  install brings skills + beads + subagents + codemode), the umbrella sentence in
  Prerequisites, the Discussions/Issues links, and one factual correction: README says
  subagents "run **in-process** via the pi SDK — no subprocess, no stdout parsing"; inside
  Rex each subagent is a real pi process in a floating pane, in-process elsewhere. Everything
  else — the skill descriptions, the size table, provenance — stays.
- **`ROADMAP.md` / `CONTRIBUTING.md`** — link substitutions to pi-rex (and "link it to a
  GitHub issue in the monorepo" → this repo). `CHANGELOG.md` is untouched: its bead ids and
  incident dates are provenance.
- **`package.json`'s `repository` / `homepage`** — re-pointed at pi-rex during wrap-up on the
  human's instruction: the one deliberate exception to the verbatim-manifest rule (§7). The
  rest of the manifest — `name`, `version`, `engines`, `devDependencies`, `pi`, `files`, and
  the dependency blocks — stays verbatim.

### 3.3 The package's own manifest

`package.json` keeps `"pi": { "extensions": ["./extensions"], "skills": ["skills"] }`. A
subdirectory install of this package alone must keep working, and the package's own manifest
is what that install reads; pi-rex's root manifest is what a whole-repo install reads. Keeping
both is the same shape pi-subagents and pi-beads already have in pi-rex.

## 4. Fallbacks carried unchanged (deliberate non-conversions)

Recorded so the next session decides with the list in hand rather than rediscovering it:

| Path | Today |
|---|---|
| `beads-molecule-widget.ts` root discovery | `git rev-parse --show-toplevel`; on failure falls back to `cwd` (a non-git dir silently changes which molecule the widget adopts) |
| `formula-seed` failures | never throws: `skipped-user-file`, `skipped-foreign`, `skipped-unwritable`, `skipped-error` are reported actions, not errors |
| `subagent-models` config | malformed JSON or a bad shape yields `{}` silently |
| `phase-commands` headless | without UI (`!ctx.hasUI`) `/execute` lets the phrase reach the model instead of opening a chooser |
| SDD scripts | `SubagentWorkflow` absent → sequential `Agent` loop (never emulated with parallel calls) |

## 5. Bead migration

None. No open pi-packages issue names this package (checked 2026-11-04: the 11 open issues
are hashline, secrets/leak-sweep, and cost-attribution items). Unlike the pi-subagents port,
nothing closes in pi-packages as part of this work.

## 6. Verification

1. **Package suite**: `npm ci` in `packages/pi-superpowers-plus`, then the declared `test` —
   `biome check .` plus all 20 node scripts — green.
2. **Root suite**: `npm test` green — `manifest.test.mjs` (with the new pins),
   `package-gate.test.mjs`, and `package-gate.mjs --all` composing four packages.
3. **`node scripts/ci/check-deps-mirror.mjs`** green (unchanged; vacuous for the new
   package).
4. **Live smoke — the human's, after this session** (see §10). Recorded here so the port's
   done-ness is not overstated: no suite in this repo can prove the extensions load into a
   real pi session. The human checks: all 13 skills reachable as `/skill:<name>` (11 are
   hidden from the model's own list by design, so "listed" cannot be the check) and
   `/brainstorm` loads brainstorming; `set_phase` is a direct tool (not codemode-only);
   pouring a molecule renders it in the widget with the phase header and step markers;
   `bd formula list` finds `superpowers-workflow` with the seed reporting
   `linked`/`relinked` — not `skipped-foreign` — and the symlink pointing into the pi-rex
   checkout; `/plan` reaches `writing-plans`.
5. **The human's bar** (§1): one real molecule taken through the workflow. Nothing in this
   design substitutes for it, and it happens after the handoff.

## 7. Calls made while porting (check these while reading)

| Call | Why |
|---|---|
| Five explicit `pi.extensions` entries, not the package's `extensions/` directory | pi-rex convention; the package's directory registration stays in its own `package.json` for a subdirectory install, and explicit entries here keep the surface greppable and pinned by `manifest.test.mjs` |
| Package `name`, `version` 0.10.0, `engines >=22.18.0`, `@biomejs/biome ^2.3.15` carried unchanged | Provenance and diffability; all satisfied on this machine. Changing them would also invalidate the carried lockfile |
| `package.json` `repository`/`homepage` re-pointed at pi-rex during wrap-up | The verbatim-manifest rule (Global Constraint 2) kept them naming `pi-packages` through the port; the human then decided the package's identity should name the repo it now lives in, making this the one deliberate, recorded exception. `name`, `version`, `engines`, `devDependencies`, `pi`, `files` and the dependency blocks stay verbatim |
| `docs/reviews/` and `.github/` left behind, `.gitignore` carried | Review artifacts and package CI are pi-packages machinery; `.gitignore` is inert but keeps the tree diffable |
| `banner-plus.jpg` carried | README's first line is the image; 301 KB is not worth a broken image |
| Fixture ids keep the `pi-packages-` prefix | Opaque test strings; keeps the two repos diffable |
| `dolt-lock-retry.mjs` stays a hand-kept copy of pi-beads' `lock-retry.ts` | Port posture (00's Q4 is still open). Now that both live in one repo a shared module is *possible*; doing it here would be a redesign smuggled into a port |
| `pi-tools.md` rewritten but the beads skill untouched | The reference file describes the tool surface, which changed with the repo; the beads skill's umbrella language is already conditional |
| README gets identity edits + one factual fix, not a rewrite | The document's bulk is skill documentation, which is correct and untested |
| No root `AGENTS.md`, no new skill, no doctrine changes | Out of scope for a port; pi-rex has no repo-agents file yet and this is not the session to write one |

## 8. What is left to the builder

- The order of work: carry the tree, wire the root manifest and gate pins, then the prose
  edits, then the suites. (A first failing run of the package's own tests before the root
  wiring exists is expected and harmless — the widget test's fixture path resolves either
  way.)
- How to keep the port reviewable: one commit per surface — the carried tree with no edits,
  the root wiring, the prose edits — so a reviewer can see that the tree itself is clean.
- Whether the `pi-tools.md` rewrite also wants the pi-rex Rex-pane sentence (subagents run
  as panes inside Rex); it is accurate and useful, but it is prose the human can veto.
- Any detail of the README identity pass (§3.2) that turns out to be load-bearing rather
  than cosmetic.

## 9. The jj surface — recorded for the next session

Measured from the carried tree (71 git mentions, concentrated):

| Surface | Where | Mentions |
|---|---|---|
| Isolation worktree skill | `skills/using-git-worktrees/` (SKILL + `reference/rationalizations.md`, `reference/directory-selection.md`) | 13 |
| Branch finish skill | `skills/finishing-a-development-branch/` (SKILL + `reference/quick-reference.md`) | 18 |
| SDD prose | `skills/subagent-driven-development/` SKILL (5), `task-reviewer-prompt.md` (3), `re-review-prompt.md` (3), `reference/recovery.md` (2) | 13 |
| Debugging prose | `skills/systematic-debugging/root-cause-tracing.md` (7), `defense-in-depth.md` (7) | 14 |
| Review prose | `skills/requesting-code-review/` SKILL (4) + `code-reviewer.md` (5) | 9 |
| Plans | `skills/writing-plans/reference/task-template.md` | 2 |
| Other | `verification-before-completion` SKILL (1), `using-superpowers/references/pi-tools.md` (1) | 2 |
| Scripts | `scripts/review-package` (`base..head` → `jj diff --from --to`), `scripts/wave-parallel.js` (shared working copy + `index.lock` retry — a semantic break under jj), `scripts/sdd-workspace` (`git rev-parse HEAD`) | — |
| Extensions | `beads-molecule-widget.ts` (`--show-toplevel` + cwd fallback), `formula-seed.ts` (`--git-common-dir` shadow detection — semantics preserved under colocated workspaces) | — |

Not this package, but the same session's problem: pi-subagents' `src/worktree.ts` (git
worktree isolation), imported by `agent-manager.ts`, `index.ts` and `nested-tools.ts`, and
used by the Rex launcher's worktree-spawn path (`src/rex/launcher.ts`).

## 10. Handoff — what the human does after this session

The port is done when the suites are green; these four steps are the human's, in this order,
and none of them is a plan task:

1. **Install the new source and drop the old one** in `~/.pi/agent/settings.json`: pi-rex in,
   pi-packages' entries out. Both installed at once means two molecule widgets and two
   formula seeds in one session, which is not a supported state.
2. **Repoint the formula seed once.** `~/.beads/formulas/superpowers-workflow.formula.toml`
   is a live symlink into the pi-packages checkout. Because the seed never hijacks a live
   foreign link, delete it — `rm ~/.beads/formulas/superpowers-workflow.formula.toml` — and
   let the next session recreate it as a `linked` into the pi-rex checkout. (Deleting the
   pi-packages clone first achieves the same thing by making the link dangle, which reports
   `relinked`.) Check it landed: `readlink ~/.beads/formulas/superpowers-workflow.formula.toml`
   names a path under the pi-rex checkout.
3. **Smoke it** against §6.4's list.
4. **Use it once for real work** — the molecule's `smoke-test-approved` gate is resolved by
   the human, never by an agent.
