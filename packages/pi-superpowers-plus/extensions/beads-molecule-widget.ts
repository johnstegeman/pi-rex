import { realpathSync } from "node:fs";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { workspaceKey } from "./beads-molecule-widget.mjs";
import { createMoleculeWidgetController } from "./beads-molecule-widget-controller.mjs";

type WidgetTheme = { fg?: (color: string, text: string) => string };
type UiApi = {
  setWidget(id: string, widget: unknown, opts?: unknown): void;
  theme?: WidgetTheme;
};
type SessionContext = { ui?: UiApi; cwd?: string };

export default function (pi: ExtensionAPI) {
  const controller = createMoleculeWidgetController({
    exec: (cmd, args, opts) => pi.exec(cmd, args, opts),
    // The widget is event-driven: it queries `bd` only when superpowers or beads
    // actually does something, never on pi startup. `superpowers:phase` fires
    // from set_phase when a superpowers workflow begins (an empty phase is the
    // session-boundary clear and must not trigger a query).
    subscribeChanges: (onChange) => {
      const offBeads = pi.events.on("beads:changed", () => onChange());
      const offPhase = pi.events.on("superpowers:phase", (data) => {
        const phase = (data as { phase?: unknown } | null)?.phase;
        if (typeof phase === "string" && phase !== "") onChange();
      });
      return () => {
        offBeads();
        offPhase();
      };
    },
    warn: (...args) => console.warn(...args),
  });

  let cachedKey: string | null = null;
  let bound = false;
  let cachedKeyCwd: string | null = null;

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

  function bindSession(ui: UiApi | undefined, cwd: string, key: string, initialRefresh: boolean) {
    controller.bindSession({ ui: ui ?? null, cwd, workspaceKey: key, initialRefresh });
    bound = true;
  }

  pi.on("session_start", async (_event: unknown, ctx: SessionContext) => {
    // Bind without a startup query: beads may not be initialized here, and the
    // widget has nothing to show until superpowers/beads emits an event. (The
    // per-turn `agent_start` refresh below is deliberately left in place.)
    const cwd = ctx?.cwd ?? process.cwd();
    const key = await resolveWorkspaceKey(cwd);
    if (key === null) return; // no scope yet: bind nothing rather than to a guessed root
    bindSession(ctx?.ui, cwd, key, false);
  });

  pi.on("agent_start", async (_event: unknown, ctx: SessionContext) => {
    // Per-turn resync: this is NOT startup, so it must keep refreshing. It is the
    // backstop that surfaces out-of-band mutations (raw `bd`, another session) that
    // never emit `beads:changed`.
    const cwd = ctx?.cwd ?? process.cwd();
    const key = await resolveWorkspaceKey(cwd);
    if (key === null) return; // keep the last good frame; never re-scope to a guess
    if (!bound) {
      // `session_start` found no scope (jj not ready, or that cwd had no workspace):
      // the first good probe is what binds.
      bindSession(ctx?.ui, cwd, key, true);
      return;
    }
    controller.setCwd(cwd, { workspaceKey: key });
  });

  pi.on("session_shutdown", () => {
    controller.unbindSession();
    bound = false;
  });
}
