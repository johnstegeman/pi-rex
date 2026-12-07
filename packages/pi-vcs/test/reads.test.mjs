// The three reads the rest of pi-rex builds ranges and prompts on: the changed paths, the commit
// the checkout is at, and the revision a range is measured from.
//
// Two rules shape this file:
//   - the exact argv is the contract (see the plan's verified-argv block), so every test names the
//     whole command line it expects — a dropped `--no-optional-locks`, a reordered probe or a
//     template that drifted would otherwise pass unnoticed;
//   - a probe that never answered (a timeout, a command that could not be started) is an error,
//     never an empty answer. `changed` returning `[]` because its diff timed out would report a
//     dirty checkout as clean, and `mergeBase` returning "" would make every range compare against
//     nothing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TIMEOUT_EXIT, VcsError, changed, head, mergeBase } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";
import { withNeutralCwd } from "./helpers/neutral-cwd.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";

const JJ_DIFF = "jj diff --from @- --to @ --name-only";
const GIT_STATUS = "git --no-optional-locks status --porcelain";

// The template text reaches jj with the backslash escapes intact (there is no shell in the way),
// so jj's own template parser is what turns "\n" into a newline.
const JJ_HEAD = 'jj log --no-graph -r @- -T commit_id ++ " " ++ change_id.short() ++ "\\n"';
const GIT_HEAD = "git --no-optional-locks rev-parse HEAD";

const JJ_MERGE_BASE =
  'jj log --no-graph -r heads(::@- & (trunk() | bookmarks("main"))) -T commit_id ++ "\\n"';
const GIT_VERIFY_ORIGIN_MAIN = "git --no-optional-locks rev-parse --verify --quiet origin/main";
const GIT_VERIFY_MAIN = "git --no-optional-locks rev-parse --verify --quiet main";
const GIT_MERGE_BASE_ORIGIN_MAIN = "git --no-optional-locks merge-base origin/main HEAD";
const GIT_MERGE_BASE_MAIN = "git --no-optional-locks merge-base main HEAD";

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

/** Every git invocation is a read that takes no index lock. */
function assertGitReadOnly(calls) {
  const git = lines(calls).filter((line) => line.startsWith("git "));
  assert.ok(git.length > 0, "no git call was recorded, so the read-only invariant is unverified");
  for (const line of git) {
    assert.ok(line.startsWith("git --no-optional-locks "), `git invocation must be --no-optional-locks: ${line}`);
  }
}

test("changed is empty on a clean jj checkout, and asks with the verified diff", async () => {
  const { exec, calls } = fakeExec(jjCheckout({ [JJ_DIFF]: { code: 0, stdout: "" } }));
  assert.deepEqual(await changed(exec, "/r"), []);
  // The exact argv, not "a jj diff ran": the from/to pair is what makes "@-" the comparison point,
  // and `--name-only` is what makes the output paths rather than a patch.
  assert.ok(lines(calls).includes(JJ_DIFF), `expected exactly ${JJ_DIFF}, got ${lines(calls).join(" | ")}`);
  assertGitReadOnly(calls);
});

test("changed strips the porcelain columns (git)", async () => {
  const { exec, calls } = fakeExec(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: " M a.ts\n?? b/c.md\n" } }));
  // The two status columns are bytes of positioning, not part of a path: " M" is "modified, not
  // staged" and "??" is untracked. A caller that received " M a.ts" would open a file that is not
  // there.
  assert.deepEqual(await changed(exec, "/r"), ["a.ts", "b/c.md"]);
  assert.ok(lines(calls).includes(GIT_STATUS));
  assertGitReadOnly(calls);
});

test("changed reads a git rename as the path the file now has", async () => {
  // Porcelain spells a rename `R  old -> new`; the column strip alone would leave "old -> new",
  // which is not a path any caller can open.
  const { exec } = fakeExec(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: "R  old.ts -> new.ts\n" } }));
  assert.deepEqual(await changed(exec, "/r"), ["new.ts"]);
});

