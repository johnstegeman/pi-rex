/**
 * Naming a commit: the one thing that keeps recorded work reachable.
 *
 * A commit no ref points at is work the repository holds and nobody can find: a reviewer handed its
 * pid gets "unknown revision", and git's own gc eventually drops it. That matters here because the
 * copies this module creates are *removed* after their work is recorded — `worktree remove
 * --force` takes the copy's HEAD and reflog with it — so the name is not a convenience, it is
 * survival. `commit` names what it records, and `nameTip` names what a checkout already holds, which
 * is the case an agent that committed in its own copy leaves behind.
 *
 * The two VCSs name a commit differently, and the difference is real rather than cosmetic:
 *   - git: `branch <name>` creates a ref at the checkout's HEAD. Branch names are unique in a
 *     repository, so a taken name is retried with a suffix instead of being moved — moving it would
 *     make whatever that branch already holds unreachable — and the name **actually created** is
 *     the answer, because that is the one a caller can merge.
 *   - jj: `bookmark set <name> -r @-` creates or updates jj's name for a commit. There is nothing
 *     to collide with, so the requested name is the answer.
 *
 * Naming is a real verb in both cases and is gated like every other mutation: git is only ever
 * written through `mutate` (which puts the call behind `gitRead`), and a jj checkout never sees a
 * mutating git command at all.
 */
import { detect } from "./detect.ts";
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { mutate, unset } from "./mutate.ts";

/** `-r @-` is the commit a checkout's work is built on — the same revision `head` reports. */
const JJ_BOOKMARK_SET_ARGV = (bookmark: string): string[] => ["bookmark", "set", bookmark, "-r", "@-"];

/** `git branch <name>`: create the branch at the checkout's HEAD. */
const GIT_BRANCH_ARGV = (name: string): string[] => ["branch", name];

/** Swallowed when the name is taken — see `gitBranchAtHead`, which retries instead of failing. */
const BRANCH_NAME_TAKEN = "that branch name is already taken";

/**
 * Name the commit the checkout at `where` is on, and return the name that now exists.
 *
 * `where` may be a workspace of its own: both VCSs resolve it, and the commands run at the detected
 * root, so naming a copy names the copy's tip rather than the primary checkout's.
 */
export async function nameTip(exec: Exec, where: string, name: string): Promise<string> {
  const requested = unset(name);
  if (requested === undefined) {
    throw new VcsError(
      `refusing to name the commit at ${where} with a blank name: nothing would point at it, ` +
        "which is the state this verb exists to avoid",
      "name",
    );
  }

  const { vcs, root } = await detect(exec, where);

  if (vcs === "git") return gitBranchAtHead(exec, root, requested);

  await mutate(exec, {
    vcs: "jj",
    root,
    argv: JJ_BOOKMARK_SET_ARGV(requested),
    verb: "name",
    failure:
      `the commit at @- in ${root} was not named ${requested}, so nothing points at it; ` +
      `set it with jj bookmark set ${requested} -r @-`,
  });
  return requested;
}

/**
 * Create a branch at the checkout's HEAD and return the name that now exists.
 *
 * A taken name is not an error: it is a previous run with the same id, or a branch the developer
 * already had. Clobbering it would move a ref other work is reachable through, so the second
 * attempt appends a suffix. Only that attempt's failure is fatal, and its message names the branch
 * command to run — the commit is there, it just needs a name.
 */
async function gitBranchAtHead(exec: Exec, root: string, name: string): Promise<string> {
  try {
    await mutate(exec, {
      vcs: "git",
      root,
      argv: GIT_BRANCH_ARGV(name),
      verb: "name",
      failure: BRANCH_NAME_TAKEN,
    });
    return name;
  } catch (error) {
    if (!(error instanceof VcsError)) throw error;
  }

  const unique = `${name}-${Date.now()}`;
  await mutate(exec, {
    vcs: "git",
    root,
    argv: GIT_BRANCH_ARGV(unique),
    verb: "name",
    failure: `the commit at HEAD of ${root} is unnamed; name it with git branch ${unique}`,
  });
  return unique;
}
