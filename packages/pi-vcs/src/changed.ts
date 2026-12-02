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
 */
import { detect } from "./detect.ts";
import type { Exec } from "./exec.ts";
import { readOrFail } from "./read.ts";

const JJ_DIFF_ARGV = ["diff", "--from", "@-", "--to", "@", "--name-only"];
const GIT_STATUS_ARGV = ["status", "--porcelain"];
/** The two status columns of a `git status --porcelain` line, plus the space after them. */
const PORCELAIN_COLUMNS = 3;

export async function changed(exec: Exec, where: string = process.cwd()): Promise<string[]> {
  const { vcs, root } = await detect(exec, where);
  const argv = vcs === "git" ? GIT_STATUS_ARGV : JJ_DIFF_ARGV;
  const result = await readOrFail(exec, vcs, root, argv, {
    verb: "changed",
    consequence: `the changed paths in ${root} could not be read`,
    stopped: "changed stopped rather than report a checkout it could not read",
  });
  return vcs === "git" ? porcelainPaths(result.stdout) : jjPaths(result.stdout);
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
