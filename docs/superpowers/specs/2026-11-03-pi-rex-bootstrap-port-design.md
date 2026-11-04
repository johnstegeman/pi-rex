# pi-rex bootstrap: port pi-beads + codemode-bootstrap — design

Date: 2026-11-03
Molecule: `pi-rex-mol-3ur` (superpowers-workflow, poured in the pi-rex database)

## Intent

pi-rex is the new home for the tightly-coupled cluster of four extensions —
codemode-bootstrap, pi-beads, pi-subagents, pi-superpowers-plus. This spike lands
the first two plus the repo-level scaffolding they depend on, so that the repo is
real (installs, gates, ships) before the heavy packages arrive.

This is a **port**, not a redesign. Every behavior in the two packages is carried
across as it is today: the same 23 `beads_*` tools with the same codemode/deferred
exposure split, the same context-lean digests, the same Dolt lock-retry, the same
cost-tracking extension, the same bundled `beads` skill, the same test suites.
Three known niggling bugs are fixed in the course of the port. Nothing else moves.

Source material: `pi-packages/main/docs/redevelopment/03-codemode-bootstrap.md` and
`05-pi-beads.md` are the feature inventories this design ports against. The
redevelopment's [decide] questions (fallback posture, VCS doctrine, subagent UI,
monorepo collapse) are explicitly *out of scope* here — this spike assumes today's
answers and changes none of them.

## Goals

1. pi-rex contains `packages/codemode-bootstrap` and `packages/pi-beads` behaving
   exactly as they do in pi-packages, with their tests passing.
2. pi-rex has the root-level machinery that makes the four-package repo honest:
   `pi` manifest, package gate, dep-mirror gate (generalized to any package with
   runtime dependencies — see below), CI, node pin.
3. Every bug fixed here has a test that fails before and passes after. The three ported
   beads resolve as: rkdep.8 and y2x2o fully; rkdep.7 partially, by design — its (a) and
   (d) criteria land here, and its (b)/(c) criteria become two beads of their own (one
   blocked on the pi-subagents port, one naming an upstream pi message), so nothing is
   trimmed away silently.
4. The corresponding beads are re-filed in pi-rex and closed in pi-packages, so the
   record travels with the code.
5. `~/.pi/agent/settings.json` is **not** touched — the human installs pi-rex and
   removes pi-packages' entries by hand, once, at a moment of their choosing.

## Non-goals

- No port of pi-subagents, pi-superpowers-plus, hashline-edit, carte, garnish.
- No re-implementation, no "clean-room" rewrite, no prose rewrite of the beads skill.
- No change to the fallback posture: pi-beads' quiet-startup probe stays exactly as
  it is, and codemode-bootstrap stays fail-open. (Q2a/Q2b remain open beads.)
- No deletion of the umbrella code path. pi-rex runs a single-repo database, so the
  umbrella machinery is dormant — but it is tested and stays in the tree (05 §6, Q8).
