// Who owns the widget pane in this Rex tab?
//
// One widget per Rex WINDOW (the tab), never per pi process: several processes share a window —
// the root session, extra splits, and every subagent, each a real pi process that loads this
// extension — and only one of them may own the pane. The rest draw nothing at all.
//
// The pane is the registry, so ownership is asked of Rex rather than of a lockfile: before
// creating anything, read `session.view` and ask whether THIS window already holds a block
// labelled `superpowers-widget`. Found means silent — no create, no `bd`, nothing drawn. Nothing
// found means create one and then re-read the view, because two processes can both find nothing
// and both create. The check runs again before every render (`assert()`), so a pane lost to a
// crash comes back on the next trigger and a duplicate stands down on the next trigger.
//
// Two rules, each for a different moment:
//   create + verify  both processes have created, so neither can see the whole story and a
//                    tie-break is needed: the larger block id closes its own layer and goes
//                    silent, which leaves exactly one pane whichever order they verify in.
//                    (Rex's ids carry a ULID/UUIDv7 prefix, so lexical order is creation order.)
//   assert           both processes are provably looking, so no ordering is needed: a foreign
//                    labelled block in our own window wins, and ours is closed immediately.
//
// Nothing here throws into the workflow. The widget is a status surface, so a Rex that cannot be
// reached, a create that was refused and a renderer that died at birth each log one warning per
// process and leave the workflow alone. A pane that could not be *made* is not retried — a create
// loop would flash a pane every turn — while a failed view read is retried on the next render,
// because a server that comes back should get its widget. A body that carries no windows counts as
// a failed read: reading it as an empty session is the one mistake that duplicates a live pane.
//
// Every side effect is the injected `exec`, which mirrors `pi.exec` and resolves to
// `{ code, stdout, stderr }`: no pi import, no child_process, no bd, no timers. The frame plumbing
// (`pid`, `tmpdir`, `onGeometry`) belongs to the publish half of this object and is accepted here
// so the factory's shape does not have to change twice.
import { PANE_BOUNDS } from "./pane-layout.mjs";

const REX = "rex";
// At api_revision 11 this is the only flavor a pane can be: a terminal, drawn by a program we
// start with `options.command`. There is no custom-UI block.
const FLAVOR = "com.superlogical.terminal.shell";

/** Not the owner: create nothing, close nothing, draw nothing. */
const SILENT = Object.freeze({ role: "silent" });

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * Why a `rex` call failed, as it should be shown to a user.
 *
 * The CLI prefixes its diagnostics with `Error: `, which is its own decoration rather than the
 * message; after it is what went wrong. A failure that said nothing gets the exit status, because
 * an empty diagnostic is no evidence of any particular cause.
 */
function reasonOf(result) {
  const stderr = isObject(result) ? text(result.stderr) : undefined;
  const stdout = isObject(result) ? text(result.stdout) : undefined;
  const detail = (stderr ?? stdout ?? "")
    .trim()
    .replace(/^Error:\s*/i, "")
    .trim();
  return detail === "" ? `rex exited ${isObject(result) ? result.code : "without a status"}` : detail;
}

/**
 * The windows of a `session.view` body.
 *
 * `rex api call` prints the method's result body, whose `windows` is the list; a caller that
 * wraps the body under `result` is describing the same view, so both shapes read alike.
 *
 * Undefined is a body that is neither shape - an error body the CLI still printed with exit 0, or
 * some other method's answer. It must never be read as an empty session: "nothing is there" is the
 * one reading that would put a second pane over a live owner's pane.
 */
function windowsOf(body) {
  if (Array.isArray(body.windows)) return body.windows;
  const inner = body.result;
  if (isObject(inner) && Array.isArray(inner.windows)) return inner.windows;
  return undefined;
}

/**
 * Open the widget pane bridge. `exec(cmd, args)` is the only way out of this module.
 *
 * `command` is the renderer argv the caller resolved (this module deliberately does not know how
 * an interpreter is chosen) and `cwd` is what the block's program runs in; `label` and `bounds`
 * are the pane's identity and geometry. `warn` receives one human-readable line per failed
 * widget, never more.
 */
