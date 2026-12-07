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
// "Could not ask" is never rendered as "there is nothing there". A mise that cannot be queried,
// or a `mise.toml` that cannot be read, means the toolchain is *unknown* — and an unknown
// toolchain printed as three confident `is not installed — run: mise install` lines would name a
// fix that cannot work for the reader's actual problem. Those inputs are gathered here, where
// its own line can say so; `diagnose` only ever sees facts somebody established.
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
  // Guarded by `lockfilePresent`: without the lock, `mise run setup` is a command that cannot
  // work yet, so a tree finding beside it would name a fix the same report has just ruled out.
  // The lockfile line above is the only actionable one in that state.
  if (facts.lockfilePresent) {
    if (facts.nodeModulesMtime === null) {
      fatal.push('node_modules is missing — run: mise run setup');
    } else if (facts.nodeModulesMtime < facts.lockMtime) {
      fatal.push('node_modules is older than package-lock.json — run: mise run setup');
    }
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

/**
 * The installed version of each pinned tool, from `mise ls --current --json`: one array of
 * entries per tool, each carrying `version` and `active`/`installed`. The active entry is what
 * mise put on PATH, so it wins over a stale installed one; the same listing answers for every
 * global tool on the machine, and only the pinned names are this repo's business. An entry that
 * is listed but not installed — or no entry at all — reads as `null`, which `diagnose` reports.
 */
export function pickInstalled(listing, pinned) {
  return Object.fromEntries(
    Object.keys(pinned).map((name) => {
      const entries = Array.isArray(listing[name]) ? listing[name] : [];
      const entry = entries.find((candidate) => candidate.active) ?? entries.find((candidate) => candidate.installed);
      return [name, entry?.version ?? null];
    }),
  );
}

/** Gather the facts from this checkout, print the lines, and set the exit code. */
export function main(argv, io = console) {
  // argv is accepted so the entry point keeps the usual (argv, io) shape; there is no flag yet.
  const { facts, problems } = gatherFacts(REPO);
  const { fatal, advisory } = diagnose(facts);
  for (const line of [...problems, ...fatal, ...advisory]) io.log(line);
  if (problems.length > 0 || fatal.length > 0) process.exitCode = 1;
  return { fatal: [...problems, ...fatal], advisory };
}

/**
 * The facts `diagnose` judges, plus `problems`: the lines for inputs that could not be read at
 * all. Those come first, because nothing below them can be trusted until they are fixed.
 */
function gatherFacts(repo) {
  const problems = [];

  const { pinned, problem: pinsProblem } = readPins(repo);
  if (pinsProblem !== null) problems.push(pinsProblem);

  const { listing, problem: listingProblem } = miseListing(repo);
  if (listingProblem !== null) {
    problems.push(`mise could not be queried (${listingProblem}) — fix mise before trusting this report`);
  }

  const lockPath = join(repo, 'package-lock.json');
  const lockfilePresent = existsSync(lockPath);
  return {
    problems,
    facts: {
      // A listing we could not read is not an empty install list — it is a toolchain that
      // cannot be judged at all. Both halves of the comparison are withheld so `diagnose` says
      // nothing about the tools and the problem line above says why, once; handing it `{}`
      // for the installs would print three confident `is not installed — run: mise install`
      // lines, pointing at a fix that cannot work for a reader whose real problem is mise.
      pinned: listing === null ? {} : pinned,
      installed: listing === null ? {} : pickInstalled(listing, pinned),
      lockfilePresent,
      nodeModulesMtime: mtimeOrNull(join(repo, 'node_modules')),
      lockMtime: lockfilePresent ? mtimeOrNull(lockPath) : null,
      // `process.version` is `v` + `process.versions.node`: the same number, in the form the
      // engines floor and the message both spell it, so the line reads `node v22.12.0 …`.
      nodeVersion: process.version,
      enginesNode: declaredEngine(repo),
      hasBd: onPath('bd') !== null,
      hasPi: onPath('pi') !== null,
    },
  };
}

/** The `[tools]` pins, or a line saying why there are none to read. */
function readPins(repo) {
  const path = join(repo, 'mise.toml');
  if (!existsSync(path)) {
    return { pinned: {}, problem: 'mise.toml is missing — restore it from the repo; no tool is pinned without it' };
  }
  try {
    return { pinned: toolPins(readFileSync(path, 'utf8')), problem: null };
  } catch {
    return { pinned: {}, problem: 'mise.toml cannot be read — restore it from the repo; no tool is pinned without it' };
  }
}

/** The `engines.node` floor, or `null`: a manifest nobody can parse is not a node-floor finding. */
function declaredEngine(repo) {
  try {
    return JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).engines?.node ?? null;
  } catch {
    return null;
  }
}

/**
 * `{ listing, problem }` — mise's answer, or one line saying why there is no answer. The three
 * ways that happens are kept apart from "queried, nothing installed", which is a real finding.
 */
function miseListing(repo) {
  const result = spawnSync(miseBinary(), ['ls', '--current', '--json'], { cwd: repo, encoding: 'utf8' });
  if (result.error !== undefined || result.status !== 0) {
    return { listing: null, problem: firstLine(result.stderr) ?? result.error?.message ?? `exit ${result.status}` };
  }
  try {
    return { listing: JSON.parse(result.stdout), problem: null };
  } catch {
    return { listing: null, problem: 'its output was not JSON' };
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

function firstLine(text) {
  const line = (text ?? '').trim().split('\n')[0].trim();
  return line === '' ? null : line;
}

/** `22` matches `22.23.5`: mise's minor pin wildcards only the segments it leaves out. */
function satisfiesPin(installed, pin) {
  return installed === pin || installed.startsWith(`${pin}.`);
}

/**
 * Compare `v22.12.0` against a floor like `>=22.18.0`, segment by segment, numerically. This is
 * a `>=` floor and nothing else: `engines.node` carries `>=` in this repo, and any other
 * operator — a strict `>`, a caret, a tilde — is read as `>=` rather than quietly half-honoured.
 */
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
