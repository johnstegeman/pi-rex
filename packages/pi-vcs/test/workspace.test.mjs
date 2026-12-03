// The workspace lifecycle: creating an isolated copy, and tearing one down.
//
// Two behaviours in this file are the reason it exists, and both are refusals:
//   - creation starts from a **commit**, never a dirty tree. `jj workspace add` branches off the
//     primary's `@-` and `git worktree add HEAD` branches off HEAD, so both silently drop
//     uncommitted work. Any caller — an automatic subagent spawn, the isolation skill, a wave item
//     — is refused when the source holds uncommitted work, unless it passes an explicit revision.
//     The error names the remedy, because a jj checkout has a non-empty `@` most of the time.
//   - teardown refuses on uncommitted work in the workspace. `git worktree remove` does that for
//     free; `jj workspace forget` does not (it unregisters the worktree and leaves the directory),
//     so the guard is this module's job, and it runs *before* either VCS is touched.
//
// Two ordering facts are asserted rather than assumed, because later tasks depend on them:
//   - the guards run dirty → linked-worktree → create, so a dirty source is refused even in the
//     shape where the second guard would also fire;
//   - jj teardown is `jj workspace forget` **then** the directory removal, in that order, because
//     each one alone leaves something behind (a stale workspace registration, or the directory).
//
// The VCS is the table-driven `fakeExec` double, so what a test pins is the exact command line and
// the directory it ran in. Trees are real only where a real one is load-bearing (provisioning walks
// the copy; the jj teardown test has to observe the directory disappear), and they are built in
// `os.tmpdir()` — never in this repo, whose own `.git`/`.jj` would change what the walk sees.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, test } from "node:test";
import { TIMEOUT_EXIT, VcsError, nodeExec, prune, workspaceNew, workspaceRm } from "../src/index.ts";
import { fakeExec as tableExec, lines } from "./helpers/fake-exec.mjs";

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

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
// Where `main` lives — every worktree of a repository shares the common git dir, whose parent is
// the main checkout — which is the one question this module asks git about both checkouts it acts
// on: is this the primary one (creation, on jj), and where can teardown run once the workspace it
// removes is gone (`workspace.rm`, on git).
const GIT_COMMON_DIR = "git --no-optional-locks rev-parse --git-common-dir";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
// jj's own answer to "is this checkout *on* a commit, or holding a diff?" — the bookmark(s) at `@`.
const JJ_BOOKMARK_AT = 'jj log --no-graph -r @ -T bookmarks ++ "\\n"';
const GIT_PRUNE = "git --no-optional-locks worktree prune";
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
// The template text reaches jj with the backslash escapes intact (there is no shell in the way),
// so jj's own template parser is what turns "\t" into a tab.
const JJ_WORKSPACES = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/** A plain git checkout at `root`, optionally holding uncommitted work. */
function gitCheckout(root, { dirty = "" } = {}) {
  return {
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: `${root}\n` },
    // The checkout is its own main one unless a case says otherwise, so the common dir is `.git`
    // — git's relative answer for the main worktree, resolved against the directory it ran in.
    // Tests override this entry to describe a linked checkout, or to pin how a failed read is
    // reported.
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: dirty },
  };
}

/**
 * A jj checkout at `root`: colocated (so both probes answer the same root), clean unless `dirty`
 * says otherwise, and a workspace of the store whose primary checkout is `primary` — which is what
 * git's common dir answers, and what decides whether this checkout may create a workspace at all.
 *
 * `bookmarks` is the other half of a jj checkout's dirty question, and it is asked only when the
 * refusal needs it: jj's `@` is a commit, so `jj diff` can report work while `@` carries a bookmark —
 * which is jj's state for "this checkout is *on* that commit" (`jj edit main`), not for a diff.
 */
function jjCheckout(root, { dirty = "", bookmarks = "", primary = root } = {}) {
  return {
    [JJ_ROOT]: { code: 0, stdout: `${root}\n` },
    [GIT_TOPLEVEL]: { code: 0, stdout: `${root}\n` },
    [JJ_DIFF]: { code: 0, stdout: dirty },
    [JJ_BOOKMARK_AT]: { code: 0, stdout: `${bookmarks === "" ? "" : `${bookmarks} `}\n` },
    [GIT_COMMON_DIR]: { code: 0, stdout: `${primary}/.git\n` },
  };
}

/** The one recorded call for `line`, so a missing or duplicated command fails as an assertion. */
function call(calls, line) {
  const found = calls.filter((entry) => entry.line === line);
  assert.equal(found.length, 1, `expected exactly one \`${line}\`, got: ${lines(calls).join(" | ")}`);
  return found[0];
}

