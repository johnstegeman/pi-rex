import assert from "node:assert/strict";
import {
  displayWidth,
  moleculeWidgetLines,
  moleculeWidgetTitle,
  parseMoleculeCurrent,
} from "../extensions/beads-molecule-widget.mjs";
import { createMoleculeWidgetController, resolveBdTimeout } from "../extensions/beads-molecule-widget-controller.mjs";
import { PANE_ROWS } from "../pane/pane-layout.mjs";

// The `step:<key>` label `bd mol pour` stamps for a fixture title; the widget resolves
// its phase-view rows by that label, not by the human-readable title.
const keyForTitle = (title) => {
  if (title.startsWith("Draw out intent")) return "conversation";
  if (title === "Play back understanding") return "playback";
  if (title === "User approves the full description") return "design-approved";
  if (title === "Write spec to docs/superpowers/specs/") return "write-spec";
  if (title === "Builder check") return "spec-review";
  if (title === "User reviews written spec") return "spec-approved";
  if (title.startsWith("Implement")) return "implement";
  return "";
};

const raw = (id, current, impl) =>
  JSON.stringify([
    {
      molecule_id: id,
      molecule_title: "superpowers-workflow",
      current_step: { id: `${id}.1`, title: current, status: "in_progress", issue_type: "task" },
      next_step: null,
      steps: [
        {
          issue: {
            id: `${id}.1`,
            title: current,
            labels: [`step:${keyForTitle(current)}`],
            issue_type: "task",
            status: "in_progress",
          },
          status: "current",
          is_current: true,
        },
        {
          issue: {
            id: `${id}.2`,
            title: impl,
            labels: [`step:${keyForTitle(impl)}`],
            issue_type: "task",
            status: "open",
          },
          status: "pending",
          is_current: false,
        },
      ],
    },
  ]);

const RAW_A = raw("bd-mol-A", "Play back understanding", "Implement A");
const RAW_B = raw("bd-mol-B", "User approves the full description", "Implement B");

// An idle molecule: no current step, not finished (its one step is still open), so the
// widget holds a lock on it but its score is 1 — the re-score trigger.
const RAW_IDLE = (id) =>
  JSON.stringify([
    {
      molecule_id: id,
      molecule_title: "superpowers-workflow",
      current_step: null,
      next_step: null,
      steps: [
        {
          issue: {
            id: `${id}.1`,
            title: "Draw out intent: something",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "open",
          },
          status: "ready",
          is_current: false,
        },
      ],
    },
  ]);

// The surface is the widget's only output: the pane bridge implements it, and its
// width() is null until the pane reports the geometry it actually got. The event log
// keeps order, so a case can prove both what the widget would have shown and that an
// idle (not a stale frame) came last.
function makeSurface({ width = 200 } = {}) {
  const events = [];
  const surface = {
    cols: width,
    width: () => surface.cols,
    publish: (lines, title = null) => events.push({ kind: "publish", lines, title }),
    idle: () => events.push({ kind: "idle" }),
    get published() {
      return events.filter((e) => e.kind === "publish").map((e) => e.lines);
    },
    /** The title each published frame carried, in order. */
    get titles() {
      return events.filter((e) => e.kind === "publish").map((e) => e.title);
    },
    get idled() {
      return events.filter((e) => e.kind === "idle").length;
    },
    lastLines() {
      const last = events.at(-1);
      return last?.kind === "publish" ? last.lines : null;
    },
  };
  return surface;
}

function makeFakeSubscribe() {
  const state = { onChange: null, unsubscribed: 0 };
  return {
    state,
    subscribeChanges(onChange) {
      state.onChange = onChange;
      return () => {
        state.unsubscribed += 1;
        state.onChange = null;
      };
    },
  };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function makeClock(start = 1_000_000) {
  let t = start;
  return {
    now: () => t,
    advance: (ms) => {
      t += ms;
    },
  };
}

// ---------- bindSession: subscribes once, refreshes and renders ----------
{
  const surface = makeSurface();
  const { state, subscribeChanges } = makeFakeSubscribe();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(typeof state.onChange, "function", "subscribes to changes on bind");
  assert.deepEqual(calls.at(-1), ["bd", "mol", "current", "--json"], "no-id inference on first bind");
  const lines = surface.lastLines();
  assert.ok(
    lines?.some((l) => l.includes("Play back understanding")),
    `rendered frame: ${lines}`,
  );
}

// ---------- race: overlapping refreshes are last-write-wins ----------
{
  const surface = makeSurface();
  const resolvers = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: (_cmd, args) => new Promise((resolve) => resolvers.push({ args, resolve })),
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo" }); // refresh #1
  const second = controller.refresh(); // refresh #2
  assert.equal(resolvers.length, 2, "two overlapping refreshes issued");
  resolvers[1].resolve({ code: 0, stdout: RAW_B, stderr: "" }); // newest resolves first
  await second;
  resolvers[0].resolve({ code: 0, stdout: RAW_A, stderr: "" }); // older resolves late
  await tick();
  controller.render();
  const lines = surface.lastLines();
  assert.ok(
    lines.some((l) => l.includes("User approves the full description")),
    `newest frame wins: ${lines}`,
  );
  assert.ok(!lines.some((l) => l.includes("Play back understanding")), `stale frame discarded: ${lines}`);
}

// ---------- unbindSession: cancels timer, unsubscribes, resets, discards in-flight ----------
{
  let scheduled = null;
  const timers = {
    setTimeout: (cb, ms) => {
      scheduled = { cb, ms };
      return scheduled;
    },
    clearTimeout: (t) => {
      if (t === scheduled) scheduled = null;
    },
  };
  const surface = makeSurface();
  const { state, subscribeChanges } = makeFakeSubscribe();
  const resolvers = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: () => new Promise((resolve) => resolvers.push({ resolve })),
    subscribeChanges,
    timers,
  });
  controller.bindSession({ cwd: "/repo" }); // refresh #1 in flight
  state.onChange(); // open a coalescer timer (leading edge fires refresh #2)
  assert.ok(scheduled, "coalescer timer pending");

  controller.unbindSession();
  assert.equal(state.unsubscribed, 1, "unsubscribes on shutdown");
  assert.equal(scheduled, null, "cancels the coalescer timer on shutdown");

  resolvers[0].resolve({ code: 0, stdout: RAW_A, stderr: "" }); // stale resolve after teardown
  await tick();
  assert.equal(surface.published.length, 0, "the stale in-flight frame is never published after unbind");
  assert.equal(surface.idled, 1, "the discarded refresh's render asks for idle rather than painting");

  controller.bindSession({ cwd: "/repo" }); // refresh #3 stays pending
  controller.render();
  assert.equal(surface.idled, 2, "a post-unbind render asks for idle rather than painting");
  assert.equal(surface.lastLines(), null, "stale in-flight frame is discarded after unbind");
}

