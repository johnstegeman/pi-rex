/**
 * env.ts — the checkout facts every subagent prompt is built from.
 *
 * This file used to probe the checkout with two `git` commands of its own, which is why every
 * subagent prompt asserted a git repository and stamped a branch name — empty in a colocated jj
 * checkout. A jj developer's prompt described a repository they do not have, and named no branch
 * because there is none to name.
 *
 * The facts come from pi-vcs's `status` now — the single place that turns a checkout into answers —
 * so the prompt is told what the checkout actually is: the VCS that owns it, jj's workspace name,
 * and the branch or bookmark that resolves. There is no `git` (or `jj`) command in this file, and
 * no fall-through that guesses a VCS: a directory neither probe can answer for is reported as no
 * checkout at all (`vcs` absent), which the prompt renders as such instead of inventing one.
 *
 * Only pi-vcs's own refusal is caught. It is the ordinary "this directory is not a checkout"
 * answer, and a spawn in a plain directory has to keep working; anything else is a failure of this
 * mapping or of the host, and turning that into "not a version-controlled checkout" would print a
 * guess into every prompt in the session.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piExec, status, VcsError } from "pi-vcs";
import type { EnvInfo } from "./types.js";

export async function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  try {
    const at = await status(piExec(pi), cwd);
    return {
      vcs: at.vcs,
      // jj names the workspace the agent stands in; git has no such name to report.
      ...(at.vcs === "jj" ? { workspace: at.worktree } : {}),
      // Absent rather than empty: a detached git HEAD and a jj workspace with no bookmark both
      // resolve to nothing, and `Branch: ` printed to a model reads as a fact.
      ...(at.branch === undefined ? {} : { branch: at.branch }),
      platform: process.platform,
    };
  } catch (error) {
    if (error instanceof VcsError) return { platform: process.platform };
    throw error;
  }
}
