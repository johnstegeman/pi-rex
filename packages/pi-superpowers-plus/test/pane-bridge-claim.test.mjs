// The pane is the registry. Several pi processes share one Rex window - the root session, extra
// splits, and every subagent, each a real pi process loading this extension - so exactly one of
// them may own the widget, and the others must draw nothing at all.
//
// Ownership is therefore asked of Rex itself: does THIS window already hold a block whose label
// starts with `Superpowers: `? Found means silent. Nothing found means create one, then re-read the
// view, because two processes can both find nothing and both create. The check runs again before
// every render, so a raced duplicate, a vanished pane and a foreign pane all converge on the next
// trigger. The prefix, not an exact label, is the key: two processes in one tab rarely share a
// topic, and they must still see each other's pane.
//
// The fake is a transport, not a decision: every reply below is a body the real `rex api call`
// prints, and every assertion is about the ids the bridge returns and the bytes it sent.
import nodeAssert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createPaneBridge, WIDGET_LABEL_PREFIX } from "../pane/pane-bridge.mjs";
import { PANE_BOUNDS } from "../pane/pane-layout.mjs";
import { readFrame } from "../pane/pane-protocol.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

const SESSION = "session:s";
const WINDOW = "window:w1";
const LABEL = "Superpowers: widget pane title";
const OTHER_LABEL = "Superpowers: a different topic";
// Pinned as a literal: every other expectation is computed from the constant, and a trailing space
// lost there would keep this whole file green while breaking the boundary with the widget's title.
assert.equal(WIDGET_LABEL_PREFIX, "Superpowers: ", "the registry key keeps its trailing space");
// The renderer argv arrives from the caller; the bridge never resolves it, so a placeholder is
// the whole of what this test has to know about it.
const COMMAND = ["/opt/m/pi/1.5.0/pi/pi", "/p/pane/widget-pane.mjs"];
const CWD = "/ws/pi-rex";

const ROOT = mkdtempSync(join(tmpdir(), "pane-bridge-claim-"));

const ok = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });
const failed = (message) => ({ code: 1, stdout: "", stderr: `Error: ${message}` });

const block = (blockId, label = LABEL) => ({ block_id: blockId, label, flavor: "com.superlogical.terminal.shell" });
const layer = (blocks, layerId = "layer:l1") => ({ layer_id: layerId, kind: "floating", blocks });
const viewOf = (windows) => ({ revision: 7, session_id: SESSION, windows });
const oneWindow = (blocks, windowId = WINDOW, layerId = "layer:l1") =>
  viewOf([{ window_id: windowId, layers: [layer(blocks, layerId)] }]);
const newLayer = (layerId, blockId) => ok({ layer_id: layerId, block_ids: [blockId], revision: 8 });

