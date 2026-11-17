// The widget pane: the program a Rex floating block runs. It knows nothing about beads, pi or
// molecules - the owner renders the widget's lines with the live theme and writes them to
// frame.json; this process only paints those bytes (see pane-protocol.mjs for the file format).
//
// Two directions, two reasons:
//   frame.json    owner -> pane. Read on every fs.watch event; `close: true` ends the pane.
//   geometry.json pane -> owner. Nothing in Rex reports a block's cell size, so the only cell
//                 metrics in the system come from here: written on start and on every SIGWINCH.
//
// It also refuses to outlive its owner. The owner can die without a goodbye frame (a kill, a
// crash), and `exit.on_completion` only closes the block when this program actually exits - so a
// slow timer checks the last frame's pid and ends the pane with an honest last line.
//
// Plain ESM with nothing outside node: and this package's own pane modules - the state protocol,
// the layout arithmetic and the cell width - because the block runs it with whatever interpreter
// the owner resolved (see pane-runtime.mjs).
import { watch } from "node:fs";
import { pathToFileURL } from "node:url";
import { PANE_FALLBACK_COLS } from "./pane-layout.mjs";
import { FRAME_VERSION, readFrame, writeGeometry } from "./pane-protocol.mjs";
import { displayWidth } from "./text-width.mjs";

// The width the pane paints at when it cannot count its terminal: the same number the owner
// renders to before this program has reported a size, so neither side guesses differently.
const DEFAULT_COLS = PANE_FALLBACK_COLS;
const DEFAULT_ROWS = 12;
// The design's answer, not a knob to rediscover: a stale widget is worth noticing within a few
// seconds, and one liveness check per five seconds costs nothing.
const DEFAULT_POLL = 5000;
const CLEAR_HOME = "\u001b[H\u001b[2J";
const SESSION_ENDED = "Superpowers: session ended";

/** A positive whole number, or undefined: flags, env vars and frame fields all arrive as text. */
function count(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : undefined;
}

/** `--state <dir> [--cols <n>] [--rows <n>] [--poll <ms>]`; unknown flags are ignored. */
function parseArgv(argv) {
  const opts = { poll: DEFAULT_POLL };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === "--state") opts.state = value;
    else if (flag === "--cols") opts.cols = count(value);
    else if (flag === "--rows") opts.rows = count(value);
    else if (flag === "--poll") opts.poll = count(value) ?? DEFAULT_POLL;
    else continue;
    i += 1;
  }
  return opts;
}

// The escapes a themed line arrives with: CSI (SGR colour), OSC (hyperlinks, titles) terminated
// by BEL or ST, and the two-byte forms. They take no cells.
// biome-ignore lint/suspicious/noControlCharactersInRegex: an ANSI escape is a control character by definition
const ANSI_AT = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/y;

/**
 * Cut one line to `cols` displayed cells, leaving every escape byte as the owner wrote it.
 * Measured with the package's own displayWidth, so a CJK or emoji glyph costs two cells and a
 * colour code costs none - clamping by characters or by bytes would both cut the wrong place.
 */
function clampLine(line, cols) {
  const text = String(line);
  let out = "";
  let used = 0;
  let i = 0;
  while (i < text.length) {
    ANSI_AT.lastIndex = i;
    const escapeMatch = ANSI_AT.exec(text);
    if (escapeMatch) {
      out += escapeMatch[0];
      i += escapeMatch[0].length;
      continue;
    }
    const ch = String.fromCodePoint(text.codePointAt(i));
    const width = displayWidth(ch);
    // Characters past the budget are dropped but a reset after them is still emitted, so a cut
    // line cannot leave the pane's terminal stuck in whatever colour the cut fell inside.
    if (used + width <= cols) {
      out += ch;
      used += width;
    }
    i += ch.length;
  }
  return out;
}

/**
 * Run the pane until the owner says goodbye. `io` carries the stdout, the size and the exit so
 * the whole program can be driven in-process; the top-level call below supplies the real ones.
 * Returns `{ stop() }`, which is how a caller (or a test) shuts it down without a frame.
 */
