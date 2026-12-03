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

/**
 * The fields of `expect`, as data.
 *
 * The interfaces below are erased at runtime and the artifact is JSON, so the *list* is what a guard
 * can check a parsed file against — and an artifact carrying a field nobody declared is a field a
 * second implementation silently drops. One list, used by this package's artifact guard and by
 * whatever a consumer writes, rather than a hand-copy that drifts.
 */
export const EXPECT_FIELDS = ["vcs", "root", "base"] as const;

/** Every field a `ShapeRecipe` may carry, as data. See {@link EXPECT_FIELDS}. */
export const SHAPE_FIELDS = [
  "name",
  "buildDir",
  "build",
  "files",
  "probe",
  "expect",
  "expectDirty",
  "expectNotices",
  "expectGitVisible",
] as const;

export type ShapeField = (typeof SHAPE_FIELDS)[number];
export type ExpectField = (typeof EXPECT_FIELDS)[number];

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

/**
 * The type-level half of the field lists: the interfaces and the lists must name the same set.
 *
 * `true` when they agree and `never` when they do not, and the exported constant below is what makes
 * a disagreement a compile error rather than a comment nobody reads. It is checked by `tsc`, not by
 * a test: asserting a compile-time constant at runtime would prove nothing.
 */
type Missing<Declared, Listed> = Exclude<Declared, Listed>;
type Extra<Declared, Listed> = Exclude<Listed, Declared>;
export type ShapeFieldListMatches =
  [Missing<keyof Required<ShapeRecipe>, ShapeField>, Extra<keyof Required<ShapeRecipe>, ShapeField>] extends
    [never, never]
    ? true
    : never;
export type ExpectFieldListMatches =
  [Missing<keyof ShapeExpectation, ExpectField>, Extra<keyof ShapeExpectation, ExpectField>] extends [never, never]
    ? true
    : never;
export const FIELD_LISTS_MATCH: [ShapeFieldListMatches, ExpectFieldListMatches] = [true, true];