/**
 * No command that creates or destroys a workspace ran. A refusal that still created something
 * would be the worst outcome in this file, so the assertion is made by command shape rather than
 * by one expected absence.
 */
function assertNoMutation(calls) {
  const mutating = lines(calls).filter((line) =>
    /worktree (add|remove|prune)|workspace (add|forget)/.test(line),
  );
  assert.deepEqual(mutating, [], `a workspace command ran: ${mutating.join(" | ")}`);
}

/** A real tree in `os.tmpdir()`, removed when the test ends. Keys are relative paths. */
function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "pi-vcs-workspace-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

// ---------------------------------------------------------------------------------------------
// workspace.new — the dirty refusal
// ---------------------------------------------------------------------------------------------

test("a dirty source checkout is refused, naming commit and from", async (t) => {
  // The message is the whole remedy: the caller has one command to run (`vcs.commit`) or one
  // argument to pass (`from`), and a refusal that did not name them would cost a round trip.
  const parent = join(tree(t, { keep: "" }), ".workspaces");
  const { exec, calls } = fakeExec(gitCheckout("/r", { dirty: " M a.ts\n" }));

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir: join(parent, "w1"), provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /refusing to create a workspace from a dirty tree/.test(error.message) &&
      /commit/.test(error.message) &&
      /\bfrom\b/.test(error.message),
    "a dirty source must be refused with the remedy in the message",
  );
  assertNoMutation(calls);
  // The guards run before the parent directory is made, so a refusal leaves no directory at all —
  // not even an empty one for the caller to wonder about or to clean up by hand.
  assert.equal(existsSync(parent), false, "a refusal created the workspace's parent directory");
});

test("a jj refusal says the work is @'s commit when @ carries a bookmark", async () => {
  // `changed()` on jj is `jj diff --from @- --to @`, so a checkout standing *on* a commit (`jj edit
  // main`) reports work. The discriminator is asked of **jj**, not git: `@` carrying a bookmark is
  // exactly "this checkout is on that commit", while a working-copy change carries none. git is no
  // proxy — with `jj edit main`, git's HEAD is `@-` and `git status` reports main's own diff.
  const { exec, calls } = fakeExec(jjCheckout("/w", { dirty: "b.txt\n", bookmarks: "main" }));

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w", dir: "/tmp/x", provision: false }),
    (error) =>
      error instanceof VcsError &&
      /refusing to create a workspace from a dirty tree/.test(error.message) &&
      /Nothing here is a diff: @ carries the bookmark main/.test(error.message) &&
      /jj new/.test(error.message),
    "a jj refusal must name the command that empties @, and the bookmark that makes it the remedy",
  );
  assert.ok(
    lines(calls).includes(JJ_BOOKMARK_AT),
    `jj's own view must be asked before claiming what @ holds: ${lines(calls).join(" | ")}`,
  );
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_STATUS),
    [],
    "git cannot answer this question, so it must not be asked it",
  );
  assertNoMutation(calls);
});

test("a git dirty source gets no jj remedy sentence", async () => {
  // The extra sentence belongs to the one shape where it is true. A git checkout's dirty tree is
  // real uncommitted work, and naming `jj new` at it would be advice it cannot run.
  const { exec } = fakeExec(gitCheckout("/r", { dirty: " M a.ts\n" }));

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false }),
    (error) => error instanceof VcsError && !/jj new/.test(error.message),
  );
});

test("the dirty guard runs before the linked-worktree guard", async () => {
  // Both guards would fire in this shape. The order is part of the contract (Task 9 depends on it):
  // the reason a workspace is refused should be the work the caller can commit, not the shape of
  // the checkout — so the common-dir read that answers "is this the primary one?" never runs.
  const linked = jjCheckout("/w/feat", { dirty: "a.ts\n", bookmarks: "feat", primary: "/w" });
  const { exec, calls } = fakeExec(linked);

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false }),
    /refusing to create a workspace from a dirty tree/,
  );
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_COMMON_DIR),
    [],
    "the linked-worktree probe ran before the dirty guard",
  );
  assertNoMutation(calls);
});

test("an explicit from skips the dirty guard, because the revision is the answer", async () => {
  // The table has no `status`/`diff` entry at all, so a dirty read would throw "unexpected
  // command": passing proves the guard was not consulted.
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    "git --no-optional-locks worktree add --detach /tmp/x abc123": { code: 0 },
  });
  await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", from: "abc123", provision: false });
  assert.ok(call(calls, "git --no-optional-locks worktree add --detach /tmp/x abc123"));
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_STATUS),
    [],
    "an explicit revision must not be second-guessed by a dirty read",
  );
});

