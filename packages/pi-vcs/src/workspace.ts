/**
 * The workspace lifecycle: create an isolated copy of a checkout, and tear one down.
 *
 * Creation starts from a **commit**, never from a dirty tree, and refuses rather than warns.
 * `git worktree add HEAD` branches off HEAD and `jj workspace add` branches off the primary's `@-`,
 * so both silently drop uncommitted work. So the first guard is `changed()`: non-empty and no
 * explicit `from` means no workspace, and the error names the one remedy (`vcs.commit`, or pass a
 * revision). Ignored files never count, so the rule is identical in both VCSs; and it fires far
 * more often in jj, where a non-empty `@` is the normal state rather than a dirty developer. That
 * is deliberate — refusal costs one command, while the alternative is an agent editing a workspace
 * that quietly lacks the work it was asked to continue from.
 *
 * The guards run in a fixed order — **dirty → linked-worktree → create** — because each later
 * caller (automatic subagent spawn, the isolation skill, a wave item) needs to know which thing it
 * was refused for. The dirty check goes first so the answer is the work the caller can commit, not
 * the shape of their checkout; and it is the only guard that can be satisfied by passing `from`.
 *
 * The second guard is jj's alone: `jj workspace add` from a checkout that git calls a worktree of
 * another repository, and that this jj store does not own, would build a second repository over one
 * store, so it never happens. The checkout is accepted when it is git's main worktree, or when it
 * is one of this store's own workspaces (`jj workspace list`) — a jj workspace of the same repo is
 * also a git worktree of the primary, and creating a workspace from one is supported (measured:
 * `default`, `w2`, `w3` over one store), which matters because `pi-subagents` creates from whatever
 * cwd a session or subagent stands in. Everything else is refused and the error names the main
 * worktree to run from. On git, creating a worktree from a linked worktree is ordinary and correct
 * — one repository, one store — so no probe is spent there. A probe that never answered is not a
 * "no": it stops creation rather than reading as either answer.
 *
 * Teardown refuses on uncommitted work for the same reason, and for a second one: `git worktree
 * remove` offers that refusal for free, `jj workspace forget` does not (it unregisters the
 * workspace and leaves the directory, uncommitted work and all). So the guard is this module's job
 * and it runs before either VCS is touched. Then each VCS is torn down the only way that leaves
 * nothing behind: git removes the worktree with `--force` and prunes its metadata; jj forgets the
 * workspace **and then** removes the directory, because `forget` alone leaves the directory and a
 * directory removed first would leave a stale registration. `jj workspace forget` takes a name, so
 * the name is resolved from `jj workspace list` by root — a list that does not contain this root is
 * an error, never a guess, because forgetting the wrong workspace destroys someone's work.
 *
 * git's `prune` runs from the repository's **main worktree**, not from the workspace: the workspace
 * stops existing the moment `remove` succeeds, and a command started in a directory that is gone is
 * a spawn failure (127), not a git answer — measured, not assumed.
 *
 * Every git invocation here carries `--no-optional-locks` (through `mutate`, which uses `gitRead`);
 * the jj reads are jj commands, and the one git *read* this module makes in a jj checkout is the
 * common git dir (`status.gitMainWorktree`), which asks which workspace is the primary one — a
 * question jj answers only by listing every workspace, and git's answer is the one the rest of the
 * package already agrees on. The mutation invariant holds: every mutating git command is gated on
 * `vcs === "git"`, so in a jj checkout git is read only, and jj does all the mutating — the gate
 * itself lives in `mutate.ts`, in one place, so `commit.ts` cannot spell it differently.
 *
 * Provisioning is the last step and is not VCS work: the copy's dependencies are installed from the
 * lockfiles it already holds (see `provision.ts`). It runs unless the caller passes
 * `provision: false`. Two things the result has to say out loud are said in `notices` rather than
 * left to be inferred from an empty array: a copy with **no known lockfile** was "created with no
 * installs and says so" (Review Focus 5), and the reported install lines (`provisioned`) are the
 * short form of each command — `pnpm install in pkg`, without `--frozen-lockfile` — so the summary
 * says the installs were frozen and no lockfile was rewritten *when that is true of every one of
 * them*; `uv sync` is not a frozen install, so a result containing one does not make that claim.
 *
 * A failed command is reported with the command line, its exit code, its own first line of stderr
 * and what it therefore could not do. `read.ts`'s rule is deliberately not reused for the mutating
 * commands: its no-answer message promises "nothing was changed", which a read can promise and a
 * mutation cannot — a `worktree add` killed at its timeout can leave a partial copy behind.
 */
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { changed } from "./changed.ts";
import { detect, type Vcs, type VcsState } from "./detect.ts";
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { mutate, unset } from "./mutate.ts";
import { type ProvisionOptions, provisionWorkspace } from "./provision.ts";
import { readOrFail } from "./read.ts";
import {
  JJ_WORKSPACE_LIST_ARGV,
  type Listed,
  gitMainWorktree,
  parseJjWorkspaceList,
} from "./status.ts";

