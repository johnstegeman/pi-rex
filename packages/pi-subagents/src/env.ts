/**
 * env.ts — Detect environment info (jj workspace, platform) for subagent system prompts.
 *
 * The workspace half is what the agent needs to orient itself: a change id it
 * can name in its report, and the bookmark(s) — usually none — that `@` carries.
 * jj rather than git because the workspace *is* a jj workspace: a branch name
 * would be a fact about a ref this agent's changes have nothing to do with.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { EnvInfo } from "./types.js";

export async function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  let isJjWorkspace = false;
  let changeId = "";
  let bookmarks = "";

  // `--ignore-working-copy`: this is a question about configuration, not about
  // the working copy, and snapshotting one costs time on a large repo — the
  // caller is about to start an agent, not to record a change.
  try {
    const result = await pi.exec("jj", ["workspace", "root", "--ignore-working-copy"], {
      cwd,
      timeout: 5000,
    });
    isJjWorkspace = !result.killed && result.code === 0;
  } catch {
    // Not a jj workspace, or jj not installed
  }

  if (isJjWorkspace) {
    try {
      const result = await pi.exec(
        "jj",
        // `--ignore-working-copy`, same flag and same reason as the probe above: a
        // bare `jj log` snapshots the working copy it runs in, and this runs in the
        // caller's tree on every spawn. `@` and its bookmarks are read from the
        // store either way.
        [
          "log",
          "-r",
          "@",
          "--no-graph",
          "--ignore-working-copy",
          "-T",
          'change_id.short() ++ "\t" ++ bookmarks',
        ],
        { cwd, timeout: 5000 },
      );
      // A failed read leaves both blank rather than failing the spawn: the
      // prompt then says the change is unknown instead of inventing one.
      if (!result.killed && result.code === 0) {
        const [id, names] = result.stdout.trim().split("\t");
        changeId = id?.trim() ?? "";
        bookmarks = names?.trim() ?? "";
      }
    } catch {
      // Same trade as above — the workspace is real even if it cannot be read.
    }
  }

  return {
    isJjWorkspace,
    changeId,
    bookmarks,
    platform: process.platform,
  };
}