// ---------- error matrix ----------
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      return call === 1
        ? { code: 0, stdout: RAW_A, stderr: "" }
        : { code: 1, stdout: "", stderr: "connection refused" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo" }); // seeds a frame
  await tick();
  const seeded = surface.lastLines();
  assert.ok(
    seeded?.some((l) => l.includes("Play back understanding")),
    `frame seeded before transient failure: ${seeded}`,
  );
  await controller.refresh(); // transient non-zero error
  controller.render();
  const after = surface.lastLines();
  assert.ok(
    after?.some((l) => l.includes("Play back understanding")),
    `transient failure keeps the prior frame: ${after}`,
  );
  assert.equal(warns.length, 1, "transient failure warns and is non-fatal");
}
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      return call === 1
        ? { code: 0, stdout: RAW_A, stderr: "" }
        : { code: 1, stdout: "no active molecule", stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo" }); // seeds a frame
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "frame seeded before clean not-found",
  );
  await controller.refresh(); // clean not-found
  controller.render();
  assert.equal(surface.lastLines(), null, "clean not-found clears the frame");
  assert.equal(warns.length, 0, "clean not-found clears silently");
}
{
  const warns = [];
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      throw new Error("boom");
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(warns.length, 1, "exec throw warns and is non-fatal");
}
{
  const warns = [];
  const surface = makeSurface();
  surface.publish = () => {
    throw new Error("no pane");
  };
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => ({ code: 0, stdout: RAW_A, stderr: "" }),
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(warns.length, 1, "render throw warns and is non-fatal");
}

// ---------- setCwd: agent_start per-turn refresh against the new cwd ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo-old" });
  await tick();
  calls.length = 0;
  controller.setCwd("/repo-new");
  await tick();
  controller.render();
  assert.equal(calls.at(-1)?.cwd, "/repo-new", "setCwd refreshes against the new cwd");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "setCwd renders the refreshed frame",
  );
}

// ---------- race (non-zero-code path): stale clean not-found is discarded ----------
{
  const surface = makeSurface();
  const resolvers = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: (_cmd, args) => new Promise((resolve) => resolvers.push({ args, resolve })),
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo" }); // refresh #1 (older)
  const second = controller.refresh(); // refresh #2 (newer)
  assert.equal(resolvers.length, 2, "two overlapping refreshes issued");
  resolvers[1].resolve({ code: 0, stdout: RAW_B, stderr: "" }); // newest resolves first
  await second;
  resolvers[0].resolve({ code: 1, stdout: "no active molecule", stderr: "" }); // stale clear resolves late
  await tick();
  controller.render();
  const lines = surface.lastLines();
  assert.ok(
    lines.some((l) => l.includes("User approves the full description")),
    `newest frame wins: ${lines}`,
  );
  assert.ok(!lines.some((l) => l.includes("Play back understanding")), `stale clear discarded: ${lines}`);
}

// ---------- bindSession idempotency + triggerChange no-op ----------
{
  let subscribeCount = 0;
  let scheduled = 0;
  const timers = {
    setTimeout: () => {
      scheduled += 1;
      return {};
    },
    clearTimeout: () => {},
  };
  const surface = makeSurface();
  const subs = makeFakeSubscribe();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => ({ code: 0, stdout: RAW_A, stderr: "" }),
    subscribeChanges: (onChange) => {
      subscribeCount += 1;
      return subs.subscribeChanges(onChange);
    },
    timers,
  });
  controller.triggerChange(); // before bind: safe no-op
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(subscribeCount, 1, "subscribes once on first bind");
  subs.state.onChange(); // leading edge opens a coalescer window
  assert.equal(scheduled, 1, "a change opens a coalescer window");
  controller.bindSession({ cwd: "/repo" }); // second bind must not rebuild
  await tick();
  assert.equal(subscribeCount, 1, "second bind does not double-subscribe");
  subs.state.onChange();
  assert.equal(scheduled, 1, "second bind did not rebuild the coalescer (window still open)");

  controller.unbindSession();
  controller.triggerChange(); // after unbind: safe no-op
  controller.triggerChange();
  assert.equal(subscribeCount, 1, "trigger after unbind is a no-op");
}