export interface WorkspaceNewOptions {
  /** The checkout to create the workspace from. */
  cwd: string;
  /** Where the new workspace goes; it must not exist yet. */
  dir: string;
  /** The revision to start from. Without it, a dirty `cwd` is refused. */
  from?: string;
  /** The workspace name; defaults to the last path segment of `dir`. */
  name?: string;
  /**
   * `false` skips the lockfile provisioning a fresh copy normally gets; an object narrows it —
   * which package to install, the run's budget, and whether to keep going (see
   * `ProvisionOptions`). Absent means the whole copy, with a fresh bound per install.
   */
  provision?: boolean | ProvisionOptions;
}

export interface WorkspaceInfo {
  vcs: Vcs;
  /** The new workspace's directory, resolved. */
  path: string;
  /** The workspace name: jj's `jj workspace forget` handle (and the directory's basename by default). */
  name: string;
  /** One line per install that ran — empty means nothing was installed; see `notices` for why. */
  provisioned: string[];
  /** `detect`'s notices, plus what provisioning did (or did not) do. */
  notices: string[];
}

/** `git worktree add --detach <dir> <rev>`: detached on purpose — no branch to invent or collide. */
const GIT_WORKTREE_ADD_ARGV = ["worktree", "add", "--detach"];
const GIT_WORKTREE_REMOVE_ARGV = ["worktree", "remove", "--force"];
const GIT_WORKTREE_PRUNE_ARGV = ["worktree", "prune"];
/**
 * The bookmark(s) at jj's `@`: jj's own answer to "is this checkout *on* a commit, or holding a
 * diff?", asked of jj because git cannot answer it (see `workingCopyBookmarks`).
 */
const JJ_BOOKMARK_AT_ARGV = ["log", "--no-graph", "-r", "@", "-T", 'bookmarks ++ "\\n"'];
/** git's answer to "the commit the checkout currently holds". */
const GIT_HEAD = "HEAD";

/** `jj workspace add --colocate --name <n> -r <rev> <dir>`; `--colocate` also makes a git worktree. */
const JJ_WORKSPACE_ADD_ARGV = ["workspace", "add", "--colocate", "--name"];
const JJ_WORKSPACE_FORGET_ARGV = ["workspace", "forget"];
/** jj's `HEAD`: the last commit — where the primary's working copy was started from. */
const JJ_LAST_COMMIT = "@-";

/**
 * What to say when creation fails. It cannot promise "nothing changed" the way a read can: a
 * `worktree add` killed at its timeout can leave a half-written copy, so the caller is told to
 * look.
 */
const NOT_CREATED = (path: string): string =>
  `the workspace at ${path} was not created, and a partial copy may have been left there — ` +
  "remove it before retrying";

/**
 * Create a workspace at `opts.dir`, and return what the caller (and the model) needs to know.
 *
 * Refuses, in this order, when the source checkout holds uncommitted work and no `from` was given,
 * and when a jj workspace would be created from a linked git worktree. Nothing is created, and
 * nothing else is changed, when either guard fires.
 *
 * The parent directory is created before either VCS is asked to create anything: callers name a
 * directory inside a workspace parent (`<checkout>/.workspaces/<name>`) that is not there on a
 * first run, git's `worktree add` creates the missing parents itself but jj's `workspace add` does
 * not — it exits 1 with `Cannot access <dir>: No such file or directory` (measured, jj 0.47.1) —
 * so relying on the VCS would make the same call work on one and fail on the other. It runs after
 * the guards, so a refusal still leaves nothing behind.
 */
