// The other half of the bridge: the owner renders the widget's rows with the live pi theme and
// pushes the finished ANSI lines into frame.json, and the pane paints them. So nothing here
// formats text or knows a colour - these cases are about the frame's fields, the width the owner
// renders to, and the height calibration that makes the pane exactly ten rows tall.
//
// Three facts decide the assertions, all of them from the pane program's own contract:
//   seq    the pane suppresses a repaint when the frame JSON is byte-identical, so every publish
//          must move it - that is also how a forced repaint is asked for;
//   cols   the pane clamps to the narrower of the frame's cols and its own width, so it has to be
//          the width the lines were actually rendered to;
//   pid    a frame whose pid is gone means the owner died, and the pane closes itself on it.
//
// The fake `rex` is a transport whose replies are bodies the real `rex api call` prints. The
// "pane" side is played by writing geometry.json, because a fresh geometry report on every
// SIGWINCH is exactly what paces a calibration.
import nodeAssert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaneBridge } from "../pane/pane-bridge.mjs";
import { PANE_BOUNDS, PANE_ROWS } from "../pane/pane-layout.mjs";
import { FRAME_VERSION, readFrame, stateDir, writeGeometry } from "../pane/pane-protocol.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

const SESSION = "session:s";
const WINDOW = "window:w1";
const LAYER = "layer:mine";
const BLOCK = "block:b1";
const LABEL = "Superpowers: widget pane title";
// The renderer argv arrives from the caller; this module never resolves it.
const COMMAND = ["/opt/m/pi/1.5.0/pi/pi", "/p/pane/widget-pane.mjs"];
const CWD = "/ws/pi-rex";
// A layer border or a snapped rect adds a constant, so rows are affine in the height fraction
// and ten rows is not ten row-fractions. 0.35 -> 16 rows, 0.7 -> 30 rows, and 0.2 is exactly ten.
const AFFINE = (height) => 40 * height + 2;

const ROOT = mkdtempSync(join(tmpdir(), "pane-bridge-publish-"));

const ok = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
const failed = (message) => ({ code: 1, stdout: "", stderr: `Error: ${message}` });

const block = (blockId, label = LABEL) => ({ block_id: blockId, label, flavor: "com.superlogical.terminal.shell" });
const oneWindow = (blocks) => ({
  revision: 7,
  session_id: SESSION,
  windows: [{ window_id: WINDOW, layers: [{ layer_id: "layer:l1", kind: "floating", blocks }] }],
});

/**
 * A fake `rex`: every method answers `ok`, and `session.view` starts empty and then shows the
 * pane this bridge created, which is the ordinary claim. `hooks` run inside a call, so a
 * scenario can play the pane's part (a resize is followed by a fresh geometry report).
 */
function fakeRex(hooks = {}) {
  // Every method answers `ok`, and `session.view` starts empty and then shows the pane this
  // bridge created - the ordinary claim, which reads the view again to verify the create. The
  // last reply repeats, so a scenario that reads more times than it listed is still answered.
  const replies = {
    "session.view": [ok(oneWindow([])), ok(oneWindow([block(BLOCK)]))],
    "session.new_layer": [ok({ layer_id: LAYER, block_ids: [BLOCK], revision: 8 })],
    "session.close_layer": [ok({ revision: 9 })],
    "session.resize_layer": [ok({ revision: 9 })],
  };
  const routes = new Map(Object.entries(replies).map(([method, queue]) => [method, [...queue]]));
  const calls = [];
  const exec = async (cmd, args) => {
    const method = args[4];
    const queue = routes.get(method);
    calls.push([cmd, ...args]);
    if (queue === undefined) return failed(`unknown method ${method}`);
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    // The pane reports a new size on SIGWINCH; a scenario that wants that writes geometry.json
    // here, between the request and its answer.
    hooks[method]?.(JSON.parse(args.at(-1)));
    return reply;
  };
  return {
    exec,
    calls,
    /** How many calls asked for `method`. */
    count: (method) => calls.filter((call) => call.includes(method)).length,
    /** The parsed JSON body of the nth (0-based) call to `method`. */
    body: (method, n = 0) => JSON.parse(calls.filter((call) => call.includes(method))[n].at(-1)),
    /**
     * From now on `method` answers with exactly these replies, the last one repeating - how a
     * scenario says "the view now holds a foreign widget" without racing its own queue.
     *
     * An empty list would silence the route with a queue of `[undefined]`, whose first answer is
     * a reply the bridge cannot read - a failure three assertions away from its cause.
     */
    answers: (method, ...replies) => {
      if (replies.length === 0) throw new Error(`answers(${method}) needs at least one reply`);
      routes.set(method, replies);
    },
  };
}

