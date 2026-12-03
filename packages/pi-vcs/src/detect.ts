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
 * anything else happens.
 *
 * A jj probe that **failed** is not a "no" either, and the directory decides how loud it is. Two
 * cases, both measured:
 *   - a `.jj` at or above `where` means the checkout *is* jj's, whatever jj said about it: an
 *     unparsable config (`JJ_CONFIG` pointing at broken TOML) makes `jj workspace root` exit 1,
 *     the git probe then answers the same directory, and detection used to report `{vcs:"git"}`
 *     with no notice — so every write went through git in a repo jj owns and jj never saw it. A
 *     failed jj probe over a `.jj` is now a loud `VcsError` carrying jj's own stderr, because a
 *     degraded mode is the one thing this module may not do;
 *   - the same `.jj` with jj *missing* from the machine is the other false statement: a `VcsError`
 *     naming the binary and the 0.47 floor, never `no-checkout`. "Nothing here" is a fact about a
 *     directory, and a `.jj` is the opposite fact.
 *
 * With no `.jj` anywhere above it, a jj that could not answer — missing from the machine, or
 * saying it has no repo — is the ordinary answer for a git checkout, which is a supported shape.
 *
 * Both probes walk upward, so a `.jj` in a parent directory answers for a checkout below it, and
 * the conversion would then mutate a repo the caller is not standing in. Detection refuses that
 * three ways, all before anything mutates: the two probe roots must be the same directory (or the
 * deeper one is the checkout, see `nestedCheckout`), `where` must not be a bare repository, and
 * no directory between the jj root and `where` may hold a `.git`.
 *
 * Everything that does fail carries the failing command's own exit code and stderr into the
 * error, so an old jj surfaces its "unrecognized subcommand" instead of a remedy that would
 * not have helped.
 */
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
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

/**
 * `git rev-parse --is-bare-repository`: exit 0 with `true` or `false`, non-zero outside a git
 * repository. It is the one question that still gets an answer where `--show-toplevel` cannot —
 * a bare repository has no work tree.
 */
const GIT_BARE_ARGV = ["rev-parse", "--is-bare-repository"];
const GIT_BARE_READ_ARGV = ["--no-optional-locks", ...GIT_BARE_ARGV];

const JJ_ROOT_ARGV = ["workspace", "root"];
/**
 * The one mutating command this module runs without being asked to land or create anything:
 * `detect` converts a non-colocated jj checkout once, and says so in `notices`. Exported because
 * `bounded.ts` recognises it: a caller's read deadline must not cover a write.
 */
export const COLOCATE_ARGV = ["git", "colocation", "enable"];

