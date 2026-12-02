/**
 * Status: everything the rest of pi-rex needs to know about the checkout, in one call.
 *
 * The fields, and why each is load-bearing:
 *   - `vcs` and `root` come from `detect`, so every verb agrees on which VCS owns the directory
 *     (and a non-colocated jj checkout was converted once, before any read here);
 *   - `base` is a **directory**, not a revision: where `main` lives, resolved in the order the
 *     spec pins — the main worktree of the common git dir (in a jj checkout, the primary
 *     workspace: a secondary one is a linked git worktree of it), then a workspace at
 *     `<root>/main` (which is also rex-config's wrapper layout, and a jj workspace named `main`),
 *     then the root itself. It cannot be `<root>/main` alone: this repo's own checkouts are
 *     linked worktrees, where `main` is a sibling directory and `<root>/main` never exists, so
 *     that rule on its own would name the feature checkout as its own base — and the same is true
 *     of a jj workspace, which shares one repo with its primary and is not itself where `main`
 *     lives. A range's *revision* is `mergeBase`'s job, never this field's;
 *   - `dirty` is what the teardown refusal and the "you are starting on uncommitted work" check
 *     act on, so it must be derived from the VCS itself, never inferred;
 *   - `worktree` is the workspace name on jj (what `jj workspace forget` takes) and the root path
 *     on git (what `git worktree remove` takes);
 *   - `branch` is optional on purpose: a detached git HEAD and a jj checkout with no bookmark at
 *     `@` resolve to nothing, and a made-up name would be printed to a model as fact;
 *   - `notices` are `detect`'s, carried through unchanged: a parent `.jj` that covers this checkout
 *     is the only signal of that shape, and dropping it here would hide it from every consumer.
 *
 * The one rule that shapes this file: a probe that never answered (a timeout, a command that could
 * not be started) is not an empty answer. Reading a timed-out `git status` as "no output" would
 * report a dirty workspace as clean and the whole flow would act on it.
 */
import { join } from "node:path";
import { VcsError } from "./errors.ts";
import { detect, type Vcs } from "./detect.ts";
import type { Exec, ExecResult } from "./exec.ts";
import { readOrFail } from "./read.ts";

export interface VcsStatus {
  vcs: Vcs;
  /** The checkout root: jj's workspace root, or git's toplevel. */
  root: string;
  /** The directory the work is based on — a directory, never a revision. See the header. */
  base: string;
  /** True when the checkout holds uncommitted work. */
  dirty: boolean;
  /** jj: this workspace's name. git: the root path. */
  worktree: string;
  /** The checked-out branch (git) or the bookmark at `@` (jj); absent when nothing resolves. */
  branch?: string;
  /** `detect`'s notices for this checkout — empty when it found nothing worth saying. */
  notices: string[];
}

/**
 * One entry of a workspace/worktree list: git has no name for one, jj has no `bare` flag.
 * Exported because `workspace` names a workspace by the same rule — the name `jj workspace forget`
 * takes — and a second parser would be a second thing to keep right.
 */
export interface Listed {
  name?: string;
  path: string;
  bare?: boolean;
  /**
   * git's `branch <ref>` line: the branch this worktree has checked out, as `refs/heads/<name>`.
   * Absent on a detached HEAD and on a bare entry, which is why `land` asks for it by value rather
   * than assuming the first entry has one.
   */
  branch?: string;
}

// Exported for `workspace`, which asks git the same "which worktree is the main one" question (is
// this checkout the primary one? where can teardown run once the worktree is gone?).
export const GIT_WORKTREE_LIST_ARGV = ["worktree", "list", "--porcelain"];
const GIT_STATUS_ARGV = ["status", "--porcelain"];
const GIT_BRANCH_ARGV = ["symbolic-ref", "--short", "HEAD"];

