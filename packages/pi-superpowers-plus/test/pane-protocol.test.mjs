// The owner (pi) and the Rex pane share files, not memory: frame.json is owner -> pane
// and geometry.json is pane -> owner. Both are written tmp-then-rename so the other side's
// fs.watch never observes a half-written file, and both read back as null (never a throw)
// for a missing directory or garbage on disk.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  FRAME_VERSION,
  readFrame,
  readGeometry,
  stateDir,
  windowSlug,
  writeFrame,
  writeGeometry,
} from "../pane/pane-protocol.mjs";

const tmp = mkdtempSync(join(tmpdir(), "pane-protocol-"));

// ---------- path shape: one directory per (window, pid) ----------
assert.equal(FRAME_VERSION, 1);
assert.equal(windowSlug("window:abc"), "window-abc");
assert.equal(windowSlug("window:abc:def"), "window-abc-def");
assert.equal(stateDir(tmp, "window:abc", 41), join(tmp, "pi-rex", "widgets", "window-abc", "41"));

// Review Focus 2: stale geometry from another owner must not cross-talk, so two pids
// given the same window land in two different directories.
assert.notEqual(stateDir(tmp, "window:abc", 41), stateDir(tmp, "window:abc", 42));

// ---------- frame round-trip, atomically ----------
const dir = stateDir(tmp, "window:abc", 41);
const frame = { version: FRAME_VERSION, seq: 1, cols: 30, pid: 41, close: false, lines: ["A", "\u001b[32mB\u001b[0m"] };
writeFrame(dir, frame);
assert.deepEqual(readFrame(dir), frame);
assert.ok(!existsSync(join(dir, "frame.json.tmp")), "a successful write leaves no .tmp behind");

// ---------- geometry round-trip, atomically ----------
const geometry = { seq: 1, cols: 30, rows: 10 };
writeGeometry(dir, geometry);
assert.deepEqual(readGeometry(dir), geometry);
assert.ok(!existsSync(join(dir, "geometry.json.tmp")), "a successful write leaves no .tmp behind");

// ---------- a rewrite replaces the previous value ----------
writeFrame(dir, { ...frame, seq: 2, close: true, lines: [] });
assert.equal(readFrame(dir).seq, 2);
assert.equal(readFrame(dir).close, true);

// ---------- Review Focus 3/4: missing directory and malformed file read as null ----------
assert.equal(readFrame(join(tmp, "nope")), null);
assert.equal(readGeometry(join(tmp, "nope")), null);

const bad = join(tmp, "bad");
mkdirSync(bad, { recursive: true });
writeFileSync(join(bad, "frame.json"), "{oops");
writeFileSync(join(bad, "geometry.json"), "not json at all");
assert.equal(readFrame(bad), null);
assert.equal(readGeometry(bad), null);