export async function workspaceNew(exec: Exec, opts: WorkspaceNewOptions): Promise<WorkspaceInfo> {
  const path = resolve(opts.dir);
  const from = unset(opts.from);
  const state = await detect(exec, opts.cwd);

  await assertCleanSource(exec, state, opts.cwd, from);
  await assertJjOwnsCheckout(exec, state);
  makeParentDirectory(path);

  const name = unset(opts.name) ?? basename(path);
  if (state.vcs === "git") {
    await mutate(exec, {
      vcs: "git",
      root: state.root,
      argv: [...GIT_WORKTREE_ADD_ARGV, path, from ?? GIT_HEAD],
      verb: "workspace.new",
      failure: NOT_CREATED(path),
    });
  } else {
    await mutate(exec, {
      vcs: "jj",
      root: state.root,
      argv: [...JJ_WORKSPACE_ADD_ARGV, name, "-r", from ?? JJ_LAST_COMMIT, path],
      verb: "workspace.new",
      failure: NOT_CREATED(path),
    });
  }

  const notices = [...state.notices];
  const provisioned = await provisionCreated(exec, path, opts.provision, notices);
  return { vcs: state.vcs, path, name, provisioned, notices };
}

/**
 * Create the directory the workspace will live in, one level up.
 *
 * Only the parent: the workspace path itself must not exist, and that rule is the VCS's (and the
 * caller's) to keep. `recursive: true` makes an existing parent a no-op, so a second create under
 * the same parent costs nothing.
 *
 * A failure here is a `VcsError` like every other refusal in this module, not a raw `EACCES`: the
 * tool turns a `VcsError` into a result the model reads, and anything else into a crashed tool with
 * the message discarded. It also cannot be dressed in `NOT_CREATED` — no copy was made, so there is
 * no partial one to go and remove — and it does not promise "nothing was left behind" either:
 * `recursive: true` can create the upper levels and then fail on a lower one, so the honest claim is
 * the one made below, "no workspace was created". The file system's own message is kept verbatim,
 * because it is the part that says why (a permission, a file in the way) — and the remedy for a
 * permission failure is not "create that directory".
 */
function makeParentDirectory(path: string): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
  } catch (error) {
    throw new VcsError(
      `the directory for the workspace at ${path} could not be created ` +
        `(${(error as Error).message}), so no workspace was created`,
      "workspace.new",
    );
  }
}

/**
 * Provision the copy that was just created — and, if that fails, take the copy back down.
 *
 * A failed install leaves something nobody can use: a created workspace whose dependencies are half
 * installed, still registered with its VCS and still on disk. The caller is sent to fix the install
 * (a registry that refused, a lockfile that cannot resolve), and the next `workspace.new` for the
 * same directory would fail on "already exists" for a reason the caller never asked about. So the
 * teardown is attempted before the error is rethrown.
 *
 * The removal is best effort and its own failure is swallowed into the message, never thrown in
 * place of the install's: the install failure is the actionable one, and a caller that got the
 * teardown error instead would have no idea its dependencies were the problem. Nothing is left
 * behind silently either — a copy that survived the teardown is named, because a workspace the
 * caller does not know about is worse than a failed command.
 */
async function provisionCreated(
  exec: Exec,
  path: string,
  requested: boolean | ProvisionOptions | undefined,
  notices: string[],
): Promise<string[]> {
  try {
    return await provision(exec, path, requested, notices);
  } catch (error) {
    const orphan = await removeQuietly(exec, path);
    if (!(error instanceof VcsError)) throw error;
    throw new VcsError(`${error.message}${orphan}`, error.verb, error.code);
  }
}

/**
 * Remove the failed copy, and answer the sentence to append to the error: nothing when it is gone,
 * a named copy when it is not.
 */
async function removeQuietly(exec: Exec, path: string): Promise<string> {
  try {
    await workspaceRm(exec, path);
    return "";
  } catch {
    return `; the workspace at ${path} could not be removed either and was left behind`;
  }
}

