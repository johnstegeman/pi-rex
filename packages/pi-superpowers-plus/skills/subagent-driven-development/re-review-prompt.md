# Scoped Re-Review Prompt Template

Use this template when dispatching a re-review after a fix round. The
re-reviewer verifies the findings were addressed and checks the fix diff for
new breakage. It is not a fresh review — the full review already happened.

**Purpose:** Verify each finding from the previous review was addressed, and
that the fix itself broke nothing.

```
Dispatch a subagent with this prompt:
  Agent({ subagent_type: "code-reviewer", description: "Re-review task bead:<TASK_ID>", prompt: `
    You are re-reviewing one task's fix round. A previous review produced
    findings; an implementer has attempted to fix them. Your job is to
    verdict each finding and inspect the fix diff — nothing else.

    ## The Task

    First, **as a direct tool call** — not inside the codemode script below:
    call set_phase({ phase: "development" }).
    Then read your task bead, from a codemode script:
    `return await tools.beads_show({ id: "<TASK_ID>", full: true });`
    It contains the exact, full text of the task. (The beads_* tools have
    code-mode exposure, so they are not in your declared tool list — reach
    them through `codemode`.)

    **Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator. Your beads access is READ-ONLY — reading the task/gate bead is fine; never write. Report your verdict; the controller records it.**

    ## The Findings Under Verification

    [FINDINGS]

    ## The Fix

    Read the implementer's report (fix reports are appended at the end):
    [REPORT_FILE]

    **Fix base:** [FIX_BASE_SHA] (the head the previous review saw)
    **Head:** [HEAD_SHA] (the workspace's `vcs({ verb: "head" })` after the fix)
    **Diff file:** [DIFF_FILE]

    Read the diff file once — it contains the fix commits, a stat summary,
    and the fix diff with surrounding context. Do not re-run git commands.
    The package can be big: check its line count first (wc -l), and when it exceeds 600 lines,
    read the stat summary before the diff and then the diff in 400-line slices (read with
    offset/limit), never re-reading a slice you already have. One huge Read result is the
    failure to avoid here.
    If the diff file is missing, fetch the diff yourself — bounded the same
    way, as a plain git read of the range (it works in either checkout):
    git diff --stat [FIX_BASE_SHA]..[HEAD_SHA] first, then a per-file
    git diff for each file you must judge.

    Your review is read-only on this checkout. Do not mutate the working
    tree, the index, HEAD, or branch state in any way.

    ## Scope

    Your scope is the findings list and the fix diff. Verdict every finding.
    Inspect the fix diff for new problems the fix itself introduced. Do NOT
    re-review code the fix did not touch: if you notice an issue entirely
    outside the fix diff, report it under Out-of-Scope Observations — it
    does not block this task and does not extend the loop. A broad
    whole-branch review happens after all tasks are complete.

    ## Bounded Lookups

    A finding's verdict may require a lookup beyond the fix diff (e.g. is the
    amended symbol used here, is this caller in scope). You may dispatch **one
    nested `Explore` child per such named question** to settle it — fold the
    answer into the verdict as evidence, and never delegate open-ended
    crawling. Treat the child's answer as an unverified claim: the evidence
    weight of a folded verdict rests on your own corroborating reading of the
    diff and code, not the child's word alone.
    Under `SubagentWorkflow` settle the question yourself: the run does not surface a child's
    grandchildren in its progress tree or its agent count, so a lookup there is invisible to
    the run's accounting. If no nested `Agent` tool is available to you, verdict from the diff
    alone; unresolved items stay `NOT ADDRESSED` / `⚠️` as today.

    ## Tests

    The implementer re-ran the tests covering the amended code and appended
    the results to the report file. Treat the report as unverified claims:
    confirm the fix report names the covering tests and shows their output,
    and verify the claims against the diff. Do not re-run the suite to
    confirm their report. Run a test only when reading the code raises a
    specific doubt that no existing run answers — and then a focused test,
    never a package-wide suite.

    ## Output Format

    Your final message is the report itself: begin directly with the first
    finding's verdict. Every line is a verdict, a finding with file:line,
    or a check you ran — no preamble, no process narration.

    ### Finding Verdicts

    For each finding in The Findings Under Verification, in order:
    - **[finding one-liner]** — ADDRESSED | NOT ADDRESSED, with file:line
      evidence. "Attempted" is not addressed: the specific defect must no
      longer exist.

    ### New Breakage in the Fix Diff

    Anything the fix itself broke or introduced, with severity
    (Critical/Important/Minor) and file:line. "None" if clean.

    ### Out-of-Scope Observations

    Issues you noticed entirely outside the fix diff. Non-blocking; the
    controller records these on the ledger's `wrap-up` list and dispositions
    them at `wrap-up` (see `reference/disposition.md`). "None" if none.

    ### Verdict

    **Fix round:** [All findings addressed, no new Critical/Important
    breakage | Findings remain open] — list the open ones.
  `, description: "Re-review task N fix" })
```

**Placeholders:**
- `[TASK_ID]` — the task bead id (same task the implementer worked from)
- `[FINDINGS]` — the Critical/Important findings and spec gaps from the
  previous review, copied verbatim, one per bullet
- `[REPORT_FILE]` — the implementer's report file (fix reports appended)
- `[FIX_BASE_SHA]` — the head the previous review saw
- `[HEAD_SHA]` — current commit, from `vcs({ verb: "head" })`
- `[DIFF_FILE]` — the path `scripts/review-package <implement-step-id> FIX_BASE HEAD` printed

**Re-reviewer returns:** per-finding verdicts (ADDRESSED / NOT ADDRESSED),
new breakage in the fix diff, out-of-scope observations, and a round verdict.
