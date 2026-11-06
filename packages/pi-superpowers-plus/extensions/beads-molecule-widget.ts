// The pi-facing seam of the superpowers widget.
//
// The widget has no TUI surface any more: it is ONE Rex floating pane per tab, claimed through the
// pane bridge, and the pane is where the widget is drawn. So this file is only wiring:
//
//   `rex whoami --json` -> the tab this process is in      (the widget's dedupe key: one per tab)
//   `jj workspace root` -> the workspace the molecule lives in (unchanged; the molecule's scope)
//   the pane bridge     -> claim, assert, publish, close, calibrate
//   the controller      -> the bd queries, the coalescer, the per-turn backstop
//
// Several pi processes share a Rex window - the root session, extra splits, and every subagent
// child - and all of them load this extension, so only the process whose `claim()` came back
// `owner` binds the controller; every other one draws nothing at all. There is deliberately no
// non-Rex fallback: pi-rex is Rex-only, so a branch for "Rex is not here" would be a branch nothing
// can ever run. A failed probe therefore warns once and binds nothing, and never throws into the
// session - the widget is a status surface, and the work it reports on must not stop for it.
import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createPaneBridge } from "../pane/pane-bridge.mjs";
import { stateDir } from "../pane/pane-protocol.mjs";
import { resolveRenderArgv } from "../pane/pane-runtime.mjs";
import { workspaceKey } from "./beads-molecule-widget.mjs";
import { createMoleculeWidgetController } from "./beads-molecule-widget-controller.mjs";

// ABSOLUTE, because the pane runs this script with whatever interpreter pi is: under a
// bun-compiled pi the command is `/usr/bin/env BUN_BE_BUN=1 <pi> <script>`, and a relative path is
// not a module specifier that runtime will resolve.
const RENDERER = fileURLToPath(new URL("../pane/widget-pane.mjs", import.meta.url));

type WidgetTheme = { fg?: (color: string, text: string) => string };
type SessionContext = { ui?: { theme?: WidgetTheme }; cwd?: string };
type ExecResult = { code?: number; stdout?: string; stderr?: string };
/** What `rex whoami --json` names: the tab (window) this process is in, and its session. */
type WindowIdentity = { sessionId: string; windowId: string };
/** What the controller draws into: the pane, measured and written. */
type Surface = {
  width(): number | null;
  publish(lines: string[]): void;
  clear(): void;
};
/** The pane bridge: the surface, plus the ownership, calibration and teardown facts around it. */
type PaneBridge = Surface & {
  claim(): Promise<{ role: string }>;
  assert(): Promise<{ role: string }>;
  calibrate(): Promise<void>;
  close(): Promise<void>;
};
/** The controller, as this file uses it. */
type Controller = {
  bindSession(options: { cwd: string; workspaceKey: string; initialRefresh: boolean }): void;
  unbindSession(): void;
  setCwd(cwd: string, options?: { workspaceKey?: string }): void;
  render(): void;
};

