/**
 * worktree.ts — the agent-isolation seam, and the only place pi-subagents talks to a VCS.
 *
 * An isolated agent works in a temporary copy of the caller's checkout: the copy is created
 * before the run, and torn down after it. This file does not know how any of that is done — every
 * operation goes through `pi-vcs`, which picks the VCS the checkout actually has. So a developer in
 * a jj checkout gets a jj workspace and a developer in a git checkout gets a detached copy, with no
 * configuration and no second code path here to keep aligned. Nothing in this file may
 * spell a VCS command: a local `git` or `jj` invocation would be exactly the second path this
 * arrangement exists to avoid.
 *
 * Three properties the seam promises, each of which was once missing:
 *
 *   - **A copy starts from a commit.** pi-vcs refuses to create one from a checkout holding
 *     uncommitted work, and that refusal reaches the caller intact. The previous implementation
 *     answered `undefined` on every failure, so a repository with uncommitted work — or none at
 *     all — produced either a silently degraded run in the main checkout or an error that named
 *     none of the reasons. The error now names what to do (`commit` first, or pass a revision).
 *   - **Teardown commits before it removes.** A copy holding work is committed through the module
 *     and named by its workspace, so the work outlives the directory; an unchanged copy is removed
 *     without a commit. The order is the safety property, and a failure in either step surfaces
 *     rather than being swallowed — a swallowed failure used to remove the copy and report "no
 *     changes", which loses the agent's work while telling the caller there was none.
 *   - **Teardown is idempotent.** Cleanup runs from more than one place (the settle path and
 *     dispose), so a copy that is already gone answers "no changes" instead of failing.
 *
 * `pi.exec` is adapted to pi-vcs's `Exec` once, per call, rather than blocking the event loop: a
 * copy can take seconds, and a session that spawns several isolated agents at once would otherwise
 * serialize them all.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { changed, commit, detect, head, nameTip, piExec, prune, workspaceNew, workspaceRm } from "pi-vcs";

export interface WorktreeInfo {
  /** Absolute path to the copy's directory (the copied checkout's root). */
  path: string;
  /**
   * The name the copy has in its VCS — jj's workspace name, and the bookmark teardown points at
   * the work. This replaces the branch name the seam used to invent: on a jj checkout there is no
   * branch, and on git the name is still what identifies the work afterwards.
   */
  workspace: string;
  /** The commit the copy was created from. */
  baseSha: string;
  /**
   * Where the agent should work *inside* the copy: the equivalent of the cwd the copy was created
   * from. Equals `path` when that cwd was the checkout root; points at the copied subdirectory
   * when it was deeper (e.g. a monorepo package), so the requested scoping survives isolation.
   */
  workPath: string;
}

/**
 * Project-wide switch for worktree isolation (`worktreeIsolation` in
 * subagents.json). Default `true` — unchanged behaviour.
 *
 * The `"off"` isolation value gives a model a legal way to decline an isolated copy,
 * but it still depends on the model choosing it. This is the deterministic half
 * of the same fix: on a large repo where every copy costs real time and disk (#184), turning it
 * off means no caller can create one, whatever it passes.
 */
let worktreeIsolationEnabled = true;

export function setWorktreeIsolationEnabled(enabled: boolean): void {
  worktreeIsolationEnabled = enabled;
}

export function isWorktreeIsolationEnabled(): boolean {
  return worktreeIsolationEnabled;
}

export interface WorktreeCleanupResult {
  /** Whether the copy held work. */
  hasChanges: boolean;
  /**
   * The name the work exists under, when there was any — `path` is gone by then. The requested
   * name, unless the VCS had to move it (a taken git branch name gets a suffix).
   */
  workspace?: string;
  /** The copy's path, when it held work. The directory itself does not survive. */
  path?: string;
}

/**
 * Create an isolated copy for an agent, and describe it.
 *
 * The path is built here rather than by the VCS: a unique directory under `tmpdir()` keeps the copy
 * off the developer's disk layout, and the agent id in the name is what makes a stray copy
 * attributable to the run that made it.
 *
 * It never resolves `undefined`: "not a checkout", "no commits yet" and "the source is dirty" are
 * three different things with three different remedies, and pi-vcs names each one in a thrown
 * `VcsError`. A caller that cannot proceed rethrows that error — its message is the remedy, which
 * is why flattening it into a bare `undefined` (as this seam once did) would be a regression.
 */
