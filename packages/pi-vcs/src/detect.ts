/**
 * Detection: which VCS owns this directory, and is the checkout in the shape the rest of
 * pi-rex can rely on?
 *
 * Two probes, no configuration: `jj workspace root` (exits 1 outside a jj repo) and
 * `git --no-optional-locks rev-parse --show-toplevel` (non-zero outside a git repo). jj is
 * probed first because a colocated jj checkout answers both — and there the answer is jj, so
 * that only jj mutates VCS state.
 *
 * A jj checkout that git cannot see is converted here, exactly once, and says so in `notices`.
 * The alternative — leaving it unconverted and having every later read fail — is a degraded
 * mode with a confusing symptom, not a smaller failure. A jj that cannot be converted is a
 * loud error naming the command to run.
 *
 * A jj binary that is not installed (rather than "not a jj repo") reads as a failed jj probe,
 * so a plain git machine needs no jj at all.
 */
import { VcsError } from "./errors.ts";
import { gitRead, type Exec } from "./exec.ts";

export type Vcs = "git" | "jj";

export interface VcsState {
  vcs: Vcs;
  /** The checkout root: the jj workspace root, or git's toplevel. */
  root: string;
  /** True when a jj checkout is colocated with git (or when the VCS *is* git). */
  colocated: boolean;
  /** One line per state change this call made — empty when it made none. */
  notices: string[];
}

/** `git rev-parse --show-toplevel`, the argv part only; gitRead adds the read-only flag. */
const GIT_TOPLEVEL_ARGV = ["rev-parse", "--show-toplevel"];

export async function detect(exec: Exec, where: string): Promise<VcsState> {
  const jj = await exec("jj", ["workspace", "root"], { cwd: where });

  if (jj.code !== 0) {
    const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);
    if (git.code === 0) {
      return { vcs: "git", root: git.stdout.trim(), colocated: false, notices: [] };
    }
    // Neither probe answered: nothing to convert, and nothing half-created.
    throw new VcsError(`not a git or jj checkout: ${where}`, "detect");
  }

  const root = jj.stdout.trim();

  if ((await gitRead(exec, root, GIT_TOPLEVEL_ARGV)).code === 0) {
    return { vcs: "jj", root, colocated: true, notices: [] };
  }

  // A non-colocated jj checkout: git sees no repository at all, so every git read below would
  // fail. `jj git colocation enable` is idempotent and is jj doing the mutating — the rule
  // that git stays read-only in a jj checkout holds.
  await exec("jj", ["git", "colocation", "enable"], { cwd: root });

  if ((await gitRead(exec, root, GIT_TOPLEVEL_ARGV)).code !== 0) {
    throw new VcsError(
      "this jj repo could not be colocated with git; run jj git colocation enable in " + root + " and retry",
      "detect",
    );
  }

  return {
    vcs: "jj",
    root,
    colocated: true,
    notices: [`colocated ${root} with git (jj git colocation enable)`],
  };
}