test("a creation whose main-worktree read never answered is an error, never a primary", async () => {
  // The jj guard decides "is this the primary checkout?" from git's own answer. A timed-out read
  // read as "no answer, carry on" would create a workspace that might be the two-store shape, so it
  // stops creation — with the verb the caller invoked.
  const { exec, calls } = fakeExec({
    ...jjCheckout("/w"),
    [GIT_COMMON_DIR]: { code: TIMEOUT_EXIT },
  });

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w", dir: "/tmp/x", provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /timed out/.test(error.message) &&
      /retry/.test(error.message),
    "an unanswered common-dir read must stop creation",
  );
  assertNoMutation(calls);
});

test("a dirty probe that never answered is an error, never a clean source", async () => {
  // A timed-out `git status` read as "no output" would report a dirty source as clean and the
  // whole point of the refusal would be lost. It must stop creation, not wave it through.
  const { exec, calls } = fakeExec({ ...gitCheckout("/r"), [GIT_STATUS]: { code: TIMEOUT_EXIT } });

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false }),
    // The error is the dirty read's own (`changed`), because that is the read that gave up; what
    // matters here is that it is an error at all, carrying the remedy for a probe that never ran.
    (error) =>
      error instanceof VcsError && /timed out/.test(error.message) && /retry/.test(error.message),
    "an unanswered probe must be reported as one",
  );
  assertNoMutation(calls);
});

// ---------------------------------------------------------------------------------------------
// workspace.new — creation
// ---------------------------------------------------------------------------------------------

test("creates a git worktree at HEAD", async () => {
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    "git --no-optional-locks worktree add --detach /tmp/x HEAD": { code: 0 },
  });

  assert.deepEqual(await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false }), {
    vcs: "git",
    path: "/tmp/x",
    name: "x",
    provisioned: [],
    notices: [],
  });
  assert.equal(call(calls, "git --no-optional-locks worktree add --detach /tmp/x HEAD").cwd, "/r");
});

test("creates a git worktree at an explicit revision", async () => {
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    "git --no-optional-locks worktree add --detach /tmp/x abc123": { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", from: "abc123", provision: false });
  assert.equal(info.vcs, "git");
  assert.ok(call(calls, "git --no-optional-locks worktree add --detach /tmp/x abc123"));
});

test("a git checkout creates a worktree even when it is itself a linked one", async () => {
  // The linked-worktree refusal is jj's alone: on git, a worktree of a worktree is ordinary and
  // correct (one repository, one store). The probe that answers "is this the primary one?" is the
  // jj-only one, so a git checkout spends nothing on it — asserted by the entry it does not read,
  // because a probe that ran is not visible in a list of mutations.
  const { exec, calls } = fakeExec({
    ...gitCheckout("/w/feat"),
    "git --no-optional-locks worktree add --detach /tmp/x HEAD": { code: 0 },
  });

  assert.equal((await workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false })).vcs, "git");
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_COMMON_DIR),
    [],
    "the jj-only linked-worktree probe ran for a git checkout",
  );
});

test("creates a jj workspace at @- with the directory's name", async () => {
  const { exec, calls } = fakeExec({
    ...jjCheckout("/r"),
    "jj workspace add --colocate --name x -r @- /tmp/x": { code: 0 },
  });

  assert.deepEqual(await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false }), {
    vcs: "jj",
    path: "/tmp/x",
    name: "x",
    provisioned: [],
    notices: [],
  });
  // `-r @-` is the last commit — the jj spelling of "start from a commit, not from the working
  // copy"; the omission would silently branch off a dirty `@`.
  assert.equal(call(calls, "jj workspace add --colocate --name x -r @- /tmp/x").cwd, "/r");
});

test("creates a jj workspace with an explicit name and revision", async () => {
  const { exec, calls } = fakeExec({
    ...jjCheckout("/r"),
    "jj workspace add --colocate --name item-3 -r abc123 /tmp/x": { code: 0 },
  });

  const info = await workspaceNew(exec, {
    cwd: "/r",
    dir: "/tmp/x",
    from: "abc123",
    name: "item-3",
    provision: false,
  });
  assert.equal(info.name, "item-3");
  assert.ok(call(calls, "jj workspace add --colocate --name item-3 -r abc123 /tmp/x"));
});

