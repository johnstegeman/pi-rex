// The commit verb: the one write every task flow needs, and the bookmark that names the work.
//
// One measured fact shapes every test here. `jj commit -m` moves the work into a new commit, leaves
// the working copy at a new empty `@`, and from then on `git rev-parse HEAD` in that checkout equals
// the commit just made and `git status` is clean (verified on jj 0.47.1). That is what keeps the SDD
// range scripts (`git log A..B`, `git diff A..B`) unchanged for both VCSs. Its consequence is the
// invariant asserted below: in a jj checkout **only jj mutates**, so the jj path must issue no
// mutating git command at all — and a test that merely checked "the commit happened" would not
// notice one being added later.
//
// The second rule is the same one `reads.test.mjs` states: the exact argv is the contract, so every
// test names the whole command line it expects, in order where order carries meaning.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TIMEOUT_EXIT, VcsError, commit } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";

// git's commit is a sequence: stage everything, then record it. `--no-verify` is part of the pinned
// argv (see the plan's verified-argv block), not an accident of the test.
const GIT_ADD = "git --no-optional-locks add -A";
const GIT_COMMIT = "git --no-optional-locks commit --no-verify -m ship it";

// jj's commit is the single command whose aftermath is the invariant above; the bookmark names the
// commit it moved the work into (`@-`), so it can only be set after it.
const JJ_COMMIT = "jj commit -m ship it";
const JJ_BOOKMARK = "jj bookmark set pi-agent-abc -r @-";

// git's counterpart of the bookmark: a branch, which is what keeps the commit reachable once the
// checkout that recorded it is gone.
const GIT_BRANCH = "git --no-optional-locks branch pi-agent-abc";

const JJ_HEAD = 'jj log --no-graph -r @- -T commit_id ++ " " ++ change_id.short() ++ "\\n"';
const GIT_HEAD = "git --no-optional-locks rev-parse HEAD";