// ---------- startup: bindSession/setCwd without a query; first event paints ----------
{
  const surface = makeSurface();
  const calls = [];
  const { state, subscribeChanges } = makeFakeSubscribe();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args, opts) => {
      calls.push({ cmd, args, cwd: opts?.cwd });
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges,
  });

  controller.bindSession({ cwd: "/repo", initialRefresh: false });
  await tick();
  assert.equal(calls.length, 0, "bindSession without initialRefresh issues no bd query");
  assert.equal(surface.lastLines(), null, "nothing painted before an event");
  assert.equal(typeof state.onChange, "function", "still subscribes to changes");

  controller.setCwd("/repo-2", { refresh: false });
  await tick();
  assert.equal(calls.length, 0, "setCwd without refresh issues no bd query");

  state.onChange();
  await tick();
  assert.equal(calls.length, 1, "the first change issues exactly one bd query");
  assert.equal(calls.at(-1)?.cwd, "/repo-2", "refresh uses the latest cwd");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "the first change paints the frame",
  );

  controller.unbindSession();
}

const rawFinished = (id) =>
  JSON.stringify([
    {
      molecule_id: id,
      molecule_title: "superpowers-workflow",
      current_step: null,
      next_step: null,
      steps: [
        {
          issue: { id: `${id}.1`, title: "Finish", issue_type: "task", status: "closed" },
          status: "done",
          is_current: false,
        },
      ],
    },
  ]);
const roots = (entries) => JSON.stringify(entries.map((e) => ({ issue_type: "molecule", ...e })));

// ---------- workspace: one root -> by-id query ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list")
        return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.deepEqual(calls[0], ["bd", "list", "--type", "molecule", "--label", "ws:k1", "--json"]);
  assert.deepEqual(calls[1], ["bd", "mol", "current", "bd-mol-A", "--json"]);
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    `rendered: ${surface.lastLines()}`,
  );
}

// ---------- workspace: several roots -> active beats finished ----------
{
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list")
        return {
          code: 0,
          stdout: roots([
            { id: "bd-mol-A", updated_at: "2026-02-01" },
            { id: "bd-mol-B", updated_at: "2026-01-01" },
          ]),
          stderr: "",
        };
      if (args[2] === "bd-mol-A") return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
      return { code: 0, stdout: RAW_B, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("User approves the full description")),
    `active wins: ${surface.lastLines()}`,
  );
}

// ---------- workspace: no roots + one global candidate -> adopt ----------
{
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list") return { code: 0, stdout: "[]", stderr: "" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.ok(surface.lastLines()?.some((l) => l.includes("Play back understanding")));
}

// ---------- workspace: no roots + two global candidates -> clear ----------
{
  const surface = makeSurface();
  const two = JSON.stringify([...JSON.parse(RAW_A), ...JSON.parse(RAW_B)]);
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) =>
      args[0] === "list" ? { code: 0, stdout: "[]", stderr: "" } : { code: 0, stdout: two, stderr: "" },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.lastLines(), null, "ambiguous global fallback clears rather than guessing");
}

// ---------- workspace: 0 roots but another worktree's ws:-stamped molecule -> clear (guard) ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list") {
        if (args.includes("--label-pattern"))
          return { code: 0, stdout: roots([{ id: "bd-mol-other", updated_at: "2026-01-01" }]), stderr: "" };
        return { code: 0, stdout: "[]", stderr: "" };
      }
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.deepEqual(
    calls[1],
    ["bd", "list", "--type", "molecule", "--label-pattern", "ws:*", "--json"],
    "zero-roots path probes for any ws:-stamped molecule",
  );
  assert.ok(
    !calls.some((c) => c[0] === "bd" && c[1] === "mol" && c[2] === "current" && c[3] === "--json"),
    "guard short-circuits before the unscoped global query",
  );
  assert.equal(surface.lastLines(), null, "an idle worktree never adopts another worktree's molecule");
}