/** The parsed `stdout` of a reply, or undefined when it is not the JSON object a body is. */
function replyBodyOf(reply) {
  if (typeof reply !== "object" || reply === null) return undefined;
  try {
    const parsed = JSON.parse(String(reply.stdout));
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What Rex STORES when it is sent `label`: the server trims whitespace from both ends.
 *
 * This is the fake's one job that is not transport. A label sent as `"Superpowers: "` comes back
 * as `"Superpowers:"`, which the registry prefix does not match - so a pane born under the bare
 * prefix is a pane this process reads as gone and abandons. A fake that painted back whatever it
 * was sent would pass that case.
 */
const rexStores = (label) => String(label).trim();

/** Every label this file sent as a block's, so the registry invariant can be asserted once. */
const registryLabels = [];

/**
 * A fake `rex`: `routes` maps an API method to the body it answers with, one per call in array
 * form, the last repeating. A method with no route is a failure, so an unexpected call is visible
 * rather than silently answered. `calls` records `[cmd, ...args]` so a test can assert on the exact
 * invocation - including the JSON body the bridge built.
 *
 * REAL Rex reports the label it was given, so this fake keeps every label the bridge WROTE - a
 * create's `layout.block.label`, a `set_block_label` payload - and paints the blocks it created with
 * that label rather than with a friendly one from the route. A scenario's canned view says which
 * blocks are in the tab and which have vanished; the label on OUR blocks comes from the bridge. A
 * fake that answered with a prefixed label no matter what was sent would let a label that fails the
 * registry key pass every case.
 */
function fakeRex(routes) {
  const queues = new Map(Object.entries(routes).map(([method, replies]) => [method, [replies].flat()]));
  const calls = [];
  /** The label this process wrote, per block id. A block it never wrote keeps its canned label. */
  const written = new Map();

  /** `body`, as Rex shows it: our own blocks wearing the label we sent them. */
  function asRexShows(body) {
    if (typeof body !== "object" || body === null) return body;
    const shown = structuredClone(body);
    const windows = Array.isArray(shown.windows)
      ? shown.windows
      : typeof shown.result === "object" && shown.result !== null && Array.isArray(shown.result.windows)
        ? shown.result.windows
        : [];
    for (const window of windows) {
      for (const layer of Array.isArray(window?.layers) ? window.layers : []) {
        for (const painted of Array.isArray(layer?.blocks) ? layer.blocks : []) {
          const label = written.get(painted?.block_id);
          if (label !== undefined) painted.label = label;
        }
      }
    }
    return shown;
  }

  /** Remember the label a request wrote, keyed by the block it landed on. */
  function remember(method, request, reply) {
    if (typeof request !== "object" || request === null) return;
    if (method === "session.set_block_label") {
      written.set(request.block_id, rexStores(request.label));
      registryLabels.push(request.label);
      return;
    }
    if (method !== "session.new_layer") return;
    const created = replyBodyOf(reply)?.block_ids;
    const blockId = Array.isArray(created) ? created[0] : undefined;
    const label = request.layout?.block?.label;
    if (typeof label === "string") registryLabels.push(label);
    if (typeof blockId === "string" && typeof label === "string") written.set(blockId, rexStores(label));
  }

  const exec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    const method = args[4];
    const queue = queues.get(method);
    if (queue === undefined) return failed(`unknown method ${method}`);
    // The last reply repeats: a scenario that reads the view more times than it listed is
    // still answered, rather than quietly failing for a reason the test did not intend.
    const reply = queue.length > 1 ? queue.shift() : queue[0];
    if (reply instanceof Error) throw reply;
    const request = typeof args[5] === "string" ? JSON.parse(args[5]) : undefined;
    remember(method, request, reply);
    if (method !== "session.view") return reply;
    const body = replyBodyOf(reply);
    return body === undefined ? reply : { ...reply, stdout: JSON.stringify(asRexShows(body)) };
  };
  return {
    exec,
    calls,
    /** How many calls asked for `method`. */
    count: (method) => calls.filter((call) => call.includes(method)).length,
    /** The parsed body of the nth (0-based) call to `method`. */
    body: (method, n = 0) => JSON.parse(calls.filter((call) => call.includes(method))[n].at(-1)),
  };
}

function bridge(fake, overrides = {}) {
  const warnings = [];
  const paneBridge = createPaneBridge({
    exec: fake.exec,
    sessionId: SESSION,
    windowId: WINDOW,
    pid: 101,
    tmpdir: ROOT,
    warn: (message) => warnings.push(message),
    command: COMMAND,
    cwd: CWD,
    ...overrides,
  });
  return { paneBridge, warnings };
}

/** Let the relabel a publish asked for finish, since `publish` itself draws and returns. */
const settle = () => new Promise((resolve) => setImmediate(resolve));

/** The same, for a case whose fake holds its replies open: renames are chained, so a timer. */
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- a labelled block in this window: silent, and nothing is created ----------
{
  // The `result` envelope an older/other caller wraps the body in; the bare body the CLI prints
  // is exercised below. Either shape has to read the same.
  const fake = fakeRex({ "session.view": ok({ result: oneWindow([block("block:b1"), block("block:b2", "shell")]) }) });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  // One read, no create, no close: the check is the whole answer.
  assert.equal(fake.count("session.new_layer"), 0);
  assert.equal(fake.count("session.close_layer"), 0);
  assert.equal(fake.calls.length, 1);
  assert.deepEqual(fake.calls[0], ["rex", "api", "call", "-s", SESSION, "session.view"]);
  // Silence is the designed answer, not a failure to report.
  assert.deepEqual(warnings, []);
}

// ---------- no labelled block anywhere: one create, then verify ----------
{
  const fake = fakeRex({
    "session.view": [ok(oneWindow([block("block:b1", "shell")])), ok(oneWindow([block("block:b9")]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  // Created once, and verified by a second read - the create's own word is not enough.
  assert.equal(fake.count("session.new_layer"), 1);
  assert.equal(fake.count("session.view"), 2);

  // The request is the pane: this window, these bounds, unfocused, one labelled terminal whose
  // command is the renderer argv exactly as the caller gave it. No title has been published yet, so
  // the block wears the birth label - the prefix plus one word, because the bare prefix is a label
  // Rex's trim takes out of the registry (see the invariant at the end of this file).
  assert.deepEqual(fake.body("session.new_layer"), {
    session_id: SESSION,
    window_id: WINDOW,
    bounds: PANE_BOUNDS,
    focus: false,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: `${WIDGET_LABEL_PREFIX}widget`,
        options: { command: COMMAND, cwd: CWD, exit: { on_completion: true } },
      },
    },
  });
  assert.deepEqual(fake.calls[1].slice(0, 6), ["rex", "api", "call", "-s", SESSION, "session.new_layer"]);
  // A pane created on the first ask is the ordinary path: nothing to report.
  assert.deepEqual(warnings, []);
}

// ---------- a labelled block in ANOTHER window is not ours to respect ----------
{
  // The dedupe key is the tab, not the session: pi-rex's tab has several windows, and a widget
  // in a neighbour is a pane the user put there.
  const fake = fakeRex({
    "session.view": [
      ok(
        viewOf([
          { window_id: "window:w2", layers: [layer([block("block:b1")], "layer:other")] },
          { window_id: WINDOW, layers: [layer([block("block:b2", "shell")])] },
        ]),
      ),
      ok(oneWindow([block("block:b9")])),
    ],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  assert.equal(fake.count("session.new_layer"), 1);
  assert.equal(fake.body("session.new_layer").window_id, WINDOW);
}

// ---------- a raced double-create: the larger block id gives way ----------
{
  // Both processes found nothing and both created. The verification read sees both, and the
  // tie-break is the id: the larger one closes its own layer and reports silence. The two panes
  // carry different topics, as two processes in one tab do.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b1", LABEL), block("block:b9", OTHER_LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.close_layer": ok({ revision: 9 }),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], OTHER_LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.equal(fake.count("session.close_layer"), 1);
  assert.equal(fake.body("session.new_layer").layout.block.label, OTHER_LABEL, "our pane carried our topic");
  assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: "layer:mine" });
  // Losing a race is ordinary: the other process's widget is on screen.
  assert.deepEqual(warnings, []);
}

// ---------- the smaller id keeps its pane, and leaves the loser to close itself ----------
{
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b1", LABEL), block("block:b9", OTHER_LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
  });
  const { paneBridge } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.equal(fake.count("session.close_layer"), 0);
}

// ---------- mayOwn(): the read-only question, asked before anything is created ----------
{
  // A widget already in this window belongs to another process: this one may not own the tab,
  // and must not spend a `bd` query on it. The answer costs one view read and nothing else.
  const taken = fakeRex({ "session.view": ok(oneWindow([block("block:b1")])) });
  const takenBridge = bridge(taken, { pid: 102 });
  assert.equal(await takenBridge.paneBridge.mayOwn(), false, "a labelled block here is somebody else's widget");
  assert.equal(taken.count("session.new_layer"), 0, "asking may never create a pane");
  assert.equal(taken.count("session.close_layer"), 0);
  assert.deepEqual(takenBridge.warnings, []);

  // No widget anywhere: this process may own the tab - and still nothing is created, because
  // the pane is born on the first frame there is something to show, not before it.
  const free = fakeRex({ "session.view": ok(oneWindow([block("block:b1", "shell")])) });
  const freeBridge = bridge(free, { pid: 103 });
  assert.equal(await freeBridge.paneBridge.mayOwn(), true, "an empty tab is this process to take");
  assert.equal(free.count("session.new_layer"), 0, "mayOwn is a question, not a claim");
  assert.equal(free.count("session.view"), 1);

  // A view that cannot be read is no evidence either way: claim nothing, create nothing.
  const broken = fakeRex({ "session.view": failed("the server is not answering") });
  const brokenBridge = bridge(broken, { pid: 104 });
  assert.equal(await brokenBridge.paneBridge.mayOwn(), false, "an unreadable view is not an empty one");
  assert.equal(broken.count("session.new_layer"), 0);
}

// ---------- assert(): own pane vanished -> claim again ----------
{
  // The pane was closed (or its renderer exited) while this process kept running. The next render
  // re-claims, so a lost pane comes back on the next turn instead of at the next pi start.
  const fake = fakeRex({
    "session.view": [
      ok(oneWindow([])),
      ok(oneWindow([block("block:b1")])),
      ok(oneWindow([])),
      ok(oneWindow([block("block:b2")])),
    ],
    "session.new_layer": [newLayer("layer:mine", "block:b1"), newLayer("layer:again", "block:b2")],
  });
  const { paneBridge } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.deepEqual(await paneBridge.assert(), { role: "owner", blockId: "block:b2", layerId: "layer:again" });
  assert.equal(fake.count("session.new_layer"), 2);
  assert.equal(fake.count("session.view"), 4);
}

// ---------- assert(): own pane alive and alone -> still the owner, nothing created ----------
{
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b1")])), ok(oneWindow([block("block:b1")]))],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
  });
  const { paneBridge } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.deepEqual(await paneBridge.assert(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.equal(fake.count("session.new_layer"), 1);
}

// ---------- assert(): a foreign labelled block appeared -> close own, go silent ----------
{
  // The moment both processes are provably looking, the check no longer needs an ordering
  // assumption: whoever sees a foreign widget in its own window stands down.
  const fake = fakeRex({
    "session.view": [
      ok(oneWindow([])),
      ok(oneWindow([block("block:b1")])),
      ok(oneWindow([block("block:b1"), block("block:b2")])),
    ],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
  });
  const { paneBridge } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: "layer:mine" });

  // And it stays silent while the foreign widget is there, without creating anything.
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 1);
  assert.equal(fake.count("session.close_layer"), 1);
}

