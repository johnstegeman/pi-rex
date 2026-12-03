/**
 * pi-vcs
 * ------
 * VCS-agnostic checkout operations for pi-rex.
 *
 * One code path whether the developer's checkout is git or jj (Jujutsu). This module ships
 * detection, status, the three reads every range needs — `changed`, `head`, `mergeBase` — the
 * workspace lifecycle (`workspaceNew`, `workspaceRm`, and `prune` for the registrations a crashed
 * creation leaves behind), provisioning a fresh workspace copy from its lockfiles, `commit`, and
 * `land` — the one mutating verb a model may call, and only with the outcome a human chose plus
 * `confirm: true`. Every verb takes the same injected `Exec`, so its unit tests need no real
 * checkout.
 *
 * `status` returns `detect`'s notices alongside the five contract fields, so a consumer that needs
 * to know a checkout is covered by a parent `.jj` (or was converted just now) learns it from the
 * same call it makes for everything else.
 *
 * The directory-shape artifact (`fixtures/vcs-shapes.json`, shared with rex-config at a pinned
 * commit) is typed here too — `ShapeRecipe` and friends — so a second implementation parses it
 * against the same field names instead of re-deriving them from the prose.
 *
 * Two surfaces, one implementation:
 *   - a typed module API (`detect`, `status`, `gitRead`, the `Exec` adapters) for pi-subagents,
 *     the SDD scripts and the guard tests to import;
 *   - one codemode tool, `vcs`, which dispatches the same verbs for the model.
 *
 * Types are kept structural (`pi: any` at the factory boundary) so the package loads without
 * the host's type definitions, following pi-beads' shape.
 */
import { registerVcsTool } from "./tool.ts";

export { VcsError } from "./errors.ts";
export type { VcsErrorCode } from "./errors.ts";
export { SPAWN_FAILED_EXIT, TIMEOUT_EXIT, gitRead, nodeExec, piExec } from "./exec.ts";
export type { Exec, ExecResult } from "./exec.ts";
export { bounded } from "./bound.ts";
export { detect } from "./detect.ts";
export type { Vcs, VcsState } from "./detect.ts";
export { status } from "./status.ts";
export type { VcsStatus } from "./status.ts";
export { closureSentence } from "./closure.ts";
export { changed } from "./changed.ts";
export type { ChangedOptions } from "./changed.ts";
export { head } from "./head.ts";
export type { VcsHead } from "./head.ts";
export { mergeBase } from "./mergeBase.ts";
export { provisionWorkspace } from "./provision.ts";
export type { ProvisionOptions } from "./provision.ts";
export { commit } from "./commit.ts";
export type { CommitOptions, CommitResult } from "./commit.ts";
export { LAND_OUTCOMES, land } from "./land.ts";
export type { LandOptions, LandOutcome } from "./land.ts";
export { prune, workspaceNew, workspaceRm } from "./workspace.ts";
export { nameTip } from "./name.ts";
export type { WorkspaceInfo, WorkspaceNewOptions } from "./workspace.ts";
export { VCS_VERBS, registerVcsTool } from "./tool.ts";
export type { VcsVerb } from "./tool.ts";
export { DEFAULT_BUILD_DIR, EXPECT_FIELDS, FIELD_LISTS_MATCH, SHAPE_FIELDS } from "./shapes.ts";
export type { ShapeExpectation, ShapeRecipe, ShapesArtifact } from "./shapes.ts";

/**
 * The extension entry point: one tool, `vcs`, registered from `./tool.ts`.
 *
 * Kept as a thin wrapper so this file is the module's export surface and nothing else — every verb
 * lives in its own file, and the tool's schema and routing live in `tool.ts`.
 */
export default function piVcs(pi: any): void {
  registerVcsTool(pi);
}