export async function detect(exec: Exec, where: string): Promise<VcsState> {
  const jj = await exec("jj", JJ_ROOT_ARGV, { cwd: where });

  if (jj.code === TIMEOUT_EXIT) throw notAnAnswer("jj", JJ_ROOT_ARGV, where, jj);

  if (jj.code !== 0) {
    // A `.jj` at or above this directory outranks anything jj said about it: the checkout is
    // jj's, so a jj that could not read it — or is not installed at all — is refused rather than
    // handed to git, which would then write VCS state jj never sees.
    const enclosing = enclosingJjCheckout(where);
    if (enclosing !== undefined) throw jjUnusable(where, enclosing, jj);

    const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);
    if (isNotAnAnswer(git.code)) throw notAnAnswer("git", GIT_READ_ARGV, where, git);
    if (git.code === 0) {
      return {
        vcs: "git",
        root: answeredRoot("git", GIT_READ_ARGV, where, git),
        colocated: false,
        notices: [],
      };
    }
    // Both probes ran and neither said yes: nothing to convert, nothing half-created. This — and
    // only this — is the "there is no checkout here" answer, so it carries the one code that says
    // so; every other refusal in this file is a failure to *use* a repository and must never be
    // read as "no checkout".
    throw new VcsError(`not a git or jj checkout: ${where}`, "detect", "no-checkout");
  }

  const jjRoot = answeredRoot("jj", JJ_ROOT_ARGV, where, jj);
  // Both probes walk upward, so a `.jj` in a parent directory (a stray one, or a repo converted
  // higher up the tree) answers for a checkout that is really something else — this repo's own
  // worktree sits under one. So git is asked about the directory the caller stands in, not about
  // the jj root: asking it at the jj root would see the parent and never the nested checkout.
  const git = await gitRead(exec, where, GIT_TOPLEVEL_ARGV);

  // Before anything mutates: a git that did not answer says nothing about colocation.
  if (isNotAnAnswer(git.code)) throw notAnAnswer("git", GIT_READ_ARGV, where, git);

  if (git.code === 0) {
    const gitRoot = answeredRoot("git", GIT_READ_ARGV, where, git);
    // Equal roots are the ordinary case — every legitimate shape has jjRoot === gitRoot, because
    // a colocated checkout carries both `.jj` and `.git` at its root. Two different roots are the
    // anomaly, and it is resolved before the three-state table: the deeper root is the checkout.
    if (gitRoot !== jjRoot) return nestedCheckout(jjRoot, gitRoot, where);
    return { vcs: "jj", root: jjRoot, colocated: true, notices: [] };
  }

  // git can see no repository covering `where`. That is the non-colocated jj shape — but it is
  // also what an unrelated checkout (a bare repository, a git repo nested under the jj tree) looks
  // like from here, and converting either of those would mutate a repo the caller is not in.
  await assertJjOwns(exec, jjRoot, where);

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
 * Refuse the conversion unless the jj repo at `jjRoot` genuinely owns `where`.
 *
 * `jj git colocation enable` mutates `jjRoot`, so it is only justified when that really is the
 * caller's checkout. "git sees nothing at `where`" is also what two other shapes look like, and
 * neither of them is a jj repo that needs git:
 *
 *   - `where` is inside a **bare** repository (this repo's own main checkout is one): there is no
 *     work tree there, which is why `--show-toplevel` failed;
 *   - a directory **between** `jjRoot` and `where` holds a `.git`: `where` belongs to that git
 *     checkout, and git's failure to answer is its own problem, not evidence about colocation.
 *
 * Both are loud errors rather than fallbacks: the alternative is colocating somebody else's repo.
 */
async function assertJjOwns(exec: Exec, jjRoot: string, where: string): Promise<void> {
  const bare = await gitRead(exec, where, GIT_BARE_ARGV);
  if (isNotAnAnswer(bare.code)) throw notAnAnswer("git", GIT_BARE_READ_ARGV, where, bare);
  if (bare.code === 0 && bare.stdout.trim() === "true") {
    throw new VcsError(
      `${where} is inside a bare git repository — it has no work tree, so there is nothing here to ` +
        `convert, and the jj repo at ${jjRoot} is not the checkout this directory belongs to. ` +
        "Run this from a work tree, or remove the enclosing .jj",
      "detect",
    );
  }

  const nested = nestedGitCheckout(jjRoot, where);
  if (nested !== undefined) {
    throw new VcsError(
      `${nested} holds a .git and sits between ${jjRoot} and ${where}, so this directory belongs to ` +
        `that checkout, not to the jj repo at ${jjRoot}; detection stopped instead of converting ` +
        "a repository you are not standing in",
      "detect",
    );
  }
}

/**
 * The nearest directory at or above `where` — `where` itself included — that holds a `.jj`, or
 * `undefined` when there is none.
 *
 * The mirror of `nestedGitCheckout`, walking the other way: this is the filesystem fact that says
 * "this directory belongs to jj", and it is asked only when jj itself failed to answer. A `.jj` is
 * a directory in a real jj repo and a small file set in a linked workspace, so the question is
 * presence, not shape.
 */
function enclosingJjCheckout(where: string): string | undefined {
  let dir = resolve(where);
  for (;;) {
    if (existsSync(join(dir, ".jj"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
}

/**
 * The refusal for a `.jj` whose jj did not describe it: never installed, or installed and failing.
 *
 * Both used to be silent — a failure fell through to git (which then owned the checkout, and jj
 * never saw its writes), and a missing binary came back as `no-checkout`, which every consumer
 * renders as "nothing here". jj's own words are carried through because they are the only part a
 * human can act on: an old jj says "unrecognized subcommand", a broken `JJ_CONFIG` says which file
 * and which line.
 */
function jjUnusable(where: string, jjRoot: string, probe: ExecResult): VcsError {
  const command = ["jj", ...JJ_ROOT_ARGV].join(" ");
  if (probe.code === SPAWN_FAILED_EXIT) {
    return new VcsError(
      `${where} is a jj checkout (${jjRoot} holds a .jj) but the jj binary could not be started` +
        `${reason(probe)}; install jj (>= 0.47, the version with jj git colocation) and retry — ` +
        "detection stopped rather than report a jj checkout as no checkout at all",
      "detect",
    );
  }
  return new VcsError(
    `the jj probe (${command}) exited ${probe.code}${reason(probe)} in ${where}, and ${jjRoot} holds ` +
      "a .jj: this is a jj checkout that jj itself could not read, so detection stopped rather than " +
      "hand a jj checkout to git, whose writes jj would not see — fix what jj reports above and retry. " +
      `If ${jjRoot} is not meant to be a jj checkout at all, run this from a directory outside it, or ` +
      `remove the stray ${join(jjRoot, ".jj")}`,
    "detect",
  );
}

/**
 * The nearest directory at or below `jjRoot` — `where` itself included — that holds a `.git`, or
 * `undefined` when there is none. A `.git` at `where` is only reachable here when git's own
 * `--show-toplevel` failed for some other reason, which is exactly when a guess is least welcome.
 */
function nestedGitCheckout(jjRoot: string, where: string): string | undefined {
  const root = resolve(jjRoot);
  let dir = resolve(where);
  while (dir !== root && covers(root, dir)) {
    if (existsSync(join(dir, ".git"))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return undefined;
    dir = parent;
  }
  return undefined;
}

/**
 * The root a probe answered. An answered probe that prints nothing, or something that is not an
 * absolute path, has not named a checkout: an empty string would make the containment test below
 * cover every path on the machine, and a relative one would compare against the wrong directory.
 */
function answeredRoot(
  command: string,
  argv: readonly string[],
  dir: string,
  result: ExecResult,
): string {
  const root = result.stdout.trim();
  if (isAbsolute(root)) return root;
  throw new VcsError(
    `the ${command} probe (${[command, ...argv].join(" ")}) answered ${JSON.stringify(root)} for ` +
      `${dir}, which is not an absolute path; detection stopped instead of guessing which ` +
      "directory is the checkout",
    "detect",
  );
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
    // The mirror image: jj is the checkout, and it is not colocated. The git repo above it is not
    // necessarily *unrelated* — for a linked jj workspace whose primary is colocated, git answers
    // with the primary's root, which is the same jj repo — so the notice says where it is, not what
    // it is. Converting is still refused: it would run in the primary.
    return {
      vcs: "jj",
      root: jjRoot,
      colocated: false,
      notices: [`the git repo at ${gitRoot} above this checkout; using jj for ${jjRoot}`],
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
 * segment so that `/p` does not cover `/px`. A trailing slash is not a segment boundary — probes
 * that print one would otherwise turn `/p/repo` into an unrelated path — so both sides are
 * trimmed first ("/" becoming "", which still covers every absolute path).
 */
function covers(parent: string, child: string): boolean {
  const outer = parent.replace(/\/+$/, "");
  const inner = child.replace(/\/+$/, "");
  return inner === outer || inner.startsWith(`${outer}/`);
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