test("changed reads at the root even when probed from a subdirectory", async () => {
  const { exec, calls } = fakeExec(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: " M a.ts\n" } }));
  await changed(exec, "/r/sub");
  // Both probes run where the caller stands (detection compares the two answers), and the read
  // itself belongs to the root — run in a subdirectory, git would still list the whole work tree,
  // which is why the cwd has to be asserted rather than inferred.
  assert.deepEqual(
    calls.filter((call) => [JJ_ROOT, GIT_TOPLEVEL].includes(call.line)).map((call) => call.cwd),
    ["/r/sub", "/r/sub"],
  );
  for (const call of calls.filter((c) => c.line === GIT_STATUS)) assert.equal(call.cwd, "/r");
});

test("changed defaults to the current directory", async () => {
  // The current directory is lent by the helper rather than inherited: an absent `where` has to
  // mean "here", and it is detection — not the test — that asks the filesystem whether "here"
  // holds a `.jj`. Run this suite from a jj checkout, as in this repo's own workspace, and the
  // inherited directory answers that question with a checkout the fixture never described. The
  // helper lends a fresh empty temp directory, so the assertion is about the default and not
  // about which checkout the machine happens to run the suite in.
  await withNeutralCwd(async () => {
    const { exec, calls } = fakeExec(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: "" } }));
    await changed(exec);
    assert.equal(calls[0].cwd, process.cwd());
  });
});

test("changed throws when the diff timed out instead of reporting a clean checkout", async () => {
  // The one failure that must never degrade: `[]` here is "nothing to review", which would send a
  // reviewer at empty work.
  for (const [table, probe, verb] of [
    [jjCheckout({ [JJ_DIFF]: { code: TIMEOUT_EXIT, stderr: "" } }), JJ_DIFF, "changed"],
    [gitCheckout({ [GIT_STATUS]: { code: TIMEOUT_EXIT, stderr: "" } }), GIT_STATUS, "changed"],
  ]) {
    const { exec } = fakeExec(table);
    await assert.rejects(
      () => changed(exec, "/r"),
      (error) =>
        error instanceof VcsError &&
        error.verb === verb &&
        /timed out/.test(error.message) &&
        error.message.includes(probe),
      `${probe} timing out must throw, not be read as a clean checkout`,
    );
  }
});

