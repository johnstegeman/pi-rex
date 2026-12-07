// Status: the checkout in one call — which VCS owns it, its root, the directory the work is based
// on, whether it holds uncommitted work, which workspace it is, and the name the work carries when
// one resolves.
//
// The shapes that have to come out right, because fifteen later tasks read these fields:
//   - a plain git checkout, where the base is the root itself;
//   - git's wrapper layout (`<root>/main` exists) and the linked-worktree shape this repo's own
//     checkouts are in, where `main` is a *sibling* and the base must be the main worktree — never
//     the feature checkout naming itself as its own base (Review Focus 3). The main checkout is
//     what the common git dir names, never a position in `git worktree list` — that order is not a
//     contract, and a repository with no `bare` entry read positionally makes the base the copy;
//   - a jj checkout whose workspace named `main` is the base, and a jj *secondary* workspace,
//     which is a linked git worktree of the primary, so its base is the primary — the jj side of
//     the same rule, and the one the real shapes test found (`fixtures/vcs-shapes.json`,
//     `jj-workspace`) — except in the one shape git's answer is about another repository, where
//     `base` may not leave the checkout at all;
//   - the name that does not resolve (a detached git HEAD, work nobody committed, a commit carrying
//     several bookmarks) is omitted, not faked.
//
// Two invariants are asserted on every case: each git read carries `--no-optional-locks` (in a jj
// checkout git is read-only), and a probe that never answered — a timeout, a command that could
// not be started — is an error, never an empty answer. A `dirty: false` derived from a timed-out
// probe would be a lie the teardown guard and the implementer prompts would act on.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TIMEOUT_EXIT, VcsError, status } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";
import { withNeutralCwd } from "./helpers/neutral-cwd.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
// The one answer to "which checkout is the main one": every worktree of a repository shares the
// common git dir, whose parent is the main checkout. `.git` is the relative answer a main
// checkout gives; a linked worktree is answered with the absolute path, so both shapes are
// spelled out per case rather than assumed.
const GIT_COMMON_DIR = "git --no-optional-locks rev-parse --git-common-dir";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
const GIT_BRANCH = "git --no-optional-locks symbolic-ref --short HEAD";
// The template text reaches jj with the backslash escapes intact (there is no shell in the way),
// so jj's own template parser is what turns "\t" into a tab.
const JJ_WORKSPACES = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
// The one read template every jj question here goes through: a revision's commit id, whether the
// commit is empty, and the bookmarks that name it. All three are asked in one go because every
// question status has about a commit needs two of them — a bare `bookmarks` read cannot say whether
// `@` is an empty working copy, so it could not tell "on a commit" from "holding work nobody",
// and a `commit_id ++ empty` read could not say which name the checkout carries.
const jjFacts = (rev) => `jj log --no-graph -r ${rev} -T commit_id ++ " " ++ empty ++ " " ++ bookmarks ++ "\\n"`;
// Commit ids as jj prints them — 40 hex characters, which is what the reader validates before it
// believes anything it read. Named by role, because the whole point of several cases below is
// which commit a name was read *from*.
const AT_ID = "a".repeat(40);
const TIP_ID = "b".repeat(40);
const BASE_AT_ID = "c".repeat(40);
const BASE_TIP_ID = "d".repeat(40);

/** A `git worktree list --porcelain` body: one `worktree` line per entry, entries blank-separated. */
function worktrees(entries) {
  return entries
    .map((entry) => {
      if (entry.bare) return `worktree ${entry.path}\nbare\n`;
      const head = entry.head ?? "1111111111111111111111111111111111111111";
      return `worktree ${entry.path}\nHEAD ${head}\nbranch refs/heads/${entry.branch ?? "main"}\n`;
    })
    .join("\n");
}

/** Every git invocation is a read that takes no index lock. */
function assertGitReadOnly(calls) {
  const git = lines(calls).filter((line) => line.startsWith("git "));
  assert.ok(git.length > 0, "no git call was recorded, so the read-only invariant is unverified");
  for (const line of git) {
    assert.ok(line.startsWith("git --no-optional-locks "), `git invocation must be --no-optional-locks: ${line}`);
  }
}

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