/**
 * Remove the workspace at `dir`.
 *
 * Refuses when it holds uncommitted work, then tears it down through the VCS that owns it: git
 * `worktree remove --force` + `worktree prune`, jj `workspace forget` **then** the directory.
 *
 * `discard: true` is the one exception to the dirty guard, and it exists because the guard was
 * refusing the only copy that ever needed discarding: `land discard`'s confirmed path is a human
 * saying "throw this work away", and the work in the copy is exactly what makes it dirty. The
 * confirmation is the authorization — nothing else in this module passes it, and `land` refuses the
 * checkout `main` lives in before it gets here.
 */
export async function workspaceRm(
  exec: Exec,
  dir: string,
  options: { discard?: boolean } = {},
): Promise<void> {
  const path = resolve(dir);
  const { vcs, root } = await detect(exec, path);

  assertIsWorkspaceRoot(path, root);
  if (options.discard !== true) await assertCommitted(exec, path);

  if (vcs === "git") {
    // The main worktree is where both commands run: it survives the removal, and it exists even
    // when the repository's main worktree is bare (this repo's own shape). A workspace that *is*
    // the main worktree is refused by git itself ("is a main working tree"), which is the right
    // answer — removing the developer's checkout is not a teardown.
    const primary = await mainWorktreeOfRepo(exec, root, {
      verb: "workspace.rm",
      question: `the checkout to remove the workspace from`,
      stopped: "no workspace was removed",
    });
    await mutate(exec, {
      vcs: "git",
      root: primary,
      argv: [...GIT_WORKTREE_REMOVE_ARGV, root],
      verb: "workspace.rm",
      failure: `the workspace at ${root} could not be removed, so it was left in place`,
    });
    await mutate(exec, {
      vcs: "git",
      root: primary,
      argv: GIT_WORKTREE_PRUNE_ARGV,
      verb: "workspace.rm",
      // The workspace is already gone at this point, so the removal cannot be retried: what is
      // left is git's own record of it, which a later prune (the manager's teardown runs one)
      // clears. Saying so keeps the caller from believing the removal failed and retrying into
      // "not a working tree".
      failure:
        `the workspace at ${root} was removed, but git's record of it could not be cleared; ` +
        "the stale record is harmless and a later prune clears it",
    });
    return;
  }

  const name = await jjWorkspaceName(exec, root);
  await mutate(exec, {
    vcs: "jj",
    root,
    argv: [...JJ_WORKSPACE_FORGET_ARGV, name],
    verb: "workspace.rm",
    failure: `the workspace ${name} was not forgotten, and ${root} was left in place`,
  });
  // `jj workspace forget` leaves the directory (verified), so teardown is both — and only in this
  // order: removing the directory first would leave the registration behind.
  rmSync(root, { recursive: true, force: true });
}

/**
 * Drop stale workspace registrations — crash recovery, not a teardown.
 *
 * A creation killed at its timeout can leave a registration behind whose directory never finished
 * appearing, and nothing else ever removes it. git keeps that registration in its own
 * administrative directory, and `worktree prune` is its remedy. jj keeps none of that: a stale jj
 * registration is a workspace entry, removed by name with `workspace forget`, so there is nothing
 * for a prune to find — and running a mutating git command inside a jj checkout is exactly what
 * this module never does. So the answer differs per VCS and neither is a guess: on jj the verb
 * returns having asked git nothing, and on git it prunes and reports a refusal as a refusal.
 *
 * It runs where the caller stands rather than from the repository's main worktree (which teardown
 * needs, because the workspace it removes is gone by then): a caller of this verb is running a
 * recovery pass over a checkout that still exists. Callers that treat pruning as best effort
 * swallow the error; the verb itself does not pretend it pruned anything.
 */
export async function prune(exec: Exec, cwd: string = process.cwd()): Promise<void> {
  const state = await detect(exec, cwd);
  if (state.vcs === "jj") return;
  await mutate(exec, {
    vcs: "git",
    root: state.root,
    argv: GIT_WORKTREE_PRUNE_ARGV,
    verb: "prune",
    failure: `git's stale workspace records in ${state.root} were not pruned; retry the prune`,
  });
}

