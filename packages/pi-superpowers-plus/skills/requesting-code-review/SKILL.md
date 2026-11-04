---
name: requesting-code-review
description: Use when completing tasks, implementing major features, or before merging to verify work meets requirements
disable-model-invocation: true
---

> **Related skills:** Before requesting review, verify with `/skill:verification-before-completion` that tests pass.

# Requesting Code Review

> **Reaching beads tools:** every `beads_*` tool has `codemode`/`deferred` exposure, so
> none is in your tool list. Call them from a `codemode` script —
> `await tools.beads_update({ ... })` — and find the deferred ones with
> `await searchTools("beads")`. The call shapes below are that script's arguments.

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

**1. Get the change ids:**
```bash
BASE=$(jj log -r 'fork_point(main | @)' -n 1 --no-graph -T 'change_id.short()')   # branch point; adopt the repo's base bookmark if not main
HEAD_CHANGE=$(jj log -r @- --no-graph -T 'change_id.short()')                     # the last committed change
```

Both are **change ids**, never commit ids: jj rewrites a commit id on every amend, and a change id survives the rewrite.

Inside `/skill:subagent-driven-development`, pass the per-task BASE recorded before the implementer was dispatched — never the previous change `@--`, which drops all but the last change of a multi-change task.

**2. Dispatch code reviewer subagent:**

Dispatch a `code-reviewer` subagent, filling the template at [code-reviewer.md](code-reviewer.md)

**Placeholders:**
- `{DESCRIPTION}` - Brief summary of what you built
- `{PLAN_OR_REQUIREMENTS}` - What it should do
- `{BASE_CHANGE}` - Change id the work started from
- `{HEAD_CHANGE}` - Change id of the last committed change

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

BASE=$TASK_BASE   # the per-task base change id recorded before the implementer was dispatched
HEAD_CHANGE=$(jj log -r @- --no-graph -T 'change_id.short()')

[Dispatch code reviewer subagent]
  DESCRIPTION: Added verifyIndex() and repairIndex() with 4 issue types
  PLAN_OR_REQUIREMENTS: the task bead <task-id> (read via `beads_show({ id: "<task-id>", full: true })`)
  BASE_CHANGE: nwqptmmk
  HEAD_CHANGE: rxvtzkyu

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
