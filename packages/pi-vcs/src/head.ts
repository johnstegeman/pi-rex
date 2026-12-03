/**
 * The commit the checkout is at.
 *
 * The one difference that matters: jj's working copy is itself a commit (`@`) that jj rewrites on
 * every command, so the commit the work is *built on* is its parent, `@-` — reading `@` would
 * report a commit id that is stale by the next jj invocation. jj's answer carries two ids, and both
 * are kept: `id` is the commit (what a git user means by a SHA) and `changeId` is jj's stable name
 * for the same change, which survives the rewriting `@` goes through.
 *
 * git has only the one id, and no change id is invented for it: a made-up field would send a caller
 * looking for something that does not exist on this machine.
 *
 * An answered-but-empty read is refused. "" is not a commit, and every range built on it would
 * start from nowhere.
 */
import { VcsError } from "./errors.ts";
import { detect, type Vcs } from "./detect.ts";
import type { Exec } from "./exec.ts";
import { readOrFail } from "./read.ts";

/** `-r @-`: the parent of the working-copy commit. See the header. */
const JJ_HEAD_ARGV = [
  "log",
  "--no-graph",
  "-r",
  "@-",
  "-T",
  'commit_id ++ " " ++ change_id.short() ++ "\\n"',
];
const GIT_HEAD_ARGV = ["rev-parse", "HEAD"];

/** Both commands as they reach the process, for the errors an unusable answer produces. */
const JJ_HEAD_COMMAND = ["jj", ...JJ_HEAD_ARGV].join(" ");
const GIT_HEAD_COMMAND = ["git", "--no-optional-locks", ...GIT_HEAD_ARGV].join(" ");

export interface VcsHead {
  vcs: Vcs;
  /** The commit id: jj's `commit_id` at `@-`, or git's `HEAD` sha. */
  id: string;
  /** jj only: the change id at `@-`, which survives jj rewriting the commit. */
  changeId?: string;
}

export async function head(exec: Exec, where: string = process.cwd()): Promise<VcsHead> {
  const { vcs, root } = await detect(exec, where);
  const argv = vcs === "git" ? GIT_HEAD_ARGV : JJ_HEAD_ARGV;
  const result = await readOrFail(exec, vcs, root, argv, {
    verb: "head",
    consequence: `the commit ${root} is at could not be read`,
    stopped: "head stopped rather than report an unknown commit",
  });
  return vcs === "git"
    ? gitHead(root, GIT_HEAD_COMMAND, result.stdout)
    : jjHead(root, JJ_HEAD_COMMAND, result.stdout);
}

function gitHead(root: string, command: string, stdout: string): VcsHead {
  const id = stdout.trim();
  if (id === "" || /\s/.test(id)) {
    throw new VcsError(
      `${command} answered ${JSON.stringify(stdout)} in ${root}, which is not one commit id; ` +
        "head stopped rather than report an empty head",
      "head",
    );
  }
  return { vcs: "git", id };
}

/**
 * `commit_id ++ " " ++ change_id.short() ++ "\n"` — one line, two fields. Anything else means the
 * template did not render what this module asked for (a jj that answered with one id, or with
 * none), and guessing which field is which would name the wrong commit.
 */
function jjHead(root: string, command: string, stdout: string): VcsHead {
  const fields = stdout.trim().split(/\s+/).filter((field) => field !== "");
  if (fields.length !== 2) {
    throw new VcsError(
      `${command} answered ${JSON.stringify(stdout)} in ${root}, which is not a commit id and a ` +
        "change id; head stopped rather than report an empty head",
      "head",
    );
  }
  const [id, changeId] = fields;
  return { vcs: "jj", id, changeId };
}