/**
 * Refuse a dirty source unless the caller named the revision to start from.
 *
 * `from` is the answer to the problem the refusal describes (uncommitted work is not copied), so a
 * caller that has already decided what to copy is not second-guessed: the dirty check is skipped
 * entirely, not merely ignored.
 *
 * The remedy is worded per shape, because "commit first" is the wrong advice for one of them. In a
 * jj checkout `@` **is** a commit, so in the `jj edit main` shape `jj diff` reports main's own
 * content as work while nothing would be lost by emptying `@`: the checkout is *on* main, and
 * `jj new` empties `@` without copying anything. That is the one command that caller needed to be
 * told, and it is what "commit first" would get wrong — committing there advances main.
 */
async function assertCleanSource(
  exec: Exec,
  state: VcsState,
  cwd: string,
  from: string | undefined,
): Promise<void> {
  if (from !== undefined) return;
  const dirty = await changed(exec, cwd);
  if (dirty.length === 0) return;
  const onACommit = await workingCopyBookmarks(exec, state);
  throw new VcsError(
    "refusing to create a workspace from a dirty tree: uncommitted work is not copied. " +
      (onACommit.length > 0
        ? `Nothing here is a diff: @ carries the bookmark ${onACommit.join(", ")}, which is jj's state ` +
          "for a checkout that is *on* that commit — `jj new` empties @ without copying anything, and " +
          "vcs.commit records it instead. "
        : "") +
      "Commit first with the vcs commit verb, or pass an explicit revision in from.",
    "workspace.new",
  );
}

/**
 * The bookmark(s) jj's `@` carries, or none — which tells "the checkout is *on* this commit" from
 * "`@` holds this checkout's uncommitted work".
 *
 * jj's own answer, and it has to be: a commit a user is *editing* carries its bookmark (`jj edit
 * main` puts `@` on main, so `@` carries `main`), while a working-copy change carries none. git is
 * no proxy for that question — with `jj edit main`, git's HEAD is `@-`, so `git status` reports
 * main's own diff as uncommitted and a git-based test would withhold the `jj new` remedy in exactly
 * the shape that needs it.
 *
 * Asked only on the refusal path, and best effort on purpose: a read that fails leaves the sentence
 * out rather than turning a correct refusal into a read error.
 */
async function workingCopyBookmarks(exec: Exec, state: VcsState): Promise<string[]> {
  if (state.vcs !== "jj") return [];
  const seen = await exec("jj", JJ_BOOKMARK_AT_ARGV, { cwd: state.root });
  if (seen.code !== 0) return [];
  return seen.stdout.trim().split(/\s+/).filter((name) => name !== "");
}

/**
 * Refuse creation from a checkout that git calls a worktree of another repository, and that this jj
 * store does not own.
 *
 * Two probes agreeing on a root is not by itself evidence that a workspace belongs here: a `.jj`
 * can exist in a directory git sees as a linked worktree of another repository, and then
 * `jj workspace add --colocate` would register the new workspace in one store while creating its
 * git worktree from the other — two repositories over one store, which the plan pins as a trap.
 *
 * The question is asked of jj, in two steps, because the first step alone refuses a shape that must
 * work: a jj **workspace of the same repo** is also a git worktree of the primary, and adding a
 * workspace from another workspace is supported and correct (measured: from `w2`,
 * `jj workspace add --name w3 …` leaves `default`, `w2`, `w3` over one store). `pi-subagents`
 * creates from whatever cwd a session or subagent stands in, so a git-only rule would break nested
 * isolation for every jj user. So:
 *   - the checkout is git's main worktree (`git worktree list`'s main entry) — the ordinary case,
 *     and no second read is spent on it; or
 *   - this root is one of *this* store's workspaces (`jj workspace list`) — a sibling workspace.
 *
 * What is left is a checkout whose `.jj` the store it points at does not list as a workspace: a
 * copied or stale `.jj`, or one left behind by an interrupted `jj workspace add`. jj would refuse
 * or mis-register the result, so this module refuses first, names both paths, and says which shape
 * it found. A probe that did not answer stops creation rather than reading as either answer.
 */
