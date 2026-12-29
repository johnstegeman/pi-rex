---
name: requesting-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
disable-model-invocation: true
---

> **Related skills:** Before requesting review, verify with `/skill:verification-before-completion` that tests pass.

# Requesting Code Review

> **Reaching beads tools:** every `beads_*` tool has `codemode`/`deferred` exposure, so
> none is in your tool list — but every one is a `tools` method in a `codemode` script,
> callable by name with no lookup first: `await tools.beads_update({ ... })`. Deferred
> only means the prompt does not list the name; `await searchTools("beads")` lists them
> if a name ever misses. The call shapes below are that script's arguments.

Dispatch a code reviewer subagent to catch issues before they cascade. The reviewer gets precisely crafted context for evaluation — never your session's history.

**Core principle:** Review early, review often.

Call `set_phase({ phase: "development" })` — code review is still the development phase.

## When to Request Review

**Mandatory:**
- Per-task review is handled by the `/skill:subagent-driven-development` `task-reviewer` gate; use this skill for whole-branch / feature review.
- After completing major feature
- Before merge to main

**Optional but valuable:**
- When stuck (fresh perspective)
- Before refactoring (baseline check)
- After fixing complex bug

## How to Request

**1. Get the range from the vcs tool** (`vcs` has codemode exposure too, like the `beads_*` tools):

```
// in a codemode script
// BASE_SHA: the branch point. The module prefers origin/main, then main (in a jj checkout: the
// trunk or the `main` bookmark), and refuses loudly when neither resolves.
const BASE_SHA = (await tools.vcs({ verb: "mergeBase" })).mergeBase
const HEAD_SHA = (await tools.vcs({ verb: "head" })).head.id
```

Inside `/skill:subagent-driven-development`, pass the per-task BASE recorded before the implementer was dispatched — never `HEAD~1`, which drops all but the last commit of a multi-commit task.

**2. Dispatch code reviewer subagent:**

Dispatch a `code-reviewer` subagent, filling the template at [code-reviewer.md](code-reviewer.md)

**Placeholders:**
- `{DESCRIPTION}` - Brief summary of what you built
- `{PLAN_OR_REQUIREMENTS}` - What it should do
- `{BASE_SHA}` - Starting commit
- `{HEAD_SHA}` - Ending commit

**3. Act on feedback:**
- Fix Critical issues immediately
- Fix Important issues before proceeding
- Minor issues: inside a molecule-driven cycle, disposition them in-session — fix now, drop a
  non-issue, or defer with the human's ruling (see the SDD
  [`../subagent-driven-development/reference/disposition.md`](../subagent-driven-development/reference/disposition.md));
  never file a bead for one on your own. Standalone (no workflow molecule), note them for later.
- Push back if reviewer is wrong (with reasoning)

## Example

```
[Just completed Task 2: Add verification function]

You: Let me request code review before proceeding.

const BASE_SHA = TASK_BASE   // the per-task base recorded before the implementer was dispatched
const HEAD_SHA = (await tools.vcs({ verb: "head" })).head.id

[Dispatch code reviewer subagent]
  DESCRIPTION: Added verifyIndex() and repairIndex() with 4 issue types
  PLAN_OR_REQUIREMENTS: the task bead <task-id> (read via `beads_show({ id: "<task-id>", full: true })`)
  BASE_SHA: a7981ec
  HEAD_SHA: 3df7661

[Subagent returns]:
  Strengths: Clean architecture, real tests
  Issues:
    Important: Missing progress indicators
    Minor: Magic number (100) for reporting interval
  Assessment: Ready to proceed

You: [Fix progress indicators]
[Continue to Task 3]
```

## Common Rationalizations

| Excuse | Reality |
|--------|---------|
| "I'll just review the diff myself instead of dispatching a reviewer" | You're the coordinator — reviewing the diff inline burns the context window you need to keep driving the work. Dispatch a reviewer subagent: the diff and the evaluation live in its context, and only the findings come back to you. |
| "The reviewer needs my whole session history to understand the change" | Hand it precisely crafted context, never your session's history. That keeps the reviewer on the work product, not your thought process. |

## Red Flags

**Never:**
- Skip review because "it's simple"
- Ignore Critical issues
- Proceed with unfixed Important issues
- Argue with valid technical feedback

**If reviewer wrong:**
- Push back with technical reasoning
- Show code/tests that prove it works
- Request clarification

See template at: [code-reviewer.md](code-reviewer.md)