test("plain git: base is the root, worktree is the root path, ref is HEAD's branch", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "main\n" },
  });
  assert.deepEqual(await status(exec, "/r"), {
    vcs: "git",
    root: "/r",
    base: "/r",
    dirty: false,
    worktree: "/r",
    notices: [],
    ref: "main",
  });
  assertGitReadOnly(calls);
});

test("status carries the notice when a parent jj repo covers this checkout", async () => {
  // The nested-root signal is the only hint that a parent `.jj` exists; a caller of status must not
  // have to call detect as well to see it.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p/repo\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/p/repo" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "main\n" },
  });
  assert.deepEqual(await status(exec, "/p/repo"), {
    vcs: "git",
    root: "/p/repo",
    base: "/p/repo",
    dirty: false,
    worktree: "/p/repo",
    notices: ["a parent jj repo at /p covers this checkout; using git for /p/repo"],
    ref: "main",
  });
});

test("probed from a subdirectory, every status read runs at the root", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "main\n" },
  });
  const result = await status(exec, "/r/sub");
  assert.equal(result.root, "/r");
  // Two facts, not a call count: both probes run where the caller stands — detection compares the
  // two probe roots, which only means something if both start from the same directory — and every
  // read status makes after them belongs to the root, or two of them would be answering about
  // different directories.
  const probes = [JJ_ROOT, GIT_TOPLEVEL];
  for (const line of probes) {
    const probe = calls.find((call) => call.line === line);
    assert.equal(probe?.cwd, "/r/sub", `${line} must probe where the caller stands`);
  }
  const reads = calls.filter((call) => !probes.includes(call.line));
  assert.ok(reads.length > 0, "status made no read at all, so this assertion would be vacuous");
  for (const call of reads) assert.equal(call.cwd, "/r", `${call.line} must read at the root`);
});

test("the two list parsers read their own text, blank lines or not", async () => {
  // Named parsers, tested without a checkout: the base rule depends on reading these two lists
  // exactly, and a blank line is not the only thing that can separate them.
  const { parseGitWorktreeList, parseJjWorkspaceList } = await import("../src/status.ts");
  assert.deepEqual(parseGitWorktreeList("worktree /w\nbare\n"), [{ path: "/w", bare: true }]);
  // `branch <ref>` is kept: `land` merges where `main` is checked out, which is a fact only this
  // line carries — a bare repository has no work tree for a merge to run in.
  assert.deepEqual(parseGitWorktreeList("worktree /w\nHEAD 1\nbranch refs/heads/main\nlocked\n"), [
    { path: "/w", branch: "refs/heads/main" },
  ]);
  assert.deepEqual(parseGitWorktreeList("worktree /w\nbare\nworktree /w/feat\nHEAD 2\n"), [
    { path: "/w", bare: true },
    { path: "/w/feat" },
  ]);
  assert.deepEqual(parseGitWorktreeList(""), []);
  assert.deepEqual(parseJjWorkspaceList("default\t/r\nmain\t/r/main\n"), [
    { name: "default", path: "/r" },
    { name: "main", path: "/r/main" },
  ]);
  assert.deepEqual(parseJjWorkspaceList(""), []);
});

test("git wrapper: a checkout at <main>/main is based on the main worktree", async () => {
  // The wrapper layout rex-config has: the repository is /w, and the checkout in use is /w/main.
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w/main\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w" }, { path: "/w/main", branch: "feat" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  const result = await status(exec, "/w/main");
  assert.equal(result.root, "/w/main");
  assert.equal(result.base, "/w");
  assert.equal(result.worktree, "/w/main");
});

test("the wrapper case of that rule: a workspace at <root>/main is the base", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w" }, { path: "/w/main", branch: "main" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  const result = await status(exec, "/w");
  assert.equal(result.base, "/w/main", "a workspace at <root>/main outranks the root itself");
});

