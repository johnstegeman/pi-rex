// The exec adapters, against real child processes.
//
// `nodeExec` is the one place this package actually spawns a process, so three of its
// behaviours are contracts the rest of pi-vcs reads:
//   - an ordinary non-zero exit is reported as that code (a failed probe is an answer),
//   - a command killed by its timeout is 124, and a command that could not be spawned at all is
//     127 — a *different* number, because the remedies differ (wait/slow down vs install it),
//     and because detection must never read a missing git as "not a git checkout",
//   - argv reaches the child without a shell, so an argument with a space or a `;` is one
//     argument.
//
// The `piExec` half needs no real process: its job is normalizing the host's result shape
// (omitted stderr, `killed` with exit code 0, an unset timeout).
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SPAWN_FAILED_EXIT, TIMEOUT_EXIT, gitRead, nodeExec, piExec } from "../src/index.ts";

test("nodeExec: a numeric exit code passes through", async () => {
  const result = await nodeExec(process.execPath, ["-e", "process.exit(7)"], { cwd: tmpdir() });
  assert.equal(result.code, 7);
  assert.equal(result.stderr, "");
});

test("nodeExec: stdout and stderr come back as written", async () => {
  const result = await nodeExec(
    process.execPath,
    ["-e", "process.stdout.write('out');process.stderr.write('err')"],
    { cwd: tmpdir() },
  );
  assert.deepEqual({ code: result.code, stdout: result.stdout, stderr: result.stderr }, {
    code: 0,
    stdout: "out",
    stderr: "err",
  });
});

test("nodeExec: a command killed by its timeout reports TIMEOUT_EXIT", async () => {
  const result = await nodeExec(process.execPath, ["-e", "setTimeout(() => {}, 5000)"], {
    cwd: tmpdir(),
    timeoutMs: 100,
  });
  assert.equal(result.code, TIMEOUT_EXIT);
});

test("nodeExec: a command that cannot be spawned reports SPAWN_FAILED_EXIT and keeps the reason", async () => {
  const result = await nodeExec("pi-vcs-no-such-command", [], { cwd: tmpdir() });
  assert.equal(result.code, SPAWN_FAILED_EXIT);
  assert.notEqual(SPAWN_FAILED_EXIT, TIMEOUT_EXIT, "a missing command and a timeout need different remedies");
  // The errno is the only surviving explanation of a spawn failure — execFile puts it in the
  // error, not in stderr — so it has to reach the caller.
  assert.match(result.stderr, /ENOENT/);
});

test("nodeExec: an argument with a space and a shell metacharacter arrives intact", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-vcs-exec-"));
  const marker = join(dir, "injected");
  const arg = `a b; touch ${marker}`;
  try {
    const result = await nodeExec(
      process.execPath,
      ["-e", "process.stdout.write(process.argv[1])", arg],
      { cwd: dir },
    );
    assert.equal(result.stdout, arg);
    assert.equal(existsSync(marker), false, "the argument reached a shell: no shell may be involved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("piExec: killed with stderr omitted yields TIMEOUT_EXIT and an empty stderr", async () => {
  const exec = piExec({ exec: async () => ({ code: 0, stdout: "partial", killed: true }) });
  assert.deepEqual(await exec("git", [], { cwd: "/r" }), {
    code: TIMEOUT_EXIT,
    stdout: "partial",
    stderr: "",
  });
});

test("piExec: forwards a timeout only when the caller set one", async () => {
  const seen = [];
  const exec = piExec({
    exec: async (cmd, argv, opts) => {
      seen.push({ cmd, argv, opts });
      return { code: 0, stdout: "" };
    },
  });
  await exec("git", ["--version"], { cwd: "/r" });
  await exec("git", ["--version"], { cwd: "/r", timeoutMs: 50 });
  assert.deepEqual(seen, [
    { cmd: "git", argv: ["--version"], opts: { cwd: "/r" } },
    { cmd: "git", argv: ["--version"], opts: { cwd: "/r", timeout: 50 } },
  ]);
});

test("gitRead: prefixes --no-optional-locks and forwards a timeout only when given", async () => {
  const calls = [];
  const exec = async (cmd, argv, opts) => {
    calls.push({ cmd, argv, opts });
    return { code: 0, stdout: "", stderr: "" };
  };
  await gitRead(exec, "/r", ["rev-parse", "--show-toplevel"]);
  await gitRead(exec, "/r", ["rev-parse", "HEAD"], 50);
  assert.deepEqual(calls, [
    { cmd: "git", argv: ["--no-optional-locks", "rev-parse", "--show-toplevel"], opts: { cwd: "/r" } },
    { cmd: "git", argv: ["--no-optional-locks", "rev-parse", "HEAD"], opts: { cwd: "/r", timeoutMs: 50 } },
  ]);
});