// ---------- workspace: transient per-root error warns and invents no frame ----------
{
  const warns = [];
  const surface = makeSurface();
  let rootCall = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list")
        return {
          code: 0,
          stdout: roots([
            { id: "bd-mol-A", updated_at: "2026-01-01" },
            { id: "bd-mol-B", updated_at: "2026-01-02" },
          ]),
          stderr: "",
        };
      rootCall += 1;
      if (rootCall === 1) return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
      return { code: 1, stdout: "", stderr: "connection refused" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  // A finished molecule renders no rows, so it is the surface's idle case rather than a frame:
  // the lock is released either way, which is what lets the next refresh reach the roots again.
  assert.equal(surface.published.length, 0, "a finished molecule draws no frame");
  assert.equal(surface.idled, 1, "a finished molecule asks for idle instead (lock released)");
  await controller.refresh(); // every per-root query now fails transiently
  controller.render();
  // "Kept" and "cleared" both arrive at idle() while the body is empty, so what this case pins
  // is the path the failure took: one more idle, no invented frame, and the one warning below.
  assert.equal(surface.idled, 2, "the failed refresh's render idles rather than publishing");
  assert.equal(surface.published.length, 0, "no frame is invented for the failure");
  assert.ok(
    warns.some((a) => String(a[0]).includes("root query error")),
    "transient per-root error warns instead of silently swallowing",
  );
}

// ---------- race: superseded multi-step workspace refresh is discarded ----------
{
  const surface = makeSurface();
  const resolvers = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: (_cmd, args) => new Promise((resolve) => resolvers.push({ args, resolve })),
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" }); // refresh #1 -> list
  await tick();
  resolvers[0].resolve({
    code: 0,
    stdout: roots([
      { id: "bd-mol-A", updated_at: "2026-01-01" },
      { id: "bd-mol-B", updated_at: "2026-01-02" },
    ]),
    stderr: "",
  });
  await tick(); // refresh #1 -> held per-root query for bd-mol-A
  const second = controller.refresh(); // refresh #2 (same workspace key)
  await tick();
  resolvers[2].resolve({ code: 0, stdout: roots([{ id: "bd-mol-B", updated_at: "2026-01-02" }]), stderr: "" });
  await tick(); // refresh #2 -> per-root query for bd-mol-B
  resolvers[3].resolve({ code: 0, stdout: RAW_B, stderr: "" });
  await second;
  resolvers[1].resolve({ code: 0, stdout: RAW_A, stderr: "" }); // stale refresh #1 resolves late
  await tick();
  controller.render();
  const lines = surface.lastLines();
  assert.ok(
    lines.some((l) => l.includes("User approves the full description")),
    `newest workspace frame wins: ${lines}`,
  );
  assert.ok(!lines.some((l) => l.includes("Play back understanding")), `stale frame discarded: ${lines}`);
}

// ---------- workspace: lock held -> list skipped ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list")
        return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  calls.length = 0;
  await controller.refresh();
  assert.deepEqual(calls, [["bd", "mol", "current", "bd-mol-A", "--json"]], "locked refresh skips list");
}

// ---------- workspace: key change resets frame + lock ----------
{
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list") {
        const isK2 = args.includes("ws:k2");
        return {
          code: 0,
          stdout: roots([{ id: isK2 ? "bd-mol-B" : "bd-mol-A", updated_at: "2026-01-01" }]),
          stderr: "",
        };
      }
      return { code: 0, stdout: args[2] === "bd-mol-B" ? RAW_B : RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.ok(surface.lastLines()?.some((l) => l.includes("Play back understanding")));
  controller.setCwd("/repo2", { workspaceKey: "k2" });
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("User approves the full description")),
    `key change re-resolves: ${surface.lastLines()}`,
  );
}

// ---------- workspace: transient list error starts no frame ----------
{
  const warns = [];
  const surface = makeSurface();
  let listCall = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list") {
        listCall += 1;
        if (listCall === 1)
          return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
        return { code: 1, stdout: "", stderr: "connection refused" };
      }
      return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.idled, 1, "the finished molecule asks for idle, not a frame");
  assert.equal(surface.published.length, 0, "a finished molecule draws no frame");
  await controller.refresh(); // lock was dropped by the finished frame -> list runs
  controller.render();
  // Nothing was on screen to keep, and a finished molecule asks for idle either way: the
  // failure's own signature is the single warning below.
  assert.equal(surface.idled, 2, "the failed list's render idles rather than publishing");
  assert.equal(surface.published.length, 0, "the failed list invents no frame");
  assert.equal(warns.length, 1, "transient list error warns once");
}

// ---------- workspace: clean not-found list clears silently ----------
{
  const warns = [];
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) =>
      args[0] === "list"
        ? { code: 1, stdout: "no beads database found", stderr: "" }
        : { code: 0, stdout: RAW_A, stderr: "" },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.lastLines(), null, "clean not-found clears");
  assert.equal(warns.length, 0, "clean not-found clears silently");
}

// ---------- workspace: guard probe failure keeps the prior frame, never adopts globally ----------
{
  const surface = makeSurface();
  const calls = [];
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list") {
        if (args.includes("--label-pattern")) return { code: 2, stdout: "", stderr: "locked" };
        if (phase === "seed")
          return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
        return { code: 0, stdout: "[]", stderr: "" };
      }
      // unscoped global query is ["mol","current","--json"] -> args[2] === "--json"
      if (args[0] === "mol" && args[2] === "--json") return { code: 0, stdout: RAW_B, stderr: "" };
      // Seed a *finished* frame so the molecule lock is released and the next
      // refresh actually reaches refreshWorkspace's multi-worktree guard.
      if (phase === "seed") return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.idled, 1, "the finished molecule asks for idle, not a frame");
  assert.equal(surface.published.length, 0, "a finished molecule draws no frame");

  phase = "zero-probe-fails";
  calls.length = 0;
  await controller.refresh();
  controller.render();
  assert.ok(
    !calls.some((c) => c[0] === "bd" && c[1] === "mol" && c[2] === "current" && c[3] === "--json"),
    `probe failure must not fall through to the unscoped global query; got ${JSON.stringify(calls)}`,
  );
  // The guard held: no unscoped global query ran, and no frame was invented for the failure.
  // Retention is not separately observable here - a finished molecule idles either way.
  assert.equal(surface.idled, 2, "the failed probe's render idles rather than publishing");
  assert.equal(surface.published.length, 0, "the failed probe invents no frame");
}

// ---------- workspace: all-clean-not-found roots clear the frame ----------
{
  const surface = makeSurface();
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list")
        return {
          code: 0,
          stdout:
            phase === "seed"
              ? roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }])
              : roots([
                  { id: "bd-mol-A", updated_at: "2026-01-01" },
                  { id: "bd-mol-B", updated_at: "2026-01-02" },
                ]),
          stderr: "",
        };
      if (phase === "seed") return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
      return { code: 1, stdout: "", stderr: "no beads database found" }; // clean not-found
    },
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.idled, 1, "the finished molecule asks for idle, not a frame");
  assert.equal(surface.published.length, 0, "a finished molecule draws no frame");

  phase = "notfound";
  await controller.refresh();
  controller.render();
  assert.equal(surface.idled, 2, "the clean not-found's render idles again");
  assert.equal(surface.lastLines(), null, "all-clean-not-found roots leave no frame on screen");
  assert.equal(surface.published.length, 0, "and publish nothing at all");
}

