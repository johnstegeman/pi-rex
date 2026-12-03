// Adapter wiring test for the pi-facing seam in beads-molecule-widget.ts.
// Node strips the TS types; the adapter's only pi imports are `import type`, erased.
//
// The widget is a Rex floating pane now, so what this test watches is what leaves the adapter:
// `rex whoami --json` names the tab, the first frame the widget has something to draw is what
// makes the pane, and the controller is bound to a surface that re-asserts ownership before every
// frame. Nothing may ever reach `ui.setWidget` - this fake makes that call fatal - and a failed
// `whoami` must warn once and bind nothing rather than throw into the session.
//
// Ownership is per frame, not per process, so the cases below walk a process through the whole
// life of a tab: born on the first frame, stood down when a labelled block that is not ours
// appears, re-created when ours disappears, and taken back when the tab is free again.
//
// The `rex` half is a fake transport whose replies are the bodies the real `rex api call` prints.
// Where the real renderer answers through the filesystem, this fake does too: a
// `session.resize_layer` rewrites geometry.json with the row count that height really gives, so a
// calibration pass completes inside the test instead of waiting out its two-second report timeout.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { displayWidth, workspaceKey } from "../extensions/beads-molecule-widget.mjs";
import widget, { createTaskChain } from "../extensions/beads-molecule-widget.ts";
import { WIDGET_LABEL_PREFIX } from "../pane/pane-bridge.mjs";
import { PANE_BOUNDS, PANE_ROWS } from "../pane/pane-layout.mjs";
import { readFrame, readGeometry, stateDir, windowSlug, writeGeometry } from "../pane/pane-protocol.mjs";

// The block's label is the registry key: any label carrying this prefix, in this window, is a
// widget to the bridge - so the fake paints the block it created with a prefixed one.
const LABEL = `${WIDGET_LABEL_PREFIX}widget pane title`;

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

/**
 * Wait until `count()` stops growing: one refresh is several bd calls, not one.
 *
 * `every` is the poll interval. It is 10 ms by default, which is what a case that is only waiting
 * for a refresh to finish wants; a case timed against a grace a few milliseconds wide has to poll
 * tighter, because the wait itself would otherwise eat the window it is measuring.
 */
async function settles(count, { every = 10 } = {}) {
  let last = count();
  // About a second of patience, however tightly the caller polls.
  for (let attempt = 0; attempt < Math.ceil(1000 / every); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, every));
    const now = count();
    if (now === last) return;
    last = now;
  }
  assert.fail("a bd refresh never settled");
}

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

/** The rows the fake pane gets at a layer height: affine with a constant, as a snapped rect is. */
const rowsAt = (height) => Math.round(2 + 40 * Number(height));
/** Ten rows is `rowsAt`'s answer at a 0.2-high layer: the height a calibration solves for. */
assert.equal(rowsAt(0.2), PANE_ROWS);

/** A commit id the jj probes can answer with (pi-vcs validates the form). */
const COMMIT_ID = "0123456789abcdef0123456789abcdef01234567";

/**
 * One fake pi, one Rex window, one state directory.
 *
 * `whoami` is the body `rex whoami --json` prints (null = the call fails); `repoRoot` is the checkout
 * pi-vcs's `status` reports (null = no checkout here); `jjRoot` makes the fake a jj checkout, where
 * the jj probes answer; `colocated` is whether git can already see it (false = a non-colocated jj
 * repo, which `status` converts — unless `colocateRefused` makes the conversion fail); `foreignWidget`
 * puts a labelled block belonging to somebody else in the tab; `molecules` is what `bd` answers
 * ([] = no workflow here).
 */
