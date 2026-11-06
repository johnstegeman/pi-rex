// A Rex pane runs an argv, not a shell, so the owner has to decide up front which
// interpreter starts the renderer script. On this machine pi is a bun-compiled binary:
// `process.execPath` IS `pi`, and `pi script.mjs` would start an agent instead of running
// the file. `BUN_BE_BUN=1 <pi> script.mjs` does run it, and because there is no env field
// on a block command the assignment has to ride through /usr/bin/env. Under an npm install
// of pi, `process.execPath` is plain node and the script runs directly.
import assert from "node:assert/strict";
import { resolveRenderArgv } from "../pane/pane-runtime.mjs";

// ---------- a node-shaped execPath runs the file directly ----------
assert.deepEqual(resolveRenderArgv("/usr/local/bin/node", "/p/pane/widget-pane.mjs"), [
  "/usr/local/bin/node",
  "/p/pane/widget-pane.mjs",
]);

// Windows installs of node name the binary node.exe.
assert.deepEqual(resolveRenderArgv("C:\\nodejs\\node.exe", "/p/w.mjs"), ["C:\\nodejs\\node.exe", "/p/w.mjs"]);

// ---------- a bun-compiled pi needs BUN_BE_BUN=1, passed through env ----------
assert.deepEqual(resolveRenderArgv("/opt/m/pi/1.5.0/pi/pi", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/opt/m/pi/1.5.0/pi/pi",
  "/p/w.mjs",
]);

// ---------- an unknown host falls to the same env form ----------
// A bare `bun` already is bun, so BUN_BE_BUN=1 is harmless there; an unknown binary fails
// loudly at pane start rather than silently painting nothing.
assert.deepEqual(resolveRenderArgv("/Users/x/.bun/bin/bun", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/Users/x/.bun/bin/bun",
  "/p/w.mjs",
]);
