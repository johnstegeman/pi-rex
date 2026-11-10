// The owner (pi) and its Rex pane are separate processes, so they share the widget's
// state through files in $TMPDIR instead of memory or an event bus:
//   frame.json    owner -> pane: the already-rendered ANSI lines to paint
//   geometry.json pane -> owner: the columns and rows the pane actually got
// Each write goes to a sibling `.tmp` and is then renamed over the target, because the
// other side watches the directory with fs.watch and must never see a half-written file.
// Plain ESM with no pi import and nothing outside node: so the pane process, which is
// not a pi extension, can load it too.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export const FRAME_VERSION = 1;

/**
 * `"window:abc"` -> `"window-abc"`: one state-directory name, and one harmless path segment.
 *
 * The id comes from `rex whoami --json`, so it is not this module's to trust: anything outside
 * `[A-Za-z0-9._-]` becomes a `-`, so no separator can end the segment the id was meant to name.
 * `.` and `..` are made only of allowed bytes and are still a traversal, so they become the word
 * `window`: no id may name a directory above `$TMPDIR/pi-rex/widgets/`.
 */
export function windowSlug(windowId) {
  const slug = String(windowId).replace(/[^A-Za-z0-9._-]+/g, "-");
  return slug === "" || slug === "." || slug === ".." ? "window" : slug;
}

/** One state directory per (window, pid), so a stale owner never feeds a live pane. */
export function stateDir(tmp, windowId, pid) {
  return join(tmp, "pi-rex", "widgets", windowSlug(windowId), String(pid));
}

function writeAtomic(dir, name, value) {
  const target = join(dir, name);
  const tmp = `${target}.tmp`;
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(tmp, JSON.stringify(value));
    renameSync(tmp, target);
  } catch (err) {
    // A failed write must not leave litter for the next reader to trip over.
    try {
      unlinkSync(tmp);
    } catch {}
    throw err;
  }
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * One state file, as the object it holds, or null when there is no state yet.
 *
 * Null means "nothing to read": a missing directory or file (ENOENT), a file that does not
 * parse (a half-written or foreign file), and a value that is not an object at all (`123`,
 * `null` and `[]` all parse). Every other read error (EACCES, EISDIR, ENOTDIR, an I/O error)
 * is rethrown: it is a real problem with the state directory, not an absence of state, and
 * the caller is the one that can say so out loud.
 */
function readJson(dir, name) {
  let body;
  try {
    body = readFileSync(join(dir, name), "utf8");
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    throw err;
  }
  let value;
  try {
    value = JSON.parse(body);
  } catch {
    return null;
  }
  return isPlainObject(value) ? value : null;
}

/** The two file names, named here once: nothing outside this module spells them out. */
export const FRAME_FILE = "frame.json";
export const GEOMETRY_FILE = "geometry.json";

/** Frame shape: `{ version, seq, cols, pid, close, lines: string[] }`. */
export function writeFrame(dir, frame) {
  writeAtomic(dir, FRAME_FILE, frame);
}

export function readFrame(dir) {
  return readJson(dir, FRAME_FILE);
}

/** Geometry shape: `{ seq, cols, rows }`. */
export function writeGeometry(dir, geometry) {
  writeAtomic(dir, GEOMETRY_FILE, geometry);
}

export function readGeometry(dir) {
  return readJson(dir, GEOMETRY_FILE);
}

/**
 * One state file, taken away again; a file that is already gone is the ordinary case.
 *
 * The owner deletes these for the NEXT reader rather than for itself: a `close: true` frame
 * left behind ends a fresh renderer the instant it starts, and a dead pane's size report is a
 * line through a point the next pane was never at. Every other failure is rethrown, because a
 * state directory that cannot be cleaned is a real problem and the caller is the one that can
 * say so out loud.
 */
function removeStateFile(dir, name) {
  try {
    unlinkSync(join(dir, name));
  } catch (err) {
    if (err?.code === "ENOENT") return;
    throw err;
  }
}

export function removeFrame(dir) {
  removeStateFile(dir, FRAME_FILE);
}

export function removeGeometry(dir) {
  removeStateFile(dir, GEOMETRY_FILE);
}
