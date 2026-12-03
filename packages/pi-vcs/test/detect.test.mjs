// Detection: the one gate every later verb passes through.
//
// The shapes that have to come out right, because the rest of pi-rex trusts them:
//   - a plain git checkout,
//   - an already-colocated jj checkout (the common case: conversion must NOT run),
//   - a non-colocated jj checkout (converted exactly once, with exactly one notice),
//   - a directory that is neither (one loud error, no half-created state),
//   - a machine where one of the two CLIs is missing (a loud error, and no conversion: the
//     checkout's state was already right, so mutating it would be an unanswered question).
//
// The fake exec keys on the full command line and records the directory each call ran in, so
// every assertion below pins the argv and the probe's cwd, and `assertGitReadOnly` pins the
// invariant: in a jj checkout git is read-only, and every git read carries
// `--no-optional-locks`.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";
import { SPAWN_FAILED_EXIT, TIMEOUT_EXIT, VcsError, detect } from "../src/index.ts";
import { fakeExec as tableExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_BARE = "git --no-optional-locks rev-parse --is-bare-repository";
const COLOCATE = "jj git colocation enable";

/**
 * The file-wide invariant: every git invocation carries `--no-optional-locks`.
 *
 * In a jj checkout git is the intersection the whole package reads through, and a read that takes
 * the index lock is a write — so the flag is not decoration, it is what makes "git is read-only
 * here" true rather than intended. Asserted once, for every case in this file, because the
 * per-test calls it complements were missing from half the refusal cases: a stray unbounded git
 * call on a path that was supposed to stop early is exactly the one nobody writes an assertion for.
 */
const recorded = [];
function fakeExec(table) {
  const double = tableExec(table);
  recorded.push(double.calls);
  return double;
}

afterEach(() => {
  const calls = recorded.splice(0).flat();
  for (const call of calls) {
    if (!call.line.startsWith("git ")) continue;
    assert.ok(
      call.line.startsWith("git --no-optional-locks "),
      `git invocation must be --no-optional-locks: ${call.line}`,
    );
  }
});

/** Every git invocation is a read that touches no index. */
function assertGitReadOnly(calls) {
  const git = lines(calls).filter((line) => line.startsWith("git "));
  assert.ok(git.length > 0, "no git call was recorded, so the read-only invariant is unverified");
  for (const line of git) {
    assert.ok(line.startsWith("git --no-optional-locks "), `git invocation must be --no-optional-locks: ${line}`);
  }
}

/**
 * A real directory tree in `os.tmpdir()` with a `.jj` at its root: the filesystem question
 * detection now asks before it hands a failed jj probe to git. Removed when the test ends.
 */
function jjDir(t, { sub = "sub" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "pi-vcs-detect-jj-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, ".jj"));
  if (sub !== undefined) mkdirSync(join(root, sub));
  return root;
}

/** The directory each recorded call ran in. */
function dirsOf(calls) {
  return calls.map((call) => call.cwd);
}

test("plain git: resolves to the toplevel with no notices, after the jj probe fails", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
  });
  assert.deepEqual(await detect(exec, "/r"), {
    vcs: "git",
    root: "/r",
    colocated: false,
    notices: [],
  });
  // jj first, then git: the order is the probe, not an implementation detail.
  assert.deepEqual(lines(calls), [JJ_ROOT, GIT_TOPLEVEL]);
  assert.deepEqual(dirsOf(calls), ["/r", "/r"]);
  assertGitReadOnly(calls);
});

test("colocated jj: runs no conversion and reports one silent state", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
  });
  const state = await detect(exec, "/r");
  assert.equal(state.vcs, "jj");
  assert.equal(state.root, "/r");
  assert.equal(state.colocated, true);
  assert.deepEqual(state.notices, []);
  assert.ok(!lines(calls).includes(COLOCATE), "an already-colocated checkout must not be converted again");
  assertGitReadOnly(calls);
});

test("a where below the root probes both roots from where the caller stands", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
  });
  const state = await detect(exec, "/r/sub");
  assert.equal(state.root, "/r");
  assert.deepEqual(state.notices, [], "equal roots are the ordinary case: no notice");
  // Both probes are asked about the directory the caller stands in. Asking git at the jj root
  // would see a *parent* git repo for a checkout nested below it and call the two roots equal
  // by accident — the comparison the nested-root rule makes only means something if both
  // probes start from the same directory.
  for (const line of [JJ_ROOT, GIT_TOPLEVEL]) {
    assert.equal(calls.find((call) => call.line === line)?.cwd, "/r/sub", `${line} must run at where`);
  }
  assertGitReadOnly(calls);
});