// ---------- dolt lock: transient lock is retried silently, frame applied ----------
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const immediateTimers = {
    setTimeout: (cb) => {
      cb();
      return {};
    },
    clearTimeout: () => {},
  };
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      if (call === 1) return { code: 1, stdout: "", stderr: "database is locked" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  controller.render();
  assert.equal(warns.length, 0, "a lock that clears on retry emits zero warnings");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    `frame applied after the lock clears: ${surface.lastLines()}`,
  );
}

// ---------- dolt lock: persistent lock is silent and enters cooldown ----------
{
  const warns = [];
  const surface = makeSurface();
  let listCalls = 0;
  const immediateTimers = {
    setTimeout: (cb) => {
      cb();
      return {};
    },
    clearTimeout: () => {},
  };
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (_cmd, args) => {
      if (args[0] === "list") {
        listCalls += 1;
        return { code: 1, stdout: "", stderr: "database is locked" };
      }
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(listCalls, 2, "persistent lock gets exactly one quick retry");
  assert.equal(warns.length, 0, "a contention episode is silent");
  const frozen = listCalls;
  await controller.refresh();
  assert.equal(listCalls, frozen, "a subsequent refresh issues zero bd calls: the cooldown engaged");
}

// ---------- dolt lock: a non-lock throw is never retried, warns once ----------
{
  const warns = [];
  const surface = makeSurface();
  let calls = 0;
  const immediateTimers = {
    setTimeout: (cb) => {
      cb();
      return {};
    },
    clearTimeout: () => {},
  };
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      calls += 1;
      throw new Error("connection refused");
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(calls, 1, "a non-lock throw is never retried");
  assert.equal(warns.length, 1, "a non-lock throw warns exactly once");
  assert.ok(
    String(warns[0][0]).includes("molecule refresh failed"),
    `non-lock throw warns via the refresh-failed path: ${warns[0]}`,
  );
}

// ---------- resolveBdTimeout: override wins, derive from bd readiness, floor ----------
{
  assert.equal(resolveBdTimeout({}), 30_000, "default 30s");
  assert.equal(resolveBdTimeout({ BEADS_DOLT_READY_TIMEOUT: "60" }), 80_000, "scales with bd readiness");
  assert.equal(resolveBdTimeout({ PI_BEADS_MOLECULE_TIMEOUT_MS: "45000" }), 45_000, "override wins");
  assert.equal(
    resolveBdTimeout({ PI_BEADS_MOLECULE_TIMEOUT_MS: "45000", BEADS_DOLT_READY_TIMEOUT: "60" }),
    45_000,
    "override beats derivation",
  );
  assert.equal(resolveBdTimeout({ PI_BEADS_MOLECULE_TIMEOUT_MS: "0" }), 30_000, "non-positive override ignored");
  assert.equal(
    resolveBdTimeout({ PI_BEADS_MOLECULE_TIMEOUT_MS: "abc", BEADS_DOLT_READY_TIMEOUT: "-5" }),
    30_000,
    "invalid ignored",
  );
}

// ---------- injected timeoutMs reaches exec opts ----------
{
  const seen = [];
  const surface = makeSurface();
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (_cmd, _args, opts) => {
      seen.push(opts);
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    timeoutMs: 12_345,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(seen.at(-1)?.timeout, 12_345, "timeoutMs is passed to exec");
}

const immediateTimers = {
  setTimeout: (cb) => {
    cb();
    return {};
  },
  clearTimeout: () => {},
};

// ---------- success containing lock-ish text is never retried ----------
{
  const warns = [];
  const surface = makeSurface();
  let calls = 0;
  const successWithLockText = RAW_A.replace("superpowers-workflow", "superpowers-workflow embeddeddolt");
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      calls += 1;
      return { code: 0, stdout: successWithLockText, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  controller.render();
  assert.equal(calls, 1, "a code-0 result containing lock text is never retried");
  assert.equal(warns.length, 0, "a code-0 result emits no warning");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "a code-0 result still paints the frame",
  );
}

// ---------- cancellation throw with empty stderr is classified and silent ----------
{
  const warns = [];
  const surface = makeSurface();
  let calls = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      calls += 1;
      const e = new Error("context deadline exceeded");
      e.stderr = ""; // Node exec attaches an empty stderr on non-flagged variants
      throw e;
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(calls, 2, "empty-stderr cancellation throw is classified via message (2 attempts)");
  assert.equal(warns.length, 0, "an exhausted cancellation is silent");
}

// ---------- cancellation: happy retry is silent and paints ----------
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      return call === 1
        ? { code: 1, stdout: "", stderr: "context canceled", killed: true }
        : { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.equal(call, 2, "cancelled attempt is retried once");
  assert.equal(warns.length, 0, "happy retry emits no warning");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "frame painted after retry",
  );
}

// ---------- cancellation exhausted: silent, prior frame kept ----------
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      return call === 1
        ? { code: 0, stdout: RAW_A, stderr: "" }
        : { code: 1, stdout: "", stderr: "context canceled", killed: true };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "seeded frame",
  );
  const before = call;
  await controller.refresh();
  assert.equal(call - before, 2, "cancellation retried once (2 attempts) then gave up");
  assert.equal(warns.length, 0, "an exhausted cancellation is silent");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "prior frame kept",
  );
}

