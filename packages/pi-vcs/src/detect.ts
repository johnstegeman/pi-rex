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
 * A probe that never answered is not a "no". A timeout (124) or a command that could not be
 * started (127) says nothing about the directory, so reading it as "this is not the VCS" hands
 * the decision to the other probe: with a timed-out jj probe, a colocated jj checkout comes
 * back as `{vcs:"git"}` — the wrong VCS for every verb above this one — and with a timeout on
 * git, a jj checkout gets converted on evidence that does not exist. Both are refused before
 * anything else happens. The one exception is deliberate: a jj that could not be *spawned* is
 * the ordinary answer on a machine without jj, where a git checkout is a supported shape, so
 * only a jj *timeout* is fatal there.
 *
 * Everything that does fail carries the failing command's own exit code and stderr into the
 * error, so an old jj surfaces its "unrecognized subcommand" instead of a remedy that would
 * not have helped.
 */
import { VcsError } from "./errors.ts";
import { SPAWN_FAILED_EXIT, TIMEOUT_EXIT, gitRead, type Exec, type ExecResult } from "./exec.ts";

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
/** The same command as it reaches the process, for error messages. */
const GIT_READ_ARGV = ["--no-optional-locks", ...GIT_TOPLEVEL_ARGV];

const JJ_ROOT_ARGV = ["workspace", "root"];
const COLOCATE_ARGV = ["git", "colocation", "enable"];

export async function detect(exec: Exec, where: string): Promise<VcsState> {
  const jj = await exec("jj", JJ_ROOT_ARGV, { cwd: where });

  // Only a timeout is fatal for the jj probe: a spawn failure is "no jj on this machine", and a
  // git-only checkout is a shape this module must still serve.
  if (jj.code === TIMEOUT_EXIT) throw notAnAnswer("jj", JJ_ROOT_ARGV, where, jj);

  if (jj.code !== 0) {
    const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);
    if (isNotAnAnswer(git.code)) throw notAnAnswer("git", GIT_READ_ARGV, where, git);
    if (git.code === 0) {
      return { vcs: "git", root: git.stdout.trim(), colocated: false, notices: [] };
    }
    // Both probes ran and neither said yes: nothing to convert, nothing half-created.
    throw new VcsError(`not a git or jj checkout: ${where}`, "detect");
  }

  const jjRoot = jj.stdout.trim();
  // Both probes walk upward, so a `.jj` in a parent directory (a stray one, or a repo converted
  // higher up the tree) answers for a checkout that is really something else — this repo's own
  // worktree sits under one. So git is asked about the directory the caller stands in, not about
  // the jj root: asking it at the jj root would see the parent and never the nested checkout.
  const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);

  // Before anything mutates: a git that did not answer says nothing about colocation.
  if (isNotAnAnswer(git.code)) throw notAnAnswer("git", GIT_READ_ARGV, where, git);

  if (git.code === 0) {
    const gitRoot = git.stdout.trim();
    // Equal roots are the ordinary case — every legitimate shape has jjRoot === gitRoot, because
    // a colocated checkout carries both `.jj` and `.git` at its root. Two different roots are the
    // anomaly, and it is resolved before the three-state table: the deeper root is the checkout.
    if (gitRoot !== jjRoot) return nestedCheckout(jjRoot, gitRoot, where);
    return { vcs: "jj", root: jjRoot, colocated: true, notices: [] };
  }

  // A non-colocated jj checkout: git sees no repository at all, so every git read below would
  // fail. `jj git colocation enable` is idempotent and is jj doing the mutating — the rule
  // that git stays read-only in a jj checkout holds.
  const enable = await exec("jj", COLOCATE_ARGV, { cwd: jjRoot });
  if (isNotAnAnswer(enable.code)) {
    throw new VcsError(
      `jj git colocation enable ${didNotAnswer(enable)} in ${jjRoot}; colocation is unconfirmed, ` +
        "so detection stopped instead of guessing",
      "detect",
    );
  }
  if (enable.code !== 0) throw new VcsError(colocationRefused(jjRoot, enable), "detect");

  const reprobe = await gitRead(exec, jjRoot, GIT_TOPLEVEL_ARGV);
  if (isNotAnAnswer(reprobe.code)) throw notAnAnswer("git", GIT_READ_ARGV, jjRoot, reprobe);
  if (reprobe.code !== 0) throw new VcsError(colocationIncomplete(jjRoot, reprobe), "detect");

  return {
    vcs: "jj",
    root: jjRoot,
    colocated: true,
    notices: [`colocated ${jjRoot} with git (jj git colocation enable)`],
  };
}

