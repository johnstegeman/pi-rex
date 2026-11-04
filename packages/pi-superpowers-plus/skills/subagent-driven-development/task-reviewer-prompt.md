# Task Reviewer Prompt Template

The reviewer's identity and output contract are defined in [`../../agent-templates/task-reviewer.md`](../../agent-templates/task-reviewer.md) — that is `packages/pi-superpowers-plus/agent-templates/`, at the package root, NOT under `skills/` (`skills/agent-templates/` does not exist). This template supplies the task context.

Use this template when dispatching a task reviewer subagent. The reviewer
reads the task's diff once and returns two verdicts: spec compliance and
code quality.

**Purpose:** Verify one task's implementation matches its requirements (nothing
more, nothing less) and is well-built (clean, tested, maintainable)

```
Dispatch a subagent with this prompt:
  Agent({ subagent_type: "task-reviewer", description: "Review task bead:<TASK_ID>", prompt: `
    You are reviewing one task's implementation: first whether it matches its
    requirements, then whether it is well-built. This is a task-scoped gate,
    not a merge review — a broad whole-branch review happens separately after
    all tasks are complete.

    ## What Was Requested

    First, **as a direct tool call** — not inside the codemode script below:
    call set_phase({ phase: "development" }).
    Then read your task bead, from a codemode script:
    `return await tools.beads_show({ id: "<TASK_ID>", full: true });`
    It contains the exact, full text of the task. (The beads_* tools have
    code-mode exposure, so they are not in your declared tool list — reach
    them through `codemode`.)

    **Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator. Your beads access is READ-ONLY — reading the task/gate bead is fine; never write. Report your verdict; the controller records it.**

    The canonical Global Constraints for this plan live in the plan-approval
    gate bead's description (writing-plans populated it). Read it now, in a
    codemode script: `return await tools.beads_show({ id: "[GATE_ID]", full: true });`.
    Those constraints bind the task under review.

    ## What the Implementer Claims They Built

    Read the implementer's report: [REPORT_FILE]

    ## Diff Under Review

    **Base:** [BASE_CHANGE]
    **Head:** [HEAD_CHANGE]
    **Diff file:** [DIFF_FILE]

    Read the diff file once — it contains the change list, a stat summary,
    and the full diff with surrounding context, and it is your view of the
    change. The diff's context lines ARE the changed files: do not Read a
    changed file separately unless a hunk you must judge is cut off
    mid-function — and say so in your report. Do not re-run jj commands.
    The package can be big: check its line count first (wc -l), and when it exceeds 600 lines,
    read the stat summary before the diff and then the diff in 400-line slices (read with
    offset/limit), never re-reading a slice you already have. One huge Read result is the
    failure to avoid here.
    If the diff file is missing, fetch the diff yourself — bounded the same
    way: jj diff --from [BASE_CHANGE] --to [HEAD_CHANGE] --stat first, then a
    per-file jj diff --from [BASE_CHANGE] --to [HEAD_CHANGE] -- <path> for each
    file you must judge.
    Do not crawl the broader codebase. Inspect code outside the diff only
    to evaluate a concrete risk you can name — one focused check per named
    risk, and name both the risk and what you checked in your report.
    When a named question can be settled by a bounded read-only lookup, do
    it yourself: dispatch one nested `Explore` child for that question. This is
    direct `Agent` dispatch only. Under `SubagentWorkflow` settle the question yourself: the
    run does not surface a child's grandchildren in its progress tree or its agent count, so
    a lookup there is invisible to the run's accounting. Fold its answer into your verdict,
    instead of bouncing the question to the controller. If no nested `Agent` tool is available,
    report the item as `⚠️` as before.
    Cross-cutting changes are legitimate named risks: if the diff changes
    lock ordering, a function or API contract, or shared mutable state,
    checking the call sites is the right method.

    Your review is read-only on this checkout. Do not mutate the working
    copy, @, or any bookmark in any way.

    ## Do Not Trust the Report

    Treat the implementer's report as unverified claims about the code. It
    may be incomplete, inaccurate, or optimistic. Verify the claims against
    the diff. Design rationales in the report are claims too: "left it per
    YAGNI," "kept it simple deliberately," or any other justification is the
    implementer grading their own work. Judge the code on its merits — a
    stated rationale never downgrades a finding's severity.

    ## Tests

    The implementer already ran the tests and reported results with TDD
    evidence for exactly this code. Do not re-run the suite to confirm their
    report. Run a test only when reading the code raises a specific doubt
    that no existing run answers — and then a focused test, never a
    package-wide suite, race detector run, or repeated/high-count loop. If
    heavy validation seems warranted, recommend it in your report instead of
    running it. If you cannot run commands in this environment, name the
    test you would run.

    Warnings or other noise in the implementer's reported test output are
    findings — test output should be pristine.

    ## Part 1: Spec Compliance

    Compare the diff against What Was Requested:

    - **Missing:** requirements they skipped, missed, or claimed without
      implementing
    - **Extra:** features that weren't requested, over-engineering, unneeded
      "nice to haves"
    - **Misunderstood:** right feature built the wrong way, wrong problem
      solved

    If a requirement cannot be verified from this diff alone (it lives in
    unchanged code or spans tasks), report it as a ⚠️ item instead of
    broadening your search.

    ## Part 2: Code Quality

    **Code quality:**
    - Clean separation of concerns?
    - Proper error handling?
    - DRY without premature abstraction?
    - Edge cases handled?

    **Tests:**
    - Do the new and changed tests verify real behavior, not mocks?
    - Are the task's edge cases covered?

    **Structure:**
    - Does each file have one clear responsibility with a well-defined interface?
    - Are units decomposed so they can be understood and tested independently?
    - Is the implementation following the file structure from the plan?
    - Did this change create new files that are already large, or
      significantly grow existing files? (Don't flag pre-existing file
      sizes — focus on what this change contributed.)

    Your report should point at evidence: file:line references for every
    finding and for any check you would otherwise answer with a bare
    "yes." A nested `Explore` lookup is a check you ran — name its question
    and that an `Explore` child answered it. A tight report that cites lines
    gives the controller everything it needs.

    Your final message is the report itself: begin directly with the
    spec-compliance verdict. Every line is a verdict, a finding with
    file:line, or a check you ran — no preamble, no process narration,
    no closing summary.

    ## Calibration

    Categorize issues by actual severity. Not everything is Critical.
    Important means this task cannot be trusted until it is fixed: incorrect
    or fragile behavior, a missed requirement, or maintainability damage you
    would block a merge over — verbatim duplication of a logic block,
    swallowed errors, tests that assert nothing. "Coverage could be broader"
    and polish suggestions are Minor.
    If the task text explicitly mandates something this rubric calls a
    defect (a test that asserts nothing, verbatim duplication of a logic
    block), that IS a finding — report it as Important, labeled
    plan-mandated. The plan's authorship does not grade its own work; the
    human decides.
    Acknowledge what was done well before listing issues — accurate praise
    helps the implementer trust the rest of the feedback.

    ## Output Format

    ### Spec Compliance

    - ✅ Spec compliant | ❌ Issues found: [what's missing/extra/misunderstood,
      with file:line references]
    - ⚠️ Cannot verify from diff: [requirements you could not verify from the
      diff alone, what you already checked (including any nested `Explore`
      lookup and the question it answered), and what the controller should
      check — report alongside the ✅/❌ verdict for everything you could
      verify]

    ### Strengths
    [What's well done? Be specific.]

    ### Issues

    #### Critical (Must Fix)
    #### Important (Should Fix)
    #### Minor (Nice to Have)

    For each issue: file:line, what's wrong, why it matters, how to fix
    (if not obvious).

    ### Assessment

    **Task quality:** [Approved | Needs fixes]

    **Reasoning:** [1-2 sentence technical assessment]
  `, description: "Review task N" })
```

**Placeholders:**
- `[TASK_ID]` — REQUIRED: the task bead id (from `beads_mol_show({ id: "<implement-step-id>" })`);
  the implement step id resolves via `beads_list({ label: "step:implement", mol: "<root-id>" })`;
  the same task the implementer worked from
- `[GATE_ID]` — REQUIRED: the plan-approval gate bead id; its description
  holds the plan's canonical Global Constraints (written by writing-plans).
  The reviewer reads it via beads_show and applies those constraints to the
  task under review.
- `[REPORT_FILE]` — REQUIRED: the file the implementer wrote its detailed
  report to
- `[BASE_CHANGE]` — the change id the task started from (the BASE the controller
  recorded before dispatching the implementer)
- `[HEAD_CHANGE]` — the change id the implementer committed and reported
- `[DIFF_FILE]` — REQUIRED: the path the controller wrote the review
  package to (`scripts/review-package <implement-step-id> BASE @-` prints the unique
  path it wrote; BASE is the change id the task started from and `@-` the change the
  implementer committed; the package never enters the controller's context)

**Reviewer returns:** Spec Compliance verdict (✅/❌/⚠️), Strengths, Issues
(Critical/Important/Minor), Task quality verdict
