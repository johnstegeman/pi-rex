// A table-driven `Exec` double for the pi-vcs unit tests.
//
// The key of every table entry is the whole command line, `[cmd, ...argv].join(" ")`, and each
// call is recorded as `{ line, cwd }`. That is deliberate: the command line *and* the directory
// it ran in are both part of the interface this module promises (see the verified-argv block in
// the plan), so a test that only asserted "something ran" would not notice a dropped
// `--no-optional-locks`, a reordered probe, or a probe run in the wrong directory.
//
// A miss throws instead of returning a zero-exit result: an unexpected command is a bug in the
// module, and a silent `{ code: 0 }` would let it pass as success.
//
// A table entry may be a getter (`get [key]() { ... }`), which is how a test makes a probe
// answer differently before and after a command runs — e.g. git not seeing the repo until
// `jj git colocation enable` has run.
export function fakeExec(table) {
  const calls = [];
  const exec = async (cmd, argv, opts) => {
    const key = [cmd, ...argv].join(" ");
    calls.push({ line: key, cwd: opts?.cwd });
    const hit = table[key];
    if (hit === undefined) throw new Error("unexpected command: " + key);
    return { code: 0, stdout: "", stderr: "", ...hit };
  };
  return { exec, calls };
}

/** The command lines of a `fakeExec` recording, in call order. */
export function lines(calls) {
  return calls.map((call) => call.line);
}
