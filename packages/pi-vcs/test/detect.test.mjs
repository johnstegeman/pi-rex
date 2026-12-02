// Detection: the one gate every later verb passes through.
//
// Four shapes have to come out right, because the rest of pi-rex trusts them:
//   - a plain git checkout,
//   - an already-colocated jj checkout (the common case: conversion must NOT run),
//   - a non-colocated jj checkout (converted exactly once, with exactly one notice),
//   - a directory that is neither (one loud error, no half-created state).
//
// The fake exec keys on the full command line, so every assertion below pins the argv, and
// `assertGitReadOnly` pins the invariant: in a jj checkout git is read-only, and every git
// read carries `--no-optional-locks`.
import assert from "node:assert/strict";
import { test } from "node:test";
import { VcsError, detect } from "../src/index.ts";
import { fakeExec } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const COLOCATE = "jj git colocation enable";

/** Every git invocation is a read that touches no index. */
function assertGitReadOnly(calls) {
  const git = calls.filter((call) => call.startsWith("git "));
  assert.ok(git.length > 0, "no git call was recorded, so the read-only invariant is unverified");
  for (const call of git) {
    assert.ok(call.startsWith("git --no-optional-locks "), `git invocation must be --no-optional-locks: ${call}`);
  }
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
  assert.deepEqual(calls, [JJ_ROOT, GIT_TOPLEVEL]);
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
  assert.ok(
    !calls.includes(COLOCATE),
    "an already-colocated checkout must not be converted again",
  );
  assertGitReadOnly(calls);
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
    calls.filter((call) => call === COLOCATE).length,
    1,
    `expected exactly one colocation call, got ${JSON.stringify(calls)}`,
  );
  assertGitReadOnly(calls);
});

test("a failed conversion throws a VcsError naming the remedy", async () => {
  const { exec } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    [COLOCATE]: { code: 1, stderr: "Error: cannot colocate" },
  });
  await assert.rejects(
    () => detect(exec, "/r"),
    (error) =>
      error instanceof VcsError &&
      /jj git colocation enable/.test(error.message) &&
      /\/r/.test(error.message),
  );
});

test("neither VCS throws a VcsError naming the directory", async () => {
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
  });
  await assert.rejects(
    () => detect(exec, "/nowhere"),
    (error) =>
      error instanceof VcsError && /not a git or jj checkout: \/nowhere/.test(error.message),
  );
  // No colocation attempt: with no jj repo there is nothing to convert, and a stray
  // `jj git colocation enable` would be a half-created state in a directory we do not own.
  assert.ok(!calls.includes(COLOCATE));
  assertGitReadOnly(calls);
});

test("the extension registers the vcs codemode tool with detect only", async () => {
  const { default: piVcs } = await import("../src/index.ts");
  const tools = [];
  piVcs({ registerTool: (tool) => tools.push(tool) });
  assert.equal(tools.length, 1);
  const [tool] = tools;
  assert.equal(tool.name, "vcs");
  assert.equal(tool.exposure, "codemode");
  assert.deepEqual(tool.parameters.properties.verb.enum, ["detect"]);
});

test("the vcs tool runs detect through the host's exec", async () => {
  const { default: piVcs } = await import("../src/index.ts");
  const tools = [];
  const calls = [];
  // The host's exec reports failure in the result and may omit stderr, so the adapter has to
  // default it (see piExec) or every failure message downstream reads "undefined".
  const pi = {
    registerTool: (tool) => tools.push(tool),
    exec: async (cmd, argv) => {
      const key = [cmd, ...argv].join(" ");
      calls.push(key);
      if (key === JJ_ROOT) return { code: 1 };
      if (key === GIT_TOPLEVEL) return { code: 0, stdout: "/r\n" };
      throw new Error("unexpected command: " + key);
    },
  };
  piVcs(pi);
  const result = await tools[0].execute("call-1", { verb: "detect", where: "/r" });
  assert.deepEqual(calls, [JJ_ROOT, GIT_TOPLEVEL]);
  assert.match(result.content[0].text, /git checkout at \/r/);
});
