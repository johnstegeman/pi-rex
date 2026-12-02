// A table-driven `Exec` double for the pi-vcs unit tests.
//
// The key of every table entry is the whole command line, `[cmd, ...argv].join(" ")`, and it
// is recorded verbatim into `calls`. That is deliberate: the argv is the interface this module
// promises (see the verified-argv block in the plan), so a test that only asserted "something
// ran" would not notice a dropped `--no-optional-locks` or a reordered probe.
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
    calls.push(key);
    const hit = table[key];
    if (hit === undefined) throw new Error("unexpected command: " + key);
    return { code: 0, stdout: "", stderr: "", ...hit };
  };
  return { exec, calls };
}