// Exported for `workspace`, which resolves a workspace's name by root from the same listing.
export const JJ_WORKSPACE_LIST_ARGV = ["workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\n"'];
const JJ_DIFF_ARGV = ["diff", "--from", "@-", "--to", "@", "--name-only"];
const JJ_BOOKMARK_ARGV = ["log", "--no-graph", "-r", "@", "-T", 'bookmarks ++ "\\n"'];

export async function status(exec: Exec, where: string = process.cwd()): Promise<VcsStatus> {
  const { vcs, root, notices } = await detect(exec, where);

  const listed = vcs === "git" ? await gitWorktrees(exec, root) : await jjWorkspaces(exec, root);
  const primary = await primaryCheckout(exec, vcs, root, listed);
  const dirty = await isDirty(exec, vcs, root);
  const branch = await branchOf(exec, vcs, root);

  const base = resolveBase(root, listed, primary);
  const worktree = vcs === "git" ? root : workspaceName(root, listed);

  return { vcs, root, base, dirty, worktree, notices, ...(branch === undefined ? {} : { branch }) };
}

/**
 * The base directory: the primary checkout, then a workspace at `<root>/main` (or one named
 * `main`), then the root. `primary` is git's main worktree — in a jj checkout, the primary
 * workspace (see `primaryCheckout`) — and it is absent when this checkout is not based on another
 * one, where the answer is `<root>/main` if it exists and the root otherwise.
 */
function resolveBase(root: string, listed: Listed[], primary?: string): string {
  // A checkout that is not the primary one is based on it — whatever the path looks like, and
  // whichever position the list put it in.
  if (primary !== undefined && primary !== root) return primary;
  const nested = listed.find((entry) => entry.name === "main" || entry.path === join(root, "main"));
  return nested?.path ?? root;
}

// Exported for `workspace`: whether a jj checkout is the primary one is git's answer, and git's
// main worktree is resolved here once.
export function mainWorktreeOf(listed: Listed[]): string | undefined {
  return (listed.find((entry) => entry.bare === true) ?? listed[0])?.path;
}

/**
 * The name of the listed workspace rooted at `root` — the name `jj workspace forget` takes, so a
 * mismatch is an error rather than a guess: forgetting the wrong workspace destroys someone's work.
 */
function workspaceName(root: string, listed: Listed[]): string {
  const name = listed.find((entry) => entry.path === root)?.name;
  if (name !== undefined && name !== "") return name;
  const seen = listed.map((entry) =>
    entry.name === undefined ? entry.path : `${entry.name} (${entry.path})`,
  );
  throw new VcsError(
    `jj workspace list did not list a workspace rooted at ${root}` +
      `${seen.length === 0 ? " (it listed none)" : ` (it listed ${seen.join(", ")})`}; ` +
      "status stopped rather than guess which workspace this is",
    "status",
  );
}

async function gitWorktrees(exec: Exec, root: string): Promise<Listed[]> {
  return parseGitWorktreeList((await read(exec, "git", root, GIT_WORKTREE_LIST_ARGV)).stdout);
}

async function jjWorkspaces(exec: Exec, root: string): Promise<Listed[]> {
  return parseJjWorkspaceList((await read(exec, "jj", root, JJ_WORKSPACE_LIST_ARGV)).stdout);
}

/**
 * The directory `main` lives in, or `undefined` when this checkout is not based on another one.
 *
 * git answers for its own checkouts. In a jj checkout the same answer is the **primary
 * workspace**: `detect` leaves every jj checkout colocated, a secondary workspace is created with
 * `--colocate` and is therefore a linked git worktree of the primary, so `git worktree list`
 * names it. That is what keeps a jj workspace from naming itself as its own base, exactly as it
 * keeps a linked git worktree from doing so — the base is where `main` lives, and a feature
 * workspace is not it.
 *
 * A jj checkout git cannot see is unreachable through `detect` (a non-colocated one is converted,
 * and a failed conversion is an error), so a failed read here is a failed read like any other
 * rather than a fall back to "this is its own base".
 */
async function primaryCheckout(
  exec: Exec,
  vcs: Vcs,
  root: string,
  listed: Listed[],
): Promise<string | undefined> {
  if (vcs === "git") return mainWorktreeOf(listed);
  return mainWorktreeOf(await gitWorktrees(exec, root));
}

async function isDirty(exec: Exec, vcs: Vcs, root: string): Promise<boolean> {
  // jj's working copy is the commit `@`, so uncommitted work is the diff from `@-` to `@`; git has
  // no such commit and answers with its own index-and-worktree comparison.
  const argv = vcs === "git" ? GIT_STATUS_ARGV : JJ_DIFF_ARGV;
  return (await read(exec, vcs, root, argv)).stdout.trim() !== "";
}

async function branchOf(exec: Exec, vcs: Vcs, root: string): Promise<string | undefined> {
  if (vcs === "git") {
    // Exactly one non-zero exit is the answer "there is no branch": 1, "ref HEAD is not a symbolic
    // ref" (a detached HEAD). A bare repository and an unborn branch are not that — both print a
    // branch name and exit 0 — so 128 here means git could not read the repository, and calling
    // that "no branch" would print a merge recipe for a branch that exists.
    const result = await read(exec, vcs, root, GIT_BRANCH_ARGV, { answerExits: [1] });
    const name = result.stdout.trim();
    return name === "" ? undefined : name;
  }
  const result = await read(exec, vcs, root, JJ_BOOKMARK_ARGV);
  // `bookmarks` renders the names at `@` space-separated; a workspace with no bookmark renders
  // nothing, and the template's own "\n" is all that is left.
  const [name] = result.stdout.trim().split(/\s+/);
  return name === undefined || name === "" ? undefined : name;
}

/**
 * Run one probe through the shared read rule, asking the questions status asks.
 *
 * `answerExits` lists the non-zero exits that are the *answer* to this particular question —
 * git's `symbolic-ref` says "not a symbolic ref" with exit 1. Every other non-zero exit is a
 * failed read, and is reported as one. The rule itself lives in `read.ts`, so `changed`, `head`
 * and `mergeBase` apply exactly the same one.
 */
function read(
  exec: Exec,
  vcs: Vcs,
  cwd: string,
  argv: string[],
  opts: { answerExits?: number[] } = {},
): Promise<ExecResult> {
  return readOrFail(exec, vcs, cwd, argv, {
    verb: "status",
    consequence: `the status of ${cwd} could not be read`,
    stopped: "status stopped rather than report a checkout it could not read",
    ...opts,
  });
}

/**
 * `git worktree list --porcelain`: one entry per worktree, fields as `key value` lines, entries
 * separated by a blank line. Three keys matter here — `worktree <path>`, the `bare` flag (how git
 * marks the main worktree of a bare repository, this repo's shape), and `branch <ref>` (which
 * checkout has a branch checked out; `land` merges where `main` is). Blank lines are not
 * load-bearing: a new `worktree` line starts the next entry.
 */
export function parseGitWorktreeList(stdout: string): Listed[] {
  const listed: Listed[] = [];
  let current: Listed | undefined;
  const push = () => {
    if (current !== undefined) listed.push(current);
    current = undefined;
  };
  for (const line of stdout.split("\n")) {
    if (line.startsWith("worktree ")) {
      push();
      current = { path: line.slice("worktree ".length).trim() };
      continue;
    }
    if (line.startsWith("branch ") && current !== undefined) {
      current.branch = line.slice("branch ".length).trim();
      continue;
    }
    if (line === "bare" && current !== undefined) current.bare = true;
  }
  push();
  return listed;
}

/**
 * `jj workspace list -T 'name ++ "\t" ++ root ++ "\n"'`: one `name<TAB>root` line per workspace.
 * The path keeps everything after the first tab, so a path that contained one is not truncated.
 */
export function parseJjWorkspaceList(stdout: string): Listed[] {
  return stdout
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const [name, ...rest] = line.split("\t");
      return { name, path: rest.join("\t").trim() };
    });
}