const NEW_ID = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const NEW_CHANGE = "knpqrstuvw";
const OLD_ID = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OLD_CHANGE = "zzzzzzzzzz";

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/** A git checkout at /r: the two detect probes answered, nothing else is in the table. */
function gitCheckout(extra) {
  return { [JJ_ROOT]: JJ_ABSENT, [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" }, ...extra };
}

/** A colocated jj checkout at /r. */
function jjCheckout(extra) {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    ...extra,
  };
}

/** The git commands that write VCS state — the ones a jj checkout must never see. */
function gitMutations(recorded) {
  return recorded.filter((line) => /^git --no-optional-locks (add|commit|branch)\b/.test(line));
}

test("commit on git stages everything, then commits without hooks, and returns the new head", async () => {
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  // The returned id is the commit the checkout is on after the verb ran, not the one it was on
  // before: `head` is read after both commands, and the value comes back unchanged.
  assert.deepEqual(await commit(exec, { where: "/r", message: "ship it" }), { vcs: "git", id: NEW_ID });

  const recorded = lines(calls);
  // Exactly these two, adjacent and in that order: staging a subset (or committing before staging)
  // would leave work out of the commit, and a third git write is a command nobody asked for.
  assert.deepEqual(gitMutations(recorded), [GIT_ADD, GIT_COMMIT]);
  assert.equal(
    recorded.indexOf(GIT_COMMIT),
    recorded.indexOf(GIT_ADD) + 1,
    `the commit must follow the staging step directly: ${recorded.join(" | ")}`,
  );
  for (const line of [GIT_ADD, GIT_COMMIT]) {
    assert.equal(calls.find((call) => call.line === line).cwd, "/r", `${line} runs at the root`);
  }
});

test("commit on a jj checkout runs jj commit and no mutating git command", async () => {
  const { exec, calls } = fakeExec(
    jjCheckout({
      [JJ_COMMIT]: {},
      [JJ_HEAD]: { code: 0, stdout: `${NEW_ID} ${NEW_CHANGE}\n` },
    }),
  );
  assert.deepEqual(await commit(exec, { where: "/r", message: "ship it" }), {
    vcs: "jj",
    id: NEW_ID,
    changeId: NEW_CHANGE,
  });

  const recorded = lines(calls);
  assert.ok(recorded.includes(JJ_COMMIT), `expected exactly ${JJ_COMMIT}, got ${recorded.join(" | ")}`);
  // The whole point of the verb: jj does the writing. A `git add`/`git commit` here would leave a
  // duplicate change in the log (the divergence the design doc measured), and the checkout would
  // then disagree with `git rev-parse HEAD` — the fact every range script relies on.
  assert.deepEqual(gitMutations(recorded), [], `a jj checkout must not be mutated through git: ${recorded.join(" | ")}`);
  // Stronger than "no add/commit": every git invocation at all is the read-only toplevel probe.
  for (const line of recorded.filter((each) => each.startsWith("git "))) {
    assert.equal(
      line,
      GIT_TOPLEVEL,
      `a jj checkout may only be read through git, and only with --no-optional-locks: ${line}`,
    );
  }
});

test("commit on jj sets the bookmark at @- after the commit", async () => {
  const { exec, calls } = fakeExec(
    jjCheckout({
      [JJ_COMMIT]: {},
      [JJ_BOOKMARK]: {},
      [JJ_HEAD]: { code: 0, stdout: `${NEW_ID} ${NEW_CHANGE}\n` },
    }),
  );
  const made = await commit(exec, { where: "/r", message: "ship it", bookmark: "pi-agent-abc" });
  // A jj bookmark names one commit and `bookmark set` updates it, so the requested name is the name
  // that exists afterwards — reported back the same way git's branch is.
  assert.deepEqual(made, { vcs: "jj", id: NEW_ID, changeId: NEW_CHANGE, ref: "pi-agent-abc" });

  const recorded = lines(calls);
  assert.ok(recorded.includes(JJ_BOOKMARK), `expected exactly ${JJ_BOOKMARK}, got ${recorded.join(" | ")}`);
  // After, not before: `jj commit` is what makes the work `@-`. Set first, the bookmark would name
  // the parent of the new commit — a different commit, and one the caller never asked to name.
  assert.ok(
    recorded.indexOf(JJ_BOOKMARK) > recorded.indexOf(JJ_COMMIT),
    `the bookmark must name the commit the verb just made: ${recorded.join(" | ")}`,
  );
  assert.deepEqual(gitMutations(recorded), []);
});

test("commit on git creates the branch the bookmark names, at the commit it just made", async () => {
  // Both VCSs honour the name, with their own object. On git that branch is not decoration: it is
  // the only thing that keeps the commit reachable once an isolated copy — the checkout that
  // recorded it — is removed.
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_BRANCH]: {},
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  const made = await commit(exec, { where: "/r", message: "ship it", bookmark: "pi-agent-abc" });

  // The created name comes back, because that is what the caller merges.
  assert.deepEqual(made, { vcs: "git", id: NEW_ID, ref: "pi-agent-abc" });

  const recorded = lines(calls);
  assert.deepEqual(gitMutations(recorded), [GIT_ADD, GIT_COMMIT, GIT_BRANCH]);
  // After the commit, and before the id is read: `git branch` names the checkout's HEAD, which is
  // the commit the two commands above made — and the branch must exist even if reading the id
  // fails afterwards, or the work would end up unnamed. (Not adjacent: naming is a verb of its own
  // and detects where it stands, so a read-only probe pair sits between the two writes.)
  const branchAt = recorded.indexOf(GIT_BRANCH);
  assert.ok(branchAt > recorded.indexOf(GIT_COMMIT), recorded.join(" | "));
  assert.ok(branchAt < recorded.indexOf(GIT_HEAD), recorded.join(" | "));
  assert.equal(calls.find((call) => call.line === GIT_BRANCH).cwd, "/r", "the branch is created at the root");
});

test("a branch name that is already taken gets a suffix, and the name created is returned", async (t) => {
  // A taken name is a previous run of the same agent, or a branch the developer already had.
  // Moving it would make work that branch holds unreachable, so the new commit gets its own name —
  // and the caller has to be told which one, or it merges nothing. The clock is pinned so the
  // suffix is knowable: the table double matches whole command lines.
  const NOW = 1_700_000_000_000;
  t.mock.method(Date, "now", () => NOW);
  const SUFFIXED = `git --no-optional-locks branch pi-agent-abc-${NOW}`;
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_BRANCH]: { code: 128, stderr: "fatal: a branch named 'pi-agent-abc' already exists" },
      [SUFFIXED]: {},
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  const made = await commit(exec, { where: "/r", message: "ship it", bookmark: "pi-agent-abc" });

  assert.equal(made.ref, `pi-agent-abc-${NOW}`);
  assert.deepEqual(
    lines(calls).filter((line) => / branch /.test(line)),
    [GIT_BRANCH, SUFFIXED],
    "the taken name is retried with a suffix, and the branch already there is left alone",
  );
  // Nothing force-moves a ref: the first branch is somebody else's work.
  assert.equal(lines(calls).some((line) => /branch -[fFmM]/.test(line)), false);
});