export async function createWorktree(
  pi: ExtensionAPI,
  cwd: string,
  agentId: string,
): Promise<WorktreeInfo> {
  const exec = piExec(pi);

  // Where the caller stands inside its checkout ("" at the root): the agent must work at the same
  // subdirectory inside the copy, or a monorepo-package cwd would silently widen to the whole
  // checkout. Both sides are realpath'd — the VCS reports resolved paths while a cwd may arrive
  // through a symlink (macOS /tmp).
  // `detect`, not `status`: the one thing needed here is where the checkout root is, and detection
  // is the read that answers it without also paying for a base resolution and a dirty scan that
  // the module is about to run anyway.
  const { root } = await detect(exec, cwd);
  const subdir = relative(realpathSync(root), realpathSync(cwd));

  const suffix = randomUUID().slice(0, 8);
  const worktreePath = join(tmpdir(), `pi-agent-${agentId}-${suffix}`);
  const workspace = await workspaceNew(exec, {
    cwd,
    dir: worktreePath,
    name: `pi-agent-${agentId}`,
  });

  // Read in the copy rather than in the source: both VCSs answer for the workspace they just made,
  // and teardown compares later tips against exactly this commit.
  const baseSha = (await head(exec, worktreePath)).id;

  return {
    path: worktreePath,
    workspace: workspace.name,
    baseSha,
    workPath: subdir ? join(worktreePath, subdir) : worktreePath,
  };
}

/**
 * Clean up a copy after the agent is done.
 *
 * - Untouched copy: removed, `{ hasChanges: false }`.
 * - Copy holding work: committed through the module (the message carries the agent's
 *   description, truncated) under the copy's workspace name, then removed,
 *   `{ hasChanges: true, workspace, path }` — `workspace` being the name that actually exists,
 *   which the module may have had to suffix.
 * - Copy whose tip already moved but which is otherwise clean: the agent committed its own work, so
 *   there is nothing left to record — asking the module to commit a clean checkout fails on one VCS
 *   and records an empty commit on the other — but the commit still has to be **named** before the
 *   copy goes, because the removal takes the copy's HEAD and reflog with it. Without a name that
 *   work is unreachable and eventually collected, while the result would name a ref that never
 *   existed. So the tip is named through the module and that name is what the result carries.
 *
 * The second parameter is the checkout the copy was made from, kept for the call sites and
 * deliberately unused (hence `_cwd`): teardown acts on the copy, and the module resolves the
 * repository from it. A future teardown that has to reach the source checkout takes it from here
 * rather than re-deriving it.
 */
export async function cleanupWorktree(
  pi: ExtensionAPI,
  _cwd: string,
  worktree: WorktreeInfo,
  agentDescription: string,
): Promise<WorktreeCleanupResult> {
  if (!existsSync(worktree.path)) {
    // Idempotent by design: cleanup runs from the settle path and from dispose.
    return { hasChanges: false };
  }

  const exec = piExec(pi);
  const dirty = await changed(exec, worktree.path);
  // The name that exists afterwards. It is the requested one unless the module had to move it: a
  // git branch whose name was already taken gets a suffix, and a caller told the wrong name would
  // merge nothing.
  let workspace = worktree.workspace;

  if (dirty.length > 0) {
    // Truncated for the commit message; the description is model-written prose, so no shell
    // sanitization is needed — pi-vcs passes argv, never a command line.
    const made = await commit(exec, {
      where: worktree.path,
      message: `pi-agent: ${agentDescription.slice(0, 200)}`,
      bookmark: worktree.workspace,
    });
    workspace = made.ref ?? workspace;
  } else if ((await head(exec, worktree.path)).id === worktree.baseSha) {
    await workspaceRm(exec, worktree.path);
    return { hasChanges: false };
  } else {
    // The copy is clean but its tip moved: the agent committed in its own copy, which is a thing the
    // task steps tell implementers to do. Nothing is left to record, but the commit needs a name
    // before the copy is removed — the removal takes the checkout's HEAD and reflog with it, so an
    // unnamed commit would be unreachable and the result would name a ref that does not exist.
    workspace = await nameTip(exec, worktree.path, worktree.workspace);
  }

  await workspaceRm(exec, worktree.path);
  return { hasChanges: true, workspace, path: worktree.path };
}

/**
 * Prune any orphaned workspace registrations (crash recovery).
 *
 * Best effort on purpose: this runs wherever a session happened to be, including directories that
 * are not checkouts at all, and a recovery pass must never take a session down. The module's verb
 * reports a refusal; this caller deliberately does not.
 */
export async function pruneWorktrees(pi: ExtensionAPI, cwd: string): Promise<void> {
  try {
    await prune(piExec(pi), cwd);
  } catch {
    /* ignore — a stale registration is not worth failing a session over */
  }
}
