// `bounded`: the one deadline wrapper three packages used to carry their own copy of.
//
// Two rules are the whole subject, and both are the kind that a plausible-looking wrapper gets
// wrong. The caller's own bound must win — a wrapper that overrode it would silently ignore a
// decision made two frames up. And the read deadline must not cover the one mutating command a
// read-only verb can run: `detect` converts a non-colocated jj checkout with
// `jj git colocation enable`, and a conversion killed mid-write leaves a repository half-converted,
// which is worse than any wait. A wrapper that bounded it would be the three-line copy this file
// replaced, written three times.
import assert from "node:assert/strict";
import { test } from "node:test";
import { TIMEOUT_EXIT, bounded } from "../src/index.ts";

/** An `Exec` double that records the `timeoutMs` each call was given and answers `code: 0`. */
function recordingExec(answer = { code: 0, stdout: "", stderr: "" }) {
  const calls = [];
  const exec = async (cmd, argv, opts) => {
    calls.push({ line: [cmd, ...argv].join(" "), timeoutMs: opts?.timeoutMs, cwd: opts?.cwd });
    return typeof answer === "function" ? answer(cmd, argv) : { ...answer };
  };
  return { exec, calls };
}

test("a read gets the read deadline", async () => {
  const { exec, calls } = recordingExec();
  await bounded(exec, 5000)("jj", ["workspace", "root"], { cwd: "/r" });
  assert.deepEqual(calls, [{ line: "jj workspace root", timeoutMs: 5000, cwd: "/r" }]);
});

test("the caller's own bound wins, and is passed through untouched", async () => {
  const { exec, calls } = recordingExec();
  await bounded(exec, 5000)("jj", ["workspace", "root"], { cwd: "/r", timeoutMs: 250 });
  assert.equal(calls[0].timeoutMs, 250, "a caller that set a bound must not have it overridden");
});

test("the colocation conversion is not bounded by the read deadline", async () => {
  // The exception the whole file exists for. `jj git colocation enable` runs inside `detect`, on
  // the same exec a caller bounded for reads, and it writes: a first conversion of a large
  // repository can outlive any sensible read deadline.
  const { exec, calls } = recordingExec();
  await bounded(exec, 5000)("jj", ["git", "colocation", "enable"], { cwd: "/r" });
  assert.equal(calls[0].timeoutMs, undefined, "the conversion must carry no read deadline");
});

test("a caller may bound the conversion too, explicitly", async () => {
  // Offered rather than imposed: waiting is normally the better trade, but a caller that has
  // decided otherwise gets what it asked for, on that one command only.
  const { exec, calls } = recordingExec();
  const exec2 = bounded(exec, 5000, 120_000);
  await exec2("jj", ["git", "colocation", "enable"], { cwd: "/r" });
  await exec2("jj", ["diff", "--from", "@-", "--to", "@", "--name-only"], { cwd: "/r" });
  assert.deepEqual(
    calls.map((call) => call.timeoutMs),
    [120_000, 5000],
    "the conversion takes its own deadline; every read keeps the read deadline",
  );
});

test("a command that merely starts with the conversion's words is still a read", async () => {
  // The recognition is the whole argv, not a prefix: `jj git colocation enable --dry-run` is a
  // different command, and nothing else this package runs may slip out from under its deadline.
  const { exec, calls } = recordingExec();
  await bounded(exec, 5000)("jj", ["git", "colocation", "enable", "--dry-run"], { cwd: "/r" });
  assert.equal(calls[0].timeoutMs, 5000);
});

test("the answer and the failure are the wrapped exec's, unchanged", async () => {
  // A wrapper is not allowed to reinterpret what the command said: a timeout is still a timeout.
  const { exec } = recordingExec({ code: TIMEOUT_EXIT, stdout: "", stderr: "" });
  const result = await bounded(exec, 5000)("jj", ["diff", "--from", "@-", "--to", "@", "--name-only"], {
    cwd: "/r",
  });
  assert.equal(result.code, TIMEOUT_EXIT);
});