// ---------- dolt lock: exhausted lock is silent, prior frame kept ----------
{
  const warns = [];
  const surface = makeSurface();
  let call = 0;
  const controller = createMoleculeWidgetController({
    surface,
    exec: async () => {
      call += 1;
      return call === 1
        ? { code: 0, stdout: RAW_A, stderr: "" }
        : { code: 1, stdout: "", stderr: "database is locked by another dolt process" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  await controller.refresh();
  assert.equal(warns.length, 0, "an exhausted lock is silent");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "prior frame kept through a contention episode",
  );
}
// ---------- contention: cooldown suppresses bd calls, then resumes ----------
{
  const warns = [];
  const surface = makeSurface();
  const clock = makeClock();
  const calls = [];
  let mode = "ok";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (mode === "lock") return { code: 1, stdout: "", stderr: "database is locked by another dolt process" };
      return args[0] === "list"
        ? { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" }
        : { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
    now: clock.now,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "frame seeded before the contention episode",
  );
  mode = "lock";
  await controller.refresh(); // enters cooldown
  const frozen = calls.length;
  assert.equal(warns.length, 0, "a contention episode is silent");
  await controller.refresh();
  await controller.refresh();
  assert.equal(calls.length, frozen, "no bd calls while cooling down");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "prior frame kept through the cooldown",
  );
  clock.advance(2500);
  mode = "ok";
  await controller.refresh();
  assert.ok(calls.length > frozen, "refresh resumes after the cooldown expires");
}

// ---------- happy path: no extra bd calls when uncontended ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return args[0] === "list"
        ? { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" }
        : { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(calls.length, 2, "one list probe + one by-id mol current, no retries");
}

// ---------- contention: agent_start gets one silent probe per turn ----------
{
  const warns = [];
  const surface = makeSurface();
  const clock = makeClock();
  const calls = [];
  let mode = "ok";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (mode === "lock") return { code: 1, stdout: "", stderr: "database is locked by another dolt process" };
      return args[0] === "list"
        ? { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" }
        : { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
    now: clock.now,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  mode = "lock";
  await controller.refresh(); // enters a 2500ms cooldown
  assert.equal(warns.length, 0, "the episode is silent");

  const before = calls.length;
  await controller.setCwd("/repo", { workspaceKey: "k1" }); // agent_start
  await tick();
  assert.equal(calls.length - before, 1, "the bypass probe is a single attempt (no retry)");
  assert.equal(warns.length, 0, "the bypass probe is silent");
  controller.render();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "prior frame is still displayed while the cooldown is active",
  );

  clock.advance(2500);
  const beforeCooldown = calls.length;
  await controller.refresh();
  assert.equal(calls.length, beforeCooldown, "2500ms is not enough: the cooldown doubled to 5000ms");

  clock.advance(2500);
  mode = "ok";
  await controller.refresh();
  assert.ok(calls.length > beforeCooldown, "resumes after the doubled cooldown expires");
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    "frame painted after resuming",
  );
}

// ---------- contention: agent_start forced probe is a one-shot grant per refresh ----------
{
  const warns = [];
  const surface = makeSurface();
  const clock = makeClock();
  const calls = [];
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list") {
        if (phase === "seed")
          return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
        if (phase === "cooldown") return { code: 1, stdout: "", stderr: "database is locked by another dolt process" };
        return {
          code: 0,
          stdout: roots([
            { id: "bd-mol-A", updated_at: "2026-02-01" },
            { id: "bd-mol-B", updated_at: "2026-01-01" },
          ]),
          stderr: "",
        };
      }
      if (phase === "seed") return { code: 0, stdout: rawFinished("bd-mol-A"), stderr: "" };
      return { code: 1, stdout: "", stderr: "database is locked by another dolt process" };
    },
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
    timers: immediateTimers,
    now: clock.now,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.equal(surface.idled, 1, "the finished molecule asks for idle, not a frame (lock released)");
  assert.equal(surface.published.length, 0, "a finished molecule draws no frame");

  phase = "cooldown";
  await controller.refresh(); // 2 attempts -> contended -> 2500ms cooldown
  assert.equal(warns.length, 0, "the contention episode is silent");

  phase = "storm";
  calls.length = 0;
  await controller.setCwd("/repo", { workspaceKey: "k1" }); // agent_start: one force grant
  await tick();

  assert.equal(
    calls.length,
    3,
    `one forced list probe + root 1's one-retry path, root 2 suppressed: ${JSON.stringify(calls)}`,
  );
  assert.equal(warns.length, 0, "the forced-probe refresh stays silent");
  // The forced probe drew nothing and invented nothing: the contention episode stays silent.
  // (setCwd renders on its own, so this idle is that refresh's render, not a second one.)
  assert.equal(surface.idled, 2, "the forced-probe refresh's render idles rather than publishing");
  assert.equal(surface.published.length, 0, "and no frame is invented through the cooldown");
}

// ---------- locked idle molecule: re-scores into an active workspace candidate ----------
{
  const surface = makeSurface();
  const calls = [];
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list")
        return {
          code: 0,
          stdout:
            phase === "seed"
              ? roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }])
              : roots([
                  { id: "bd-mol-A", updated_at: "2026-01-01" },
                  { id: "bd-mol-B", updated_at: "2026-02-01" },
                ]),
          stderr: "",
        };
      if (args[2] === "bd-mol-A") return { code: 0, stdout: RAW_IDLE("bd-mol-A"), stderr: "" };
      return { code: 0, stdout: RAW_B, stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Draw out intent: something")),
    `idle molecule locked: ${surface.lastLines()}`,
  );

  phase = "probe";
  calls.length = 0;
  await controller.refresh();
  controller.render();
  assert.deepEqual(calls[0], ["bd", "mol", "current", "bd-mol-A", "--json"], "the by-id query leads");
  assert.deepEqual(
    calls[1],
    ["bd", "list", "--type", "molecule", "--label", "ws:k1", "--json"],
    "an idle lock issues the workspace probe",
  );
  assert.deepEqual(
    calls.at(-1),
    ["bd", "mol", "current", "bd-mol-B", "--json"],
    "the probe queries the workspace candidate",
  );
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("User approves the full description")),
    `an active candidate wins the re-score: ${surface.lastLines()}`,
  );
}

