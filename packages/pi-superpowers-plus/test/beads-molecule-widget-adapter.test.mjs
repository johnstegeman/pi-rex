// Adapter wiring test for the pi-facing seam in beads-molecule-widget.ts.
// Node strips the TS types; the adapter's only pi import is `import type`, erased.
// The scope probe is `jj workspace root` — never git — and a failed probe binds nothing
// (the old `cwd` fallback is gone), so the widget can never scope itself to a root bd
// does not read.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import widget from "../extensions/beads-molecule-widget.ts";

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

// A `git` ahead on PATH that touches a marker and fails: the adapter must never spawn it.
const SHIM_DIR = mkdtempSync(join(tmpdir(), "widget-shim-"));
const GIT_MARKER = join(SHIM_DIR, "git-ran");
writeFileSync(join(SHIM_DIR, "git"), `#!/bin/sh\ntouch ${JSON.stringify(GIT_MARKER)}\nexit 1\n`);
chmodSync(join(SHIM_DIR, "git"), 0o755);
process.env.PATH = `${SHIM_DIR}:${process.env.PATH}`;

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

/** A fake pi whose `jj workspace root` probe answers `jjRoot` (null = no jj workspace). */
function makeFakePi({ jjRoot = "/repo" } = {}) {
  const handlers = {};
  const subs = {};
  const offCounts = {};
  const execCalls = [];
  const frames = [];
  const state = { jjRoot };
  const ui = { setWidget: (id, frame) => frames.push({ id, frame }) };
  const pi = {
    on: (ev, fn) => {
      if (!handlers[ev]) handlers[ev] = [];
      handlers[ev].push(fn);
    },
    events: {
      on: (name, cb) => {
        if (!subs[name]) subs[name] = [];
        subs[name].push(cb);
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
      return { code: 0, stdout: RAW, stderr: "" };
    },
  };
  return { pi, handlers, subs, offCounts, execCalls, frames, state, ui };
}

const bdCalls = (execCalls) => execCalls.filter((c) => c[0] === "bd");
const gitCalls = (execCalls) => execCalls.filter((c) => c[0] === "git");

// ---------- subscribes to both change sources ----------
{
  const { pi, handlers, subs, execCalls, ui } = makeFakePi();
  widget(pi);
  // Subscriptions are installed when a session is bound (the controller's
  // subscribeChanges is only invoked from bindSession).
  await handlers.session_start[0]({}, { cwd: "/repo", ui });
  assert.deepEqual(execCalls[0], ["jj", "workspace", "root"], "the scope probe is `jj workspace root`");
  assert.equal(subs["beads:changed"]?.length, 1, "subscribes to beads:changed");
  assert.equal(subs["superpowers:phase"]?.length, 1, "subscribes to superpowers:phase");
}

// ---------- a failed scope probe binds nothing (the cwd fallback is gone) ----------
{
  const { pi, handlers, subs, execCalls, frames, state, ui } = makeFakePi({ jjRoot: null });
  widget(pi);
  await handlers.session_start[0]({}, { cwd: "/repo", ui });
  await tick();
  assert.equal(gitCalls(execCalls).length, 0, "the probe asks jj, never git");
  assert.equal(subs["beads:changed"], undefined, "no bind when jj cannot name the workspace root");
  assert.equal(subs["superpowers:phase"], undefined, "no bind when jj cannot name the workspace root");
  assert.equal(bdCalls(execCalls).length, 0, "an unbound widget never queries bd");
  assert.equal(frames.length, 0, "an unbound widget renders no frame");

  // A later trigger with a good probe binds normally.
  state.jjRoot = "/repo";
  await handlers.agent_start[0]({}, { cwd: "/repo", ui });
  await tick();
  await tick();
  assert.equal(subs["beads:changed"]?.length, 1, "a later successful probe binds");
  assert.equal(subs["superpowers:phase"]?.length, 1, "a later successful probe binds");
  assert.ok(bdCalls(execCalls).length >= 1, "the bound widget refreshes");

  // ...and a later probe that fails keeps the last good frame instead of re-scoping.
  const framesBefore = frames.length;
  assert.ok(framesBefore > 0, "the bound widget rendered a frame");
  state.jjRoot = null;
  await handlers.agent_start[0]({}, { cwd: "/repo/other", ui });
  await tick();
  await tick();
  assert.equal(frames.length, framesBefore, "a failed re-probe never drops or re-renders the bound frame");
}

// ---------- non-empty phase refreshes ----------
{
  // A fresh controller is used for each phase case: the coalescer fires the
  // first change immediately, so a shared instance would mask a later event.
  const { pi, handlers, subs, execCalls, ui } = makeFakePi();
  widget(pi);
  await handlers.session_start[0]({}, { cwd: "/repo", ui });
  await tick();
  execCalls.length = 0; // drop the session_start jj probe

  subs["superpowers:phase"][0]({ phase: "development" });
  await tick();
  await tick();
  assert.ok(bdCalls(execCalls).length >= 1, `non-empty phase triggers a refresh; got ${JSON.stringify(execCalls)}`);
}

// ---------- empty phase does not refresh ----------
{
  const { pi, handlers, subs, execCalls, ui } = makeFakePi();
  widget(pi);
  await handlers.session_start[0]({}, { cwd: "/repo", ui });
  await tick();
  execCalls.length = 0; // drop the session_start jj probe

  subs["superpowers:phase"][0]({ phase: "" });
  await tick();
  await tick();
  assert.equal(bdCalls(execCalls).length, 0, "empty phase must not trigger a refresh");
}

// ---------- session_shutdown unsubscribes both listeners ----------
{
  const { pi, handlers, offCounts, ui } = makeFakePi();
  widget(pi);
  await handlers.session_start[0]({}, { cwd: "/repo", ui });
  handlers.session_shutdown[0]();
  assert.equal(offCounts["beads:changed"], 1, "beads:changed unsubscribed on shutdown");
  assert.equal(offCounts["superpowers:phase"], 1, "superpowers:phase unsubscribed on shutdown");
}

assert.ok(!existsSync(GIT_MARKER), "the adapter must never spawn git (the PATH shim ran)");
rmSync(SHIM_DIR, { recursive: true, force: true });

console.log("\nbeads-molecule-widget-adapter: all assertions passed");