async function assertJjOwnsCheckout(exec: Exec, state: VcsState): Promise<void> {
  if (state.vcs !== "jj") return;
  const main = await mainWorktreeOfRepo(exec, state.root, {
    verb: "workspace.new",
    question: `whether ${state.root} is the primary checkout`,
    stopped: "no workspace was created",
  });
  if (samePath(main, state.root)) return;
  const workspaces = await jjWorkspaces(exec, state.root, {
    verb: "workspace.new",
    stopped: "no workspace was created",
  });
  if (workspaces.some((entry) => samePath(entry.path, state.root))) return;
  throw new VcsError(
    `two repositories over one store: ${state.root} is a linked checkout of ${main}, and this jj ` +
      `store does not list ${state.root} among its workspaces, so creating a workspace here would ` +
      "register it in one store and its checkout in another. " +
      `Run workspace.new from ${main}, or from a workspace this store lists.`,
    "workspace.new",
  );
}

/**
 * git's main worktree for the repository `root` belongs to.
 *
 * It is the one directory that answers two questions this module asks of git: is this checkout the
 * primary one (`workspace.new` on jj), and where can teardown run a command after the worktree it
 * is removing has gone (`workspace.rm`). `status.gitMainWorktree` resolves it, from the common git
 * dir — this repo's own shape is a repository that flags itself `bare` and still keeps a `.git`,
 * which is exactly why the flag cannot be what decides.
 *
 * A directory it cannot name is an error rather than "not primary": a probe that answers nothing
 * has not named the main checkout either, and guessing would decide both questions on no evidence.
 */
async function mainWorktreeOfRepo(
  exec: Exec,
  root: string,
  outcome: { verb: string; question: string; stopped: string },
): Promise<string> {
  try {
    return await gitMainWorktree(exec, root, outcome.verb);
  } catch (error) {
    if (!(error instanceof VcsError)) throw error;
    throw new VcsError(
      `${outcome.question} could not be determined (${error.message}); ${outcome.stopped}`,
      outcome.verb,
    );
  }
}

/**
 * Refuse to tear down a workspace from a path inside it.
 *
 * Teardown acts on the *workspace*, not on the directory the caller happened to name: `jj workspace
 * forget` takes a name and `git worktree remove` takes the root, so a caller passing
 * `<workspace>/pkg` would remove far more than it named — the whole workspace, directory included,
 * uncommitted work and all. Both paths are named so the caller can see what it pointed at and what
 * would have been destroyed.
 */
function assertIsWorkspaceRoot(path: string, root: string): void {
  if (samePath(path, root)) return;
  throw new VcsError(
    `refusing to remove the workspace from ${path}: ${root} is the workspace root, so a teardown ` +
      "named from a subdirectory would remove the whole workspace. Pass the workspace root — " +
      "vcs.status reports it as root — and nothing else.",
    "workspace.rm",
  );
}

/**
 * Refuse to remove a workspace that holds uncommitted work. Both VCSs get the same guard, because
 * `jj workspace forget` alone would not refuse, and the guard has to be the module's either way.
 *
 * The remedy names only the commands that exist: a caller that truly means to lose the work has
 * `land discard`, whose confirmation is the authorization — so telling it to "discard it
 * deliberately" here, as an earlier version did, named nothing it could run.
 */
async function assertCommitted(exec: Exec, where: string): Promise<void> {
  const dirty = await changed(exec, where);
  if (dirty.length === 0) return;
  throw new VcsError(
    `refusing to remove the workspace at ${where}: it holds uncommitted work (${summarise(dirty)}). ` +
      "Commit it with the vcs commit verb before removing the workspace; work you mean to lose goes " +
      "through vcs land with the discard outcome.",
    "workspace.rm",
  );
}

/**
 * The workspaces of the jj store `root` points at, as `jj workspace list` reports them.
 *
 * The one read behind two questions: which name `jj workspace forget` takes (teardown), and whether
 * this checkout is a workspace this store owns at all (creation). Both callers must agree on what
 * the list says, so they read it the same way — and a list that could not be read is an error, never
 * an empty list.
 */
async function jjWorkspaces(
  exec: Exec,
  root: string,
  outcome: { verb: string; stopped: string },
): Promise<Listed[]> {
  const result = await readOrFail(exec, "jj", root, JJ_WORKSPACE_LIST_ARGV, {
    verb: outcome.verb,
    consequence: `the workspaces of the jj store at ${root} could not be read`,
    stopped: outcome.stopped,
  });
  return parseJjWorkspaceList(result.stdout);
}

