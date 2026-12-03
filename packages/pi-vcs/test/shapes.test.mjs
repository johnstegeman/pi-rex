// The directory shapes, end to end: every recipe in `fixtures/vcs-shapes.json` is built with real
// git and jj in a temporary directory, and `status` is asked about the probed directory.
//
// This is the one place the fakes stop and a real binary answers. Every unit test in this package
// feeds a table of command output to `status`; only this file proves the commands those tables
// imitate are the commands git and jj actually run, in the shapes developers actually have.
//
// The artifact is a *contract with another repository* (rex-config fetches it at a pinned commit
// with a sha256 check), so two things are deliberately asserted here besides the shapes:
//   - the file declares exactly the six shapes, and names them with the expectations each one
//     carries — a shape silently dropped from the artifact would become a shape no consumer checks;
//   - nothing machine-specific is in it: `expect` paths are relative to the probe directory, and
//     no absolute path appears anywhere in the file.
//
// A machine without jj skips the jj shapes and says so out loud; the git shapes never skip. A jj
// that is present but older than the 0.47 floor is a failure with the remedy, not a skip: the
// recipes rely on `jj git colocation enable` and `workspace add --colocate`.
//
// The container rules `CONTRACT.md` calls normative are this file's build step: one temporary
// parent per shape, the shape's `buildDir` created inside it, and never a parent shared between
// shapes — the two sibling recipes write `../feat`, which in a shared parent is the same directory
// twice.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_BUILD_DIR,
  EXPECT_FIELDS,
  SHAPE_FIELDS,
  land,
  nodeExec,
  status,
} from "../src/index.ts";

const here = dirname(fileURLToPath(import.meta.url));
const artifactPath = join(here, "..", "fixtures", "vcs-shapes.json");
const artifactText = readFileSync(artifactPath, "utf8");
/** @type {{ version: number, shapes: import("../src/shapes.ts").ShapeRecipe[] }} */
const artifact = JSON.parse(artifactText);

/**
 * The shape names the contract promises. A consumer pins these names, so they are asserted, not
 * assumed — the *fields* are `shapes.ts`'s exported lists, not a copy beside them: the interfaces are
 * erased at runtime, so a hand-copy here is the one thing that would silently drift from the type.
 */
const REQUIRED_SHAPES = [
  "plain-git",
  "linked-git-worktree",
  "git-with-untracked",
  "git-wrapper-main",
  "git-bare-with-siblings",
  "jj-colocated",
  "jj-workspace",
  "jj-non-colocated",
];

/** The jj floor the recipes rely on (`jj git colocation enable`, `workspace add --colocate`). */
const JJ_FLOOR = { major: 0, minor: 47 };

/**
 * `mkdtempSync` on the *resolved* temp directory: on macOS `/var/folders/...` is a symlink through
 * `/private`, and git and jj both report the physical path. Building under the unresolved spelling
 * would make every `root` comparison fail on a path that differs only in a prefix.
 */
const TMP = realpathSync(tmpdir());

const jj = await probeJj();

async function probeJj() {
  const result = await nodeExec("jj", ["--version"], { cwd: TMP });
  if (result.code !== 0) return { available: false };
  const match = /^jj (\d+)\.(\d+)/.exec(result.stdout.trim());
  // An unparsable version is not evidence of an old jj: the recipes are then the thing that speaks,
  // and they fail loudly if the binary is too old to run them.
  return match === null
    ? { available: true, version: undefined }
    : { available: true, version: `${match[1]}.${match[2]}`, major: Number(match[1]), minor: Number(match[2]) };
}

/**
 * The directories one recipe creates beside its build directory — the `../x` paths it *authors*.
 *
 * `probe` and the build argv, never `expect`: an expectation is allowed to name the build directory
 * (`linked-git-worktree`'s base *is* `../main`, the main checkout), while a path the recipe itself
 * creates cannot be the directory the recipe is already building in — `git worktree add ../feat` from
 * a shape built in `feat` would find its own tree there. Only one segment is read: the container rule
 * says a recipe that writes outside its build directory writes to a sibling of it.
 */
function siblingsOf(shape) {
  const names = new Set();
  for (const path of [shape.probe, ...shape.build.flat()]) {
    if (typeof path !== "string") continue;
    const match = /^(?:\.\.\/)+([^/]+)$/.exec(path);
    if (match !== null) names.add(match[1]);
  }
  return [...names];
}

/** Run one recipe's commands, in order, in `dir`. A failure names the shape and the command. */
async function build(shape, dir) {
  for (const argv of shape.build) {
    const result = await nodeExec(argv[0], argv.slice(1), { cwd: dir });
    if (result.code !== 0) {
      const stderr = result.stderr.trim();
      throw new Error(
        `shape ${shape.name}: \`${argv.join(" ")}\` exited ${result.code} in ${dir}` +
          (stderr === "" ? "" : `\n${stderr}`),
      );
    }
  }
  for (const [name, contents] of Object.entries(shape.files ?? {})) {
    writeFileSync(join(dir, name), contents);
  }
}