// ---------- a stand-down whose layer is already gone is closed, not warned about ----------
{
  // The pane died and a foreign block took the tab, so `session.close_layer` answers not-found -
  // which is the state the stand-down was trying to reach. The pane is off the tab, which is all
  // a stand-down asks for, and it must not spend the process's one warning saying otherwise.
  const fake = fakeRex({
    "session.view": [
      ok(oneWindow([])),
      ok(oneWindow([block("block:b1")])),
      ok(oneWindow([block("block:b1"), block("block:b2")])),
    ],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
    "session.close_layer": failed("not found: layer:mine"),
  });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.equal(fake.count("session.close_layer"), 1, "the close is still attempted");
  assert.deepEqual(warnings, [], "a layer that is already gone is closed, not a warning");
}

// ---------- a stand-down whose close really failed still says so, once ----------
{
  const fake = fakeRex({
    "session.view": [
      ok(oneWindow([])),
      ok(oneWindow([block("block:b1")])),
      ok(oneWindow([block("block:b1"), block("block:b2")])),
    ],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
    "session.close_layer": failed("internal: the session is wedged"),
  });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.equal(warnings.length, 1, "one line, because that pane is still on the tab");
  assert.match(warnings[0], /could not be closed/);
  assert.match(warnings[0], /wedged/);
}