test("a linked worktree is based on the main checkout, never on itself", async () => {
  // This repo's own shape: the main checkout is a repository whose `core.bare` is set — which git
  // reports as a `bare` entry — and the feature checkout is a sibling. `<root>/main` never exists
  // here, so the main-checkout clause is the only one that can answer, and the answer must not be
  // the feature checkout (Review Focus 3): the common dir `/w/.git` names `/w`, whichever entry
  // git happens to list.
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w/feat\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w", bare: true }, { path: "/w/feat", branch: "feat" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  assert.deepEqual(await status(exec, "/w/feat"), {
    vcs: "git",
    root: "/w/feat",
    base: "/w",
    dirty: false,
    worktree: "/w/feat",
    notices: [],
    ref: "feat",
  });
});

test("the main worktree is the common dir's parent, not an entry's position or flag", async () => {
  // Same shape with the entries reversed, which git may do in a future version and a `worktree`
  // file layout can produce today. The top entry is now the feature checkout, so anything that
  // read the list positionally would name the copy as its own base; the `bare` flag is in the
  // table and is *still* not what decides — `/w/.git` is, which is the same answer for every
  // worktree of the repository.
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w/feat\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w/feat", branch: "feat" }, { path: "/w", bare: true }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  const result = await status(exec, "/w/feat");
  assert.equal(result.base, "/w");
  assert.equal(result.worktree, "/w/feat");
});

test("a reversed worktree list with no bare entry still resolves the base to the main checkout", async () => {
  // The shape the position rule got wrong: with no `bare` flag to find, "the main worktree" was
  // the top entry — the feature checkout itself — so `status.base` was the copy being worked in
  // and a landing run there would have folded the work into itself. The old code answered
  // /w/feat here; the common dir answers /w from every worktree of the repository, so neither
  // the flag nor the order can move it.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w/feat\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w/feat", branch: "feat" }, { path: "/w" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  const result = await status(exec, "/w/feat");
  assert.equal(result.base, "/w", "the base is where main lives, not the checkout being worked in");
  assert.equal(result.worktree, "/w/feat");
  assert.ok(
    lines(calls).includes(GIT_COMMON_DIR),
    `the main checkout must be read from the common dir: ${lines(calls).join(" | ")}`,
  );
});

test("jj: the workspace named main is the base, and worktree is this workspace's name", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\nmain\t/r/main\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    // `@-` is read too, because an empty unnamed `@` says nothing on its own: the work may carry a
    // name one commit below it. Here it carries none either, and no base read follows.
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  const result = await status(exec, "/r");
  assert.deepEqual(result, {
    vcs: "jj",
    root: "/r",
    base: "/r/main",
    dirty: false,
    worktree: "default",
    notices: [],
  });
  assert.equal("ref" in result, false, "a copy whose work carries no bookmark has no ref, not an empty one");
  assertGitReadOnly(calls);
});

test("a repository whose git dir is the repository is its own main checkout", async () => {
  // The other shape the common dir answers: a repository whose git dir *is* the repository — a
  // bare repository answers `.` — so the path itself is the main checkout, not its parent. Taking
  // the parent unconditionally would put this checkout's base one directory above the repository,
  // which on `land merge` is a directory outside the repository the work belongs to.
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/repo\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/repo" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat\n" },
  });
  assert.equal((await status(exec, "/repo")).base, "/repo", "the git dir *is* the main checkout here");
});

