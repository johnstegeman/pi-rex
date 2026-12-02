# Quick Reference

## The verbs this skill uses

All are calls on the `vcs` tool (`codemode` exposure, like the `beads_*` tools), so they run from a
script: `await tools.vcs({ verb: "…", … })`.

| Verb | Arguments | What it answers |
|------|-----------|-----------------|
| `status` | — | `{ status }` → `{ root, base, dirty, … }`: where the checkout is, where `main` lives, whether it holds uncommitted work |
| `workspace.new` | `dir`, optional `from`, optional `name` (default: the last path segment of `dir`) | `{ "workspace.new": { path, name, provisioned, notices } }`: the created copy, provisioned from its own lockfiles; refuses a dirty source with no `from` |
| `commit` | `message`, optional `where` (default: the current directory), optional `bookmark` | `{ commit: { id, ref?, … } }`: records everything the copy holds, and names it when a bookmark is given |
| `workspace.rm` | `dir` (the copy's root) | `{ "workspace.rm": { removed } }`: removes the copy, and refuses one holding uncommitted work |

## Situation to action

| Situation | Action |
|-----------|--------|
| `root` differs from `base` | Already in an isolated workspace copy — skip creation (Step 0) |
| `root` equals `base` | Ask for consent, then create (Step 1) |
| `dirty: true`, no `from` given | `workspace.new` will refuse — commit through `commit`, or pass `from` |
| `.workspaces/` exists | Use it (verify ignored) |
| `workspaces/` exists | Use it (verify ignored) |
| Both exist | Use `.workspaces/` |
| Neither exists | Check the instruction file, then default to `.workspaces/` |
| Directory not ignored | Add it to the ignore file, commit, then create |
| `workspace.new` refuses | Read the message: commit first, pass `from`, or run from the directory it names |
| Creation failed part-way | The error names the partial copy — remove it before retrying |
| Copy has no known lockfile | Nothing was installed and `notices` says so — do not assume dependencies exist |
| Tests fail during baseline | Report the failures and ask |
| `workspace.rm` refuses | The copy holds uncommitted work — commit and name it, then remove |
| `workspace.rm` refuses a path | Pass the copy's root, not a directory inside it |
