// Who owns the widget pane in this Rex tab?
//
// One widget per Rex WINDOW (the tab), never per pi process: several processes share a window —
// the root session, extra splits, and every subagent, each a real pi process that loads this
// extension — and only one of them may own the pane. The rest draw nothing at all.
//
// The pane is the registry, so ownership is asked of Rex rather than of a lockfile: before
// creating anything, read `session.view` and ask whether THIS window already holds a block whose
// label starts with `Superpowers: `. Found means silent — no create, no `bd`, nothing drawn.
// Nothing found means create one and then re-read the view, because two processes can both find
// nothing and both create. The check runs again before every render (`assert()`), so a pane lost
// to a crash comes back on the next trigger and a duplicate stands down on the next trigger.
//
// The label is the pane's title — `Superpowers: <topic>` — and a prefix rather than an exact
// string, because the topic is the one thing two processes in a tab do not share. Owners of the
// same pane can disagree about everything after the prefix and still agree that it is there.
//
// Three rules, each for a different moment:
//   mayOwn           the read-only half of the question, asked before a process binds anything:
//                    a widget already in this window is another process's, and a process that
//                    will not draw has no business spending `bd` queries on it. Creates nothing,
//                    so the pane is born on the first frame there is something to show.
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
//
// The frame half below is the other direction. The owner renders the widget's rows with the
// live pi theme and writes the finished ANSI lines into frame.json; the pane paints those bytes
// and knows nothing about beads or colour. Three facts about that pane drive the frame shape:
//   seq    the pane suppresses a repaint when the frame JSON is byte-identical, so every publish
//          has to move it - which is also how a forced repaint is asked for;
//   cols   the pane clamps to the narrower of the frame's cols and its own width, so cols is the
//          width the lines were actually rendered to, not a copy of what the pane last said;
//   pid    the owner's real pid, because a pane that finds it gone closes itself rather than
//          staying on screen as a widget whose owner no longer exists.
// The one failure this half absorbs is a state directory it cannot write: one warning, then
// silence, because a status surface must never cost the workflow it reports on. A pane's height
// is solved rather than scaled - fractional bounds do not map to rows proportionally - and a
// resize that never reports is a failed calibration, never an endless wait.
//
// A pane lives only while there is something to show. `retire()` says goodbye, closes the layer
// and deletes its frame, so a widget with nothing to report leaves the tab instead of sitting
// there blank; the next frame with a row claims a fresh pane, which is the ordinary create. Two
// things have to be handed back for that comeback to work, and neither shows up until the pane
// really is re-created: the geometry watch (`open()` starts it on its first call only, so a feed
// left stopped would leave the new pane deaf) and the height calibration measures from
// (`create()` puts every layer at `bounds`, so the dead pane's solved height is not where the new
// one is).
import { mkdirSync, watch } from "node:fs";
// The temp dir the default `tmpdir` setting derives from: every caller passes one, but a bridge
// opened without it still has to work, so the default is part of the factory's contract.
import { tmpdir as systemTempDir } from "node:os";
import { MAX_HEIGHT, PANE_BOUNDS, PANE_ROWS, solveHeightFraction } from "./pane-layout.mjs";
import {
  FRAME_FILE,
  FRAME_VERSION,
  GEOMETRY_FILE,
  readGeometry,
  removeFrame,
  removeGeometry,
  stateDir,
  writeFrame,
} from "./pane-protocol.mjs";

const REX = "rex";
/** The registry key: a widget is any block in our window whose label starts with this prefix. */
export const WIDGET_LABEL_PREFIX = "Superpowers: ";
// At api_revision 11 this is the only flavor a pane can be: a terminal, drawn by a program we
// start with `options.command`. There is no custom-UI block.
const FLAVOR = "com.superlogical.terminal.shell";

/** How long a calibration resize may take to report its new size before it counts as failed. */
const GEOMETRY_TIMEOUT = 2000;