function makeHarness({
  window,
  whoami,
  repoRoot = "/repo",
  jjRoot = null,
  colocated = true,
  colocateRefused = false,
  foreignWidget = false,
  molecules = RAW,
}) {
  const handlers = {};
  const subs = {};
  const offCounts = {};
  const execCalls = [];
  const execOpts = [];
  const warnings = [];
  // Commands this fake was not written to answer. A command nobody answers must not read as "no
  // scope": the widget catches every failure of its checkout read and simply binds nothing, so a
  // probe this fake forgot showed up as a *timeout* two cases later, naming nothing. Recorded and
  // asserted at `cleanup`, which turns that into one line that names the command.
  const unanswered = [];
  const unexpected = (line) => {
    unanswered.push(line);
    return { code: 128, stdout: "", stderr: `Error: unexpected ${line}` };
  };
  const dir = stateDir(tmpdir(), window, process.pid);
  const state = {
    repoRoot,
    jjRoot,
    // A non-colocated jj checkout hides itself from git until `jj git colocation enable` runs; the
    // fake flips this exactly where the real conversion would.
    colocated: jjRoot === null ? true : colocated,
    colocateRefused,
    whoami,
    foreignWidget,
    molecules,
    created: null,
    creates: 0,
    geometrySeq: 0,
  };
  // `reportOnCreate` makes the fake renderer report its size as it starts, which is where a fresh
  // pane's first report really lands: inside the create, before the verification read tells this
  // process the layer is its own. Null means the case reports for itself.
  state.reportOnCreate = null;

  const ok = (body) => ({ code: 0, stdout: JSON.stringify(body), stderr: "" });

  /** Our tab's blocks: the widget finds a labelled block only once the bridge created one. */
  function blocks() {
    const found = [{ block_id: "block:shell", label: "shell" }];
    if (state.foreignWidget) found.push({ block_id: "block:foreign", label: LABEL });
    else if (state.created) found.push({ block_id: state.created.blockId, label: state.created.label });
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
    exec: async (cmd, args, opts) => {
      execCalls.push([cmd, ...args]);
      execOpts.push({ cmd, opts });
      // The checkout is read through pi-vcs's `status`, so the fake answers the probes that module
      // asks — and nothing else. pi-vcs only ever reads git with `--no-optional-locks`, so a bare
      // `git rev-parse` reaching this fake is the git-only probe the widget used to run.
      if (cmd === "git") {
        const root = state.jjRoot ?? state.repoRoot;
        const verb = args.filter((arg) => arg !== "--no-optional-locks").join(" ");
        // A non-colocated jj checkout carries no `.git` at all: git cannot see a repository there.
        if (root === null || !state.colocated) return { code: 128, stdout: "", stderr: "fatal: not a git repository" };
        if (verb === "rev-parse --show-toplevel") return { code: 0, stdout: `${root}\n`, stderr: "" };
        // The main worktree, which is also where `main` lives: this checkout is its own base.
        if (verb === "worktree list --porcelain")
          return { code: 0, stdout: `worktree ${root}\nHEAD 0123456789abcdef\nbare\n\n`, stderr: "" };
        // And where `main` lives is asked of the common git dir, not of the list's order.
        if (verb === "rev-parse --git-common-dir") return { code: 0, stdout: `${root}/.git\n`, stderr: "" };
        if (verb === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
        // Exit 1 is git's answer "HEAD is not a symbolic ref" — a checkout with no branch.
        if (verb === "symbolic-ref --short HEAD") return { code: 1, stdout: "", stderr: "" };
        return unexpected(`git ${verb}`);
      }
      if (cmd === "jj") {
        const verb = args.join(" ");
        if (state.jjRoot === null) return { code: 1, stdout: "", stderr: 'Error: no jj repo in "."' };
        if (verb === "workspace root") return { code: 0, stdout: `${state.jjRoot}\n`, stderr: "" };
        if (verb === "git colocation enable") {
          if (state.colocateRefused) return { code: 1, stdout: "", stderr: "Error: this repo cannot be colocated" };
          const already = state.colocated;
          state.colocated = true;
          return {
            code: 0,
            stdout: already ? "Workspace is already colocated with Git.\n" : "",
            stderr: "",
          };
        }
        if (verb.startsWith("workspace list")) return { code: 0, stdout: `default\t${state.jjRoot}\n`, stderr: "" };
        if (verb === "diff --from @- --to @ --name-only") return { code: 0, stdout: "", stderr: "" };
        // One revision's three facts — `commit_id ++ " " ++ empty ++ " " ++ bookmarks` — as one
        // template. The scope only needs the answer to parse: this fake is about where the widget
        // scopes itself, not about names, so it is a fixed id, an empty working copy, no bookmark.
        if (verb.startsWith("log ")) return { code: 0, stdout: `${COMMIT_ID} true\n`, stderr: "" };
        return unexpected(`jj ${verb}`);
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
          // Every pane is a fresh layer with fresh ids, as a re-created one really is. It wears the
          // label the request asked for, TRIMMED, because that is what Rex stores: the model of the
          // server here is not decorative - a create sent a bare `"Superpowers: "` is stored as
          // `"Superpowers:"`, which the registry prefix does not match, and the bridge would read
          // its own new pane as gone and abandon the widget on the verification read.
          state.creates += 1;
          state.created = {
            layerId: `layer:mine-${state.creates}`,
            blockId: `block:mine-${state.creates}`,
            // What Rex STORES, not what it was sent: the server trims whitespace from both ends
            // of a block label, so a bare `"Superpowers: "` would come back as `"Superpowers:"`
            // and match no registry key.
            label: String(body.layout?.block?.label ?? "").trim(),
          };
          // The renderer this create just started writes its own first report, and that is where
          // it really lands: inside the create, before the verification read below tells this
          // process the layer is its own.
          if (state.reportOnCreate !== null) {
            state.geometrySeq += 1;
            writeGeometry(dir, {
              seq: state.geometrySeq,
              cols: state.reportOnCreate.cols,
              rows: rowsAt(PANE_BOUNDS[3]),
            });
          }
          return ok({ layer_id: state.created.layerId, block_ids: [state.created.blockId], revision: 2 });
        }
        if (method === "session.set_block_label") {
          // The pane's title IS its block label, so a relabel is what the tab paints next - and it
          // is stored TRIMMED, exactly as the create above, because Rex trims every label it is
          // given. A fake that kept a relabelled title verbatim would let a title that trims out of
          // the registry key pass.
          if (state.created) state.created.label = String(body.label ?? "").trim();
          return ok({ revision: 5 });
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
      if (cmd === "bd") return { code: 0, stdout: state.molecules, stderr: "" };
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
    /** The options each `cmd` invocation was given, in order. */
    opts: (cmd) => execOpts.filter((entry) => entry.cmd === cmd).map((entry) => entry.opts),
    methods: (method) => execCalls.filter((call) => call.includes(method)),
    frame: () => readFrame(dir),
    /** A geometry report, as the pane writes one on start or on SIGWINCH. */
    report: (cols, rows) => {
      state.geometrySeq += 1;
      writeGeometry(dir, { seq: state.geometrySeq, cols, rows });
    },
    cleanup: () => {
      rmSync(join(tmpdir(), "pi-rex", "widgets", windowSlug(window)), { recursive: true, force: true });
      assert.deepEqual(
        unanswered,
        [],
        `the fake was asked what it does not answer: ${unanswered.join(", ")} — ` +
          "a checkout probe pi-vcs makes has no route here, so the widget bound nothing for a reason " +
          "this test cannot see",
      );
    },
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
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();

  // One line for the whole run of failures, and one probe per boundary rather than per turn: the
  // tab is asked again every turn, but a human is told once.
  assert.equal(h.warnings.length, 1, `${caseName}: exactly one warning, however many turns fail`);
  assert.match(h.warnings[0], /widget/, `${caseName}: the warning names the widget`);
  assert.equal(h.calls("rex").length, 3, `${caseName}: one probe at startup and one per turn, never a loop`);
  assert.equal(h.subs["beads:changed"], undefined, `${caseName}: nothing is bound`);
  assert.equal(h.subs["superpowers:phase"], undefined, `${caseName}: nothing is bound`);
  assert.equal(h.calls("bd").length, 0, `${caseName}: an unbindable widget never queries bd`);
  assert.equal(h.methods("session.view").length, 0, `${caseName}: a tab it cannot name is never asked about`);
  assert.equal(h.methods("session.new_layer").length, 0, `${caseName}: no pane is made in a tab it cannot name`);
  h.cleanup();
}

// ---------- a whoami that failed once is asked again at the next turn, and binds ----------
// R1: a transient `rex whoami` failure must not switch the widget off for the session. The tab is
// re-probed at every turn boundary while it is unnamed, and the first probe that works binds the
// widget exactly as a startup probe would have.
{
  const h = makeHarness({ window: "window:adapter-recover", whoami: null });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.calls("rex").filter((call) => call.includes("whoami")).length, 2, "the failing turn probed again");
  assert.equal(h.warnings.length, 1, "and said its one line about it");
  assert.equal(h.subs["superpowers:phase"], undefined, "nothing is bound while the tab is unnamed");

  // Rex answers now: the next turn finds the tab, binds, and refreshes.
  h.state.whoami = { session_id: "session:s", window_id: "window:adapter-recover" };
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.subs["superpowers:phase"]?.length === 1, "the recovered turn to bind the widget");
  assert.equal(
    h.calls("rex").filter((call) => call.includes("whoami")).length,
    3,
    "the recovering turn asks for the tab once, not twice",
  );
  assert.equal(h.warnings.length, 1, "and warns about nothing");
  assert.equal(h.subs["beads:changed"]?.length, 1, "both event sources are wired after the recovery");

  // The first frame it draws is what makes the pane, as at any other birth.
  h.subs["superpowers:phase"][0]({ phase: "development" });
  await waitFor(() => h.methods("session.new_layer").length === 1, "the recovered widget's first pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");
  assert.equal(h.frame().pid, process.pid);
  h.cleanup();
}

// ---------- nothing is created at startup; the first frame is what makes the pane ----------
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

  // The tab's identity is the first thing asked for, and the scope is still the repository root.
  assert.deepEqual(h.execCalls[0], ["rex", "whoami", "--json"], "the tab's identity is asked for first");
  // A wedged Rex server must not park `session_start`: the probe has a deadline.
  assert.deepEqual(h.opts("rex")[0], { timeout: 2000 }, "the identity probe is given a two-second deadline");
  // The scope comes out of pi-vcs now. That module reads git only through its read-only flag, so
  // its probe — not the bare `git rev-parse` this adapter used to shell — is what reaches the fake,
  // and the bare spelling reaching it would mean the git-only probe came back.
  assert.ok(
    h.calls("git").some((call) => call.join(" ") === "git --no-optional-locks rev-parse --show-toplevel"),
    "the checkout root is read through pi-vcs's own git probe",
  );
  assert.ok(
    !h.calls("git").some((call) => call.join(" ") === "git rev-parse --show-toplevel"),
    "the widget no longer shells `git rev-parse` itself",
  );

  // THE fix: pi startup creates no layer at all. Every Rex tab in a workspace used to grow an
  // empty floating box here, whether or not a superpowers workflow ever ran in it.
  assert.equal(h.methods("session.new_layer").length, 0, "nothing is created at session_start");
  assert.equal(h.frame(), null, "and nothing is painted");
  assert.equal(h.calls("bd").length, 0, "and nothing is queried: the widget is event-driven");

  // Bound, though: the tab holds no widget, so this process is the one that may draw in it.
  assert.equal(h.subs["beads:changed"]?.length, 1, "beads:changed drives the widget");
  assert.equal(h.subs["superpowers:phase"]?.length, 1, "superpowers:phase drives the widget");

  // The first frame the widget has something to draw is what makes the pane - and it is rendered
  // at the width the renderer falls back to, because the pane has not reported its own yet.
  h.subs["superpowers:phase"][0]({ phase: "development" });
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first frame to make the pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");

  // One pane, in this tab, unfocused, a labelled terminal that leaves with its renderer.
  const request = JSON.parse(h.methods("session.new_layer")[0].at(-1));
  assert.equal(request.window_id, "window:adapter-owner", "the pane belongs to this tab");
  assert.equal(request.focus, false, "the widget never steals focus");
  assert.deepEqual(request.bounds, PANE_BOUNDS, "the pane sits where the design puts it");
  // The pane is BORN wearing the frame's title, not the bare registry prefix: the wiring hands the
  // title to the bridge before it re-asserts, so the create that makes the layer is the create
  // that names it. Rex trims a label at both ends, and a trimmed `Superpowers:` matches no
  // registry key - which is why the title has to arrive before the claim rather than after it.
  assert.equal(request.layout.block.label, "Superpowers: superpowers-workflow", "the pane is born titled");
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

  // The first frame really did come from the controller: the real pid, the pi theme's colours, and
  // lines cut to the fallback width rather than to some unmeasured pane's.
  const first = h.frame();
  assert.equal(first.pid, process.pid, "the frame carries the real owner pid");
  assert.equal(first.cols, null, "no width has been reported yet, so the frame names none");
  assert.ok(
    first.lines.some((line) => line.includes("\u001b[38;5;99m")),
    "the lines carry ctx.ui.theme's colours",
  );
  assert.ok(
    first.lines.every((line) => displayWidth(plain(line)) <= 39),
    "the first frame is rendered to the renderer's own fallback width",
  );

  // The pane reports its size: the owner repaints at it, one column short of the pane's.
  h.report(60, rowsAt(PANE_BOUNDS[3]));
  await waitFor(() => h.frame()?.cols === 60, "the repaint at the pane's real width");
  const painted = h.frame();
  assert.ok(
    painted.lines.every((line) => displayWidth(plain(line)) <= 59),
    "the pane keeps its last column free",
  );

  // Calibration is wired: the report is a height to solve, and the solve is two resizes.
  await waitFor(() => h.methods("session.resize_layer").length >= 2, "the pane to be calibrated");
  assert.equal(h.methods("session.resize_layer").length, 2, "measure, probe, solve - never a search");
  assert.equal(JSON.parse(h.methods("session.resize_layer")[0].at(-1)).bounds[3], 0.7, "the probe height");
  assert.equal(JSON.parse(h.methods("session.resize_layer")[1].at(-1)).bounds[3], 0.2, "the solved height");
  await tick();
  assert.equal(h.methods("session.resize_layer").length, 2, "the solve's own report does not start another pass");

  // A later window resize re-solves the height: calibration is not the one-shot it looks like.
  h.report(60, 8);
  await waitFor(() => h.methods("session.resize_layer").length >= 4, "the resize to be re-solved");
  assert.equal(h.methods("session.resize_layer").length, 4, "one pass per report that leaves the ten rows");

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

// ---------- a jj checkout is a scope too, and its key is the jj workspace root ----------
// A git-only probe cannot see a jj checkout (a non-colocated one has no `.git`, and this repo's own
// copies sit under a parent `.jj`), so a jj developer's widget bound nothing at all. The scope now
// comes from pi-vcs's `status`, whose `root` is a path in either VCS: the key stays a PATH — never a
// branch or a bookmark, which move under the same work — so `ws:<key>` names the same molecule
// across runs.
{
  const h = makeHarness({
    window: "window:adapter-jj",
    whoami: { session_id: "session:s", window_id: "window:adapter-jj" },
    jjRoot: "/jj/repo",
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/jj/repo/src", ui: h.ui() });
  await tick();
  assert.equal(h.subs["superpowers:phase"]?.length, 1, "a jj checkout binds the widget");
  assert.equal(h.methods("workspace").length > 0, true, "the root is asked of jj, not only of git");

  h.subs["superpowers:phase"][0]({ phase: "development" });
  await waitFor(() => h.calls("bd").length > 0, "a jj checkout's frame to query");
  assert.ok(
    h.calls("bd").some((call) => call.includes(`ws:${workspaceKey("/jj/repo")}`)),
    `the query is scoped to the jj workspace root's key: ${JSON.stringify(h.calls("bd"))}`,
  );
  assert.ok(
    !h.calls("bd").some((call) => call.includes(`ws:${workspaceKey("/jj/repo/src")}`)),
    "and never to the directory the session happens to sit in",
  );
  h.cleanup();
}

// ---------- a conversion the widget caused is said out loud, once ----------
// `status` colocation-enables a non-colocated jj checkout. That is a WRITE this status surface
// causes, and the notices are its only record: a widget that scoped itself through a conversion and
// said nothing would be the silent mutation (and the silent degraded mode) the plan forbids. One
// line per run of failures, latched like the missing-window warning.
{
  const h = makeHarness({
    window: "window:adapter-colocate",
    whoami: { session_id: "session:s", window_id: "window:adapter-colocate" },
    jjRoot: "/jj/repo",
    colocated: false,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/jj/repo", ui: h.ui() });
  await tick();
  assert.equal(h.warnings.length, 1, `one line about the conversion; got ${JSON.stringify(h.warnings)}`);
  assert.match(h.warnings[0], /pi-vcs|colocated/, "the line is the module's own notice");
  assert.ok(h.warnings[0].includes("/jj/repo"), "and names the checkout it converted");
  assert.equal(h.subs["superpowers:phase"]?.length, 1, "the conversion still scopes the widget");

  h.subs["superpowers:phase"][0]({ phase: "development" });
  await waitFor(() => h.calls("bd").length > 0, "the converted checkout's frame to query");
  assert.ok(
    h.calls("bd").some((call) => call.includes(`ws:${workspaceKey("/jj/repo")}`)),
    `the key is the jj workspace root, read after the conversion: ${JSON.stringify(h.calls("bd"))}`,
  );

  // A later turn re-probes nothing (the key is cached) and says nothing either.
  await h.agentStart({ cwd: "/jj/repo", ui: h.ui() });
  await tick();
  assert.equal(h.warnings.length, 1, `still one line; got ${JSON.stringify(h.warnings)}`);
  h.cleanup();
}

// ---------- a checkout pi-vcs could not read is one line, and the widget binds nothing ----------
// The failure this guards: an old jj, or a conversion that was refused, used to be swallowed by the
// catch-all. The widget then simply had no scope — no pane, no query, and not a word about why.
{
  const h = makeHarness({
    window: "window:adapter-unreadable",
    whoami: { session_id: "session:s", window_id: "window:adapter-unreadable" },
    jjRoot: "/jj/repo",
    colocated: false,
    colocateRefused: true,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/jj/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/jj/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/jj/repo", ui: h.ui() });
  await tick();

  assert.equal(h.warnings.length, 1, `one line for the whole run; got ${JSON.stringify(h.warnings)}`);
  assert.match(h.warnings[0], /could not read the checkout/);
  assert.match(h.warnings[0], /colocat/i, "the line carries pi-vcs's own reason");
  assert.ok(h.warnings[0].includes("/jj/repo"), "and names the checkout");
  assert.equal(h.subs["beads:changed"], undefined, "an unreadable checkout binds nothing");
  assert.equal(h.subs["superpowers:phase"], undefined, "an unreadable checkout binds nothing");
  assert.equal(h.calls("bd").length, 0, "and queries nothing");
  assert.equal(h.methods("session.new_layer").length, 0, "and makes no pane");
  h.cleanup();
}

// ---------- an empty `superpowers:phase` is the session-boundary clear: no query ----------
// set_phase emits `{ phase: "" }` when a workflow ends. Reading that as "something changed" would
// spend a `bd` query on the end of a session that has nothing left to show.
{
  const h = makeHarness({
    window: "window:adapter-empty-phase",
    whoami: { session_id: "session:s", window_id: "window:adapter-empty-phase" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.calls("bd").length, 0, "startup queries nothing");

  h.subs["superpowers:phase"][0]({ phase: "" });
  await settles(() => h.calls("bd").length);
  assert.equal(h.calls("bd").length, 0, "an empty phase triggers no query");
  assert.equal(h.methods("session.new_layer").length, 0, "and no pane is made for it");
  assert.deepEqual(h.warnings, [], "and nothing is warned about");

  // A non-empty phase in the same session still drives the widget: the guard is the empty case.
  h.subs["superpowers:phase"][0]({ phase: "brainstorming" });
  await waitFor(() => h.calls("bd").length > 0, "a real phase to query");
  h.cleanup();
}

// ---------- a state directory that cannot be made: one warning, and the session carries on ----------
// The bridge's own case covers the filesystem; this one proves the WIRING absorbs it - the adapter
// warns once through console.warn, publishes nothing, throws into no handler, and keeps working.
{
  const window = "window:adapter-unwritable";
  const h = makeHarness({ window, whoami: { session_id: "session:s", window_id: window } });
  warnSink = h.warnings;
  // A regular file where this window's directory belongs: the per-pid directory under it can never
  // be made, for every user including root.
  mkdirSync(join(tmpdir(), "pi-rex", "widgets"), { recursive: true });
  writeFileSync(join(tmpdir(), "pi-rex", "widgets", windowSlug(window)), "");

  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();

  h.subs["superpowers:phase"][0]({ phase: "development" });
  await settles(() => h.calls("bd").length);
  // Not `h.frame()`: there is no directory to read, and the point is that none was ever made.
  assert.equal(existsSync(h.dir), false, "no per-pid directory, so nothing could be painted");
  assert.equal(h.methods("session.new_layer").length, 0, "no pane is made over an unusable directory");
  const stateWarnings = h.warnings.filter((line) => /state directory/.test(line));
  assert.equal(stateWarnings.length, 1, `one line about it, not one per publish: ${h.warnings}`);
  assert.match(stateWarnings[0], new RegExp(windowSlug(window)));

  // The session is unharmed: the workflow's own queries still ran, and a second trigger still
  // walks the whole publish path over the unusable directory without throwing or warning again.
  assert.ok(h.calls("bd").length > 0, "the widget still does its queries: it reports, it does not gate");
  h.subs["beads:changed"][0]();
  await settles(() => h.calls("bd").length);
  assert.equal(h.warnings.filter((line) => /state directory/.test(line)).length, 1, "and stays at one line");
  await h.shutdown(); // shutdown over a directory that was never made must not throw either
  assert.equal(h.warnings.filter((line) => /state directory/.test(line)).length, 1, "still that one line");
  h.cleanup();
}

// ---------- a vanished pane is re-created, and re-calibrated, on the next publish ----------
// The renderer can die while this process keeps running (a bad resize, a killed program). The pane
// is gone from the tab and the next frame re-claims it - and the fresh layer is solved again,
// because it is a layer at the default bounds, not the one that was calibrated.
{
  const h = makeHarness({
    window: "window:adapter-revive",
    whoami: { session_id: "session:s", window_id: "window:adapter-revive" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  h.report(60, rowsAt(PANE_BOUNDS[3]));
  await waitFor(() => h.methods("session.resize_layer").length === 2, "the first calibration");
  const firstLayer = JSON.parse(h.methods("session.new_layer")[0].at(-1)).layer_id ?? "layer:mine-1";

  // The pane is gone: no labelled block in the tab any more. (The controller coalesces changes
  // into a ten-second window, so a second step is driven by the turn boundary, which refreshes.)
  h.state.created = null;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.new_layer").length === 2, "the pane to be re-created");

  const secondLayer = h.state.created.layerId;
  assert.notEqual(secondLayer, firstLayer, "the re-created pane is a new layer");
  // The fresh pane reports its own size as its renderer starts. Both panes in this harness sit at
  // PANE_BOUNDS[3] and report the same ten rows, so this report is byte-identical to the dead
  // pane's: nothing here can tell a cleared report from a stale one, and that the report really is
  // the new pane's is pinned in test/pane-bridge-publish.test.mjs, by the case "a re-claim that is
  // not a retire starts from no report at all".
  h.report(60, rowsAt(PANE_BOUNDS[3]));
  await waitFor(() => h.methods("session.resize_layer").length === 4, "the new layer to be solved too");
  assert.equal(
    JSON.parse(h.methods("session.resize_layer")[2].at(-1)).layer_id,
    secondLayer,
    "the second pass resizes the pane that exists now",
  );
  // What is left to check here is the arithmetic of the pass: it solves 0.2, which is where THIS
  // pane's ten rows are (sixteen rows at the default 0.35, thirty at the 0.7 probe). A pass fed a
  // report the new pane never made - ten rows measured against the 0.35 the new layer really is at
  // - would solve 0.35 instead, and leave the pane sixteen rows tall for the rest of the session.
  assert.equal(
    JSON.parse(h.methods("session.resize_layer")[3].at(-1)).bounds[3],
    0.2,
    "the re-created pane is solved from its own rows, not from the dead pane's",
  );
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- a report that landed before ownership is still solved ----------
// The renderer is spawned by the create, so nothing orders its first geometry report against the
// verification read that tells this process the layer is its own: the report lands while there is
// no owner to hear it, and the event it raised reached a surface that draws nothing yet. The solve
// is kicked from the file on the first publish, which is what the plan's "two resize_layer calls"
// requires.
//
// The report comes from inside the create (`reportOnCreate`), because that is the only moment a
// fresh renderer's first report can be written: the bridge clears whatever a previous pane left
// behind before the layer exists, so nothing on disk can predate the create. What the case asserts
// is the solve that report produces: the probe at 0.7, the solved height of 0.2 that the pane's own
// rows give (0.35 would be a solve fed by a report the pane never made), and the width that report
// named, in the frame drawn for it.
{
  const h = makeHarness({
    window: "window:adapter-preplaced",
    whoami: { session_id: "session:s", window_id: "window:adapter-preplaced" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  // The renderer this create starts reports its size as it comes up, which is before the
  // verification read that tells this process the layer is its own.
  h.state.reportOnCreate = { cols: 60 };

  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  await waitFor(() => h.methods("session.resize_layer").length === 2, "the pre-existing report to be solved");
  assert.equal(JSON.parse(h.methods("session.resize_layer")[0].at(-1)).bounds[3], 0.7, "the probe height");
  assert.equal(JSON.parse(h.methods("session.resize_layer")[1].at(-1)).bounds[3], 0.2, "the solved height");
  // And the frame was rendered to the width that report named, not to the fallback.
  assert.equal(h.frame()?.cols, 60, "the frame is rendered to the reported width");
  assert.ok(
    h.frame().lines.every((line) => displayWidth(plain(line)) <= 59),
    "the pane keeps its last column free",
  );
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- a drag-resize costs one ownership check, not one per repaint ----------
// Every SIGWINCH repaints the widget, and some of those repaints are the calibration's own resizes.
// A `session.view` subprocess per repaint would make the widget cost the tab more than the status it
// shows, so an `owner` verdict from the last few hundred milliseconds is reused. A stood-down
// process's verdict is not `owner`, so it still asks every time (the case below).
{
  const h = makeHarness({
    window: "window:adapter-drag",
    whoami: { session_id: "session:s", window_id: "window:adapter-drag" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  h.report(60, rowsAt(PANE_BOUNDS[3]));
  await waitFor(() => h.methods("session.resize_layer").length === 2, "the first calibration");

  const views = h.methods("session.view").length;
  // Four repaints, each awaited so the watcher cannot fold them into one event, all at the rows the
  // pass settled on so no calibration starts.
  for (const cols of [50, 48, 46, 43]) {
    h.report(cols, PANE_ROWS);
    await waitFor(() => h.frame()?.cols === cols, `a repaint at ${cols} columns`);
  }
  const asked = h.methods("session.view").length - views;
  assert.ok(asked < 4, `a burst of 4 repaints asks Rex ${asked} times, not once per repaint`);
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- a stood-down process publishes nothing, and takes the tab back when it is free ----------
// The interesting half of Important 1: a process that LOST the tab is not finished with it. Its
// controller stays bound, every frame it renders re-asserts ownership, and the first frame after
// the foreign pane leaves is what puts the widget back - for this process, without a restart.
{
  const h = makeHarness({
    window: "window:adapter-standdown",
    whoami: { session_id: "session:s", window_id: "window:adapter-standdown" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "our first frame");

  // Another process's widget appears in the tab: this one closes its own layer and draws nothing.
  h.state.foreignWidget = true;
  const before = h.frame();
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.close_layer").length === 1, "the stand-down");
  await settles(() => h.calls("bd").length);
  assert.deepEqual(h.frame(), before, "a stood-down process publishes no frame at all");
  assert.equal(h.methods("session.new_layer").length, 1, "and makes no second pane");
  assert.deepEqual(h.warnings, [], "standing down is silent");

  // The grace window that saves a drag-resize its `rex` subprocess never applies here: only an
  // `owner` verdict is reused, so a stood-down process asks Rex again before every frame it decides
  // not to draw - the tab may be free, and it is the one that has to notice.
  const views = h.methods("session.view").length;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await settles(() => h.calls("bd").length);
  assert.ok(h.methods("session.view").length > views, "a stood-down process re-checks before every frame");
  assert.deepEqual(h.frame(), before, "and still writes nothing");

  // The foreign pane exits with its program: the next frame takes the tab back. That frame comes
  // from the controller's own render, so it is `publish` re-asserting that does the adopting.
  h.state.foreignWidget = false;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.new_layer").length === 2, "the tab to be taken back");
  await waitFor(() => h.frame() !== null && h.frame().lines.length > 0, "the widget to come back");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- a process that started silent adopts the tab at the next turn ----------
// `session_start` found the tab taken, so it bound nothing - and spent no `bd` query on a widget it
// could not draw. The turn boundary asks again, and the first frame that follows is what claims.
{
  const h = makeHarness({
    window: "window:adapter-adopt",
    whoami: { session_id: "session:s", window_id: "window:adapter-adopt" },
    foreignWidget: true,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.subs["beads:changed"], undefined, "a tab somebody else owns binds nothing");
  assert.equal(h.calls("bd").length, 0, "and never queries bd");
  assert.equal(h.methods("session.new_layer").length, 0, "and creates nothing");

  // The foreign pane's program exits: the block is gone, and this process may claim.
  h.state.foreignWidget = false;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.new_layer").length === 1, "the adopted pane");
  assert.equal(h.subs["beads:changed"]?.length, 1, "the controller is bound now");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- no workflow in the workspace: the tab grows no pane at all ----------
// "Shows only while a superpowers workflow is active" is a promise about the tab, not about pi
// startup: a trigger that finds no molecule must not leave an empty floating box behind.
{
  const h = makeHarness({
    window: "window:adapter-idle",
    whoami: { session_id: "session:s", window_id: "window:adapter-idle" },
    molecules: "[]",
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  h.subs["superpowers:phase"][0]({ phase: "brainstorming" });
  await waitFor(() => h.calls("bd").length > 0, "the refresh to run");
  await settles(() => h.calls("bd").length);
  await tick();

  assert.equal(h.methods("session.new_layer").length, 0, "no molecule, no pane");
  assert.equal(h.frame(), null, "and no frame");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- nothing to show: the pane retires after the grace, and the next frame brings it back ----------
// The widget's promise is "shows only while a superpowers workflow is active", and the pane is the
// widget: a workflow that finishes or is closed leaves the pane holding its last frame for the
// grace, then the pane goes - and the next pour's first frame makes a new one, without a restart.
{
  const h = makeHarness({
    window: "window:adapter-retire",
    whoami: { session_id: "session:s", window_id: "window:adapter-retire" },
  });
  warnSink = h.warnings;
  widget(h.pi, { idleGraceMs: 20 });
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");

  // The molecule is closed: the next refresh finds nothing, so the controller asks for idle.
  h.state.molecules = "[]";
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.methods("session.close_layer").length, 0, "the pane keeps its last state during the grace");
  assert.ok((h.frame()?.lines?.length ?? 0) > 0, "and its last frame is still painted");

  // The grace runs out: the pane says goodbye, closes its layer, and leaves no stale frame behind
  // for the renderer of the next one to read.
  await waitFor(() => h.methods("session.close_layer").length === 1, "the idle pane to be retired");
  assert.equal(h.methods("session.new_layer").length, 1, "retiring makes no second pane");
  assert.equal(h.frame(), null, "the retired pane's frame is deleted");

  // A pour right after: the owner is stood down, so the frame's own re-assert claims afresh.
  h.state.molecules = RAW;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.new_layer").length === 2, "the comeback pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the comeback frame");
  assert.equal(h.calls("rex").filter((call) => call.includes("whoami")).length, 1, "no restart: same session");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  assert.equal(h.methods("session.close_layer").length, 2, "the comeback pane is closed on shutdown");
  h.cleanup();
}

// ---------- a frame names the pane: the title reaches the block BEFORE the claim that makes it ----------
// The label IS the registry key and the pane's title, so this is the whole of "the window is called
// Superpowers: <topic>". It also pins the ORDER, which is the whole of why the wiring hands the
// title over synchronously: a pane created first would be created under the bridge's placeholder
// and renamed by a second `rex` call that can be refused, and a pane created under a bare
// `"Superpowers: "` label would come back from Rex's trim as `"Superpowers:"` - stored, but no
// longer a widget, so the verification read would abandon the widget for the rest of the session.
// (RAW carries no conversation step, so the topic falls back to the formula's own name.)
{
  const h = makeHarness({
    window: "window:adapter-title",
    whoami: { session_id: "session:s", window_id: "window:adapter-title" },
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the pane to be created");
  const born = JSON.parse(h.methods("session.new_layer")[0].at(-1)).layout.block.label;
  assert.equal(born, "Superpowers: superpowers-workflow", "the pane is born under the topic the frame draws");
  assert.equal(h.state.created.label, born, "and Rex stores that label, trimmed, unchanged");
  assert.ok(born.trim().startsWith(WIDGET_LABEL_PREFIX), "the pane is in the registry from birth");
  // No relabel was needed, because there was never a bare name on the tab to correct.
  await tick();
  assert.equal(h.methods("session.set_block_label").length, 0, "a titled birth needs no relabel");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- a frame inside the grace cancels the retirement ----------
// A re-pour a second after the last one is the case the grace exists for: the widget must simply
// keep drawing, with no goodbye, no close and no second pane.
{
  const h = makeHarness({
    window: "window:adapter-idle-cancel",
    whoami: { session_id: "session:s", window_id: "window:adapter-idle-cancel" },
  });
  warnSink = h.warnings;
  widget(h.pi, { idleGraceMs: 20 });
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");

  // The empty refresh has to have FINISHED before the answering frame is drawn, or the grace was
  // never armed and the case would pass without cancelling anything. The poll is tight because the
  // grace is only 20 ms wide: a 10 ms wait would spend half of it proving the first half happened.
  const queried = h.calls("bd").length;
  h.state.molecules = "[]";
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await settles(() => h.calls("bd").length, { every: 1 });
  assert.ok(h.calls("bd").length > queried, "the empty refresh really queried bd");
  const quiet = h.frame().seq;

  // The workflow is there again before the grace expires: the frame is what cancels it.
  h.state.molecules = RAW;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.frame()?.seq > quiet, "the frame that answers the idle");

  // Waiting out the grace proves the timer really was cancelled rather than merely harmless.
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(h.methods("session.close_layer").length, 0, "a frame inside the grace cancels the retirement");
  assert.equal(h.methods("session.new_layer").length, 1, "and the pane that was there is the one kept");
  assert.ok((h.frame()?.lines?.length ?? 0) > 0, "the widget is still drawn");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();

  // The cancel was a cancel, not a retire followed by a re-create: the pane still has its first
  // layer, and shutdown is the only close.
  assert.equal(h.methods("session.close_layer").length, 1, "shutdown closes the surviving pane once");
}

// ---------- the grace is a deadline, not a countdown: empty renders inside it do not move it ----------
// A trigger storm is the ordinary case - `beads:changed` from another process, the per-turn resync,
// a `superpowers:phase` event - and every one of them re-renders the same empty body. If an empty
// render re-armed the grace, a finished workflow's pane would stay on the tab for as long as the
// storm lasted; the deadline is what the human was promised, so only a frame may move it.
{
  const grace = 300;
  const h = makeHarness({
    window: "window:adapter-idle-deadline",
    whoami: { session_id: "session:s", window_id: "window:adapter-idle-deadline" },
  });
  warnSink = h.warnings;
  widget(h.pi, { idleGraceMs: grace });
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");

  // The workflow ends: this render is the one that starts the clock.
  h.state.molecules = "[]";
  const armedAt = Date.now();
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await settles(() => h.calls("bd").length, { every: 1 });
  assert.equal(h.methods("session.close_layer").length, 0, "nothing is closed when the grace starts");

  // Two more empty renders, both well inside the grace. Each is a storm trigger that renders the
  // same nothing; neither may start the wait over.
  for (const at of [120, 240]) {
    await new Promise((resolve) => setTimeout(resolve, Math.max(0, armedAt + at - Date.now())));
    await h.agentStart({ cwd: "/repo", ui: h.ui() });
    await settles(() => h.calls("bd").length, { every: 1 });
    assert.equal(h.methods("session.close_layer").length, 0, `the pane is still there ${at}ms in`);
  }

  // The pane goes on the deadline it was given, not on one pushed out by the storm: a re-arm at
  // 240 ms would have moved it to 540 ms, and this case would then see nothing for another 300 ms.
  await waitFor(() => h.methods("session.close_layer").length === 1, "the idle pane to retire");
  const took = Date.now() - armedAt;
  assert.ok(took < (grace * 4) / 3, `the deadline held through the empty renders: retired after ${took}ms`);
  assert.equal(h.methods("session.new_layer").length, 1, "and once: no pane was re-created");

  // Still one close, however long we keep watching: the extra empty renders did not leave timers.
  await new Promise((resolve) => setTimeout(resolve, grace));
  assert.equal(h.methods("session.close_layer").length, 1, "the pane is retired exactly once");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
  h.cleanup();
}

// ---------- shutdown during an armed grace: one close, and no timer left running ----------
// `session_shutdown` closes whatever pane this process owns; a grace still ticking must be
// cancelled rather than racing that close - and it must not fire into the NEXT session in the same
// process, where it would retire a pane it knows nothing about.
{
  const h = makeHarness({
    window: "window:adapter-idle-shutdown",
    whoami: { session_id: "session:s", window_id: "window:adapter-idle-shutdown" },
  });
  warnSink = h.warnings;
  widget(h.pi, { idleGraceMs: 200 });
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the first frame");

  h.state.molecules = "[]";
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await tick(); // the grace is armed
  assert.equal(h.methods("session.close_layer").length, 0, "the pane is still there when the grace starts");

  await h.shutdown();
  assert.equal(h.methods("session.close_layer").length, 1, "shutdown closes the pane once");

  // A new session in the same process draws its own pane; a grace left ticking would retire it.
  await h.start({ cwd: "/repo", ui: h.ui() });
  h.state.molecules = RAW;
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.methods("session.new_layer").length === 2, "the new session's pane");
  await waitFor(() => (h.frame()?.lines?.length ?? 0) > 0, "the new session's frame");
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal(h.methods("session.close_layer").length, 1, "no grace from the last session closed the new pane");
  assert.ok((h.frame()?.lines?.length ?? 0) > 0, "and it is still painted");
  assert.deepEqual(h.warnings, []);
  await h.shutdown();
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
  h.subs["beads:changed"][0]();
  await waitFor(() => h.methods("session.new_layer").length === 1, "the first session's pane");
  await h.shutdown();
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(
    h.calls("rex").filter((call) => call.includes("whoami")).length,
    2,
    "the new session resolves its own tab",
  );
  h.subs["beads:changed"][1]();
  await waitFor(() => h.methods("session.new_layer").length === 2, "and claims a pane of its own");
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

// ---------- no repo scope yet: the first good probe binds, and the first frame claims ----------
{
  const h = makeHarness({
    window: "window:adapter-late",
    whoami: { session_id: "session:s", window_id: "window:adapter-late" },
    repoRoot: null,
  });
  warnSink = h.warnings;
  widget(h.pi);
  await h.start({ cwd: "/repo", ui: h.ui() });
  await tick();
  assert.equal(h.subs["beads:changed"], undefined, "no scope, nothing bound");
  assert.equal(h.methods("session.new_layer").length, 0, "no scope, no pane");
  assert.equal(h.methods("session.view").length, 0, "and the tab is not even asked about");
  // Silent, not merely idle: a session started outside any checkout is the ordinary case, and the
  // noisiest regression of this fix is a warning line on every one of them. Only a checkout that
  // exists and could not be read earns a line (see the unreadable-checkout case above).
  assert.deepEqual(h.warnings, [], "no checkout is ordinary, and says nothing");

  // The first good probe binds the controller, whose first frame is the one that makes the pane.
  h.state.repoRoot = "/repo";
  await h.agentStart({ cwd: "/repo", ui: h.ui() });
  await waitFor(() => h.calls("bd").length >= 1, "the late bind to refresh");
  await settles(() => h.calls("bd").length);
  assert.equal(h.methods("session.new_layer").length, 1, "the first frame makes the pane");
  assert.equal(h.subs["beads:changed"]?.length, 1, "and binds the controller");

  // A later probe that fails keeps the last frame instead of re-scoping or re-claiming.
  const queried = h.calls("bd").length;
  h.state.repoRoot = null;
  await h.agentStart({ cwd: "/repo/other", ui: h.ui() });
  await tick();
  await tick();
  assert.equal(h.calls("bd").length, queried, "a failed re-probe queries nothing");
  assert.equal(h.methods("session.new_layer").length, 1, "and never claims a second pane");
  await h.shutdown();
  h.cleanup();
}

// ---------- the surface queue absorbs a throwing task ----------
// Nothing in the surface throws today, and the posture is that nothing may: a task that did throw
// must neither wedge the frames behind it nor reject the promise `session_shutdown` drains.
{
  const queue = createTaskChain();
  const ran = [];
  const first = queue.enqueue(async () => {
    ran.push("first");
    throw new Error("a surface task blew up");
  });
  queue.enqueue(async () => {
    ran.push("second");
  });

  await first; // resolves: the chain swallows the failure rather than passing it on
  await queue.idle;
  assert.deepEqual(ran, ["first", "second"], "a throwing task does not stop the ones queued behind it");

  // And a queue that has already swallowed one still works.
  queue.enqueue(async () => {
    ran.push("third");
  });
  await queue.idle;
  assert.deepEqual(ran, ["first", "second", "third"], "the queue is reusable after a failure");
}

console.log("\nbeads-molecule-widget-adapter: all assertions passed");
