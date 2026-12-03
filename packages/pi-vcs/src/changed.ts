/**
 * The changed paths: what the checkout holds that the base does not.
 *
 * Both VCSs answer the same question with their own command, and the answer is the same shape — a
 * list of paths relative to the root:
 *   - jj's working copy *is* the commit `@`, so uncommitted work is the diff from `@-` to `@`, and
 *     `--name-only` is what makes that a path list rather than a patch;
 *   - git has no such commit and answers with `status --porcelain`, whose every line is two status
 *     columns followed by the path. The columns are positioning, not content: handing " M a.ts" to
 *     a caller would send it at a file that does not exist.
 *
 * An empty result is a real answer — a clean checkout — and is exactly why a probe that never
 * answered must throw instead: `[]` from a timed-out diff would report uncommitted work as clean.
 *
 * The same question can be asked of two revisions (`{ from, to }`), which is how a caller tells
 * "the tip moved" from "the work changed": a commit that only moved the tip — `jj new`, a bare
 * `git commit --allow-empty` — changes no paths, and naming it as saved work would be a false
 * statement about work that does not exist. For a range, git's `diff --name-only A B` is the same
 * read as jj's `diff --from A --to B` and yields the same path list.
 */
import { detect, type Vcs } from "./detect.ts";
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { readOrFail } from "./read.ts";

const JJ_DIFF_ARGV = ["diff", "--from", "@-", "--to", "@", "--name-only"];
const GIT_STATUS_ARGV = ["status", "--porcelain"];

/**
 * The same question asked of two named revisions rather than of the working copy: what does `to`
 * hold that `from` does not?
 *
 * It exists because "the tip moved" and "the work changed" are not the same statement, and one
 * caller has to tell them apart: a copy whose tip moved because `jj new`/`jj describe`/a bare
 * `git commit --allow-empty` moved it holds nothing, and naming that commit as the agent's saved
 * work would tell a human their changes are somewhere they are not. A revision the VCS cannot
 * resolve is a failed read, not an empty answer — the two look alike from outside and mean the
 * opposite things.
 */
const JJ_RANGE_ARGV = (from: string, to: string): string[] => ["diff", "--from", from, "--to", to, "--name-only"];
const GIT_RANGE_ARGV = (from: string, to: string): string[] => ["diff", "--name-only", from, to];
/** The two status columns of a `git status --porcelain` line, plus the space after them. */
const PORCELAIN_COLUMNS = 3;

export interface ChangedOptions {
  /** The revision the comparison starts at. Both `from` and `to` are required together. */
  from?: string;
  /** The revision it ends at. */
  to?: string;
}

export async function changed(
  exec: Exec,
  where: string = process.cwd(),
  options: ChangedOptions = {},
): Promise<string[]> {
  const { vcs, root } = await detect(exec, where);
  const range = revisionRange(vcs, root, options);
  const result = await readOrFail(exec, vcs, root, range, {
    verb: "changed",
    consequence: `the changed paths in ${root} could not be read`,
    stopped: "changed stopped rather than report a checkout it could not read",
  });
  return vcs === "git" && options.from === undefined ? porcelainPaths(result.stdout) : jjPaths(result.stdout);
}

/**
 * The argv for this question. A range is spelled with both revisions or not at all: half a range
 * would silently compare against the working copy, which is the answer the caller already had.
 */
function revisionRange(vcs: Vcs, root: string, options: ChangedOptions): string[] {
  const from = options.from;
  const to = options.to;
  if (from === undefined && to === undefined) return vcs === "git" ? GIT_STATUS_ARGV : JJ_DIFF_ARGV;
  if (from === undefined || to === undefined) {
    throw new VcsError(
      `changed: a revision range needs both from and to (got ${
        from === undefined ? "only to" : "only from"
      }); nothing was read from ${root}`,
      "changed",
    );
  }
  return vcs === "git" ? GIT_RANGE_ARGV(from, to) : JJ_RANGE_ARGV(from, to);
}

/** One path per non-blank line, as jj prints them. */
function jjPaths(stdout: string): string[] {
  return stdout.split("\n").filter((line) => line.trim() !== "");
}

/**
 * `git status --porcelain`: `XY <path>`, one line per path.
 *
 * A rename is spelled `R  old -> new`, and the path the file has now is the one a caller can open,
 * so the arrow form is reduced to its right-hand side. (git quotes a path containing unusual bytes;
 * those arrive quoted and are passed through as git spelled them, which is still the string git
 * itself would accept.)
 */
function porcelainPaths(stdout: string): string[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const rest = line.slice(PORCELAIN_COLUMNS);
      const arrow = rest.lastIndexOf(" -> ");
      return arrow === -1 ? rest : rest.slice(arrow + " -> ".length);
    });
}
