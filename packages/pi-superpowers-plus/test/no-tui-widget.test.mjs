// The in-TUI widget is gone for good.
//
// The superpowers widget is a Rex floating pane now - one per tab, driven by the pane bridge and
// rendered by a program the pane runs - so no extension in this package may register a TUI widget
// again. This is the yes/no contract the design asks for: the deletion cannot quietly come back
// through a copy-paste, a merge, or a "small fallback for when Rex is not around".
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const EXTENSIONS = fileURLToPath(new URL("../extensions", import.meta.url));
const FORBIDDEN = "setWidget";

const sources = readdirSync(EXTENSIONS, { withFileTypes: true })
  .filter((entry) => entry.isFile() && /\.(mjs|ts)$/.test(entry.name))
  .map((entry) => entry.name);

assert.ok(sources.length > 0, "extensions/ must hold at least one entry to check");

for (const name of sources) {
  const source = readFileSync(join(EXTENSIONS, name), "utf8");
  assert.ok(!source.includes(FORBIDDEN), `extensions/${name} must not set a TUI widget`);
}

console.log(`no-tui-widget: ${sources.length} extension files carry no ${FORBIDDEN}: all assertions passed`);
