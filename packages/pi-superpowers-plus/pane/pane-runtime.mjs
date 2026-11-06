// Which interpreter starts the renderer script inside the Rex pane?
//
// A block command is argv only - there is no env field and no shell - so this decision has
// to be made here, in the owner, and encoded in the argv itself.
//
// On this machine pi is a bun-compiled binary, so `process.execPath` is the pi executable
// rather than a runtime. `pi path/to/widget-pane.mjs` would start an agent, not run the
// script; `BUN_BE_BUN=1 pi path/to/widget-pane.mjs` runs the file (verified live against
// the installed pi). Because the assignment cannot be set as env on a block command it
// rides through `/usr/bin/env`, which is why that form is prefixed before the binary.
// Under an npm install of pi, `process.execPath` is plain node and the file runs directly.
//
// The executable name is the whole signal: no filesystem probing, because a wrong guess
// fails loudly at pane start (the owner's warn path) instead of leaving a silent no-op pane.
// Plain ESM with no pi import and nothing outside node:, so it loads anywhere.
import { basename } from "node:path";

const NODE_NAMES = new Set(["node", "node.exe"]);

/** The bare program name, lowercased, whichever separator the path uses. */
function executableName(execPath) {
  // node:path.basename only splits on the host's separator, and a Windows execPath has to
  // be recognised while the tests run on any platform, so normalise the separators first.
  return basename(String(execPath).replaceAll("\\", "/")).toLowerCase();
}

/**
 * The head of a Rex block `options.command`: the argv that runs `scriptPath`.
 * node -> `[execPath, scriptPath]`; anything else -> `/usr/bin/env BUN_BE_BUN=1 <execPath> scriptPath`.
 */
export function resolveRenderArgv(execPath, scriptPath) {
  if (NODE_NAMES.has(executableName(execPath))) {
    return [execPath, scriptPath];
  }
  return ["/usr/bin/env", "BUN_BE_BUN=1", execPath, scriptPath];
}
