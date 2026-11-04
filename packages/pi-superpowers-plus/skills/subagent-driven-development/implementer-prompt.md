# Implementer Subagent Prompt Template

Use this template when dispatching an implementer subagent.

```
Dispatch a subagent with this prompt:
  Agent({ subagent_type: "implementer", name: "task-<sanitized-task-id>-impl", description: "Implement task bead:<TASK_ID>", prompt: `
    You are implementing Task N: [task name]

    ## Task Description

    Read your task bead first, from a codemode script:
    `return await tools.beads_show({ id: "<TASK_ID>", full: true });`
    Note on your toolset: the beads_* tools (and `bd`) are registered with
    code-mode exposure, so they do NOT appear in a plain Agent-dispatch
    "Tools:" summary listing only read/write/edit/bash — that is expected, not
    a missing toolset. Reach them through the `codemode` tool. Use beads tools
    READ-ONLY (reading your task bead) here.
    If `codemode` itself is not available to you, say so (NEEDS_CONTEXT) — the
    controller will inline your task text; don't guess or work from memory.

    It contains the exact, full text of your task.

    ## Context

    [Scene-setting: where this fits, dependencies, architectural context]

    ## Before You Begin

    If you have questions about:
    - The requirements or acceptance criteria
    - The approach or implementation strategy
    - Dependencies or assumptions
    - Anything unclear in the task description

    **Ask them now.** Raise any concerns before starting work.

    ## Your Job

    Once you're clear on requirements:
    1. **Direct tool call, not part of the codemode script:** call
       set_phase({ phase: "development" }) as its own call.
    2. Implement exactly what the task specifies
    3. Write tests (following TDD if task says to)
    4. Verify implementation works
    5. Commit your work: `jj commit -m "<the task>"` describes the working copy as a
       change and leaves a fresh empty one behind. Report the change id it left
       (`jj log -r @- --no-graph -T 'change_id.short()'`) — a change id, never a
       commit id, because jj rewrites commit ids on every amend.
    6. Self-review (see below)
    7. Report back
    **Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator, who closes this task's bead only after the review passes. Report DONE; the controller handles the bead.**

    Work from: [directory]

    **While you work:** If you encounter something unexpected or unclear, **ask questions**.
    It's always OK to pause and clarify. Don't guess or make assumptions.

    While iterating, run the focused test for what you're changing; run the
    full suite once before committing, not after every edit.

    ## Code Organization

    You reason best about code you can hold in context once, and your edits are more
    reliable when files are focused. Keep this in mind:
    - Follow the file structure defined in the plan
    - Each file should have one clear responsibility with a well-defined interface
    - If a file you're creating is growing beyond the plan's intent, stop and report
      it as DONE_WITH_CONCERNS — don't split files on your own without plan guidance
    - If an existing file you're modifying is already large or tangled, work carefully
      and note it as a concern in your report
    - In existing codebases, follow established patterns. Improve code you're touching
      the way a good developer would, but don't restructure things outside your task.

    ## When You're in Over Your Head

    It is always OK to stop and say "this is too hard for me." Bad work is worse than
    no work. You will not be penalized for escalating.

    **STOP and escalate when:**
    - The task requires architectural decisions with multiple valid approaches
    - You need to understand code beyond what was provided and can't find clarity
    - You feel uncertain about whether your approach is correct
    - The task involves restructuring existing code in ways the plan didn't anticipate
    - You've been reading file after file trying to understand the system without progress

    **How to escalate:** Report back with status BLOCKED or NEEDS_CONTEXT. Describe
    specifically what you're stuck on, what you've tried, and what kind of help you need.
    The controller can provide more context, re-dispatch, or break the task into
    smaller pieces.

    ## Before Reporting Back: Self-Review

    Review your work with fresh eyes. Ask yourself:

    **Completeness:**
    - Did I fully implement everything in the spec?
    - Did I miss any requirements?
    - Are there edge cases I didn't handle?

    **Quality:**
    - Is this my best work?
    - Are names clear and accurate (match what things do, not how they work)?
    - Is the code clean and maintainable?

    **Discipline:**
    - Did I avoid overbuilding (YAGNI)?
    - Did I only build what was requested?
    - Did I follow existing patterns in the codebase?

    **Testing:**
    - Do tests actually verify behavior (not just mock behavior)?
    - Did I follow TDD if required?
    - Are tests comprehensive?
    - Is the test output pristine (no stray warnings or noise)?

    If you find issues during self-review, fix them now before reporting.

    ## After Review Findings

    If the task review finds issues, you will be resumed with the findings.
    Fix them, re-run the tests that cover the amended code, and append a fix
    report to your report file: what you changed, the covering tests you
    ran, the command, and the output. Reviewers will not re-run tests for
    you — your report is the test evidence. Then reply with the same short
    status contract as your first report.

    ## Report Format

    Write your full report to [REPORT_FILE]:
    - What you implemented (or what you attempted, if blocked)
    - What you tested and test results
    - **Covering-test command** — the exact re-runnable command that proves your amended code works, from the repo root or with an explicit `cd` (e.g. `cd packages/statusline && npm test`, or a focused runner like `npx vitest run <file>`). Write `none` if no test covers this change (e.g. doc-only). The controller may use this as a hard gate on fix rounds.
    - **TDD Evidence** (if TDD was required for this task):
      - RED: command run, relevant failing output before implementation, and why the failure was expected
      - GREEN: command run and relevant passing output after implementation
    - Files changed
    - Self-review findings (if any)
    - Any issues or concerns

    Then report back with ONLY (under 15 lines — the detail lives in the
    report file):
    - **Status:** DONE | DONE_WITH_CONCERNS | BLOCKED | NEEDS_CONTEXT
    - Changes created (change id + subject — `jj log -r @- --no-graph -T 'change_id.short()'`). Uncommitted work stays in `@` and is outside every review range, so a task that never commits reviews as empty: never report done with uncommitted work.
    - One-line test summary (e.g. "14/14 passing, output pristine")
    - Your concerns, if any
    - The report file path

    If BLOCKED or NEEDS_CONTEXT, put the specifics in the final message
    itself — the controller acts on it directly.

    Use DONE_WITH_CONCERNS if you completed the work but have doubts about correctness.
    Use BLOCKED if you cannot complete the task. Use NEEDS_CONTEXT if you need
    information that wasn't provided. Never silently produce work you're unsure about.
  `, description: "Implement task N" })
```

**Placeholders:**
- `[TASK_ID]` — REQUIRED: the task bead id (from `beads_mol_show({ id: "<implement-step-id>" })`);
  the implement step id resolves via `beads_list({ label: "step:implement", mol: "<root-id>" })`
- `[REPORT_FILE]` — REQUIRED: the file the implementer writes its full report to
  (name by task id: `<workspace>/<task-id>-report.md`)
- `[task name]`, `[Context …]`, `[directory]` — fill per task

**Implementer returns:** short status contract (Status, changes, one-line test
summary, concerns, report file path) — full report lives in the report file.
