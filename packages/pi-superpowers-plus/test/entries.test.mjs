// The root manifest pins that each of the five extension entry paths exists and is registered;
// nothing there proves the module loads and default-exports an extension. This does. The test
// lives in this package rather than at the root because this package's own `package.json` is
// the only place the entries' `typebox` peer dependency resolves.
import assert from "node:assert/strict";
import { test } from "node:test";

const ENTRIES = [
  "set-phase.ts",
  "phase-commands.ts",
  "beads-molecule-widget.ts",
  "formula-seed.ts",
  "subagent-models.ts",
];

for (const entry of ENTRIES) {
  test(`extensions/${entry} loads and default-exports an extension`, async () => {
    const mod = await import(`../extensions/${entry}`);
    assert.equal(typeof mod.default, "function", `extensions/${entry} must default-export an extension function`);
  });
}
