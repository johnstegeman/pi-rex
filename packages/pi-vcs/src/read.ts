/**
 * The one way a verb runs a read, so every verb answers a failed probe the same way.
 *
 * Three outcomes are all different, and two of them look alike from the outside:
 *   - exit 0: the read answered;
 *   - a non-zero exit the *question* allows — `git rev-parse --verify --quiet` says "that ref is
 *     not here" with exit 1 — is also an answer, and only the caller knows which codes those are,
 *     hence `answerExits` (and it is still up to the caller to check `code` afterwards);
 *   - anything else is a failed read, and a failed read is never an empty answer. A timed-out
 *     `jj diff` read as "no changed paths" reports a dirty checkout as clean; a timed-out
 *     `git rev-parse --verify` read as "no origin/main" silently measures a range against a
 *     different branch. So both are refused — through `detect`'s own `notAnAnswer` for the two
 *     no-answer codes, and as a named error carrying the command, its exit code and its own words
 *     for every other failure. The caller supplies the second half of each message, because only
 *     it knows what it could not go on to do.
 *
 * It lives in its own module because `status`, `changed`, `head`, `mergeBase` and every verb after
 * them read through it: a second copy of this rule is exactly how one verb ends up reporting a
 * timed-out probe as a clean checkout.
 */
import { VcsError } from "./errors.ts";
import { isNotAnAnswer, notAnAnswer, reason, type Vcs } from "./detect.ts";
import { gitRead, type Exec, type ExecResult } from "./exec.ts";

export interface ReadOptions {
  /** The verb applying the rule, named in the error (`error.verb`). */
  verb: string;
  /** What could not be read — the second half of the no-answer message. */
  consequence: string;
  /** Why the verb stopped keeping to its own answer — the second half of the failed-read message. */
  stopped: string;
  /** The non-zero exits that are this question's own answer, e.g. `[1]` for `--verify --quiet`. */
  answerExits?: number[];
}

/** Run one read, or throw. git reads carry `--no-optional-locks`; see `gitRead`. */
export async function readOrFail(
  exec: Exec,
  vcs: Vcs,
  cwd: string,
  argv: string[],
  opts: ReadOptions,
): Promise<ExecResult> {
  const commandArgv = vcs === "git" ? ["--no-optional-locks", ...argv] : argv;
  const result = vcs === "git" ? await gitRead(exec, cwd, argv) : await exec("jj", argv, { cwd });

  if (isNotAnAnswer(result.code)) {
    throw notAnAnswer(vcs, commandArgv, cwd, result, {
      verb: opts.verb,
      consequence: opts.consequence,
    });
  }
  if (result.code !== 0 && !(opts.answerExits ?? []).includes(result.code)) {
    throw new VcsError(
      `${[vcs, ...commandArgv].join(" ")} exited ${result.code}${reason(result)} in ${cwd}; ${opts.stopped}`,
      opts.verb,
    );
  }
  return result;
}