// The fake refuses to silence a route with an empty queue: `answers("session.view")` would leave
// `[undefined]` there, and the first read would then fail as "not a JSON object" three assertions
// away from the call that caused it.
assert.throws(() => fakeRex().answers("session.view"), /at least one reply/, "an empty answers() is a clear error");

/** The pane's part of a resize: one fresh geometry report per SIGWINCH, one seq at a time. */
function paneReports(dir, rowsAt) {
  let seq = 1;
  return (body) => {
    seq += 1;
    writeGeometry(dir, { seq, cols: 44, rows: rowsAt(body.bounds[3]) });
  };
}

/**
 * Write one geometry report, and write it again until the owner has seen it.
 *
 * A write that lands in the instant `fs.watch` is armed can be missed altogether - a watch does not
 * replay what it did not see - and a case about the feed would then fail on the feed's own timing
 * rather than on the behaviour it asserts. A real pane reports again on every SIGWINCH, so a
 * report that was missed is simply sent again under a new seq. `seen` says the owner got there.
 */
async function reportUntil(dir, geometry, seen, label) {
  const deadline = Date.now() + 4000;
  for (let seq = geometry.seq; !seen(); seq += 1) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    writeGeometry(dir, { ...geometry, seq });
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** A bridge over the fake transport, with the warnings it produced collected. */
function bridge(pid, overrides = {}, hooks = {}) {
  const fake = fakeRex(hooks);
  const warnings = [];
  const paneBridge = createPaneBridge({
    exec: fake.exec,
    sessionId: SESSION,
    windowId: WINDOW,
    pid,
    tmpdir: ROOT,
    warn: (message) => warnings.push(message),
    command: COMMAND,
    cwd: CWD,
    ...overrides,
  });
  return { paneBridge, fake, warnings };
}

/** Poll a predicate until it is truthy, or fail the case with the label that never landed. */
async function waitFor(predicate, label, ms = 4000) {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

try {
  // ---------- the factory's own defaults: nobody passes `tmpdir` or `cwd` ----------
  // Every caller - the wiring and every helper in this file - passes both, so a broken default is
  // invisible to all of them: only a bridge opened with neither can see it. What it derives is
  // this process's own directory under the real temp dir, which is why it is cleaned up here.
  {
    const paneBridge = createPaneBridge({
      exec: fakeRex().exec,
      sessionId: SESSION,
      windowId: WINDOW,
      pid: 110,
      command: COMMAND,
      warn: () => {},
    });
    assert.equal(
      paneBridge.dir,
      stateDir(tmpdir(), WINDOW, 110),
      "the default state directory is this pid's, under the real temp dir",
    );
    rmSync(paneBridge.dir, { recursive: true, force: true });
  }

  // ---------- a frame before the pane reports: the width is unknown, and that is not a crash ----------
  // The owner can render before geometry.json exists (the pane may still be starting). The frame
  // is written with no width; the pane clamps to its own, and the next geometry re-renders.
  {
    const { paneBridge, warnings } = bridge(101);
    assert.equal(paneBridge.dir, stateDir(ROOT, WINDOW, 101));
    assert.equal(paneBridge.width(), null, "no geometry has been reported yet");
    paneBridge.publish(["early"]);
    assert.deepEqual(readFrame(paneBridge.dir), {
      version: FRAME_VERSION,
      seq: 1,
      cols: null,
      pid: 101,
      close: false,
      lines: ["early"],
    });
    assert.deepEqual(warnings, []);
    await paneBridge.close();
  }

  // ---------- the feed: seq moves on every publish, cols is the width rendered to ----------
  {
    const { paneBridge, fake, warnings } = bridge(102);
    await paneBridge.claim();
    const dir = paneBridge.dir;
    writeGeometry(dir, { seq: 1, cols: 44, rows: PANE_ROWS });
    assert.equal(paneBridge.width(), 44, "the width the pane reported");

    paneBridge.publish(["x"]);
    paneBridge.publish(["y"]);
    // The whole frame, because every field has a reader: seq moves the repaint past the pane's
    // identical-bytes suppression, cols is the width the lines were rendered to, and pid is how
    // a pane notices it has outlived its owner.
    assert.deepEqual(readFrame(dir), {
      version: FRAME_VERSION,
      seq: 2,
      cols: 44,
      pid: 102,
      close: false,
      lines: ["y"],
    });
    await paneBridge.close();
    assert.equal(readFrame(dir).close, true);
    assert.deepEqual(readFrame(dir).lines, [], "the goodbye frame is a whole state, so lines stay a list");
    assert.equal(readFrame(dir).seq, 3, "the goodbye frame is a repaint too");
    assert.equal(fake.count("session.close_layer"), 1, "the layer is closed once");
    assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: LAYER });

    // A frame after the goodbye would repaint a pane that is already on its way out.
    paneBridge.publish(["late"]);
    assert.equal(readFrame(dir).close, true);
    assert.deepEqual(warnings, []);
  }

  // ---------- calibration: the height that yields exactly ten rows, in two resizes ----------
  {
    const dir = stateDir(ROOT, WINDOW, 103);
    const { paneBridge, fake, warnings } = bridge(103, {}, { "session.resize_layer": paneReports(dir, AFFINE) });
    await paneBridge.claim();
    // What the pane reported at the initial bounds: sixteen rows for a 0.35-high layer.
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    assert.equal(AFFINE(PANE_BOUNDS[3]), 16);

    // The pass answers the row count it settled at: that is what lets the owner tell its own
    // resizes apart from a window that moved under the widget.
    assert.equal(await paneBridge.calibrate(), PANE_ROWS, "the solve lands on the ten rows it solved for");

    assert.equal(fake.count("session.resize_layer"), 2, "two measurements and a solve, never a search");
    // The second measurement is taken at twice the current height, keeping x, y and width so the
    // widget stays where the user sees it.
    assert.deepEqual(fake.body("session.resize_layer", 0), {
      session_id: SESSION,
      layer_id: LAYER,
      bounds: [PANE_BOUNDS[0], PANE_BOUNDS[1], PANE_BOUNDS[2], 0.7],
    });
    assert.deepEqual(fake.body("session.resize_layer", 1), {
      session_id: SESSION,
      layer_id: LAYER,
      bounds: [PANE_BOUNDS[0], PANE_BOUNDS[1], PANE_BOUNDS[2], 0.2],
    });
    assert.deepEqual(warnings, []);
    await paneBridge.close();
  }

  // ---------- calibration of a map with no slope: one resize, and the pane is left alone ----------
  // A pane that snaps to a rect reports the same row count at both heights, so there is no line
  // to solve and no second resize: the closest result stands.
  {
    const dir = stateDir(ROOT, WINDOW, 104);
    const { paneBridge, fake } = bridge(104, {}, { "session.resize_layer": paneReports(dir, () => 12) });
    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: 12 });

    assert.equal(await paneBridge.calibrate(), 12, "an unsolvable map answers the rows it measured");

    assert.equal(fake.count("session.resize_layer"), 1, "an unsolvable map stops after the first resize");
    await paneBridge.close();
  }

  // ---------- a resize that never reports: a failed calibration, not an endless wait ----------
  {
    const dir = stateDir(ROOT, WINDOW, 105);
    // The hook is silent: the pane never answers the resize with a new geometry.
    const { paneBridge, fake } = bridge(105, { geometryTimeout: 40 }, { "session.resize_layer": () => {} });
    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });

    const started = Date.now();
    await paneBridge.calibrate();
    const elapsed = Date.now() - started;

    assert.equal(fake.count("session.resize_layer"), 1, "no second resize on a height it never measured");
    assert.ok(elapsed < 1000, `calibrate returned in ${elapsed}ms instead of waiting for a report`);
    await paneBridge.close();
  }

  // ---------- a stand-down mid-calibration: no throw, and no resize of a layer we no longer own ----------
  // calibrate() is parked in `nextGeometry` for as long as the pane takes to report, and the plan's
  // own flow - a geometry report drives a re-render, whose assert() finds a foreign labelled block -
  // stands this pane down inside that window. The resize that follows must not name a layer that is
  // gone: reading `own` there would throw a TypeError into the workflow the widget reports on.
  {
    const dir = stateDir(ROOT, WINDOW, 109);
    const { paneBridge, fake } = bridge(109);
    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });

    const calibrating = paneBridge.calibrate();
    await waitFor(() => fake.count("session.resize_layer") === 1, "the probe resize");
    // A foreign widget takes this window: our own layer is closed while calibrate is still parked.
    fake.answers("session.view", ok(oneWindow([block(BLOCK), block("block:b2")])));
    assert.deepEqual(await paneBridge.assert(), { role: "silent" });
    assert.equal(fake.count("session.close_layer"), 1, "the stand-down closed our layer");

    // The report the calibration was waiting for still lands, on a pane that is no longer ours.
    // It is the report that must release the parked pass: a missed fs.watch event would let the
    // 2s geometry timeout end it instead, and the case would pass without proving anything - so the
    // report is written until it has been seen, as its neighbours do, and the assertion below still
    // measures WHICH of the two released it (a timeout answer arrives long after the deadline).
    const reportedAt = Date.now();
    let released = false;
    const parked = calibrating.then((rows) => {
      released = true;
      return rows;
    });
    await reportUntil(
      dir,
      { seq: 2, cols: 44, rows: AFFINE(0.7) },
      () => released,
      "the pane's report to release the parked calibration",
    );
    await parked; // must resolve, not reject on a layer id that no longer exists
    const releasedAfter = Date.now() - reportedAt;
    assert.ok(releasedAfter < 1000, `the pane's report released the parked calibration (${releasedAfter}ms)`);
    assert.equal(fake.count("session.resize_layer"), 1, "a pane we no longer own is not resized again");
  }

  // ---------- a probe's reply that lands after a stand-down does not move the next pane's height ----------
  // `height` is what the next calibration probes from, and a `rex api call` takes long enough
  // that the re-render which stands this process down can happen inside it. The reply of a
  // resize of a layer we no longer own must leave `height` alone, or the pane this process
  // re-claims is measured from the dead pane's height (0.7) instead of the bounds it was really
  // created at (0.35).
  {
    const dir = stateDir(ROOT, WINDOW, 111);
    const fake = fakeRex({ "session.resize_layer": paneReports(dir, AFFINE) });
    // The first resize reply is held open until the stand-down has happened.
    let releaseProbe = () => {};
    const held = new Promise((resolve) => {
      releaseProbe = resolve;
    });
    const exec = async (cmd, args) => {
      const reply = await fake.exec(cmd, args);
      if (args[4] === "session.resize_layer" && fake.count("session.resize_layer") === 1) await held;
      return reply;
    };
    const warnings = [];
    const paneBridge = createPaneBridge({
      exec,
      sessionId: SESSION,
      windowId: WINDOW,
      pid: 111,
      tmpdir: ROOT,
      warn: (message) => warnings.push(message),
      command: COMMAND,
      cwd: CWD,
    });

    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    const calibrating = paneBridge.calibrate();
    await waitFor(() => fake.count("session.resize_layer") === 1, "the probe resize request");

    // A foreign widget takes the tab while that reply is still on its way.
    fake.answers("session.view", ok(oneWindow([block(BLOCK), block("block:b2")])));
    assert.deepEqual(await paneBridge.assert(), { role: "silent" });
    releaseProbe();
    assert.equal(await calibrating, null, "the pass ends where it stood down instead of resizing again");

    // The tab is free again: this process re-claims, and calibrates the pane it just made.
    fake.answers(
      "session.view",
      ok(oneWindow([block("block:shell", "shell")])),
      ok(oneWindow([block(BLOCK), block("block:shell", "shell")])),
    );
    assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: BLOCK, layerId: LAYER });
    writeGeometry(dir, { seq: 3, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    await paneBridge.calibrate();

    assert.equal(
      fake.body("session.resize_layer", 1).bounds[3],
      0.7,
      "the fresh pane is probed from its own 0.35 (2 x 0.35), not from the dead pane's 0.7",
    );
    assert.deepEqual(warnings, []);
    await paneBridge.close();
  }

  // ---------- an unwritable state directory: one warning, then silence, and never a throw ----------
  // The widget is a status surface: a state directory it cannot write must not fail the workflow
  // it reports on. A regular file stands in for the unwritable root, so the case is the same for
  // every user including root.
  {
    const notADirectory = join(ROOT, "not-a-directory");
    writeFileSync(notADirectory, "");
    const warnings = [];
    const fake = fakeRex();
    const paneBridge = createPaneBridge({
      exec: fake.exec,
      sessionId: SESSION,
      windowId: WINDOW,
      pid: 106,
      tmpdir: notADirectory,
      warn: (message) => warnings.push(message),
      command: COMMAND,
    });

    assert.equal(paneBridge.width(), null);
    // A pane whose renderer would die on its first write is not worth making: the directory is
    // checked before the create, so the tab never gets a stack trace where a widget should be.
    assert.deepEqual(await paneBridge.claim(), { role: "silent" });
    assert.equal(fake.count("session.new_layer"), 0, "no pane is created over an unusable directory");
    // Three writes, one line: a status surface must not narrate a render loop, and the later
    // ones are silent no-ops rather than a retry per trigger.
    paneBridge.publish(["x"]);
    paneBridge.publish(["y"]);
    paneBridge.publish(["z"]);
    await paneBridge.close();

    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /state directory/);
    assert.match(warnings[0], /not-a-directory/);

    // Still one line after a later publish: the writes that follow the warning are silent
    // no-ops, not one warning per trigger.
    paneBridge.publish(["after the warning"]);
    paneBridge.publish(["still after the warning"]);
    assert.equal(warnings.length, 1, "a later publish adds no second warning");
    assert.equal(fake.count("session.new_layer"), 0, "and never makes a pane over the bad directory");
  }

  // ---------- a bridge that never owned a pane says no goodbye, and makes no directory ----------
  // Every non-owner split shuts down too, and a goodbye frame would make a dead per-pid state
  // directory on the way out: nothing is there to read it, and nothing is there to close.
  {
    const warnings = [];
    const fake = fakeRex();
    const paneBridge = createPaneBridge({
      exec: fake.exec,
      sessionId: SESSION,
      windowId: WINDOW,
      pid: 110,
      tmpdir: ROOT,
      warn: (message) => warnings.push(message),
      command: COMMAND,
    });

    await paneBridge.close();

    assert.equal(existsSync(stateDir(ROOT, WINDOW, 110)), false, "no state directory is made on the way out");
    assert.equal(fake.count("session.close_layer"), 0, "there is no layer of ours to close");
    assert.equal(fake.count("session.view"), 0, "and no view is read for it");
    assert.deepEqual(warnings, []);
  }

  // ---------- retire: a pane with nothing to show says goodbye and leaves the feed openable ----------
  // The widget is a status surface, so a pane it cannot fill is a pane not worth keeping on the tab.
  // Retiring is not abandoning: the process may claim again, and the next frame with a row makes a
  // fresh pane.
  {
    const dir = stateDir(ROOT, WINDOW, 120);
    // The goodbye frame is what ends the pane on screen, and it is deleted as soon as the close
    // below is answered - so it is read from inside that request, where it is still on disk.
    const framesAtClose = [];
    const { paneBridge, fake, warnings } = bridge(
      120,
      {},
      {
        "session.close_layer": () => framesAtClose.push(readFrame(dir)),
      },
    );
    await paneBridge.claim();
    paneBridge.publish(["x"]);

    await paneBridge.retire();

    assert.equal(fake.count("session.close_layer"), 1, "the layer is closed once, through the owned-layer path");
    assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: LAYER });
    assert.equal(framesAtClose.length, 1);
    assert.equal(framesAtClose[0].close, true, "the frame written before the close says goodbye");
    assert.deepEqual(framesAtClose[0].lines, [], "a goodbye frame is a whole state, so lines stay a list");
    assert.equal(
      existsSync(join(dir, "frame.json")),
      false,
      "the stale goodbye frame is not left for the next pane to read and die on",
    );
    assert.deepEqual(warnings, []);
  }

  // ---------- retire with nothing owned: silence, and not even a directory ----------
  // Every process that draws nothing still asks on every turn, and one that owns no pane has
  // nothing to retire: a goodbye frame would make a dead per-pid directory on the way out.
  {
    const { paneBridge, fake, warnings } = bridge(121);

    await paneBridge.retire();

    assert.equal(fake.count("session.new_layer"), 0);
    assert.equal(fake.count("session.close_layer"), 0, "there is no layer of ours to close");
    assert.equal(fake.count("session.view"), 0, "and no view is read for it");
    assert.equal(
      existsSync(stateDir(ROOT, WINDOW, 121)),
      false,
      "no state directory is made for a pane that never existed",
    );
    assert.deepEqual(warnings, []);
  }

  // ---------- an empty publish is not a publish ----------
  // A pane is born on the first frame that has a row, and an empty body draws nothing at all: no
  // frame, no pane, and not even the directory the renderer is launched into.
  {
    const { paneBridge, fake, warnings } = bridge(122);

    paneBridge.publish([]);

    assert.equal(fake.count("session.new_layer"), 0, "an empty publish makes no pane");
    assert.equal(existsSync(stateDir(ROOT, WINDOW, 122)), false, "and does not make the feed's directory");

    // Not a frame either: a pane that is already up keeps the frame it has.
    await paneBridge.claim();
    paneBridge.publish(["x"]);
    const shown = readFrame(paneBridge.dir);
    paneBridge.publish([]);
    assert.deepEqual(readFrame(paneBridge.dir), shown, "an empty publish repaints nothing");
    assert.deepEqual(warnings, []);
    await paneBridge.close();
  }

  // ---------- the comeback: a retired pane is re-created, and its feed is live again ----------
  // `open()` starts the geometry watch on its first call only, so a retire that stopped watching
  // without reopening the feed would leave the next pane permanently deaf: no report, no repaint,
  // and every calibration waiting out its timeout.
  {
    const dir = stateDir(ROOT, WINDOW, 123);
    const reports = [];
    const { paneBridge, fake } = bridge(123, { onGeometry: (geometry) => reports.push(geometry) });
    await paneBridge.claim();
    await reportUntil(
      dir,
      { seq: 1, cols: 44, rows: PANE_ROWS },
      () => reports.length === 1,
      "the first pane's report",
    );
    assert.equal(reports[0].cols, 44, "the first pane's size reached the owner");

    await paneBridge.retire();
    assert.equal(fake.count("session.close_layer"), 1, "the pane this process retired is gone");

    // The tab is free again, which is the ordinary claim: nothing was latched by the retire.
    fake.answers("session.view", ok(oneWindow([])), ok(oneWindow([block(BLOCK)])));
    assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: BLOCK, layerId: LAYER });
    await reportUntil(
      dir,
      { seq: 1, cols: 60, rows: PANE_ROWS },
      () => reports.length === 2,
      "the comeback pane's size report",
    );
    assert.equal(reports[1].cols, 60, "the comeback pane's size reached the owner");
    assert.equal(paneBridge.width(), 60);

    await paneBridge.close();
  }

  // ---------- the comeback calibrates from the bounds it was really created at ----------
  // `calibrate()` solves from the height this bridge believes the pane is at, and every new layer
  // is made at the default `bounds`. A comeback that kept the retired pane's solved height would
  // solve a line from a point the pane is not at, and a realistic slope lands it on the minimum.
  {
    const dir = stateDir(ROOT, WINDOW, 124);
    const { paneBridge, fake } = bridge(124, {}, { "session.resize_layer": paneReports(dir, AFFINE) });
    await paneBridge.claim();
    // The first pane is solved to ten rows, which leaves the bridge believing it is 0.2 high.
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    assert.equal(await paneBridge.calibrate(), PANE_ROWS);
    assert.equal(fake.body("session.resize_layer", 1).bounds[3], 0.2, "the first pane settled at the solved height");

    await paneBridge.retire();
    fake.answers("session.view", ok(oneWindow([])), ok(oneWindow([block(BLOCK)])));
    assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: BLOCK, layerId: LAYER });

    // The new layer is at the default bounds, so the pane reports those rows again.
    writeGeometry(dir, { seq: 9, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    assert.equal(await paneBridge.calibrate(), PANE_ROWS, "the comeback still lands on ten rows");
    assert.equal(
      fake.body("session.resize_layer", 2).bounds[3],
      0.7,
      "the comeback is probed from its own 0.35 (2 x 0.35), not from the retired pane's 0.2 (2 x 0.2 = 0.4)",
    );

    await paneBridge.close();
  }

  // ---------- a comeback has no first measurement, so it is not calibrated at all ----------
  // The row count a pane settles at is only changed by a real window resize, so this is the case that
  // decides how a comeback lives: the wiring calibrates in the same task that created the layer, and a
  // fresh renderer needs tens of milliseconds to write its own report. If the retired pane's
  // `geometry.json` were still there, `calibrate()` would pair the dead pane's rows with the height the
  // bridge believes the pane is at - `bounds`, since `create()` puts every layer there - and solve a
  // line through a point the new pane never was: 10 rows at 0.2 read as 10 rows at 0.35, which lands
  // the pane at 16 rows for the rest of the session. So the retire deletes it, and the ordinary
  // first-pane path is what a comeback takes: nothing measured, nothing to solve.
  {
    const dir = stateDir(ROOT, WINDOW, 125);
    const { paneBridge, fake } = bridge(125, {}, { "session.resize_layer": paneReports(dir, AFFINE) });
    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    assert.equal(await paneBridge.calibrate(), PANE_ROWS, "the first pane settles at ten rows");
    assert.equal(existsSync(join(dir, "geometry.json")), true, "and its report is on disk, as the pane left it");

    await paneBridge.retire();

    // Deleted by the retire, not by this test: the file the pane spoke through must not outlive it.

    assert.equal(existsSync(join(dir, "geometry.json")), false, "the dead pane's report is removed with it");

    fake.answers("session.view", ok(oneWindow([])), ok(oneWindow([block(BLOCK)])));
    assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: BLOCK, layerId: LAYER });
    const resizes = fake.count("session.resize_layer");

    assert.equal(
      await paneBridge.calibrate(),
      null,
      "a fresh pane that has not reported yet has no height to solve from",
    );
    assert.equal(
      fake.count("session.resize_layer"),
      resizes,
      "and nothing was resized on the strength of a dead pane's rows",
    );

    await paneBridge.close();
  }

  // ---------- a re-claim that is not a retire starts from no report at all ----------
  // A pane can vanish without a retire - a renderer crash, a human closing the floating pane - and
  // the next `assert()` claims the tab through the same `create()` a first claim takes. Nothing was
  // cleaned on the way out, so the dead pane's geometry.json is still on disk, and the wiring
  // calibrates in the same task that created the layer. Both the report and the dedupe key have to
  // go with the pane: the stale rows would be solved as if they were the new pane's, and a
  // byte-identical first report - which a comeback at the same bounds always is - would be
  // swallowed, leaving the owner painting a pane it never heard from.
  {
    const dir = stateDir(ROOT, WINDOW, 126);
    const reports = [];
    const { paneBridge, fake } = bridge(
      126,
      { onGeometry: (geometry) => reports.push(geometry) },
      { "session.resize_layer": paneReports(dir, AFFINE) },
    );
    await paneBridge.claim();
    writeGeometry(dir, { seq: 1, cols: 44, rows: AFFINE(PANE_BOUNDS[3]) });
    assert.equal(await paneBridge.calibrate(), PANE_ROWS, "the first pane settles at ten rows");
    assert.equal(
      fake.body("session.resize_layer", 1).bounds[3],
      0.2,
      "solved to 0.2, so a stale report would solve from 0.2",
    );

    // The size the dead pane last reported, which is what a stale geometry.json holds: ten rows at
    // the 0.2 it was solved to, read by the next calibration as ten rows at the 0.35 it is not.
    const dead = { seq: 9, cols: 44, rows: PANE_ROWS };
    const told = reports.length;
    // Written until the owner has seen it: a write in the instant the watch is armed can be missed,
    // and the report that must not be swallowed is this exact one.
    const untilReported = async (count, label) => {
      const deadline = Date.now() + 4000;
      while (reports.length < count) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        writeGeometry(dir, dead);
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
    };
    await untilReported(told + 1, "the first pane's report");
    assert.equal(existsSync(join(dir, "geometry.json")), true, "and its report is on disk, as the pane left it");

    // The pane goes without saying goodbye: the ordinary re-claim, not the retire.
    fake.answers("session.view", ok(oneWindow([])), ok(oneWindow([block(BLOCK)])));
    assert.deepEqual(
      await paneBridge.assert(),
      { role: "owner", blockId: BLOCK, layerId: LAYER },
      "the vanished pane is claimed again",
    );
    assert.equal(existsSync(join(dir, "geometry.json")), false, "the dead pane's report is not left for the new one");

    const resizes = fake.count("session.resize_layer");
    assert.equal(
      await paneBridge.calibrate(),
      null,
      "a re-created pane that has not reported yet has no height to solve from",
    );
    assert.equal(
      fake.count("session.resize_layer"),
      resizes,
      "and nothing is resized on the strength of a dead pane's rows",
    );

    // The dedupe key went with the file: the re-created pane's first report is byte-identical to
    // the dead one's last, and it still reaches the owner - which is what makes it repaint at the
    // pane it just made.
    await untilReported(told + 2, "the re-created pane's identical report");
    assert.equal(reports.at(-1).rows, PANE_ROWS, "the re-created pane's size reached the owner");

    await paneBridge.close();
  }

  // ---------- the pane reports a new size: the owner is told to re-render at that width ----------
  {
    const dir = stateDir(ROOT, WINDOW, 107);
    const reports = [];
    const { paneBridge } = bridge(107, { onGeometry: (geometry) => reports.push(geometry) });
    // The first write makes the directory and starts the watch, exactly as the owner's first
    // render does before the pane has reported anything.
    paneBridge.publish(["x"]);

    await reportUntil(
      dir,
      { seq: 1, cols: 52, rows: PANE_ROWS },
      () => reports.length > 0,
      "the owner to see the pane's geometry",
    );
    assert.equal(reports[0].cols, 52, "the geometry that triggered the re-render");
    assert.equal(paneBridge.width(), 52);

    // The re-render that report triggered renders for the width the pane just reported, and the
    // frame it writes says so: cols is the width the lines were drawn for, not the old one.
    paneBridge.publish(["x", "y"]);
    assert.equal(readFrame(dir).cols, 52, "the frame after the report is rendered for the new width");

    await paneBridge.close();
  }

  // ---------- a re-claimed pane counts its own reports from one again ----------
  // A pane that died and was re-claimed in the same process is a fresh program, so its geometry
  // counter restarts. A report has to be read as new because of what it says, not because its
  // seq is above the dead pane's last one - otherwise the owner would never re-render again.
  {
    const dir = stateDir(ROOT, WINDOW, 108);
    const reports = [];
    const { paneBridge } = bridge(108, { onGeometry: (geometry) => reports.push(geometry) });
    paneBridge.publish(["x"]);
    await reportUntil(dir, { seq: 7, cols: 44, rows: 30 }, () => reports.length === 1, "the first pane's report");

    await reportUntil(
      dir,
      { seq: 1, cols: 52, rows: PANE_ROWS },
      () => reports.length === 2,
      "the re-claimed pane's report",
    );
    assert.equal(reports[1].cols, 52);

    await paneBridge.close();
  }

  console.log(`pane-bridge-publish: ${assertions()} assertions passed`);
} finally {
  rmSync(ROOT, { recursive: true, force: true });
}