test("changed reports a diff that failed, naming the command and its exit code", async () => {
  // Both VCSs, because the two probes fail in different ways and only one of them was pinned: an
  // ordinary non-zero exit is not a timeout, and the message has to carry the command, the code and
  // the VCS's own words. A git that cannot read the index (128) must not read as "nothing changed".
  const { exec } = fakeExec(jjCheckout({ [JJ_DIFF]: { code: 2, stderr: "error: unexpected argument '--name-only'" } }));
  await assert.rejects(
    () => changed(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "changed" &&
      error.message.includes(JJ_DIFF) &&
      /exited 2/.test(error.message) &&
      /unexpected argument '--name-only'/.test(error.message),
  );

  const git = fakeExec(
    gitCheckout({ [GIT_STATUS]: { code: 128, stderr: "fatal: index file smaller than expected" } }),
  );
  await assert.rejects(
    () => changed(git.exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "changed" &&
      error.message.includes(GIT_STATUS) &&
      /exited 128/.test(error.message) &&
      /index file smaller than expected/.test(error.message),
    "a broken index is a failed read, not a clean checkout",
  );
});

test("changed between two revisions answers what the tip added, on both VCSs", async () => {
  // "The tip moved" and "the work changed" are different statements, and the caller that needs the
  // difference is the one that decides whether a copy's tip is worth naming: `jj new`, `jj
  // describe` and a bare `git commit --allow-empty` move a tip without touching a file.
  const A = "a".repeat(40);
  const B = "b".repeat(40);

  const jj = fakeExec(jjCheckout({ [`jj diff --from ${A} --to ${B} --name-only`]: { code: 0, stdout: "b.txt\n" } }));
  assert.deepEqual(await changed(jj.exec, "/r", { from: A, to: B }), ["b.txt"]);
  assert.deepEqual(lines(jj.calls), [JJ_ROOT, GIT_TOPLEVEL, `jj diff --from ${A} --to ${B} --name-only`]);

  const git = fakeExec(
    gitCheckout({ [`git --no-optional-locks diff --name-only ${A} ${B}`]: { code: 0, stdout: "b.txt\n" } }),
  );
  assert.deepEqual(await changed(git.exec, "/r", { from: A, to: B }), ["b.txt"]);
  assertGitReadOnly(git.calls);
});

test("a range that changed no paths is an empty answer, not a failed read", async () => {
  // The moved-but-empty tip: the diff ran, answered, and named nothing. That is the whole answer
  // the caller needs — and it must not be confused with a diff that could not run.
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const { exec } = fakeExec(jjCheckout({ [`jj diff --from ${A} --to ${B} --name-only`]: { code: 0, stdout: "" } }));
  assert.deepEqual(await changed(exec, "/r", { from: A, to: B }), []);
});

test("half a range is refused rather than silently compared with the working copy", async () => {
  // `{ from }` alone would compare `from` with... whatever the default happens to be, which is the
  // answer the caller already had. A half-specified range is a caller bug, and it says so.
  const { exec, calls } = fakeExec(jjCheckout({}));
  await assert.rejects(
    () => changed(exec, "/r", { from: "a".repeat(40) }),
    (error) => error instanceof VcsError && error.verb === "changed" && /both from and to/.test(error.message),
  );
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj diff")), []);
});

test("a range whose diff timed out throws instead of reporting no changes", async () => {
  const A = "a".repeat(40);
  const B = "b".repeat(40);
  const { exec } = fakeExec(jjCheckout({ [`jj diff --from ${A} --to ${B} --name-only`]: { code: TIMEOUT_EXIT } }));
  await assert.rejects(
    () => changed(exec, "/r", { from: A, to: B }),
    (error) => error instanceof VcsError && /timed out/.test(error.message),
    "an unanswered range read is not an empty answer",
  );
});

test("head on jj reads @- as commit id plus change id", async () => {
  const { exec, calls } = fakeExec(
    jjCheckout({ [JJ_HEAD]: { code: 0, stdout: "f949dbe900000000000000000000000000000000 rpmzmpyl\n" } }),
  );
  assert.deepEqual(await head(exec, "/r"), {
    vcs: "jj",
    id: "f949dbe900000000000000000000000000000000",
    changeId: "rpmzmpyl",
  });
  // `@-`, not `@`: in jj the working copy *is* a commit, so the commit the work is built on is the
  // parent — reading `@` would report a commit that jj rewrites on every command.
  assert.ok(lines(calls).includes(JJ_HEAD), `expected exactly ${JJ_HEAD}, got ${lines(calls).join(" | ")}`);
  assertGitReadOnly(calls);
});

test("head on git reads HEAD, and has no change id", async () => {
  const { exec, calls } = fakeExec(
    gitCheckout({ [GIT_HEAD]: { code: 0, stdout: "1111111111111111111111111111111111111111\n" } }),
  );
  const result = await head(exec, "/r");
  assert.deepEqual(result, { vcs: "git", id: "1111111111111111111111111111111111111111" });
  // Omitted, not `changeId: undefined`: git has no change ids, and printing one would tell a caller
  // to look for something that does not exist.
  assert.equal("changeId" in result, false, "a git head has no change id");
  assert.ok(lines(calls).includes(GIT_HEAD));
  assertGitReadOnly(calls);
});

test("head throws rather than answer with an empty id", async () => {
  // A probe that exited 0 and printed nothing named no commit. Reporting "" would make every range
  // start from nowhere.
  for (const [table, probe, vcs] of [
    [jjCheckout({ [JJ_HEAD]: { code: 0, stdout: "\n" } }), JJ_HEAD, "jj"],
    [gitCheckout({ [GIT_HEAD]: { code: 0, stdout: "" } }), GIT_HEAD, "git"],
    // A jj whose template changed shape, or that answered with the commit id alone.
    [jjCheckout({ [JJ_HEAD]: { code: 0, stdout: "f949dbe9\n" } }), JJ_HEAD, "jj"],
  ]) {
    const { exec } = fakeExec(table);
    await assert.rejects(
      () => head(exec, "/r"),
      (error) => error instanceof VcsError && error.verb === "head" && error.message.includes(probe),
      `${vcs} head printing nothing usable must throw, not answer with an empty id`,
    );
  }
});

test("head throws when the log timed out", async () => {
  for (const [table, probe] of [
    [jjCheckout({ [JJ_HEAD]: { code: TIMEOUT_EXIT, stderr: "" } }), JJ_HEAD],
    [gitCheckout({ [GIT_HEAD]: { code: TIMEOUT_EXIT, stderr: "" } }), GIT_HEAD],
  ]) {
    const { exec } = fakeExec(table);
    await assert.rejects(
      () => head(exec, "/r"),
      (error) => error instanceof VcsError && error.verb === "head" && /timed out/.test(error.message) && error.message.includes(probe),
    );
  }
});

test("mergeBase prefers origin/main", async () => {
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_VERIFY_ORIGIN_MAIN]: { code: 0, stdout: "2222222222222222222222222222222222222222\n" },
      [GIT_MERGE_BASE_ORIGIN_MAIN]: { code: 0, stdout: "3333333333333333333333333333333333333333\n" },
    }),
  );
  assert.equal(await mergeBase(exec, "/r"), "3333333333333333333333333333333333333333");
  const recorded = lines(calls);
  // The verification, then the merge-base that names the same ref — in that order, because
  // `git merge-base origin/main HEAD` on a ref that does not resolve fails, and the point of the
  // verification is to choose the ref before asking.
  assert.ok(recorded.includes(GIT_VERIFY_ORIGIN_MAIN), `expected ${GIT_VERIFY_ORIGIN_MAIN}, got ${recorded.join(" | ")}`);
  assert.ok(recorded.includes(GIT_MERGE_BASE_ORIGIN_MAIN), `expected ${GIT_MERGE_BASE_ORIGIN_MAIN}`);
  assert.ok(
    recorded.indexOf(GIT_VERIFY_ORIGIN_MAIN) < recorded.indexOf(GIT_MERGE_BASE_ORIGIN_MAIN),
    "the ref is verified before the merge-base asks about it",
  );
  assert.equal(recorded.includes(GIT_VERIFY_MAIN), false, "origin/main resolved, so main must not be tried");
  assertGitReadOnly(calls);
});

