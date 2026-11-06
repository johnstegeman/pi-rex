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

/** `"window:abc"` -> `"window-abc"`: a directory name no `:` can upset. */
export function windowSlug(windowId) {
  return String(windowId).replaceAll(":", "-");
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

function readJson(dir, name) {
  try {
    return JSON.parse(readFileSync(join(dir, name), "utf8"));
  } catch {
    // Missing directory, missing file, or a file we cannot parse: the caller has no
    // state yet, which is a normal condition and never an error in the workflow.
    return null;
  }
}

/** Frame shape: `{ version, seq, cols, pid, close, lines: string[] }`. */
export function writeFrame(dir, frame) {
  writeAtomic(dir, "frame.json", frame);
}

export function readFrame(dir) {
  return readJson(dir, "frame.json");
}

/** Geometry shape: `{ seq, cols, rows }`. */
export function writeGeometry(dir, geometry) {
  writeAtomic(dir, "geometry.json", geometry);
}

export function readGeometry(dir) {
  return readJson(dir, "geometry.json");
}