test("the artifact declares the eight shapes with relative, machine-neutral expectations", () => {
  // Version 2 adds the two shapes a consumer could not build from version 1 — the `<root>/main`
  // wrapper and this repository's own bare-repository-with-siblings layout. The *format* did not
  // change, so a version-1 consumer parses this file; what it must not do is claim to have verified
  // shapes it cannot build.
  assert.equal(artifact.version, 2, "vcs-shapes.json is version 2");
  assert.deepEqual(
    artifact.shapes.map((shape) => shape.name).sort(),
    [...REQUIRED_SHAPES].sort(),
    "the contract's six shapes, and only those",
  );
  for (const shape of artifact.shapes) {
    assert.ok(Array.isArray(shape.build) && shape.build.length > 0, `${shape.name}: build must be argv lists`);
    for (const argv of shape.build) {
      assert.ok(
        Array.isArray(argv) && argv.length > 0 && argv.every((arg) => typeof arg === "string"),
        `${shape.name}: every build entry is an argv array of strings`,
      );
    }
    assert.ok(["git", "jj"].includes(shape.expect?.vcs), `${shape.name}: expect.vcs is git or jj`);
    for (const key of Object.keys(shape.expect ?? {})) {
      // Inside `expect` as well as at the top level: a key a second implementation does not know is
      // an expectation nothing checks, which reads as coverage.
      assert.ok(EXPECT_FIELDS.includes(key), `${shape.name}: expect.${key} is not a ShapeExpectation field`);
    }
    for (const key of ["root", "base"]) {
      const value = shape.expect?.[key];
      assert.equal(typeof value, "string", `${shape.name}: expect.${key} is a path`);
      assert.equal(isAbsolute(value), false, `${shape.name}: expect.${key} is relative to the probe`);
    }
    assert.equal(isAbsolute(shape.probe), false, `${shape.name}: probe is relative to the build dir`);
    for (const key of Object.keys(shape)) {
      assert.ok(SHAPE_FIELDS.includes(key), `${shape.name}: ${key} is not a ShapeRecipe field`);
    }
    if (shape.buildDir !== undefined) {
      assert.equal(typeof shape.buildDir, "string", `${shape.name}: buildDir is a directory name`);
      assert.equal(isAbsolute(shape.buildDir), false, `${shape.name}: buildDir is relative`);
      assert.doesNotMatch(shape.buildDir, /\//, `${shape.name}: buildDir is one directory name`);
      // `.` and `..` name the temporary parent and its parent: building there puts the shape's tree
      // where every other shape's parent is, and the recipe would collide with itself.
      assert.ok(![".", ".."].includes(shape.buildDir), `${shape.name}: buildDir is a new directory`);
      // And it may not be a directory the recipe itself creates beside it — `../feat` for a shape
      // built in `feat` is the same path twice, and the second command finds the first one's tree.
      for (const sibling of siblingsOf(shape)) {
        assert.notEqual(sibling, shape.buildDir, `${shape.name}: buildDir collides with ../${sibling}`);
      }
    }
    if (shape.expect.base !== ".") {
      // A base outside the build directory is a sibling of it, so the shape must name the directory
      // it is built in: the resolution is otherwise a convention a consumer has to guess.
      assert.equal(
        typeof shape.buildDir,
        "string",
        `${shape.name}: expect.base is outside the build directory, so the shape must declare buildDir`,
      );
    }
  }
  // The purpose of that rule, asserted on the file itself: a consumer in another repository has to
  // be able to read this text and get the same shapes, so no path from this machine may leak in.
  assert.doesNotMatch(
    artifactText,
    /["\s]\/(?:Users|home|private|tmp|var|opt)\//,
    "vcs-shapes.json must hold no absolute path — expect paths are relative to the probe directory",
  );
});

for (const shape of artifact.shapes) {
  test(`shape: ${shape.name}`, async (t) => {
    if (shape.expect.vcs === "jj") {
      if (!jj.available) {
        // Visible, not quiet: a silently skipped shape is a contract nobody checks.
        console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj shapes");
        t.skip("jj not installed");
        return;
      }
      assert.ok(
        jj.version === undefined ||
          jj.major > JJ_FLOOR.major ||
          (jj.major === JJ_FLOOR.major && jj.minor >= JJ_FLOOR.minor),
        `jj ${jj.version} is older than the ${JJ_FLOOR.major}.${JJ_FLOOR.minor} floor this package ` +
          "requires — upgrade jj; the jj shapes are not skipped, because an older jj is a state " +
          "this module refuses rather than degrades into",
      );
    }

    const tmp = mkdtempSync(join(TMP, `pi-vcs-${shape.name}-`));
    t.after(() => rmSync(tmp, { recursive: true, force: true }));
    const buildRoot = join(tmp, shape.buildDir ?? DEFAULT_BUILD_DIR);
    mkdirSync(buildRoot);
    await build(shape, buildRoot);

    const probe = resolve(buildRoot, shape.probe);
    const actual = await status(nodeExec, probe);

    assert.equal(actual.vcs, shape.expect.vcs, `${shape.name}: vcs`);
    assert.equal(actual.root, resolve(probe, shape.expect.root), `${shape.name}: root`);
    assert.equal(actual.base, resolve(probe, shape.expect.base), `${shape.name}: base`);
    // Pinned on every shape, not only on the dirty one: a clean recipe that reports dirty would
    // break the teardown refusal this field exists for, and nothing else here would notice.
    assert.equal(actual.dirty, shape.expectDirty ?? false, `${shape.name}: dirty`);
    // Pinned on every shape, the way `dirty` is: a clean recipe that converts something — or that
    // starts converting a repository nobody asked it to touch — would otherwise pass every assertion
    // here while telling a later consumer about a mutation it never declared. A shape that expects a
    // notice says how many; every other shape expects none.
    assert.equal(
      actual.notices.length,
      shape.expectNotices ?? 0,
      `${shape.name}: expected ${shape.expectNotices ?? 0} notice(s), got ${JSON.stringify(actual.notices)}`,
    );
    if (shape.expectGitVisible === true) {
      // After detection has done whatever conversion the shape needs, git must resolve the same
      // root — every later git read in a jj checkout is stood on this.
      const seen = await nodeExec("git", ["--no-optional-locks", "rev-parse", "--show-toplevel"], { cwd: probe });
      assert.equal(seen.code, 0, `${shape.name}: git must see the repo afterwards — ${seen.stderr.trim()}`);
      assert.equal(seen.stdout.trim(), resolve(probe, shape.expect.root), `${shape.name}: git's root afterwards`);
    }
  });
}

// ---------------------------------------------------------------------------------------------
// The fold, on real binaries
// ---------------------------------------------------------------------------------------------
//
// `land merge` is the one verb whose two shapes only a real VCS can tell apart, and one of them
// fails in a way no command table can imitate: a jj rebase that rewrites a copy's tip from the
// *wrong* workspace leaves that copy's working copy **stale**, so every later command in the copy —
// including the teardown's own reads — exits 1 with "The working copy is stale (not updated since
// operation …)". A double answers whatever it is told to, so the fold is exercised here instead:
// two sibling copies, one commit each, folded in turn, and both copies asked for their status
// afterwards.
//
// The git case uses this repo's own shape on purpose — a bare wrapper with `main` as a sibling
// worktree — because that is the shape where `status.base` is a directory a merge cannot run in.

/** One command that must succeed, or a failure that names what was running. */
async function must(cwd, argv, what) {
  const result = await nodeExec(argv[0], argv.slice(1), { cwd });
  assert.equal(
    result.code,
    0,
    `${what}: \`${argv.join(" ")}\` exited ${result.code} in ${cwd}\n${result.stderr.trim()}`,
  );
  return result.stdout;
}

const GIT_IDENTITY = ["-c", "user.name=scratch", "-c", "user.email=scratch@example.invalid"];

/**
 * A committer identity **in the fixture repository itself**, for commits the *product* makes.
 *
 * `GIT_IDENTITY` covers the commits these tests write with `git -c …`; it does not cover the ones
 * `land` makes — `git merge` builds its own argv inside the module, so a fold's merge commit needs an
 * identity the repository already carries. A runner with no global `user.name` fails there with
 * "Committer identity unknown" (measured with a clean `GIT_CONFIG_GLOBAL`), and a test that leans on
 * the developer's `~/.gitconfig` is not hermetic. Set it per repository, as the pi-subagents
 * isolation tests do.
 */
async function setFixtureIdentity(dir) {
  await must(dir, ["git", "config", "user.name", "pi-vcs test"], `identity in ${dir}`);
  await must(dir, ["git", "config", "user.email", "pi-vcs@example.invalid"], `email in ${dir}`);
}

/** One worktree of `repo` on its own branch, holding one commit that adds `file`. */
async function gitCopyOf(t, root, name, branch, file) {
  const dir = join(root, name);
  await must(root, ["git", "worktree", "add", "-q", "--detach", dir, "main"], `worktree ${name}`);
  await must(dir, ["git", "checkout", "-q", "-b", branch], `branch ${branch}`);
  writeFileSync(join(dir, file), `${branch}\n`);
  await must(dir, ["git", "add", "-A"], `add in ${name}`);
  await must(dir, ["git", ...GIT_IDENTITY, "commit", "-qm", branch], `commit in ${name}`);
  return dir;
}

test("land folds two sibling copies into a bare-wrapper base checkout, and both copies stay readable", async (t) => {
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-git-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const repo = join(tmp, "wrapper.git");
  await must(tmp, ["git", "init", "-q", "--bare", "-b", "main", repo], "bare wrapper");
  await setFixtureIdentity(repo);
  const base = join(tmp, "main");
  // A fresh bare repository has no commit yet, so the worktree is added empty (git infers an
  // orphan branch), the first commit is made there, and only then does it get the name `main`.
  await must(repo, ["git", "worktree", "add", "-q", base], "main worktree");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["git", "add", "-A"], "add in main");
  await must(base, ["git", ...GIT_IDENTITY, "commit", "-qm", "one"], "first commit");
  await must(base, ["git", "branch", "-M", "main"], "name the base branch");

  const copies = [
    await gitCopyOf(t, repo, "w1", "item-a", "b.txt"),
    await gitCopyOf(t, repo, "w2", "item-b", "c.txt"),
  ];

  // `status.base` is the bare wrapper — a directory `git merge` refuses ("this operation must be
  // run in a work tree"), so the fold follows `main` to the worktree that has it checked out.
  for (const [index, copy] of copies.entries()) {
    const before = await status(nodeExec, copy);
    assert.equal(before.base, repo, "the bare wrapper is the base directory");
    const summary = await land(nodeExec, { where: copy, outcome: "merge", ref: `item-${"ab"[index]}`, confirm: true });
    assert.match(summary, /merged item-[ab] into the base checkout/, summary);
  }

  // Both files are in the merged result: the fold accumulated instead of replacing.
  const tracked = await must(base, ["git", "ls-tree", "--name-only", "HEAD"], "merged tree");
  assert.deepEqual(tracked.split("\n").filter((line) => line !== "").sort(), ["a.txt", "b.txt", "c.txt"]);

  // The copies are still whole checkouts after the fold — a copy `status` cannot read is a copy
  // whose teardown cannot run.
  for (const copy of copies) {
    const after = await status(nodeExec, copy);
    assert.equal(after.vcs, "git");
    assert.equal(after.root, copy);
    assert.equal(after.dirty, false);
  }
});

test("land refuses the no-op fold in a plain clone, for every spelling, and leaves main untouched", async (t) => {
  // The premise of the id-based guard, on real git: `git merge --no-edit feat-x` while `feat-x` is
  // checked out prints "Already up to date" and exits **0**, so no exit code distinguishes a no-op
  // from a merge — and `feat-x`, `refs/heads/feat-x`, `origin/feat-x` and the commit id are four
  // spellings of the same tip. A double cannot lie here: it either refuses or it does not.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-plain-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const remote = join(tmp, "remote.git");
  await must(tmp, ["git", "init", "-q", "--bare", "-b", "main", remote], "bare remote");
  const seed = join(tmp, "seed");
  await must(tmp, ["git", "clone", "-q", remote, seed], "seed clone");
  writeFileSync(join(seed, "a.txt"), "one\n");
  await must(seed, ["git", "add", "-A"], "add in seed");
  await must(seed, ["git", ...GIT_IDENTITY, "commit", "-qm", "one"], "first commit");
  await must(seed, ["git", "branch", "-M", "main"], "name the base branch");
  await must(seed, ["git", "push", "-q", "origin", "main"], "push main");
  await must(seed, ["git", "checkout", "-q", "-b", "feat-x"], "branch in seed");
  writeFileSync(join(seed, "b.txt"), "two\n");
  await must(seed, ["git", "add", "-A"], "add the work");
  await must(seed, ["git", ...GIT_IDENTITY, "commit", "-qm", "two"], "work commit");
  await must(seed, ["git", "push", "-q", "origin", "feat-x"], "push the work");

  // A real clone checked out on `feat-x`: `origin/feat-x` exists and is this checkout's HEAD.
  const plain = join(tmp, "plain");
  await must(tmp, ["git", "clone", "-q", remote, plain], "clone");
  await setFixtureIdentity(plain);
  await must(plain, ["git", "checkout", "-q", "feat-x"], "checkout the work");
  const mainId = (await must(plain, ["git", "rev-parse", "main"], "main's id")).trim();
  const headId = (await must(plain, ["git", "rev-parse", "HEAD"], "HEAD's id")).trim();

  for (const spelling of ["feat-x", "refs/heads/feat-x", "origin/feat-x", headId]) {
    await assert.rejects(
      land(nodeExec, { where: plain, outcome: "merge", ref: spelling, confirm: true }),
      /Already up to date|nothing to land/i,
      `${spelling} names this checkout's own tip, so the fold must be refused`,
    );
    assert.equal(
      (await must(plain, ["git", "rev-parse", "main"], "main's id")).trim(),
      mainId,
      `${spelling}: main must not move`,
    );
    assert.equal(
      (await must(plain, ["git", "rev-parse", "--abbrev-ref", "HEAD"], "HEAD's branch")).trim(),
      "feat-x",
      `${spelling}: the checkout must still be on the work's branch`,
    );
    assert.equal((await must(plain, ["git", "status", "--porcelain"], "status")).trim(), "", `${spelling}: no partial state`);
  }

  // And the merge that *is* a merge still runs: the same clone on `main`, folding `feat-x`.
  await must(plain, ["git", "checkout", "-q", "main"], "checkout the base branch");
  const merged = await land(nodeExec, { where: plain, outcome: "merge", ref: "feat-x", confirm: true });
  assert.match(merged, /merged feat-x into the base checkout/);
  assert.notEqual(
    (await must(plain, ["git", "rev-parse", "main"], "main's id")).trim(),
    mainId,
    "the legitimate merge must advance the base branch",
  );
  assert.equal((await must(plain, ["git", "status", "--porcelain"], "status")).trim(), "");
});

test("land folds three sibling copies into a jj workspace's primary, and every item keeps its own name", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold");
    t.skip("jj not installed");
    return;
  }

  // Three items, because two cannot see the failure this pins: the fold advances the base's own
  // bookmark(s) onto the work it landed, and a fold that advanced *every* name on the base's head
  // would take item-a's ref along to item-b's commit and then to item-c's — the "`commit.ref` is
  // the name to fold" contract silently broken, while every file still lands and nothing is lost.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["jj", "commit", "-m", "one"], "first commit");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@-"], "main bookmark");

  const copies = [];
  /** Each item's own commit, as its own ref resolved to it before the fold: a fold may not move it. */
  const ownCommit = {};
  for (const [index, name] of ["w1", "w2", "w3"].entries()) {
    const dir = join(tmp, name);
    await must(base, ["jj", "workspace", "add", "--colocate", "--name", name, dir], `workspace ${name}`);
    writeFileSync(join(dir, `${"bcd"[index]}.txt`), `${name}\n`);
    await must(dir, ["jj", "commit", "-m", `item-${"abc"[index]}`], `commit in ${name}`);
    // The name `commit`'s bookmark option sets: at `@-`, the commit the work is in.
    await must(dir, ["jj", "bookmark", "set", `item-${"abc"[index]}`, "-r", "@-"], `bookmark in ${name}`);
    ownCommit[`item-${"abc"[index]}`] = await jjLine(base, `item-${"abc"[index]}`, "commit_id");
    copies.push(dir);
  }

  for (const [index, copy] of copies.entries()) {
    const item = `item-${"abc"[index]}`;
    // No `ref`: the fallback must find the bookmark the copy's commit carries, at `@-`.
    const summary = await land(nodeExec, { where: copy, outcome: "merge", confirm: true });
    assert.match(summary, /merged item-[abc] into the base checkout/, summary);
    // The fold commit is what the base now holds, and the item is one of its parents: the fold
    // accumulated instead of replacing.
    assert.equal((await must(base, ["jj", "log", "--no-graph", "-r", "@-", "-T",
      'description.first_line()'], "base head")).trim(), `fold ${item}`);
    // And `main` moved with the work, as git's checked-out branch does — a fold that left the
    // bookmark behind would make `jj new main` abandon the item the wave had just landed.
    assert.equal((await must(base, ["jj", "log", "--no-graph", "-r", "main", "-T", "commit_id"], "main's id")).trim(),
      (await must(base, ["jj", "log", "--no-graph", "-r", "@-", "-T", "commit_id"], "base head id")).trim(),
      `main must point at the folded tip after ${item}`);
    assert.equal((await must(base, ["git", "status", "--porcelain"], "base status")).trim(), "",
      "the base checkout must be clean after a fold");
    // Every item folded so far still names its **own** commit. This is the assertion that catches
    // a fold advancing the item refs along with the base's bookmark.
    for (const folded of Object.keys(ownCommit).slice(0, index + 1)) {
      assert.equal((await must(base, ["jj", "log", "--no-graph", "-r", folded, "-T", "commit_id"], `${folded}'s id`)).trim(),
        ownCommit[folded],
        `${folded} must still name its own commit after the fold of ${item}`);
    }
  }

  const shown = await must(base, ["ls", "-1"], "primary contents");
  assert.deepEqual(shown.split("\n").filter((line) => line !== "").sort(), ["a.txt", "b.txt", "c.txt", "d.txt"]);

  for (const copy of copies) {
    const after = await status(nodeExec, copy);
    assert.equal(after.vcs, "jj");
    assert.equal(after.dirty, false, `${copy}: the fold must not leave the copy dirty or stale`);
  }
});

