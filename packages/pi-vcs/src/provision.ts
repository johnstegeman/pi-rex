/**
 * Provisioning: install a fresh workspace copy's dependencies from the lockfiles it holds.
 *
 * This module is not VCS work — it never runs git or jj. It walks the copy and runs the matching
 * install for every directory that has a lockfile, so a workspace an agent is handed is ready to
 * build and test without a setup step the caller has to know about.
 *
 * The configuration is the lockfile, and nothing else: no config file, no environment variable,
 * no task runner. Two consequences are deliberate.
 *   - A directory with a `package.json` and no lockfile is provisioned with *nothing* and appears
 *     nowhere in the answer. There is no install to run that would reproduce the dependency set
 *     the repo committed — `npm install` would invent a fresh resolution and rewrite the very
 *     tree the copy was made of. "Created, and provisioned with nothing" is the honest report.
 *   - One lockfile wins per directory, in the fixed order below (npm, pnpm, yarn, bun, uv). A
 *     directory holding two JS lockfiles has already agreed on one package manager somewhere, and
 *     the first match is the same answer every run; running both would install the tree twice and
 *     leave whichever finished last.
 *     `uv.lock` is the exception to "both": a Python project has no `package.json`, so `uv sync`
 *     needs only its own lockfile.
 *
 * The walk skips `node_modules`, `.git`, `.jj`, `.venv`, `dist`, `build` and `target`: every one of
 * them can hold a manifest that must not be installed — a dependency's own package, VCS internals,
 * a virtualenv baked into an image, or build output. It runs depth-first and reports sorted by
 * relative path, so the same copy provisions identically twice and the answer is readable.
 * Symlinks are neither followed nor read as lockfiles, so a link can neither loop the walk nor
 * install a dependency's tree through it.
 *
 * Installs are sequential and stop at the first failure: a copy whose second package failed to
 * install is not a workspace anyone should be handed, and the error names the command, the
 * directory in the copy (and its absolute path) and the install's own *first* line — never the
 * usage dump that follows it, which is what made this failure twenty-five lines long.
 *
 * Three things a caller may narrow, because the whole-tree walk is the wrong size for two of the
 * three callers this has:
 *   - **`packageDir`** installs the workspace root and that one package, not every nested one. A
 *     copy made for a known gate needs the package that gate runs in; in a five-package repository
 *     the walk is five sequential cold installs, and four of them are for packages nothing will
 *     run. The directory must be inside the copy — a path outside it is a refusal, not a walk of
 *     somebody else's tree.
 *   - **`budgetMs`** is one deadline for the whole run, and each install is given what is left of
 *     it (never more than the per-install bound). Without a budget every install gets the full
 *     15 minutes, which is the behaviour this has always had.
 *   - **`cancelled`** is asked between installs, so an aborted session stops at an install
 *     boundary instead of finishing a walk nobody is waiting for. A cancelled run throws: a partial
 *     install list returned as a result would read as a provisioned copy.
 */
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";
import { VcsError } from "./errors.ts";
import { TIMEOUT_EXIT, type Exec, type ExecResult } from "./exec.ts";

interface Lockfile {
  /** The file whose presence selects this install. */
  file: string;
  /** The command, as it reaches the process — no shell, so each element is one argument. */
  argv: string[];
  /** Whether this lockfile only means something next to a `package.json`. */
  needsManifest: boolean;
}

/**
 * The lockfile → command table, in precedence order (first match wins). Frozen/locked installs
 * only: provisioning reproduces the committed resolution, it never updates a lockfile.
 */
const LOCKFILES: readonly Lockfile[] = [
  { file: "package-lock.json", argv: ["npm", "ci"], needsManifest: true },
  { file: "pnpm-lock.yaml", argv: ["pnpm", "install", "--frozen-lockfile"], needsManifest: true },
  { file: "yarn.lock", argv: ["yarn", "install", "--immutable"], needsManifest: true },
  { file: "bun.lock", argv: ["bun", "install", "--frozen-lockfile"], needsManifest: true },
  { file: "bun.lockb", argv: ["bun", "install", "--frozen-lockfile"], needsManifest: true },
  { file: "uv.lock", argv: ["uv", "sync"], needsManifest: false },
];

/** Directories the walk never enters. See the header for why each one is here. */
const SKIPPED = new Set(["node_modules", ".git", ".jj", ".venv", "dist", "build", "target"]);

const MANIFEST = "package.json";

/**
 * How long one install may take — 15 minutes.
 *
 * Provisioning runs inside workspace creation, i.e. while a subagent's pool slot is held, so an
 * install that stalls (a registry that never answers, an `npm ci` prompting for something it cannot
 * ask for) would otherwise hold the slot for the rest of the session with no timeout at all. The
 * bound is generous on purpose — a large monorepo's cold `npm ci` takes minutes — and it is one
 * number for every installer rather than a per-command table: the failure mode is a hang, not a
 * slow install, and 15 minutes is far past any of them. A run that hits it comes back as
 * `TIMEOUT_EXIT` (124), which the existing failure path already reports as "exited 124".
 */
