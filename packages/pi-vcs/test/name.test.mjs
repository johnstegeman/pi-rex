// Naming the commit a checkout is on — the verb that keeps recorded work findable.
//
// The failure this file exists for is silent: a commit no ref points at is still in the object
// database, so nothing complains, and it disappears the next time gc runs. The two rules asserted
// here are therefore about names, not about commits:
//   - the name actually created is what comes back, because that is what a caller merges — a taken
//     git branch name gets a suffix rather than being moved (moving it would make whatever that
//     branch already holds unreachable);
//   - a jj checkout is named through jj and never through git, the same invariant every other verb
//     in this package holds.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VcsError, nameTip } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_BRANCH = "git --no-optional-locks branch pi-agent-abc";
const JJ_BOOKMARK = "jj bookmark set pi-agent-abc -r @-";

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/** A git checkout at /r. */
function gitCheckout(extra) {
  return { [JJ_ROOT]: JJ_ABSENT, [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" }, ...extra };
}

/** A colocated jj checkout at /w (a workspace of its own, which is where naming happens). */
function jjCheckout(extra) {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/w\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    ...extra,
  };
}

test("naming a git checkout creates the branch at its HEAD and answers the name", async () => {
  const { exec, calls } = fakeExec(gitCheckout({ [GIT_BRANCH]: {} }));

  // A workspace has its own HEAD, so the answer is its name and the command runs there — naming the
  // primary checkout's tip instead would preserve the wrong commit.
  assert.equal(await nameTip(exec, "/w", "pi-agent-abc"), "pi-agent-abc");
  const branch = calls.find((call) => call.line === GIT_BRANCH);
  assert.equal(branch.cwd, "/r");
  assert.deepEqual(lines(calls), [JJ_ROOT, GIT_TOPLEVEL, GIT_BRANCH]);
});

test("a taken branch name gets a suffix, and the name that exists is the answer", (t) => {
  // The suffix is what keeps a second run of the same agent from moving the first run's ref. The
  // clock is pinned because the table double matches whole command lines.
  const NOW = 1_700_000_000_000;
  t.mock.method(Date, "now", () => NOW);
  const suffixed = `git --no-optional-locks branch pi-agent-abc-${NOW}`;
  const { exec, calls } = fakeExec(
    gitCheckout({
      [GIT_BRANCH]: { code: 128, stderr: "fatal: a branch named 'pi-agent-abc' already exists" },
      [suffixed]: {},
    }),
  );

  return nameTip(exec, "/w", "pi-agent-abc").then((name) => {
    assert.equal(name, `pi-agent-abc-${NOW}`);
    assert.deepEqual(
      lines(calls).filter((line) => / branch /.test(line)),
      [GIT_BRANCH, suffixed],
    );
    assert.equal(lines(calls).some((line) => /branch -[fFmM]/.test(line)), false, "nothing is force-moved");
  });
});

test("a name that cannot be created is a refusal naming the command to run", async (t) => {
  const NOW = 1_700_000_000_000;
  t.mock.method(Date, "now", () => NOW);
  const { exec } = fakeExec(
    gitCheckout({
      [GIT_BRANCH]: { code: 128, stderr: "fatal: bad object HEAD" },
      [`git --no-optional-locks branch pi-agent-abc-${NOW}`]: { code: 128, stderr: "fatal: bad object HEAD" },
    }),
  );

  await assert.rejects(
    () => nameTip(exec, "/w", "pi-agent-abc"),
    (error) =>
      error instanceof VcsError &&
      error.verb === "name" &&
      /the commit at HEAD of \/r is unnamed/.test(error.message) &&
      error.message.includes(`git branch pi-agent-abc-${NOW}`),
  );
});

test("naming a jj workspace sets the bookmark at @- and no mutating git command runs", async () => {
  const { exec, calls } = fakeExec(jjCheckout({ [JJ_BOOKMARK]: {} }));

  assert.equal(await nameTip(exec, "/w", "pi-agent-abc"), "pi-agent-abc");
  const recorded = lines(calls);
  assert.ok(recorded.includes(JJ_BOOKMARK), `expected exactly ${JJ_BOOKMARK}, got ${recorded.join(" | ")}`);
  // A jj checkout is written by jj alone; git is only ever read there, with --no-optional-locks.
  for (const line of recorded.filter((each) => each.startsWith("git "))) {
    assert.equal(line, GIT_TOPLEVEL, `only the read-only probe may reach git here: ${line}`);
  }
});

test("a blank name is refused before anything runs", async () => {
  // `git branch ""` and `jj bookmark set ""` both fail, but not before the checkout is touched —
  // and an empty name is exactly the state this verb exists to prevent.
  for (const name of ["", "   "]) {
    const { exec, calls } = fakeExec({});
    await assert.rejects(
      () => nameTip(exec, "/w", name),
      (error) => error instanceof VcsError && error.verb === "name" && /blank name/.test(error.message),
      `a blank name (${JSON.stringify(name)}) must be refused`,
    );
    assert.deepEqual(lines(calls), [], "nothing runs for a name that cannot be created");
  }
});