// ---------- the view cannot be read: warn once, draw nothing, never create ----------
{
  // Without an answer from Rex there is no way to know whether a widget is already up, and a
  // guessed duplicate is worse than no widget.
  const fake = fakeRex({ "session.view": failed("the server is not answering") });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 0);
  // One clear warning per process, not one per render.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /view of session:s could not be read/);
  assert.match(warnings[0], /the server is not answering/);
}

// ---------- a create that Rex refuses: warn once, and never retried in a loop ----------
{
  const fake = fakeRex({ "session.view": ok(oneWindow([])), "session.new_layer": failed("bad_request: layout") });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  // A pane that cannot be made is not attempted again on every trigger.
  assert.equal(fake.count("session.new_layer"), 1);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /bad_request: layout/);
}

// ---------- a pane that vanished before verification: closed again, never re-created ----------
{
  // The renderer exited the instant it started (a bad interpreter, say). Re-creating it on every
  // render would flash a pane per turn, so this process gives up after the one attempt - and it
  // closes the layer it made first, because no process will ever hold an id for it again.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([]))],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
    "session.close_layer": ok({ revision: 9 }),
  });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 1);
  assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: "layer:mine" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /gone from window:w1/);
  assert.match(warnings[0], /closed again/);
}

// ---------- a body that is no view at all: read as unreadable, never as an empty window ----------
// `rex api call` can print an error body and still exit 0. Reading that as "nothing is in this
// window" would create a second pane over the live owner's, which is the one duplicate this module
// exists to prevent.
for (const body of [{}, { error: "internal: the session view broke" }, { windows: null }]) {
  const fake = fakeRex({ "session.view": ok(body) });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.deepEqual(await paneBridge.assert(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 0);
  assert.equal(fake.count("session.close_layer"), 0);
  // One warning per process, not one per render, and it says why nothing was drawn.
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /view of session:s carried no windows/);
}