test("a parent jj repo does not capture a nested git checkout", async () => {
  // Both probes walk upward, so /p/.jj answers for /p/repo as well. The deeper root is the
  // checkout: writing through /p's jj would mutate a repo the user is not standing in.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p/repo\n" },
  });
  assert.deepEqual(await detect(exec, "/p/repo/src"), {
    vcs: "git",
    root: "/p/repo",
    colocated: false,
    notices: ["a parent jj repo at /p covers this checkout; using git for /p/repo"],
  });
  assert.ok(!lines(calls).includes(COLOCATE), "a mismatch case never converts anything");
  assertGitReadOnly(calls);
});

test("a jj repo nested inside a git tree is used as jj, without converting", async () => {
  // The mirror image: the deeper root is still the checkout, and it is jj. colocated is false
  // because the jj repo has no .git of its own — the git repo is above it — and nothing is
  // converted while the roots disagree.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p/repo\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p\n" },
  });
  assert.deepEqual(await detect(exec, "/p/repo"), {
    vcs: "jj",
    root: "/p/repo",
    colocated: false,
    notices: ["the git repo at /p above this checkout; using jj for /p/repo"],
  });
  assert.ok(!lines(calls).includes(COLOCATE), "no conversion while the roots disagree");
});

test("two roots that neither equal nor contain each other stop detection", async () => {
  // Containment is compared segment by segment, so /p is not an ancestor of /px. If the roots
  // are not relatives at all, one of the probes is talking about a different repository, and
  // there is nothing to choose between them.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/px\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p\n" },
  });
  await assert.rejects(
    () => detect(exec, "/p"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /\/px/.test(error.message) &&
      /\/p\b/.test(error.message) &&
      /disagree/.test(error.message),
  );
  assert.ok(!lines(calls).includes(COLOCATE));
  assertGitReadOnly(calls);
});

test("a bare git repository is never converted through the enclosing jj repo", async () => {
  // This workspace's own main checkout is a bare repository: `git rev-parse --show-toplevel` exits
  // 128 ("must be run in a work tree") while the stray parent .jj happily answers /p. Converting
  // /p would mutate a repo the caller is not standing in, so it is refused.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: this operation must be run in a work tree" },
    [GIT_BARE]: { code: 0, stdout: "true\n" },
  });
  await assert.rejects(
    () => detect(exec, "/p/bare"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /\/p\/bare/.test(error.message) &&
      /bare\b/.test(error.message) &&
      !/not a git or jj checkout/.test(error.message),
  );
  assert.ok(!lines(calls).includes(COLOCATE), "a bare repository is never converted");
  assertGitReadOnly(calls);
});

test("a git checkout between the jj root and where is never converted", async (t) => {
  // A real (temp) directory with a .git in the middle: the checkout below belongs to that git repo,
  // and git's failure to answer there says nothing about the jj repo's colocation.
  const base = mkdtempSync(join(tmpdir(), "pi-vcs-detect-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  mkdirSync(join(repo, "sub"), { recursive: true });
  mkdirSync(join(repo, ".git"));
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: `${base}\n` },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
  });
  await assert.rejects(
    () => detect(exec, join(repo, "sub")),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      error.message.includes(repo) &&
      /\.git/.test(error.message),
  );
  assert.ok(!lines(calls).includes(COLOCATE), "a git checkout's directory is never converted");
});

test("an answered root that is not an absolute path stops detection", async () => {
  // "" would make the containment comparison cover every path on the machine, and a relative path
  // would compare against the wrong directory. Both are refusals, not roots.
  const cases = [
    { jj: { code: 0, stdout: "\n" }, git: { code: 0, stdout: "/r\n" } },
    { jj: { code: 0, stdout: "/r\n" }, git: { code: 0, stdout: "repo\n" } },
  ];
  for (const table of cases) {
    const { exec, calls } = fakeExec({ [JJ_ROOT]: table.jj, [GIT_TOPLEVEL]: table.git });
    await assert.rejects(
      () => detect(exec, "/r"),
      (error) =>
        error instanceof VcsError && error.verb === "detect" && /not an absolute path/.test(error.message),
      `a root of ${JSON.stringify(table)} must be refused`,
    );
    assert.ok(!lines(calls).includes(COLOCATE));
  }
});

test("a root printed with a trailing slash is still the same directory", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p/\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p/repo\n" },
  });
  const state = await detect(exec, "/p/repo");
  assert.equal(state.vcs, "git");
  assert.equal(state.root, "/p/repo");
  assert.ok(!lines(calls).includes(COLOCATE));
});

