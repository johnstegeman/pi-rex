/**
 * pi-vcs
 * ------
 * VCS-agnostic checkout operations for pi-rex.
 *
 * One code path whether the developer's checkout is git or jj (Jujutsu). This module ships
 * detection, status, the three reads every range needs — `changed`, `head`, `mergeBase` — the
 * workspace lifecycle (`workspaceNew`, `workspaceRm`), provisioning a fresh workspace copy from its
 * lockfiles, and `commit`; the `land` verb lands in the task that follows, on the same injected `Exec`
 * so its unit tests need no real checkout.
 *
 * `status` returns `detect`'s notices alongside the five contract fields, so a consumer that needs
 * to know a checkout is covered by a parent `.jj` (or was converted just now) learns it from the
 * same call it makes for everything else.
 *
 * Two surfaces, one implementation:
 *   - a typed module API (`detect`, `status`, `gitRead`, the `Exec` adapters) for pi-subagents,
 *     the SDD scripts and the guard tests to import;
 *   - one codemode tool, `vcs`, which dispatches the same verbs for the model.
 *
 * Types are kept structural (`pi: any` at the factory boundary) so the package loads without
 * the host's type definitions, following pi-beads' shape.
 */
import { detect, type VcsState } from "./detect.ts";
import { piExec } from "./exec.ts";

export { VcsError } from "./errors.ts";
export { SPAWN_FAILED_EXIT, TIMEOUT_EXIT, gitRead, nodeExec, piExec } from "./exec.ts";
export type { Exec, ExecResult } from "./exec.ts";
export { detect } from "./detect.ts";
export type { Vcs, VcsState } from "./detect.ts";
export { status } from "./status.ts";
export type { VcsStatus } from "./status.ts";
export { changed } from "./changed.ts";
export { head } from "./head.ts";
export type { VcsHead } from "./head.ts";
export { mergeBase } from "./mergeBase.ts";
export { provisionWorkspace } from "./provision.ts";
export { commit } from "./commit.ts";
export type { CommitOptions } from "./commit.ts";
export { workspaceNew, workspaceRm } from "./workspace.ts";
export type { WorkspaceInfo, WorkspaceNewOptions } from "./workspace.ts";

/** One line a model can read, plus the notices a call produced. */
function describe(state: VcsState): string {
  const head = `${state.vcs} checkout at ${state.root}${state.colocated ? " (colocated with git)" : ""}`;
  return [head, ...state.notices].join("\n");
}

export default function piVcs(pi: any): void {
  pi.registerTool({
    name: "vcs",
    exposure: "codemode",
    label: "VCS",
    description:
      "Report the checkout this directory belongs to: which version control system owns it (git or jj), its root, and whether a jj checkout is colocated with git. No configuration is needed — a jj checkout that is not yet colocated is converted once, and the result says so.",
    parameters: {
      type: "object",
      properties: {
        verb: {
          type: "string",
          enum: ["detect"],
          description: "The operation to run.",
        },
        where: {
          type: "string",
          description: "Directory to inspect (default: the current directory).",
        },
      },
      required: ["verb"],
    },
    execute: async (_toolCallId: string, params: any) => {
      if (params?.verb === "detect") {
        // A model can send any JSON for an optional string; neither a non-string nor "" is a
        // usable directory, and neither may reach exec as one.
        const where =
          typeof params.where === "string" && params.where !== "" ? params.where : process.cwd();
        const state = await detect(piExec(pi), where);
        return { content: [{ type: "text", text: describe(state) }], details: state };
      }
      // Unreachable through the schema; a codemode script can still call it.
      throw new Error(`vcs: unknown verb: ${String(params?.verb)}`);
    },
  });
}