test("mergeBase falls back to main when origin/main does not resolve", async () => {
  const { exec, calls } = fakeExec(
    gitCheckout({
      // `--verify --quiet` exits 1 and prints nothing when the ref does not resolve: that is the
      // answer "no origin/main here", not a failed read.
      [GIT_VERIFY_ORIGIN_MAIN]: { code: 1, stdout: "" },
      [GIT_VERIFY_MAIN]: { code: 0, stdout: "4444444444444444444444444444444444444444\n" },
      [GIT_MERGE_BASE_MAIN]: { code: 0, stdout: "5555555555555555555555555555555555555555\n" },
    }),
  );
  assert.equal(await mergeBase(exec, "/r"), "5555555555555555555555555555555555555555");
  const recorded = lines(calls);
  assert.ok(recorded.includes(GIT_MERGE_BASE_MAIN), `expected ${GIT_MERGE_BASE_MAIN}, got ${recorded.join(" | ")}`);
  assert.equal(
    recorded.includes(GIT_MERGE_BASE_ORIGIN_MAIN),
    false,
    "the merge-base must name the ref that actually resolved",
  );
});

test("mergeBase throws when there is no base ref", async () => {
  const { exec } = fakeExec(
    gitCheckout({ [GIT_VERIFY_ORIGIN_MAIN]: { code: 1 }, [GIT_VERIFY_MAIN]: { code: 1 } }),
  );
  // A range against a branch that does not exist is not a smaller range — it is a wrong one, so
  // the error says what is missing and where.
  await assert.rejects(
    () => mergeBase(exec, "/r"),
    (error) => error instanceof VcsError && error.verb === "mergeBase" && /no base branch/.test(error.message),
  );
});

