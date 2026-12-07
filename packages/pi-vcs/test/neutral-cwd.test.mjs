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
import { join, sep } from "node:path";
import { test } from "node:test";
import { withNeutralCwd } from "./helpers/neutral-cwd.mjs";

// The real temp root: on macOS `tmpdir()` answers `/var/...`, which is a symlink into
// `/private/var`, and `process.cwd()` always answers the resolved path.
const TMP = realpathSync(tmpdir());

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

test("the directory it lends holds no checkout, so the tests cannot depend on one", async () => {
  // The premise, stated once: a fresh temp directory is neither a jj nor a git checkout, so
  // detection's filesystem question ("does the directory I was handed hold a .jj?") has an answer
  // that does not vary with the machine the suite runs on.
  await withNeutralCwd(async (dir) => {
    assert.equal(existsSync(join(dir, ".jj")), false);
    assert.equal(existsSync(join(dir, ".git")), false);
  });
});