test("a branch that cannot be created at all is reported as partial success naming the remedy", async (t) => {
  // The commit is already recorded; retrying the verb would make a second one. The remedy is naming
  // this commit, so the message carries the branch command to run.
  const NOW = 1_700_000_000_000;
  t.mock.method(Date, "now", () => NOW);
  const { exec } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_BRANCH]: { code: 128, stderr: "fatal: not a git repository" },
      [`git --no-optional-locks branch pi-agent-abc-${NOW}`]: { code: 128, stderr: "fatal: not a git repository" },
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it", bookmark: "pi-agent-abc" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      /the commit was made, but no branch names it/.test(error.message) &&
      error.message.includes(`git branch pi-agent-abc-${NOW}`),
  );
});

test("commit on git without a bookmark creates no branch", async () => {
  // The ref is there because a caller asked for it. A plain commit is ordinary work in the
  // checkout the caller stands in — nothing is being torn down, so nothing needs naming.
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  assert.deepEqual(await commit(exec, { where: "/r", message: "ship it" }), { vcs: "git", id: NEW_ID });
  assert.deepEqual(gitMutations(lines(calls)), [GIT_ADD, GIT_COMMIT]);
});

test("commit returns the commit it just made, not the one the checkout was on", async () => {
  // A static table cannot tell "read before" from "read after", so each commit command flips the
  // head answer when it runs — the same trick the detection tests use for colocation.
  let jjCommitted = false;
  const jj = fakeExec(
    jjCheckout({
      get [JJ_COMMIT]() {
        jjCommitted = true;
        return {};
      },
      get [JJ_HEAD]() {
        return { code: 0, stdout: jjCommitted ? `${NEW_ID} ${NEW_CHANGE}\n` : `${OLD_ID} ${OLD_CHANGE}\n` };
      },
    }),
  );
  const jjHead = await commit(jj.exec, { where: "/r", message: "ship it" });
  assert.equal(jjHead.id, NEW_ID, "a jj commit reports @-, which is the commit it just made");
  assert.equal(jjHead.changeId, NEW_CHANGE);

  let gitCommitted = false;
  const git = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      get [GIT_COMMIT]() {
        gitCommitted = true;
        return {};
      },
      get [GIT_HEAD]() {
        return { code: 0, stdout: `${gitCommitted ? NEW_ID : OLD_ID}\n` };
      },
    }),
  );
  assert.deepEqual(await commit(git.exec, { where: "/r", message: "ship it" }), { vcs: "git", id: NEW_ID });
});

test("commit runs its commands at the root even when asked from a subdirectory", async () => {
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: {},
      [GIT_HEAD]: { code: 0, stdout: `${NEW_ID}\n` },
    }),
  );
  await commit(exec, { where: "/r/sub", message: "ship it" });
  // `git add -A` in a subdirectory stages that subdirectory and nothing else, which would commit
  // half the work while reporting success. Both probes run where the caller stands — detection
  // compares the two answers — and both mutations run at the root.
  assert.deepEqual(
    calls.filter((call) => [JJ_ROOT, GIT_TOPLEVEL].includes(call.line)).map((call) => call.cwd),
    ["/r/sub", "/r/sub", "/r/sub", "/r/sub"],
    "both detection probes run where the caller stands, on the first and the post-commit detect",
  );
  for (const line of [GIT_ADD, GIT_COMMIT]) {
    assert.equal(calls.find((call) => call.line === line).cwd, "/r", `${line} runs at the checkout root`);
  }
});

