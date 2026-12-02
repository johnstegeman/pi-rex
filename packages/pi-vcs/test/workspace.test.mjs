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
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TIMEOUT_EXIT, VcsError, workspaceNew, workspaceRm } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
// The template text reaches jj with the backslash escapes intact (there is no shell in the way),
// so jj's own template parser is what turns "\t" into a tab.
const JJ_WORKSPACES = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/**
 * A `git worktree list --porcelain` body: one `worktree` line per entry, entries blank-separated.
 * The first entry is the main worktree, which is how git itself orders the list.
 */
function worktrees(entries) {
  return entries
    .map((entry) => {
      if (entry.bare) return `worktree ${entry.path}\nbare\n`;
      const head = entry.head ?? "1111111111111111111111111111111111111111";
      return `worktree ${entry.path}\nHEAD ${head}\nbranch refs/heads/${entry.branch ?? "main"}\n`;
    })
    .join("\n");
}

/** A plain git checkout at `root`, optionally holding uncommitted work. */
function gitCheckout(root, { dirty = "" } = {}) {
  return {
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: `${root}\n` },
    [GIT_STATUS]: { code: 0, stdout: dirty },
  };
}

/**
 * A jj checkout at `root`: colocated (so both probes answer the same root), clean unless `dirty`
 * says otherwise, and with git's view of the worktrees at `gitWorktrees`.
 */
function jjCheckout(root, { dirty = "", gitWorktrees = [{ path: root }] } = {}) {
  return {
    [JJ_ROOT]: { code: 0, stdout: `${root}\n` },
    [GIT_TOPLEVEL]: { code: 0, stdout: `${root}\n` },
    [JJ_DIFF]: { code: 0, stdout: dirty },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees(gitWorktrees) },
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

test("a dirty source checkout is refused, naming commit and from", async () => {
  // The message is the whole remedy: the caller has one command to run (`vcs.commit`) or one
  // argument to pass (`from`), and a refusal that did not name them would cost a round trip.
  const { exec, calls } = fakeExec(gitCheckout("/r", { dirty: " M a.ts\n" }));

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/r", dir: "/tmp/x", provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /refusing to create a workspace from a dirty tree/.test(error.message) &&
      /commit/.test(error.message) &&
      /\bfrom\b/.test(error.message),
    "a dirty source must be refused with the remedy in the message",
  );
  assertNoMutation(calls);
});

test("the dirty guard runs before the linked-worktree guard", async () => {
  // Both guards would fire in this shape. The order is part of the contract (Task 9 depends on it):
  // the reason a workspace is refused should be the work the caller can commit, not the shape of
  // the checkout — and `git worktree list` is never even read.
  const linked = jjCheckout("/w/feat", { dirty: "a.ts\n", gitWorktrees: [{ path: "/w" }, { path: "/w/feat" }] });
  const { exec, calls } = fakeExec(linked);

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false }),
    /refusing to create a workspace from a dirty tree/,
  );
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_WORKTREES),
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
  // correct (one repository, one store). The table has no `worktree list` entry, so a git checkout
  // that consulted it would throw — this also pins that the guard costs git no probe.
  const { exec, calls } = fakeExec({
    ...gitCheckout("/w/feat"),
    "git --no-optional-locks worktree add --detach /tmp/x HEAD": { code: 0 },
  });

  assert.equal((await workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false })).vcs, "git");
  assert.deepEqual(
    lines(calls).filter((line) => line === GIT_WORKTREES),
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

test("a jj workspace is never created from a linked git worktree", async () => {
  // Two repositories over one store: the jj repo lives in the linked worktree while its git store
  // belongs to the primary, so a new workspace would be registered against the wrong one. The
  // error names the primary, because that is where the caller has to run instead.
  const { exec, calls } = fakeExec(
    jjCheckout("/w/feat", { gitWorktrees: [{ path: "/w" }, { path: "/w/feat", branch: "feat" }] }),
  );

  await assert.rejects(
    () => workspaceNew(exec, { cwd: "/w/feat", dir: "/tmp/x", provision: false }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /primary checkout/.test(error.message) &&
      error.message.includes("/w"),
    "a jj workspace may only be created from the primary checkout",
  );
  assertNoMutation(calls);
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
  // The reported line is the command's first two words, which hides `--frozen-lockfile`-style
  // flags on some installs — so the summary says the installs were frozen, and a reader cannot
  // believe a lockfile was rewritten.
  assert.ok(
    info.notices.some((notice) => /frozen installs/.test(notice) && /npm ci in \./.test(notice)),
    `the summary must say the installs were frozen: ${JSON.stringify(info.notices)}`,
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
    jjCheckout("/w", { dirty: " M a.ts\n", gitWorktrees: [{ path: "/w" }] }),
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

test("removing a jj workspace forgets it before the directory goes", async () => {
  // Both halves are needed and the order matters: `forget` leaves the directory, and a directory
  // removed first would leave a stale registration behind. The getter observes the filesystem at
  // the moment `jj workspace forget` runs.
  const dir = mkdtempSync(join(tmpdir(), "pi-vcs-workspace-rm-"));
  // `rmSync` is what the module uses; if it never runs, the parent cleanup removes the tree.
  let existedWhenForgotten;
  const table = {
    ...jjCheckout(dir, { gitWorktrees: [{ path: "/primary" }, { path: dir, branch: "feat" }] }),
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
    ...gitCheckout("/w"),
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/primary" }, { path: "/w" }]) },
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
    ...jjCheckout(dir, { gitWorktrees: [{ path: "/primary" }, { path: dir }] }),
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
