/**
 * workspace.ts — jj workspace isolation for agents.
 *
 * Creates a temporary jj workspace so the agent works on an isolated copy of the
 * repo, rooted at the caller's `@-`. On completion: if the agent changed
 * nothing, the workspace is forgotten and deleted; if it did, a bookmark is
 * placed on the root of its change stack and returned in the result.
 *
 * Every jj call goes through `pi.exec` (async) rather than `execFileSync`: a
 * workspace copy can take seconds, and a session that spawns several isolated
 * agents at once would otherwise serialize them all on the TUI's event loop.
 *
 * Copying with `jj workspace add` replaces the old git-side mechanism for two
 * reasons that are not cosmetic:
 * `jj workspace forget` discards edits the agent never snapshotted (hence the
 * mandatory `status` first), and the work predicate has to span the whole change
 * chain, because a child that runs `jj commit` leaves `@` empty and its work in
 * `@-` — an `@`-only check would report "nothing to keep" and destroy it.
 */
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export interface WorkspaceInfo {
  /** Absolute path of the temporary workspace's directory. */
  path: string;
  /** jj workspace name: `pi-agent-<agentId>-<8 hex chars>`. */
  name: string;
  /** Bookmark to place on the agent's work: `pi-agent-<agentId>`. */
  bookmark: string;
  /** Change id of the caller's `@-` — what the copy was created from. */
  baseChange: string;
  /**
   * Where the agent should work inside the copy: the equivalent of the cwd the
   * workspace was created from. Equals `path` when that cwd was the repo root;
   * points at the copied subdirectory when it was deeper (e.g. a monorepo
   * package), so the requested scoping survives isolation.
   */
  workPath: string;
}

/**
 * Project-wide switch for workspace isolation (`workspaceIsolation` in
 * subagents.json). Default `true` — unchanged behaviour.
 *
 * The `"off"` isolation value gives a model a legal way to decline a workspace,
 * but it still depends on the model choosing it. This is the deterministic half
 * of the same fix: on a large repo where every workspace copy costs real time
 * and disk (#184), turning it off means no caller can create one, whatever it
 * passes.
 */
let workspaceIsolationEnabled = true;

export function setWorkspaceIsolationEnabled(enabled: boolean): void {
  workspaceIsolationEnabled = enabled;
}

export function isWorkspaceIsolationEnabled(): boolean {
  return workspaceIsolationEnabled;
}

export interface WorkspaceCleanupResult {
  /**
   * Whether the agent left work behind. Also `true` when teardown failed before it
   * could name that work: the caller must look rather than assume nothing happened.
   */
  hasChanges: boolean;
  /**
   * Bookmark carrying that work. Absent only on the failed-teardown path, where the
   * workspace directory is kept and `path` points at it.
   */
  bookmark?: string;
  /** The agent's changes, oldest first. */
  changeIds?: string[];
  /**
   * Workspace path, if there were changes. Two different things live here, told
   * apart by `bookmark`: with one, the directory has just been deleted and this is
   * only where the work was; without one, that directory is a retained copy and
   * this is where the agent's work still is.
   */
  path?: string;
}

/**
 * Run jj and return its trimmed stdout, throwing on failure so callers keep the
 * try/catch control flow `execFileSync` gave them.
 *
 * `pi.exec` never rejects — it reports failure in the result — and a command
 * killed by its timeout comes back as `killed` with an exit code of 0, so both
 * have to be checked to reproduce `execFileSync`'s "throws on anything but a
 * clean exit".
 */
async function jj(pi: ExtensionAPI, cwd: string, args: string[], timeout: number): Promise<string> {
  const result = await pi.exec("jj", args, { cwd, timeout });
  if (result.killed || result.code !== 0) {
    throw new Error(result.stderr.trim() || `jj ${args.join(" ")} failed (exit ${result.code})`);
  }
  return result.stdout.trim();
}

