// The pane lifecycle: the `rex` calls that create, minimize and close a child's
// pane, and the queue that serializes an interleaved fan-out into a predictable
// order.
//
// The value shapes it works with — the argv — are built next door in
// `launcher.ts`, which is pure and spawns nothing, and the geometry comes from
// `pane-bounds.ts`; this is the half that talks to a running Rex.
// `test/rex-cli.test.ts` asserts these calls against a fake `rex` on PATH.
//
// Process watching is the read side of `rex-cli.ts`, beside the executor these
// calls run through: `readProcessState()` for whether the pane's program has
// exited and what it says it is doing, `captureTail()` for the last lines on its
// screen. `pane-run.ts` is what consumes those.

import { buildNewLayerArgs } from "./launcher.js";
import { paneBoundsForIndex } from "./pane-bounds.js";
import { failureReason, type PaneDeps, type RexExecResult, rexReply } from "./rex-cli.js";

// ---------------------------------------------------------------------------
// The lifecycle calls: create, minimize, close
// ---------------------------------------------------------------------------

/**
 * Serialize the calls that make a pane visible and then take it off screen.
 *
 * `session.new_layer` and `session.set_layer_state` are two calls, so there is
 * a window (measured at 21-29 ms on Rex 0.0.1793420730) in which a pane is on
 * screen. Two spawns interleaving there do not lose a layer, but a 20-way
 * fan-out would put twenty panes on screen in whatever order the server
 * happened to answer, which reads as a flicker rather than as a queue. One
 * chain, one create-and-minimize pair at a time, is the whole concurrency
 * story: it costs a few tens of milliseconds per spawn and buys an order the
 * user can predict.
 */
let paneQueue: Promise<unknown> = Promise.resolve();

/**
 * Run `work` after every pane step already queued.
 *
 * The bookkeeping promise swallows both outcomes so one failed step cannot
 * wedge the chain: the returned promise is the caller's, and it is the one
 * that carries the failure.
 */