/** Not the owner: create nothing, close nothing, draw nothing. */
const SILENT = Object.freeze({ role: "silent" });

/**
 * What the pane is called before any frame has named it: the prefix and one word.
 *
 * The bare PREFIX - trailing space and all - cannot be the birth label even though it is the
 * registry key itself, because Rex trims whitespace from both ends of the label it is sent: a
 * create that asked for `"Superpowers: "` would be stored as `"Superpowers:"`, which
 * `labelledBlocks`'s `startsWith(labelPrefix)` does not accept - so the ordinary verification
 * read would report this process's own pane as gone and abandon the widget, on the first frame
 * of every session. The wiring names the pane before it claims the tab (`setLabel`), so this is
 * only what a caller that publishes without a title is born under, and it still trims to a
 * widget's name.
 */
function birthLabel(labelPrefix) {
  return `${labelPrefix}widget`;
}

/** Rex caps a block label at 128 characters, so a title is clamped to that before it is sent. */
const LABEL_MAX = 128;

/**
 * True when `label` names a topic of its own, rather than the prefix and nothing else.
 *
 * A molecule whose topic is not known yet titles as the bare prefix, and that is exactly the
 * shape `setLabel` refuses: Rex's trim would store it as the registry key minus its trailing
 * space, which no process can see. Refusing it is right, and asking for it was a mistake worth
 * no warning - so the two callers that offer a title (the wiring, before the claim that may
 * create the pane, and `publish`, with the topic the frame was rendered for) both skip it
 * rather than spend the process's one line on a rename nobody asked for.
 */
export function namesTopic(label, labelPrefix = WIDGET_LABEL_PREFIX) {
  return String(label).trim() !== labelPrefix.trim();
}

function isObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value) {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/**
 * True when a failed close says the layer was already gone.
 *
 * Rex answers a close of a layer it no longer has with a not-found error, and that is the
 * ordinary state of a stand-down: our pane died, a foreign block took the tab, and the layer we
 * meant to take down is off the screen already. That is the one thing a stand-down asks for.
 */
function isAlreadyGone(reason) {
  return /not[ _-]?found|does not exist|no such (?:layer|block)/i.test(String(reason ?? ""));
}

/** One error, as the single line a user should see. */
function messageOf(error) {
  return error instanceof Error ? error.message : String(error);
}

/** A positive whole count from a state file, or undefined: values there arrive as text too. */
function countOf(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

function reportKey(geometry) {
  return JSON.stringify(geometry);
}

/**
 * A title as Rex will accept it: its block labels are capped at 128 characters.
 *
 * The clamp is ours rather than Rex's, so an overlong topic never makes the create or the
 * relabel fail. The ellipsis says the text was cut, which a silent truncation would not.
 */
function clampLabel(label) {
  const chars = Array.from(label);
  return chars.length <= LABEL_MAX ? label : `${chars.slice(0, LABEL_MAX - 1).join("")}…`;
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
 * an interpreter is chosen) and `cwd` is what the block's program runs in; `labelPrefix` and
 * `bounds` are the pane's identity and geometry. `warn` receives one human-readable line per
 * failed widget, never more.
 */
export function createPaneBridge(settings = {}) {
  const {
    exec,
    sessionId,
    windowId,
    command,
    cwd = process.cwd(),
    warn = () => {},
    labelPrefix = WIDGET_LABEL_PREFIX,
    bounds = PANE_BOUNDS,
    // The owner's real pid, which the pane uses to notice it has outlived its owner: a frame
    // that carries a made-up one would keep a dead widget on the tab.
    pid = process.pid,
    tmpdir = systemTempDir(),
    onGeometry = () => {},
    geometryTimeout = GEOMETRY_TIMEOUT,
  } = settings;

  /**
   * The name the pane carries: its title, until a frame with a topic renames it.
   *
   * Born under `birthLabel` rather than under the bare prefix, because Rex trims the label it is
   * sent and the trimmed prefix matches no registry key: see that function.
   */
  let currentLabel = birthLabel(labelPrefix);
  /**
   * The renames this bridge has asked for, in the order they were asked for them.
   *
   * A relabel is a `rex` call of its own, so two frames in one tick would otherwise race: both
   * leave before either reply arrives, and Rex may apply the older one last - the pane then
   * shows a title `currentLabel` has already moved past, and re-publishing the newer one sends
   * nothing. Chaining each rename behind the one before it makes the last title asked for the
   * last one sent.
   */
  let relabelChain = Promise.resolve();
  /** Our pane, once one exists: the ids that verify it and close it. */
  let own = null;
  /** A pane that could not be made. Nothing about that mends by asking again. */
  let abandoned = false;
  let warned = false;

  /** Where this owner's frames live: one directory per (window, pid), so no pane reads another's. */
  const statePath = stateDir(tmpdir, windowId, pid);
  /**
   * "new" until the directory has been made, then "ready" or "unusable" - and "new" again after
   * `retire()`, which returns the feed to its unopened state so the next pane re-arms the watch.
   */
  let dirState = "new";
  /** Frame numbers, monotonic: the pane repaints only a frame whose bytes changed. */
  let seq = 0;
  /** The height fraction the pane is at, as far as this bridge knows. */
  let height = Number(bounds[3]);
  let watcher = null;
  let watching = false;
  let closed = false;
  /** Callers waiting for the pane to report a size other than the one they measured. */
  const waiters = new Set();
  /**
   * The last report the owner was told about, so one report is one re-render. A re-claimed pane
   * is a fresh process whose geometry counter starts again, so reports are compared as they are
   * written rather than by their `seq`.
   */
  let reported = null;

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

  /** Every block whose label is a widget's, in OUR window, with the layer that holds it. */
  function labelledBlocks(windows) {
    const found = [];
    for (const window of windows) {
      if (!isObject(window) || window.window_id !== windowId) continue;
      for (const layer of Array.isArray(window.layers) ? window.layers : []) {
        if (!isObject(layer)) continue;
        const layerId = text(layer.layer_id);
        for (const block of Array.isArray(layer.blocks) ? layer.blocks : []) {
          // The prefix, not an exact label: two processes in one tab name different topics.
          if (!isObject(block) || typeof block.label !== "string") continue;
          if (!block.label.startsWith(labelPrefix)) continue;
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

  /**
   * Give the pane its name: the human reads the block's label as its title.
   *
   * Called by the caller BEFORE it claims the tab (the wiring does it with the frame it is about
   * to draw), so the pane a claim creates is already born titled - which is what keeps it out of
   * the bare-prefix shape Rex's trim would ruin (see `birthLabel`). Called again from `publish`
   * with the topic the frame was rendered for, so a title that arrives after the claim renames
   * the live block. One call per change - a repeated title is not a relabel - and a refused
   * relabel costs one warning and leaves the old title on screen, because a status surface that
   * stops drawing over its own name would be the worse failure.
   *
   * A title whose TRIMMED form does not carry the prefix is refused outright: the label IS the
   * registry key, Rex trims whitespace from both ends of what it is sent, so writing one would
   * rename our own block out of the key - and the next `assert()` would find no widget in this tab
   * and claim a second one, the duplicate this module exists to prevent. The trim is part of the
   * test because it is part of what Rex stores: `"Superpowers: "` alone is a title whose stored
   * form matches no key.
   */
  function setLabel(label) {
    const next = clampLabel(label);
    if (!next.trim().startsWith(labelPrefix)) {
      warnOnce(
        `the widget's title ${JSON.stringify(next)} does not carry ${JSON.stringify(labelPrefix)} once trimmed, so the pane was not renamed`,
      );
      return;
    }
    if (next === currentLabel) return;
    // What `currentLabel` says right now, which is what a refused relabel puts back: see `rename`.
    // It is not necessarily a name this pane has ever worn - the title before this one may itself
    // be an in-flight rename Rex has not confirmed, so `previous` can be a name the pane never got.
    const previous = currentLabel;
    currentLabel = next;
    const blockId = own?.blockId;
    if (blockId === undefined) return;
    rename(blockId, previous, next);
  }

  /**
   * Queue one rename behind every rename asked for before it, so the last title asked for wins.
   *
   * A relabel is its own `rex` call, and two frames published in the same tick would otherwise
   * have both in flight at once: Rex could apply the older one last, leaving the pane showing a
   * title `currentLabel` had already moved past - and the newer title would then send nothing,
   * because it is what `currentLabel` already says. The chain is the whole fix: each rename
   * starts when the one before it has answered.
   *
   * A refused rename puts `previous` back, which is `currentLabel` as it stood when this title was
   * asked for. That is not necessarily a name the pane has ever worn: a title asked for while this
   * one was in flight was never confirmed either, so two refusals in a row can restore a name the
   * pane never had. What the restore is for is narrower than that: without it, `currentLabel` would
   * stay ahead of the pane for the life of the process and the next publish of the same title would
   * send nothing - so the one thing a failure must not do is look like a success that already
   * happened. Only the newest answer speaks for the label: a later title asked for while this one
   * was in flight has already moved past both names.
   *
   * The chain must not be able to wedge. `call` is throw-free, but the one line a refusal produces
   * goes on to the caller's `warn`, which is not, and a rejected `relabelChain` would drop every
   * rename asked for afterwards, silently, for the life of the process. A throw is read as the
   * refusal it accompanies: it says the title was not set, which is exactly what the restore above
   * wants to hear.
   */
  function rename(blockId, previous, label) {
    relabelChain = relabelChain.then(async () => {
      let set = false;
      try {
        set = await relabel(blockId, label);
      } catch {
        set = false;
      }
      if (!set && currentLabel === label) currentLabel = previous;
    });
  }

  /**
   * One `session.set_block_label`: the live pane's new title.
   *
   * `call` never throws, so the only throw of its own is the caller's `warn` going up from the
   * refusal line - and `rename`, its one caller, reads a throw as the refusal it is.
   */
  async function relabel(blockId, label) {
    const reply = await call([
      "api",
      "call",
      "-s",
      sessionId,
      "session.set_block_label",
      JSON.stringify({ session_id: sessionId, block_id: blockId, label }),
    ]);
    if (reply.ok) return true;
    warnOnce(`the widget's title could not be set: ${reply.reason}`);
    return false;
  }

  /** Stand down: forget our pane and take it off the screen. */
  async function closeOwn() {
    const layerId = own?.layerId;
    own = null;
    if (layerId === undefined) return;
    const closed = await closeLayer(layerId);
    // A layer that is already gone is closed as far as this process is concerned, so it never
    // spends the process's one warning: "our pane died and something else took the tab" is not
    // a failure worth a word.
    if (!closed.closed && !isAlreadyGone(closed.reason)) {
      warnOnce(`the widget's layer ${layerId} could not be closed: ${closed.reason}`);
    }
  }

  /**
   * Forget the size report a pane that is no longer here wrote.
   *
   * `calibrate()` pairs the height this bridge believes the pane is at with the rows on disk, so a
   * report that outlives its pane is a line through a point the new pane was never at - and the rows
   * it then settles at are what later passes take for the pane's own, so the wrong row count is for
   * good. The dedupe key goes with the file: a fresh renderer's first report can be byte-identical
   * to the dead one's - a comeback at the same bounds is exactly that - and a key left set would
   * swallow it, so the owner would never repaint at the pane it just made.
   *
   * Two callers, one hand-back: `retire()` says goodbye and `create()` makes a pane whose
   * predecessor may not have said anything at all (a crashed renderer, a human closing the pane).
   * A file that is already gone is the ordinary case, not a failure.
   */
  function forgetGeometry() {
    try {
      removeGeometry(statePath);
    } catch (error) {
      warnOnce(
        `the widget's ${GEOMETRY_FILE} could not be removed, so the next pane would be calibrated against a dead pane's rows: ${messageOf(error)}`,
      );
    }
    reported = null;
  }

  /** One `session.new_layer` request in the caller's own window, unfocused, with a real command. */
  async function create() {
    // Every new layer is made at `bounds`, whatever height the pane before it was solved to.
    // `calibrate()` measures from the height this bridge believes the pane is at, so a comeback
    // that kept the retired pane's solved height would solve a line from a point the pane is not
    // at - a realistic slope lands that on the minimum, a pane one or two rows tall.
    height = Number(bounds[3]);
    // And the report the pane before it left behind goes now, before the layer exists: this is the
    // one place both comebacks pass through, and a pane that vanished without a `retire()` - a
    // renderer crash, the human closing the floating pane - litters one that the next calibration
    // would read as this pane's own size.
    forgetGeometry();
    const request = {
      session_id: sessionId,
      window_id: windowId,
      bounds,
      focus: false,
      layout: {
        block: {
          flavor: FLAVOR,
          label: currentLabel,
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
    // The renderer is launched into this directory and reports its size there as it starts, so
    // the directory is made before the pane exists rather than being raced by it.
    // An unusable state directory is final: a pane whose renderer dies on its first write would
    // paint a stack trace in the user's tab, which is worse than no widget at all.
    if (!open()) {
      abandon(`the widget's state directory ${statePath} could not be made, so no pane was created`);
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

  // ---------- the feed: finished ANSI lines out, the pane's reported size in ----------

  /**
   * Make the state directory and start watching it, once.
   *
   * The pane is launched into this directory, so it exists before the renderer starts rather than
   * being raced by it. A failure here is final for this process: a directory that cannot be
   * written will not become writable mid-session, and retrying it every render would fill the
   * log with one line per turn. Returns whether the feed can be written to.
   */
  function open() {
    if (dirState !== "new") return dirState === "ready";
    try {
      mkdirSync(statePath, { recursive: true });
    } catch (error) {
      dirState = "unusable";
      warnOnce(`the widget's state directory ${statePath} could not be made: ${messageOf(error)}`);
      return false;
    }
    dirState = "ready";
    watchGeometry();
    return true;
  }

  /**
   * Watch the state directory for the pane's own reports.
   *
   * The pane writes geometry.json on start and on every SIGWINCH, and nothing else in the system
   * says how big a block really is: this watch is what paces a calibration and what tells the
   * owner to re-render at a new width.
   */
  function watchGeometry() {
    if (watching) return;
    watching = true;
    try {
      watcher = watch(statePath, (_event, filename) => {
        if (filename && filename !== GEOMETRY_FILE) return;
        reportGeometry();
      });
      // A status surface must not be the reason a pi process stays alive.
      watcher.unref?.();
      // An unhandled 'error' event would end the host process, which a widget may never do.
      watcher.on("error", (error) => warnOnce(`the widget's size could no longer be watched: ${messageOf(error)}`));
    } catch (error) {
      warnOnce(`the widget's size could no longer be watched: ${messageOf(error)}`);
    }
  }

  /** One geometry report: release anyone waiting for it, then let the owner re-render at it. */
  function reportGeometry() {
    let geometry;
    try {
      geometry = readGeometry(statePath);
    } catch (error) {
      // An unreadable geometry file (a broken state directory, not a missing one) is reported
      // once and then left alone: a throw here would land in the host process's fs.watch.
      warnOnce(`the widget's size could not be read: ${messageOf(error)}`);
      return;
    }
    // Nothing readable: a half-written file, or one the pane has not finished moving into place.
    // There is no size to report yet, so nobody is waiting for this.
    if (geometry === null) return;
    const key = reportKey(geometry);
    for (const waiter of [...waiters]) {
      if (key !== waiter.before) release(waiter, geometry);
    }
    // One re-render per report: the watch sees a write and its rename as separate events, and a
    // report that says the size the last one said is not a size the widget can draw differently.
    if (key === reported) return;
    reported = key;
    try {
      onGeometry(geometry);
    } catch (error) {
      // A re-render that fails is the owner's business to report; it must not break the watch.
      warnOnce(`the widget could not be re-rendered at the pane's new size: ${messageOf(error)}`);
    }
  }

  /** Hand one waiter its answer: a geometry, or null when the wait ran out. */
  function release(waiter, geometry) {
    waiters.delete(waiter);
    clearTimeout(waiter.timer);
    waiter.resolve(geometry);
  }

  /**
   * The next geometry the pane reports that differs from `before`, or null when none arrives in
   * time.
   *
   * A resize that is never answered is a failed calibration, not an endless wait: the pane's
   * report arrives on its own schedule, and a pane that died mid-calibration would otherwise
   * park the render that asked for it.
   */
  function nextGeometry(before) {
    const now = readGeometry(statePath);
    if (now !== null && reportKey(now) !== before) return Promise.resolve(now);
    return new Promise((resolve) => {
      const waiter = { before, resolve, timer: undefined };
      waiter.timer = setTimeout(() => release(waiter, null), geometryTimeout);
      waiters.add(waiter);
    });
  }

  /** Stop watching the directory, and release every wait that will never be answered. */
  function stopWatching() {
    try {
      watcher?.close();
    } catch {
      // Already gone: closing a watcher twice is not a failure worth a word.
    }
    watcher = null;
    // The feed is unopened again, so a pane that comes back re-arms the watch: `open()` starts
    // the watcher on its first call only, and a stopped watcher still marked as started would
    // leave the next pane's reports unheard for the rest of the session.
    watching = false;
    for (const waiter of [...waiters]) release(waiter, null);
  }

  /**
   * How many columns the pane last reported, or null before it reports anything.
   *
   * A geometry file that cannot be read is no width at all - the caller then renders at the
   * fallback width and the pane clamps it - so a broken state directory never throws into the
   * render path from here. The one warning for that directory is reportGeometry's.
   */
  function width() {
    try {
      return countOf(readGeometry(statePath)?.cols) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * Write one frame into the state directory.
   *
   * This is the feed's only warning budget and the one place a filesystem error is absorbed: a
   * state directory that cannot be written says so once and is a silent no-op from then on,
   * because the workflow the widget reports on must not stop for the widget.
   */
  function safeWrite(write) {
    if (closed || !open()) return false;
    try {
      write();
      return true;
    } catch (error) {
      dirState = "unusable";
      warnOnce(`the widget's state directory ${statePath} could not be written: ${messageOf(error)}`);
      return false;
    }
  }

  /**
   * Publish one frame.
   *
   * `seq` moves on every publish because the pane suppresses a repaint whose frame is
   * byte-identical, so a repeated frame would be a frame the human never sees - and a forced
   * repaint is asked for by bumping it. `cols` is the width these lines were rendered to, so the
   * pane can clamp a stale, too-wide frame instead of wrapping it.
   */
  function publishFrame(lines, close) {
    seq += 1;
    const frame = { version: FRAME_VERSION, seq, cols: width(), pid, close, lines };
    safeWrite(() => writeFrame(statePath, frame));
  }

  /**
   * One `session.resize_layer`: the layer the caller captured to a new height, keeping its x, y
   * and width.
   *
   * The layer id is an argument, not read from `own` here: a stand-down can happen while this
   * request is in flight, and a request that names the id it meant to move is honest even then.
   */
  async function resizeLayer(layerId, to) {
    const reply = await call([
      "api",
      "call",
      "-s",
      sessionId,
      "session.resize_layer",
      JSON.stringify({ session_id: sessionId, layer_id: layerId, bounds: [bounds[0], bounds[1], bounds[2], to] }),
    ]);
    if (!reply.ok) return false;
    // Only while we still hold that layer: a stand-down or a re-created pane during the request
    // means `height` now describes a layer this process no longer has, and a later calibration
    // would probe from it.
    if (own?.layerId === layerId) height = to;
    return true;
  }

  /**
   * Twice the current height: far enough from the first measurement to show the slope, and still
   * a bounds Rex will accept - inside the window and not shading the whole tab while it measures.
   */
  function probeHeight() {
    const room = 1 - Number(bounds[1] ?? 0);
    return Math.min(MAX_HEIGHT, room, height * 2);
  }

  /**
   * Solve the pane's height so it shows exactly PANE_ROWS rows, and answer the row count the
   * pass left the pane at (null when it could not solve one).
   *
   * Fractional bounds do not map to rows proportionally, so the height is measured twice and the
   * line through those points is solved for the target: one probe resize, one solved resize, and
   * never a search. The third measurement - the rows the solved height really gives - is what
   * lets the caller tell its own resizes apart from a window that moved: a pane already at the
   * rows a pass settled at is not solved again. A refused resize or a report that never arrives
   * ends the calibration where it is - the widget is still on screen at some height, which is not
   * worth a warning, and a Rex that refuses bounds would otherwise warn on every window resize
   * for the rest of the session.
   */
  async function calibrate() {
    if (own === null || closed) return null;
    // The layer this calibration is about, captured before the first await: the pane can stand
    // down while we are parked for a report (a re-render whose assert() finds a foreign block),
    // and no layer but this one may be resized on this pass.
    const layerId = own.layerId;
    const first = readGeometry(statePath);
    const firstRows = countOf(first?.rows);
    // Nothing measured yet: the pane reports its size as it starts, so this is the next trigger's
    // business rather than something to wait for here.
    if (firstRows === undefined) return null;

    // The height the first measurement was taken at, taken before any resize moves it.
    const from = height;
    const probe = probeHeight();
    if (!(await resizeLayer(layerId, probe))) return null;
    const second = await nextGeometry(reportKey(first));
    // Either the pane was taken down while we waited, or the pane we are calibrating was replaced:
    // both are an ordinary end to this pass, and neither is a reason to throw into a workflow.
    if (closed || own?.layerId !== layerId) return null;
    const secondRows = countOf(second?.rows);
    if (secondRows === undefined) return null;

    const solved = solveHeightFraction(
      { height: from, rows: firstRows },
      { height: probe, rows: secondRows },
      PANE_ROWS,
    );
    // Two measurements with the same row count describe no line, so there is nothing to solve and
    // the height the probe landed on stands - the pane did not change size visibly either way.
    if (solved === null) return secondRows;
    if (!(await resizeLayer(layerId, solved))) return null;
    // What the solved height actually gave. A report that never comes back leaves the caller with
    // the measurement it already had, which is the closest honest answer to "where is it now".
    const third = await nextGeometry(reportKey(second));
    return countOf(third?.rows) ?? secondRows;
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

    /**
     * Whether this process may take the tab's widget: a read-only `session.view` check.
     *
     * A widget already in this window belongs to somebody else, and a process that may not own
     * one has no business spending `bd` queries on it. Nothing is created, closed or drawn here:
     * the pane is born on the first frame there is something to show, not at pi startup.
     */
    async mayOwn() {
      if (abandoned) return false;
      if (own !== null) return true;
      const windows = await readView();
      if (windows === undefined) return false;
      return labelledBlocks(windows).length === 0;
    },

    /** The per-pid directory this owner's frames live in. Made on first use. */
    get dir() {
      open();
      return statePath;
    },

    /** The width the pane last reported, or null before it has reported anything. */
    width,

    /**
     * Show `lines` in the pane, titled `title` when the frame knows one.
     *
     * The title is offered before the frame is written, so a pane created by this frame is born
     * with it - but renaming a live pane is a `rex` call of its own: it can land after the paint,
     * and it can be refused, in which case the old name stays. A frame that carries no title keeps
     * that name too, so a render that forgot to pass a topic never leaves the pane nameless.
     *
     * A title that is the bare prefix is no title: the molecule has no topic yet, and asking for
     * that name would be refused as the label Rex's trim takes out of the registry - so it is
     * skipped here, silently, rather than spending the process's one warning on it. This is the
     * guard's home: `publish` is the call that names the pane with the topic it drew for.
     *
     * An empty `lines` is not a publish at all. A pane is born on the first frame that has a row,
     * so nothing is written, no state directory is made, and a title is not even looked at: a
     * widget with nothing to show is what `retire()` is for. A caller that wants the title on the
     * pane BEFORE it is created says so with `setLabel`.
     */
    publish(lines, title) {
      if (!Array.isArray(lines) || lines.length === 0) return;
      const name = text(title);
      if (name !== undefined && namesTopic(name, labelPrefix)) setLabel(name);
      publishFrame(lines, false);
    },

    /**
     * Name the pane before there is a frame to name it with.
     *
     * The wiring calls this with the topic it is about to draw, SYNCHRONOUSLY, before the claim
     * that may create the pane: `create()` writes `currentLabel` as the block's label, and a
     * create that ran first would be born under `birthLabel` and then need a relabel to be named
     * at all. Naming first makes the pane the claim makes the titled one, and leaves the relabel
     * to the frames that change the topic. It records the name when this bridge owns nothing and
     * relabels when it does, so both orders of the two calls end in one label.
     */
    setLabel,

    /**
     * Take the pane down because there is nothing to show, and leave the bridge able to make the
     * next one.
     *
     * The order is the promise: the goodbye frame ends the pane on screen by itself even if the
     * close below is lost on the way, and the layer is closed as well because a pane that leaves
     * must not depend on the renderer being healthy. The feed then goes back to its unopened
     * state, so the pane that comes back is watched and calibrated like the first one, and both
     * files it left are deleted - a fresh renderer reads `frame.json` as it starts, so a
     * `close: true` frame left behind would end the new pane the instant it was born, and a
     * `geometry.json` left behind is the dead pane's size where the new one's is not yet known.
     *
     * Retiring is not abandoning: `own` is dropped and nothing is latched, so the next `assert()`
     * finds no prefixed block in this window and claims the tab again. Never a throw, and no
     * timer: how long a widget waits before retiring is the wiring's business.
     */
    async retire() {
      // A pane this process never owned is not one to say goodbye to: the frame would land in a
      // dead per-pid directory and make one on the way out.
      if (own === null) return;
      publishFrame([], true);
      await closeOwn();
      stopWatching();
      dirState = "new";
      // `frame.json` is the one file the retire has to remove itself: it carries `close: true`, and a
      // fresh renderer reads it as it starts and ends on it. The dead pane's size report is the same
      // hand-back `create()` performs, because a retire is only one of the two ways a pane comes
      // back - and the next calibration must not read this pane's rows either way.
      try {
        removeFrame(statePath);
      } catch (error) {
        warnOnce(
          `the widget's ${FRAME_FILE} could not be removed, so the next pane would die on it: ${messageOf(error)}`,
        );
      }
      forgetGeometry();
    },

    /**
     * Say goodbye, then take the layer down.
     *
     * The goodbye frame ends the pane by itself even if the close below is lost on the way, and
     * the pane is not written to again afterwards: a later frame would repaint a pane that is
     * already on its way out.
     */
    async close() {
      if (closed) return;
      // A pane this process never owned is not one to say goodbye to: the frame would land in a
      // dead per-pid directory and make one on the way out.
      if (own === null) {
        closed = true;
        stopWatching();
        return;
      }
      publishFrame([], true);
      closed = true;
      stopWatching();
      await closeOwn();
    },

    /** Two resizes, no search: measure, probe, solve for PANE_ROWS rows. */
    calibrate,
  };
}