/** A post-start hook builds things; a copy of the ignored files is only I/O. */
const DJO_HOOK_TIMEOUT_MS = 120_000;
const DJO_COPY_TIMEOUT_MS = 15_000;

/**
 * Whether `djo` is installed, asked once per process.
 *
 * `djo` is the human's tool — it is NOT a dependency of this package — so the
 * usual answer is "no" and the caller must hear nothing about it. Asking once
 * keeps a host without djo from spawning a failing process probe for every
 * workspace it creates.
 * Both answers are cached for the life of the process, deliberately: a `djo`
 * installed mid-session stays invisible until the process restarts, and the
 * 5-second probe can also lose a cold-start race against a `djo` that is still
 * coming up. Neither is worth a second probe: re-asking per workspace would spawn
 * a child process on every isolated spawn, on every host, to serve a tool that is
 * normally absent. The fix for a mid-session install is a restart.
 */
let djoVersion: boolean | undefined;

/**
 * The name of the jj workspace `cwd` belongs to, or `null` when it cannot be told.
 *
 * Asked so the answer does not depend on how this jj release prints a list. `jj
 * workspace list` adorns the caller's own line with a ` (current)` marker — but
 * only from 0.47 on: 0.46 prints none, and a marker-keyed reader answers `null`
 * for every caller there, which skips the copy silently for every spawn. The
 * template form is the version-stable one `pruneWorkspaces` already uses: it
 * prints `<name>\t<root>` per line, markerless, and `jj workspace root` names the
 * caller's root — so the caller is the line whose root is that root. Paths, not a
 * marker, and never "the first line": the caller is `default` only in a repo
 * nobody has branched a workspace from.
 *
 * jj still prints a name that needs it as a quoted string (`"my feature"`), in
 * this form too, so a quoted field is unquoted before use: the quoted spelling
 * names no workspace, and every spawn in such a repo would warn about a copy that
 * could not run. An unquote that fails answers `null`, for the same reason: the
 * printed text names no workspace either.
 */