export function main(argv, io) {
  const opts = parseArgv(argv);
  const dir = opts.state;
  if (!dir) throw new Error("widget-pane: --state <dir> is required");

  // Read on every use, never captured: SIGWINCH moves the terminal under a running pane.
  const cols = () => count(opts.cols) ?? count(io.columns) ?? count(process.env.COLUMNS) ?? DEFAULT_COLS;
  const rows = () => count(opts.rows) ?? count(io.rows) ?? count(process.env.LINES) ?? DEFAULT_ROWS;

  let geometrySeq = 0;
  let ended = false;
  let painted = null;
  let ownerPid = null;
  let watcher = null;
  let poll = null;

  const reportGeometry = () => {
    const geometry = { seq: geometrySeq + 1, cols: cols(), rows: rows() };
    writeGeometry(dir, geometry);
    geometrySeq = geometry.seq;
    return geometry;
  };

  /** A resize is the one event that tells the owner the pane's real size changed. */
  function onResize() {
    if (ended) return;
    try {
      reportGeometry();
    } catch {
      // A size the owner never hears about is the next report's business: a throw from a signal
      // handler would end the pane with a stack trace painted over the tab.
    }
  }

  const stop = () => {
    if (ended) return;
    ended = true;
    watcher?.close();
    // A pane that never got as far as its poll timer (an unusable state directory quits first)
    // has no interval to release: clearing a timer that was never made is not a no-op to every
    // implementation of clearInterval.
    if (poll !== null) io.clearInterval(poll);
    poll = null;
    process.removeListener("SIGWINCH", onResize);
  };

  const quit = (code) => {
    stop();
    io.exit(code);
  };

  /**
   * Paint the current frame, or end the pane when the frame says so. Each distinct frame is
   * painted once: fs.watch reports the tmp-write and the rename separately, and a second
   * clear-home for an unchanged frame is a visible flicker.
   */
  const paint = () => {
    if (ended) return;
    let frame;
    try {
      frame = readFrame(dir);
    } catch {
      // A frame file that cannot be read - a state directory somebody broke, not a missing one -
      // is not a frame to paint. Dropping this event beats ending the pane with a stack trace
      // painted over the tab, and the owner's own read reports the directory.
      return;
    }
    // A frame written by a different version of this package is not something this program can
    // honestly paint; the pid poll still ends a pane left behind by an older owner.
    if (!frame || frame.version !== FRAME_VERSION) return;
    if (Number.isInteger(frame.pid)) ownerPid = frame.pid;
    const key = JSON.stringify(frame);
    if (key === painted) return;
    painted = key;
    // A goodbye frame is a peer of a paint, not a sub-case of one: it carries nothing to show,
    // so it must not be gated behind the body it never needs.
    if (frame.close === true) {
      quit(0);
      return;
    }
    if (!Array.isArray(frame.lines)) return;
    // The frame's own cols is the width the owner rendered for, but the pane's width wins: after
    // a shrink the in-flight frame is still rendered for the old, wider size, and printing it
    // would wrap the terminal instead of clamping it. In steady state the two agree.
    const width = Math.min(count(frame.cols) ?? cols(), cols());
    // The pane keeps the FIRST rows lines: the header is the row the widget cannot lose, and a
    // terminal that scrolls to fit an over-long frame would push it out of the pane.
    const shown = frame.lines.slice(0, rows()).map((line) => clampLine(line, width));
    io.stdout.write(`${CLEAR_HOME}${shown.join("\n")}`);
  };

  const checkOwner = () => {
    if (ended || ownerPid === null) return;
    try {
      process.kill(ownerPid, 0);
    } catch (err) {
      // EPERM means the process is there, just not ours to signal; only ESRCH means it is gone.
      if (err.code !== "ESRCH") return;
      io.stdout.write(`${SESSION_ENDED}\n`);
      quit(0);
    }
  };

  try {
    reportGeometry();
  } catch {
    // The state directory is unusable (gone, full, not ours). A stack trace over the user's tab
    // is worse than a missing widget: one short line, and exit quietly so the block goes with it.
    io.stdout.write(`${SESSION_ENDED}: no state directory at ${dir}\n`);
    quit(0);
    return { stop };
  }
  watcher = watch(dir, (_event, filename) => {
    // Only the frame matters; the protocol's interim `.tmp` names are noise.
    if (filename && filename !== "frame.json") return;
    paint();
  });
  process.on("SIGWINCH", onResize);
  poll = io.setInterval(checkOwner, opts.poll);
  paint(); // a frame may already be waiting: the owner can win the race to the state directory

  return { stop };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2), {
    stdout: process.stdout,
    // Getters, because a resize changes these under the running program.
    get columns() {
      return process.stdout.columns;
    },
    get rows() {
      return process.stdout.rows;
    },
    // process.exit would drop a write still in flight to the pane's pty. Record the code and let
    // node drain and quit instead: stop() has already released the watcher and the timer.
    exit: (code) => {
      process.exitCode = code;
    },
    setInterval,
    clearInterval,
  });
}