test("non-colocated jj: colocated once, with one notice", async () => {
  // The getter is the conversion: git cannot see the repo until the enable has run.
  let gitSeesIt = false;
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    get [GIT_TOPLEVEL]() {
      return gitSeesIt
        ? { code: 0, stdout: "/r\n" }
        : { code: 128, stderr: "fatal: not a git repository (or any of the parent directories)" };
    },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    get [COLOCATE]() {
      gitSeesIt = true;
      return { code: 0, stdout: "Colocated" };
    },
  });
  const state = await detect(exec, "/r");
  assert.equal(state.vcs, "jj");
  assert.equal(state.colocated, true);
  assert.equal(state.notices.length, 1, `expected exactly one notice, got ${JSON.stringify(state.notices)}`);
  assert.match(state.notices[0], /colocated/);
  assert.equal(
    lines(calls).filter((line) => line === COLOCATE).length,
    1,
    `expected exactly one colocation call, got ${JSON.stringify(calls)}`,
  );
  assertGitReadOnly(calls);
});

test("a failed conversion throws a VcsError naming the remedy, and is not 'no checkout'", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: 1, stderr: "Error: cannot colocate" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      // There IS a checkout (a jj repo that could not be colocated): reporting it as "no
      // checkout" would be a false statement about the developer's directory.
      error.code === undefined &&
      /jj git colocation enable/.test(error.message) &&
      /\/r/.test(error.message),
  );
});

test("a failed conversion folds jj's own refusal into the message", async () => {
  // An old jj has no `git colocation` subcommand. Naming only the remedy would send the user to
  // run the command that just failed; jj's own words ("unrecognized subcommand") and its exit
  // code have to survive into the error.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: 2, stderr: "error: unrecognized subcommand 'colocation'\n\nUsage: jj git <COMMAND>" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /unrecognized subcommand 'colocation'/.test(error.message) &&
      /\bexit(ed)? 2\b/.test(error.message),
  );
});

test("a conversion that leaves git blind says so without repeating itself", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: 0, stdout: "Colocated" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /jj git colocation enable succeeded/.test(error.message) &&
      /git still cannot see \/r/.test(error.message),
  );
});

test("a jj probe that times out is not read as 'no jj here'", async () => {
  // A timeout is not an answer. Falling through would probe git, find the colocated repo, and
  // report { vcs: "git" } for a jj checkout — the wrong VCS for every verb above this one.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: TIMEOUT_EXIT, stderr: "" },
    // No git entry on purpose: if the git probe runs, the fake throws "unexpected command",
    // which is exactly the fall-through this test exists to prevent.
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /\bjj\b/.test(error.message) &&
      /timed out/.test(error.message),
  );
  assert.deepEqual(lines(calls), [JJ_ROOT]);
});

test("a git probe that times out before a conversion throws instead of converting", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: TIMEOUT_EXIT, stderr: "" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /\bgit\b/.test(error.message) &&
      /timed out/.test(error.message),
  );
  assert.deepEqual(
    lines(calls),
    [JJ_ROOT, GIT_TOPLEVEL],
    "no conversion may run while the answer is unknown",
  );
});

test("a git probe that times out with no jj is not read as 'not a checkout'", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: TIMEOUT_EXIT, stderr: "" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /timed out/.test(error.message) &&
      !/not a git or jj checkout/.test(error.message),
  );
});

test("a re-probe that times out after a successful conversion throws", async () => {
  let probes = 0;
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    get [GIT_TOPLEVEL]() {
      probes += 1;
      return probes === 1
        ? { code: 128, stderr: "fatal: not a git repository" }
        : { code: TIMEOUT_EXIT, stderr: "" };
    },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: 0 },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) => error instanceof VcsError && error.verb === "detect" && /timed out/.test(error.message),
  );
  assert.equal(lines(calls).filter((line) => line === COLOCATE).length, 1);
});

test("a conversion that times out says colocation is unconfirmed", async () => {
  // A timeout on the enable is not "jj refused" — blaming jj's version would be a guess, and
  // re-probing would ask git a question the conversion never settled.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [GIT_BARE]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: TIMEOUT_EXIT, stderr: "" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /timed out/.test(error.message) &&
      /unconfirmed/.test(error.message) &&
      !/Upgrade jj/.test(error.message),
  );
  // The bare probe is part of the refusal to convert; the point here is that no *re-probe* follows
  // a conversion that never finished.
  assert.deepEqual(lines(calls), [JJ_ROOT, GIT_TOPLEVEL, GIT_BARE, COLOCATE]);
});