// ---------- locked active molecule: no workspace probe ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list")
        return { code: 0, stdout: roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]), stderr: "" };
      return { code: 0, stdout: RAW_A, stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  calls.length = 0;
  await controller.refresh();
  controller.render();
  assert.ok(
    calls.every((c) => !(c[1] === "list" && c[3] === "molecule")),
    `an active lock never probes the workspace: ${JSON.stringify(calls)}`,
  );
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    `active lock keeps the single cheap query: ${surface.lastLines()}`,
  );
}

// ---------- locked idle molecule + empty probe: the widget must not blank ----------
{
  const surface = makeSurface();
  const calls = [];
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      if (args[0] === "list")
        return {
          code: 0,
          stdout: phase === "seed" ? roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }]) : "[]",
          stderr: "",
        };
      return { code: 0, stdout: RAW_IDLE("bd-mol-A"), stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  phase = "probe";
  calls.length = 0;
  await controller.refresh();
  controller.render();
  // the additive probe really ran (and answered []): distinguish that from no probe at all
  assert.ok(
    calls.some((c) => c[1] === "list" && c[3] === "molecule" && c[5] === "ws:k1"),
    `the ws:k1 probe was issued: ${JSON.stringify(calls)}`,
  );
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Draw out intent: something")),
    `an empty probe keeps the locked molecule: ${surface.lastLines()}`,
  );
}

// ---------- locked idle molecule absent from the probe: the widget keeps showing it ----------
{
  const surface = makeSurface();
  let phase = "seed";
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      if (args[0] === "list")
        return {
          code: 0,
          stdout:
            phase === "seed"
              ? roots([{ id: "bd-mol-A", updated_at: "2026-01-01" }])
              : roots([{ id: "bd-mol-B", updated_at: "2026-02-01" }]),
          stderr: "",
        };
      if (args[2] === "bd-mol-A") return { code: 0, stdout: RAW_IDLE("bd-mol-A"), stderr: "" };
      return { code: 0, stdout: RAW_B, stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k1" });
  await tick();
  phase = "probe";
  await controller.refresh();
  controller.render();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Draw out intent: something")),
    `an absent lock keeps its own molecule: ${surface.lastLines()}`,
  );
  assert.ok(
    !surface.lastLines()?.some((l) => l.includes("User approves the full description")),
    `an absent lock never adopts another molecule: ${surface.lastLines()}`,
  );
}

// ---------- locked idle molecule with no workspace key: no additive probe ----------
{
  const surface = makeSurface();
  const calls = [];
  const controller = createMoleculeWidgetController({
    surface,
    exec: async (cmd, args) => {
      calls.push([cmd, ...args]);
      return { code: 0, stdout: RAW_IDLE("bd-mol-A"), stderr: "" };
    },
    subscribeChanges: () => () => {},
    timers: immediateTimers,
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  calls.length = 0;
  await controller.refresh();
  controller.render();
  // the !activeWorkspaceKey half of the re-score guard: no workspace key, no probe
  assert.deepEqual(
    calls,
    [["bd", "mol", "current", "bd-mol-A", "--json"]],
    "no workspace key: the idle lock never issues the workspace probe",
  );
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Draw out intent: something")),
    `an unscoped idle lock keeps its molecule: ${surface.lastLines()}`,
  );
}

/**
 * The surface cases' shared setup: one controller over a single canned `bd` reply, bound to a
 * workspace and settled past its first refresh, with the surface it draws into.
 */
async function boundSurface({ width = 60, theme = null, stdout = RAW_A } = {}) {
  const surface = makeSurface({ width });
  const controller = createMoleculeWidgetController({
    surface,
    theme,
    exec: async () => ({ code: 0, stdout, stderr: "" }),
    subscribeChanges: () => () => {},
  });
  controller.bindSession({ cwd: "/repo", workspaceKey: "k" });
  await tick();
  return { surface, controller };
}

// ---------- surface: the pane's geometry, not the TUI's, sets the render width ----------
{
  // A step title longer than either candidate width, so the truncation is measurable: with the
  // header gone no other line can overflow, and a 37-column frame cannot tell 59 from 60. The
  // labels are untouched, so the row still resolves to its phase view.
  const LONG = "Play back understanding of a step title far longer than the pane is wide";
  const wideA = RAW_A.replaceAll("Play back understanding", LONG);
  const atSixty = moleculeWidgetLines(parseMoleculeCurrent(wideA), 60, null, { maxLines: PANE_ROWS });
  assert.equal(Math.max(...atSixty.map(displayWidth)), 60, "the fixture really overflows 59 columns");

  const { surface } = await boundSurface({ stdout: wideA });
  const lines = surface.lastLines();
  assert.ok(
    lines?.some((l) => l.includes("Play back understanding")),
    `published frame: ${lines}`,
  );
  assert.equal(
    Math.max(...lines.map(displayWidth)),
    59,
    `the widest published line is width - 1, not width: ${JSON.stringify(lines)}`,
  );
}

// ---------- surface: no geometry yet publishes nothing, then paints when it lands ----------
{
  const { surface, controller } = await boundSurface({ width: null });
  controller.render();
  assert.equal(surface.idled, 0, "a found molecule is not idled either");

  surface.cols = 80; // geometry.json lands and the bridge calls render() again
  controller.render();
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("Play back understanding")),
    `the first paint waits for geometry: ${surface.lastLines()}`,
  );
}