- No `bd` version-pin enforcement at startup (a candidate fail-loud behavior, not
  this spike's business).
- No changes to pi-packages beyond closing beads.

## Anti-goals

- A port that "improves" behavior on the way across, so the two repos can no longer
  be diffed against each other.
- A silently weaker test suite: a port that loses an assertion, drops a suite, or
  quarantines a package without a reason and a bead id is a failure even if CI is
  green.
- Two `beads_*` tool families live at once in one session. This is why install stays
  manual and sequential.

## Constraints

- **Hard stack**: pi + beads + rex, no fallbacks for missing tooling *at repo level*.
  (The packages' own internal fallbacks are ported unchanged.)
- **VCS**: pi-rex is a `ginit` wrapper — bare `.git`, one jj repo at the directory
  level, colocated workspaces, `main` + `feat/init`. Work happens in `feat/init`.
  Commits use jj (`jj commit`), followed by the re-attach step
  (`jj bookmark set feat/init -r @-` … `git checkout feat/init`) so `wt` keeps its
  branch view. No dual-mode VCS code.
- **Node 22** (`mise.toml`), and both packages require node ≥ 22.6 for TS type
  stripping — which is how the tests import `.ts` sources directly.
- **Zero new runtime dependencies.** Both packages import only `node:` builtins and
  each other. Nothing is added to the root `dependencies` for this spike.
- **Beads**: pi-rex has its own `.beads` (prefix `pi-rex`, dolt remote
  `git+https://github.com/johnstegeman/pi-rex.git`). Single-repo mode.

## What is ported, file by file

`packages/codemode-bootstrap/` — carried verbatim:
`index.ts` (31 lines), `package.json`, `package-lock.json`, `test/activator.test.mjs`.
The extension's contract is unchanged: one `session_start` handler, all calls
optional-chained, add-only (`setActiveTools([...active, "codemode"])`), idempotent,
wrapped in a bare `try/catch` so an unbound-session host still loads.

`packages/pi-beads/` — carried verbatim:
`src/index.ts` (2,514 lines, 23 tools), `src/lock-retry.ts`, `src/cost-tracking.ts`,
`skills/beads/SKILL.md`, `README.md`, `LICENSE`, `package.json`, `package-lock.json`,
`.gitignore`, `test/{lock-retry,pi-beads,cost-tracking,tool-surface,tool-exposure,packaging}.test.mjs`,
`test/helpers/fake-bd.mjs`.

Repo-level, from pi-packages:
- `scripts/ci/package-gate.mjs` + `package-gate.test.mjs` (256 + 755 lines)
- `scripts/ci/check-deps-mirror.mjs` + `check-deps-mirror.test.mjs` — **generalized in the
  port, not copied.** Today the script reads `packages/pi-subagents/package.json` by
  hardcoded path with no error handling (ENOENT in pi-rex), and its CI job is named for
  that package. The rule it enforces is repo-wide, so the port makes the rule the
  subject: **for every gated package, each runtime `dependencies` entry must be mirrored
  in the root `package.json` `dependencies` at a range that permits everything the
  package's own range permits** (a `semver` subset check, falling back to exact string
  equality when either side is not a plain range). `devDependencies` and
  `peerDependencies` are not mirrored — peers are declared at the root as peers. An
  unreadable package manifest is a configuration error (exit 2), never a pass. With two
  zero-dependency packages the rule passes vacuously today and becomes a real guard the
  moment pi-subagents lands. The suite keeps its scratch-skeleton tests (they already
  build fixtures rather than read the repo) and gains cases for: a missing mirror, a
  range the root does not permit, a devDependency left unmirrored without complaint, an
  unreadable manifest erroring instead of passing, and a real-repo assertion that both
  pi-rex packages are visited.
- `scripts/fixtures/workspace-key-vectors.json` — **required**: `pi-beads.test.mjs`
  reads it as a golden-vector fixture at the repo root
- `.github/workflows/ci.yml` — the six jobs: manifest validation, "Deps mirrored in
  root" (renamed from its pi-subagents-specific title, keeping today's semver-helper
  cache step — `npm install --no-save semver@^7 --prefix /tmp/depsmirror` — because the
  range comparison needs it), package-gate self-test, actionlint, gate inventory,
  package-gate matrix. Six jobs, one renamed.