/** `jj log` one line of a template, for one revision, trimmed. */
async function jjLine(cwd, rev, template) {
  return (await must(cwd, ["jj", "log", "--no-graph", "-r", rev, "-T", template], `jj log -r ${rev}`)).trim();
}

test("land folds a jj item into the commit the base checkout is on, without rewriting main", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold shapes");
    t.skip("jj not installed");
    return;
  }

  // `jj edit main` is the jj-idiomatic way to be "on main": the working copy **is** main's commit,
  // so `@-` is main's parent. `head()` answers `@-` by design, and folding onto it put the item
  // beside main; the follow-up rebase then rewrote main's own commit, moved its bookmark onto the
  // rewrite and left the base checkout showing main's own diff as uncommitted. All three are
  // asserted here, on real jj, because a command table cannot produce that state.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-on-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["jj", "commit", "-m", "one"], "first commit");
  writeFileSync(join(base, "b.txt"), "two\n");
  await must(base, ["jj", "commit", "-m", "two"], "second commit");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@-"], "main bookmark");
  await must(base, ["jj", "edit", "main"], "check out main");
  const mainBefore = await jjLine(base, "main", "commit_id");

  // The copy starts from `main` explicitly: `jj workspace add`'s own default is the primary's `@-`,
  // which in this shape is main's *parent*.
  const copy = join(tmp, "w1");
  await must(base, ["jj", "workspace", "add", "--colocate", "--name", "w1", "-r", "main", copy], "workspace w1");
  writeFileSync(join(copy, "c.txt"), "item\n");
  await must(copy, ["jj", "commit", "-m", "item-a"], "item commit");
  await must(copy, ["jj", "bookmark", "set", "item-a", "-r", "@-"], "item bookmark");

  const itemId = await jjLine(base, "item-a", "commit_id");
  const summary = await land(nodeExec, { where: copy, outcome: "merge", confirm: true });
  assert.match(summary, /merged item-a into the base checkout/, summary);
  assert.match(summary, /main now points at it/, "the result must say the bookmark moved with the work");

  // main's own commit was not rewritten: the pre-fold id still names the same commit.
  assert.equal(await jjLine(base, mainBefore, 'description.first_line() ++ "|" ++ commit_id'),
    `two|${mainBefore}`, "the fold must not rewrite the commit main was on");
  // The commit the base checkout was on is one of the fold commit's parents — the other is the item,
  // whose own commit the fold did not touch either.
  assert.deepEqual(
    (await jjLine(base, "parents(main)", 'commit_id ++ "\\n"')).split("\n").sort(),
    [mainBefore, itemId].sort(),
    "the fold's parents are the base's pre-fold head and the item",
  );
  // main advanced onto the landed work, exactly as git's checked-out branch does.
  assert.equal(await jjLine(base, "item-a", "commit_id"), itemId, "the item's own ref must not move");
  assert.notEqual(await jjLine(base, "main", "commit_id"), mainBefore, "main must point at the fold");
  // And the base checkout is settled on it: git sees no uncommitted work at all.
  assert.equal((await must(base, ["git", "status", "--porcelain"], "base status")).trim(), "",
    "the base checkout must be clean after the fold");
  assert.equal((await must(base, ["git", "rev-parse", "HEAD"], "git head")).trim(),
    await jjLine(base, "main", "commit_id"),
    "git's view of the base checkout is the fold commit");
  assert.deepEqual((await must(base, ["ls", "-1"], "base contents")).split("\n").filter((line) => line !== "").sort(),
    ["a.txt", "b.txt", "c.txt"]);
});

