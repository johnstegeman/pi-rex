/**
 * isolation.ts — the isolation vocabulary, in one place.
 *
 * The value is `workspace`: an agent that asks for isolation gets a temporary
 * jj workspace, a copy of the repo it can work in without touching the
 * caller's change. `worktree` is the pre-0.5 spelling of the same thing, kept
 * working at every boundary — tool params, agent frontmatter, persisted
 * schedule jobs, workflow journals — and never documented.
 *
 * One function does the mapping, and every boundary calls it, because a
 * spelling that only *some* boundary understands is worse than one none does:
 * `isolation: worktree` in a frontmatter used to parse to `undefined` after the
 * rename, which ran the agent unisolated — the opposite of what the file asked
 * for, with nothing to see in the result.
 *
 * `off` is a value rather than a synonym for "absent" because agent config
 * outranks tool-call params: in an agent file it is a genuine veto, while an
 * omitted field lets the caller's request through. It survives parsing so
 * that precedence can be resolved before anything is collapsed to `undefined`.
 */

export type IsolationMode = "workspace" | "off";

/** The values this module documents, in the order they should be offered. */
export const ISOLATION_VALUES: readonly IsolationMode[] = ["workspace", "off"];

/**
 * Every spelling that means `"workspace"`, canonical first.
 *
 * Exported because a boundary that cannot call {@link normaliseIsolation} — the
 * workflow worker's inlined source, chiefly — still has to accept every spelling
 * that means `workspace`, `"worktree"` included. A second copy of the list would
 * drift from this one, and a spelling only one side knows is the trap this module
 * exists to prevent.
 */
export const WORKSPACE_ISOLATION_SPELLINGS: readonly string[] = ["workspace", "worktree"];

/**
 * Map any accepted spelling onto the canonical value, or `undefined` for
 * anything this codebase does not accept.
 *
 * pi's frontmatter parser is not YAML 1.1 — bare `off` and `no` arrive as
 * strings and only `false` becomes a boolean — so all three spellings are
 * accepted rather than leaving an author's intent silently dropped.
 */
export function normaliseIsolation(value: unknown): IsolationMode | undefined {
  if (typeof value === "string" && WORKSPACE_ISOLATION_SPELLINGS.includes(value)) {
    return "workspace";
  }
  if (value === "off" || value === "none" || value === "no" || value === false) return "off";
  return undefined;
}