- `mise.toml` (node 22)
- `.gitignore` — **merged, not copied.** pi-rex's existing file ignores `.beads/` whole,
  `.env`, `.worktrees/`; pi-packages' adds `node_modules/`, `*.js.map`, `dist/`,
  `.DS_Store`, `.superpowers/`, `.dolt/`, `*.db`, `.beads-credential-key`,
  `.beads/proxieddb/`, `.beads/interactions.jsonl` and the lockfile pair
  (`package-lock.json` + `!packages/*/package-lock.json`). Keep **both** the wholesale
  `.beads/` line and the lockfile negation: the negation is what lets the ported
  per-package lockfiles be committed (the gate's `npm ci` consumes them), and the
  wholesale ignore is what keeps an embedded-Dolt database out of `git add -A`
- `docs/pi-extension-args-contract.md` — the contract `guardUnknownKeys` cites by name

Root `package.json` for pi-rex: name `pi-rex`, the gate as `npm test`
(`node --test scripts/ci/package-gate.test.mjs && node scripts/ci/package-gate.mjs --all`),
the same `peerDependencies` set as pi-packages, and the `pi` manifest in load order:

```json
"pi": {
  "extensions": [
    "./packages/codemode-bootstrap/index.ts",
    "./packages/pi-beads/src/index.ts",
    "./packages/pi-beads/src/cost-tracking.ts"
  ],
  "skills": ["./packages/pi-beads/skills"]
}
```

**Order is load-bearing**: codemode-bootstrap must register first, because it is what
activates `codemode` for everything loaded after it — and all 23 `beads_*` tools plus
both cost-tracking hooks are reachable only through codemode.

## Fixes carried out during the port

### 1. `pi-packages-rkdep.7` — the two codemode script failure classes

1,420 codemode calls produced 37 errors (2.6%) in the friction sweep, dominated by two
classes: TypeScript syntax in a JS-only sandbox (9 `SyntaxError`s — `as any`, nested
backticks inside template literals, missing semicolons), and unbounded blocking waits
(one script blocked 1,334 s on `get_subagent_result({wait:true})`, another 196 s; plus
one worker-limit report from nesting long scripts).

The bead's acceptance criteria: (a) the tool description states JS-only (no TS syntax, no
`as`, no nested template literals — build strings with join/concatenation) and that a
script must not await an unbounded wait; (b) awaiting `get_subagent_result` with
`wait:true` and no timeout is rejected with a message pointing at the notification path,
with a test; (c) the worker-limit error names the nesting rule; (d) tests pin the three
messages.

**Only (a) and (d) are reachable in this repo, and the split is deliberate** (human
decision, 2026-11-03): (b) lives in pi-subagents, which the next spike ports; (c) is
pi's own codemode message, which no code in pi-rex can change or test. So rkdep.7
becomes three beads rather than one narrowed one:

- **pi-rex successor A** — (a) + (d): fixed in this spike, with the text landing where a
  session reads it and a test pinning the message(s) pi-rex ships.
- **pi-rex successor B** — (b): blocked on the pi-subagents port (next spike), which is
  where `get_subagent_result` and its wait semantics live.
- **pi-rex successor C** — (c): no code here; it names an upstream pi message to report
  and pins the expectation so nobody re-derives it.

Port note on (a): the codemode tool description itself is pi's, not this repo's — so (a)
lands as the text pi-rex owns (the bundled skill and README that every session loads),
not by editing pi's source. See "The builder decides".

### 2. `pi-packages-rkdep.8` — beads_close ergonomics and message honesty

Three distinct in-band failures, 29 across 15 days, all of which arrive as text and
never as `isError`:

(i) `beads_close` takes `ids` while every sibling tool takes `id`; a model that just
called `beads_show({id})` writes `beads_close({id})` and gets a validation error.
(ii) `unknown repo 'x' (known: )` — the known-list can be empty, which tells the caller
nothing. (iii) A blocked close is refused with no legal in-tool route, so the model
shells out to raw `bd close` and then reconciles per-issue refusals by hand.

Acceptance: (a) `beads_close({id})` behaves exactly as `beads_close({ids: id})`, with a
test; (b) the unknown-repo message names the resolution source and stays valid with an
empty known list, with a test; (c) the blocked-close refusal names a reachable in-tool
path, with a test pinning the message; (d) no new silently-swallowed failure text.

