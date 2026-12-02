/**
 * The one way a verb runs a mutating VCS command, and the one way an optional string is read.
 *
 * Both used to be copies: `workspace.ts` had a `mutate` and an `unset`, `commit.ts` grew its own, and
 * the two signatures had already drifted. That matters beyond tidiness, because `mutate` is where the
 * package's invariant is enforced: **git is invoked through `gitRead` and only when the checkout is
 * git** — the jj path never runs a mutating git command. A second copy of that rule is a second place
 * for it to be got wrong, so it lives here and both callers import it.
 *
 * The failure message carries the command line as it reached the process, the exit code, the
 * command's own first line of stderr, and the caller's sentence about what was therefore not done.
 * `read.ts`'s no-answer rule is deliberately not reused: its message promises "nothing was changed",
 * which a read can promise and a mutation — killed at its timeout, half-way through a write — cannot.
 */
import { reason, type Vcs } from "./detect.ts";
import { VcsError } from "./errors.ts";
import { gitRead, type Exec } from "./exec.ts";

export interface Mutation {
  /** The VCS that owns the checkout; the gate: a non-git value never reaches `gitRead`. */
  vcs: Vcs;
  /** Where the command runs — the checkout root, never the caller's subdirectory. */
  root: string;
  /** The arguments; git's are passed through `gitRead`, which adds `--no-optional-locks`. */
  argv: string[];
  /** The verb name the error carries, e.g. "workspace.new" or "commit". */
  verb: string;
  /** What was therefore not done — the second half of the error message. */
  failure: string;
}

/** Run one mutating VCS command, or throw a `VcsError` naming it. */
export async function mutate(exec: Exec, mutation: Mutation): Promise<void> {
  const { vcs, root, argv } = mutation;
  const result = vcs === "git" ? await gitRead(exec, root, argv) : await exec("jj", argv, { cwd: root });
  if (result.code === 0) return;
  const commandArgv = vcs === "git" ? ["--no-optional-locks", ...argv] : argv;
  throw new VcsError(
    `${[vcs, ...commandArgv].join(" ")} exited ${result.code}${reason(result)} in ${root}; ${mutation.failure}`,
    mutation.verb,
  );
}

/**
 * An optional string the caller left out; "" and blank are how a model says "not set".
 *
 * The trim is for the *presence* question only. A caller that must pass a value verbatim (a commit
 * message, say) must not use this result as the value — see `commit.ts`'s `committedMessage`.
 */
export function unset(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