const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;

/**
 * How a caller narrows the run: which package, how long, and whether to keep going.
 *
 * All three are optional, and the whole-tree walk with a fresh per-install bound is what happens
 * when none is given — that is what the isolation skill's copy wants (a human will run whatever
 * gate they like in it).
 */
export interface ProvisionOptions {
  /**
   * The package whose gate will run in this copy, inside `dir`: the workspace root and this
   * directory are installed, and nothing else is walked.
   */
  packageDir?: string;
  /** One deadline for the whole run; each install gets what is left of it. */
  budgetMs?: number;
  /** Asked between installs: `true` stops the run before the next one starts. */
  cancelled?: () => boolean;
}

/** One directory to install in, and how it is named in the answer. */
interface Install {
  dir: string;
  relative: string;
  argv: string[];
}

/**
 * Provision `dir` from the lockfiles it holds, in a fresh copy.
 *
 * Returns one line per install that ran — `"npm ci in packages/pi-beads"` — sorted by relative
 * path; the copy's own root is `"."`. An empty answer means the copy holds no lockfile, which is
 * a complete answer rather than a failure. A non-zero exit throws instead of returning a partial
 * list, so a caller never mistakes a half-installed copy for a provisioned one.
 */
export async function provisionWorkspace(
  exec: Exec,
  dir: string,
  opts: ProvisionOptions = {},
): Promise<string[]> {
  const root = resolve(dir);
  const deadline = opts.budgetMs === undefined ? undefined : Date.now() + opts.budgetMs;
  const installed: string[] = [];
  for (const install of plan(root, opts.packageDir)) {
    if (opts.cancelled?.() === true) {
      throw new VcsError(
        `provisioning ${root} was cancelled between installs: ` +
          `${installed.length === 0 ? "no install had run" : `it stopped after ${installed.join(", ")}`}, ` +
          "so the copy is not provisioned — nothing else was installed",
        "workspace.new",
      );
    }
    const label = install.argv.slice(0, 2).join(" ");
    const result = await exec(install.argv[0], install.argv.slice(1), {
      cwd: install.dir,
      timeoutMs: timeoutFor(deadline),
    });
    if (result.code !== 0) {
      // Both paths, on purpose: the relative one matches the answer's own vocabulary ("npm ci in
      // pkg"), and the absolute one is where the half-installed tree actually is.
      throw new VcsError(
        `${label} in ${install.relative} failed (${install.dir}): ${detail(result)}`,
        "workspace.new",
      );
    }
    installed.push(`${label} in ${install.relative}`);
  }
  return installed;
}

/**
 * What each install is allowed: the per-install bound, or what is left of the run's budget when that
 * is shorter. A budget already spent leaves 1 ms rather than 0 — a zero or negative timeout is not
 * "no time", it is a command killed before it starts, and the failure it reports would blame the
 * installer rather than the budget.
 */
function timeoutFor(deadline: number | undefined): number {
  if (deadline === undefined) return INSTALL_TIMEOUT_MS;
  return Math.max(1, Math.min(INSTALL_TIMEOUT_MS, deadline - Date.now()));
}

/**
 * Every directory in `root` that has an install to run, sorted by relative path — or, with
 * `packageDir`, just the root and that one directory.
 */
function plan(root: string, packageDir?: string): Install[] {
  if (packageDir !== undefined) return scopedPlan(root, packageDir);
  const installs: Install[] = [];
  collect(root, root, installs);
  // The walk is already depth-first in sorted name order, but a name order and a full path order
  // are not the same list ("a/deep" belongs after "a", before "b"). Sorting the finished list is
  // what makes the reported order a property of the tree rather than of the traversal.
  installs.sort((a, b) => (a.relative < b.relative ? -1 : a.relative > b.relative ? 1 : 0));
  return installs;
}

/**
 * The directories a package-scoped copy installs: its root, and the package the caller named — or
 * the root alone when the root is a workspace.
 *
 * Named rather than walked, so the answer says which and a misspelt directory is a refusal that
 * lists what the copy holds. `packageDir` is resolved against the copy, and a path that resolves
 * outside it is refused: provisioning somebody else's tree from a copy's settings would install
 * dependencies into a checkout this run was never given. A directory that is *not there* is refused
 * for the same reason, and before the workspace answer below: "the root's lock covers the member"
 * is true of a member that exists, and a typo'd one would otherwise come back as a silent success
 * the caller then runs its gate somewhere that is not there.
 *
 * A root that holds a lockfile and declares `workspaces` is the whole answer: its frozen install
 * builds the member's dependencies too, and the member has no lockfile of its own to run — which is
 * why a member with none is not the refusal it is in a copy without a workspace at the root. A
 * member that *does* own a lockfile still installs it under the unscoped walk, which is what that
 * walk promises; a scoped provision returns root-only. Both are deliberate, and a member with its
 * own lockfile is illegal in this repo, where the invariant pins one root lockfile.
 */