test("land refuses a jj fold that would change nothing, on real jj", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold shapes");
    t.skip("jj not installed");
    return;
  }

  // Both no-ops exit 0 on jj ("Nothing changed"), so only a guard refuses them: a fold inside the
  // base checkout, and a re-fold of work that already landed there.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-noop-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["jj", "commit", "-m", "one"], "first commit");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@-"], "main bookmark");
  const mainBefore = await jjLine(base, "main", "commit_id");

  // The base checkout is its own base: git and jj both answer `/primary`, so there is no copy.
  await assert.rejects(
    land(nodeExec, { where: base, outcome: "merge", ref: "main", confirm: true }),
    /base checkout itself|no isolated copy/,
    "a fold inside the base checkout must be refused",
  );

  // Work that already landed: the item is folded once, then folded again. `main` is moved onto the
  // item's commit first, which is how a shape where *no* bookmark names the base's head is built
  // deliberately — the fold then has no name to advance, and the assertion below is that it says so
  // rather than claiming a move it did not make.
  const copy = join(tmp, "w1");
  await must(base, ["jj", "workspace", "add", "--colocate", "--name", "w1", copy], "workspace w1");
  writeFileSync(join(copy, "b.txt"), "item\n");
  await must(copy, ["jj", "commit", "-m", "item-a"], "item commit");
  await must(copy, ["jj", "bookmark", "set", "item-a", "-r", "@-"], "item bookmark");
  await must(copy, ["jj", "bookmark", "set", "main", "-r", "item-a"], "publish the item under main's name");
  const summary = await land(nodeExec, { where: copy, outcome: "merge", ref: "item-a", confirm: true });
  // Nothing named the base's head, so the fold had nothing to advance — and it must not claim
  // otherwise. (The two assertions that used to stand here could not fail: the test itself had just
  // moved `main` onto `item-a`, and `item-a` never moves, so they compared the setup with itself.)
  assert.doesNotMatch(summary, /main now points/, `the fold must not claim a bookmark it did not move: ${summary}`);

  // Where the fold left `main`, and the id the refused re-fold must leave untouched: a refusal that
  // moved it, or moved the base's working copy, would have landed something.
  const landedMain = await jjLine(base, "main", "commit_id");
  const landedAt = await jjLine(base, "@", "commit_id");
  await assert.rejects(
    land(nodeExec, { where: copy, outcome: "merge", ref: "item-a", confirm: true }),
    /nothing to land/i,
    "a re-fold of work that already landed must be refused",
  );
  assert.equal(await jjLine(base, "main", "commit_id"), landedMain,
    "the refused re-fold must leave main exactly where the first fold put it");
  assert.equal(await jjLine(base, "@", "commit_id"), landedAt,
    "and the base checkout's working copy too");
  assert.notEqual(landedMain, mainBefore, "the first fold did advance main (onto the item it was naming)");
});

