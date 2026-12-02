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
 * mode with a confusing symptom, not a smaller failure.
 *
 * A probe that never ran is not an answer. If git cannot be spawned, the checkout is not
 * "non-colocated", it is unreadable: converting it would run a mutating command on a repo whose
 * state was already right, then fail the same way and blame the colocation. So the two
 * not-an-answer codes (`SPAWN_FAILED_EXIT`, and a missing jj binary — which is a legitimate
 * "no jj here") are handled before the conversion, and everything that fails afterwards carries
 * the failing command's own exit code and stderr into the error.
 *
 * A jj binary that is not installed (rather than "not a jj repo") reads as a failed jj probe,
 * so a plain git machine needs no jj at all.
 */
import { VcsError } from "./errors.ts";
import { SPAWN_FAILED_EXIT, gitRead, type Exec, type ExecResult } from "./exec.ts";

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

const JJ_ROOT_ARGV = ["workspace", "root"];
const COLOCATE_ARGV = ["git", "colocation", "enable"];

export async function detect(exec: Exec, where: string): Promise<VcsState> {
  const jj = await exec("jj", JJ_ROOT_ARGV, { cwd: where });

  if (jj.code !== 0) {
    const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);
    if (git.code === 0) {
      return { vcs: "git", root: git.stdout.trim(), colocated: false, notices: [] };
    }
    if (git.code === SPAWN_FAILED_EXIT) throw missingGit(where, git);
    // Both probes ran and neither said yes: nothing to convert, nothing half-created.
    throw new VcsError(`not a git or jj checkout: ${where}`, "detect");
  }

  const root = jj.stdout.trim();
  const git = await gitRead(exec, root, GIT_TOPLEVEL_ARGV);

  if (git.code === 0) {
    return { vcs: "jj", root, colocated: true, notices: [] };
  }

  // Before anything mutates: a git that never started says nothing about colocation.
  if (git.code === SPAWN_FAILED_EXIT) throw missingGit(root, git);

  // A non-colocated jj checkout: git sees no repository at all, so every git read below would
  // fail. `jj git colocation enable` is idempotent and is jj doing the mutating — the rule
  // that git stays read-only in a jj checkout holds.
  const enable = await exec("jj", COLOCATE_ARGV, { cwd: root });
  if (enable.code !== 0) throw new VcsError(colocationRefused(root, enable), "detect");

  const reprobe = await gitRead(exec, root, GIT_TOPLEVEL_ARGV);
  if (reprobe.code === SPAWN_FAILED_EXIT) throw missingGit(root, reprobe);
  if (reprobe.code !== 0) throw new VcsError(colocationIncomplete(root, reprobe), "detect");

  return {
    vcs: "jj",
    root,
    colocated: true,
    notices: [`colocated ${root} with git (jj git colocation enable)`],
  };
}

/**
 * The failing command's own words, if it left any — its first line, where every CLI puts the
 * reason ("error: unrecognized subcommand 'colocation'"), rather than the usage text that
 * follows. A spawn failure carries its errno here too: `execFile` puts it in the error, not in
 * stderr, and that string is the only surviving explanation.
 */
function reason(result: ExecResult): string {
  const stderr = result.stderr.trim();
  return stderr === "" ? "" : ` (${stderr.split("\n")[0]})`;
}

function missingGit(dir: string, probe: ExecResult): VcsError {
  return new VcsError(
    `git is not available: the git command could not be started while inspecting ${dir}` +
      `${reason(probe)}. Install git and retry — a jj checkout is read through git, ` +
      "so colocation needs both CLIs",
    "detect",
  );
}

function colocationRefused(root: string, enable: ExecResult): string {
  return (
    `this jj repo could not be colocated with git: jj git colocation enable exited ${enable.code}` +
    `${reason(enable)}. Upgrade jj (colocation needs 0.47 or newer), or run ` +
    `jj git colocation enable in ${root} and retry`
  );
}

function colocationIncomplete(root: string, reprobe: ExecResult): string {
  // No "run the command and retry" here: it just ran and succeeded, so repeating it is not the
  // remedy. Say what the state actually is and where to look.
  return (
    `this jj repo could not be colocated with git: jj git colocation enable succeeded, ` +
    `but git still cannot see ${root}${reason(reprobe)}. ` +
    "Check that git can read this directory — a nested or broken .git is the usual cause"
  );
}
