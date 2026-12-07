// A current directory that is no checkout at all, for the tests that assert what an *absent*
// `where` lands on.
//
// `changed`, `status` and the `vcs` tool each default a missing `where` to `process.cwd()`, so the
// tests for that read the directory a probe ran in and compare it with the current directory — and
// the current directory is wherever the suite was started. That makes an ordinary assertion depend
// on the machine's checkout type. Inside this repo's own jj workspace, `process.cwd()` holds a
// `.jj`, and detection asks the *filesystem* whether the directory it was handed holds one: the
// fixture's jj probe answers "no jj repo found" while the real `.jj` says otherwise, and detection
// refuses the contradiction with a `VcsError` ("this is a jj checkout that jj itself could not
// read"). In CI's git-only checkout the same test passes. The code is right about a checkout both
// times; the test was wrong to let the checkout it runs in decide its outcome.
//
// So those three tests lend the process a directory that is guaranteed to be nothing: `mkdtempSync`
// always creates a *new*, empty directory under `os.tmpdir()`, and a directory that was just made
// holds neither a `.jj` nor a `.git` — nor does any directory above it, which is the half that
// matters, because detection walks ancestors (both halves are asserted in this helper's own test).
// `node --test` runs each test file in its own process, and inside a file runs top-level tests one
// at a time, so the chdir cannot reach another file or a sibling test; restoring in a `finally`
// keeps that true when an assertion throws.
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Run `body` with `process.cwd()` set to a fresh, empty directory in `os.tmpdir()`, then restore
 * the current directory and remove the borrowed one.
 *
 * The directory is handed to `body` as its argument, but the assertion belongs on
 * `process.cwd()`: what the test is pinning is that an absent `where` *is* the current directory,
 * whatever that directory happens to be — not that it equals some path the helper chose.
 *
 * The temp root is resolved first (`realpathSync`): on macOS `/var` is a symlink to
 * `/private/var` and `process.cwd()` answers with the resolved path, so an unresolved
 * `mkdtempSync` result would not compare equal to the directory the body is standing in.
 */
export async function withNeutralCwd(body) {
  const before = process.cwd();
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "pi-vcs-cwd-"));
  // Inside the `try`: a chdir that fails would otherwise leave the directory it just made behind,
  // and the cleanup that removes it is the `finally` below.
  try {
    process.chdir(dir);
    return await body(dir);
  } finally {
    process.chdir(before);
    rmSync(dir, { recursive: true, force: true });
  }
}
