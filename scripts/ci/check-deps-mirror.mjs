// scripts/ci/check-deps-mirror.mjs
// Dep-mirror gate: for every package under packages/, each runtime `dependencies` entry must exist
// in the root package.json `dependencies` with a range that permits everything the package's own
// range permits (`semver.subset`, falling back to textual equality of two declared range strings when
// subset throws). pi loads
// each extension from the repo root, so the root has to install a version that satisfies the
// package's own constraint. A package's `devDependencies` and `peerDependencies` are not mirrored:
// the root never installs the former, and the host provides the latter.
//
// A `file:` spec is compared as a **path**, not as a string, and its target has to be a real
// directory. Both halves were missing, and each hid the other: two identical `file:../pi-vcs`
// strings compared equal, so the gate passed while the root's copy of that spec resolved to
// `…/pi-vcs` — a *sibling of the repository* — and `npm install` at the root created
// `node_modules/pi-vcs` as a symlink to nothing, which failed later as "cannot find module
// pi-vcs" on the documented install path. The same directory has two honest spellings
// (`file:../pi-vcs` from `packages/pi-subagents`, `file:./packages/pi-vcs` from the root), so the
// comparison resolves both from the manifest that declares them.
//
// Exit codes:
//   0 = pass
//   1 = gate failure: MISSING, NOT PERMITTED, or INVALID RANGE
//   2 = configuration error: an unreadable/unparseable/mis-shaped manifest, no packages directory,
//       or `semver` not resolvable (a broken scan must never look like a pass)
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// A missing `semver` is the common cause (see the remedy below), but the same catch also fires when
// node cannot resolve this script's own module context at all — e.g. a root package.json that parses
// but is not a JSON object breaks node's package lookup before the script body runs. Exit 2 is right
// either way. `semver` is a root devDependency, so the remedy is the repo's one install — the same
// command a task runs — and there is no second way to provide it.
const require = createRequire(import.meta.url);
let semver;
try {
  semver = require('semver');
} catch (err) {
  // `err.message` carries a three-line Require stack after the reason, and this file's whole rule
  // is one line per finding: the reason is the first line, and the reader gets the remedy, not the
  // resolution path they can already read in the error's own stack if they want it.
  console.error(
    `ERROR: semver is not resolvable (${String(err.message).split('\n')[0]}). Run \`mise run setup\` - semver@^7 is a root devDependency.`,
  );
  process.exit(2);
}

const repoRoot = new URL('../..', import.meta.url); // repo root dir (from scripts/ci/)

// Every failure line stays on one line so a log reader never has to reassemble it.
const oneLine = (text) => String(text).replace(/\s+/g, ' ').trim();
const show = (value) => (typeof value === 'string' ? `"${value}"` : JSON.stringify(value));

/** A `file:` spec — a local path, which semver cannot parse and whose target must exist. */
const isFileSpec = (range) => typeof range === 'string' && range.startsWith('file:');

/**
 * The directory a `file:` spec names, resolved from the manifest that declares it: `file:` paths
 * are relative to their own package.json, which is why the same directory has two spellings.
 */
const fileTarget = (manifestDir, spec) => resolve(manifestDir, spec.slice('file:'.length));

/**
 * Why a `file:` spec's target is unusable, or `undefined` when it is a directory that exists.
 *
 * `npm install` on a dangling `file:` target is not an error: it creates the dependency as a
 * symlink to a path that is not there, and every `import` of that name fails later, somewhere
 * else, with nothing pointing back at the manifest that got it wrong.
 */
function fileTargetProblem(label, depName, manifestDir, spec) {
  const target = fileTarget(manifestDir, spec);
  if (!existsSync(target)) {
    return `MISSING TARGET ${label}${depName}: ${show(spec)} resolves to ${target}, which does not exist`;
  }
  if (!statSync(target).isDirectory()) {
    return `MISSING TARGET ${label}${depName}: ${show(spec)} resolves to ${target}, which is not a directory`;
  }
  return undefined;
}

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
const repoRootPath = fileURLToPath(repoRoot);
const rootDeps = readManifest(rootPath, `the root manifest at ${fileURLToPath(rootPath)}`);

let failed = false;

// A `file:` entry in the root is installed from the root, whether or not any package mirrors it —
// so its target is checked here rather than only through a package's own declaration.
for (const [depName, range] of Object.entries(rootDeps)) {
  if (!isFileSpec(range)) continue;
  const problem = fileTargetProblem('', depName, repoRootPath, range);
  if (problem !== undefined) {
    console.error(problem);
    failed = true;
  }
}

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
    // `file:` on either side: compared as paths, and both targets have to be directories that
    // exist. This runs before the semver attempt because a local path is never a range, and the
    // textual fallback below is exactly what let a dangling root entry pass.
    if (isFileSpec(pkgRange) || isFileSpec(rootRange)) {
      const problems = [
        isFileSpec(pkgRange) ? fileTargetProblem(`${pkgName}/`, depName, join(packagesDir, pkgName), pkgRange) : undefined,
        isFileSpec(rootRange) ? fileTargetProblem('', depName, repoRootPath, rootRange) : undefined,
      ].filter((problem) => problem !== undefined);
      for (const problem of problems) {
        console.error(problem);
        failed = true;
      }
      if (problems.length > 0) continue;
      if (!isFileSpec(pkgRange) || !isFileSpec(rootRange)) {
        console.error(
          `INVALID RANGE ${pkgName}/${depName}: root ${show(rootRange)}, package ${show(pkgRange)} — one side is a local path and the other is not.`,
        );
        failed = true;
        continue;
      }
      const pkgTarget = fileTarget(join(packagesDir, pkgName), pkgRange);
      const rootTarget = fileTarget(repoRootPath, rootRange);
      if (pkgTarget !== rootTarget) {
        console.error(
          `NOT PERMITTED ${pkgName}/${depName}: root ${show(rootRange)} resolves to ${rootTarget}, package ${show(pkgRange)} resolves to ${pkgTarget} — the same dependency has to be the same directory.`,
        );
        failed = true;
      }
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
