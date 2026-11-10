// The owner (pi) and the Rex pane share files, not memory: frame.json is owner -> pane
// and geometry.json is pane -> owner. Both are written tmp-then-rename so the other side's
// fs.watch never observes a half-written file, and both read back as null for a missing
// directory, a file that does not parse, or a value that is not an object at all. A read that
// fails for any other reason (EACCES, EISDIR) is rethrown: that is a broken state directory,
// not an absence of state, and the caller is the one that can warn about it.
import nodeAssert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import {
  FRAME_FILE,
  FRAME_VERSION,
  GEOMETRY_FILE,
  readFrame,
  readGeometry,
  removeFrame,
  removeGeometry,
  stateDir,
  windowSlug,
  writeFrame,
  writeGeometry,
} from "../pane/pane-protocol.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

const tmp = mkdtempSync(join(tmpdir(), "pane-protocol-"));

try {
  // ---------- path shape: one directory per (window, pid) ----------
  assert.equal(FRAME_VERSION, 1);
  assert.equal(windowSlug("window:abc"), "window-abc");
  assert.equal(windowSlug("window:abc:def"), "window-abc-def");
  assert.equal(stateDir(tmp, "window:abc", 41), join(tmp, "pi-rex", "widgets", "window-abc", "41"));

  // Review Focus 2: stale geometry from another owner must not cross-talk, so two pids
  // given the same window land in two different directories - and nothing a pid writes is
  // visible in the other's directory.
  const mine = stateDir(tmp, "window:abc", 41);
  const other = stateDir(tmp, "window:abc", 42);
  assert.notEqual(mine, other);
  writeFrame(mine, { version: FRAME_VERSION, seq: 1, cols: 30, pid: 41, close: false, lines: ["A"] });
  writeGeometry(other, { seq: 1, cols: 30, rows: 10 });
  assert.equal(readFrame(other), null, "one pid's frame is not another pid's state");
  assert.equal(readGeometry(mine), null, "one pid's geometry is not another pid's state");

  // ---------- frame round-trip, atomically ----------
  const dir = mine;
  const frame = {
    version: FRAME_VERSION,
    seq: 1,
    cols: 30,
    pid: 41,
    close: false,
    lines: ["A", "\u001b[32mB\u001b[0m"],
  };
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

  // ---------- a write that cannot be serialised: no .tmp litter, and the old frame intact ----------
  // JSON.stringify throws on a circular structure AFTER the .tmp has been opened, so this is the
  // one path through writeAtomic's catch: the partial file is removed and the failure is real.
  const before = readFrame(dir);
  const circular = { version: FRAME_VERSION, seq: 99, cols: 30, pid: 41, close: false, lines: [] };
  circular.self = circular;
  assert.throws(() => writeFrame(dir, circular), "an unserialisable frame is a throw, not a silent no-op");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.endsWith(".tmp")),
    [],
    "the failed write leaves no .tmp behind for the next reader to trip over",
  );
  assert.deepEqual(readFrame(dir), before, "the frame that was already there is untouched");

  // ---------- Review Focus 3/4: missing directory and malformed file read as null ----------
  assert.equal(readFrame(join(tmp, "nope")), null);
  assert.equal(readGeometry(join(tmp, "nope")), null);

  const bad = join(tmp, "bad");
  mkdirSync(bad, { recursive: true });
  writeFileSync(join(bad, "frame.json"), "{oops");
  writeFileSync(join(bad, "geometry.json"), "not json at all");
  assert.equal(readFrame(bad), null);
  assert.equal(readGeometry(bad), null);

  // ---------- a file that parses but is not an object is not state either ----------
  for (const [name, body] of [
    ["frame.json", "123"],
    ["frame.json", "null"],
    ["frame.json", "[]"],
    ["frame.json", '"a string"'],
    ["geometry.json", "7"],
    ["geometry.json", "null"],
    ["geometry.json", "[]"],
  ]) {
    const odd = join(tmp, `odd-${name}-${body.replaceAll(/[^a-z0-9]/gi, "")}`);
    mkdirSync(odd, { recursive: true });
    writeFileSync(join(odd, name), body);
    const read = name === "frame.json" ? readFrame : readGeometry;
    assert.equal(read(odd), null, `${name} = ${body} is not a state object`);
  }

  // ---------- a read that fails for any other reason is the caller's to report ----------
  // EISDIR: frame.json is a directory. The old bare catch read that as "no state yet", which
  // hides a state directory that somebody broke.
  const blocked = join(tmp, "blocked");
  mkdirSync(join(blocked, "frame.json"), { recursive: true });
  assert.throws(() => readFrame(blocked), /EISDIR/i, "a frame that cannot be read is not an absent frame");
  mkdirSync(join(blocked, "geometry.json"), { recursive: true });
  assert.throws(() => readGeometry(blocked), /EISDIR/i, "a geometry that cannot be read is not an absent geometry");

  // ---------- a state file is removed by the module that names it ----------
  // The two file names are the protocol's, and so is taking a file away again: the owner deletes a
  // frame and a report for the next reader, and it must not have to spell either name out. A file
  // that is already gone is the ordinary case (a pane that left nothing behind), not a failure.
  assert.equal(FRAME_FILE, "frame.json");
  assert.equal(GEOMETRY_FILE, "geometry.json");
  const gone = join(tmp, "gone");
  mkdirSync(gone, { recursive: true });
  assert.doesNotThrow(() => removeFrame(gone), "removing a frame that is not there is not a failure");
  assert.doesNotThrow(() => removeGeometry(gone));
  writeFrame(gone, frame);
  writeGeometry(gone, geometry);
  removeFrame(gone);
  assert.equal(readFrame(gone), null, "the frame is gone");
  assert.deepEqual(readGeometry(gone), geometry, "and the report beside it is untouched");
  removeGeometry(gone);
  assert.equal(readGeometry(gone), null, "the report is gone too");
  assert.deepEqual(readdirSync(gone), [], "nothing is left behind");
  // A removal that fails for any other reason is the caller's to report, as with a read: a
  // directory where the file should be is `EISDIR` on Linux and `EPERM` on macOS.
  assert.throws(
    () => removeFrame(blocked),
    /EISDIR|EPERM/i,
    "a frame that cannot be removed is not an absent frame",
  );
  assert.throws(
    () => removeGeometry(blocked),
    /EISDIR|EPERM/i,
    "a geometry that cannot be removed is not an absent one",
  );

  // ---------- the window id is not trusted to be a path segment ----------
  // `window_id` comes from `rex whoami --json`, and the state directory is made from it. One
  // remedy, not two: everything outside [A-Za-z0-9._-] is folded into a `-`, and the two names
  // that are legal bytes but a traversal on their own become the word `window`.
  for (const [given, want] of [
    ["window:abc", "window-abc"],
    ["window:abc:def", "window-abc-def"],
    ["../../etc", "..-..-etc"],
    ["a/b", "a-b"],
    ["a\\b", "a-b"],
    ["..", "window"],
    [".", "window"],
    ["", "window"],
    ["../../../tmp/x", "..-..-..-tmp-x"],
  ]) {
    assert.equal(windowSlug(given), want, `windowSlug(${JSON.stringify(given)})`);
  }

  // The property, not the spellings: whatever the id was, the directory stays inside the root.
  for (const hostile of ["..", ".", "../../x", "/etc/passwd", "..\\..\\x", ".."]) {
    const resolved = stateDir(tmp, hostile, 41);
    assert.ok(
      resolved.startsWith(join(tmp, "pi-rex", "widgets")),
      `a hostile window id cannot escape the widget root: ${JSON.stringify(hostile)} -> ${resolved}`,
    );
    assert.equal(relative(join(tmp, "pi-rex", "widgets"), resolved).split(sep).length, 2, "one slug, one pid");
  }

  console.log(`pane-protocol: ${assertions()} assertions passed`);
} finally {
  rmSync(tmp, { recursive: true, force: true });
}
