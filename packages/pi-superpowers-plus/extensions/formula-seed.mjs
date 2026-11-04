// formula-seed.mjs — pure, dependency-free seeding of a workflow formula into a target dir.
// Never throws; every failure maps to a "skipped-*" action.
import { lstat, mkdir, readFile, readlink, realpath, symlink } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";

export const FORMULA_FILENAME = "superpowers-workflow.formula.toml";

export async function seedFormula(sourcePath, targetDir) {
  const target = join(targetDir, FORMULA_FILENAME);
  try {
    // source must exist (symlinking a missing source would create a dangling link we don't want)
    await lstat(sourcePath);
  } catch {
    return { action: "skipped-error", target };
  }
  try {
    await mkdir(targetDir, { recursive: true });
  } catch {
    return { action: "skipped-unwritable", target };
  }
  try {
    const st = await lstat(target).catch(() => null);
    if (!st) {
      // absent -> create our symlink
      await symlink(sourcePath, target);
      return { action: "linked", target };
    }
    if (!st.isSymbolicLink()) {
      // a real file a user placed here -> never touch
      return { action: "skipped-user-file", target };
    }
    // it IS a symlink: check where it points
    const currentLink = await readlink(target);
    const currentTarget = await realpath(target).catch(() => null); // resolves only if not dangling
    if (currentTarget !== null) {
      const sourceReal = await realpath(sourcePath); // source exists (checked above)
      if (currentTarget === sourceReal) return { action: "already-linked", target };
      return { action: "skipped-foreign", target };
    }
    // dangling (realpath failed) -> recreate to point at source
    if (currentLink !== sourcePath) {
      await import("node:fs/promises").then(({ unlink }) => unlink(target));
      await symlink(sourcePath, target);
    }
    return { action: "relinked", target };
  } catch {
    return { action: "skipped-error", target };
  }
}

// jj has no single command for the checkout root, so it is DERIVED (design §3.3): one rule,
// two shapes. `<workspace>/.jj/repo` is either a small FILE holding a path — relative to the
// `.jj` directory — to the shared store of a linked workspace, or the store DIRECTORY itself
// (the wrapper's own workspace, and any plain jj project). Both end at `.../.jj/repo`, so
// `dirname(dirname(realpath(<workspace>/.jj/repo)))` is the answer either way: the wrapper for
// a linked workspace, the project root for a directory store. The directory case is not
// optional — the wrapper is where bd's search-path-#2 `.beads/formulas` lives.
// Injected readers keep the derivation unit-testable without a repository; anything
// unexpected is null (never a guessed root) and never an error.
const JJ_DIR = ".jj";
const JJ_REPO_POINTER = join(JJ_DIR, "repo");

export function deriveCheckoutRoot({ workspaceRoot, statRepoPointer, readRepoPointer, realpath: resolvePath }) {
  if (typeof workspaceRoot !== "string" || workspaceRoot.trim() === "") return null;
  if (
    typeof statRepoPointer !== "function" ||
    typeof readRepoPointer !== "function" ||
    typeof resolvePath !== "function"
  )
    return null;
  const repoPath = join(workspaceRoot, JJ_REPO_POINTER);
  let shape;
  try {
    shape = statRepoPointer(repoPath);
  } catch {
    return null;
  }
  if (!shape) return null; // no `.jj/repo` at all: not a jj workspace
  // The store is the `.jj/repo` directory itself unless this is a linked workspace's pointer.
  let store = repoPath;
  if (!shape.isDirectory) {
    let pointer;
    try {
      pointer = readRepoPointer(repoPath);
    } catch {
      return null;
    }
    if (typeof pointer !== "string" || pointer.trim() === "") return null;
    // The pointer is relative to `.jj/` itself (this repo's workspace stores `../../.jj/repo`
    // in a directory one level under the wrapper), not to the workspace root.
    let resolved;
    try {
      resolved = resolvePath(resolve(join(workspaceRoot, JJ_DIR), pointer.trim()));
    } catch {
      return null;
    }
    if (typeof resolved !== "string" || resolved === "") return null;
    store = resolved;
  }
  let sharedRepo;
  try {
    sharedRepo = resolvePath(store);
  } catch {
    return null;
  }
  if (typeof sharedRepo !== "string" || sharedRepo === "") return null;
  // A store that is not `<root>/.jj/repo` is not this repo's wrapper: do not guess.
  if (basename(dirname(sharedRepo)) !== ".jj") return null;
  return dirname(dirname(sharedRepo));
}

// bd resolves formulas from three search paths and the FIRST hit wins:
//   1. <resolved-beads-dir>/formulas/   2. <checkout-root>/.beads/formulas/   3. ~/.beads/formulas/
// seedFormula() maintains path #3, but a hand-placed real file (or a foreign symlink) at path #2
// silently shadows it: bd keeps reading the stale repo-local copy while our seed looks healthy.
// This helper makes that shadow detectable (read-only — it never touches the repo-local path) so
// the extension can say so out loud. A missing, dangling, or unreadable file is simply "no shadow":
// every failure maps to null, never an error.
export async function detectRepoLocalShadow(projectRoot, sourcePath) {
  const repoPath = join(projectRoot, ".beads", "formulas", FORMULA_FILENAME);
  try {
    const st = await lstat(repoPath);
    if (st.isDirectory()) return null; // a directory is not a formula file bd would read
    // Compare bytes: "identical" is a content check, not a path/realpath identity check.
    const [repoBytes, sourceBytes] = await Promise.all([readFile(repoPath), readFile(sourcePath)]);
    if (repoBytes.equals(sourceBytes)) return null; // same content -> nothing to warn about
    return { path: repoPath, sourcePath, kind: st.isSymbolicLink() ? "symlink" : "file" };
  } catch {
    // absent, dangling symlink, unreadable, or no bundled source -> not a shadow we can report
    return null;
  }
}