test("land folds onto the empty commit a base checkout's bookmark names, on real jj", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold shapes");
    t.skip("jj not installed");
    return;
  }

  // `jj new -m "start of work"` + `jj bookmark set main -r @` is a shape `empty` cannot answer: the
  // commit the checkout is *on* is **empty** and carries `main`. Reading "empty @ means the checkout
  // is on @-" folded one generation below main — main never moved, and the result said "no bookmark
  // pointed at the base checkout's head", the opposite of the truth. Measured here, on real jj,
  // because the fake derives `empty` from the same assumption the code had.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-empty-main-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["jj", "commit", "-m", "one"], "first commit");
  await must(base, ["jj", "new", "-m", "start of work"], "the empty commit that will be main");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@"], "main on the empty commit");
  const mainBefore = await jjLine(base, "main", "commit_id");
  assert.equal(await jjLine(base, "@", "empty") , "true", "the base's @ is the empty commit main names");

  const copy = join(tmp, "w1");
  await must(base, ["jj", "workspace", "add", "--colocate", "--name", "w1", "-r", "main", copy], "workspace w1");
  writeFileSync(join(copy, "b.txt"), "item\n");
  await must(copy, ["jj", "commit", "-m", "item-a"], "item commit");
  await must(copy, ["jj", "bookmark", "set", "item-a", "-r", "@-"], "item bookmark");
  const itemId = await jjLine(base, "item-a", "commit_id");

  const summary = await land(nodeExec, { where: copy, outcome: "merge", confirm: true });
  assert.match(summary, /main now points at it/, `the fold must advance main: ${summary}`);
  const mainAfter = await jjLine(base, "main", "commit_id");
  assert.notEqual(mainAfter, mainBefore, "main must move onto the fold: it was the empty commit the fold landed above");
  // The fold's parents are the empty commit main named and the item — i.e. the fold landed *on* main.
  assert.deepEqual(
    (await jjLine(base, "parents(main)", 'commit_id ++ "\\n"')).split("\n").sort(),
    [mainBefore, itemId].sort(),
    "the empty commit main named must be one of the fold's parents",
  );
  assert.equal(await jjLine(base, "item-a", "commit_id"), itemId, "the item's own ref must not move");
  // And the base checkout is settled on the landed work: `@` is an empty commit on the fold.
  assert.equal(await jjLine(base, "@-", "commit_id"), mainAfter, "the base checkout is on the landed work");
  assert.equal((await must(base, ["git", "status", "--porcelain"], "base status")).trim(), "",
    "the base checkout must be clean after the fold");
  assert.deepEqual((await must(base, ["ls", "-1"], "base contents")).split("\n").filter((l) => l !== "").sort(),
    ["a.txt", "b.txt"]);
});

