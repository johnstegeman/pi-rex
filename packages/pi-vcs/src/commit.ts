/**
 * The commit verb: record the checkout's work in whichever VCS owns it.
 *
 * One measured fact decides the whole design. `jj commit -m` moves the work into a new commit,
 * leaves the working copy at a new empty `@`, and from then on `git rev-parse HEAD` in that checkout
 * equals the commit just made, with `git status` clean (verified on jj 0.47.1). That single fact is
 * why the SDD range scripts (`git log A..B`, `git diff A..B`) need no change for jj users — and it
 * is also why the jj path must never *run* a mutating git command: a `git add`/`git commit` in a jj
 * checkout leaves a duplicate change in the log (the divergence the design doc measured) and breaks
 * the equality the ranges rely on. So git is read-only here, exactly as everywhere else in this
 * package, and jj does its own writing.
 *
 * The command sequences below are named constants rather than an inline branch, because they are the
 * contract this verb promises (the plan's verified-argv block): git stages everything and then
 * commits, with hooks skipped; jj commits in one command.
 *
 * `--no-verify` on git: the commit is the mechanical step of a flow that already ran its own gate,
 * so repository hooks would either repeat that gate or fail in a workspace whose tooling differs
 * from the developer's — and a hook that fails leaves the work staged with no commit, which reads to
 * the caller as an ordinary commit failure. The plan pins the flag; it is not an omission.
 *
 * The returned id is `head()` read **after** the commit, so it is the commit this call made — jj's
 * `@-` once `jj commit` has moved the work there, git's `HEAD` once `git commit` has advanced it.
 *
 * The bookmark is jj's name for a commit, and it is set **after** the commit because `@-` only
 * becomes the new commit at that point. On git it is ignored rather than turned into a branch:
 * git's branch is a different object with different lifecycle, and creating one on the caller's
 * behalf would be state it did not ask for.
 *
 * Failures carry the command line, its exit code, its own first line of stderr and what was
 * therefore not done. `read.ts`'s no-answer rule is deliberately not reused: its message promises
 * "nothing was changed", which a read can promise and a `jj commit` killed at its timeout cannot. The
 * bookmark failure is worded as partial success, because retrying the whole verb after it would make
 * a second commit.
 */
import { detect, reason, type Vcs } from "./detect.ts";
import { VcsError } from "./errors.ts";
import { gitRead, type Exec } from "./exec.ts";
import { head, type VcsHead } from "./head.ts";

export interface CommitOptions {
  /** The checkout to commit in; the commands themselves run at its root. */
  where: string;
  /** The commit message, passed to the VCS verbatim; a blank one is refused (`committedMessage`). */
  message: string;
  /** jj only: the bookmark to point at the commit this call makes. Ignored on git. */
  bookmark?: string;
}

/**
 * git's commit: stage everything, then record it. `add -A` is what makes the commit complete —
 * staging a narrower pathspec would leave work out while reporting success.
 */
const GIT_COMMIT_SEQUENCE = (message: string): string[][] => [
  ["add", "-A"],
  ["commit", "--no-verify", "-m", message],
];

/** jj's commit: one command, which moves the work into a new commit and leaves an empty `@`. */
const JJ_COMMIT_ARGV = (message: string): string[] => ["commit", "-m", message];

/** `-r @-` is the commit `jj commit` just made — see the header for why this runs after it. */
const JJ_BOOKMARK_SET_ARGV = (bookmark: string): string[] => ["bookmark", "set", bookmark, "-r", "@-"];

/**
 * What a failed commit could not do. It cannot say "nothing was changed": a command killed at its
 * timeout may have staged, recorded, or half-recorded, so the caller is sent to look.
 */
const NOT_COMMITTED =
  "the commit did not complete, so the checkout may already hold staged or recorded changes — " +
  "read vcs.status before retrying";

export async function commit(exec: Exec, opts: CommitOptions): Promise<VcsHead> {
  const message = committedMessage(opts);
  const { vcs, root } = await detect(exec, opts.where);

  if (vcs === "git") {
    for (const argv of GIT_COMMIT_SEQUENCE(message)) {
      await mutate(exec, "git", root, argv, "commit", NOT_COMMITTED);
    }
    return head(exec, root);
  }

  await mutate(exec, "jj", root, JJ_COMMIT_ARGV(message), "commit", NOT_COMMITTED);

  const bookmark = unset(opts.bookmark);
  if (bookmark !== undefined) {
    await mutate(
      exec,
      "jj",
      root,
      JJ_BOOKMARK_SET_ARGV(bookmark),
      "commit",
      // Partial success, said plainly: the commit exists, and retrying the verb would make another.
      `the commit was made, but the bookmark ${bookmark} was not set; set it with ` +
        `jj bookmark set ${bookmark} -r @-`,
    );
  }

  return head(exec, root);
}

/**
 * The message this commit will record, or a refusal.
 *
 * A blank message is the one input the two VCSs answer differently — measured: `git commit -m ""`
 * (and `-m "   "`, which git cleans up to nothing) aborts with "empty commit message", while
 * `jj commit -m ""` records a commit with no description and succeeds. A verb whose whole point is
 * one code path may not let that divergence through, and it refuses before running anything, so the
 * checkout is untouched. A message that is not blank reaches the VCS verbatim — trimming it would
 * quietly rewrite what the caller asked to record.
 */
function committedMessage(opts: CommitOptions): string {
  if (opts.message.trim() !== "") return opts.message;
  throw new VcsError(
    `refusing to commit in ${opts.where} with an empty message: git aborts that commit and jj ` +
      "records one with no description, so commit stopped before changing anything",
    "commit",
  );
}

/**
 * Run one mutating VCS command, or throw a `VcsError` naming it.
 *
 * git goes through `gitRead` so every git invocation in the package is spelled in one place (the
 * `--no-optional-locks` flag included); jj is run as-is.
 */
async function mutate(
  exec: Exec,
  vcs: Vcs,
  cwd: string,
  argv: string[],
  verb: string,
  failure: string,
): Promise<void> {
  const result = vcs === "git" ? await gitRead(exec, cwd, argv) : await exec("jj", argv, { cwd });
  if (result.code === 0) return;
  const commandArgv = vcs === "git" ? ["--no-optional-locks", ...argv] : argv;
  throw new VcsError(
    `${[vcs, ...commandArgv].join(" ")} exited ${result.code}${reason(result)} in ${cwd}; ${failure}`,
    verb,
  );
}

/** An optional string the caller left out; "" and blank are how a model says "not set". */
function unset(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}