// ---------- a create that named a layer but no block: closed, never stranded ----------
{
  // The reply can carry a layer with a null `block_ids`. The renderer is already running in it and
  // no id can ever verify or watch it, so it is closed rather than left floating over the tab with
  // nobody holding an id for it.
  const fake = fakeRex({
    "session.view": ok(oneWindow([])),
    "session.new_layer": ok({ layer_id: "layer:mine", block_ids: null, revision: 8 }),
    "session.close_layer": ok({ revision: 9 }),
  });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.deepEqual(fake.body("session.close_layer"), { session_id: SESSION, layer_id: "layer:mine" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /without a block id/);
}

// ---------- a hostile exec seam: a rejection is a failed call, not a throw ----------
{
  const fake = fakeRex({ "session.view": new Error("spawn rex ENOENT") });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /ENOENT/);
}

// ---------- no renderer command: refuse to create rather than float a shell ----------
{
  // A block whose options carry no command starts an interactive shell over the user's tab.
  const fake = fakeRex({ "session.view": ok(oneWindow([])) });
  const { paneBridge, warnings } = bridge(fake, { command: undefined });
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 0);
  assert.equal(warnings.length, 1);
}

// ---------- a differently-titled widget is still the widget ----------
{
  // Two processes in one tab rarely share a topic - a second pour, or one process mid `bd update`
  // - and both must still see the other's pane, or the tab grows a second widget.
  const fake = fakeRex({ "session.view": ok(oneWindow([block("block:b9", OTHER_LABEL)])) });
  const { paneBridge, warnings } = bridge(fake);
  assert.deepEqual(await paneBridge.claim(), { role: "silent" });
  assert.equal(fake.count("session.new_layer"), 0, "a widget under another title is still a widget");
  assert.deepEqual(warnings, []);
}

