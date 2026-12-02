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
 * The second guard is jj's alone: `jj workspace add` from a **linked git worktree** would build a
 * second repository over one store, so it never happens. On jj the module asks git which worktree
 * is primary (`git worktree list --porcelain`, first entry); if that is not the checkout being
 * used, the error names the primary and the caller runs there. On git, creating a worktree from a
 * linked worktree is ordinary and correct — one repository, one store — so no probe is spent.
 * A probe that never answered is not a "no": it stops creation rather than reading as "primary".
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
 * Every git invocation here carries `--no-optional-locks` (see `gitRead`). The mutation invariant
 * holds: every mutating git command is gated on `vcs === "git"`, so in a jj checkout git is read
 * only, and jj does all the mutating.
 *
 * Provisioning is the last step and is not VCS work: the copy's dependencies are installed from the
 * lockfiles it already holds (see `provision.ts`). It runs unless the caller passes
 * `provision: false`. Two things the result has to say out loud are said in `notices` rather than
 * left to be inferred from an empty array: a copy with **no known lockfile** was "created with no
 * installs and says so" (Review Focus 5), and the reported install lines (`provisioned`) are the
 * short form of each command — `pnpm install in pkg`, without `--frozen-lockfile` — so the summary
 * says the installs were frozen and no lockfile was rewritten.
 *
 * A failed command is reported with the command line, its exit code, its own first line of stderr
 * and what it therefore could not do. `read.ts`'s rule is deliberately not reused for the mutating
 * commands: its no-answer message promises "nothing was changed", which a read can promise and a
 * mutation cannot — a `worktree add` killed at its timeout can leave a partial copy behind.
 */