/**
 * The name of the jj workspace rooted at `root` — the name `jj workspace forget` takes.
 *
 * A list that does not contain this root is an error rather than a guess: forgetting the wrong
 * workspace destroys someone else's work. Both sides are `resolve`d because the caller's directory
 * and jj's spelling of it may carry a trailing separator or a `.` segment.
 */
async function jjWorkspaceName(exec: Exec, root: string): Promise<string> {
  const listed = await jjWorkspaces(exec, root, {
    verb: "workspace.rm",
    stopped: "no workspace was removed",
  });
  const entry = listed.find((each) => samePath(each.path, root));
  if (entry !== undefined && entry.name !== undefined && entry.name !== "") return entry.name;
  const seen = listed.map((each) =>
    each.name === undefined ? each.path : `${each.name} (${each.path})`,
  );
  throw new VcsError(
    `jj workspace list did not list a workspace rooted at ${root}` +
      `${seen.length === 0 ? " (it listed none)" : ` (it listed ${seen.join(", ")})`}; ` +
      "workspace.rm stopped rather than forget a workspace it could not identify",
    "workspace.rm",
  );
}

/**
 * The reported install lines whose command `provision.ts` pins to the committed resolution — the
 * ones it invokes with `npm ci`, `--frozen-lockfile` or `--immutable`.
 *
 * Matched by label because that is all the result carries: the reported line is the command's first
 * two words (`pnpm install in pkg`), so the flag is not visible here. `uv sync` is deliberately
 * absent — it is not a frozen install, it can re-lock — so a result containing one makes no claim
 * about lockfiles. If `provision.ts` ever grows a frozen installer, its label belongs here too.
 */
const FROZEN_INSTALLS = ["npm ci", "pnpm install", "yarn install", "bun install"];

/** Whether every install that ran was a frozen one, so "no lockfile was updated" is true. */
function allFrozen(provisioned: string[]): boolean {
  return provisioned.every((line) =>
    FROZEN_INSTALLS.some((label) => line.startsWith(`${label} in `)),
  );
}

/**
 * Install the new copy's dependencies, and say what happened in `notices`.
 *
 * `provisionWorkspace` returns `[]` for a copy with no known lockfile — a complete answer rather
 * than a failure — and an empty array is silent, so the "created with no installs and says so"
 * half of Review Focus 5 is this function's job. A skip the caller asked for is not news and gets
 * no notice: `provision: false` is already in the call, and a notice for it would put noise in
 * every result of a caller that always passes it.
 */
async function provision(
  exec: Exec,
  path: string,
  requested: boolean | ProvisionOptions | undefined,
  notices: string[],
): Promise<string[]> {
  if (requested === false) return [];
  const provisioned = await provisionWorkspace(exec, path, typeof requested === "object" ? requested : {});
  notices.push(
    provisioned.length === 0
      ? `no known lockfile in ${path}, so the workspace was provisioned with nothing`
      : allFrozen(provisioned)
        ? "provisioned from the copy's lockfiles with frozen installs (no lockfile was updated): " +
          provisioned.join(", ")
        : `provisioned from the copy's lockfiles: ${provisioned.join(", ")}`,
  );
  return provisioned;
}

/**
 * Whether two spellings name the same directory.
 *
 * `resolve` alone is not enough: the path a caller typed may run through a symlinked prefix — on
 * macOS `os.tmpdir()` gives `/var/…` while git and jj report `/private/var/…` — so a workspace would
 * compare unequal to itself and a teardown of its own root would be refused as "a path inside it"
 * (measured). Both sides are realpath'd, and left resolved-only when the directory does not exist,
 * which is the only case where the question is about a path that is about to be created.
 *
 * Exported for `land`, which asks the same question of `status`'s `root` and `base` before any
 * teardown — whether the checkout it was handed is the one `main` lives in.
 */
export function samePath(a: string, b: string): boolean {
  return realpathOr(a) === realpathOr(b);
}

function realpathOr(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync(absolute);
  } catch {
    return absolute;
  }
}

/**
 * A few changed paths for an error message, with the total when there are more. The refusal names
 * work the caller can act on — which files — without printing a hundred-line list.
 */
function summarise(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length <= 3 ? shown : `${shown} and ${paths.length - 3} more`;
}