// ---------- surface: an empty body asks for idle, never a publish ----------
for (const [caseName, stdout] of [
  ["no molecule at all", "[]"],
  ["a molecule with every step done", rawFinished("bd-mol-A")],
]) {
  const { surface } = await boundSurface({ stdout });
  assert.equal(surface.published.length, 0, `${caseName}: nothing is published`);
  assert.equal(surface.idled, 1, `${caseName}: the surface is asked to go idle exactly once`);
  assert.equal(surface.lastLines(), null, `${caseName}: no frame is left behind`);
}

// ---------- surface: an empty body asks for idle even before the pane has a width ----------
{
  // Whether there is anything to show cannot depend on geometry: a finished workflow whose pane has
  // not reported a width yet still has nothing to draw, and it must not keep its pane over it.
  const { surface } = await boundSurface({ width: null, stdout: rawFinished("bd-mol-A") });
  assert.equal(surface.published.length, 0, "a zero-width surface is never published to");
  assert.equal(surface.idled, 1, "but a molecule with nothing to show still asks for idle");
}

// ---------- surface: a frame carries the pane's title ----------
{
  const { surface } = await boundSurface({ stdout: RAW_A });
  assert.deepEqual(
    surface.titles,
    [moleculeWidgetTitle(parseMoleculeCurrent(RAW_A))],
    "every frame is titled by the molecule it draws",
  );
  assert.equal(surface.titles.at(-1), "Superpowers: superpowers-workflow", "the title is the derived topic");
  assert.equal(surface.idled, 0, "a frame with rows never asks for idle");
}

// ---------- surface: the injected theme paints the published lines ----------
{
  const theme = { fg: (_color, text) => `\u001b[35m${text}\u001b[0m` };
  const { surface } = await boundSurface({ width: 80, theme });
  assert.ok(
    surface.lastLines()?.some((l) => l.includes("\u001b[35m")),
    `the theme colours the published lines: ${JSON.stringify(surface.lastLines())}`,
  );
}

// ---------- surface: the pane's ten lines cap the published frame ----------
{
  const overflowing = JSON.stringify([
    {
      molecule_id: "bd-mol-impl",
      molecule_title: "superpowers-workflow",
      current_step: { id: "bd-mol-impl.1", title: "Implement the thing", status: "in_progress", issue_type: "task" },
      next_step: null,
      steps: [
        {
          issue: {
            id: "bd-mol-impl.1",
            title: "Implement the thing",
            labels: ["step:implement"],
            issue_type: "task",
            status: "in_progress",
          },
          status: "current",
          is_current: true,
        },
        ...Array.from({ length: 20 }, (_, i) => ({
          issue: {
            id: `bd-mol-impl.1.${i + 1}`,
            title: `Task ${i + 1}: thing`,
            labels: [],
            issue_type: "task",
            status: "open",
          },
          status: "pending",
          is_current: false,
        })),
      ],
    },
  ]);
  const { surface } = await boundSurface({ stdout: overflowing });
  const lines = surface.lastLines();
  // 21 steps do not fit ten rows: the pane's height, not the renderer's default, decides - nine
  // rows of steps and the tail that counts the twelve it hid.
  assert.equal(lines.length, PANE_ROWS, `the pane's height caps the frame: ${lines.length}`);
  assert.match(lines.at(-1), /\+12 more/, `the tail counts what the cap hid: ${lines.at(-1)}`);
  assert.ok(
    lines.some((l) => l.includes("Implement the thing")),
    "the current step survives the cap",
  );
}

// ---------- surface: with no surface injected the controller draws nothing and never throws ----------
{
  // The adapter builds the controller before a pane exists; a null surface is the "nowhere to
  // paint" case, and the guard around it must be a no-op rather than a TypeError.
  const warns = [];
  const controller = createMoleculeWidgetController({
    theme: null,
    exec: async () => ({ code: 0, stdout: RAW_A, stderr: "" }),
    subscribeChanges: () => () => {},
    warn: (...a) => warns.push(a),
  });
  controller.bindSession({ cwd: "/repo" });
  await tick();
  assert.doesNotThrow(() => controller.render(), "a missing surface is never a crash");
  assert.doesNotThrow(() => controller.render(), "and it stays a no-op when called again");
  // Silent, not merely caught: the guard returns before anything is touched, so render's
  // own try/catch never has to report a TypeError.
  assert.equal(warns.length, 0, `a missing surface is a silent no-op: ${warns}`);
}

console.log("beads-molecule-widget-controller: all assertions passed");