test("commit reports a failed jj commit, and does not claim nothing changed", async () => {
  const { exec } = fakeExec(
    jjCheckout({ [JJ_COMMIT]: { code: 1, stderr: "error: Commit failed: conflicting changes" } }),
  );
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      error.message.includes(JJ_COMMIT) &&
      /exited 1/.test(error.message) &&
      /conflicting changes/.test(error.message) &&
      // The read path's message promises "nothing was changed"; a mutating verbt must not.
      !/nothing was changed/.test(error.message),
  );
});

test("commit reports a git commit that failed after staging, naming the command", async () => {
  const { exec } = fakeExec(
    gitCheckout({
      [GIT_ADD]: {},
      [GIT_COMMIT]: { code: 1, stderr: "error: empty commit message" },
    }),
  );
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      error.message.includes(GIT_COMMIT) &&
      /exited 1/.test(error.message) &&
      /empty commit message/.test(error.message),
  );
});

test("commit refuses a commit that never answered, instead of reading it as a clean checkout", async () => {
  // 124 is "the command never answered", not "the commit failed politely": the message must name the
  // command and the code, and must not claim the checkout is unchanged.
  const { exec } = fakeExec(jjCheckout({ [JJ_COMMIT]: { code: TIMEOUT_EXIT, stderr: "" } }));
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      error.message.includes(JJ_COMMIT) &&
      /exited 124/.test(error.message),
  );
});

test("commit says which commit was made when only the bookmark failed", async () => {
  // Partial success is the case that must not read as total failure: retrying the verb would make a
  // second commit, and the caller would not know the first one exists. Naming the id makes the
  // message actionable — the bookmark can be set on it directly.
  const { exec } = fakeExec(
    jjCheckout({
      [JJ_COMMIT]: {},
      [JJ_BOOKMARK]: { code: 1, stderr: "error: invalid bookmark name" },
      [JJ_HEAD]: { code: 0, stdout: `${NEW_ID} ${NEW_CHANGE}\n` },
    }),
  );
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it", bookmark: "pi-agent-abc" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      error.message.includes(JJ_BOOKMARK) &&
      /was made/.test(error.message) &&
      error.message.includes(NEW_ID) &&
      error.message.includes("pi-agent-abc"),
  );
});

test("commit refuses a blank message before running anything", async () => {
  // The one input the two VCSs answer differently (measured): `git commit -m ""` aborts with
  // "empty commit message" after staging, while `jj commit -m ""` records a commit with no
  // description. A verb that exists to be one code path may not let that through — and an empty
  // table means any command at all would fail this test as "unexpected command".
  for (const message of ["", "   "]) {
    const { exec, calls } = fakeExec({});
    await assert.rejects(
      () => commit(exec, { where: "/r", message }),
      (error) =>
        error instanceof VcsError &&
        error.verb === "commit" &&
        /empty message/.test(error.message) &&
        !/nothing was changed/.test(error.message),
      `a blank message (${JSON.stringify(message)}) must be refused`,
    );
    assert.deepEqual(lines(calls), [], "nothing runs for a message that cannot be recorded");
  }
});

test("commit says the commit was made when only the id read failed", async () => {
  // The dangerous half-success: `git commit`/`jj commit` ran, then reading the id timed out. `head`'s
  // own no-answer message says "nothing was changed — retry, and allow the command more time", which
  // here is false and would make the caller commit a second time. So the read failure is re-thrown as
  // this verb's, saying the commit exists and pointing at vcs.head — never at a retry of commit.
  const { exec } = fakeExec(jjCheckout({ [JJ_COMMIT]: {}, [JJ_HEAD]: { code: TIMEOUT_EXIT, stderr: "" } }));
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      /was made/.test(error.message) &&
      /vcs\.head/.test(error.message) &&
      /do not retry commit/.test(error.message) &&
      !/nothing was changed/.test(error.message),
  );
});

test("commit names the read failure that could not give it an id, without the read's promise", async () => {
  // An answered-but-unusable head is the other way the read fails; it must be attributed to commit
  // too, and must still carry the reason (the command and what it answered).
  const { exec } = fakeExec(jjCheckout({ [JJ_COMMIT]: {}, [JJ_HEAD]: { code: 0, stdout: "\n" } }));
  await assert.rejects(
    () => commit(exec, { where: "/r", message: "ship it" }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "commit" &&
      /was made/.test(error.message) &&
      error.message.includes(JJ_HEAD) &&
      /not a commit id/.test(error.message) &&
      !/nothing was changed/.test(error.message),
  );
});
