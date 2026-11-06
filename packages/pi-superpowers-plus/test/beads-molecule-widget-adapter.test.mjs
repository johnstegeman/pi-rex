// Adapter wiring test for the pi-facing seam in beads-molecule-widget.ts.
// Node strips the TS types; the adapter's only pi imports are `import type`, erased.
//
// The widget is a Rex floating pane now, so what this test watches is what leaves the adapter:
// `rex whoami --json` names the tab, the pane bridge claims ONE pane in that tab, and the
// controller is bound to that bridge as its surface with the pi theme's colours. Nothing may ever
// reach `ui.setWidget` - this fake makes that call fatal - and a failed `whoami` must warn once and
// bind nothing rather than throw into the session. The scope probe stays `jj workspace root`, never
// git: the widget's molecule scope and its Rex tab are different keys and neither may guess.
//
// The `rex` half is a fake transport whose replies are the bodies the real `rex api call` prints.
// Where the real renderer answers through the filesystem, this fake does too: a
// `session.resize_layer` rewrites geometry.json with the row count that height really gives, so a
// calibration pass completes inside the test instead of waiting out its two-second report timeout.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { displayWidth } from "../extensions/beads-molecule-widget.mjs";
import widget from "../extensions/beads-molecule-widget.ts";
import { PANE_BOUNDS } from "../pane/pane-layout.mjs";
import { readFrame, stateDir, windowSlug, writeGeometry } from "../pane/pane-protocol.mjs";

const LABEL = "superpowers-widget";

// A colour code costs the pane no cells, and the pane clamps a line by its displayed width with the
// escapes left aside - so the width check here measures the plain twin of each line.
// biome-ignore lint/suspicious/noControlCharactersInRegex: an ANSI escape is a control character by definition
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;
const plain = (line) => line.replace(ANSI, "");

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Poll until `check()` holds: most of this file waits on an fs.watch event, which never pends. */
async function waitFor(check, what) {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Wait until `count()` stops growing: one refresh is several bd calls, not one. */
async function settles(count) {
  let last = count();
  for (let attempt = 0; attempt < 100; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 10));
    const now = count();
    if (now === last) return;
    last = now;
  }
  assert.fail("a bd refresh never settled");
}

// A `git` ahead on PATH that touches a marker and fails: the adapter must never spawn it.
const SHIM_DIR = mkdtempSync(join(tmpdir(), "widget-shim-"));
const GIT_MARKER = join(SHIM_DIR, "git-ran");
writeFileSync(join(SHIM_DIR, "git"), `#!/bin/sh\ntouch ${JSON.stringify(GIT_MARKER)}\nexit 1\n`);
chmodSync(join(SHIM_DIR, "git"), 0o755);
process.env.PATH = `${SHIM_DIR}:${process.env.PATH}`;

// The adapter warns through console.warn; one tap keeps every scenario's warning counted, and a
// scenario that ends green leaves the array empty.
let warnSink = [];
console.warn = (...args) => warnSink.push(args.map((arg) => String(arg)).join(" "));

const RAW = JSON.stringify([
  {
    molecule_id: "bd-mol-A",
    molecule_title: "superpowers-workflow",
    current_step: { id: "bd-mol-A.1", title: "Play back understanding", status: "in_progress", issue_type: "task" },
    next_step: null,
    steps: [
      {
        issue: {
          id: "bd-mol-A.1",
          title: "Play back understanding",
          labels: ["step:playback"],
          issue_type: "task",
          status: "in_progress",
        },
        status: "current",
        is_current: true,
      },
    ],
  },
]);

/** The row count the fake pane gets at a layer height: affine, so one calibration pass can solve. */
const rowsAt = (height) => Math.round(4 + 24 * Number(height));

/**
 * One fake pi, one Rex window, one state directory.
 *
 * `whoami` is the body `rex whoami --json` prints (null = the call fails); `jjRoot` is what
 * `jj workspace root` answers (null = not a jj workspace); `foreignWidget` puts a labelled block
 * belonging to somebody else in the tab.
 */