import { rmSync } from "node:fs";
import { basename, resolve } from "node:path";
import { changed } from "./changed.ts";
import { detect, reason, type Vcs, type VcsState } from "./detect.ts";
import { VcsError } from "./errors.ts";
import { gitRead, type Exec } from "./exec.ts";
import { provisionWorkspace } from "./provision.ts";
import { readOrFail } from "./read.ts";
import {
  JJ_WORKSPACE_LIST_ARGV,
  mainWorktreeOf,
  parseGitWorktreeList,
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
  /** `false` skips the lockfile provisioning a fresh copy normally gets. */
  provision?: boolean;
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
const GIT_WORKTREE_LIST_ARGV = ["worktree", "list", "--porcelain"];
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
 */
export async function workspaceNew(exec: Exec, opts: WorkspaceNewOptions): Promise<WorkspaceInfo> {
  const path = resolve(opts.dir);
  const from = unset(opts.from);
  const state = await detect(exec, opts.cwd);

  await assertCleanSource(exec, opts.cwd, from);
  await assertJjPrimary(exec, state);

  const name = unset(opts.name) ?? basename(path);
  if (state.vcs === "git") {
    await mutate(exec, "git", state.root, [...GIT_WORKTREE_ADD_ARGV, path, from ?? GIT_HEAD], {
      verb: "workspace.new",
      failure: NOT_CREATED(path),
    });
  } else {
    await mutate(
      exec,
      "jj",
      state.root,
      [...JJ_WORKSPACE_ADD_ARGV, name, "-r", from ?? JJ_LAST_COMMIT, path],
      { verb: "workspace.new", failure: NOT_CREATED(path) },
    );
  }

  const notices = [...state.notices];
  const provisioned = await provision(exec, path, opts.provision, notices);
  return { vcs: state.vcs, path, name, provisioned, notices };
}

/**
 * Remove the workspace at `dir`.
 *
 * Refuses when it holds uncommitted work, then tears it down through the VCS that owns it: git
 * `worktree remove --force` + `worktree prune`, jj `workspace forget` **then** the directory.
 */
export async function workspaceRm(exec: Exec, dir: string): Promise<void> {
  const path = resolve(dir);
  const { vcs, root } = await detect(exec, path);

  await assertCommitted(exec, path);

  if (vcs === "git") {
    // The main worktree is where both commands run: it survives the removal, and it exists even
    // when the repository's main worktree is bare (this repo's own shape). A workspace that *is*
    // the main worktree is refused by git itself ("is a main working tree"), which is the right
    // answer — removing the developer's checkout is not a teardown.
    const primary = await mainWorktreeOfRepo(exec, root, {
      verb: "workspace.rm",
      question: `the checkout to remove the worktree from`,
      stopped: "no workspace was removed",
    });
    await mutate(exec, "git", primary, [...GIT_WORKTREE_REMOVE_ARGV, root], {
      verb: "workspace.rm",
      failure: `the worktree at ${root} could not be removed, so it was left in place`,
    });
    await mutate(exec, "git", primary, GIT_WORKTREE_PRUNE_ARGV, {
      verb: "workspace.rm",
      // The worktree is already gone at this point; saying so keeps the caller from believing the
      // removal failed and retrying into "not a working tree".
      failure:
        `the worktree at ${root} was removed, but git's metadata for it could not be pruned; ` +
        "retry git worktree prune",
    });
    return;
  }

  const name = await jjWorkspaceName(exec, root);
  await mutate(exec, "jj", root, [...JJ_WORKSPACE_FORGET_ARGV, name], {
    verb: "workspace.rm",
    failure: `the workspace ${name} was not forgotten, and ${root} was left in place`,
  });
  // `jj workspace forget` leaves the directory (verified), so teardown is both — and only in this
  // order: removing the directory first would leave the registration behind.
  rmSync(root, { recursive: true, force: true });
}

/**
 * Refuse a dirty source unless the caller named the revision to start from.
 *
 * `from` is the answer to the problem the refusal describes (uncommitted work is not copied), so a
 * caller that has already decided what to copy is not second-guessed: the dirty check is skipped
 * entirely, not merely ignored.
 */
async function assertCleanSource(
  exec: Exec,
  cwd: string,
  from: string | undefined,
): Promise<void> {
  if (from !== undefined) return;
  const dirty = await changed(exec, cwd);
  if (dirty.length === 0) return;
  throw new VcsError(
    "refusing to create a workspace from a dirty tree: uncommitted work is not copied. " +
      "Commit first with the vcs commit verb, or pass an explicit revision in from.",
    "workspace.new",
  );
}

/**
 * Refuse to create a jj workspace from a linked git worktree.
 *
 * git is the one that knows: `git worktree list --porcelain` puts the main worktree first (and
 * flags it `bare` when there is no work tree). A jj checkout whose root is not that entry is a git
 * worktree of somewhere else, and `jj workspace add --colocate` there would register the new
 * workspace against a jj store that is not the one the git store belongs to — two repositories over
 * one store. The error names the primary, because that is where the caller has to run instead.
 *
 * A jj checkout that is not the primary *workspace* is refused by the same rule, and that is the
 * intended behaviour: the plan says jj workspaces are created only from the primary checkout. A
 * probe that did not answer stops creation here rather than reading as "primary".
 */
async function assertJjPrimary(exec: Exec, state: VcsState): Promise<void> {
  if (state.vcs !== "jj") return;
  const main = await mainWorktreeOfRepo(exec, state.root, {
    verb: "workspace.new",
    question: `whether ${state.root} is the primary checkout`,
    stopped: "no workspace was created",
  });
  if (resolve(main) === resolve(state.root)) return;
  throw new VcsError(
    "create jj workspaces only from the primary checkout: a linked git worktree shares the store. " +
      `${state.root} is a git worktree of ${main} — run workspace.new from ${main} instead.`,
    "workspace.new",
  );
}

/**
 * git's main worktree for the repository `root` belongs to.
 *
 * It is the one directory that answers two questions this module asks of git: is this checkout the
 * primary one (`workspace.new` on jj), and where can teardown run a command after the worktree it
 * is removing has gone (`workspace.rm`). git lists it first, and flags it `bare` when the
 * repository's main worktree has no work tree — this repo's own shape, where a bare repository
 * still accepts `worktree remove` and `worktree prune`.
 *
 * An empty list is an error rather than "not primary": an answered probe that names no worktree has
 * not named the main one either, and guessing would decide both questions on no evidence.
 */
async function mainWorktreeOfRepo(
  exec: Exec,
  root: string,
  outcome: { verb: string; question: string; stopped: string },
): Promise<string> {
  const result = await readOrFail(exec, "git", root, GIT_WORKTREE_LIST_ARGV, {
    verb: outcome.verb,
    consequence: `${outcome.question} could not be read (git worktree list in ${root})`,
    stopped: outcome.stopped,
  });
  const main = mainWorktreeOf(parseGitWorktreeList(result.stdout));
  if (main !== undefined) return main;
  throw new VcsError(
    `git worktree list listed no worktree in ${root}, so ${outcome.question} could not be ` +
      `determined; ${outcome.stopped}`,
    outcome.verb,
  );
}

/**
 * Refuse to remove a workspace that holds uncommitted work. Both VCSs get the same guard, because
 * `jj workspace forget` alone would not refuse, and the guard has to be the module's either way.
 */
async function assertCommitted(exec: Exec, where: string): Promise<void> {
  const dirty = await changed(exec, where);
  if (dirty.length === 0) return;
  throw new VcsError(
    `refusing to remove the workspace at ${where}: it holds uncommitted work (${summarise(dirty)}). ` +
      "Commit it with the vcs commit verb, or discard it deliberately, and then remove the workspace.",
    "workspace.rm",
  );
}

/**
 * The name of the jj workspace rooted at `root` — the name `jj workspace forget` takes.
 *
 * A list that does not contain this root is an error rather than a guess: forgetting the wrong
 * workspace destroys someone else's work. Both sides are `resolve`d because the caller's directory
 * and jj's spelling of it may carry a trailing separator or a `.` segment.
 */
async function jjWorkspaceName(exec: Exec, root: string): Promise<string> {
  const result = await readOrFail(exec, "jj", root, JJ_WORKSPACE_LIST_ARGV, {
    verb: "workspace.rm",
    consequence: `the jj workspace name for ${root} could not be read`,
    stopped: "no workspace was removed",
  });
  const listed = parseJjWorkspaceList(result.stdout);
  const entry = listed.find((each) => resolve(each.path) === resolve(root));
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
  requested: boolean | undefined,
  notices: string[],
): Promise<string[]> {
  if (requested === false) return [];
  const provisioned = await provisionWorkspace(exec, path);
  notices.push(
    provisioned.length === 0
      ? `no known lockfile in ${path}, so the workspace was provisioned with nothing`
      : "provisioned from the copy's lockfiles with frozen installs (no lockfile was updated): " +
          provisioned.join(", "),
  );
  return provisioned;
}

/**
 * Run one mutating VCS command, or throw a `VcsError` naming it.
 *
 * git goes through `gitRead` so every git invocation in the package is spelled in one place (the
 * `--no-optional-locks` flag included); jj is run as-is. The failure message carries the exit code,
 * the command's own first line of stderr, and the caller's sentence about what was therefore not
 * done — including, for a creation, that a partial copy may need removing.
 */
async function mutate(
  exec: Exec,
  vcs: Vcs,
  cwd: string,
  argv: string[],
  outcome: { verb: string; failure: string },
): Promise<void> {
  const result = vcs === "git" ? await gitRead(exec, cwd, argv) : await exec("jj", argv, { cwd });
  if (result.code === 0) return;
  const commandArgv = vcs === "git" ? ["--no-optional-locks", ...argv] : argv;
  throw new VcsError(
    `${[vcs, ...commandArgv].join(" ")} exited ${result.code}${reason(result)} in ${cwd}; ` +
      outcome.failure,
    outcome.verb,
  );
}

/** An optional string the caller left out; "" and blank are how a model says "not set". */
function unset(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? undefined : trimmed;
}

/**
 * A few changed paths for an error message, with the total when there are more. The refusal names
 * work the caller can act on — which files — without printing a hundred-line list.
 */
function summarise(paths: string[]): string {
  const shown = paths.slice(0, 3).join(", ");
  return paths.length <= 3 ? shown : `${shown} and ${paths.length - 3} more`;
}