test("a jj checkout whose jj probe fails is an error, not a git checkout", async (t) => {
  // Reproduced with `JJ_CONFIG` pointing at unparsable TOML in a colocated repo: `jj workspace
  // root` exits 1, the git probe then answers the same directory, and detection used to return
  // `{vcs: "git"}` with no notice — so `commit` ran `git add -A && git commit` in a repo jj owns
  // and jj never saw it. Only a timeout used to be fatal; every other failure has to be too, as
  // soon as a `.jj` says the directory is jj's.
  const root = jjDir(t);
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: Failed to parse config file\nCaused by: 1: expected a table" },
    // No git entry: falling through to the git probe is the failure this test exists to catch.
  });
  await assert.rejects(
    () => detect(exec, join(root, "sub")),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      // jj's own words, so an old or misconfigured jj is actionable rather than mysterious.
      /Failed to parse config file/.test(error.message) &&
      /holds a \.jj/.test(error.message) &&
      // And the way out for a directory that was never meant to be jj's: the refusal used to offer
      // none, so a stray `.jj` (a copied directory, an interrupted `jj init`) blocked a git checkout
      // below it with nothing to do about it.
      /remove the stray .*\.jj/.test(error.message) &&
      error.code !== "no-checkout",
    "a jj checkout jj cannot read must be refused, with jj's own reason and a way out",
  );
  assert.deepEqual(lines(calls), [JJ_ROOT], "git must not be probed for a checkout jj owns");
});

test("a jj checkout with no jj binary is named, not reported as no checkout", async (t) => {
  // A `.jj` is a fact about the directory. Reporting it as "not a git or jj checkout" — which is
  // what a spawn failure used to produce — states something false about the checkout, and every
  // consumer renders that code as "nothing here".
  const root = jjDir(t);
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: SPAWN_FAILED_EXIT, stderr: "spawn jj ENOENT" },
  });
  await assert.rejects(
    () => detect(exec, root),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      error.code !== "no-checkout" &&
      /install jj/.test(error.message) &&
      /0\.47/.test(error.message),
    "a jj checkout on a machine without jj must say so, with the floor to install",
  );
  assert.deepEqual(lines(calls), [JJ_ROOT]);
});

test("a jj checkout whose jj probe fails for a non-config reason is refused the same way", async (t) => {
  // The rule is about the failure, not one particular cause: any non-zero, non-timeout answer with
  // a `.jj` above the directory is a jj checkout jj did not describe.
  const root = jjDir(t);
  const { exec } = fakeExec({ [JJ_ROOT]: { code: 3, stderr: "Error: cannot read the repo" } });
  await assert.rejects(
    () => detect(exec, root),
    (error) => error instanceof VcsError && /cannot read the repo/.test(error.message),
  );
});

test("a machine with no jj at all still detects git", async () => {
  // A missing jj binary is a legitimate answer — "there is no jj here" — not an unknown one, so
  // the timeout rule above must not turn it into an error.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: SPAWN_FAILED_EXIT, stderr: "spawn jj ENOENT" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
  });
  assert.deepEqual(await detect(exec, "/r"), {
    vcs: "git",
    root: "/r",
    colocated: false,
    notices: [],
  });
});

test("a git that cannot be spawned is named, and nothing is converted", async () => {
  // The checkout is already colocated as far as jj is concerned; only git is missing. Reading
  // the spawn failure as "git cannot see the repo" would run a mutating command on a repo whose
  // state was right, then fail again and blame the wrong thing.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: SPAWN_FAILED_EXIT, stderr: "spawn git ENOENT" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      /\bgit\b/.test(error.message) &&
      /ENOENT/.test(error.message),
  );
  assert.deepEqual(
    lines(calls),
    [JJ_ROOT, GIT_TOPLEVEL],
    "no conversion may run: the missing command is git, not the colocation",
  );
});

test("a missing git with no jj is named, not read as 'not a checkout'", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: SPAWN_FAILED_EXIT, stderr: "spawn git ENOENT" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) => error instanceof VcsError && error.verb === "detect" && /ENOENT/.test(error.message),
  );
});

test("neither VCS throws a VcsError naming the directory, coded as no checkout", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
  });
  await assert.rejects(
    () => detect(exec, "/nowhere"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "detect" &&
      // The one code a caller may read as "there is nothing here to describe". Everything else
      // this module throws is a failure to use a repository, and must stay loud.
      error.code === "no-checkout" &&
      /not a git or jj checkout: \/nowhere/.test(error.message),
  );
  // No colocation attempt: with no jj repo there is nothing to convert, and a stray
  // `jj git colocation enable` would be a half-created state in a directory we do not own.
  assert.ok(!lines(calls).includes(COLOCATE));
  assertGitReadOnly(calls);
});
