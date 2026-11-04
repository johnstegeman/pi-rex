// Where a subagent's pane goes: the parent's session and the window its block
// sits in, discovered once per process by `index.ts`.
//
// This lives in its own module so the decision can be tested without booting the
// extension, and so the one distinction it exists for is stated in one place:
// `undefined` means "there is no pane here and that is ordinary" — outside Rex,
// or with panes switched off — while everything else that stops a pane from
// existing throws. Inside Rex, a spawn that cannot get its pane has to fail
// loudly; running in-process instead while the caller believes it spawned a pane
// is the silent downgrade this module's error messages exist to prevent.
//
// Nothing here touches `index.ts`'s memoization, the extension context, or the
// UI: it takes an environment, a decision source, and a window resolver.

import type { RexPaneDecision } from "./detect.js";

/** Everything the resolution reads, injected so it is testable without Rex. */
export interface PaneTargetDeps {
  env: NodeJS.ProcessEnv;
  /** The modality decision, and its reason — see `decideRexPanes`. */
  decision: () => Promise<RexPaneDecision>;
  /** `resolveWindowId` from `rex-cli.ts`, curried down to the two ids. */
  resolveWindowId: (input: { sessionId: string; blockId: string }) => Promise<string | undefined>;
}

/**
 * The session and window a pane would be created in, or `undefined` when there
 * should be no pane at all.
 *
 * `undefined` is answered for exactly two reasons — `outside-rex` and
 * `setting-off` — because those are decisions a caller acts on by using the
 * in-process runner and saying nothing. Every other way this can fail throws an
 * `Error` naming the cause: panes were wanted, and there is no pane. The wording
 * avoids the agent's own vocabulary (nothing "ran", nothing "started"), since a
 * caller that reads the message may be holding it in place of a result.
 */
export async function discoverPaneTarget(
  deps: PaneTargetDeps,
): Promise<{ sessionId: string; windowId: string } | undefined> {
  const decision = await deps.decision();
  if (!decision.panes) {
    switch (decision.reason) {
      case "outside-rex":
      case "setting-off":
        // No pane here by design: the caller runs in-process and says nothing.
        return undefined;
      case "settings-unreadable":
        throw new Error(
          "The pi settings could not be read, so this session cannot tell whether subagents belong in Rex panes. " +
            "No Rex pane was created, and in-process is not a substitute for it.",
        );
      case "probe-failed":
        throw new Error(
          "`rex whoami --json` did not give a usable answer — it failed, timed out, or printed something that " +
            "is not whoami JSON — so there is no Rex pane for this run, and in-process is not a " +
            "substitute for it.",
        );
      default: {
        // A reason added to `RexPaneDecision` without a decision here would
        // otherwise fall through to "panes wanted" — in-process would have
        // become the silent answer for a case nobody considered, which is the
        // exact failure this module exists to end. The assignment is the
        // compile-time half: a new reason fails `tsc --noEmit` right here.
        const unhandled: never = decision.reason;
        // The arm is reached only when `panes` is false, so the wording says
        // "not decided" rather than "expected": nothing here expected a pane.
        throw new Error(
          `Rex panes were not decided, but detection gave a reason this module does not treat: ${String(unhandled)}`,
        );
      }
    }
  }

  const sessionId = deps.env.REX_SESSION;
  const blockId = deps.env.REX_BLOCK;
  // Detection already required both markers, so reaching this means the
  // environment changed underneath a memoized "yes" — the one case where the
  // answer is right and the process state is not.
  if (!sessionId || !blockId) {
    throw new Error(
      `Rex panes are enabled for this process, but REX_SESSION and REX_BLOCK are not both set ` +
        `(REX_SESSION=${sessionId ? "set" : "unset"}, REX_BLOCK=${blockId ? "set" : "unset"}), ` +
        "so there is no Rex pane to place this run in.",
    );
  }

  const windowId = await deps.resolveWindowId({ sessionId, blockId });
  if (windowId === undefined) {
    throw new Error(
      `Rex did not report a window for block ${blockId} in session ${sessionId}, ` +
        "so there is no Rex pane to place this run in.",
    );
  }
  return { sessionId, windowId };
}
