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

    ## Range to Review

    **Base:** [BASE_SHA]
    **Head:** [HEAD_SHA]
    **Diff file:** [DIFF_FILE] (optional — a pre-generated review package path)

    If a diff file is provided, read it once — it contains the commit list,
    a stat summary, and the full diff with surrounding context, and it is your
    view of the change. Do not re-run git commands.
    The package can be big: check its line count first (wc -l), and when it exceeds 600 lines,
    read the stat summary before the diff and then the diff in 400-line slices (read with
    offset/limit), never re-reading a slice you already have. One huge Read result is the
    failure to avoid here.
    If no diff file is provided, fetch the diff yourself, bounded the same way.
    Both ends of the range came from the vcs tool; the diff between them is a plain
    git read, and it works in a git and a jj checkout alike:

    ```bash
    git diff --stat [BASE_SHA]..[HEAD_SHA]
    git diff [BASE_SHA]..[HEAD_SHA] -- "src/the-one-file.ts"   # one path per call
    ```

    ## Read-Only Review

    Your review is read-only on this checkout. Do not mutate the working tree, the index, HEAD, or branch state in any way, and never create a workspace or check out another revision — the review package you were given, or the diff you fetched per the section above, is your view of the change. Use `git show`, `git diff`, and `git log` to inspect history. For a second revision, ask the controller for the range's two ends — it gets them from `(await tools.vcs({ verb: "mergeBase" })).mergeBase` and `(await tools.vcs({ verb: "head" })).head.id` — rather than computing them yourself; the range diff itself stays a git read, which works in either checkout. Never move HEAD on this checkout.

  `, description: "Review completed work" })
````

**Placeholders:**
- `[DESCRIPTION]` — brief summary of what was built
- `[PLAN_OR_REQUIREMENTS]` — what it should do (task text, task bead id, or requirements)
- `[BASE_SHA]` — starting commit, from `(await tools.vcs({ verb: "mergeBase" })).mergeBase` for a whole-branch range; inside subagent-driven-development it is the per-task base recorded before the implementer was dispatched
- `[HEAD_SHA]` — ending commit, from `(await tools.vcs({ verb: "head" })).head.id`
- `[DIFF_FILE]` — optional: path to a pre-generated review package (commit list + stat summary + full diff). When provided, the reviewer reads it instead of running git diff. Used by subagent-driven-development's final whole-branch review.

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
