// Packaging guard: a package that is not pinned in all three registries is a package that
// loads in the tests that import it directly and nowhere else.
//
// The three registries are independent on purpose — `EXPECTED_PACKAGES` drives the CI gates'
// discovery pins, root `pi.extensions` is what pi actually loads, and this package's own
// `scripts.test` is what the composed gate runs — so each one is asserted here rather than
// derived from the others.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { EXPECTED_PACKAGES } from "../../../scripts/ci/packages.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = resolve(here, "..");
const repoRoot = resolve(pkgRoot, "..", "..");
const pkg = JSON.parse(readFileSync(join(pkgRoot, "package.json"), "utf8"));
const rootPkg = JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8"));

const REGISTERED_PATH = "./packages/pi-vcs/src/index.ts";

test("packaging: EXPECTED_PACKAGES pins pi-vcs", () => {
  assert.ok(
    EXPECTED_PACKAGES.includes("pi-vcs"),
    `scripts/ci/packages.mjs EXPECTED_PACKAGES must include pi-vcs (got ${JSON.stringify(EXPECTED_PACKAGES)}) — every CI assertion derives from that list, so a package missing from it is a package nothing gates`,
  );
});

test("packaging: the root manifest registers the pi-vcs extension", () => {
  assert.ok(
    Array.isArray(rootPkg.pi?.extensions) && rootPkg.pi.extensions.includes(REGISTERED_PATH),
    `root package.json pi.extensions must register ${REGISTERED_PATH} (got ${JSON.stringify(rootPkg.pi?.extensions)}) — an unregistered package contributes no extension to a session`,
  );
});

test("packaging: the package declares a test script", () => {
  assert.equal(
    typeof pkg.scripts?.test === "string" && pkg.scripts.test.trim() !== "",
    true,
    "packages/pi-vcs/package.json must declare a non-empty scripts.test: scripts/ci/package-gate.mjs treats a package without one as ungated, so its suite would never run",
  );
});
