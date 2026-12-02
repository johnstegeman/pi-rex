/**
 * The directory shapes — the typed form of `fixtures/vcs-shapes.json`.
 *
 * The artifact is a contract with another repository (rex-config fetches it at a pinned commit with
 * a sha256 check), so its shape is declared here rather than left to be re-derived: a consumer
 * imports these types and its parse is checked against the same field names, the same relative-path
 * convention and the same optional expectations this package's own runner asserts.
 *
 * Shapes are **recipes**, never trees: only the commands that build a checkout can be shared, and
 * they are argv lists so that nothing here depends on a shell.
 *
 * The prose that belongs with these fields — the container rule, the three states, the `base`
 * resolution order and the version floors — lives in `fixtures/CONTRACT.md`, which is the part of
 * the contract a human reads.
 */
import type { Vcs } from "./detect.ts";

/**
 * The directory a shape is built in when it does not declare `buildDir`.
 *
 * Every shape gets its own empty temporary parent, and the build directory is created inside it.
 * `main` is the default because that is the name the two shapes with a sibling refer to
 * (`expect.base: "../main"`): the main checkout is a sibling of the probed one.
 */
export const DEFAULT_BUILD_DIR = "main";

/** What the probed directory must resolve to. Paths are relative to the probe directory. */
export interface ShapeExpectation {
  /** `"git"` or `"jj"` — the VCS that owns the directory. */
  vcs: Vcs;
  /** The checkout root, relative to the probe directory (`.` is the probed directory itself). */
  root: string;
  /** The directory `main` lives in, relative to the probe directory. */
  base: string;
}

/** One recipe: the commands that build a shape, and what probing it must report. */
export interface ShapeRecipe {
  /** Unique and stable; used in failure messages. */
  name: string;
  /**
   * The directory the build runs in, relative to the shape's own temporary parent. Defaults to
   * {@link DEFAULT_BUILD_DIR}; declared explicitly by the shapes whose base is a sibling, so the
   * directory `expect.base` names is data rather than a convention.
   */
  buildDir?: string;
  /** argv lists, run in order, with the build directory as their working directory. */
  build: string[][];
  /** Files written after `build`, keyed by a path relative to the build directory. */
  files?: Record<string, string>;
  /** The directory the probe code is handed, relative to the build directory. */
  probe: string;
  /** What `status` must report for the probe. */
  expect: ShapeExpectation;
  /** True when the checkout must report uncommitted work; absent means clean. */
  expectDirty?: boolean;
  /** How many notices the *first* detection must report (a later one converts nothing). */
  expectNotices?: number;
  /** True when `git --no-optional-locks rev-parse --show-toplevel` must also resolve `expect.root`. */
  expectGitVisible?: boolean;
}

/** The whole artifact: a version and its shapes. */
export interface ShapesArtifact {
  version: number;
  shapes: ShapeRecipe[];
}