export function createPaneBridge(settings = {}) {
  const {
    exec,
    sessionId,
    windowId,
    command,
    cwd = process.cwd(),
    warn = () => {},
    label = "superpowers-widget",
    bounds = PANE_BOUNDS,
  } = settings;

  /** Our pane, once one exists: the ids that verify it and close it. */
  let own = null;
  /** A pane that could not be made. Nothing about that mends by asking again. */
  let abandoned = false;
  let warned = false;

  /** One warning per process: a status surface must not narrate a render loop. */
  function warnOnce(reason) {
    if (warned) return;
    warned = true;
    warn(`[superpowers] widget pane: ${reason}`);
  }

  /** Give up on the widget for this process, keeping the one line that says why. */
  function abandon(reason) {
    own = null;
    abandoned = true;
    warnOnce(reason);
  }

  /** One `rex api call`, as a body or as the reason there is none. Never a throw. */
  async function call(args) {
    let result;
    try {
      result = await exec(REX, args);
    } catch (error) {
      // The seam is documented as never rejecting; one that does still must not fail a workflow.
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
    if (!isObject(result) || result.code !== 0) return { ok: false, reason: reasonOf(result) };
    let parsed;
    try {
      parsed = JSON.parse(String(result.stdout));
    } catch {
      return { ok: false, reason: "the reply was not JSON" };
    }
    if (!isObject(parsed)) return { ok: false, reason: "the reply was not a JSON object" };
    return { ok: true, body: parsed };
  }

  /**
   * The session's windows, or undefined when Rex did not answer with a view.
   *
   * Only the windows leave here, so no caller can mistake an uninterpretable body for an empty
   * session and create a pane over one that is already up.
   */
  async function readView() {
    const reply = await call(["api", "call", "-s", sessionId, "session.view"]);
    if (!reply.ok) {
      warnOnce(`the view of ${sessionId} could not be read, so the widget was not drawn: ${reply.reason}`);
      return undefined;
    }
    const windows = windowsOf(reply.body);
    if (windows === undefined) {
      warnOnce(
        `the view of ${sessionId} carried no windows, so it was not read as an empty session and no widget was drawn`,
      );
    }
    return windows;
  }

  /** Every block labelled as the widget in OUR window, with the layer that holds it. */
  function labelledBlocks(windows) {
    const found = [];
    for (const window of windows) {
      if (!isObject(window) || window.window_id !== windowId) continue;
      for (const layer of Array.isArray(window.layers) ? window.layers : []) {
        if (!isObject(layer)) continue;
        const layerId = text(layer.layer_id);
        for (const block of Array.isArray(layer.blocks) ? layer.blocks : []) {
          if (!isObject(block) || block.label !== label) continue;
          const blockId = text(block.block_id);
          if (blockId !== undefined) found.push({ blockId, layerId });
        }
      }
    }
    return found;
  }

  function owner() {
    return { role: "owner", blockId: own.blockId, layerId: own.layerId };
  }

  /** Close one layer of ours; the answer, not the failure, is what the caller reports. */
  async function closeLayer(layerId) {
    const reply = await call([
      "api",
      "call",
      "-s",
      sessionId,
      "session.close_layer",
      JSON.stringify({ session_id: sessionId, layer_id: layerId }),
    ]);
    return reply.ok ? { closed: true } : { closed: false, reason: reply.reason };
  }

  /** Stand down: forget our pane and take it off the screen. */
  async function closeOwn() {
    const layerId = own?.layerId;
    own = null;
    if (layerId === undefined) return;
    const closed = await closeLayer(layerId);
    if (!closed.closed) warnOnce(`the widget's layer ${layerId} could not be closed: ${closed.reason}`);
  }

  /** One `session.new_layer` request in the caller's own window, unfocused, with a real command. */
  async function create() {
    const request = {
      session_id: sessionId,
      window_id: windowId,
      bounds,
      focus: false,
      layout: {
        block: {
          flavor: FLAVOR,
          label,
          options: {
            command,
            cwd,
            // The pane closes itself when its renderer ends, which is what makes a pane abandoned
            // by a hard-killed owner disappear instead of lingering as a dead widget.
            exit: { on_completion: true },
          },
        },
      },
    };
    const reply = await call(["api", "call", "-s", sessionId, "session.new_layer", JSON.stringify(request)]);
    if (!reply.ok) {
      abandon(`the widget pane could not be created: ${reply.reason}`);
      return undefined;
    }
    const layerId = text(reply.body.layer_id);
    const blockIds = Array.isArray(reply.body.block_ids) ? reply.body.block_ids : [];
    const blockId = text(blockIds[0]);
    if (layerId === undefined) {
      abandon("the widget pane was created without a layer id, so nothing could verify or close it");
      return undefined;
    }
    if (blockId === undefined) {
      // The layer exists and its renderer is already running, and no id names the block it runs
      // in. Closing it is the only honest answer: nobody can ever verify or watch it.
      const closed = await closeLayer(layerId);
      abandon(
        closed.closed
          ? "the widget pane was created without a block id and was closed again"
          : `the widget pane was created without a block id and could not be closed: ${closed.reason}`,
      );
      return undefined;
    }
    return { layerId, blockId };
  }

  /**
   * Create a pane, then verify it against a second read of the view.
   *
   * The create's own word is not enough: another process may have created one in the same
   * instant, and only the view shows both. A pane that is already gone from that read means the
   * renderer exited instead of drawing, which no further attempt will fix.
   */
  async function claimByCreate() {
    // A block whose options carry no command starts an interactive shell over the user's tab,
    // which is a far worse outcome than a missing widget.
    if (!Array.isArray(command) || command.length === 0) {
      abandon("no renderer command was given, so the pane was not created");
      return SILENT;
    }
    const created = await create();
    if (created === undefined) return SILENT;
    own = created;

    const windows = await readView();
    // The view cannot be re-read this instant. Keep the pane the server just named and let the
    // next assert re-read: nothing is closed on the strength of an answer that never arrived.
    if (windows === undefined) return owner();

    const seen = labelledBlocks(windows);
    if (!seen.some((block) => block.blockId === created.blockId)) {
      // The renderer exited instead of drawing, so nothing here will ever verify this layer: close
      // it rather than leave it floating over the tab with no process holding its id. A create that
      // failed this way says the renderer cannot start, which no further attempt will fix.
      const closed = await closeLayer(created.layerId);
      abandon(
        closed.closed
          ? `the widget pane was gone from ${windowId} as soon as it was created; its layer was closed again and the widget is off`
          : `the widget pane was gone from ${windowId} as soon as it was created, and its layer could not be closed: ${closed.reason}`,
      );
      return SILENT;
    }
    const rivals = seen.filter((block) => block.blockId !== created.blockId);
    if (rivals.length === 0) return owner();

    // Two panes carry the label. The larger id gives way, so exactly one survives.
    const winner = seen.reduce((left, right) => (right.blockId < left.blockId ? right : left));
    if (winner.blockId === created.blockId) return owner();
    await closeOwn();
    return SILENT;
  }

  /**
   * Re-assert ownership from a view we already have: ours and alone means still the owner, a
   * foreign labelled block means stand down, and ours gone means claim the window again.
   */
  async function claimFrom(windows) {
    const here = labelledBlocks(windows);
    if (here.some((block) => block.blockId !== own?.blockId)) {
      await closeOwn();
      return SILENT;
    }
    if (own !== null && here.some((block) => block.blockId === own.blockId)) return owner();
    return claimByCreate();
  }

  return {
    /**
     * `{ role: "owner", blockId, layerId }` when this process owns the tab's widget, `{ role:
     * "silent" }` when it must draw nothing — because another process owns it, or because the
     * widget is not available here at all.
     */
    async claim() {
      if (abandoned) return SILENT;
      const windows = await readView();
      if (windows === undefined) return SILENT;
      return claimFrom(windows);
    },

    /**
     * The same answer, re-derived before every render: a pane that vanished is re-claimed, and a
     * foreign widget in our window takes the tab back.
     */
    async assert() {
      if (abandoned) return SILENT;
      const windows = await readView();
      // A read that failed says nothing new about our pane, so it is neither closed nor
      // duplicated on no evidence — we keep rendering into the pane we have.
      if (windows === undefined) return own === null ? SILENT : owner();
      return claimFrom(windows);
    },
  };
}