Live evidence gathered while pouring this molecule (worth pinning as tests): closing a
molecule step that is still blocked by the gate step returns
`cannot close blocked issue: … is blocked by [gate, previous-step]`, and
`beads_gate_resolve` on that gate answers `gate … resolved; gated step(s) still
blocked: <step>` — accurate, but neither message names the *reachable* next call
(close the previous step first, then the gate's gated step follows). That is precisely
(iii).

### 3. `pi-packages-y2x2o` — the stale v1 template proto

The pi-packages database carries a `superpowers-workflow` template proto cooked under
the retired `bd cook --persist` path, three formula versions stale, which surfaces in
`bd ready` and `bd mol show`. Expected outcome: this is a **data** artifact in
pi-packages' database, not a code path, and pi-rex starts with a fresh database — so
it dissolves in the port. The task is to verify that claim (does any code path in the
ported extension create or re-cook a stored proto? `beads_mol_pour` reads the formula
file and stamps labels; it does not persist a proto) and record the finding. If the
claim holds, close the bead as port-dissolved with the evidence; if it does not, fix
the code path in pi-rex first and then decide about the stale data.

## Calls made while porting (check these while reading)

1. **Package name stays `@abix5/pi-beads`.** It is a vendored fork with local
   divergence, no upstream sync, owned by this repo; the name preserves provenance and
   the LICENSE stays as-is. Renaming is a later decision, not a port decision.
2. **The tool-surface test's `pi-tools.md` cross-check becomes explicit-when-absent.**
   `test/tool-surface.test.mjs` asserts that
   `packages/pi-superpowers-plus/skills/using-superpowers/references/pi-tools.md`
   enumerates every beads tool. That package is not ported in this spike. The
   assertion is kept, but the file lookup skips **loudly** (a printed
   "pi-tools.md not present in this repo yet — cross-check inactive") while the file is
   absent, and fails exactly as today once it exists. Splitting the doc or copying a
   partial `pi-tools.md` would both be worse: the first weakens the contract later, the
   second is a lie today.
3. **Dangling design-doc references in comments stay.** `src/index.ts` and
   `cost-tracking.ts` cite `docs/superpowers/specs/2026-09-30-codemode-adoption-design.md`
   and friends, which live in pi-packages. They are provenance, not build inputs; the
   old specs are not copied (beads is the persistence model now).
4. **Dormant umbrella code is kept, not stripped.** It is tested; stripping it would be
   a redesign, and Q8 leaves the door open.
5. **`AGENTS.md` is not ported in this spike.** pi-rex's own agent doctrine (jj
   conventions, the re-attach workflow) is a separate piece of work.
6. **The bundled beads skill ports verbatim**, including its superpowers-workflow and
   molecule examples. Those examples reference a formula pi-rex does not ship yet; the
   skill is doctrine, and rewriting it now would pre-empt the superpowers port.