test("jj with only a default workspace: base is the root", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false work\n` },
  });
  assert.deepEqual(await status(exec, "/r"), {
    vcs: "jj",
    root: "/r",
    base: "/r",
    dirty: false,
    worktree: "default",
    notices: [],
    ref: "work",
  });
});

test("a jj secondary workspace is based on its primary, never on itself", async () => {
  // The jj half of Review Focus 3. `jj workspace add --colocate` creates a linked git worktree of
  // the primary, so the common dir answers the primary workspace's checkout — and the workspace's
  // own root is not where `main` lives. Found by the real shapes test (`fixtures/vcs-shapes.json`):
  // without this clause a jj workspace named itself as its own base.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/w/feat\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w/feat\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/w" }, { path: "/w/feat", branch: "feat" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/w\nfeat\t/w/feat\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  assert.deepEqual(await status(exec, "/w/feat"), {
    vcs: "jj",
    root: "/w/feat",
    base: "/w",
    dirty: false,
    worktree: "feat",
    notices: [],
  });
  assertGitReadOnly(calls);
});

test("the nested-jj shape never resolves its base outside the checkout", async () => {
  // `colocated: false` is exactly one shape: a jj repo git does not see, nested inside a git repo.
  // There the common dir belongs to the *enclosing* repository, so git's answer is that repository's
  // main worktree — a base outside this checkout, which on jj is a merge destination nobody asked
  // for (`land merge` would fold the work into an unrelated repo). The table carries that answer on
  // purpose, so a read of it is visible: this case fails loudly instead of passing because git was
  // never asked. The base may only be the checkout itself.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/p/repo\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/p\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/p/.git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/p/repo\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false work\n` },
  });
  const result = await status(exec, "/p/repo");
  assert.equal(result.base, "/p/repo", "the base may not be the git repo that merely covers this checkout");
  assert.deepEqual(result.notices, ["the git repo at /p above this checkout; using jj for /p/repo"]);
  assert.equal(
    lines(calls).includes(GIT_COMMON_DIR),
    false,
    `git is not asked which checkout is main here, because its answer is about /p: ${lines(calls).join(" | ")}`,
  );
});

