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
 * the branch or bookmark that resolves, and any notice the module produced while finding out (a
 * conversion it just made is the one mutation prompt building can cause, and it is the only record
 * of it).
 *
 * Three outcomes, deliberately distinguished, because printing the wrong one states a false fact
 * into every prompt in the session:
 *
 *   - a checkout was read: `vcs` and its fields;
 *   - pi-vcs answered `code: "no-checkout"` — neither probe found a repository. That is an ordinary
 *     fact about the directory, and the prompt says so;
 *   - any other `VcsError` — colocation refused or unconfirmed, a probe that timed out, a read that
 *     could not be parsed. There *is* a checkout and it could not be described, so `unreadable`
 *     carries the module's one-line reason and the prompt states that instead of "no checkout". The
 *     plan forbids degrading those into a quiet mode: an old jj, or an unconvertible repo, is a loud
 *     error naming the remedy.
 *
 * A non-`VcsError` is rethrown: that is this mapping or the host failing, not an answer about a
 * directory, and turning it into a prompt line would hide a bug behind a plausible sentence.
 *
 * Every read carries the same 5s bound the two probes this file used to run had. `status` issues
 * five or six subprocesses, and an unbounded one hangs a subagent spawn with nothing to report.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Exec, piExec, status, VcsError } from "pi-vcs";
import type { EnvInfo } from "./types.js";

/** What the two `git` probes this replaced allowed themselves, applied to every read now. */
const READ_TIMEOUT_MS = 5000;

/** One line, and not a long one: this is rendered into a prompt. */
const REASON_LIMIT = 200;

export async function detectEnv(pi: ExtensionAPI, cwd: string): Promise<EnvInfo> {
  try {
    const at = await status(bounded(piExec(pi)), cwd);
    return {
      vcs: at.vcs,
      // jj names the workspace the agent stands in; git has no such name to report.
      ...(at.vcs === "jj" ? { workspace: at.worktree } : {}),
      // Absent rather than empty: a detached git HEAD, uncommitted work and a commit carrying
      // several bookmarks all resolve to nothing, and `Branch: ` printed to a model reads as a fact.
      ...(at.ref === undefined ? {} : { ref: at.ref }),
      // Carried only when there is something to carry, so "no notice" is the absence of the field
      // rather than an empty array to render around.
      ...(at.notices.length === 0 ? {} : { notices: at.notices }),
      platform: process.platform,
    };
  } catch (error) {
    if (!(error instanceof VcsError)) throw error;
    // Only pi-vcs's own "there is no checkout here" is allowed to become that statement. Every
    // other refusal means a checkout exists and could not be read, which is a different sentence.
    if (error.code === "no-checkout") return { platform: process.platform };
    return { unreadable: oneLine(error.message), platform: process.platform };
  }
}

/** The module's `Exec`, with every call bounded — the caller's own bound wins if it set one. */
function bounded(exec: Exec): Exec {
  return (cmd, argv, opts) => exec(cmd, argv, { ...opts, timeoutMs: opts.timeoutMs ?? READ_TIMEOUT_MS });
}

/**
 * A `VcsError` message squeezed to one line a prompt can hold. The first sentence is the part that
 * says what happened; what follows it is the remedy, which belongs in the error a human acts on,
 * not in a header line a model reads.
 */
function oneLine(message: string): string {
  const flat = message.split("\n")[0].replace(/\s+/g, " ").trim();
  // Index 1 is the sentence itself; index 0 would carry the whitespace the regex matched after it.
  const [, sentence] = /^(.*?[.!?])(?:\s|$)/.exec(flat) ?? [flat, flat];
  const reason = sentence ?? flat;
  return reason.length <= REASON_LIMIT ? reason : `${reason.slice(0, REASON_LIMIT - 1)}…`;
}
