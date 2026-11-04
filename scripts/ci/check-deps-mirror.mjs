// scripts/ci/check-deps-mirror.mjs
// Dep-mirror gate: for every package under packages/, each runtime `dependencies` entry must exist
// in the root package.json `dependencies` with a range that permits everything the package's own
// range permits (`semver.subset`, falling back to textual equality of two declared range strings when
// subset throws). pi loads
// each extension from the repo root, so the root has to install a version that satisfies the
// package's own constraint. A package's `devDependencies` and `peerDependencies` are not mirrored:
// the root never installs the former, and the host provides the latter.
//
// Exit codes:
//   0 = pass
//   1 = gate failure: MISSING, NOT PERMITTED, or INVALID RANGE
//   2 = configuration error: an unreadable/unparseable/mis-shaped manifest, no packages directory,
//       or `semver` not resolvable (a broken scan must never look like a pass)
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

// A missing `semver` is the common cause (see the remedy below), but the same catch also fires when
// node cannot resolve this script's own module context at all — e.g. a root package.json that parses
// but is not a JSON object breaks node's package lookup before the script body runs. Exit 2 is right
// either way; do not go chasing NODE_PATH for the second case.
const require = createRequire(import.meta.url);
let semver;
try {
  semver = require('semver');
} catch {
  const nodePath = process.env.NODE_PATH || '(unset)';
  console.error(
    `ERROR: \`semver\` not resolvable (NODE_PATH=${nodePath}). ` +
      'Run `npm install --no-save semver@^7 --prefix /tmp/depsmirror` and set NODE_PATH=/tmp/depsmirror/node_modules.',
  );
  process.exit(2);
}

const repoRoot = new URL('../..', import.meta.url); // repo root dir (from scripts/ci/)

// Every failure line stays on one line so a log reader never has to reassemble it.
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const show = (value) => (typeof value === 'string' ? `"${value}"` : JSON.stringify(value));

// A manifest is unreadable, unparseable, or mis-shaped as a whole: exit 2 naming the file. Treating
// any of these as an empty dependency set would let a broken manifest pass as nothing to mirror.
function readManifest(path, label) {
  let manifest;
  try {
    manifest = JSON.parse(readFileSync(path, 'utf8'));
  } catch (err) {
    console.error(`ERROR: cannot read ${label}: ${oneLine(err.message)}`);
    process.exit(2);
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    console.error(`ERROR: ${label} is not a JSON object.`);
    process.exit(2);
  }
  const deps = manifest.dependencies === undefined ? {} : manifest.dependencies;
  if (deps === null || typeof deps !== 'object' || Array.isArray(deps)) {
    console.error(`ERROR: ${label} "dependencies" is not an object.`);
    process.exit(2);
  }
  // `semver.subset` coerces a non-string value (10, null) into a range that matches itself, so a
  // numeric or null value would read as a perfect mirror. Only a declared range string is one.
  for (const [depName, range] of Object.entries(deps)) {
    if (typeof range !== 'string') {
      console.error(`ERROR: ${label} "dependencies.${depName}" is not a range string (got ${show(range)}).`);
      process.exit(2);
    }
  }
  return deps;
}

const rootPath = new URL('package.json', repoRoot);
const rootDeps = readManifest(rootPath, `the root manifest at ${fileURLToPath(rootPath)}`);

const packagesDir = fileURLToPath(new URL('packages', repoRoot));
if (!existsSync(packagesDir)) {
  console.error(`ERROR: no packages directory at ${packagesDir}.`);
  process.exit(2);
}
// A directory under packages/ with no manifest is not a package (same discovery rule as
// package-gate.mjs), so it contributes nothing.
const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .filter((name) => existsSync(join(packagesDir, name, 'package.json')))
  .sort();

let failed = false;
for (const pkgName of packageDirs) {
  const label = `packages/${pkgName}/package.json`;
  const pkgDeps = readManifest(join(packagesDir, pkgName, 'package.json'), label);

  for (const [depName, pkgRange] of Object.entries(pkgDeps)) {
    const rootRange = rootDeps[depName];
    if (rootRange === undefined) {
      console.error(
        `MISSING ${pkgName}/${depName}: package declares ${show(pkgRange)} but root dependencies has no entry.`,
      );
      failed = true;
      continue;
    }
    let permitted;
    try {
      permitted = semver.subset(pkgRange, rootRange);
    } catch {
      // Ranges semver cannot parse — a `workspace:*` protocol, a dist-tag, a URL — cannot be
      // compared as sets. An exact *textual* mirror of two declared range strings is then the
      // strongest check available; anything else never passes silently. Requiring the package side to
      // be a string keeps a coincidental non-string match from slipping through.
      if (typeof pkgRange === 'string' && pkgRange === rootRange) continue;
      console.error(
        `INVALID RANGE ${pkgName}/${depName}: root ${show(rootRange)}, package ${show(pkgRange)} — not valid semver ranges.`,
      );
      failed = true;
      continue;
    }
    if (!permitted) {
      console.error(
        `NOT PERMITTED ${pkgName}/${depName}: root declares ${show(rootRange)}, which does not permit everything ${show(pkgRange)} permits.`,
      );
      failed = true;
    }
  }
}

if (failed) {
  console.error(
    '\nDep-mirror gate FAILED. Mirror the package dependencies into root package.json dependencies ' +
      "(a range at least as wide as the package's own) and re-run.",
  );
  process.exit(1);
}
// The names, not only the count: a count cannot tell "the scan saw the three
// packages" from "the scan saw three of something" — and the assertions that
// know this repo's list pin the names.
console.log(
  `OK: every runtime dependency of every package is mirrored in root with a permitting range ` +
    `(${packageDirs.length} package${packageDirs.length === 1 ? '' : 's'}: ${packageDirs.join(', ')}).`,
);