/**
 * The two probes named different roots, which means a repository is nested inside another.
 *
 * The **deeper** root is the checkout: it is the repository the caller is actually standing in,
 * and the shallower one only answered because both probes walk upward. The mismatch is carried as
 * a notice, because nothing else would tell a later verb that the parent exists.
 *
 * A git checkout nested inside a jj-covered tree is used as **git**, never as jj: committing
 * through the parent's jj would mutate a repository the user is not standing in, so no
 * conversion is attempted in either direction.
 */
function nestedCheckout(jjRoot: string, gitRoot: string, where: string): VcsState {
  if (covers(jjRoot, gitRoot)) {
    return {
      vcs: "git",
      root: gitRoot,
      colocated: false,
      notices: [`a parent jj repo at ${jjRoot} covers this checkout; using git for ${gitRoot}`],
    };
  }
  if (covers(gitRoot, jjRoot)) {
    // The mirror image: jj is the checkout, and it is not colocated — the git repo it can see is
    // the parent, not a `.git` of its own. Converting would drag the parent in, so it is not done.
    return {
      vcs: "jj",
      root: jjRoot,
      colocated: false,
      notices: [`a parent git repo at ${gitRoot} covers this checkout; using jj for ${jjRoot}`],
    };
  }
  // Neither root is an ancestor of the other, yet both answered for the same directory: one probe
  // is talking about a different repository (a symlinked path, a bind mount). There is nothing to
  // choose between them, and guessing would point every later verb at the wrong repo.
  throw new VcsError(
    `the jj probe (${["jj", ...JJ_ROOT_ARGV].join(" ")}) answered ${jjRoot} while the git probe ` +
      `(${["git", ...GIT_READ_ARGV].join(" ")}) answered ${gitRoot} for ${where}; the two roots ` +
      "disagree, so detection stopped instead of guessing which repository this is",
    "detect",
  );
}

/**
 * True when `parent` is the same directory as `child` or an ancestor of it, compared segment by
 * segment so that `/p` does not cover `/px`.
 */
function covers(parent: string, child: string): boolean {
  const prefix = parent.endsWith("/") ? parent : `${parent}/`;
  return child === parent || child.startsWith(prefix);
}

/**
 * The two codes that mean a probe never gave an answer: killed at its timeout, or never
 * started. Neither may be read as "this is not the VCS" — the answer would then come from the
 * other probe, which is how a colocated jj checkout gets reported as git.
 */
export function isNotAnAnswer(code: number): boolean {
  return code === TIMEOUT_EXIT || code === SPAWN_FAILED_EXIT;
}

/** "timed out" or "could not be started (spawn git ENOENT)" — why a command gave no answer. */
function didNotAnswer(result: ExecResult): string {
  return result.code === TIMEOUT_EXIT
    ? "timed out"
    : `could not be started${reason(result)}`;
}

/**
 * The error for a probe that did not answer. It names the command and the directory, and says
 * what the caller therefore could not do — the one thing it must never do is pretend the probe
 * said "nothing here".
 *
 * Exported, with the last two arguments defaulted to the detection wording, because every later
 * verb (status, changed, workspace, land) reads through the same probes and has the same rule: a
 * probe that never ran is not an empty answer. Those verbs pass their own verb name and the
 * consequence they refused to guess.
 */
export function notAnAnswer(
  command: string,
  argv: readonly string[],
  dir: string,
  probe: ExecResult,
  context: { verb?: string; consequence?: string } = {},
): VcsError {
  const remedy =
    probe.code === TIMEOUT_EXIT ? "retry, and allow the command more time" : `install ${command} and retry`;
  const consequence =
    context.consequence ?? "detection could not tell whether this is a git or jj checkout";
  return new VcsError(
    `the ${command} probe (${[command, ...argv].join(" ")}) ${didNotAnswer(probe)} while inspecting ` +
      `${dir}; ${consequence}, so nothing was changed — ${remedy}`,
    context.verb ?? "detect",
  );
}

/**
 * The failing command's own words, if it left any — its first line, where every CLI puts the
 * reason ("error: unrecognized subcommand 'colocation'"), rather than the usage text that
 * follows. A spawn failure carries its errno here too: `execFile` puts it in the error, not in
 * stderr, and that string is the only surviving explanation.
 *
 * Exported so the verbs above detection word a failed command the same way, instead of growing a
 * second copy that drifts.
 */
export function reason(result: ExecResult): string {
  const stderr = result.stderr.trim();
  return stderr === "" ? "" : ` (${stderr.split("\n")[0]})`;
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