async function currentWorkspaceName(pi: ExtensionAPI, cwd: string): Promise<string | null> {
  let listing: string;
  let ownRoot: string;
  try {
    listing = await jj(pi, cwd, ["workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\n"'], 5000);
    ownRoot = await jj(pi, cwd, ["workspace", "root"], 5000);
  } catch {
    return null; // unreadable: the hook needs no source, so carry on without one
  }
  const caller = resolvePath(ownRoot);
  for (const line of listing.split("\n")) {
    const [printed, lineRoot] = line.split("\t");
    // A quoted name keeps its tabs escaped, so a line splits on its separator
    // alone; one with fewer than two fields names no workspace.
    if (!printed || !lineRoot) continue;
    if (resolvePath(lineRoot) !== caller) continue;
    return unquoteName(printed);
  }
  return null;
}

/**
 * A path as jj printed it, with symlinks resolved; the string itself when it
 * cannot be resolved — a root whose directory is already gone still lists, and
 * comparing it unresolved is what keeps that answer honest.
 */
function resolvePath(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * A workspace name as jj printed it, or `null` when it printed something else.
 *
 * A quoting style this parse does not know is not a name: handed to `djo
 * copy-ignored --from` it fails on every spawn in such a repo and warns about
 * it. No name copies nothing and warns about nothing, while the hook — which
 * needs no source — still runs.
 */
function unquoteName(printed: string): string | null {
  if (!printed.startsWith('"')) return printed;
  try {
    // jj escapes quotes and backslashes the way JSON does.
    return JSON.parse(printed) as string;
  } catch {
    return null;
  }
}

/**
 * One `djo` call, at most one warning.
 *
 * A hook or copy that failed leaves the copy exactly as bare as `jj workspace
 * add` made it — the workspace the agent got before any of this existed — so it
 * is worth saying once and never worth failing the spawn over.
 */
async function runDjo(pi: ExtensionAPI, cwd: string, args: string[], timeout: number): Promise<void> {
  let failure: string;
  try {
    const result = await pi.exec("djo", args, { cwd, timeout });
    if (!result.killed && result.code === 0) return;
    failure = result.killed ? `timed out after ${timeout}ms` : `exit ${result.code}`;
    const firstLine = result.stderr.trim().split("\n")[0].trim();
    if (firstLine) failure += `: ${firstLine}`;
  } catch (err) {
    failure = err instanceof Error ? err.message : String(err);
  }
  console.warn(`[pi-subagents] djo ${args.join(" ")} failed (${failure}); the agent's workspace is unprepared`);
}

/**
 * Run the destination repo's own preparation, when it has one.
 *
 * `jj workspace add` copies tracked files and nothing else, so an isolated agent
 * asked to run `npm test` starts without a dependency tree. This repo's
 * `post-start` hook is what builds one, and `copy-ignored` is what brings the
 * ignored files over from the workspace the copy was made from.
 *
 * Silent and inert without `djo`: no output, no warning, and the caller gets the
 * same unprepared copy it always got. Even the source workspace's name is not
 * looked up then — that probe is a jj child process, and nothing would use it.
 *
 * Takes the CALLER's cwd, not the workspace path, because the name it copies
 * ignored files FROM is the workspace the caller is in.
 */
async function prepareWorkspace(pi: ExtensionAPI, path: string, cwd: string): Promise<void> {
  if (djoVersion === undefined) {
    try {
      const probe = await pi.exec("djo", ["--version"], { cwd: path, timeout: 5000 });
      djoVersion = !probe.killed && probe.code === 0;
    } catch {
      djoVersion = false;
    }
  }
  if (!djoVersion) return;

  // Only now, with a working `djo` in hand: this is a `jj workspace list` child
  // process, and without djo nothing will ever read the name.
  const sourceName = await currentWorkspaceName(pi, cwd);

  // In the new workspace, never the caller's: the hook prepares the copy the
  // agent will use, and a source-directory run would prepare the wrong tree.
  await runDjo(pi, path, ["hook", "post-start"], DJO_HOOK_TIMEOUT_MS);
  if (sourceName !== null) {
    await runDjo(pi, path, ["copy-ignored", "--from", sourceName], DJO_COPY_TIMEOUT_MS);
  }
}

/**
 * Create a temporary jj workspace for an agent.
 * Returns the workspace, or undefined if not in a repo (or if it cannot be made).
 */
export async function createWorkspace(
  pi: ExtensionAPI,
  cwd: string,
  agentId: string,
): Promise<WorkspaceInfo | undefined> {
  let baseChange: string;
  let subdir: string;
  try {
    // Any of these failing means "no repo here" for the caller's purposes: the
    // root probe, and a `@-` to root the copy at (a repo with a single change
    // has no parent, which is the same answer).
    const root = await jj(pi, cwd, ["workspace", "root", "--ignore-working-copy"], 5000);
    baseChange = await jj(pi, cwd, ["log", "-r", "@-", "--no-graph", "-T", "change_id"], 5000);
    // Where cwd sits inside the repo ("" at the root): the agent must work at
    // the same subdirectory inside the copy, or a monorepo-package cwd would
    // silently widen to the whole repo. realpath both sides — jj emits resolved
    // paths while cwd may arrive through a symlink (macOS /tmp).
    subdir = relative(realpathSync(root), realpathSync(cwd));
  } catch {
    return undefined;
  }

  const bookmark = `pi-agent-${agentId}`;
  const name = `${bookmark}-${randomUUID().slice(0, 8)}`;
  const path = join(tmpdir(), name);

  try {
    // Rooted at @-, never at the working copy: the caller's uncommitted edit
    // must not leak into an isolated agent's copy.
    await jj(pi, cwd, ["workspace", "add", path, "--name", name, "-r", "@-"], 30000);
  } catch {
    // A failed `add` can still have registered the workspace and created its
    // directory — a timeout kills jj, not what it already wrote — and nothing
    // else ever names this workspace, so the registration would outlive the
    // session that could not use it. Best effort, then return undefined (the
    // agent runs in its normal cwd).
    try {
      await jj(pi, cwd, ["workspace", "forget", name], 10000);
    } catch {
      /* ignore — nothing was registered, or the repo is already gone */
    }
    rmSync(path, { recursive: true, force: true });
    return undefined;
  }

  // The repo's own preparation is ADVISORY, and it runs outside the try above by
  // construction: that catch forgets the workspace, so a throw here — impossible
  // today, every await inside is wrapped — can never turn a warning-path bug into
  // a created workspace the caller never hears about. The extra guard keeps it
  // that way even if the code inside stops being throw-free.
  try {
    // The add copies tracked files and nothing else. The repo's own preparation
    // is what makes the copy usable; it warns rather than throwing, so a broken
    // hook cannot turn a created workspace into a failed spawn.
    await prepareWorkspace(pi, path, cwd);
  } catch {
    /* preparation is best effort; the workspace exists and is usable either way */
  }
  return { path, name, bookmark, baseChange, workPath: subdir ? join(path, subdir) : path };
}

/**
 * Point `bookmark` at `changeId` and return the name it landed on.
 *
 * `jj bookmark set` moves a bookmark of the same name without complaint, so an
 * id that already has one — an earlier run of the same agent — is set aside
 * first; a set refused anyway is retried once under a unique name.
 */
async function placeBookmark(
  pi: ExtensionAPI,
  cwd: string,
  workspacePath: string,
  bookmark: string,
  changeId: string,
): Promise<string> {
  const taken = await jj(
    pi,
    cwd,
    ["-R", workspacePath, "bookmark", "list", bookmark, "-T", 'name ++ "\n"'],
    5000,
  );
  let name = taken ? `${bookmark}-${Date.now()}` : bookmark;
  try {
    await jj(pi, cwd, ["-R", workspacePath, "bookmark", "set", name, "-r", changeId, "--allow-backwards"], 10000);
  } catch {
    name = `${bookmark}-${Date.now()}`;
    await jj(pi, cwd, ["-R", workspacePath, "bookmark", "set", name, "-r", changeId, "--allow-backwards"], 10000);
  }
  return name;
}

/**
 * Clean up a workspace after agent completion.
 * - If the diff proves it empty: forget the workspace and delete its directory.
 * - If changes exist: describe the tip, bookmark the root of the chain, then
 *   forget and delete.
 * - If that fails, or the workspace's state cannot be read at all: keep the
 *   directory and report `hasChanges: true` without a bookmark — the work is
 *   still only in that copy.
 *
 * So a workspace is removed once its work is *accounted for* — proven empty, or
 * durable under a bookmark — and the one workspace that is kept is the one whose
 * state could not be read at all: that is the only answer that leaves a copy
 * holding work no other place does.
 *
 * A bookmark-less `hasChanges: true` result retains the workspace, and its name
 * must not be handed to `pruneWorkspaces` until that work is collected: prune
 * forgets tracked names unconditionally. The reason teardown failed is not
 * reported to the caller — the catch swallows it — so the caller only learns
 * "look there", never why.
 *
 * Every command addresses the workspace explicitly with `jj -R <path>`: the
 * child process and its cwd are gone by the time this runs.
 */
export async function cleanupWorkspace(
  pi: ExtensionAPI,
  cwd: string,
  workspace: WorkspaceInfo,
  agentDescription: string,
): Promise<WorkspaceCleanupResult> {
  // A directory that is already gone cannot be read: nothing here can tell whether
  // the agent left work in it, so this is the third "cannot tell" answer, reported as
  // "no work" because there is nothing left to look at. The registration survives —
  // it is `pruneWorkspaces`' job to forget it (`jj workspace forget <name>`), which is
  // the cleanup path for a workspace whose tree was removed out from under it.
  if (!existsSync(workspace.path)) {
    return { hasChanges: false };
  }

  // Teardown must never delete an agent's work and then report "nothing to keep".
  // So emptiness is only ever *proven*: `verifiedEmpty` is set by a diff that came
  // back empty, never by anything earlier — a status or diff that threw leaves the
  // state unread, which is not the same answer. `bookmark` is set only once jj
  // holds a durable name for the work. Anything unproven keeps the directory: it is
  // the only copy left.
  let verifiedEmpty = false;
  let changeIds: string[] = [];
  let bookmark: string | undefined;

  try {
    // Snapshot first. The agent's last edits may never have been seen by jj,
    // and `jj workspace forget` discards anything unsnapshotted.
    await jj(pi, cwd, ["-R", workspace.path, "status"], 10000);

    // The work predicate spans the whole chain, not `@`: a child that committed
    // leaves `@` empty and its work in `@-`.
    const diff = await jj(
      pi,
      cwd,
      ["-R", workspace.path, "diff", "-r", `${workspace.baseChange}..@`, "--summary"],
      10000,
    );
    // Only this answer proves emptiness: everything before it can throw with the
    // state still unread.
    verifiedEmpty = diff === "";

    if (diff !== "") {
      const description = await jj(
        pi,
        cwd,
        ["-R", workspace.path, "log", "-r", "@", "--no-graph", "-T", "description"],
        5000,
      );
      if (!description) {
        // Truncated for the description (no shell sanitization needed — pi.exec
        // uses argv).
        const safeDesc = agentDescription.slice(0, 200);
        await jj(
          pi,
          cwd,
          ["-R", workspace.path, "describe", "-r", "@", "-m", `pi-agent: ${safeDesc}`],
          10000,
        );
      }

      // jj logs newest first; the caller wants the stack oldest first.
      changeIds = (
        await jj(
          pi,
          cwd,
          ["-R", workspace.path, "log", "-r", `${workspace.baseChange}..@`, "--no-graph", "-T", 'change_id ++ "\n"'],
          5000,
        )
      )
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean)
        .reverse();

      // A non-empty diff with an empty change list is a contradiction jj should
      // never produce; stopping here keeps it from becoming a `bookmark set -r
      // undefined` that the failure path would read as "no work".
      if (changeIds.length === 0) {
        throw new Error(
          `jj reported changes in ${workspace.path} but listed no change for ${workspace.baseChange}..@`,
        );
      }

      // The bookmark names the chain's ROOT, which is what `roots()` answers:
      // `jj rebase -r <root>` carries every descendant, while the tip's diff
      // alone would drop the earlier work. Two roots mean two independent
      // stacks over the base, which one bookmark cannot carry home — stop and
      // keep the workspace rather than silently picking one and losing the rest.
      const roots = (
        await jj(
          pi,
          cwd,
          ["-R", workspace.path, "log", "-r", `roots(${workspace.baseChange}..@)`, "--no-graph", "-T", 'change_id ++ "\n"'],
          5000,
        )
      )
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean);
      if (roots.length !== 1) {
        throw new Error(
          `${roots.length} independent stacks over ${workspace.baseChange} in ${workspace.path}; one bookmark cannot carry them`,
        );
      }

      bookmark = await placeBookmark(pi, cwd, workspace.path, workspace.bookmark, roots[0]);
    }

    await forgetWorkspace(pi, cwd, workspace);
    return verifiedEmpty ? { hasChanges: false } : { hasChanges: true, bookmark, changeIds, path: workspace.path };
  } catch {
    if (!bookmark && !verifiedEmpty) {
      // State unreadable, not "no work": a status or diff that failed tells us
      // nothing about what the agent left, so the directory is the only copy and
      // must not be forgotten (`jj workspace forget` discards unsnapshotted edits)
      // or deleted. The caller is told to look, without a reason — the throw is
      // swallowed here.
      return {
        hasChanges: true,
        changeIds: changeIds.length > 0 ? changeIds : undefined,
        path: workspace.path,
      };
    }

    // The work is already in the repo store under a bookmark, or the workspace was
    // proven empty, so cleanup is safe and stays best effort. Reached only when
    // `forgetWorkspace` itself threw — its jj call is swallowed inside it, so that
    // means the directory delete failed — which is unreachable today; kept as
    // defence.
    try {
      await forgetWorkspace(pi, cwd, workspace);
    } catch {
      /* ignore */
    }
    return verifiedEmpty ? { hasChanges: false } : { hasChanges: true, bookmark, changeIds, path: workspace.path };
  }
}

/**
 * Forget a workspace and delete its directory.
 *
 * Forgetting removes jj's registration (and the entry jj keeps for it under
 * `.git`, in a colocated repo). The forget is best effort: a registration that
 * is already gone is not a failure, and the directory must go either way.
 */
export async function forgetWorkspace(
  pi: ExtensionAPI,
  cwd: string,
  workspace: Pick<WorkspaceInfo, "name" | "path">,
): Promise<void> {
  try {
    await jj(pi, cwd, ["workspace", "forget", workspace.name], 10000);
  } catch {
    /* ignore — already forgotten, or the workspace was never registered */
  }
  rmSync(workspace.path, { recursive: true, force: true });
}

/** The workspace names this module generates — matched only to find leftovers. */
const AGENT_WORKSPACE = /^pi-agent-.+-[0-9a-f]{8}$/;

/**
 * Forget workspaces this manager created, plus agent-named ones whose directory
 * is already gone.
 *
 * Never by name pattern alone, and never a pattern match whose directory still
 * exists: a live agent-named workspace may belong to another pi session's
 * running agent, and forgetting it would discard that agent's work (its
 * `jj -R <path>` errors the moment the registration is gone, and its
 * unsnapshotted edits go with it). A leftover from a crash mid-run —
 * registration *and* directory both present, and nothing tracking it — is
 * therefore left in place deliberately, for a human to drop: `jj workspace
 * forget <name>`, then delete the directory. A name this manager *tracked*, by
 * contrast, is its own workspace: it is forgotten, directory and all.
 *
 * Snapshot before every forget (§2 probe 3): `jj workspace forget` discards
 * edits jj never snapshotted, and the caller of this function is a shutdown path
 * that cannot know whether jj saw the workspace's last write.
 *
 * A workspace retained by a failed `cleanupWorkspace` (a bookmark-less
 * `hasChanges: true` result) keeps its registration, and its name must not be
 * passed in `createdNames` until that work is collected: tracked names are
 * forgotten unconditionally, work or not.
 */
export async function pruneWorkspaces(
  pi: ExtensionAPI,
  cwd: string,
  createdNames: Iterable<string>,
): Promise<void> {
  const tracked = new Set(createdNames);
  let listing: string;
  try {
    listing = await jj(pi, cwd, ["workspace", "list", "-T", 'name ++ "\t" ++ root ++ "\n"'], 5000);
  } catch {
    return; // not a repo, or no jj: nothing to prune
  }

  for (const line of listing.split("\n")) {
    const [name, root] = line.split("\t");
    if (!name || !root) continue;
    const ours = tracked.has(name);
    const orphaned = AGENT_WORKSPACE.test(name) && !existsSync(root);
    if (!ours && !orphaned) continue;
    // Snapshot first: the same hazard `cleanupWorkspace` guards, on the one
    // path that cannot know whether the agent ever ran a jj command here.
    try {
      await jj(pi, cwd, ["-R", root, "status"], 10000);
    } catch {
      /* ignore — a directory that is already gone has nothing to save */
    }
    await forgetWorkspace(pi, cwd, { name, path: root });
  }
}
