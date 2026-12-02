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
 * The returned id is the commit this call made: `head()` read **after** the commit — jj's `@-` once
 * `jj commit` has moved the work there, git's `HEAD` once `git commit` has advanced it. That read goes
 * through `madeCommit`, which exists because a *read* failure here must never be reported as a failed
 * commit (see its own comment).
 *
 * The bookmark is jj's name for a commit, and it is set **after** the commit because `@-` only
 * becomes the new commit at that point. On git it is ignored rather than turned into a branch:
 * git's branch is a different object with different lifecycle, and creating one on the caller's
 * behalf would be state it did not ask for.
 *
 * Failures carry the command line, its exit code, its own first line of stderr and what was
 * therefore not done. `read.ts`'s no-answer rule is deliberately not reused: its message promises
 * "nothing was changed", which a read can promise and a `jj commit` killed at its timeout cannot. The
 * bookmark failure is worded as partial success and names the commit it did make, because retrying
 * the whole verb after it would make a second commit; a failure to read the new commit's id is worded
 * the same way, for the same reason.
 */
import { detect } from "./detect.ts";
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { head, type VcsHead } from "./head.ts";
import { mutate, unset } from "./mutate.ts";

export interface CommitOptions {
  /** The checkout to commit in; the commands themselves run at its root. */
  where: string;
  /** The commit message, passed to the VCS verbatim; a blank one is refused (`committedMessage`). */
  message: string;
  /**
   * The name the commit should carry afterwards. Both VCSs honour it, each with its own object:
   *
   *   - jj: the **bookmark** to point at the new commit (`jj bookmark set <name> -r @-`);
   *   - git: the **branch** to create at it. A branch is not decoration on git — it is the only
   *     thing that keeps a commit reachable once the checkout that recorded it is gone, which is
   *     exactly what happens when an isolated copy is torn down.
   *
   * A name that is already taken on git is not an error: the new commit gets its own suffixed name
   * instead of clobbering whatever held it, and the name actually created comes back as
   * `CommitResult.ref` — the caller has to be told, because that is the name to merge.
   */
  bookmark?: string;
}

/**
 * What `commit` made, and what names it. `ref` is present only when the caller asked for one, and
 * it is the name that exists afterwards — identical to the requested one on jj and usually on git,
 * suffixed on git when the requested name was taken.
 */
export interface CommitResult extends VcsHead {
  ref?: string;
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

/** `git branch <name>`: create the branch at the checkout's HEAD, which is the commit just made. */
const GIT_BRANCH_ARGV = (name: string): string[] => ["branch", name];

/** Swallowed when the name is taken — see `gitBranchAtHead`, which retries instead of failing. */
const BRANCH_NAME_TAKEN = "that branch name is already taken";

/**
 * What a failed commit could not do. It cannot say "nothing was changed": a command killed at its
 * timeout may have staged, recorded, or half-recorded, so the caller is sent to look.
 */
const NOT_COMMITTED =
  "the commit did not complete, so the checkout may already hold staged or recorded changes — " +
  "read vcs.status before retrying";

export async function commit(exec: Exec, opts: CommitOptions): Promise<CommitResult> {
  const message = committedMessage(opts);
  const { vcs, root } = await detect(exec, opts.where);

  if (vcs === "git") {
    for (const argv of GIT_COMMIT_SEQUENCE(message)) {
      await mutate(exec, { vcs: "git", root, argv, verb: "commit", failure: NOT_COMMITTED });
    }
    // The ref is created before the id is read, deliberately: the branch is what keeps the commit
    // reachable, so a failed read must never be the reason the work ends up unnamed. HEAD here is
    // the commit just made, because the two commands above ran where the caller stands.
    const ref = await gitBranchAtHead(exec, root, unset(opts.bookmark));
    const made = await madeCommit(exec, { where: opts.where, root });
    return ref === undefined ? made : { ...made, ref };
  }

  await mutate(exec, {
    vcs: "jj",
    root,
    argv: JJ_COMMIT_ARGV(message),
    verb: "commit",
    failure: NOT_COMMITTED,
  });

  // Read once, before the bookmark: the id is the call's result either way, and the bookmark failure
  // below can then name the commit it did make. The read must not be moved after the bookmark step —
  // nor the bookmark before the read — but the `jj commit` → `jj bookmark set` order is untouched.
  const made = await madeCommit(exec, { where: opts.where, root });

  const bookmark = unset(opts.bookmark);
  if (bookmark === undefined) return made;
  await mutate(exec, {
    vcs: "jj",
    root,
    argv: JJ_BOOKMARK_SET_ARGV(bookmark),
    verb: "commit",
    // Partial success, said plainly: the commit exists, and retrying the verb would make another.
    failure:
      `the commit ${made.id} was made, but the bookmark ${bookmark} was not set; set it with ` +
      `jj bookmark set ${bookmark} -r @-`,
  });

  // A jj bookmark names one commit and `bookmark set` is an update, so the requested name is the
  // name that exists — no suffixing, unlike git's branch.
  return { ...made, ref: bookmark };
}

/**
 * Create a branch at the checkout's HEAD (the commit just made) and return the name that now exists.
 *
 * The retry is the old isolation seam's rule, kept because it protects somebody else's work: a name
 * that is already taken is a previous run of the same agent or a branch the developer already had,
 * and clobbering it would move a ref other work is reachable through. So the second attempt appends
 * a suffix — and the created name is what comes back, because the caller merges *that* branch.
 *
 * Only the second attempt's failure is fatal, and it is worded as partial success: the commit is
 * already recorded, so retrying the verb would make a second one; the remedy is naming this commit.
 */
async function gitBranchAtHead(
  exec: Exec,
  root: string,
  name: string | undefined,
): Promise<string | undefined> {
  if (name === undefined) return undefined;
  try {
    await mutate(exec, { vcs: "git", root, argv: GIT_BRANCH_ARGV(name), verb: "commit", failure: BRANCH_NAME_TAKEN });
    return name;
  } catch (error) {
    if (!(error instanceof VcsError)) throw error;
  }

  const unique = `${name}-${Date.now()}`;
  await mutate(exec, {
    vcs: "git",
    root,
    argv: GIT_BRANCH_ARGV(unique),
    verb: "commit",
    failure: `the commit was made, but no branch names it; name it with git branch ${unique}`,
  });
  return unique;
}

/**
 * The commit `commit` just made, read back through `head` — or a refusal that says it exists.
 *
 * `head` is a read, and its failures are worded for one: `readOrFail`'s no-answer branch ends
 * "… so nothing was changed — retry, and allow the command more time". That sentence is false here,
 * because the commit ran — and a caller that follows it retries `commit` and makes a **second**
 * commit. It is also mis-attributed (`verb: "head"` on a `commit` call), so a caller cannot tell
 * "commit failed" from "commit succeeded, id unreadable". So every failure of the read is re-thrown
 * as this verb's failure: the commit was made, its id is unknown, and the caller is sent to
 * `vcs.head` rather than back to `commit`. The underlying reason contributes only its first clause —
 * the command and what it did — because the rest of a read's message carries that false promise.
 */
async function madeCommit(exec: Exec, at: { where: string; root: string }): Promise<VcsHead> {
  try {
    // Probed where the caller stands, as every other verb does; `head` reads at the root it detects.
    return await head(exec, at.where);
  } catch (error) {
    const detail = error instanceof VcsError ? error.message.split("; ")[0] : String(error);
    throw new VcsError(
      `the commit in ${at.root} was made, but its id could not be read (${detail}); read vcs.head ` +
        "before doing anything else — do not retry commit",
      "commit",
    );
  }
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
