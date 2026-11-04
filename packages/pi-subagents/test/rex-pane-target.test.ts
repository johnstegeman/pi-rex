/**
 * rex-pane-target.test.ts — where a subagent's pane goes, and what to say when
 * there is nowhere to put it.
 *
 * The resolver exists to make one distinction testable without booting the
 * extension: "there is no pane here" is an ordinary answer, and "there should be
 * a pane and Rex cannot give me one" is a failure the spawn has to report. Every
 * message here names the cause, because the alternative — running in-process
 * while a caller believes it spawned a pane — is the behaviour this whole path
 * was changed to remove.
 */

import { describe, expect, it, vi } from "vitest";
import type { RexPaneDecision } from "../src/rex/detect.js";
import { discoverPaneTarget, type PaneTargetDeps } from "../src/rex/pane-target.js";

const env = { REX_SESSION: "sess-1", REX_BLOCK: "block-1" };

/** Deps for the ordinary case: inside Rex, panes on, a window to put them in. */
function target(overrides: Partial<PaneTargetDeps> = {}): PaneTargetDeps {
  return {
    env,
    decision: async () => ({ panes: true }),
    resolveWindowId: async () => "window:1",
    ...overrides,
  };
}

/** A `decision` source that answers whatever it was given, every time. */
const decisionOf =
  (answer: RexPaneDecision) =>
  async (): Promise<RexPaneDecision> =>
    answer;

describe("discoverPaneTarget", () => {
  it("answers undefined outside Rex and when panes are switched off", async () => {
    await expect(
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "outside-rex" }) })),
    ).resolves.toBeUndefined();
    await expect(
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "setting-off" }) })),
    ).resolves.toBeUndefined();
  });

  it("fails when Rex says no for a reason that is not a decision", async () => {
    await expect(
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "probe-failed" }) })),
    ).rejects.toThrow(/rex whoami/);
    await expect(
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "settings-unreadable" }) })),
    ).rejects.toThrow(/settings/);
  });

  it("fails when the window cannot be resolved", async () => {
    await expect(discoverPaneTarget(target({ resolveWindowId: async () => undefined }))).rejects.toThrow(/window/);
  });

  it("names both ids when one is missing", async () => {
    await expect(discoverPaneTarget(target({ env: { REX_SESSION: "sess-1" } }))).rejects.toThrow(/REX_BLOCK/);
    await expect(discoverPaneTarget(target({ env: { REX_BLOCK: "block-1" } }))).rejects.toThrow(/REX_SESSION/);
  });

  // The failures a reader is most likely to meet. Each message has to say what
  // was wanted and that nothing happened — it must not read as though a pane was
  // tried and the agent politely carried on in-process.
  it("says a pane was needed and none could be had, without claiming a run", async () => {
    const asError = (error: unknown) => error as Error;
    const failures = await Promise.all([
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "probe-failed" }) })).catch(asError),
      discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "settings-unreadable" }) })).catch(
        asError,
      ),
      discoverPaneTarget(target({ resolveWindowId: async () => undefined })).catch(asError),
    ]);

    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect(failure.message).toMatch(/no Rex pane/i);
      // "ran", "started" and "completed" are exactly what did not happen.
      expect(failure.message).not.toMatch(/\b(ran|runs|started|completed)\b/i);
    }
  });

  // The probe answers false for four different reasons — the deadline, a non-zero
  // exit (nothing listening), a missing `rex`, and a CLI that exits 0 printing
  // something that is not whoami JSON (a different `rex` on PATH). For three of
  // them the CLI answered at once, and in the PATH case the server may well be
  // reachable, so the message names the probe and not a cause: this is also the
  // text a parent reads as a failed tool call.
  it("names the probe that failed rather than a cause it cannot know", async () => {
    const failure = await discoverPaneTarget(
      target({ decision: decisionOf({ panes: false, reason: "probe-failed" }) }),
    ).catch((error: unknown) => error as Error);

    expect(failure.message).toContain("rex whoami --json");
    expect(failure.message).toMatch(/not whoami JSON/);
    // The posture statement survives: in-process is not the substitute.
    expect(failure.message).toContain("in-process is not a substitute for it");
    // And nothing claims which of the four failures happened.
    expect(failure.message).not.toMatch(/deadline|not reachable/i);
  });

  it("asks for the window only once the pane is wanted", async () => {
    const resolveWindowId = vi.fn(async () => "window:1");
    await discoverPaneTarget(target({ decision: decisionOf({ panes: false, reason: "outside-rex" }), resolveWindowId }));
    expect(resolveWindowId).not.toHaveBeenCalled();

    await discoverPaneTarget(target({ resolveWindowId }));
    expect(resolveWindowId).toHaveBeenCalledWith({ sessionId: "sess-1", blockId: "block-1" });
  });

  it("hands back the session and the window a pane would go in", async () => {
    await expect(discoverPaneTarget(target())).resolves.toEqual({ sessionId: "sess-1", windowId: "window:1" });
  });
});