function makeHarness({ window, whoami, jjRoot = "/repo", foreignWidget = false }) {
  const handlers = {};
  const subs = {};
  const offCounts = {};
  const execCalls = [];
  const warnings = [];
  const dir = stateDir(tmpdir(), window, process.pid);
  const state = { jjRoot, whoami, created: null, geometrySeq: 0 };

  const ok = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

  /** Our tab's blocks: the widget finds a labelled block only once the bridge created one. */
  function blocks() {
    const found = [{ block_id: "block:shell", label: "shell" }];
    if (foreignWidget) found.push({ block_id: "block:foreign", label: LABEL });
    else if (state.created) found.push({ block_id: state.created.blockId, label: LABEL });
    return found;
  }

  const pi = {
    on: (event, handler) => {
      if (!handlers[event]) handlers[event] = [];
      handlers[event].push(handler);
    },
    events: {
      on: (name, callback) => {
        if (!subs[name]) subs[name] = [];
        subs[name].push(callback);
        return () => {
          offCounts[name] = (offCounts[name] ?? 0) + 1;
        };
      },
    },
    exec: async (cmd, args) => {
      execCalls.push([cmd, ...args]);
      if (cmd === "git") throw new Error("the widget must probe jj, not git");
      if (cmd === "jj") {
        if (state.jjRoot === null) return { code: 1, stdout: "", stderr: "Error: not a jj workspace" };
        return { code: 0, stdout: `${state.jjRoot}\n`, stderr: "" };
      }
      if (cmd === "rex") {
        if (args[0] === "whoami") {
          if (state.whoami === null) return { code: 1, stdout: "", stderr: "Error: nothing here answers" };
          if (typeof state.whoami === "string") return { code: 0, stdout: state.whoami, stderr: "" };
          return ok(state.whoami);
        }
        const method = args[4];
        const body = typeof args[5] === "string" ? JSON.parse(args[5]) : {};
        if (method === "session.view") {
          const layers = [{ layer_id: state.created?.layerId ?? "layer:main", kind: "floating", blocks: blocks() }];
          return ok({ revision: 1, session_id: "session:s", windows: [{ window_id: window, layers }] });
        }
        if (method === "session.new_layer") {
          state.created = { layerId: "layer:mine", blockId: "block:mine" };
          return ok({ layer_id: state.created.layerId, block_ids: [state.created.blockId], revision: 2 });
        }
        if (method === "session.close_layer") {
          state.created = null;
          return ok({ revision: 3 });
        }
        if (method === "session.resize_layer") {
          // A resize is a SIGWINCH in the real pane: it reports the new size and nothing else.
          state.geometrySeq += 1;
          writeGeometry(dir, { seq: state.geometrySeq, cols: 60, rows: rowsAt(body.bounds[3]) });
          return ok({ revision: 4 });
        }
        return { code: 1, stdout: "", stderr: `Error: unknown method ${method}` };
      }
      if (cmd === "bd") return { code: 0, stdout: RAW, stderr: "" };
      return { code: 1, stdout: "", stderr: `Error: unexpected command ${cmd}` };
    },
  };

  return {
    pi,
    handlers,
    subs,
    offCounts,
    execCalls,
    warnings,
    state,
    dir,
    /** The pi context for a turn: no TUI widget may ever be set through this ui. */
    ui: (theme = null) => ({
      theme,
      setWidget: () => {
        throw new Error("the adapter must never set a TUI widget");
      },
    }),
    start: (ctx) => handlers.session_start[0]({}, ctx),
    agentStart: (ctx) => handlers.agent_start[0]({}, ctx),
    shutdown: () => handlers.session_shutdown[0](),
    calls: (cmd) => execCalls.filter((call) => call[0] === cmd),
    methods: (method) => execCalls.filter((call) => call.includes(method)),
    frame: () => readFrame(dir),
    cleanup: () => rmSync(join(tmpdir(), "pi-rex", "widgets", windowSlug(window)), { recursive: true, force: true }),
  };
}