export default function (pi: ExtensionAPI) {
  let cachedKey: string | null = null;
  let cachedKeyCwd: string | null = null;

  /** The tab's identity, once `rex whoami` has named one. */
  let identity: WindowIdentity | null = null;
  let warnedNoWindow = false;
  /** The pane this process drives, made once: a claim is never fired twice. */
  let pane: PaneBridge | null = null;
  /** Whether this process owns the tab's widget pane (the only case that draws anything). */
  let ownsPane = false;
  /** The session's controller: made with the pane, because its colours are `ctx.ui.theme`. */
  let controller: Controller | null = null;
  let bound = false;
  /** The one calibration pass: a second would resize on every report, its own resizes included. */
  let calibrated = false;

  // The widget is event-driven: it queries `bd` only when superpowers or beads actually does
  // something, never on pi startup. `superpowers:phase` fires from set_phase when a superpowers
  // workflow begins (an empty phase is the session-boundary clear and must not trigger a query).
  function subscribeChanges(onChange: () => void) {
    const offBeads = pi.events.on("beads:changed", () => onChange());
    const offPhase = pi.events.on("superpowers:phase", (data) => {
      const phase = (data as { phase?: unknown } | null)?.phase;
      if (typeof phase === "string" && phase !== "") onChange();
    });
    return () => {
      offBeads();
      offPhase();
    };
  }

  /**
   * The tab this process is in, or null when Rex cannot name one.
   *
   * `rex whoami --json` answers a flat object; only its two ids matter here. Anything short of
   * both is no identity at all, because the dedupe key is the window and a guessed one could put a
   * second widget over a live owner's pane.
   */
  async function resolveWindow(): Promise<WindowIdentity | null> {
    let result: ExecResult | undefined;
    try {
      result = await pi.exec("rex", ["whoami", "--json"]);
    } catch {
      return null; // rex not installed, or not answering: no tab, no widget
    }
    if (result?.code !== 0 || !result.stdout?.trim()) return null;
    let body: { session_id?: unknown; window_id?: unknown };
    try {
      body = JSON.parse(result.stdout);
    } catch {
      return null;
    }
    const sessionId = body?.session_id;
    const windowId = body?.window_id;
    if (typeof sessionId !== "string" || sessionId === "") return null;
    if (typeof windowId !== "string" || windowId === "") return null;
    return { sessionId, windowId };
  }

  /** One line, once: a status surface must not narrate its own absence every turn. */
  function warnNoWindow() {
    if (warnedNoWindow) return;
    warnedNoWindow = true;
    console.warn(
      "[pi-superpowers-plus] the superpowers widget needs a Rex window, and `rex whoami --json` named none, so the widget is off for this session",
    );
  }

  // The scope is the jj WORKSPACE root (`jj workspace root` answers from any
  // subdirectory). There is deliberately no `cwd` fallback: a failed probe returns
  // null and a null key binds nothing, so the widget never scopes its molecule query
  // to a root bd does not read.
  async function resolveWorkspaceKey(cwd: string): Promise<string | null> {
    if (cwd === cachedKeyCwd && cachedKey !== null) return cachedKey;
    let top: string;
    try {
      const r = await pi.exec("jj", ["workspace", "root"], { cwd });
      if (r?.code !== 0 || !r.stdout?.trim()) return null; // not a jj workspace: no scope
      top = r.stdout.trim();
    } catch {
      return null; // jj unavailable: no scope to resolve
    }
    try {
      top = realpathSync(top);
    } catch {
      // keep the unresolved path
    }
    cachedKeyCwd = cwd;
    cachedKey = workspaceKey(top);
    return cachedKey;
  }

  /**
   * The controller, made once - after the claim - with the pane as its surface and the colours of
   * the session that claimed it.
   *
   * It is made after `claim()` because the pane's ownership decides whether there is anything to
   * draw into at all, and with `ctx.ui.theme` because the pane receives finished ANSI: the theme
   * is the pi theme itself, not a copy that can drift.
   */
  function makeController(theme: WidgetTheme | undefined, surface: Surface): Controller {
    if (controller === null) {
      controller = createMoleculeWidgetController({
        exec: (cmd, args, opts) => pi.exec(cmd, args, opts),
        subscribeChanges,
        surface,
        theme: theme ?? null,
        warn: (...args) => console.warn(...args),
      });
    }
    return controller;
  }

  /**
   * Claim the tab's widget pane once, then bind the controller to it.
   *
   * The claim happens exactly once per process - the bridge has no single-flight guard, so two
   * overlapping claims could clobber the layer ids it owns - and only this function's first call
   * makes it. A later turn that finds no scope yet comes back here with `bound` still false, but by
   * then `pane` exists and only the bind is left.
   */
  async function openPane(
    tab: WindowIdentity,
    cwd: string,
    key: string,
    initialRefresh: boolean,
    ctx?: SessionContext,
  ) {
    if (pane === null) {
      const temp = tmpdir();
      const pid = process.pid;
      pane = createPaneBridge({
        exec: (cmd, args) => pi.exec(cmd, args, { cwd }),
        sessionId: tab.sessionId,
        windowId: tab.windowId,
        // The owner's REAL pid: the pane watches it, so a widget whose owner died goes away.
        pid,
        tmpdir: temp,
        cwd,
        warn: (...args: unknown[]) => console.warn(...args),
        // The renderer argv. `--state` is this owner's frame directory - one per (window, pid), so
        // no pane ever reads another's - and `--cols`/`--rows` are deliberately absent: pinning them
        // would make the pane's own SIGWINCH a no-op.
        command: [...resolveRenderArgv(process.execPath, RENDERER), "--state", stateDir(temp, tab.windowId, pid)],
        // The pane reports its size as it starts, usually before the first refresh could paint:
        // that report is what makes the first paint happen, at the pane's real width.
        onGeometry: () => {
          controller?.render();
          calibratePane();
        },
      });
      ownsPane = (await pane.claim()).role === "owner";
    }
    if (!ownsPane) return; // another process owns this tab's widget: draw nothing at all
    // The controller's surface IS the pane: every frame it renders is written to the frame file the
    // pane reads, and the first render inside bindSession paints at whatever width the pane has
    // already reported (nothing, if its report has not landed yet - the onGeometry above repaints).
    makeController(ctx?.ui?.theme, pane).bindSession({ cwd, workspaceKey: key, initialRefresh });
    bound = true;
    calibratePane();
  }

  /**
   * Solve the pane's height for the widget's ten rows, once.
   *
   * The solve needs a first measurement, so it is attempted when the owner binds and again when the
   * pane's first report lands, whichever comes second. It runs once: a second pass would resize on
   * every report, its own resizes included.
   */
  function calibratePane() {
    if (calibrated || !bound || pane === null) return;
    if (!(pane.width() > 0)) return; // nothing measured yet: the next report brings this back here
    calibrated = true;
    void pane.calibrate();
  }

  pi.on("session_start", async (_event: unknown, ctx: SessionContext) => {
    const cwd = ctx?.cwd ?? process.cwd();
    // Only the ONE process that owns the tab's widget queries beads, and only a Rex tab has a
    // widget: without its identity there is no pane to own and no in-TUI surface to fall back to.
    const tab = await resolveWindow();
    if (tab === null) {
      warnNoWindow();
      return;
    }
    identity = tab;
    // Bind without a startup query: beads may not be initialized here, and the widget has nothing
    // to show until superpowers/beads emits an event. (The per-turn `agent_start` refresh below is
    // deliberately left in place.)
    const key = await resolveWorkspaceKey(cwd);
    if (key === null) return; // no scope yet: bind nothing rather than to a guessed root
    await openPane(tab, cwd, key, false, ctx);
  });

  pi.on("agent_start", async (_event: unknown, ctx: SessionContext) => {
    // Nothing to draw into: the widget is off for this session, and a failed probe is not retried.
    if (identity === null) return;
    // Per-turn resync: this is NOT startup, so it must keep refreshing. It is the backstop that
    // surfaces out-of-band mutations (raw `bd`, another session) that never emit `beads:changed`.
    const cwd = ctx?.cwd ?? process.cwd();
    const key = await resolveWorkspaceKey(cwd);
    if (key === null) return; // keep the last good frame; never re-scope to a guess
    if (!bound) {
      // `session_start` found no scope (jj not ready, or that cwd had no workspace): the first
      // good probe is what claims the pane and binds.
      await openPane(identity, cwd, key, true, ctx);
      return;
    }
    if (pane === null) return;
    // Before querying: a pane lost to a crash is re-claimed here, and a widget another process now
    // owns is left to it - a non-owner has no reason to poll bd for a pane it does not drive.
    if ((await pane.assert()).role !== "owner") return;
    controller?.setCwd(cwd, { workspaceKey: key });
  });

  pi.on("session_shutdown", async () => {
    // Say goodbye first, so the pane leaves the tab with a clean exit rather than lingering until
    // its five-second owner-poll notices this process is gone.
    const closing = pane;
    pane = null;
    ownsPane = false;
    await closing?.close();
    controller?.unbindSession();
    bound = false;
    // Nothing about this session's pane survives: a later session in this process resolves its own
    // tab, binds a controller of its own (with that session's theme) and calibrates a fresh pane.
    identity = null;
    controller = null;
    calibrated = false;
  });
}