// ---------- a label without the prefix is nobody's widget ----------
{
  // The old literal, and any other label a neighbour put on the tab, is not a superpowers widget:
  // neither silences a process nor makes an owner stand down.
  const fake = fakeRex({
    "session.view": [
      ok(oneWindow([block("block:b9", "superpowers-widget"), block("block:b8", "reviewer")])),
      ok(oneWindow([block("block:b9", "superpowers-widget"), block("block:b8", "reviewer"), block("block:b1", LABEL)])),
    ],
    "session.new_layer": newLayer("layer:mine", "block:b1"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.equal(fake.count("session.new_layer"), 1, "an unprefixed neighbour does not take the tab");

  // And it never takes the tab back from the owner either: `assert()` re-reads the same view.
  assert.deepEqual(await paneBridge.assert(), { role: "owner", blockId: "block:b1", layerId: "layer:mine" });
  assert.equal(fake.count("session.close_layer"), 0, "an unprefixed neighbour never stands an owner down");
  assert.deepEqual(warnings, []);
}

// ---------- the create is labelled with the title ----------
{
  // The pane is born on the first frame there is something to show, so that frame's title is the
  // block's label from the start: the human reads it as the pane's title.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  assert.equal(fake.body("session.new_layer").layout.block.label, LABEL, "the created pane carries the title");
  assert.deepEqual(warnings, []);
}

// ---------- a pane born before any title is published is still in the registry ----------
{
  // The first frame can arrive with no title at all - a molecule whose topic is not known yet. The
  // block `create()` makes still has to satisfy the registry key AFTER Rex's trim, or this process's
  // own verification read reports its pane as gone and gives the widget up, and a neighbour would
  // not go silent on it either. That is why the birth label is the prefix plus a word rather than
  // the prefix: the prefix alone trims to `Superpowers:`, which matches no key.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9")]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["a row with no title"]);
  const born = { role: "owner", blockId: "block:b9", layerId: "layer:mine" };
  assert.deepEqual(await paneBridge.claim(), born, "the untitled pane verifies against the label it was born with");
  assert.deepEqual(await paneBridge.assert(), born, "and the next trigger still owns it");
  assert.equal(fake.count("session.new_layer"), 1, "one pane, never a second one");
  assert.equal(fake.count("session.close_layer"), 0, "and the pane it made was never given up");

  // And a second process in the same tab sees that untitled pane for what it is.
  const neighbour = bridge(fake, { pid: 105 });
  assert.deepEqual(await neighbour.paneBridge.claim(), { role: "silent" }, "a neighbour goes silent on it");
  assert.equal(fake.count("session.new_layer"), 1, "and makes no pane of its own");
  assert.deepEqual(warnings, []);
}

// ---------- a title given BEFORE the claim is the label the created pane is born with ----------
{
  // The wiring's order: the title goes to the bridge synchronously, and the claim that creates the
  // pane runs after it. A create that ran first would ask Rex for a label the bridge had not been
  // told yet, and Rex's trim is what makes the bare prefix a dead end - the pane would be born
  // anonymous, and the frame that followed would have to fix it with a relabel that can be refused.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.setLabel(LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  assert.equal(fake.body("session.new_layer").layout.block.label, LABEL, "the pane is born titled");
  // And the frame that follows agrees with it, so no second call is spent renaming it.
  await settle();
  assert.equal(fake.count("session.set_block_label"), 0, "a titled birth needs no relabel");
  assert.deepEqual(warnings, []);
}

// ---------- a title Rex's trim would take out of the registry is refused ----------
{
  // `"Superpowers: "` passes a naive `startsWith` and is stored as `"Superpowers:"`, so a title
  // whose TRIMMED form carries no prefix is no title at all: writing it as the label would hide our
  // own pane from `labelledBlocks`, and the next assert would claim a second one.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9")]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.setLabel(WIDGET_LABEL_PREFIX);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  assert.equal(
    fake.body("session.new_layer").layout.block.label,
    `${WIDGET_LABEL_PREFIX}widget`,
    "the refused title left the birth label in place",
  );
  assert.equal(warnings.length, 1, "and said so once");
  assert.match(warnings[0], /does not carry/);
}

// ---------- a changed title relabels the live pane, once ----------
{
  // `session.set_block_label` retitles a running block, so a changed topic costs one call and
  // never a re-created pane - and a frame that repeats the title costs none.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", OTHER_LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.set_block_label": ok({ revision: 9 }),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  await settle();
  assert.equal(fake.count("session.set_block_label"), 0, "the create already carried the title");

  paneBridge.publish(["row"], OTHER_LABEL);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 1, "one call for the change");
  assert.deepEqual(fake.body("session.set_block_label"), {
    session_id: SESSION,
    block_id: "block:b9",
    label: OTHER_LABEL,
  });

  paneBridge.publish(["row"], OTHER_LABEL);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 1, "the same title again sends nothing");
  assert.equal(fake.count("session.new_layer"), 1, "and never a second pane");
  assert.deepEqual(warnings, []);
}

// ---------- a refused relabel: one warning, and the widget keeps drawing ----------
{
  // A status surface that stopped drawing because its own name was refused would be the worse
  // failure: the pane keeps the old title on the tab and this frame lands on it anyway.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.set_block_label": failed("bad_request: the label was refused"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  paneBridge.publish(["the next row"], OTHER_LABEL);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 1, "the relabel was attempted");
  assert.equal(warnings.length, 1, "and said so once");
  assert.match(warnings[0], /title could not be set/);
  assert.match(warnings[0], /label was refused/);
  assert.deepEqual(readFrame(paneBridge.dir).lines, ["the next row"], "the widget is still drawing");
}

