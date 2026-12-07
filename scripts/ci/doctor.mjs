#!/usr/bin/env node
// scripts/ci/doctor.mjs
// One actionable line per problem, and a non-zero exit only for the problems that stop the loop.
//
// The split is the whole design. A missing `bd` or `pi` is somebody's own mise tool, not the
// repo's, and no suite needs either — so it is advice, printed and exited past. A pinned tool at
// the wrong version is not advice: `no-vcs-writes.test.mjs` regenerates the jj verb list from
// whatever jj is on PATH, so a Homebrew jj ahead of the pin makes a guard quietly answer for a
// binary this repo did not choose. That one has to fail, and it has to name both versions so the
// reader can see which binary is lying to them.
//
// `diagnose()` is the answer and `main()` is the gathering: every fact comes in as an argument,
// so a state this machine cannot be put into (no `node_modules`, an older node, a jj from
// somewhere else) is a test in `doctor.test.mjs` rather than a paragraph nobody has run.
//
// Freshness is mtimes, not contents: `node_modules` older than `package-lock.json` means the
// lock changed after the last install. It is a heuristic, and it is the same one the tools use —
// a false positive costs one `mise run setup`.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { toolPins } from './mise-toml.mjs';

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');

/**
 * Facts in, lines out. Fatal findings are ordered by how early they stop everything else:
 * the toolchain, then the lockfile, then the installed tree, then the node floor. Advisories
 * follow in the order a developer would install them.
 */
export function diagnose(facts) {
  const fatal = [];
  const advisory = [];

  for (const [name, pin] of Object.entries(facts.pinned)) {
    const installed = facts.installed[name] ?? null;
    if (installed === null) {
      fatal.push(`${name} is not installed — run: mise install`);
    } else if (!satisfiesPin(installed, pin)) {
      fatal.push(`${name} ${installed} does not match the pinned ${pin} — run: mise install`);
    }
  }

  if (!facts.lockfilePresent) {
    fatal.push('package-lock.json is missing — mise run setup cannot install; restore it from the repo');
  }
  if (facts.nodeModulesMtime === null) {
    fatal.push('node_modules is missing — run: mise run setup');
  } else if (facts.lockfilePresent && facts.nodeModulesMtime < facts.lockMtime) {
    fatal.push('node_modules is older than package-lock.json — run: mise run setup');
  }

  if (belowFloor(facts.nodeVersion, facts.enginesNode)) {
    fatal.push(`node ${facts.nodeVersion} is below the declared floor ${facts.enginesNode} — run: mise install`);
  }

  if (!facts.hasBd) advisory.push('bd is not on PATH — run: mise use -g github:gastownhall/beads');
  if (!facts.hasPi) {
    advisory.push('pi is not on PATH — run: mise use -g npm:@earendil-works/pi-coding-agent');
  }

  return { fatal, advisory };
}

/** Gather the facts from this checkout, print the lines, and set the exit code. */
export function main(argv, io = console) {
  // argv is accepted so the entry point keeps the usual (argv, io) shape; there is no flag yet.
  const facts = gatherFacts(REPO);
  const { fatal, advisory } = diagnose(facts);
  for (const line of [...fatal, ...advisory]) io.log(line);
  if (fatal.length > 0) process.exitCode = 1;
  return { fatal, advisory };
}

function gatherFacts(repo) {
  const lockPath = join(repo, 'package-lock.json');
  const lockfilePresent = existsSync(lockPath);
  const pinned = toolPins(readFileSync(join(repo, 'mise.toml'), 'utf8'));
  return {
    pinned,
    installed: installedVersions(repo, pinned),
    lockfilePresent,
    nodeModulesMtime: mtimeOrNull(join(repo, 'node_modules')),
    lockMtime: lockfilePresent ? mtimeOrNull(lockPath) : null,
    // `process.version` is `v` + `process.versions.node`: the same number, in the form the
    // engines floor and the message both spell it, so the line reads `node v22.12.0 …`.
    nodeVersion: process.version,
    enginesNode: JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).engines?.node ?? null,
    hasBd: onPath('bd') !== null,
    hasPi: onPath('pi') !== null,
  };
}

/**
 * What mise has installed for this checkout, by tool, or `null` for a tool it has no entry for.
 * Only the pinned names are read: `mise ls --current` also answers for every global tool on the
 * machine, and this doctor's subject is the toolchain in this repo's `mise.toml`.
 */
function installedVersions(repo, pinned) {
  const listing = miseListing(repo);
  return Object.fromEntries(
    Object.keys(pinned).map((name) => {
      const entries = Array.isArray(listing[name]) ? listing[name] : [];
      const entry = entries.find((candidate) => candidate.active) ?? entries.find((candidate) => candidate.installed);
      return [name, entry?.version ?? null];
    }),
  );
}

function miseListing(repo) {
  const result = spawnSync(miseBinary(), ['ls', '--current', '--json'], { cwd: repo, encoding: 'utf8' });
  if (result.status !== 0 || result.stdout === '') return {};
  try {
    return JSON.parse(result.stdout);
  } catch {
    return {};
  }
}

/**
 * mise installed the tools, but a task runs with the toolchain on PATH and mise off it — under
 * `mise run`, neither `mise` nor `$MISE_BIN` is there to call. The binary that started the run
 * is still findable: on PATH for a normal install, at `$MISE_INSTALLS_DIR/bin` for the install
 * layout this repo's machine uses. The bare name is the last resort, so a machine that can
 * resolve mise some way we did not think of still works.
 */
function miseBinary() {
  const fromInstallsDir = process.env.MISE_INSTALLS_DIR
    ? join(process.env.MISE_INSTALLS_DIR, 'bin', 'mise')
    : null;
  const candidates = [onPath('mise'), process.env.MISE_BIN, fromInstallsDir].filter(
    (candidate) => candidate && existsSync(candidate),
  );
  return candidates[0] ?? 'mise';
}

/** The first hit for `name` on PATH, or `null`. */
function onPath(name) {
  const result = spawnSync('which', [name], { encoding: 'utf8' });
  const hit = result.status === 0 ? result.stdout.trim() : '';
  return hit === '' ? null : hit;
}

function mtimeOrNull(path) {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/** `22` matches `22.23.5`: mise's minor pin wildcards only the segments it leaves out. */
function satisfiesPin(installed, pin) {
  return installed === pin || installed.startsWith(`${pin}.`);
}

/** Compare `v22.12.0` against a floor like `>=22.18.0`, segment by segment, numerically. */
function belowFloor(nodeVersion, enginesNode) {
  const node = segments(nodeVersion);
  const floor = segments(enginesNode ?? '');
  if (node === null || floor === null) return false;
  for (let i = 0; i < Math.max(node.length, floor.length); i += 1) {
    const have = node[i] ?? 0;
    const need = floor[i] ?? 0;
    if (have !== need) return have < need;
  }
  return false;
}

function segments(version) {
  const match = /(\d+(?:\.\d+)*)/.exec(version);
  return match === null ? null : match[1].split('.').map(Number);
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2));
}
