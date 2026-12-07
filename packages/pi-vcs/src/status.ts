/**
 * Status: everything the rest of pi-rex needs to know about the checkout, in one call.
 *
 * The fields, and why each is load-bearing:
 *   - `vcs` and `root` come from `detect`, so every verb agrees on which VCS owns the directory
 *     (and a non-colocated jj checkout was converted once, before any read here);
 *   - `base` is a **directory**, not a revision: where `main` lives, resolved in the order the
 *     spec pins — the main worktree of the common git dir (in a jj checkout, the primary
 *     workspace: a secondary one is a linked git worktree of it, and its answer is used only when
 *     that directory is one of this repo's workspaces — see `primaryCheckout`), then a workspace
 *     at `<root>/main` (which is also rex-config's wrapper layout, and a jj workspace named
 *     `main`), then the root itself. It cannot be `<root>/main` alone: this repo's own checkouts
 *     are linked worktrees, where `main` is a sibling directory and `<root>/main` never exists, so
 *     that rule on its own would name the feature checkout as its own base — and the same is true
 *     of a jj workspace, which shares one repo with its primary and is not itself where `main`
 *     lives. A range's *revision* is `mergeBase`'s job, never this field's;
 *   - `dirty` is what the teardown refusal and the "you are starting on uncommitted work" check
 *     act on, so it must be derived from the VCS itself, never inferred;
 *   - `worktree` is the workspace name on jj (what `jj workspace forget` takes) and the root path
 *     on git (what `git worktree remove` takes);
 *   - `ref` is **the name the work in this checkout carries**, which is one question on both
 *     VCSs and is answered in each VCS's own words: on git it is the checked-out branch, because
 *     a branch is how git names work; on jj there is no checked-out name at all — jj has "no
 *     concept of an active/current/checked-out bookmark" — so it is the bookmark the work holds.
 *     That is `@` when `@` carries a name (`jj edit main` puts the checkout *on* main), and `@-`
 *     when `@` is the empty working copy above the work — the shape `commit` leaves behind, where
 *     naming `@` would name an empty commit and naming nothing would call named work unnamed. A
 *     copy that committed nothing sits on the base's own head, whose names are the *base's*, so
 *     that read must not report them (see `workName`). Absent rather than invented, always: a
 *     detached git HEAD, work nobody has committed, and a commit carrying several bookmarks all
 *     have no single name to report, and a made-up one is printed to a model as fact;
 *   - `notices` are `detect`'s, carried through unchanged, plus any status had to add — a commit
 *     carrying more names than one field can report is the one so far: a parent `.jj` that
 *     covers this checkout is the only signal of that shape, and dropping either would hide it
 *     from every consumer;
 *
 * The one rule that shapes this file: a probe that never answered (a timeout, a command that could
 * not be started) is not an empty answer. Reading a timed-out `git status` as "no output" would
 * report a dirty workspace as clean and the whole flow would act on it.
 */
import { realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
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
  /**
   * The name the work in this checkout carries: git's checked-out branch, or jj's bookmark on the
   * commit the work holds. Absent when there is no single name — see the header.
   */
  ref?: string;
  /**
   * `detect`'s notices for this checkout, plus any this file had to add — empty when there was
   * nothing worth saying. A commit carrying several bookmarks is the one case so far: the work
   * has no single name, and a consumer that is about to act on a name has to know why it has none.
   */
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

// Exported for `land`, which is the only remaining consumer of the list: a bare base cannot be
// merged into, so the fold follows the `branch` line to the checkout that has `main` checked out.
export const GIT_WORKTREE_LIST_ARGV = ["worktree", "list", "--porcelain"];
const GIT_STATUS_ARGV = ["status", "--porcelain"];
const GIT_BRANCH_ARGV = ["symbolic-ref", "--short", "HEAD"];

// Exported for `workspace`, which resolves a workspace's name by root from the same listing.
export const JJ_WORKSPACE_LIST_ARGV = ["workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\n"'];
const JJ_DIFF_ARGV = ["diff", "--from", "@-", "--to", "@", "--name-only"];
/** A full commit id: 40 hex characters, which is what `head` and the SDD ledger carry. */
export const COMMIT_ID = /^[0-9a-f]{40}$/;

/**
 * One revision's three facts — its id, whether it is empty, and the bookmarks that name it — in
 * one read, because every question this package asks about a commit needs two of the three.
 */
const JJ_COMMIT_FACTS_ARGV = (rev: string): string[] => [
  "log",
  "--no-graph",
  "-r",
  rev,
  "-T",
  'commit_id ++ " " ++ empty ++ " " ++ bookmarks ++ "\\n"',
];

export async function status(exec: Exec, where: string = process.cwd()): Promise<VcsStatus> {
  const { vcs, root, colocated, notices } = await detect(exec, where);

  const listed = vcs === "git" ? await gitWorktrees(exec, root) : await jjWorkspaces(exec, root);
  const primary = await primaryCheckout(exec, vcs, root, colocated, listed);
  const dirty = await isDirty(exec, vcs, root);
  const base = resolveBase(root, listed, primary);
  const ref = await workName(exec, vcs, root, base, notices);
  const worktree = vcs === "git" ? root : workspaceName(root, listed);

  return {
    vcs,
    root,
    base,
    dirty,
    worktree,
    notices,
    ...(ref === undefined ? {} : { ref }),
  };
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

const GIT_COMMON_DIR_ARGV = ["rev-parse", "--git-common-dir"];

/**
 * git's main worktree for the repository `root` belongs to — asked of the common git dir, never of
 * a position in `git worktree list`.
 *
 * The list's order is not a contract: a `worktree` file layout can put the feature checkout first,
 * and a repository with no bare entry then resolves its "main worktree" to the feature checkout
 * itself — which makes `status.base` the copy being worked in, and points `land` at it. The common
 * dir is definitional instead: every worktree of one repository shares it, and it is either
 * `<repo>/.git` (whose parent is the main checkout) or the repository directory itself (a repository
 * whose git dir *is* the repository, whether or not `core.bare` is set — this repo's own shape sets
 * it and still has a `.git`, which is why the `.git` name and not the flag decides).
 *
 * Exported for `workspace`, which asks git the same question twice: whether this checkout is the
 * primary one, and where teardown can run once the worktree it removes has gone.
 */
export async function gitMainWorktree(exec: Exec, root: string, verb: string = "status"): Promise<string> {
  const result = await readOrFail(exec, "git", root, GIT_COMMON_DIR_ARGV, {
    verb,
    consequence: `the common git dir of ${root} could not be read`,
    stopped: `${verb} stopped rather than guess which checkout is the main one`,
  });
  const answer = result.stdout.trim();
  if (answer === "") {
    throw new VcsError(
      `git rev-parse --git-common-dir answered nothing in ${root}; ${verb} stopped rather than ` +
        "guess which checkout is the main one",
      verb,
    );
  }
  // A relative answer is relative to the directory the read ran in, which is `root`.
  const commonDir = isAbsolute(answer) ? answer : join(root, answer);
  return basename(commonDir) === ".git" ? dirname(commonDir) : commonDir;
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
 *
 * The answer git gives is only *about this jj repo* when the directory it names is one of this
 * repo's workspaces, and that is checked rather than assumed. The shape it is not: a git
 * repository whose checkouts are linked worktrees (this repo's and pi-garnish's own layout, a bare
 * wrapper with `main` beside it) with `jj git init` run inside one of them. There the checkout's
 * `.git` is a *file* naming `<wrapper>/.git/worktrees/main`, so the common dir answers the
 * wrapper — a directory holding no `.jj` and no working copy, where every jj command exits 1
 * with "There is no jj repo in .". Handing that back as the base would fail the reads below that
 * ask it for its head (`workName`, and `land`'s fold), in the ordinary fresh state: an empty,
 * unnamed `@` is exactly what sends them to the base. `undefined` is the honest answer there —
 * rule 2 (a workspace named `main`) or the root itself then answers, inside the checkout.
 */
async function primaryCheckout(
  exec: Exec,
  vcs: Vcs,
  root: string,
  colocated: boolean,
  listed: Listed[],
): Promise<string | undefined> {
  if (vcs === "git") return gitMainWorktree(exec, root);
  // In a jj checkout git's answer is the primary *workspace*: `detect` leaves every jj checkout
  // colocated, a secondary workspace is created `--colocate` and is therefore a linked git worktree
  // of the primary, so git names it — which is what keeps a jj workspace from naming itself as its
  // own base (a workspace is not where `main` lives).
  //
  // Except when git's answer is about a *different* repository. `detect` reports `colocated: false`
  // for one shape: a jj repo that git does not see, nested inside a git repo. There git's common dir
  // is the enclosing repository's, so the main worktree it names is outside this checkout — and
  // `base` outside the checkout is a merge destination nobody asked for. Absent is the honest
  // answer; `resolveBase` then falls back to `<root>/main`, then to the root.
  if (!colocated) return undefined;
  const candidate = await gitMainWorktree(exec, root);
  // The second shape is the one `colocated` cannot flag: git sees the checkout (a linked worktree is
  // a git checkout), so `detect` says colocated, and the main worktree it names is still the
  // wrapper's — a directory that is a workspace of this jj repo only by accident. See the header.
  return isWorkspacePath(candidate, listed) ? candidate : undefined;
}

/**
 * Whether `path` is one of the listed workspaces — the guard that keeps `base` a directory the
 * checkout's own VCS can be asked about. Compared canonically, because a symlinked temporary
 * directory (`/tmp` is `/private/tmp` on macOS) makes the same workspace two different strings.
 */
function isWorkspacePath(path: string, listed: Listed[]): boolean {
  return listed.some((entry) => canonical(entry.path) === canonical(path));
}

function canonical(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

async function isDirty(exec: Exec, vcs: Vcs, root: string): Promise<boolean> {
  // jj's working copy is the commit `@`, so uncommitted work is the diff from `@-` to `@`; git has
  // no such commit and answers with its own index-and-worktree comparison.
  const argv = vcs === "git" ? GIT_STATUS_ARGV : JJ_DIFF_ARGV;
  return (await read(exec, vcs, root, argv)).stdout.trim() !== "";
}

/**
 * One revision's three facts. The shape every reader here needs: a commit id, whether the commit
 * is empty, and the names it carries — `land`'s fold destination asks all three, and a name asked
 * alone cannot tell an empty working copy from work nobody committed (`empty` alone cannot tell a
 * commit a bookmark names from one that has none).
 */
export interface CommitFacts {
  id: string;
  /** True when the commit changes nothing — jj's own `empty`, asked rather than inferred. */
  empty: boolean;
  /** The bookmarks on it, in jj's order. Empty means unnamed; two means no single name. */
  names: string[];
}

/**
 * Read one revision's facts, through the shared read rule and under the asking verb's name.
 *
 * Exported because `land` asks the same question about the same commits — the base checkout's
 * head and the fold destination — and a second spelling of this read is how two verbs start
 * disagreeing about which commit a name points at.
 */
export async function commitFacts(
  exec: Exec,
  dir: string,
  rev: string,
  verb: string = "status",
): Promise<CommitFacts> {
  const result = await readOrFail(exec, "jj", dir, JJ_COMMIT_FACTS_ARGV(rev), {
    verb,
    consequence: `the commit at ${rev} in ${dir} could not be read`,
    stopped: `${verb} stopped rather than report a commit it could not identify`,
  });
  const [id, empty, ...names] = result.stdout.trim().split(/\s+/).filter((field) => field !== "");
  if (id === undefined || !COMMIT_ID.test(id) || (empty !== "true" && empty !== "false")) {
    throw new VcsError(
      `jj log -r ${rev} answered ${JSON.stringify(result.stdout.trim())} in ${dir}, which is not ` +
        `"<commit id> <empty> <names…>"; ${verb} stopped rather than guess what the commit is`,
      verb,
    );
  }
  return { id, empty: empty === "true", names };
}

/**
 * The commit the base checkout is **on** — the sibling of `land`'s fold destination, and the reason
 * a fresh copy's `@-` is not mistaken for named work.
 *
 * `jj edit main` is the jj-idiomatic way to be on main: `@` **is** main, so `@` carrying a name (or
 * carrying work) is the answer. In jj's ordinary shape `@` is only the working copy, so `@-` is.
 * `land` refuses the third shape (a working-copy commit nobody named); here it is still an answer,
 * because a comparison can use it safely — a copy built on uncommitted work is nobody's landed head.
 */
export async function baseHead(exec: Exec, base: string, verb: string = "status"): Promise<string> {
  const working = await commitFacts(exec, base, "@", verb);
  if (working.names.length > 0 || !working.empty) return working.id;
  return (await commitFacts(exec, base, "@-", verb)).id;
}

async function workName(
  exec: Exec,
  vcs: Vcs,
  root: string,
  base: string,
  notices: string[],
): Promise<string | undefined> {
  if (vcs === "git") return gitBranchOf(exec, root);
  const working = await commitFacts(exec, root, "@");
  if (working.names.length > 0) return oneName(working.names, "@", root, notices);
  // `@` holds work nobody committed: it has no name, and `@-` is somebody else's commit.
  if (!working.empty) return undefined;
  const tip = await commitFacts(exec, root, "@-");
  if (tip.names.length === 0) return undefined;
  // A copy that has committed nothing sits on the base's own head, so those names are the base's.
  if (tip.id === (await baseHead(exec, base))) return undefined;
  return oneName(tip.names, "@-", root, notices);
}

/** git's answer, unchanged: the branch HEAD is on, or nothing at all on a detached HEAD. */
async function gitBranchOf(exec: Exec, root: string): Promise<string | undefined> {
  // Exactly one non-zero exit is the answer "there is no branch": 1, "ref HEAD is not a symbolic
  // ref" (a detached HEAD). A bare repository and an unborn branch are not that — both print a
  // branch name and exit 0 — so 128 here means git could not read the repository, and calling
  // that "no branch" would print a merge recipe for a branch that exists.
  const result = await read(exec, "git", root, GIT_BRANCH_ARGV, { answerExits: [1] });
  const name = result.stdout.trim();
  return name === "" ? undefined : name;
}

/**
 * The single name, or none — with the reason recorded, because "the work has no name" and "the work
 * has three" are different facts, and a caller about to land under one has to know which it is.
 */
function oneName(names: string[], rev: string, root: string, notices: string[]): string | undefined {
  if (names.length === 1) return names[0];
  notices.push(
    `the commit at ${rev} in ${root} carries ${names.length} bookmarks (${names.join(", ")}), so ` +
      "status reports no ref: a name is picked when the work is landed, and an ambiguous one is " +
      "refused there",
  );
  return undefined;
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