function scopedPlan(root: string, packageDir: string): Install[] {
  const dir = resolve(root, packageDir);
  const within = relative(root, dir);
  if (within === "") return onlyInstall(root, root);
  if (within.startsWith("..") || isAbsolute(within)) {
    throw new VcsError(
      `refusing to provision ${dir}: it is not inside the copy at ${root}. A scoped provision ` +
        "installs the copy's root and one package inside it; nothing was installed",
      "workspace.new",
    );
  }
  // A directory that is not there has nothing to install *as a member* either, and the workspace
  // answer below would claim otherwise: it reports the root's install for a member that does not
  // exist, and the caller then runs its gate in a directory that is not there.
  if (!existsSync(join(dir, MANIFEST))) {
    throw new VcsError(
      `there is no ${MANIFEST} in ${within} (${dir}), so a copy scoped to it would be provisioned ` +
        "with nothing it was asked for; nothing was installed",
      "workspace.new",
    );
  }
  const installs = onlyInstall(root, root);
  // A workspace member is installed by the root's lockfile, not by one of its own: there is nothing
  // to run in the member, and the root's `npm ci` already built its dependencies.
  if (declaresWorkspaces(root) && installs.length > 0) return installs;
  const nested = onlyInstall(root, dir);
  if (nested.length === 0) {
    throw new VcsError(
      `there is no lockfile to install in ${within} (${dir}), so a copy scoped to it would be ` +
        "provisioned with nothing; nothing was installed",
      "workspace.new",
    );
  }
  return [...installs, ...nested];
}

/** Whether this directory's manifest declares `workspaces` — the root of a monorepo's tree. */
function declaresWorkspaces(dir: string): boolean {
  try {
    const manifest = JSON.parse(readFileSync(join(dir, MANIFEST), "utf8"));
    return manifest?.workspaces !== undefined && manifest.workspaces !== null;
  } catch {
    // An unreadable or unparseable root manifest is not a workspace claim: the member install below
    // answers with its own refusal, which names the directory the caller asked for.
    return false;
  }
}

/** The install for one directory, if it has one — by the same lockfile table the walk uses. */
function onlyInstall(root: string, dir: string): Install[] {
  const files = new Set(
    readdirSync(dir, { withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => entry.name),
  );
  const argv = installFor(files);
  return argv === undefined ? [] : [{ dir, relative: relative(root, dir) || ".", argv }];
}

function collect(dir: string, root: string, into: Install[]): void {
  const files = new Set<string>();
  const subdirectories: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (!SKIPPED.has(entry.name)) subdirectories.push(entry.name);
    } else if (entry.isFile()) {
      files.add(entry.name);
    }
  }

  const argv = installFor(files);
  if (argv !== undefined) into.push({ dir, relative: relative(root, dir) || ".", argv });

  // `readdir` order is filesystem order — APFS, ext4 and a copied tree disagree — so sorting here
  // is what keeps the walk itself reproducible.
  subdirectories.sort();
  for (const name of subdirectories) collect(join(dir, name), root, into);
}

/** The command this directory's lockfiles select, if any. First match wins; see the header. */
function installFor(files: Set<string>): string[] | undefined {
  for (const lockfile of LOCKFILES) {
    if (!files.has(lockfile.file)) continue;
    if (lockfile.needsManifest && !files.has(MANIFEST)) continue;
    return lockfile.argv;
  }
  return undefined;
}

/**
 * What the install said, for the error — **one line** of it.
 *
 * An `npm ci` failure prints roughly twenty-five lines of usage text after the one line that says
 * what went wrong, and this message is the tool result a model reads: the reason has to survive, the
 * usage dump does not. The first non-empty line is where every installer puts the reason. How much
 * was dropped is stated, so a caller knows there is more to go and look at in the copy.
 *
 * A failure with no stderr — a spawn failure keeps its errno in the message, but an install killed by
 * a signal can leave none — still has to explain itself, so the exit code is the fallback rather than
 * an empty tail. A timeout is the one code that has to be spelled out even when stderr is present: an
 * install killed at the bound can leave a progress line, and then the stderr alone reads as an
 * ordinary install failure — hiding the only signal a caller needs (raise the bound, or the install
 * is hanging rather than slow). So the code is appended there.
 */
function detail(result: ExecResult): string {
  const lines = result.stderr
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
  const [first] = lines;
  const more = lines.length > 1 ? ` (+${lines.length - 1} more line${lines.length === 2 ? "" : "s"})` : "";
  if (result.code === TIMEOUT_EXIT) {
    return `${first === undefined ? "no output" : first}${more} (exited ${result.code})`;
  }
  return first === undefined ? `exited ${result.code} with no output` : `${first}${more}`;
}
