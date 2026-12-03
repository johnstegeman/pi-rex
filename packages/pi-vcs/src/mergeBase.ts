/**
 * The base revision: the commit a range is measured from.
 *
 * This is the *revision* every range needs, and it is deliberately not `status.base` — that one is
 * a directory (where `main` lives), because a checkout can be a linked worktree whose `main` is a
 * sibling. Here the question is the commit.
 *
 * git answers with `git merge-base <base ref> HEAD`: the fork point, not the tip of main, so a
 * feature's range is its own work and nothing that landed on main meanwhile. The base ref is
 * `origin/main` when it resolves and `main` otherwise — a fresh clone has the remote-tracking ref,
 * a local-only repository has only the branch, and neither name may be assumed. `--verify --quiet`
 * is what makes that a question instead of a failure: exit 1 and no output is the answer "this ref
 * is not here".
 *
 * jj has no `merge-base`; the same commit is the head of the commits that are both ancestors of
 * `@-` and on the trunk (or at the `main` bookmark), which is the revset the plan pins.
 *
 * `heads(...)` can answer with **several** commits — a merge commit on the trunk gives every merged
 * head at once — and picking one would measure the range against a base the caller never chose,
 * silently. So several heads is a refusal that names them, the same rule `land` applies to a commit
 * carrying several bookmarks: only the caller knows which line the work is based on.
 *
 * Neither VCS may answer with "". A range against nothing is not a smaller range, it is a wrong
 * one, so an unmatched revset, a ref that does not resolve and a probe that never answered are all
 * errors.
 */
import { VcsError } from "./errors.ts";
import { detect } from "./detect.ts";
import type { Exec } from "./exec.ts";
import { readOrFail } from "./read.ts";

const JJ_BASE_ARGV = [
  "log",
  "--no-graph",
  "-r",
  'heads(::@- & (trunk() | bookmarks("main")))',
  "-T",
  'commit_id ++ "\\n"',
];

/** The command as it reaches the process, for the one error jj's empty answer produces. */
const JJ_BASE_COMMAND = ["jj", ...JJ_BASE_ARGV].join(" ");

/** In preference order: the remote-tracking ref first, then the local branch. */
const GIT_BASE_REFS = ["origin/main", "main"] as const;
const GIT_VERIFY_ARGV = (ref: string) => ["rev-parse", "--verify", "--quiet", ref];
const GIT_MERGE_BASE_ARGV = (ref: string) => ["merge-base", ref, "HEAD"];
/** The merge-base command as it reaches the process, for the error an unusable answer produces. */
const GIT_MERGE_BASE_COMMAND = (ref: string) =>
  ["git", "--no-optional-locks", ...GIT_MERGE_BASE_ARGV(ref)].join(" ");

export async function mergeBase(exec: Exec, where: string = process.cwd()): Promise<string> {
  const { vcs, root } = await detect(exec, where);
  return vcs === "git" ? await gitMergeBase(exec, root) : await jjMergeBase(exec, root);
}

async function jjMergeBase(exec: Exec, root: string): Promise<string> {
  const result = await readOrFail(exec, "jj", root, JJ_BASE_ARGV, {
    verb: "mergeBase",
    consequence: `the base commit for ${root} could not be read`,
    stopped: "mergeBase stopped rather than report a range with no base",
  });
  const heads = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const [first] = heads;
  if (heads.length > 1) {
    throw new VcsError(
      `${JJ_BASE_COMMAND} answered ${heads.length} heads in ${root} (${heads.join(", ")}): a trunk ` +
        "with a merge on it has no single base, and measuring from one of them would report a range " +
        "against a commit the caller never chose. Nothing was measured — merge the trunk, or " +
        "measure the range from the commit you mean",
      "mergeBase",
    );
  }
  if (first === undefined) {
    throw new VcsError(
      `no base branch: ${JJ_BASE_COMMAND} matched nothing in ${root} ` +
        "(no trunk and no main bookmark reachable from @-); mergeBase stopped rather than report a " +
        "range against a base that does not exist",
      "mergeBase",
    );
  }
  return first;
}

async function gitMergeBase(exec: Exec, root: string): Promise<string> {
  const ref = await baseRef(exec, root);
  const result = await readOrFail(exec, "git", root, GIT_MERGE_BASE_ARGV(ref), {
    verb: "mergeBase",
    consequence: `the merge base of ${ref} and HEAD in ${root} could not be read`,
    stopped: "mergeBase stopped rather than report a range with no base",
  });
  const id = result.stdout.trim();
  if (id === "" || /\s/.test(id)) {
    throw new VcsError(
      `${GIT_MERGE_BASE_COMMAND(ref)} answered ${JSON.stringify(result.stdout)} in ${root}, which is not ` +
        "one commit id; mergeBase stopped rather than report a range with no base",
      "mergeBase",
    );
  }
  return id;
}

/**
 * The base ref that exists here: `origin/main`, else `main`. `--verify --quiet` prints the resolved
 * id and exits 0, or prints nothing and exits 1 — and that exit 1 is the answer, so it is listed in
 * `answerExits`. A timeout or a failure of any other kind is still a failed read: "unknown" must
 * never be read as "absent", or the fallback silently measures against a different branch.
 */
async function baseRef(exec: Exec, root: string): Promise<string> {
  for (const ref of GIT_BASE_REFS) {
    const result = await readOrFail(exec, "git", root, GIT_VERIFY_ARGV(ref), {
      verb: "mergeBase",
      consequence: `whether ${ref} resolves in ${root} could not be read`,
      stopped: "mergeBase stopped rather than guess which branch this range is measured from",
      answerExits: [1],
    });
    if (result.code === 0) return ref;
  }
  throw new VcsError(
    `no base branch: neither origin/main nor main resolves in ${root}; mergeBase stopped rather ` +
      "than report a range against a branch that does not exist",
    "mergeBase",
  );
}