test("land refuses to fold into a base checkout whose @ holds uncommitted work, on real jj", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold shapes");
    t.skip("jj not installed");
    return;
  }

  // jj's ordinary editing state: `@` is a commit holding changes nobody committed, with no bookmark.
  // `jj new @ <ref>` accepts it and exits 0, and the fold commit is made **on top of** that work —
  // main never moves, the item joins an unreferenced chain beside it, and the uncommitted file ends
  // up in the tree the fold would report as landed. Measured before the refusal existed; the verb
  // now says so and names both ways out.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-wip-base-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\n");
  await must(base, ["jj", "commit", "-m", "one"], "first commit");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@-"], "main bookmark");
  const mainBefore = await jjLine(base, "main", "commit_id");

  const copy = join(tmp, "w1");
  await must(base, ["jj", "workspace", "add", "--colocate", "--name", "w1", "-r", "main", copy], "workspace w1");
  writeFileSync(join(copy, "b.txt"), "item\n");
  await must(copy, ["jj", "commit", "-m", "item-a"], "item commit");
  await must(copy, ["jj", "bookmark", "set", "item-a", "-r", "@-"], "item bookmark");

  // The human's work in progress in the base checkout — the state the fold must not eat.
  writeFileSync(join(base, "c.txt"), "wip\n");

  await assert.rejects(
    land(nodeExec, { where: copy, outcome: "merge", ref: "item-a", confirm: true }),
    /holds uncommitted work[^]*vcs commit[^]*jj new[^]*git/i,
    "the fold must refuse, name both remedies, and say what git does with the same situation",
  );
  // Nothing landed and nothing was disturbed: main did not move, no fold commit exists, and the
  // uncommitted file is still uncommitted.
  assert.equal(await jjLine(base, "main", "commit_id"), mainBefore, "a refused fold must not move main");
  const descriptions = (await must(base, ["jj", "log", "--no-graph", "-r", "all()", "-T",
    'description.first_line() ++ "\\n"'], "all descriptions")).split("\n");
  assert.deepEqual(descriptions.filter((line) => line !== "").sort(), ["item-a", "one"],
    "no fold commit may exist after a refused fold");
  assert.equal((await must(base, ["jj", "diff", "--name-only"], "base work in progress")).trim(), "c.txt",
    "the uncommitted work must still be uncommitted");
});