test("a jj checkout inside a git worktree of a bare wrapper: no jj read runs outside it", async () => {
  // The wrapper layout this repo and pi-garnish are both in: /w is a git repository (a bare one
  // with `main` as a linked worktree), and `jj git init` ran *inside* /w/main — so /w/main/.git is
  // a file naming /w/.git/worktrees/main, the common dir answers /w, and /w holds no .jj and no
  // working copy. Every jj command run there exits 1 with "There is no jj repo in .".
  //
  // The shape shows up in the ordinary fresh state — an empty, unnamed @ — because that is what
  // sends `workName` to the base for its head. jj's own workspace list is the authority: the only
  // workspace is this checkout, so `main` lives here and the base is the root, never the wrapper
  // one directory above it. The table answers the wrapper the way the real one does, so a base
  // that regressed to /w would fail here with the message a user would see.
  const wrapper = {
    [jjFacts("@")]: { code: 1, stderr: 'Error: There is no jj repo in "."' },
  };
  const { exec, calls } = routedExec({
    "/w/main": {
      [JJ_ROOT]: { code: 0, stdout: "/w/main\n" },
      [GIT_TOPLEVEL]: { code: 0, stdout: "/w/main\n" },
      [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
      [JJ_WORKSPACES]: { code: 0, stdout: "main\t/w/main\n" },
      [JJ_DIFF]: { code: 0, stdout: "" },
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false main\n` },
    },
    "/w": wrapper,
  });
  const result = await status(exec, "/w/main");
  assert.deepEqual(result, {
    vcs: "jj",
    root: "/w/main",
    base: "/w/main",
    dirty: false,
    worktree: "main",
    notices: [],
  });
  assert.equal("ref" in result, false, "the copy sits on the base's own head, so the name is the base's");
  assert.equal(
    calls.some((call) => call.cwd === "/w"),
    false,
    `no command may run in the wrapper, which is not a jj checkout: ${lines(calls).join(" | ")}`,
  );
  assertGitReadOnly(calls);
});

test("jj: a workspace list that does not contain this root is an error, not a guessed name", async () => {
  // `worktree` is what teardown hands to `jj workspace forget`, so a name resolved to the wrong
  // workspace would forget somebody else's work. Say what was seen and stop.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/somewhere-else\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  await assert.rejects(
    () => status(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "status" &&
      /\/r\b/.test(error.message) &&
      /somewhere-else/.test(error.message),
  );
});

test("a detached git HEAD omits the ref", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    // `git symbolic-ref` exits 1 on a detached HEAD: that is the answer "there is no branch".
    [GIT_BRANCH]: { code: 1, stderr: "fatal: ref HEAD is not a symbolic ref" },
  });
  const result = await status(exec, "/r");
  assert.equal(result.ref, undefined);
  assert.equal("ref" in result, false, "an unresolved name is omitted, not set to undefined");
});

test("symbolic-ref: only \"not a symbolic ref\" means no branch", async () => {
  const table = (branch) => ({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: branch,
  });
  // Exit 1, "ref HEAD is not a symbolic ref", is a detached HEAD — the one honest way to say
  // "there is no branch". A bare repository and an unborn branch are not that: both print a branch
  // name and exit 0.
  const detached = fakeExec(table({ code: 1, stderr: "fatal: ref HEAD is not a symbolic ref" }));
  assert.equal("ref" in (await status(detached.exec, "/r")), false);
  // 128 means git could not read the repository. Calling that "no branch" would print a merge
  // recipe for a branch that exists, so it is a failed read like any other failure.
  for (const failure of [
    { code: 128, stderr: "fatal: not a git repository (or any of the parent directories)" },
    { code: 2, stderr: "fatal: bad config line 1" },
  ]) {
    const { exec } = fakeExec(table(failure));
    await assert.rejects(
      () => status(exec, "/r"),
      (error) =>
        error instanceof VcsError &&
        error.verb === "status" &&
        new RegExp(`exited ${failure.code}`).test(error.message) &&
        error.message.includes(failure.stderr),
      `exit ${failure.code} is a failed read, not "no branch"`,
    );
  }
});

test("dirty is true when git status --porcelain has anything in it", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: " M src/a.ts\n?? src/b.ts\n" },
    [GIT_BRANCH]: { code: 0, stdout: "main\n" },
  });
  assert.equal((await status(exec, "/r")).dirty, true);
});

test("dirty is true when jj diff --name-only has anything in it", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "src/a.ts\n" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  assert.equal((await status(exec, "/r")).dirty, true);
});

test("a git read that failed is an error naming the command and its exit code", async () => {
  // An ordinary failure, not a timeout: git refused to answer, and the message has to carry which
  // command, which exit code and git's own words, or the reader cannot tell what went wrong.
  for (const probe of [GIT_WORKTREES, GIT_COMMON_DIR, GIT_STATUS]) {
    const { exec } = fakeExec({
      [JJ_ROOT]: JJ_ABSENT,
      [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
      [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
      [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
      [probe]: { code: 128, stderr: "fatal: not a git repository" },
    });
    await assert.rejects(
      () => status(exec, "/r"),
      (error) =>
        error instanceof VcsError &&
        error.verb === "status" &&
        error.message.includes(probe) &&
        /exited 128/.test(error.message) &&
        /fatal: not a git repository/.test(error.message),
      `${probe} exiting non-zero must throw, not be read as a clean answer`,
    );
  }
});

test("jj: a workspace named main is the base wherever it lives", async () => {
  // The name is the rule, not the path: jj workspaces can live anywhere, and `<root>/main` is only
  // the layout people usually choose.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\nmain\t/elsewhere/main\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  assert.equal((await status(exec, "/r")).base, "/elsewhere/main");
});

test("jj probed from a subdirectory: reads at the root and names the workspace", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  const result = await status(exec, "/r/sub");
  assert.equal(result.root, "/r");
  assert.equal(result.base, "/r");
  assert.equal(result.worktree, "default");
  const probes = [JJ_ROOT, GIT_TOPLEVEL];
  assert.deepEqual(
    calls.filter((call) => probes.includes(call.line)).map((call) => call.cwd),
    ["/r/sub", "/r/sub"],
  );
  for (const call of calls.filter((call) => !probes.includes(call.line))) {
    assert.equal(call.cwd, "/r", `${call.line} must read at the root`);
  }
});

test("a git probe that timed out is an error, never an empty answer", async () => {
  for (const probe of [GIT_WORKTREES, GIT_COMMON_DIR, GIT_STATUS, GIT_BRANCH]) {
    const { exec } = fakeExec({
      [JJ_ROOT]: JJ_ABSENT,
      [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
      [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
      [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
      [probe]: { code: TIMEOUT_EXIT, stderr: "" },
    });
    await assert.rejects(
      () => status(exec, "/r"),
      (error) =>
        error instanceof VcsError && error.verb === "status" && /timed out/.test(error.message) && error.message.includes(probe),
      `${probe} returning a timeout must throw, not be read as "nothing to report"`,
    );
  }
});

test("a jj probe that timed out is an error, never an empty answer", async () => {
  // Every jj read that can answer "no name" is here: a timeout in any of them must throw rather
  // than leave the field it answers for looking like an honest absence.
  for (const probe of [GIT_COMMON_DIR, JJ_WORKSPACES, JJ_DIFF, jjFacts("@"), jjFacts("@-")]) {
    const { exec } = fakeExec({
      [JJ_ROOT]: { code: 0, stdout: "/r\n" },
      [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
      [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
      [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
      [JJ_DIFF]: { code: 0, stdout: "" },
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
      [probe]: { code: TIMEOUT_EXIT, stderr: "" },
    });
    await assert.rejects(
      () => status(exec, "/r"),
      (error) => error instanceof VcsError && error.verb === "status" && /timed out/.test(error.message),
    );
  }
});

test("a jj diff that fails is an error naming the command and its exit code", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 2, stderr: "error: unexpected argument '--name-only'" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false\n` },
  });
  await assert.rejects(
    () => status(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "status" &&
      /jj diff --from @- --to @ --name-only/.test(error.message) &&
      /exited 2/.test(error.message) &&
      /unexpected argument '--name-only'/.test(error.message),
  );
});

test("status defaults to the current directory", async () => {
  // The current directory is lent by the helper rather than inherited: an absent `where` has to
  // mean "here", and it is detection — not the test — that asks the filesystem whether "here"
  // holds a `.jj`. Run this suite from a jj checkout, as in this repo's own workspace, and the
  // inherited directory answers that question with a checkout the fixture never described. The
  // helper lends a fresh empty temp directory, so the assertion is about the default and not
  // about which checkout the machine happens to run the suite in.
  await withNeutralCwd(async () => {
    const { exec, calls } = fakeExec({
      [JJ_ROOT]: JJ_ABSENT,
      [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
      [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
      [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
    });
    assert.equal((await status(exec)).root, "/r");
    assert.equal(calls[0].cwd, process.cwd());
  });
});

// ---------------------------------------------------------------------------------------------
// ref: the name the work in this checkout carries, and every shape that has no single one
// ---------------------------------------------------------------------------------------------

/**
 * A cwd-aware `Exec` double: `routes[cwd][command line]`.
 *
 * Once the copy's `@-` carries a name, `status` asks **two** directories the same question — the
 * copy's `@`/`@-` and the base checkout's — and their answers are different commits. A table keyed
 * by the command line alone cannot tell the two apart, and one answer for both is precisely the
 * confusion the ref rule exists to prevent, so these cases route by directory.
 */
function routedExec(routes) {
  const calls = [];
  const exec = async (cmd, argv, opts) => {
    const line = [cmd, ...argv].join(" ");
    calls.push({ line, cwd: opts?.cwd });
    const hit = routes[opts?.cwd]?.[line];
    if (hit === undefined) throw new Error(`unexpected command in ${opts?.cwd}: ${line}`);
    return { code: 0, stdout: "", stderr: "", ...hit };
  };
  return { exec, calls };
}

/** The reads a jj checkout makes about its own directory, whatever `@` happens to be. */
function jjCheckout(root, base) {
  return {
    [JJ_ROOT]: { code: 0, stdout: `${root}\n` },
    [GIT_TOPLEVEL]: { code: 0, stdout: `${root}\n` },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: base }, { path: root, branch: "feature" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: `${base}/.git\n` },
    [JJ_WORKSPACES]: { code: 0, stdout: `default\t${base}\ncopy\t${root}\n` },
    [JJ_DIFF]: { code: 0, stdout: "" },
  };
}

test("jj: a checkout whose @ carries a bookmark reports that bookmark as the ref", async () => {
  // `jj edit main` is the jj-idiomatic way to be on main: `@` **is** main, so the name is read from
  // `@` itself. A non-empty `@` is the ordinary case here — it is main's own commit — and it must not
  // make the name look absent. There is no `@-` entry in the table: a read of it fails the test.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false main\n` },
  });
  const result = await status(exec, "/r");
  assert.equal(result.ref, "main", "the bookmark @ carries is the name the work carries");
  assert.ok("ref" in result, "the name is reported even though @ is not empty");
});

test("jj: an empty @ takes its name from @- when that commit is not the base's head", async () => {
  // The shape `commit` leaves behind in an isolated copy: the working copy is empty and the bookmark
  // it set is on `@-`. Reading `@` alone would call named work unnamed; reading `@-` without
  // comparing it to the base would report the base's own name (see the next two cases).
  const { exec } = routedExec({
    "/w": {
      ...jjCheckout("/w", "/main"),
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false feat-x\n` },
    },
    "/main": {
      [jjFacts("@")]: { code: 0, stdout: `${BASE_AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${BASE_TIP_ID} false main\n` },
    },
  });
  const result = await status(exec, "/w");
  assert.equal(result.base, "/main", "the case is only meaningful with a base that is not the root");
  assert.equal(result.ref, "feat-x", "the bookmark one commit below an empty @ names the work");
  assert.deepEqual(result.notices, [], "an unambiguous name needs no notice");
});

test("jj: a copy that has committed nothing never reports the base's own name", async () => {
  // The trap the `@-` read walks into: a fresh copy's `@-` is the base's head, so it carries the
  // base's bookmark. Reporting it would fold and publish the base's work under the base's name,
  // which is the failure this id comparison exists for — and it is not a notice, it is silence.
  const { exec, calls } = routedExec({
    "/w": {
      ...jjCheckout("/w", "/main"),
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${BASE_TIP_ID} false main\n` },
    },
    "/main": {
      [jjFacts("@")]: { code: 0, stdout: `${BASE_AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${BASE_TIP_ID} false main\n` },
    },
  });
  const result = await status(exec, "/w");
  assert.equal("ref" in result, false, "the base's head is the base's work, not this copy's");
  assert.ok(
    calls.some((call) => call.cwd === "/main" && call.line === jjFacts("@")),
    `the comparison has to read the base checkout: ${lines(calls).join(" | ")}`,
  );
});

test("jj: work nobody committed has no name to report", async () => {
  // A non-empty `@` carrying no bookmark is uncommitted work: `@-` is somebody else's commit, and a
  // name read from it would report work in progress under a name it does not have. There is no `@-`
  // entry here, so a read of it fails the test.
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: worktrees([{ path: "/r" }]) },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "a.ts\n" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false\n` },
  });
  const result = await status(exec, "/r");
  assert.equal(result.dirty, true, "the case is only meaningful with work in the checkout");
  assert.equal("ref" in result, false, "uncommitted work carries no name");
});

test("jj: a commit carrying two bookmarks reports no ref and names both candidates", async () => {
  // "No name" and "two names" are different facts, and a caller about to land under one has to know
  // which it is: picking the alphabetically first is a choice this read may not make.
  const { exec } = routedExec({
    "/w": {
      ...jjCheckout("/w", "/main"),
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${TIP_ID} false item-a item-b\n` },
    },
    "/main": {
      [jjFacts("@")]: { code: 0, stdout: `${BASE_AT_ID} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${BASE_TIP_ID} false main\n` },
    },
  });
  const result = await status(exec, "/w");
  assert.equal("ref" in result, false, "two bookmarks name no single ref");
  assert.equal(result.notices.length, 1, `one notice, naming the ambiguity: ${result.notices.join(" | ")}`);
  assert.match(result.notices[0], /carries 2 bookmarks/);
  assert.match(result.notices[0], /item-a, item-b/);
});
