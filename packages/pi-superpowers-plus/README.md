# pi-superpowers-plus

![pi-superpowers-plus banner](banner-plus.jpg)

Structured workflow skills for [pi](https://github.com/badlogic/pi-mono).

Your coding agent doesn't just know the rules - it follows them. Skills teach the agent *what* to do (brainstorm before building, write tests before code, verify before claiming done). The tooling that supports that workflow — subagent dispatch and task tracking — comes from three companion packages that ship with the [pi-rex](https://github.com/johnstegeman/pi-rex) install.

## What You Get When You Install This

**13 workflow skills** that guide the agent through a structured development process - from brainstorming ideas through shipping code. 11 of them are hidden from the system prompt and load on demand, so the context stays lean — only `using-superpowers` and `systematic-debugging` remain visible. There's no runtime enforcement layer watching tool calls; phase loading is via pi's native `/skill:` expansion (see [Phase Commands](#phase-commands) below).

**Three companion packages** provide the tooling the skills reference (bundled with the pi-rex install):
- **`pi-subagents`** — registers the `Agent` / `get_subagent_result` / `steer_subagent` tools for dispatching implementation and review work to subagents — a floating Rex pane each inside Rex, in-process elsewhere — with a persistent widget, FleetView, mid-run steering, and session resume.
- **forked [`pi-beads`](https://github.com/abix5/pi-beads)** — registers the `beads_create` / `beads_update` / `beads_close` / `beads_dep` / `beads_list` / `beads_show` tools for beads issue tracking — persistent issues for plan work, wisps (`ephemeral: true`) for session phase bookkeeping. The fork (bundled in pi-rex) adds the `ephemeral`/wisp support that upstream v0.2.2 lacks. The live workflow display is provided by this package's own `beads-molecule-widget` extension, not by pi-beads.
- **`pi-codemode-bootstrap`** — activates pi's `codemode` tool for every session, which is the only path to the codemode-exposed `beads_*` and subagent-workflow tools (see [Pi Tool Prerequisites](skills/using-superpowers/references/pi-tools.md)).

There's no runtime enforcement layer watching tool calls — the discipline (TDD, verification before claiming done, branch safety, etc.) lives entirely in the skill instructions the agent reads and follows.

## Phase Commands

Phase entry is command-driven: the phase skills are hidden from the system prompt and load on demand when you type one of the six phase commands:

| Command | Loads |
|---------|-------|
| `/brainstorming` or `/brainstorm` | `brainstorming` |
| `/plan` | `writing-plans` |
| `/execute` | presents the Subagent-Driven Development vs Executing Plans choice in the editor |
| `/verify` | `verification-before-completion` |
| `/review` | `requesting-code-review` |
| `/finish` | `finishing-a-development-branch` |

Each command is an `input` transform that rewrites to `/skill:<name>` before pi's native skill expansion, so the next skill always loads the same way — never improvised. Extra arguments are preserved (`/brainstorm build a chat app` → `/skill:brainstorming build a chat app`) and are followed by a short trailer — the skill's first move — because pi appends the arguments after the loaded skill, which makes the user's own words the last thing the model reads; a detailed work order there must not read as permission to skip the workflow. The trailer names a concrete first call, never a tool lookup (`await tools.beads_mol_pour(...)` inside a `codemode` script), and says that only the human takes the fast-route opt-out. `/execute` doesn't rewrite to a single skill; it stages the implementation phase and presents the two execution approaches in the editor — pick one and type its `/skill:` command.

Because the hidden skills are not model-invocable, every phase skill — plus the supporting skills — is also `/skill:`-invocable any time (`/skill:test-driven-development`, `/skill:writing-plans`, etc.).

## Prerequisites

This package provides Superpowers workflow skills, agent templates, and its own
pi extensions (`phase-commands`, `set-phase`, `beads-molecule-widget`,
`formula-seed`). It no longer bundles its own beads/subagent *tools* — those come
from the companion packages below. The three companion packages (pi-subagents, the pi-beads fork, and pi-codemode-bootstrap) ship with the [pi-rex](https://github.com/johnstegeman/pi-rex) install — **no separate install is needed**:

```bash
pi install git:github.com/johnstegeman/pi-rex
```

The skills reference `Agent(...)` and the `beads_*` tools directly. There is **no fallback** if the tools aren't present — the skills assume they are available (both ship in the pi-rex install). Beads must also be initialized in a project (a `.beads/` directory) for the tracking tools to work. Task tracking (`beads_create`/`beads_update`/`beads_close`) is persistent for plan-step work and wisp-based (`ephemeral: true`) for session phase bookkeeping.

## Install

This package is vendored as `packages/pi-superpowers-plus/` inside the [pi-rex](https://github.com/johnstegeman/pi-rex) repo. The standalone repo is deprecated. Install pi-rex to get this package plus its three companion packages (`pi-beads`, `pi-subagents`, `pi-codemode-bootstrap`):

```bash
pi install git:github.com/johnstegeman/pi-rex
```

Then copy the agent templates into a location `pi-subagents` discovers (see its [Custom Agents](../pi-subagents/README.md#custom-agents) docs):

```bash
# Global (available everywhere) — pick this or the project-local option:
cp agent-templates/*.md ~/.pi/agent/agents/

# Or project-local (this project only):
mkdir -p .pi/agents && cp agent-templates/*.md .pi/agents/
```

The templates are copy-in only — they are never auto-loaded from this package's directory and never overwritten by an update. Re-copy after upgrading if you want the upstream changes, or keep your local edits.

**Recommended: fail-closed dispatch.** By default a `subagent_type` that doesn't resolve to exactly one enabled agent silently runs `general-purpose` — an agent with *all* tools, even for the read-only reviewers above. To fail closed instead, copy the matching example config (skip if you prefer the lenient default):

```bash
# Global (machine-wide) — pick this or the project-local option:
cp config-examples/subagents.global.json ~/.pi/agent/subagents.json

# Or project-local (this project only):
mkdir -p .pi && cp config-examples/subagents.project.json .pi/subagents.json
```

- `fallbackSubagent: "none"` — dispatch fails closed: an unknown, disabled, or case-ambiguous `subagent_type` is refused with an error listing the available types, and nothing spawns. A typo'd name (e.g. `implementor`) can't silently run an all-tools `general-purpose` agent.
- `strictAgentFiles: true` — an unreadable or unparseable agent file aborts startup and names the file, instead of being skipped with a warning; a checked-in `.pi/agents/` can't silently fall through to a same-named agent from another location. Startup only: mid-session reloads still warn.

Both are also settable via `/agents → Settings` (Fallback agent / Strict agent files).

## Support

- Questions / support: https://github.com/johnstegeman/pi-rex/discussions
- Bugs: https://github.com/johnstegeman/pi-rex/issues/new/choose
- Feature requests: https://github.com/johnstegeman/pi-rex/issues/new/choose
- Roadmap: [`ROADMAP.md`](ROADMAP.md)
- Contributing: [`CONTRIBUTING.md`](CONTRIBUTING.md)

## Upgrading from `pi-superpowers`

If you're currently using [`pi-superpowers`](https://github.com/coctostan/pi-superpowers), `pi-superpowers-plus` is intended as a drop-in upgrade: you keep the same skill names and workflow, with pi-specific tooling layered on top.

### What stays the same
- The same core workflow skills (e.g. `/skill:brainstorming`, `/skill:writing-plans`, `/skill:executing-plans`, etc.)
- The same "structured workflow" idea and phase order

### What's new in `pi-superpowers-plus`
- **Three-scenario TDD model** — new feature (full TDD), modifying tested code (run existing tests), trivial change (judgment) — applied consistently across skills, agent templates, and plan templates
- **Subagent dispatch** via `pi-subagents` (`Agent` tool) for delegating implementation/review work to subagents (Rex panes inside Rex, in-process elsewhere)
- **Task tracking** via forked [`pi-beads`](https://github.com/abix5/pi-beads) (`beads_create`/`beads_update`/`beads_close`/`beads_dep` tools) — persistent issues for plan work, self-owned wisps for phase bookkeeping
- Restored inline red flags, rationalizations, and verification checklists in several skills for more self-contained guidance

### Migration
Replace `pi-superpowers` with `pi-superpowers-plus` in your config — the companion packages are bundled, so a single pi-rex install covers everything (see Prerequisites):

```bash
pi install git:github.com/johnstegeman/pi-rex
```

Notes:
- If you keep both `pi-superpowers` and `pi-superpowers-plus` enabled, you may get duplicate/competing skill guidance.

### How the skills differ (leveraging pi)

`pi-superpowers-plus` uses pi's runtime capabilities alongside skill content:
- **Three-scenario TDD** — skills, agent templates, and plan templates all use the same model: new feature (full TDD), modifying tested code (run existing tests), trivial change (use judgment).
- The **widgets** from `pi-subagents` (live agents / FleetView) show progress above the editor, and this package's `beads-molecule-widget` extension (active workflow step) shows the active molecule in a Rex floating pane — one per tab, nothing in the pi TUI. (The old pi-beads widget was removed; beads issue/progress display now lives in this package's molecule widget.)
- Tools like **`beads_create`/`beads_update`/`beads_close`** and **`Agent`** store execution state and run subagents outside the prompt.
- Reference material that used to bloat a skill's `SKILL.md` was split into separate reference files in the skill's own directory (e.g. `reference/rationalizations.md`), which the agent reads on demand instead of loading everything up front. The six oversized skills now ship a `reference/` directory whose files are opened on demand via read-gates or index links in `SKILL.md`, so the inline file stays a lean decision tree.

The package ships **13 skills**, of which **11 are hidden** (`disable-model-invocation: true`) and load only when invoked via `/skill:`. The system prompt is the only always-on context, so it carries just the two visible skills — `using-superpowers` and `systematic-debugging`: **~52 tokens** of descriptions, versus the upstream [`coctostan/pi-superpowers`](https://github.com/coctostan/pi-superpowers) package's **~450 tokens** across all 13 visible skills. That bounded default context is what lets each `SKILL.md` stay lean rather than self-contained — it is a decision tree that links out to on-demand `reference/` files, so the always-on cost stays low and the full detail loads only when a skill is invoked.

The per-skill `SKILL.md` sizes below (approximate KB, at time of writing) compare each skill against the upstream package. After the reference split, `pi-superpowers-plus` is roughly **1.4x the upstream baseline** across the 12 shared skills (down from ~2x before the split); the split tracked in `pi-packages-axam` is complete. (The design spec's per-skill size estimates were rough targets, not goals; the measured values in the table supersede them.)

| Skill | pi-superpowers (KB) | pi-superpowers-plus (KB) | Change |
|---|---:|---:|---:|
| `brainstorming` | 2.5 | 10.6 | +324% |
| `dispatching-parallel-agents` | 6.2 | 6.5 | +5% |
| `executing-plans` | 2.7 | 5.3 | +95% |
| `finishing-a-development-branch` | 4.3 | 6.6 | +53% |
| `receiving-code-review` | 6.2 | 5.8 | -6% |
| `requesting-code-review` | 2.9 | 3.5 | +21% |
| `subagent-driven-development` | 10.2 | 23.4 | +129% |
| `systematic-debugging` | 9.8 | 5.1 | -48% |
| `test-driven-development` | 9.8 | 9.0 | -8% |
| `using-isolated-workspaces` | 5.5 | 8.1 | +47% |
| `using-superpowers` | — | 5.0 | — |
| `verification-before-completion` | 4.1 | 5.0 | +23% |
| `writing-plans` | 3.3 | 8.5 | +156% |
| `writing-skills` | 21.5 | — | — |

Across the 12 shared skills, total `SKILL.md` content is **67.5KB -> ~94.6KB**; across all 13, upstream is ~89.0KB and `pi-superpowers-plus` is ~99.5KB. (Upstream's 13th skill is `writing-skills`; this package's is `using-superpowers`.)

## The Workflow

The skills guide the agent through a consistent development cycle:

```
Brainstorm → Plan → Execute → Verify → Review → Finish
```

| Phase | Skill | What Happens |
|-------|-------|--------------|
| **Brainstorm** | `/skill:brainstorming` | Refines your idea into a design document via Socratic dialogue |
| **Plan** | `/skill:writing-plans` | Breaks the design into bite-sized TDD tasks with exact file paths and code |
| **Execute** | `/skill:executing-plans` or `/skill:subagent-driven-development` | Works through tasks in batches with review checkpoints |
| **Verify** | `/skill:verification-before-completion` | Runs tests and proves everything works - evidence before claims |
| **Review** | `/skill:requesting-code-review` | Dispatches a reviewer subagent to catch issues before merge |
| **Finish** | `/skill:finishing-a-development-branch` | Presents merge/PR/keep/discard options and cleans up |

Progress through the workflow is tracked as a real beads molecule — a dependency graph
poured from a formula, with human-approval gates as first-class nodes (design, spec, plan,
and smoke-test sign-off) instead of prose instructions. Plan tasks are beads with their
full instructions in the `description` field, not a separate markdown plan file; the spec
document remains a markdown file, linked from its bead via `--spec-id` for traceability.
This package's `beads-molecule-widget` extension renders the active pipeline's current/next step in a Rex floating pane (see below).

### Supporting Skills

These skills are used within the main workflow as needed:

| Skill | When It's Used |
|-------|---------------|
| `/skill:test-driven-development` | During execution |
| `/skill:systematic-debugging` | When tests fail repeatedly |
| `/skill:using-isolated-workspaces` | Before execution - creates an isolated workspace copy |
| `/skill:dispatching-parallel-agents` | When multiple independent problems need solving concurrently |
| `/skill:receiving-code-review` | When acting on review feedback - prevents blind agreement |

## The Workflow Widget

The `beads-molecule-widget` extension shows the active molecule's current and next step in **one Rex
floating pane per tab** — top right, ten rows, one of which is the `+N more…` tail when the view
overflows — and never in a pi TUI: the root session, extra splits and every subagent child draw
nothing beyond that one pane. It appears on the same triggers as before (`beads:changed`, a
non-empty `superpowers:phase`, and the per-turn `agent_start` backstop), and closes itself when its
owner goes away. Ownership is per Rex *window*, and the key is the pane's title: any block in our
own tab whose label starts with `Superpowers: ` is a widget, so the process that finds none creates
one and every other pi process in that tab stands down — a tab with several splits or subagent panes
still holds exactly one widget. The title is `Superpowers: <topic>` (the widget's first row moved
into it), it travels with the frame that produced it, and it stays inside the key: a title that
would not carry the prefix is refused rather than renaming our own block out of the registry. A pane
also lives only while there is something to show — a workflow with no rows left retires it after a
four-second grace unless a frame arrives first, and the next frame with content claims a fresh one.
It needs `rex whoami --json` to name the tab, and it paints with the pane's own renderer on the
runtime pi already ships — no new dependency. There is no non-Rex fallback: without a tab to name,
the widget is off. Owner and pane share state through files in
`$TMPDIR/pi-rex/widgets/window-<uuid>/<pid>/` — `frame.json` (rendered ANSI lines, owner → pane) and
`geometry.json` (the pane's real columns and rows, pane → owner) — both written atomically.

## How the Skills Work Together

Skills are markdown files the agent reads to learn *what* to do; discipline (TDD, investigating before fixing, verifying before claiming done) is entirely self-enforced by following the skill instructions — there's no runtime monitor watching for violations.

| Agent Behavior | Skill |
|---|---|
| Write test before code | `test-driven-development` (three-scenario) |
| Investigate before fixing | `systematic-debugging` |
| Run tests before claiming done | `verification-before-completion` |
| Follow workflow phases | All skills cross-reference each other |
| Dispatch implementation work | `subagent-driven-development` (uses the `Agent` tool from `pi-subagents`) |
| Review before merge | `requesting-code-review` (dispatches a `code-reviewer` agent) |

## Subagent Dispatch

Subagent dispatch is provided by `pi-subagents`. Inside Rex every subagent is a real `pi` process in its own minimized floating pane; outside Rex it runs **in-process** via the pi SDK — no subprocess, no stdout parsing, no hand-rolled inactivity watchdog. It ships with the pi-rex install (see Prerequisites); the `Agent`, `get_subagent_result`, and `steer_subagent` tools become available.

### Agent Templates

This package ships 6 agent templates (copy-in only — see Install):

| Agent | Purpose | Tools |
|-------|---------|-------|
| `implementer` | Strict TDD implementation | read, write, edit, bash |
| `worker` | General-purpose task execution | read, write, edit, bash |
| `code-reviewer` | Production readiness review (read-only); may spawn one nested `Explore` lookup per named question | read, bash, find, grep, ls |
| `task-reviewer` | Task review: spec compliance + code quality (read-only); may spawn one nested `Explore` lookup per named question | read, bash, find, grep, ls |
| `verifier` | Adversarial refutation of a single review finding (read-only) | read, bash, find, grep, ls |
| `explore` | Read-only code location/search (overrides the built-in Explore; inherits the session model) | read, bash, find, grep, ls |

Templates live in `agent-templates/*.md` and use YAML frontmatter (per the `pi-subagents` schema) to declare tools and a system prompt body. Copy them into `.pi/agents/` (project) or `~/.pi/agent/agents/` (global) so `pi-subagents` discovers them.

`explore.md` overrides the built-in `Explore` agent (pi-subagents overlays custom agents onto its defaults by exact name, so the frontmatter declares `name: Explore`). Having no `model:` pin, it inherits the session model instead of the built-in's `anthropic/claude-haiku-4-5` default, while keeping the same read-only toolset and fast-recon prompt.

**Nested lookups (`task-reviewer` and `code-reviewer`).** The `task-reviewer`
and `code-reviewer` templates set `allowed_subagents: Explore`, so a reviewer
can settle a bounded, named question with one nested read-only lookup instead
of bouncing it to the controller. This requires pi-subagents'
`maxSubagentDepth` ≥ 2 (the default is 2; `0` or `1` disables nesting
project-wide) and a re-copied template — templates are copy-in, so an older
copy has no nesting and the reviewer falls back to reporting `⚠️`. The
allowlist is `Explore` only: `general-purpose` carries all tools and would
hand the read-only reviewer write-capable delegation. `Explore` still ships
`bash`, so its read-only guarantee is prompt-enforced, not sandboxed. The
payoff is context isolation as much as reach: the exploration runs in the
child's context and only its synthesized answer returns, keeping the reviewer's
own window tight. Nested token spend rolls into the reviewer's totals, so
per-review cost attribution is preserved — there is no per-lookup attribution.
Workflow children get the same treatment: the workflow host spawns through the
same manager a direct `Agent` dispatch uses, so a `SubagentWorkflow`-spawned
agent whose type declares `allowed_subagents` receives the nested tools too.
The `final-review.js` finders, the `fix-loop.js` re-reviewers and the
`wave-parallel.js` task reviewers are all in this class — pinned by pi-subagents'
`test/e2e/workflow.e2e.test.ts`. The difference is accounting, not capability: a
workflow counts the agents its *script* launches, so grandchildren a child spawns
sit outside the run's `agentCount` and its cap and do not appear in its progress
tree. Nested spend still rolls into the child's totals, so per-review cost
attribution is unaffected.

**Fail-loud vs lenient dispatch.** With `fallbackSubagent: "none"`, the SDD agents dispatch by exact name only: `implementer`, `task-reviewer`, and `code-reviewer` resolve to the shipped templates, so a typo or an un-copied template fails loudly with the available-type list instead of silently substituting an all-tools agent. That's the point for the read-only reviewers (`code-reviewer`/`task-reviewer` carry only `read, bash, find, grep, ls`). The cost: any custom agent you add must be copied before dispatch works, and a missing template is a hard error rather than a fallback. Skip the strict setting if you prefer lenient dispatch (the pi-subagents default).

**Context costs.** With workflows enabled, tool-spec context per turn is dominated by pi-subagents' `SubagentWorkflow` description (≈ 4.9k tokens of prose — the fixed cost of having workflows, not reducible here) plus the `Agent` tool description. `toolDescriptionMode: "compact"` cuts the Agent description ~75% (≈ 1.1–1.4k → ≈ 250 tokens, roughly 0.9k saved per turn): worthwhile on small/local/flash models where tool-spec tokens are expensive relative to context, harmless on large ones. Compact is the recommended mode — pi-subagents' CI contract test keeps its load-bearing guardrails in lockstep with the full description, so nothing to maintain. Want your own prose? Set `custom` and ship `<cwd>/.pi/agent-tool-description.md` (project; `{{placeholders}}` keep the agent list live, a missing file falls back to `full`). Configure via `/agents → Settings → Tool description` or `subagents.json` (global `~/.pi/agent/subagents.json`, project `<cwd>/.pi/subagents.json`); takes effect on the next pi session.

### Per-agent-type models

This package can inject a chosen model into each `Agent` call by subagent type, instead of running every subagent on the session model. Configure it in either location:

- Global: `~/.pi/agent/subagent-models.json`
- Project: `<cwd>/.pi/subagent-models.json`

The file is optional. With an empty (or absent) `models` map, every subagent type
simply **inherits the session model** — nothing is injected:

```json
{
  "models": {}
}
```

Set only the types you want to override. For example, to run the builders and
reviewers on a stronger model than the session default:

```json
{
  "models": {
    "implementer": "claude-sonnet-4-5",
    "task-reviewer": "claude-sonnet-4-5",
    "code-reviewer": "claude-sonnet-4-5",
    "verifier": "claude-sonnet-4-5"
  }
}
```

Supported keys: `implementer`, `task-reviewer`, `code-reviewer`, `verifier`, `worker`, and `explore`. The project file wins per key over the global file (a key set only globally still applies; a key set in both takes the project value). Any type you leave unset (or unlisted) is injected nothing and simply **inherits the session model** — so a partial config is fine.

Two things beat the injection: a per-call `model` on the `Agent()` call, and a `model:` pin in the agent file's frontmatter. Both are honored as-is — if you (or a template) already chose a model, the config leaves it alone.

**`scopeModels` caveat.** With pi-subagents' `scopeModels: true` (shipped in [`config-examples/subagents.global.json`](config-examples/subagents.global.json)), an injected model is treated as caller-supplied and is validated against the model-scope allowlist; if it is out of scope the dispatch may **hard-error** rather than fall back. Use in-scope model ids in this config, or turn scoping off.

**Explore.** The shipped `explore` template is deliberately unpinned (it overrides the built-in `Explore` and inherits the session model). Setting the `explore` key here is how you give that override an explicit model.

To start from the (empty) example, copy it in — copy-in only, like the templates:

```bash
# Global (available everywhere) — pick this or the project-local option:
cp config-examples/subagent-models.json ~/.pi/agent/subagent-models.json

# Or project-local (this project only):
mkdir -p .pi && cp config-examples/subagent-models.json .pi/subagent-models.json
```

### Single Agent

```ts
Agent({
  subagent_type: "implementer",
  prompt: "Implement the retry logic per task bead proj-abc.3",
  description: "Implement retry logic",
})
```

### Parallel Tasks

Dispatch multiple `Agent` calls in the same response — pi runs sibling tool calls concurrently:

```ts
Agent({ subagent_type: "worker", prompt: "Fix failing test in auth.test.ts", description: "Fix auth tests" })
Agent({ subagent_type: "worker", prompt: "Fix failing test in cache.test.ts", description: "Fix cache tests" })
```

For long-running independent work where you want to keep working while agents run, add `run_in_background: true` to each call — you'll be notified on completion and can retrieve results with `get_subagent_result`.

### Resuming an Agent

Round 1-3 of a fix loop resume the original implementer's session:

```ts
Agent({ subagent_type: "implementer", resume: "<agent_id>", prompt: "<findings>" })
```

### Custom Agents

Add `.md` files to `.pi/agents/` (project) or `~/.pi/agent/agents/` (global). `pi-subagents` discovers them automatically (see its [Custom Agents](../pi-subagents/README.md#custom-agents) docs for the full frontmatter schema). The filename becomes the agent type name.

## Compared to Superpowers

Based on [Superpowers](https://github.com/obra/superpowers) by Jesse Vincent, ported to pi as [pi-superpowers](https://github.com/coctostan/pi-superpowers), then extended with pi-specific tooling.

| | [Superpowers](https://github.com/obra/superpowers) | [pi-superpowers](https://github.com/coctostan/pi-superpowers) | **pi-superpowers-plus** |
|---|---|---|---|
| **Platform** | Claude Code | pi | pi |
| **Skills** | 13 workflow skills | Same 13 skills (pi port) | Same 13 skills (three-scenario TDD, restored inline guidance) |
| **TDD discipline** | Skill tells agent the rules | Skill tells agent the rules | Skill tells agent the rules (three-scenario model) |
| **Debug discipline** | Manual discipline | Manual discipline | Manual discipline |
| **Subagent dispatch** | — | — | `pi-subagents` (`Agent` tool) + 6 agent templates |
| **TDD in subagents** | — | — | Three-scenario TDD instructions in agent templates + prompt templates |
| **Task tracking** | — | — | beads via forked `pi-beads` (`beads_create`/`beads_update`/`beads_close`) — persistent issues + wisps |
| **Reference content** | Everything in SKILL.md | Everything in SKILL.md | Inline guidance + separate reference files loaded on demand |

## Architecture

```
pi-superpowers-plus/
├── agent-templates/                  # Copy-in agent definitions (6 templates, not auto-loaded)
│   ├── implementer.md                # Strict TDD implementation agent
│   ├── worker.md                     # General-purpose task agent
│   ├── code-reviewer.md              # Production readiness reviewer
│   ├── task-reviewer.md              # Task reviewer (spec + code quality)
│   ├── verifier.md                   # Adversarial single-finding verifier (read-only)
│   └── explore.md                    # Built-in Explore override (read-only, inherits session model)
├── config-examples/                   # Recommended fail-closed dispatch configs
│   ├── subagents.global.json          # → ~/.pi/agent/subagents.json (global)
│   └── subagents.project.json         # → .pi/subagents.json (project-local)
├── skills/                           # 13 workflow skills (48 markdown files)
│   ├── using-superpowers/
│   ├── brainstorming/
│   ├── writing-plans/
│   ├── executing-plans/
│   ├── subagent-driven-development/
│   ├── test-driven-development/
│   ├── systematic-debugging/
│   ├── verification-before-completion/
│   ├── requesting-code-review/
│   ├── receiving-code-review/
│   ├── dispatching-parallel-agents/
│   ├── using-isolated-workspaces/
│   └── finishing-a-development-branch/
├── extensions/                        # Runtime pi extensions (.mjs) with .ts type sources
│   ├── phase-commands.mjs / .ts       # /skill: phase command expansion
│   ├── set-phase.mjs / .ts            # set_phase tool + phase lifecycle
│   ├── beads-molecule-widget.mjs / .ts # Live workflow-step widget (adapter: Rex pane + theme)
│   ├── beads-molecule-widget-controller.mjs  # Widget state controller (publishes to a surface)
│   └── formula-seed.mjs / .ts         # Seed formulas into a workspace
├── pane/                              # The widget's Rex floating pane (plain .mjs, no pi import)
│   ├── pane-bridge.mjs                # Claim the tab's pane, publish frames, calibrate height
│   ├── pane-protocol.mjs              # frame.json / geometry.json, written atomically
│   ├── pane-layout.mjs                # Pane bounds, row count, two-point height solve
│   ├── pane-runtime.mjs               # Which interpreter runs the renderer inside the pane
│   └── widget-pane.mjs                # The renderer the pane runs (paints ANSI, reports size)
├── formulas/                          # Formula definitions (superpowers-workflow.formula.toml)
├── test/                              # Decoupled node test scripts (extensions, pane, skills contract)
└── README.md
```

## Development

```bash
mise install && mise run setup              # the workspace tree from the root lockfile
mise run test:package pi-superpowers-plus   # biome check . + test/ scripts + SDD script tests
```

No compiled code ships — the package is markdown skills, agent templates, and plain `.mjs` extensions. `mise run test:package pi-superpowers-plus` runs `biome check .` plus the node test scripts under `test/` and the SDD script tests; `mise run check` from the repo root runs that and every other package's gate.

## Attribution

Skill content adapted from [Superpowers](https://github.com/obra/superpowers) by Jesse Vincent (MIT). This package builds on [pi-superpowers](https://github.com/coctostan/pi-superpowers). Subagent dispatch is provided by [`pi-subagents`](https://github.com/tintinweb/pi-subagents) and task tracking by beads (a [`pi-beads`](https://github.com/abix5/pi-beads) fork with `ephemeral`/wisp support; bundled with the pi-rex install).

## License

MIT - see [LICENSE](LICENSE) for details.