7. **`beads_mol_pour`'s workspace key stays per-worktree** (`git rev-parse
   --show-toplevel` → `workspaceKey()`), which under this layout means one key per
   worktree over one shared database. That is the deliberate multi-worktree
   disambiguation feature (a molecule is stamped `ws:<key>` so the widget can prefer
   the current workspace's molecule), not an accident, so it ports unchanged. Two known
   edges, recorded rather than fixed: a pour in one worktree is invisible to the guard
   in another worktree (by design — each workspace may hold its own molecule), and at
   the bare wrapper root `rev-parse --show-toplevel` exits 128, so the key falls back to
   the raw cwd. Both are `[decide] Q2b`/VCS material, not this spike's.
8. **`scripts/ci/package-gate.test.mjs`'s real-repo assertion is re-pinned to pi-rex's
   own package set.** Today it asserts `pi-superpowers-plus` and `pi-beads` are
   discovered and `ayu` is not (it declares no `test` script). In pi-rex the assertion
   pins exactly `['codemode-bootstrap', 'pi-beads']`, sorted, with a directory that holds
   no package excluded — the same contract, aimed at the repo it lives in. It is a
   re-pin, not a deletion: the suite must still fail if a package with a `test` script
   goes undiscovered.

## Verification

1. `npm test` at the repo root — the package-gate self-test, then `--all`: both
   packages discovered, both suites run, zero quarantined.
2. Per-package: `codemode-bootstrap`'s 9 activator behaviors; pi-beads' six suites,
   including the 23-tool count, the exact 12/11 codemode/deferred split, the
   docs-as-contract checks, and the tarball import-walk.
3. `node --test scripts/ci/check-deps-mirror.test.mjs` plus a run of
   `node scripts/ci/check-deps-mirror.mjs` — the generalized rule passes on both
   zero-dependency packages, and the suite's new cases prove it fails on a missing
   mirror and on a root range that does not permit the package's own range.
4. **One load-and-round-trip smoke, without touching the human's settings**: a scratch
   directory holding a `settings.json` that names the pi-rex path, run through
   `PI_CODING_AGENT_DIR=<scratch> pi -p …` **with the working directory inside pi-rex**,
   then through a codemode script: `beads_list` answers, and a create → show → comment
   → dep → close round-trip lands in pi-rex's own database, confirming single-repo mode
   resolves `prefix: pi-rex`. The cwd must be inside pi-rex so `.beads` resolves at the
   repo root; in a scratch cwd the extension's startup probe fails and the tools
   register but refuse, which would test the fallback posture instead of the port.
   This single session proves all three things at once — codemode-bootstrap activated
   `codemode` (without it the tools are unreachable at all, since the entire 23-tool
   family is codemode/deferred exposure), pi-beads registered, and topology resolved.
5. `actionlint .github/workflows/*.yml` for the ported CI.
6. The final proof is the human's install. Nothing in this spike edits
   `~/.pi/agent/settings.json`.

Note on running the gate: `package-gate.mjs` deliberately runs only through `npm ci` /
`npm run` / `npm test` (never `npx`), so a full `npm test` at the root needs one
`npm ci` per package — and both packages have only peer dependencies, so nothing
downloads. The package suites also run standalone (`node test/<suite>.test.mjs`, or
`node --test test/`), which is the offline path.

## Bead migration

Three source beads, four pi-rex beads: rkdep.7 splits into successors A (fixed here),
B (blocked on the pi-subagents port) and C (an upstream pi message to report), while
rkdep.8 and y2x2o move whole. Each new bead carries the original's title, description
and labels, its acceptance criteria restricted to what it now owns, and the type
preserved; link each `discovered-from` to this molecule's root. Then close the
pi-packages original with a reason naming all of its pi-rex successors — rkdep.7's
close reason must name all three, so a reader in pi-packages can find the parts that
forever live elsewhere. rkdep.7 and rkdep.8 are leaves of the pi-packages epic
`pi-packages-rkdep` (hashline-edit friction round 2), which keeps its hashline
children; y2x2o is a standalone bead and moves on its own. Do not reorganize anything
else across repos, and leave the epic itself in pi-packages.

## The builder decides

- **Task breakdown and order** of the port (scaffolding before or after the package
  copies; whether the gate lands in the same commit as the first package).
- **Where rkdep.7(a)'s "JS-only" text lives.** pi's codemode tool description is pi's
  own source, not this repo's. Reachable options: (i) state it in the bundled `beads`
  skill and README, which every session already loads; (ii) ship a small doc in pi-rex
  named for the failure class; (iii) treat it as an upstream pi bug to file and pin
  only (b)–(d) here. Prefer the option that a session actually sees at the moment of
  writing a codemode script.
- **Exact message wording** for the three rkdep.8 messages, and whether the blocked-close
  route is "name the blocker to close first" or a documented explicit override.
- **Whether the two packages get `check`/`typecheck` scripts** (they do not have them
  today; the gate composes only what is declared), and whether a typecheck is worth
  adding now that pi-rex owns the code.
- **Test-file layout** if the port's conditional `pi-tools.md` check reads better as a
  helper than an inline ternary.