// ---------- `rex whoami` cannot name the tab: one warning, no pane, nothing bound ----------
for (const [caseName, whoami] of [
  ["a failed probe", null],
  ["a reply that is not JSON", "{ not json"],
  ["a reply that names no window", { session_id: "session:s" }],
]) {
  const h = makeHarness({ window: `window:adapter-${whoami === null ? "fail" : "shape"}`, whoami });
  warnSink = h.warnings;
  widget(h.pi);

  // Neither startup nor a turn may throw into the session...
  await h.start({ cwd: "/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();

  assert.equal(h.warnings.length, 1, `${caseName}: exactly one warning`);
  assert.match(h.warnings[0], /widget/, `${caseName}: the warning names the widget`);
  assert.equal(h.calls("rex").length, 1, `${caseName}: the probe is not retried in a loop`);
  assert.equal(h.subs["beads:changed"], undefined, `${caseName}: nothing is bound`);
  assert.equal(h.subs["superpowers:phase"], undefined, `${caseName}: nothing is bound`);
  assert.equal(h.calls("bd").length, 0, `${caseName}: an unbindable widget never queries bd`);
  assert.equal(h.methods("session.new_layer").length, 0, `${caseName}: no pane is made in a tab it cannot name`);
  h.cleanup();
}

// ---------- a Rex window: one pane claimed, the controller bound to it, the theme carried ----------
{
  const h = makeHarness({
    window: "window:adapter-owner",
    whoami: { session_id: "session:s", window_id: "window:adapter-owner" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  const theme = { fg: (_color, text) => `\u001b[38;5;99m${text}\u001b[0m` };
  await h.start({ cwd: "/repo", ui: h.ui(theme) });
  await tick();

  // The tab's identity is the first thing asked for, and the scope is still the jj workspace.
  assert.deepEqual(h.execCalls[0], ["rex", "whoami", "--json"], "the tab's identity is asked for first");
  assert.ok(
    h.calls("jj").some((call) => call.join(" ") === "jj workspace root"),
    "the molecule scope is still `jj workspace root`",
  );
  assert.equal(h.calls("git").length, 0, "the widget never probes git");

  // One pane, in this tab, unfocused, a labelled terminal that leaves with its renderer.
  assert.equal(h.methods("session.new_layer").length, 1, "exactly one pane is created");
  const request = JSON.parse(h.methods("session.new_layer")[0].at(-1));
  assert.equal(request.window_id, "window:adapter-owner", "the pane belongs to this tab");
  assert.equal(request.focus, false, "the widget never steals focus");
  assert.deepEqual(request.bounds, PANE_BOUNDS, "the pane sits where the design puts it");
  assert.equal(request.layout.block.label, LABEL, "the dedupe label");
  assert.equal(request.layout.block.flavor, "com.superlogical.terminal.shell");
  assert.deepEqual(request.layout.block.options.exit, { on_completion: true }, "the pane leaves with its renderer");

  // The renderer argv: an ABSOLUTE script (a relative one is not a module specifier under pi's own
  // runtime), the one state directory this owner writes, and never --cols/--rows, which would pin
  // the geometry and make the pane's SIGWINCH a no-op.
  const command = request.layout.block.options.command;
  assert.ok(Array.isArray(command) && command.length >= 2, "the block is given a command");
  const stateFlag = command.indexOf("--state");
  assert.ok(stateFlag > 0, "the renderer is told where this owner's frames live");
  assert.equal(command[stateFlag + 1], h.dir, "one state directory per (window, pid)");
  assert.ok(!command.includes("--cols") && !command.includes("--rows"), "the pane's own size is never pinned");
  const script = command.find((arg) => String(arg).endsWith("widget-pane.mjs"));
  assert.ok(script !== undefined, "the argv names the renderer");
  assert.ok(isAbsolute(script) && existsSync(script), `the renderer path is absolute and real: ${script}`);

  // Bound: both change sources, and no TUI widget anywhere (the fake ui throws if asked).
  assert.equal(h.subs["beads:changed"]?.length, 1, "beads:changed drives the widget");
  assert.equal(h.subs["superpowers:phase"]?.length, 1, "superpowers:phase drives the widget");

  // A refresh that lands before the pane has reported its size paints nothing - and does not crash.
  h.subs["superpowers:phase"][0]({ phase: "development" });
  await waitFor(() => h.calls("bd").length >= 1, "the phase to refresh through bd");
  await tick();
  assert.equal(h.frame()?.lines?.length ?? 0, 0, "no width yet, so nothing is painted");

  // The pane reports its size: the owner repaints at it, in the pi theme's own colours.
  writeGeometry(h.dir, { seq: 1, cols: 60, rows: rowsAt(PANE_BOUNDS[3]) });
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first paint once geometry lands");
  const painted = h.frame();
  assert.equal(painted.pid, process.pid, "the frame carries the real owner pid");
  assert.ok(
    painted.lines.every((line) => displayWidth(plain(line)) <= 59),
    "the pane keeps its last column free",
  );
  assert.ok(
    painted.lines.some((line) => line.includes("\u001b[38;5;99m")),
    "the lines carry ctx.ui.theme's colours",
  );

  // Calibration is wired: a geometry report is what triggers the one measuring pass.
  await waitFor(() => h.methods("session.resize_layer").length >= 1, "the pane to be calibrated");

  // Shutdown says goodbye to the pane, takes the layer down, and unbinds the controller.
  await h.shutdown();
  const goodbye = h.frame();
  assert.equal(goodbye.close, true, "the pane is told to close");
  assert.equal(h.methods("session.close_layer").length, 1, "the layer comes down");
  assert.equal(h.offCounts["beads:changed"], 1, "beads:changed unsubscribed on shutdown");
  assert.equal(h.offCounts["superpowers:phase"], 1, "superpowers:phase unsubscribed on shutdown");
  assert.deepEqual(h.warnings, [], "an owning session ends without a word");
  h.cleanup();
}

// ---------- a new session in the same process claims its own pane ----------
{
  const h = makeHarness({
    window: "window:adapter-restart",
    whoami: { session_id: "session:s", window_id: "window:adapter-restart" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await h.shutdown();
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(
    h.calls("rex").filter((call) => call.includes("whoami")).length,
    2,
    "the new session resolves its own tab",
  );
  assert.equal(h.methods("session.new_layer").length, 2, "and claims a pane of its own");
  assert.equal(h.subs["beads:changed"]?.length, 2, "and binds again");
  await h.shutdown();
  assert.deepEqual(h.warnings, [], "a restart is as quiet as the first session");
  h.cleanup();
}

// ---------- another process already owns the tab's widget: draw nothing at all ----------
{
  const h = makeHarness({
    window: "window:adapter-foreign",
    whoami: { session_id: "session:s", window_id: "window:adapter-foreign" },
    foreignWidget: true,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();

  assert.equal(h.methods("session.new_layer").length, 0, "a widget the tab already holds is left alone");
  assert.equal(h.subs["beads:changed"], undefined, "a non-owner binds nothing");
  assert.equal(h.subs["superpowers:phase"], undefined, "a non-owner binds nothing");
  assert.equal(h.calls("bd").length, 0, "a non-owner queries nothing");
  assert.deepEqual(h.warnings, [], "standing down is silent");
  h.cleanup();
}

// ---------- no jj scope at startup: the first good probe claims and binds, once ----------
{
  const h = makeHarness({
    window: "window:adapter-late",
    whoami: { session_id: "session:s", window_id: "window:adapter-late" },
    jjRoot: null,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.subs["beads:changed"], undefined, "no scope, nothing bound");
  assert.equal(h.methods("session.new_layer").length, 0, "no scope, no pane");

  // The first good probe claims the pane and binds, and it is the only claim this process makes.
  h.state.jjRoot = "/repo";
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.calls("bd").length >= 1, "the late bind to refresh");
  await settles(() => h.calls("bd").length);
  assert.equal(h.methods("session.new_layer").length, 1, "the first good probe makes the pane");
  assert.equal(h.subs["beads:changed"]?.length, 1, "and binds the controller");

  // A later probe that fails keeps the last frame instead of re-scoping or re-claiming.
  const queried = h.calls("bd").length;
  h.state.jjRoot = null;
  await h.agentStart({ cwd: "/repo/other", ui: h.ui() });
  await tick();
  await tick();
  assert.equal(h.calls("bd").length, queried, "a failed re-probe queries nothing");
  assert.equal(h.methods("session.new_layer").length, 1, "and never claims a second pane");
  await h.shutdown();
  h.cleanup();
}

assert.ok(!existsSync(GIT_MARKER), "the adapter must never spawn git (the PATH shim ran)");
rmSync(SHIM_DIR, { recursive: true, force: true });

console.log("\nbeads-molecule-widget-adapter: all assertions passed");