test("land refuses a jj fold that records a conflict, and leaves main where it was, on real jj", async (t) => {
  if (!jj.available) {
    console.log("SKIP: jj not installed - install jj >= 0.47 to run the jj fold shapes");
    t.skip("jj not installed");
    return;
  }

  // Two items editing one line: `jj new <base> <ref>` records the conflict in the tree, prints
  // "(conflict)" and **exits 0**, so nothing about the fold command says it failed. Without a read of
  // the fold commit between the merge and the advance, main was moved onto the conflicted commit and
  // `land` reported a successful fold. This is the shape that proved it, on real jj.
  const tmp = mkdtempSync(join(TMP, "pi-vcs-land-jj-conflict-"));
  t.after(() => rmSync(tmp, { recursive: true, force: true }));

  const base = join(tmp, "primary");
  mkdirSync(base);
  await must(base, ["jj", "git", "init"], "jj repo");
  writeFileSync(join(base, "a.txt"), "one\ntwo\nthree\n");
  await must(base, ["jj", "commit", "-m", "base"], "base commit");
  await must(base, ["jj", "bookmark", "set", "main", "-r", "@-"], "main bookmark");

  // Both copies are made from the same base commit, *before* either item lands — that is what makes
  // the two edits collide on the same line.
  for (const [name, item, word] of [["w1", "item-a", "ITEM"], ["w2", "item-b", "OTHER"]]) {
    const dir = join(tmp, name);
    await must(base, ["jj", "workspace", "add", "--colocate", "--name", name, "-r", "main", dir], `workspace ${name}`);
    writeFileSync(join(dir, "a.txt"), `one\n${word}\nthree\n`);
    await must(dir, ["jj", "commit", "-m", item], `commit in ${name}`);
    await must(dir, ["jj", "bookmark", "set", item, "-r", "@-"], `bookmark in ${name}`);
  }

  // The first item lands cleanly, so the second collision is against landed work.
  const first = await land(nodeExec, { where: join(tmp, "w1"), outcome: "merge", ref: "item-a", confirm: true });
  assert.match(first, /main now points at it/, first);
  const mainBefore = await jjLine(base, "main", "commit_id");

  await assert.rejects(
    land(nodeExec, { where: join(tmp, "w2"), outcome: "merge", ref: "item-b", confirm: true }),
    /conflict|a\.txt/i,
    "a fold whose merge commit holds a conflict must be refused, not reported as a fold",
  );
  assert.equal(await jjLine(base, "main", "commit_id"), mainBefore,
    "the refused fold must leave main on the commit it was on, not move it onto the conflict");
  // The conflicted fold commit exists (it is the base checkout's working copy) — which is what the
  // refusal has to name, so the human can resolve it or undo it rather than hunt for it.
  assert.equal(await jjLine(base, "@", "conflict"), "true", "the fold commit is the base checkout's @");
  assert.match(await must(base, ["jj", "resolve", "--list", "-r", "@"], "conflicted paths"), /a\.txt/,
    "the conflict is on the line both items edited");
});
