# Code Reviewer Prompt Template

Use this template when dispatching a code reviewer subagent.

**Purpose:** Review completed work against requirements and code quality standards before it cascades into more work.

````
Dispatch a subagent with this prompt:
  Agent({ subagent_type: "code-reviewer", prompt: `
    Your role, bounded-lookup policy, and required output format are defined in [`../../agent-templates/code-reviewer.md`](../../agent-templates/code-reviewer.md) — that is `packages/pi-superpowers-plus/agent-templates/`, at the package root, NOT under `skills/`.

    ## What Was Implemented

    [DESCRIPTION]

    ## Requirements / Plan

    [PLAN_OR_REQUIREMENTS]

    ## Change Range to Review

    **Base:** [BASE_CHANGE]
    **Head:** [HEAD_CHANGE]
    **Diff file:** [DIFF_FILE] (optional — a pre-generated review package path)

    If a diff file is provided, read it once — it contains the change list,
    a stat summary, and the full diff with surrounding context, and it is your
    view of the change. Do not re-run jj commands.
    The package can be big: check its line count first (wc -l), and when it exceeds 600 lines,
    read the stat summary before the diff and then the diff in 400-line slices (read with
    offset/limit), never re-reading a slice you already have. One huge Read result is the
    failure to avoid here.
    If no diff file is provided, fetch the diff yourself, bounded the same way:

    ```bash
    jj diff --from [BASE_CHANGE] --to [HEAD_CHANGE] --stat
    jj diff --from [BASE_CHANGE] --to [HEAD_CHANGE] -- "src/the-one-file.ts"   # one path per call
    ```

    ## Read-Only Review

    Your review is read-only on this checkout. Do not mutate the working copy, `@`, or any bookmark in any way. Use read-only commands like `jj show`, `jj diff`, and `jj log` to inspect history — never `jj new`, `jj squash`, `jj abandon` or a rebase on this workspace. If you need the tree of a different change, read it out with `jj diff --from <change> --to <change>` or a per-file `jj file show -r <change> <path>` into a temporary directory — never move `@` on this checkout.

  `, description: "Review completed work" })
````

**Placeholders:**
- `[DESCRIPTION]` — brief summary of what was built
- `[PLAN_OR_REQUIREMENTS]` — what it should do (task text, task bead id, or requirements)
- `[BASE_CHANGE]` — change id the work started from
- `[HEAD_CHANGE]` — change id of the last committed change (`@-`)
- `[DIFF_FILE]` — optional: path to a pre-generated review package (change list + stat summary + full diff). When provided, the reviewer reads it instead of running a range diff. Used by subagent-driven-development's final whole-branch review.

**Reviewer returns:** Strengths, Issues (Critical / Important / Minor), Recommendations, Assessment

## Example Output

```
### Strengths
- Clean database schema with proper migrations (db.ts:15-42)
- Comprehensive test coverage (18 tests, all edge cases)
- Good error handling with fallbacks (summarizer.ts:85-92)

### Issues

#### Important
1. **Missing help text in CLI wrapper**
   - File: index-conversations:1-31
   - Issue: No --help flag, users won't discover --concurrency
   - Fix: Add --help case with usage examples

2. **Date validation missing**
   - File: search.ts:25-27
   - Issue: Invalid dates silently return no results
   - Fix: Validate ISO format, throw error with example

#### Minor
1. **Progress indicators**
   - File: indexer.ts:130
   - Issue: No "X of Y" counter for long operations
   - Impact: Users don't know how long to wait

### Recommendations
- Add progress reporting for user experience
- Consider config file for excluded projects (portability)

### Assessment

**Ready to merge: With fixes**

**Reasoning:** Core implementation is solid with good architecture and tests. Important issues (help text, date validation) are easily fixed and don't affect core functionality.
```