test("mergeBase refuses a verification that never answered instead of treating it as absent", async () => {
  // Exit 1 means "not here"; a timeout means "unknown". Reading the second as the first would
  // silently fall back to whichever branch happened to answer.
  const { exec } = fakeExec(
    gitCheckout({ [GIT_VERIFY_ORIGIN_MAIN]: { code: TIMEOUT_EXIT, stderr: "" }, [GIT_VERIFY_MAIN]: { code: 0, stdout: "4\n" } }),
  );
  await assert.rejects(
    () => mergeBase(exec, "/r"),
    (error) =>
      error instanceof VcsError && error.verb === "mergeBase" && /timed out/.test(error.message) && error.message.includes(GIT_VERIFY_ORIGIN_MAIN),
  );
});

test("mergeBase on jj answers the one head of a trunk with no merge on it", async () => {
  // A trunk nothing has merged into has exactly one head, and that commit is the base: `heads(...)`
  // is the revset the plan pins, and one line of it is an answer, not an ambiguity.
  const HEAD_ID = "6666666666666666666666666666666666666666";
  const { exec, calls } = fakeExec(jjCheckout({ [JJ_MERGE_BASE]: { code: 0, stdout: `${HEAD_ID}\n` } }));
  assert.equal(await mergeBase(exec, "/r"), HEAD_ID);
  assert.ok(lines(calls).includes(JJ_MERGE_BASE), `expected exactly ${JJ_MERGE_BASE}, got ${lines(calls).join(" | ")}`);
  assertGitReadOnly(calls);
});

test("mergeBase on jj refuses a trunk with several heads, naming every one", async () => {
  // A merge commit on the trunk makes `heads(...)` answer with every merged head at once, and the
  // first line is not "the" base — it is one of several, picked by an order jj never promised.
  // Measuring against it would report a range against a commit the caller never chose, silently,
  // so several heads is a refusal that names them: only the caller knows which line the work is
  // based on. (The same rule `land` applies to a commit carrying several bookmarks.)
  const first = "6666666666666666666666666666666666666666";
  const second = "7777777777777777777777777777777777777777";
  const { exec } = fakeExec(jjCheckout({ [JJ_MERGE_BASE]: { code: 0, stdout: `${first}\n${second}\n` } }));
  await assert.rejects(
    () => mergeBase(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "mergeBase" &&
      // Both heads, or a caller told one of them would pass the one jj printed first.
      error.message.includes(first) &&
      error.message.includes(second) &&
      /2 heads/.test(error.message) &&
      /Nothing was measured/.test(error.message),
    "several heads must be refused, naming each one and saying nothing was measured",
  );
});

test("mergeBase on jj throws when the revset matched nothing", async () => {
  // No trunk and no main bookmark: the same "no base branch" as git, never an empty string.
  const { exec } = fakeExec(jjCheckout({ [JJ_MERGE_BASE]: { code: 0, stdout: "\n" } }));
  await assert.rejects(
    () => mergeBase(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "mergeBase" &&
      /no base branch/.test(error.message) &&
      error.message.includes(JJ_MERGE_BASE),
  );
});