test("a checkout this jj store does not list is refused as two repositories over one store", async () => {
  // The shape that must never create a workspace: git calls /w/feat a worktree of /w, and the jj
  // store it points at does not list /w/feat as one of its workspaces — so a workspace created here
  // would be registered in one store while its git worktree is made from the other. Both paths are
  // named, and the caller is told where to run instead.
  const { exec, calls } = fakeExec({
    ...jjCheckout("/w/feat", { primary: "/w" }),
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/w\n" },
  });

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /two repositories over one store/.test(error.message) &&
      error.message.includes("is a linked checkout of /w,") &&
      error.message.includes("does not list /w/feat among its workspaces") &&
      error.message.includes("Run workspace.new from /w,"),
    "a jj checkout its store does not own must be refused, naming both paths",
  );
  assertNoMutation(calls);
});

test("a jj workspace of the same store may create another one", async () => {
  // A jj workspace is *also* a git worktree of the primary, so "am I the main worktree?" alone
  // would refuse this — and real jj allows it: from w2 of a repo, `jj workspace add` leaves default,
  // w2 and w3 over one store. pi-subagents creates from whatever cwd a session stands in, so this
  // shape has to work.
  const { exec, calls } = fakeExec({
    ...jjCheckout("/w", { primary: "/primary" }),
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/primary\nfeat\t/w\n" },
    "jj workspace add --colocate --name x -r @- /tmp/x": { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/w", dir: "/tmp/x", provision: false });
  assert.equal(info.vcs, "jj");
  assert.ok(call(calls, "jj workspace add --colocate --name x -r @- /tmp/x"));
});

test("the primary worktree needs no jj workspace list read", async () => {
  // The ordinary case must not pay for the second read: the table has no `jj workspace list`
  // entry, so consulting it would throw "unexpected command".
  const { exec, calls } = fakeExec({
    ...jjCheckout("/r"),
    "jj workspace add --colocate --name x -r @- /tmp/x": { code: 0 },
  });

  await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false });
  assert.deepEqual(
    lines(calls).filter((line) => line.startsWith("jj workspace list")),
    [],
    "the primary worktree spent a probe on the workspace list",
  );
});

// ---------------------------------------------------------------------------------------------
// workspace.new — provisioning
// ---------------------------------------------------------------------------------------------

test("provisioning runs by default and its result is reported", async (t) => {
  const dir = tree(t, { "package.json": "{}", "package-lock.json": "{}" });
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    [`git --no-optional-locks worktree add --detach ${dir} HEAD`]: { code: 0 },
    "npm ci": { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/r", dir });
  assert.deepEqual(info.provisioned, ["npm ci in ."]);
  assert.equal(call(calls, "npm ci").cwd, dir);
  // The reported line is the command's first two words, which hides `--frozen-lockfile`-style flags
  // on some installs — so the summary says the installs were frozen, and a reader cannot believe a
  // lockfile was rewritten. That claim is only made when it is true of every install that ran.
  assert.ok(
    info.notices.some((notice) => /frozen installs/.test(notice) && /npm ci in \./.test(notice)),
    `the summary must say the installs were frozen: ${JSON.stringify(info.notices)}`,
  );
});

test("a uv install is reported without the frozen-install claim it cannot make", async (t) => {
  // `uv sync` is not a frozen install: it can re-lock. A result containing one must not tell the
  // caller that no lockfile was updated.
  const dir = tree(t, { "pkg/uv.lock": "" });
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    [`git --no-optional-locks worktree add --detach ${dir} HEAD`]: { code: 0 },
    "uv sync": { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/r", dir });
  assert.deepEqual(info.provisioned, ["uv sync in pkg"]);
  assert.equal(call(calls, "uv sync").cwd, join(dir, "pkg"));
  assert.deepEqual(
    info.notices.filter((notice) => /frozen installs|no lockfile was updated/.test(notice)),
    [],
    `a uv install must not be described as frozen: ${JSON.stringify(info.notices)}`,
  );
  assert.ok(
    info.notices.some((notice) => /uv sync in pkg/.test(notice)),
    `the uv install must still be reported: ${JSON.stringify(info.notices)}`,
  );
});

test("a workspace with no known lockfile is created, provisioned with nothing, and says so", async (t) => {
  // Review Focus 5: "created, provisioned with nothing, and the result says so". An empty
  // `provisioned` array alone would be silent, so the result carries the sentence.
  const dir = tree(t, { "package.json": "{}" });
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    [`git --no-optional-locks worktree add --detach ${dir} HEAD`]: { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/r", dir });
  assert.deepEqual(info.provisioned, []);
  assert.ok(
    info.notices.some((notice) => /provisioned with nothing/.test(notice)),
    `the result must say the workspace was provisioned with nothing: ${JSON.stringify(info.notices)}`,
  );
  assert.deepEqual(lines(calls).filter((line) => line === "npm ci"), []);
});

test("provisioning is skipped with provision: false", async () => {
  // The table has no install entry, so an install would throw "unexpected command".
  const { exec, calls } = fakeExec({
    ...gitCheckout("/r"),
    "git --no-optional-locks worktree add --detach /tmp/x HEAD": { code: 0 },
  });

  const info = await workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false });
  assert.deepEqual(info.provisioned, []);
  // A skip the caller asked for is not news: the result stays silent about it.
  assert.deepEqual(info.notices, []);
  assert.deepEqual(lines(calls).filter((line) => /^(npm|pnpm|yarn|bun|uv) /.test(line)), []);
});

// ---------------------------------------------------------------------------------------------
// workspace.rm
// ---------------------------------------------------------------------------------------------

test("teardown refuses uncommitted work in a jj workspace", async () => {
  // `jj workspace forget` would happily unregister a workspace holding uncommitted work and leave
  // the directory behind, so the guard has to be the module's. Nothing is forgotten.
  const { exec, calls } = fakeExec(
    jjCheckout("/w", { dirty: " M a.ts\n" }),
  );

  await assert.rejects(
    () => workspaceRm(exec, "/w"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.rm" &&
      /uncommitted/.test(error.message),
    "teardown must refuse a workspace holding uncommitted work",
  );
  assert.deepEqual(
    lines(calls).filter((line) => /workspace forget/.test(line)),
    [],
    "a workspace was forgotten despite uncommitted work",
  );
});

test("teardown refuses uncommitted work in a git worktree too", async () => {
  const { exec, calls } = fakeExec(gitCheckout("/w", { dirty: "?? a.ts\n" }));

  await assert.rejects(
    () => workspaceRm(exec, "/w"),
    (error) => error instanceof VcsError && error.verb === "workspace.rm" && /uncommitted/.test(error.message),
  );
  assertNoMutation(calls);
});

test("the discard override is the only way past the teardown guard", async () => {
  // The guard is not weakened: the same dirty workspace is still refused with the default, and the
  // override removes it. `discard` is passed only by `land discard`'s confirmed path.
  const refused = fakeExec(jjCheckout("/w", { dirty: "a.ts\n" }));
  await assert.rejects(() => workspaceRm(refused.exec, "/w"), /uncommitted/);

  const discarded = fakeExec({
    ...jjCheckout("/w", { dirty: "a.ts\n", primary: "/primary" }),
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/primary\nw\t/w\n" },
    "jj workspace forget w": {},
  });
  await workspaceRm(discarded.exec, "/w", { discard: true });
  assert.ok(lines(discarded.calls).includes("jj workspace forget w"));
});

test("a teardown whose main-worktree read never answered is an error, never a removal", async () => {
  // Teardown runs git from the main worktree because the removed directory stops existing; a
  // timed-out read of the common dir leaves no such directory, so nothing is removed — and it
  // says so.
  const { exec, calls } = fakeExec({
    ...gitCheckout("/w"),
    [GIT_COMMON_DIR]: { code: TIMEOUT_EXIT },
  });

  await assert.rejects(
    () => workspaceRm(exec, "/w"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.rm" &&
      /timed out/.test(error.message) &&
      /retry/.test(error.message),
    "an unanswered common-dir read must stop teardown",
  );
  assertNoMutation(calls);
});

test("a teardown probe that never answered is an error, never a clean workspace", async () => {
  const { exec, calls } = fakeExec({ ...gitCheckout("/w"), [GIT_STATUS]: { code: TIMEOUT_EXIT } });

  await assert.rejects(
    () => workspaceRm(exec, "/w"),
    (error) =>
      error instanceof VcsError && /timed out/.test(error.message) && /retry/.test(error.message),
    "an unanswered probe must be reported as one, not as a clean workspace",
  );
  assertNoMutation(calls);
});

test("teardown refuses a path inside the workspace it would remove", async () => {
  // Teardown acts on the workspace root, not on whatever directory the caller named: a call for
  // `<workspace>/pkg` would otherwise forget the workspace and delete the whole tree. Both paths are
  // named. Nothing is forgotten and nothing is removed.
  const { exec, calls } = fakeExec({
    ...jjCheckout("/w"),
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/primary\nfeat\t/w\n" },
  });

  await assert.rejects(
    () => workspaceRm(exec, "/w/pkg"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.rm" &&
      error.message.includes("/w/pkg") &&
      error.message.includes("/w is the workspace root"),
    "a subdirectory of a workspace must not be treated as the workspace",
  );
  assertNoMutation(calls);
});

test("a workspace named through a symlinked prefix is the same workspace", async () => {
  // The measured macOS shape: `os.tmpdir()` hands out /var/... while git and jj report
  // /private/var/..., so comparing resolved strings made a teardown of the workspace's own root look
  // like "a path inside it" and refused it. Both spellings must be the same directory.
  const real = mkdtempSync(join(tmpdir(), "pi-vcs-real-"));
  const linkParent = mkdtempSync(join(tmpdir(), "pi-vcs-link-"));
  const link = join(linkParent, "workspace");
  try {
    symlinkSync(real, link);
  } catch {
    console.log("SKIP: symlinks are not available here, so the symlinked-prefix case cannot be built");
    rmSync(real, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
    return;
  }
  const { exec, calls } = fakeExec({
    ...jjCheckout(realpathSync(real)),
    [JJ_WORKSPACES]: { code: 0, stdout: `default\t${realpathSync(real)}\n` },
    "jj workspace forget default": { code: 0 },
  });
  try {
    await workspaceRm(exec, link);
    assert.ok(call(calls, "jj workspace forget default"));
    assert.equal(existsSync(real), false, "the workspace named through the link was not removed");
  } finally {
    rmSync(real, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
  }
});

test("removing a jj workspace forgets it before the directory goes", async () => {
  // Both halves are needed and the order matters: `forget` leaves the directory, and a directory
  // removed first would leave a stale registration behind. The getter observes the filesystem at
  // the moment `jj workspace forget` runs.
  const dir = mkdtempSync(join(tmpdir(), "pi-vcs-workspace-rm-"));
  // `rmSync` is what the module uses; if it never runs, the parent cleanup removes the tree.
  let existedWhenForgotten;
  const table = {
    ...jjCheckout(dir, { primary: "/primary" }),
    [JJ_WORKSPACES]: { code: 0, stdout: `default\t/primary\nfeat\t${dir}\n` },
    get "jj workspace forget feat"() {
      existedWhenForgotten = existsSync(dir);
      return { code: 0 };
    },
  };
  const { exec, calls } = fakeExec(table);
  try {
    await workspaceRm(exec, dir);
    assert.equal(existedWhenForgotten, true, "the directory was removed before jj workspace forget ran");
    assert.equal(existsSync(dir), false, "jj workspace forget leaves the directory; teardown must remove it");
    assert.equal(call(calls, "jj workspace forget feat").cwd, dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removing a git worktree removes it with --force, then prunes", async () => {
  const table = {
    // `/w` is a linked worktree of the repository whose main checkout is `/primary`.
    ...gitCheckout("/w"),
    [GIT_COMMON_DIR]: { code: 0, stdout: "/primary/.git\n" },
    "git --no-optional-locks worktree remove --force /w": { code: 0 },
    "git --no-optional-locks worktree prune": { code: 0 },
  };
  const { exec, calls } = fakeExec(table);

  await workspaceRm(exec, "/w");
  // Order is the assertion: `remove` deletes the directory, and `prune` clears the metadata git
  // kept for it, so a prune first would prune nothing.
  assert.deepEqual(
    lines(calls).filter((line) => /worktree (remove|prune)/.test(line)),
    [
      "git --no-optional-locks worktree remove --force /w",
      "git --no-optional-locks worktree prune",
    ],
  );
  // Both run from the main worktree, which is the only directory in the repository guaranteed to
  // exist once the worktree is gone — a command started in the removed directory never spawns
  // (measured: exit 127), so `prune` would fail after a *successful* removal.
  assert.equal(call(calls, "git --no-optional-locks worktree remove --force /w").cwd, "/primary");
  assert.equal(call(calls, "git --no-optional-locks worktree prune").cwd, "/primary");
});

test("teardown stops when jj cannot name the workspace", async () => {
  // `jj workspace forget` takes a name. Guessing one would destroy someone else's work, so a list
  // that does not contain this root is an error, and the directory is left alone.
  const dir = mkdtempSync(join(tmpdir(), "pi-vcs-workspace-rm-"));
  const { exec, calls } = fakeExec({
    ...jjCheckout(dir, { primary: "/primary" }),
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/primary\n" },
  });
  try {
    await assert.rejects(
      () => workspaceRm(exec, dir),
      (error) => error instanceof VcsError && error.verb === "workspace.rm" && /did not list/.test(error.message),
      "an unidentifiable workspace must stop teardown",
    );
    assert.equal(existsSync(dir), true, "the directory was removed without the workspace being forgotten");
    assertNoMutation(calls);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------------------------
// prune — crash recovery, and the one verb whose answer differs by VCS
// ---------------------------------------------------------------------------------------------

test("prune drops stale git metadata and is a no-op on jj", async () => {
  // A crashed creation leaves a registration with no directory behind it. git keeps that as an
  // entry in its own administrative directory, so `worktree prune` is the remedy. jj has no such
  // metadata (a stale registration is removed by name with `workspace forget`), and a mutating git
  // command in a jj checkout is the one thing this module never runs — so the jj answer is to do
  // nothing at all, without even asking git.
  const git = fakeExec({ ...gitCheckout("/r"), [GIT_PRUNE]: { code: 0 } });
  await prune(git.exec, "/r");
  assert.deepEqual(lines(git.calls), [JJ_ROOT, GIT_TOPLEVEL, GIT_PRUNE]);
  assert.equal(call(git.calls, GIT_PRUNE).cwd, "/r");

  const jj = fakeExec(jjCheckout("/r"));
  await prune(jj.exec, "/r");
  assert.deepEqual(lines(jj.calls), [JJ_ROOT, GIT_TOPLEVEL]);
});

test("a prune that git refused is an error naming the command, not a silent success", async () => {
  // Best-effort callers swallow this; the verb itself must not pretend it pruned anything.
  const { exec } = fakeExec({ ...gitCheckout("/r"), [GIT_PRUNE]: { code: 128, stderr: "fatal: nope" } });
  await assert.rejects(
    () => prune(exec, "/r"),
    (error) => error instanceof VcsError && error.verb === "prune" && /fatal: nope/.test(error.message),
  );
});

// ---------------------------------------------------------------------------------------------
// workspace.new — a failed provisioning takes the copy back down
// ---------------------------------------------------------------------------------------------

/**
 * A table for "create a copy of /r at `dir`, then provision it". The teardown that follows a
 * failed install runs *inside the copy*, and a table entry is keyed by the command line alone — so
 * the two probes whose answer depends on where they run are getters switched by `created`, which
 * the add turns on. Same trick the colocation tests use.
 */
function createThenTeardown(dir, extra) {
  const state = { created: false };
  const table = {
    [JJ_ROOT]: JJ_ABSENT,
    get [GIT_TOPLEVEL]() {
      return { code: 0, stdout: `${state.created ? dir : "/r"}\n` };
    },
    get [GIT_STATUS]() {
      return { code: 0, stdout: state.created ? (extra.copyDirty ?? "") : "" };
    },
    get [`git --no-optional-locks worktree add --detach ${dir} HEAD`]() {
      state.created = true;
      return { code: 0 };
    },
    // The copy is a linked worktree of the repository whose main checkout is `/main`, which is
    // where the failed provisioning's teardown runs from.
    [GIT_COMMON_DIR]: { code: 0, stdout: "/main/.git\n" },
    [`git --no-optional-locks worktree remove --force ${dir}`]: { code: 0 },
    "git --no-optional-locks worktree prune": { code: 0 },
    "npm ci": extra.install,
  };
  return { state, table };
}

test("a provisioning failure removes the copy it just created, and reports the install", async (t) => {
  // A half-installed copy is unusable and still registered: the caller would be told to fix a
  // lockfile while a workspace they never asked to keep sits on disk, and the next create for the
  // same directory would fail on "already exists" for a reason they cannot see. So the teardown is
  // attempted, and the error that reaches the caller is still the install's.
  const dir = tree(t, { "package.json": "{}", "package-lock.json": "" });
  const { table } = createThenTeardown(dir, {
    install: { code: TIMEOUT_EXIT, stderr: "npm notice: still resolving" },
  });
  const { exec, calls } = fakeExec(table);

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /npm ci in \. failed/.test(error.message) &&
      // The bound that produced it is named: without it the stderr reads as an ordinary failure.
      /exited 124/.test(error.message) &&
      // The removal happened, so the error claims nothing was left behind.
      !/left behind/.test(error.message),
  );
  assert.equal(
    lines(calls).some((line) => /worktree remove --force/.test(line)),
    true,
    `the copy must be taken back down: ${lines(calls).join(" | ")}`,
  );
});

test("a copy that cannot be removed is named in the error rather than left silently", async (t) => {
  // The teardown can fail too — a partial install is work the dirty guard refuses to throw away.
  // The install's failure is still the actionable one, so it is not replaced; the surviving copy is
  // appended to it, because a workspace nobody knows about is worse than a failed command.
  const dir = tree(t, { "package.json": "{}", "package-lock.json": "" });
  const { table } = createThenTeardown(dir, {
    install: { code: TIMEOUT_EXIT, stderr: "" },
    copyDirty: "?? node_modules/\n",
  });
  const { exec } = fakeExec(table);

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir }),
    (error) =>
      error instanceof VcsError &&
      /npm ci in \. failed/.test(error.message) &&
      new RegExp(`the workspace at ${dir} could not be removed either and was left behind`).test(
        error.message,
      ),
  );
});

// ---------------------------------------------------------------------------------------------
// workspace.new — the parent directory
// ---------------------------------------------------------------------------------------------

/** Whether a usable jj is on PATH; a missing one skips the real-binary test out loud. */
async function probeJj() {
  const result = await nodeExec("jj", ["--version"], { cwd: realpathSync(tmpdir()) });
  return result.code === 0;
}

/**
 * The caller names `<checkout>/.workspaces/<name>`, and that parent is never there on a first run.
 *
 * git's `worktree add` creates missing parents itself; jj's `workspace add` does not — it exits 1
 * with `Cannot access <dir>: No such file or directory` (measured, jj 0.47.1) — so the module makes
 * the parent before it asks either VCS to create anything. Without that, the isolation skill's own
 * default directory fails on jj, and so does every per-item workspace a wave creates.
 *
 * Nothing here can be faked: the failure is jj's own answer to a missing directory, and a
 * `fakeExec` table has no directory to miss. The tree is real, in `os.tmpdir()`, and built through
 * the real `nodeExec` — never in this repo.
 */
test("a jj workspace is created inside a parent directory that does not exist yet", async (t) => {
  if (!(await probeJj())) {
    console.log("SKIP: jj not installed - the parent-directory create needs the real jj");
    t.skip("jj not installed");
    return;
  }

  const root = mkdtempSync(join(realpathSync(tmpdir()), "pi-vcs-parent-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const init = await nodeExec("jj", ["git", "init", "--colocate"], { cwd: root });
  assert.equal(init.code, 0, `jj git init failed: ${init.stderr.trim()}`);
  // One commit, so `-r @-` has something to branch from — and so the source checkout is clean.
  writeFileSync(join(root, "f.txt"), "hi\n");
  const committed = await nodeExec("jj", ["commit", "-m", "first"], { cwd: root });
  assert.equal(committed.code, 0, `jj commit failed: ${committed.stderr.trim()}`);

  // Deliberately not created: this is what the skill's `dir` looks like on a first run.
  const dir = join(root, ".workspaces", "w1");
  assert.equal(existsSync(join(root, ".workspaces")), false, "the parent must not exist before the call");

  const info = await workspaceNew(nodeExec, { cwd: root, dir, provision: false });

  assert.equal(info.path, dir, "the copy is reported at the directory that was asked for");
  assert.equal(info.name, "w1", "the name defaults to the directory's last segment");
  assert.equal(existsSync(join(dir, "f.txt")), true, "the copy holds the committed tree");
  const listed = await nodeExec("jj", ["workspace", "list", "-T", 'name ++ "\\t" ++ root ++ "\\n"'], {
    cwd: root,
  });
  assert.equal(listed.code, 0, `jj workspace list failed: ${listed.stderr.trim()}`);
  assert.match(listed.stdout, /(^|\n)w1\t/, `the new workspace must be registered: ${listed.stdout}`);
});

test("a parent directory that cannot be created is a refusal, not a crashed tool", async (t) => {
  // The mkdir is this module's own work, so its failure has to arrive the way every other refusal
  // does: a `VcsError` the tool turns into a result. Raised raw, it would reach the model as a
  // crashed tool with the message discarded. A file where the parent belongs makes mkdir fail on
  // every platform, without depending on permissions.
  const root = tree(t, { blocker: "not a directory\n" });
  const { exec, calls } = fakeExec(gitCheckout("/r"));

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir: join(root, "blocker", "w1"), provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /could not be created/.test(error.message) &&
      // No copy was made, so the message must not send the caller to remove one — and it must not
      // promise "nothing was left behind" either: a recursive mkdir can fail partway.
      /so no workspace was created/.test(error.message) &&
      !/nothing was left behind/.test(error.message) &&
      // The underlying failure is kept: it is what says *why* the directory could not be made.
      // (Which errno a file-in-the-way produces is the platform's business: macOS says EEXIST,
      // Linux ENOTDIR, so the assertion is that an errno and its text survive.)
      /\((EEXIST|ENOTDIR|EACCES): [^)]+\)/.test(error.message),
    "a parent that cannot be created must be a named refusal",
  );
  assertNoMutation(calls);
});