// ---------- two titles asked for in one tick: one rename at a time, and the last one wins ----------
{
  // A rename is a `rex` call of its own, so two frames published in the same tick would otherwise
  // have both renames in flight at once - and Rex may apply the older one last, leaving the pane
  // showing a title `currentLabel` has already moved past. Publishing the newer title again would
  // then send nothing, because that is what `currentLabel` already says. Chaining each rename
  // behind the one before it is what makes the title asked for LAST the one on screen.
  const NEXT_LABEL = "Superpowers: the newer topic";
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.set_block_label": ok({ revision: 9 }),
  });
  // The renames are held open long enough that two unchained ones would overlap, and what is
  // counted is how many were ever in flight together.
  let inFlight = 0;
  let mostInFlight = 0;
  const exec = async (cmd, args) => {
    if (args[4] === "session.set_block_label") {
      inFlight += 1;
      mostInFlight = Math.max(mostInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 20));
      inFlight -= 1;
    }
    return fake.exec(cmd, args);
  };
  const { paneBridge, warnings } = bridge(fake, { exec });
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  paneBridge.publish(["a row"], OTHER_LABEL);
  paneBridge.publish(["a row"], NEXT_LABEL);
  await wait(120);

  assert.equal(fake.count("session.set_block_label"), 2, "both titles were sent, in turn");
  assert.equal(mostInFlight, 1, "one rename in flight at a time, so Rex cannot apply them out of order");
  assert.equal(fake.body("session.set_block_label", 0).label, OTHER_LABEL, "the first title asked for");
  assert.equal(fake.body("session.set_block_label", 1).label, NEXT_LABEL, "the last title asked for is the last sent");
  // And the title on the pane now is the newest one, so the next frame carrying it sends nothing.
  paneBridge.publish(["a row"], NEXT_LABEL);
  await wait(60);
  assert.equal(fake.count("session.set_block_label"), 2, "the newest title is the one already on the pane");
  assert.deepEqual(warnings, []);
}

// ---------- a refused relabel is retried by the next publish of the same title ----------
{
  // `currentLabel` moved to the new title before the reply arrived, so a failure that left it
  // there would keep the shown title and `currentLabel` divergent for the life of the process: the
  // pane keeps the old name, and re-publishing the title it never got would send nothing. The
  // previous name goes back on a failure, so the next frame carrying that title tries again.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.set_block_label": [failed("bad_request: the label was refused"), ok({ revision: 9 })],
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  paneBridge.publish(["the next row"], OTHER_LABEL);
  await settle();
  await settle();
  assert.equal(fake.count("session.set_block_label"), 1, "the first attempt was refused");

  paneBridge.publish(["the next row"], OTHER_LABEL);
  await settle();
  await settle();
  assert.equal(fake.count("session.set_block_label"), 2, "and the same title is retried, not skipped");
  assert.equal(fake.body("session.set_block_label", 1).label, OTHER_LABEL, "the retry asks for the title again");

  paneBridge.publish(["the next row"], OTHER_LABEL);
  await settle();
  await settle();
  assert.equal(fake.count("session.set_block_label"), 2, "a title Rex accepted is not sent a third time");
  assert.equal(warnings.length, 1, "the refusal cost one line, not one per frame");
  assert.match(warnings[0], /title could not be set/);
}

// ---------- a `warn` that throws does not wedge the rename chain ----------
//
// `call` is throw-free, but the line a refusal produces goes on to the caller's `warn`, which is
// not: an exception there would reject the chain, and every rename asked for afterwards would then
// never run - silently, for the life of the process, with the pane frozen on whatever title it
// happened to wear. A throw is therefore read as the refusal it accompanies.
{
  const AFTER_THROW = "Superpowers: the title after the throw";
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
    "session.set_block_label": [failed("bad_request: the label was refused"), ok({ revision: 9 })],
  });
  const { paneBridge } = bridge(fake, {
    warn: () => {
      throw new Error("the caller's warn threw");
    },
  });
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  // Refused, and saying so throws out of the caller's own `warn`.
  paneBridge.publish(["the next row"], OTHER_LABEL);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 1, "the refused relabel was attempted");

  // The next title is still sent: the throw did not become the chain's answer.
  paneBridge.publish(["the next row"], AFTER_THROW);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 2, "the rename after the refused one still ran");
  assert.equal(fake.body("session.set_block_label", 1).label, AFTER_THROW, "and it is the title this frame asked for");
}

