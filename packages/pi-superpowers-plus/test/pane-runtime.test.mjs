// A Rex pane runs an argv, not a shell, so the owner has to decide up front which
// interpreter starts the renderer script. On this machine pi is a bun-compiled binary:
// `process.execPath` IS `pi`, and `pi script.mjs` would start an agent instead of running
// the file. `BUN_BE_BUN=1 <pi> script.mjs` does run it, and because there is no env field
// on a block command the assignment has to ride through /usr/bin/env. Under an npm install
// of pi, `process.execPath` is plain node and the script runs directly.
import nodeAssert from "node:assert/strict";
import { resolveRenderArgv } from "../pane/pane-runtime.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

// ---------- a node-shaped execPath runs the file directly ----------
assert.deepEqual(resolveRenderArgv("/usr/local/bin/node", "/p/pane/widget-pane.mjs"), [
  "/usr/local/bin/node",
  "/p/pane/widget-pane.mjs",
]);

// Windows installs of node name the binary node.exe - in whatever case the installer wrote it,
// which is why the name is compared case-insensitively. Pinned here so that stays a decision.
assert.deepEqual(resolveRenderArgv("C:\\nodejs\\node.exe", "/p/w.mjs"), ["C:\\nodejs\\node.exe", "/p/w.mjs"]);
assert.deepEqual(resolveRenderArgv("C:\\Program Files\\nodejs\\NODE.EXE", "/p/w.mjs"), [
  "C:\\Program Files\\nodejs\\NODE.EXE",
  "/p/w.mjs",
]);

// ---------- a bun-compiled pi needs BUN_BE_BUN=1, passed through env ----------
assert.deepEqual(resolveRenderArgv("/opt/m/pi/1.5.0/pi/pi", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/opt/m/pi/1.5.0/pi/pi",
  "/p/w.mjs",
]);

// ---------- a bare `bun` takes the same env form, where BUN_BE_BUN=1 is simply harmless ----------
assert.deepEqual(resolveRenderArgv("/Users/x/.bun/bin/bun", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/Users/x/.bun/bin/bun",
  "/p/w.mjs",
]);

// ---------- an unknown host falls to the same env form ----------
// Nothing here probes the filesystem: a name this module has never heard of is handed the
// bun-shaped argv, which fails loudly at pane start (the owner's warn path) rather than
// silently painting nothing.
assert.deepEqual(resolveRenderArgv("/opt/other/bin/some-runtime", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/opt/other/bin/some-runtime",
  "/p/w.mjs",
]);
// The name is the whole signal, so a path that merely CONTAINS "node" is not node.
assert.deepEqual(resolveRenderArgv("/opt/nodeish/bin/deno", "/p/w.mjs"), [
  "/usr/bin/env",
  "BUN_BE_BUN=1",
  "/opt/nodeish/bin/deno",
  "/p/w.mjs",
]);

console.log(`pane-runtime: ${assertions()} assertions passed`);