function enqueue<T>(work: () => Promise<T>): Promise<T> {
  // No rejection arm: `paneQueue` is only ever reassigned to the promise below,
  // which already resolves either way, so the chain is never rejected.
  const result = paneQueue.then(work);
  paneQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

/** What `launchPane()` needs: the pane's session, its label and the child's argv. */
export interface LaunchPaneInput {
  deps: PaneDeps;
  label: string;
  command: string[];
  cwd: string;
  /** This pane's place in the current stack; see `paneBoundsForIndex()`. */
  index: number;
}

/**
 * What one minimize attempt achieved.
 *
 * A refusal is not a failed spawn: Rex rejects `set_layer_state` with
 * `bad_request` when the window would lose its last visible pane, and the pane
 * stays on screen with its child still running. The caller has to be able to
 * say that in the same breath as "the agent is running", so the failure carries
 * the reason Rex gave rather than a bare false.
 */
export type MinimizeResult = { minimized: true } | { minimized: false; reason: string };

/** A created pane: its ids, and whether it made it off screen. */
export interface PaneHandle {
  layerId: string;
  blockId: string;
  minimize: MinimizeResult;
}

/**
 * Create one child's pane and take it off screen.
 *
 * Returns the ids the server assigned with the minimize result, or undefined
 * when there is no usable pane. Undefined is what every caller fails its spawn
 * on, naming the agent and this cause. Nothing here throws — the decision
 * belongs to the caller, which knows whether anything is waiting on the spawn
 * and can say so in its own words. The minimize is awaited before returning, so
 * a caller that records a pane under these ids is not racing the second call.
 *
 * A refused minimize still returns the ids: the child is running and the pane is
 * merely visible, which is why `minimize` is part of the value — the caller
 * reports it, and nothing here claims a pane was minimized when it was not.
 *
 * A reply that carried a layer id but no block id is the one "no" that had a
 * pane: it is closed before undefined comes back, so the child that had already
 * started in it does not outlive the spawn that reported it could not create a
 * pane (see `createPane`).
 */
export function launchPane(input: LaunchPaneInput): Promise<PaneHandle | undefined> {
  return enqueue(() => createPane(input));
}

async function createPane(input: LaunchPaneInput): Promise<PaneHandle | undefined> {
  let result: RexExecResult;
  try {
    result = await input.deps.exec(
      buildNewLayerArgs({
        sessionId: input.deps.sessionId,
        windowId: input.deps.windowId,
        label: input.label,
        command: input.command,
        cwd: input.cwd,
        bounds: paneBoundsForIndex(input.index),
      }),
    );
  } catch {
    // The exec seam is documented as never rejecting; a deps object that
    // does anyway still must not throw into the manager.
    return undefined;
  }
  const layerId = launchedLayerId(result);
  const blockId = createdBlockId(result);
  // The layer id and the block id are read apart on purpose: a reply that
  // carries only the first is a pane that exists, and the caller is about to
  // report that none was created.
  if (layerId === undefined) return undefined;
  if (blockId === undefined) {
    // `session.new_layer` answered with a layer, so the layer was made and its
    // command started in it (`exit.on_completion`) — a child is running in a
    // pane nothing here can watch, because the block id is what reads process
    // state and captures the screen. The spawn fails (there is no handle to
    // give), so the pane is closed here rather than left with nobody holding
    // an id for it. `closePane` tolerates the `not_found` of a layer the
    // server already reaped.
    const closed = await closePane(input.deps, layerId);
    if (!closed.closed) {
      console.warn(
        `[pi-subagents] the pane for ${input.label} was created without a block id and could not be closed; a child may still be running in ${layerId}: ${closed.reason}`,
      );
    }
    return undefined;
  }
  const minimize = await setLayerMinimized(input.deps, layerId);
  if (!minimize.minimized) {
    // Not a failed launch — the child is already running — but the pane is on
    // screen where a capsule was promised. The reason travels back in
    // `minimize`; this line is only so a session that never surfaces the tool
    // result still leaves a trace.
    console.warn(
      `[pi-subagents] the pane for ${input.label} was created but could not be minimized; it stays visible (${layerId}): ${minimize.reason}`,
    );
  }
  return { layerId, blockId, minimize };
}

/**
 * The layer `session.new_layer` answered with, when the reply carries one.
 *
 * A layer id is what minimizes and closes the pane, so a reply without one is
 * no launch at all. It is read apart from the block id because the two answer
 * different questions: a layer id without a block id is a pane that exists and
 * cannot be watched, which `createPane` has to close rather than forget.
 */
function launchedLayerId(result: RexExecResult): string | undefined {
  const layerId = rexReply(result)?.layer_id;
  return typeof layerId === "string" && layerId !== "" ? layerId : undefined;
}

/**
 * The block `session.new_layer` answered with, when the reply carries one.
 *
 * The block id is what the run reads process state and captures the screen
 * from. A null `block_ids`, or an error body the CLI still exited 0 on, leaves
 * nothing to read, and the launch counts as no launch at all.
 */
function createdBlockId(result: RexExecResult): string | undefined {
  const blockIds = rexReply(result)?.block_ids;
  const blockId = Array.isArray(blockIds) ? blockIds[0] : undefined;
  return typeof blockId === "string" && blockId !== "" ? blockId : undefined;
}

/**
 * Minimize one layer, and report what happened.
 *
 * `{ minimized: true }` means the pane is a capsule. `{ minimized: false,
 * reason }` means it is still on screen, and it is never reported as success:
 * Rex refuses with `bad_request` when the window would lose its last visible
 * pane, and a caller that assumed otherwise would leave a pane on screen it
 * believes is minimized. The reason is Rex's own text, so a user is told why
 * rather than only that a call failed.
 */
export function minimizePane(deps: PaneDeps, layerId: string): Promise<MinimizeResult> {
  return enqueue(() => setLayerMinimized(deps, layerId));
}

async function setLayerMinimized(deps: PaneDeps, layerId: string): Promise<MinimizeResult> {
  try {
    const result = await deps.exec([
      "api",
      "call",
      "-s",
      deps.sessionId,
      "session.set_layer_state",
      JSON.stringify({ layer_id: layerId, state: "minimized" }),
    ]);
    if (result.code === 0) return { minimized: true };
    return { minimized: false, reason: failureReason(result.stderr, "rex call failed") };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { minimized: false, reason: failureReason(message, "rex call failed") };
  }
}

/**
 * What one close attempt achieved.
 *
 * `closed: true` also covers the ordinary case of a layer that was already gone:
 * `exit.on_completion` closes a pane with its child, so `not found` is the
 * success answer on the cleanup path rather than a failure. A real failure — a
 * server that stopped answering, a request it rejected — means the child may
 * still be running, which the caller has to be able to say out loud instead of
 * reporting a cleanup that did not happen.
 */
export type CloseResult = { closed: true } | { closed: false; reason: string };

/**
 * Close one pane and everything running in it.
 *
 * Tolerant by design: the pane closes itself when its child exits
 * (`exit.on_completion`), so the common case is a layer that is already gone
 * and a `not_found` from the server — reported as closed, because that is the
 * state the caller wanted. Only layers this module created are ever named here
 * — `close_layer` ends the programs in a pane, and closing a layer the user owns
 * is not cleanup.
 *
 * `timeoutMs` is for the shutdown path, where the pane is best-effort: a quit
 * cannot spend the whole default allowance waiting on a wedged server, and a
 * pane left behind by a process that is exiting anyway is the lesser evil.
 */
export async function closePane(
  deps: PaneDeps,
  layerId: string,
  options: { timeoutMs?: number } = {},
): Promise<CloseResult> {
  try {
    const result = await deps.exec(
      [
        "api",
        "call",
        "-s",
        deps.sessionId,
        "session.close_layer",
        JSON.stringify({ layer_id: layerId }),
      ],
      options.timeoutMs === undefined ? undefined : { timeoutMs: options.timeoutMs },
    );
    if (result.code === 0) return { closed: true };
    // Already gone: the outcome this call exists to produce, whichever side
    // closed it first. Anchored on the CLI's own error code rather than on the
    // words "not found" anywhere in the output: a refused close whose message
    // happened to mention something missing (a block id in a diagnostic, a
    // server's prose) is still a refused close, and reading it as a success is
    // the one mistake that leaves a live child in an orphan pane.
    if (/^Error:\s*not_found\b/i.test(result.stderr)) return { closed: true };
    return { closed: false, reason: failureReason(result.stderr, `rex exited with status ${result.code}`) };
  } catch (error) {
    // `execRex` never rejects, but the seam is injectable.
    const message = error instanceof Error ? error.message : String(error);
    return { closed: false, reason: failureReason(message, "rex call failed") };
  }
}
