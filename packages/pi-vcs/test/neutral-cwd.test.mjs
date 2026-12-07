// The helper the "defaults to the current directory" tests borrow their current directory from.
//
// It is worth its own test because it does the one thing a test helper should not do silently:
// it mutates process-global state (`process.chdir`) and then lends the rest of a file a directory
// that must be gone again afterwards. If the restore broke, the failure would surface in some
// later test in the same file, as a directory nobody recognises — so the restore is asserted here,
// on the ordinary path and on the throwing one, rather than inferred.
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { withNeutralCwd } from "./helpers/neutral-cwd.mjs";

// The real temp root: on macOS `tmpdir()` answers `/var/...`, which is a symlink into
// `/private/var`, and `process.cwd()` always answers the resolved path.
const TMP = realpathSync(tmpdir());

/** `dir`, then its parent, then its parent's — up to the filesystem root, inclusive. */
function* ancestorsOf(dir) {
  for (let at = dir; ; ) {
    yield at;
    const up = dirname(at);
    if (up === at) return;
    at = up;
  }
}

test("withNeutralCwd lends a fresh empty directory and gives the current directory back", async () => {
  const before = process.cwd();
  const seen = await withNeutralCwd(async (dir) => {
    // The body really is standing in the directory it was handed, and that directory is a new
    // empty one under the real temp root — not the checkout the suite happens to be run from.
    assert.equal(process.cwd(), dir);
    assert.ok(dir.startsWith(TMP + sep), `expected a directory under ${TMP}, got ${dir}`);
    return dir;
  });
  assert.equal(process.cwd(), before, "the current directory must be restored");
  assert.equal(existsSync(seen), false, "the borrowed directory must be removed");
});

test("withNeutralCwd restores the current directory even when the body throws", async () => {
  const before = process.cwd();
  await assert.rejects(
    () =>
      withNeutralCwd(async () => {
        throw new Error("body failed");
      }),
    /body failed/,
  );
  assert.equal(process.cwd(), before, "a throwing body must not leave the process chdir'd");
});

test("the directory it lends, and every directory above it, holds no checkout", async () => {
  // The premise, stated once. A fresh temp directory holds neither a `.jj` nor a `.git` — but that
  // is only half of it: detection walks *ancestors*, so a `.jj` above `TMPDIR` decides the lent
  // directory too, and reproduces the `VcsError` this helper exists to keep out of the suite. So
  // every directory from the lent one up to the filesystem root is checked, not just the leaf.
  await withNeutralCwd(async (dir) => {
    for (const ancestor of [...ancestorsOf(dir)]) {
      for (const marker of [".jj", ".git"]) {
        assert.equal(
          existsSync(join(ancestor, marker)),
          false,
          `${ancestor} holds a ${marker}. Detection walks up from the lent directory, so this`
            + ` machine needs a TMPDIR outside every checkout; ${TMP} is inside one.`
        );
      }
    }
  });
});