// ---------- a topic-less title is no title at all: the guard lives in the publish ----------
{
  // A molecule with no topic yet titles as the bare prefix, and Rex's trim would store that as the
  // registry key minus its space - a name no process can see. `publish` is the call that names the
  // pane, so the guard lives there: the title is skipped in silence, the pane keeps the name it
  // was born with, and the process's one warning is saved for a failure that is worth it.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9")]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], WIDGET_LABEL_PREFIX);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  // And a frame that carries it again, now that the pane is live.
  paneBridge.publish(["another row"], WIDGET_LABEL_PREFIX);
  paneBridge.publish(["and another"], `${WIDGET_LABEL_PREFIX}  `);
  await settle();
  assert.equal(fake.count("session.set_block_label"), 0, "no rename was asked for");
  assert.equal(
    fake.body("session.new_layer").layout.block.label,
    `${WIDGET_LABEL_PREFIX}widget`,
    "the pane kept the birth label it was created under",
  );
  assert.deepEqual(readFrame(paneBridge.dir).lines, ["and another"], "and the frames are drawn anyway");
  assert.deepEqual(warnings, [], "a widget without a topic is not a failure worth a line");
}

// ---------- a title without the prefix never renames the pane out of the registry ----------
{
  // The label IS the registry key, so an unprefixed title written as the label would hide our own
  // pane from `labelledBlocks`: the next assert would find no widget in this tab and claim a second
  // one. The title is refused, the frame is still drawn, and the pane keeps the name it had.
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", LABEL)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], LABEL);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });

  paneBridge.publish(["a row under a title with no prefix"], "Widget pane title");
  // Whitespace alone is no more a widget's name than a sentence without the prefix is.
  paneBridge.publish(["a row under a blank title"], "   ");
  await settle();
  assert.equal(fake.count("session.set_block_label"), 0, "neither title was written as the label");
  assert.deepEqual(readFrame(paneBridge.dir).lines, ["a row under a blank title"], "the widget still draws");

  // Rex still shows the block under the label it had, because nothing rewrote it.
  assert.deepEqual(await paneBridge.assert(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  assert.equal(fake.count("session.new_layer"), 1, "and no second widget takes the tab");
  assert.equal(warnings.length, 1, "one line for the refused title, not one per frame");
  assert.match(warnings[0], /does not carry/);
  assert.match(warnings[0], /Widget pane title/);
}

// ---------- an overlong title is clamped before Rex sees it ----------
{
  // Rex caps a block label at 128 characters. The clamp is ours, so an overlong topic never makes
  // the create or the relabel fail.
  const long = `${WIDGET_LABEL_PREFIX}${"t".repeat(200)}`;
  const clamped = `${WIDGET_LABEL_PREFIX}${"t".repeat(128 - WIDGET_LABEL_PREFIX.length - 1)}…`;
  const fake = fakeRex({
    "session.view": [ok(oneWindow([])), ok(oneWindow([block("block:b9", clamped)]))],
    "session.new_layer": newLayer("layer:mine", "block:b9"),
  });
  const { paneBridge, warnings } = bridge(fake);
  paneBridge.publish(["row"], long);
  assert.deepEqual(await paneBridge.claim(), { role: "owner", blockId: "block:b9", layerId: "layer:mine" });
  const label = fake.body("session.new_layer").layout.block.label;
  assert.equal(label.length, 128, "the label Rex is given fits its cap");
  assert.equal(label, clamped, "the topic is cut, and the cut is visible");
  assert.deepEqual(warnings, []);
}

// The state directories this file wrote frames into are the test's own: nothing is left behind.
rmSync(ROOT, { recursive: true, force: true });

// ---------- every label this file sent Rex left the pane in the registry ----------
// The invariant behind the two cases above, asserted once over every create and relabel the file
// performed: what Rex STORES - the label, trimmed - has to carry the prefix. A bare `"Superpowers: "`
// is the shape that fails it, and it fails silently: the block is created, the label is stored
// without its trailing space, and the pane is a widget no process can see.
assert.ok(registryLabels.length >= 10, `the file sent Rex labels to check: ${registryLabels.length}`);
for (const label of registryLabels) {
  assert.ok(
    rexStores(label).startsWith(WIDGET_LABEL_PREFIX),
    `${JSON.stringify(label)} is stored as ${JSON.stringify(rexStores(label))}, which is no widget`,
  );
}

console.log(`pane-bridge-claim: ${assertions()} assertions passed`);
