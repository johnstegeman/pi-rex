// The pi-facing seam of the superpowers widget.
//
// The widget has no TUI surface any more: it is ONE Rex floating pane per tab, claimed through the
// pane bridge, and the pane is where the widget is drawn. So this file is only wiring:
//
//   `rex whoami --json` -> the tab this process is in      (the widget's dedupe key: one per tab)
//   pi-vcs `status`     -> the checkout root the molecule lives in (unchanged; the molecule's scope)
//   the pane bridge     -> assert, publish, retire, close, calibrate
//   the controller      -> the bd queries, the coalescer, the per-turn backstop
//
// Several pi processes share a Rex window - the root session, extra splits, and every subagent
// child - and all of them load this extension. So ownership is not decided once and kept: the
// controller's surface re-asserts it before every frame it publishes. That is what makes the
// widget the frame that was drawn last - a pane lost to a crash is re-created by the next frame,
// a process that stood down draws nothing until the tab is free again, and the process that takes
// the tab when its owner exits is whichever one draws next. Nothing is claimed at pi startup:
// the pane is born on the first frame there is something to show, not before it.
//
// There is deliberately no non-Rex fallback: pi-rex is Rex-only, so a branch for "Rex is not
// here" would be a branch nothing can ever run. A failed probe therefore binds nothing and never
// throws into the session - the widget is a status surface, and the work it reports on must not
// stop for it. It is not final either: every turn boundary re-probes while the tab is unnamed,
// and the one warning it may print describes the current run of failures rather than the session.

import { realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import type { ExecResult, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Exec, piExec, status, VcsError, type VcsStatus } from "pi-vcs";
import { createPaneBridge, namesTopic } from "../pane/pane-bridge.mjs";
import { PANE_FALLBACK_COLS } from "../pane/pane-layout.mjs";
import { readGeometry, stateDir } from "../pane/pane-protocol.mjs";
import { resolveRenderArgv } from "../pane/pane-runtime.mjs";
import { workspaceKey } from "./beads-molecule-widget.mjs";
import { createMoleculeWidgetController } from "./beads-molecule-widget-controller.mjs";

// ABSOLUTE, because the pane runs this script with whatever interpreter pi is: under a
// bun-compiled pi the command is `/usr/bin/env BUN_BE_BUN=1 <pi> <script>`, and a relative path is
// not a module specifier that runtime will resolve.
const RENDERER = fileURLToPath(new URL("../pane/widget-pane.mjs", import.meta.url));

// How long an `owner` verdict stands before the next frame asks Rex again. A window drag re-renders
// on every SIGWINCH, and a `session.view` subprocess per repaint would make the widget cost the tab
// more than the status it shows; a quarter second is far shorter than a human's sense of a stale
// widget and far longer than a drag.
const OWNER_GRACE_MS = 250;

// How long `rex whoami` gets to name the tab. A Rex server that is wedged (or a socket that
// never answers) would otherwise park `session_start`, and pi startup is not the widget's to
// hold up: two seconds is far longer than a healthy whoami and short enough to be a hiccup.
const WHOAMI_TIMEOUT_MS = 2000;

// How long one probe of the checkout may take. `status` issues five or six subprocesses and a wedged
// jj or git would park `session_start`; five seconds is the bound pi-subagents' own checkout read
// has had since it moved to the module, and far longer than any healthy probe.
const SCOPE_TIMEOUT_MS = 5000;

// How long a widget with nothing to show keeps its pane before giving it up. Back-to-back pours are
// the case this grace exists for: a workflow that finishes and is re-poured is a second or two, not
// ten, and a `bd update` can briefly empty the query. Four seconds covers both and is still short
// enough that a finished workflow's pane is gone before the human looks twice.
const IDLE_GRACE_MS = 4000;

type WidgetTheme = { fg?: (color: string, text: string) => string };
type SessionContext = { ui?: { theme?: WidgetTheme }; cwd?: string };
/** What `rex whoami --json` names: the tab (window) this process is in, and its session. */
type WindowIdentity = { sessionId: string; windowId: string };
/** An ownership answer: `owner` (with the pane's ids) or `silent`. */
type Ownership = { role: string; blockId?: string; layerId?: string };
/** What the controller draws into: the pane, measured, written, and given up when it is empty. */
type Surface = {
  width(): number | null;
  publish(lines: string[], title: string | null): void;
  /** Nothing left to show: retire the pane after the grace, unless a frame arrives first. */
  idle(): void;
};
/**
 * The half of a surface that takes a frame: measured, then written, and nothing else.
 *
 * It exists so the bridge is held to the signature it implements. `PaneBridge` used to intersect
 * `Surface`, which stopped being true when `Surface` grew `idle()` - the bridge has no timer and
 * must not grow one - and dropping the intersection left the two publish signatures free to drift
 * apart with nothing to notice. A frame sink is exactly what both really are, so `surface` and
 * `pane` are both checked against it and a change to `Surface["publish"]` reaches the bridge.
 */
type FrameSink = Pick<Surface, "width" | "publish">;
/** The pane bridge: the pane itself, plus the ownership, calibration and teardown around it. */
type PaneBridge = FrameSink & {
  /** The per-pid directory this owner's frames live in. */
  readonly dir: string;
  /**
   * Name the pane before the claim that may create it.
   *
   * `create()` writes this as the block's label, so a title given here is the one the pane is
   * born with - and it has to arrive before the claim, because a pane born under the bridge's
   * placeholder would need a relabel to be named at all, and one born under a label Rex's trim
   * would take out of the registry (`Superpowers:` from a bare-prefix label) is abandoned on the
   * verification read. A title whose trimmed form does not carry the prefix is refused with one
   * warning, and the pane keeps the name it had.
   */
  setLabel(label: string): void;
  /** Say goodbye and take the pane down, leaving the bridge able to make the next one. */
  retire(): Promise<void>;
  assert(): Promise<Ownership>;
  mayOwn(): Promise<boolean>;
  calibrate(): Promise<number | null>;
  close(): Promise<void>;
};
/** The controller, as this file uses it. */
type Controller = {
  bindSession(options: { cwd: string; workspaceKey: string; initialRefresh: boolean }): void;
  unbindSession(): void;
  setCwd(cwd: string, options?: { workspaceKey?: string }): void;
  render(): void;
};

/**
 * One in-flight chain of surface tasks: each waits for the one before it, and nothing escapes.
 *
 * `publish` re-asserts ownership before it writes, so two renders interleaving there could both find
 * no pane and both create one - the bridge has no single-flight guard of its own. And a task that
 * throws must neither wedge the chain nor reject it: the next frame is still worth drawing, and
 * nothing here may throw into the workflow this widget reports on.
 */
export function createTaskChain() {
  let chain: Promise<void> = Promise.resolve();
  return {
    /** Queue `task` behind everything already queued, and answer when the queue is empty again. */
    enqueue(task: () => Promise<void>): Promise<void> {
      chain = chain.then(task, task).catch(() => {});
      return chain;
    },
    /** Everything queued so far, as a promise that never rejects. */
    get idle(): Promise<void> {
      return chain;
    },
  };
}

/**
 * pi-vcs's `Exec`, with every probe bounded — the caller's own bound wins if it set one.
 *
 * Bounding here rather than per verb is deliberate: `status` decides for itself which commands to
 * run (two or three probes, a conversion, a reprobe), so the only place a deadline can cover all of
 * them is the exec it is handed.
 */
function bounded(exec: Exec, timeoutMs: number): Exec {
  return (cmd, argv, opts) => exec(cmd, argv, { ...opts, timeoutMs: opts.timeoutMs ?? timeoutMs });
}

/** The rows a geometry report names, or null: the values in that file arrive as text as well. */
function rowsOf(geometry: unknown): number | null {
  const n = Number((geometry as { rows?: unknown } | null)?.rows);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export default function (pi: ExtensionAPI, options: { idleGraceMs?: number } = {}) {
  // pi calls this with one argument; the clock is a seam for tests, which cannot wait out four
  // seconds of grace to watch a pane retire.
  const idleGraceMs = options?.idleGraceMs ?? IDLE_GRACE_MS;
  let cachedKey: string | null = null;
  let cachedKeyCwd: string | null = null;

  /** The tab's identity, once `rex whoami` has named one. */
  let identity: WindowIdentity | null = null;
  let warnedNoWindow = false;
  /** Whether the widget has already said its one line about the checkout its scope comes from. */
  let warnedNoScope = false;
  /** The tab's pane, made once: the frame feed, the ownership check and the teardown all go through it. */
  let pane: PaneBridge | null = null;
  /** Whether the last ownership check said this process owns the tab's widget - the only case that draws. */
  let ownsPane = false;
  /** The layer that check named: a re-created pane is a new layer, and a new height to solve. */
  let ownedLayer: string | null = null;
  /** When that check last ran: an `owner` verdict younger than OWNER_GRACE_MS is reused as it is. */
  let ownerCheckedAt = 0;
  /** The session's controller: made when this process first has a tab, with that session's theme. */
  let controller: Controller | null = null;
  let bound = false;
  /** The layer of the last height calibration, the rows it settled at, and whether a pass is in flight. */
  let calibratedLayer: string | null = null;
  let calibratedRows: number | null = null;
  let calibrating = false;
  /** The surface's one in-flight chain: every frame waits for the one before it (see createTaskChain). */
  const queue = createTaskChain();
  /** The armed grace: a widget with nothing to show leaves after it, unless a frame arrives first. */
  let idleTimer: ReturnType<typeof setTimeout> | null = null;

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
      result = await pi.exec("rex", ["whoami", "--json"], { timeout: WHOAMI_TIMEOUT_MS });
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

  /**
   * One line, once per run of failures: a status surface must not narrate its own absence every
   * turn. The latch is cleared by a probe that works again, so a later failure can say its one
   * line afresh - the warning describes the run of failures the human is in, not the session.
   */
  function warnNoWindow() {
    if (warnedNoWindow) return;
    warnedNoWindow = true;
    console.warn(
      "[pi-superpowers-plus] the superpowers widget needs a Rex window, and `rex whoami --json` named none, so the widget is off for now",
    );
  }

  /**
   * One line, once per run, about the checkout the widget's scope is read from.
   *
   * Two things reach here and neither may be silent. A conversion notice is the one mutation this
   * status surface can cause — `status` colocation-enables a non-colocated jj checkout — and the
   * notices are its only record. A failure that is not "no checkout" (an old jj, a refused or
   * unconfirmed conversion, a probe that timed out) leaves the widget unscoped, which is exactly the
   * quiet degraded mode this package refuses. Both are one line, latched like the missing-window
   * warning and cleared by a probe that has nothing to report: the warning describes the run the
   * human is in, not the session.
   */
  function warnNoScope(detail: string) {
    if (warnedNoScope) return;
    warnedNoScope = true;
    console.warn(`[pi-superpowers-plus] ${detail}`);
  }

  // The scope is the CHECKOUT root, read through pi-vcs: `status` answers for a git checkout and for
  // a jj one (colocating a non-colocated jj repo on the way), from any subdirectory. `root` is a
  // path in either VCS, and it has to stay one: the key is the molecule's `ws:<key>` label, which
  // must name the same molecule on every run — a branch or a bookmark moves under the same work.
  // There is deliberately no `cwd` fallback: a failed probe returns null and a null key binds
  // nothing, so the widget never scopes its molecule query to a root bd does not read.
  async function resolveWorkspaceKey(cwd: string): Promise<string | null> {
    if (cwd === cachedKeyCwd && cachedKey !== null) return cachedKey;
    let scoped: VcsStatus;
    try {
      scoped = await status(bounded(piExec(pi), SCOPE_TIMEOUT_MS), cwd);
    } catch (error) {
      // A directory that is no checkout is the ordinary case for a session started outside one, and
      // it says nothing. Every other refusal is a checkout this widget could not read, and going
      // quiet there would leave the widget unscoped with no record of why.
      if (!(error instanceof VcsError) || error.code !== "no-checkout") {
        const reason = String((error as Error)?.message ?? error)
          .split("\n")[0]
          .trim();
        warnNoScope(
          `the superpowers widget could not read the checkout at ${cwd}, so it has no molecule scope: ${reason}`,
        );
      }
      return null;
    }
    if (scoped.notices.length > 0) {
      warnNoScope(`the superpowers widget's checkout: ${scoped.notices.join("; ")}`);
    } else {
      warnedNoScope = false; // a probe with nothing to report clears the latch
    }
    let top = scoped.root;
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
   * Re-derive ownership from the pane, right now.
   *
   * This is the one place a pane is born, re-created or stood down from: `assert()` reads the
   * tab's view, keeps the pane of ours it finds there, claims a tab that has none, and gives the
   * tab up when a labelled block that is not ours is in it. Every frame this process draws is
   * behind it.
   */
  async function reassert({ fresh = false }: { fresh?: boolean } = {}): Promise<boolean> {
    // No null check, because there is no null case to handle: every caller has just checked the
    // pane (`publish` and `idle` capture it before queueing, the turn boundary gates on
    // `ownsPane`), and the only place it becomes null is `session_shutdown`, which drains this
    // queue first. The assertion below is what keeps a dead branch out of the function.
    const tab = pane as PaneBridge;
    // A verdict this young is reused, because a drag-resize repaints on every SIGWINCH and one
    // `rex` subprocess per repaint is more than a status surface should cost. Only an `owner`
    // verdict is ever reused: standing down is the decision that must never be second-guessed, so a
    // process that owns nothing asks again for every frame, and writes nothing until Rex says so.
    // The per-turn backstop passes `fresh` - it is the recovery check, and once a turn is cheap
    // enough to pay for.
    if (!fresh && ownsPane && Date.now() - ownerCheckedAt < OWNER_GRACE_MS) return true;
    const answer = await tab.assert();
    ownerCheckedAt = Date.now();
    ownsPane = answer.role === "owner";
    ownedLayer = ownsPane ? (answer.layerId ?? null) : null;
    return ownsPane;
  }

  /** Disarm a pending retirement: a frame is on its way, or the session is over. */
  function cancelIdle() {
    if (idleTimer === null) return;
    clearTimeout(idleTimer);
    idleTimer = null;
  }

  /**
   * What the controller draws into: the pane, behind the ownership check.
   *
   * `width()` is the pane's own reported width, or the width the renderer falls back to before it
   * has one - a frame has to be rendered at SOME width, and the pane clamps whatever it is given
   * to its own columns, so a fresh pane's first frame is never wider than the pane itself.
   *
   * `publish` names the pane as well as painting it, and it names it FIRST: the title reaches the
   * bridge synchronously, before the claim below can create a layer, so the pane this frame makes
   * is born wearing it. That ordering is not tidiness - Rex trims whitespace from both ends of a
   * block label, so a pane created before its title exists is created under the bridge's
   * placeholder, and a process that named it afterwards would be relying on a relabel that can be
   * refused. A live pane is renamed when the topic changes. `idle` is the other half of the same
   * rule - a body with no rows means there is nothing left to show, and a widget with nothing to
   * show leaves.
   */
  const surface: Surface = {
    width: () => pane?.width() ?? PANE_FALLBACK_COLS,
    publish(lines, title) {
      // A frame is the one thing that says "still here": whatever the last render asked for, this
      // answers it, so the grace is disarmed before the frame queues rather than after it lands.
      cancelIdle();
      // The title goes to the bridge here, not inside the queued task: `reassert()` below may be
      // the call that creates the pane, and `create()` writes the label this bridge holds at that
      // moment. A title handed over after the claim would be a relabel - a second `rex` call that
      // can be refused - and the pane would be born anonymous in the meantime. The controller has
      // a title whenever it has rows (`moleculeWidgetTitle` is null only for a body that draws
      // nothing), so this is the ordinary path and not a hint. A molecule with no topic yet titles
      // as the bare prefix and is left to the birth label instead (`namesTopic`, the one home for
      // that rule): asking for that name would only be refused - Rex's trim would store it as the
      // registry key minus its space - and the refusal spends this process's one warning on a
      // rename nobody asked for. The bridge's own `publish` applies the same rule to the same
      // title, so this call is the ordinary path and not the guard.
      if (title !== null && namesTopic(title)) pane?.setLabel(title);
      void queue.enqueue(async () => {
        const tab = pane;
        if (tab === null || !(await reassert())) return; // another process owns this tab: draw nothing
        tab.publish(lines, title);
        // The height is solved from the geometry on disk, not only from the report event: a pane's
        // first report can land while the create is still being verified - before this process knows
        // the layer is its own - so an event that arrives is not the same thing as an event that
        // reaches a surface which draws.
        if (ownedLayer !== calibratedLayer) calibratePane(rowsOf(readGeometry(tab.dir)));
      });
    },
    idle() {
      // A widget with nothing to show is no reason to make a pane: a process that owns none has
      // nothing to retire, and the tab stays free for whoever draws in it next.
      if (!ownsPane) return;
      // The grace is a deadline, not a countdown: an empty render means "still nothing to show",
      // not "start the wait again". Re-arming here would let a trigger storm - a `beads:changed`
      // from elsewhere, a per-turn refresh - hold a finished workflow's pane on the tab forever.
      // Only a frame moves the deadline, and that is `publish`'s cancel.
      if (idleTimer !== null) return;
      idleTimer = setTimeout(() => {
        idleTimer = null;
        void queue.enqueue(async () => {
          const tab = pane;
          if (tab === null) return;
          // Ownership first, and freshly: the pane may have changed hands during the grace, and a
          // pane that is somebody else's must never be retired from under its new owner. `fresh`
          // because this is a decision, not a repaint - the verdict cache is not evidence.
          if (!(await reassert({ fresh: true }))) return;
          await tab.retire();
          // The next frame re-claims from scratch: `assert` performs a real check (only an `owner`
          // verdict is ever reused), and the layer it creates is a new one to calibrate.
          ownsPane = false;
          ownedLayer = null;
          calibratedLayer = null;
        });
      }, idleGraceMs);
      // A status surface must not be the reason a pi process stays alive a grace longer.
      idleTimer.unref?.();
    },
  };

  /**
   * Solve the pane's height for the widget's ten rows.
   *
   * Not the one-shot it looks like: a pane re-created by `assert()` is a new layer at the default
   * bounds, and a report saying the pane is no longer ten rows tall means the window moved under
   * it - both warrant a fresh solve. Still two `resize_layer` calls per pass, and one pass at a
   * time, because a pass resizes and then waits for the report its own resize produces.
   */
  function calibratePane(rows: number | null) {
    if (!bound || !ownsPane || pane === null || calibrating) return;
    if (!(pane.width() > 0)) return; // nothing measured yet: the next report brings this back here
    const layerId = ownedLayer;
    if (layerId === null) return;
    // A layer is solved once, and a pass reports its own resizes: the rows a pass SETTLED at are what
    // tells those reports apart from a window that moved under the widget.
    if (layerId === calibratedLayer && (rows === null || rows === calibratedRows)) return;
    calibrating = true;
    calibratedLayer = layerId;
    const settle = (settledRows: number | null) => {
      calibrating = false;
      // A pass that could not solve anything still knows where the pane was: recording that keeps a
      // Rex that refuses bounds from being re-asked on every report for the rest of the session.
      calibratedRows = settledRows ?? rows;
    };
    // The bridge never rejects, and this still ends its own pass on a throw: a status surface
    // must not leave `calibrating` stuck true for the rest of the session.
    void pane
      .calibrate()
      .then(settle, () => settle(null))
      .catch(() => {});
  }

  /**
   * The controller, made once - when this process first has a tab to draw in - with the surface
   * above and the colours of the session that got there first.
   *
   * The pane receives finished ANSI, so the theme has to be the pi theme itself rather than a copy
   * of it: `ctx.ui.theme` is the session's own, and the widget is drawn in it.
   */
  function makeController(theme: WidgetTheme | undefined): Controller {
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
   * The tab's pane bridge, made once. It claims nothing and creates nothing: the first frame this
   * process publishes is what makes a layer, so a tab with no superpowers workflow in it never
   * grows an empty floating box.
   */
  function makePane(tab: WindowIdentity, cwd: string) {
    if (pane !== null) return;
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
      // The pane reports its size as it starts, usually before the first frame could paint at it:
      // that report is what makes the first paint happen, at the pane's real width - and what
      // paces a calibration when the window moves under the widget.
      onGeometry: (geometry: unknown) => {
        controller?.render();
        calibratePane(rowsOf(geometry));
      },
    });
  }

  /**
   * Bind the controller to this session's tab and workspace, and draw the first frame.
   *
   * Only a process that MAY own the tab's widget gets here: a widget already in the tab belongs to
   * another process, and a process that will not draw is not going to spend `bd` queries finding
   * out what it would have drawn.
   */
  function bindSession(cwd: string, key: string, initialRefresh: boolean, ctx?: SessionContext) {
    makeController(ctx?.ui?.theme).bindSession({ cwd, workspaceKey: key, initialRefresh });
    bound = true;
  }

  pi.on("session_start", async (_event: unknown, ctx: SessionContext) => {
    const cwd = ctx?.cwd ?? process.cwd();
    // Only a Rex tab has a widget: without its identity there is no pane to own and no in-TUI
    // surface to fall back to.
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
    makePane(tab, cwd);
    // Nothing is claimed here: the pane is born on the first frame there is something to show.
    // What this decides is only whether there is a controller to draw at all, and a widget that is
    // already in this tab is another process's - which must cost this one no `bd` query.
    if (await pane?.mayOwn()) bindSession(cwd, key, false, ctx);
  });

  pi.on("agent_start", async (_event: unknown, ctx: SessionContext) => {
    // A tab that was never named is asked for again at every turn boundary, not written off: the
    // usual cause is a Rex server that was still coming up when pi started, and a widget that is
    // off for the whole session over one early refusal is a worse answer than one `whoami` per
    // turn. A probe that keeps failing stays at one warning, because the latch is not cleared
    // until a probe works.
    let tab = identity;
    if (tab === null) {
      tab = await resolveWindow();
      if (tab === null) {
        warnNoWindow();
        return;
      }
      identity = tab;
      // A probe that works clears the latch, so a tab lost again later can say its one line anew.
      warnedNoWindow = false;
    }
    // Per-turn resync: this is NOT startup, so it must keep refreshing. It is the backstop that
    // surfaces out-of-band mutations (raw `bd`, another session) that never emit `beads:changed`.
    const cwd = ctx?.cwd ?? process.cwd();
    const key = await resolveWorkspaceKey(cwd);
    if (key === null) return; // keep the last good frame; never re-scope to a guess
    makePane(tab, cwd);
    if (!bound) {
      // `session_start` found the tab taken, or found no scope at all. The tab may be free by now
      // - the owner's pane leaves with its program - so it is asked again, and the first frame
      // this process publishes is what takes it.
      if (await pane?.mayOwn()) bindSession(cwd, key, true, ctx);
      return;
    }
    // The turn boundary is the recovery backstop: a pane this process OWNS is re-checked even
    // when no beads event fired, so one lost to a crash comes back without waiting for a trigger.
    // A process that owns nothing is left to the publish path, which re-asserts before every
    // frame - and that path makes no pane until there is a frame to show.
    if (ownsPane) {
      await queue.enqueue(async () => {
        // `fresh`: a pane this process owns is re-checked for real at the turn boundary, so one
        // lost to a crash comes back here rather than waiting out the grace window.
        await reassert({ fresh: true });
      });
    }
    controller?.setCwd(cwd, { workspaceKey: key });
  });

  pi.on("session_shutdown", async () => {
    // A grace still ticking is disarmed here rather than left to race the close: the pane below is
    // being closed anyway, and a timer that outlived the session would fire into the next one.
    cancelIdle();
    // Drain whatever frame is in flight first: a publish that landed after the goodbye would
    // repaint a pane that is already on its way out.
    await queue.idle;
    // Say goodbye, so the pane leaves the tab with a clean exit rather than lingering until its
    // five-second owner-poll notices this process is gone.
    const closing = pane;
    pane = null;
    ownsPane = false;
    ownedLayer = null;
    await closing?.close();
    controller?.unbindSession();
    bound = false;
    // Nothing about this session survives: a later session in this process resolves its own tab,
    // binds a controller of its own (with that session's theme) and calibrates a fresh pane - and
    // it may warn about a missing window again, because that is a new session's news.
    identity = null;
    controller = null;
    calibratedLayer = null;
    calibratedRows = null;
    calibrating = false;
    ownerCheckedAt = 0;
    warnedNoWindow = false;
  });
}
