/**
 * The `vcs` codemode tool: one tool, one verb per checkout question.
 *
 * The module API in this package is typed and takes paths; a model has none of that. This file is
 * the whole translation: a JSON schema that names the arguments, and a switch that turns one
 * `{ verb, ... }` call into one module call. Nothing here decides anything about VCS state — every
 * refusal, every notice and every remedy comes from the module, unchanged, so a fix belongs there
 * and not in the tool.
 *
 * Three rules shape the code below:
 *   - **The verb list is data.** `VCS_VERBS` is exported and is the schema's enum, so the set of
 *     legal verbs has one spelling. Tasks that add a verb add it there (and to the switch).
 *   - **A failure is a result, never a rejection.** A `VcsError` is the module's way of saying
 *     "this checkout cannot answer that"; carried into `{ error }` it reaches the model as text it
 *     can act on. A thrown tool call reaches it as a crashed tool with the message discarded.
 *   - **Every argument is type-checked.** A codemode caller can send any JSON, and a number where
 *     a path belongs would reach the VCS as a coerced string or blow up inside `path.resolve`.
 *     Path arguments fall back to the only sensible default (`where` → the current directory) or
 *     are refused by name; an optional argument that is not a usable string is dropped, which is
 *     what "absent" already means to the module.
 *
 * The result shape is pi-beads': `{ content: [{type:"text", text}], details }`, with the model
 * reading `text` and a script reading `details`. For the verbs whose module result is an object,
 * `details` is that object untouched; the ones that return a bare list, id or nothing are wrapped
 * under their own name so an `error` key can never collide with a result field.
 */
import { changed } from "./changed.ts";
import { commit } from "./commit.ts";
import { detect } from "./detect.ts";
import type { VcsState } from "./detect.ts";
import { VcsError } from "./errors.ts";
import { piExec } from "./exec.ts";
import { head, type VcsHead } from "./head.ts";
import { mergeBase } from "./mergeBase.ts";
import { status } from "./status.ts";
import type { VcsStatus } from "./status.ts";
import { workspaceNew, workspaceRm } from "./workspace.ts";
import type { WorkspaceInfo } from "./workspace.ts";

/**
 * Every verb the tool accepts, in the order the schema lists them. `land` is added here by the task
 * that implements it; it requires an explicit outcome and confirmation, which is why it is not a
 * plain member of this list today.
 */
export const VCS_VERBS = [
  "detect",
  "status",
  "changed",
  "head",
  "mergeBase",
  "workspace.new",
  "workspace.rm",
  "commit",
] as const;

export type VcsVerb = (typeof VCS_VERBS)[number];

/** The model-facing text and the structured half, in the shape every pi tool returns. */
function jsonResult(text: string, details: unknown): {
  content: { type: "text"; text: string }[];
  details: unknown;
} {
  return { content: [{ type: "text", text }], details };
}

/** The one shape a failure takes: the message is both what the model reads and what a script sees. */
function errorResult(message: string): { content: { type: "text"; text: string }[]; details: unknown } {
  return jsonResult(message, { error: message });
}

/** A usable path argument: a non-empty string. Anything else is not a directory a VCS can act on. */
function usable(value: unknown): string | undefined {
  return typeof value === "string" && value !== "" ? value : undefined;
}

/** `where`, defaulted — the probes in this package all run in the caller's checkout. */
function whereOf(params: any): string {
  return usable(params?.where) ?? process.cwd();
}

/**
 * An argument the verb cannot work without.
 *
 * Thrown as a `VcsError` on purpose: the catch below turns it into an error result exactly like a
 * module refusal, so there is one failure path and one shape, and the message names the verb and
 * the argument a caller has to add.
 */
function required(value: unknown, verb: string, key: string, what: string): string {
  const usableValue = usable(value);
  if (usableValue !== undefined) return usableValue;
  throw new VcsError(`vcs ${verb}: ${key} is required — ${what}`, verb);
}

/** `detect`'s one-line summary, plus whatever the call had to change to get there. */
function describeCheckout(state: VcsState): string {
  const head = `${state.vcs} checkout at ${state.root}${state.colocated ? " (colocated with git)" : ""}`;
  return [head, ...state.notices].join("\n");
}

/**
 * `status` as `field: value` lines. The field names are the module's own, so a model that has read
 * a `status` result and a script that reads `details` see the same vocabulary.
 */
function describeStatus(state: VcsStatus): string {
  return [
    `vcs: ${state.vcs}`,
    `root: ${state.root}`,
    `base: ${state.base}`,
    `dirty: ${state.dirty ? "true" : "false"}`,
    `worktree: ${state.worktree}`,
    ...(state.branch === undefined ? [] : [`branch: ${state.branch}`]),
    ...state.notices,
  ].join("\n");
}

/** The changed paths, or the fact that there are none — an empty answer is still an answer. */
function describeChanged(files: string[], where: string): string {
  if (files.length === 0) return `changed: nothing — ${where} holds no uncommitted work`;
  return [`changed: ${files.length} file(s) in ${where}`, ...files].join("\n");
}

/** A commit id, and the change id that survives jj rewriting it (jj only). */
function describeHead(h: VcsHead, label: string): string {
  return [
    `${label}: ${h.id}`,
    `vcs: ${h.vcs}`,
    ...(h.changeId === undefined ? [] : [`change id: ${h.changeId}`]),
  ].join("\n");
}

/** A created workspace: where it is, what it is called, and what provisioning did (or did not) do. */
function describeWorkspace(info: WorkspaceInfo): string {
  return [
    `created workspace ${info.name} at ${info.path} (${info.vcs})`,
    ...info.provisioned.map((line) => `installed: ${line}`),
    ...info.notices,
  ].join("\n");
}

/**
 * Register the `vcs` tool.
 *
 * `pi` is structural (`any`) at this boundary, following pi-beads: the package loads under hosts
 * whose type definitions it does not import, and the only two members used are `registerTool` and
 * the `exec` that `piExec` adapts.
 */
export function registerVcsTool(pi: any): void {
  pi.registerTool({
    name: "vcs",
    exposure: "codemode",
    label: "VCS",
    description:
      "Every version-control question about a checkout, in one tool: which VCS owns a directory " +
      "(git or jj) and where its root is (`detect`), the checkout in one call including whether it " +
      "holds uncommitted work (`status`), the changed paths (`changed`), the current commit " +
      "(`head`), the base commit a range should start from (`mergeBase`), creating and removing an " +
      "isolated workspace copy (`workspace.new`, `workspace.rm`), and committing (`commit`). No " +
      "configuration is needed and no VCS has to be chosen: detection comes from the checkout " +
      "itself, and a jj checkout that is not yet colocated with git is converted once, with the " +
      "result saying so.",
    parameters: {
      type: "object",
      properties: {
        verb: {
          type: "string",
          enum: [...VCS_VERBS],
          description: "The operation to run.",
        },
        where: {
          type: "string",
          description:
            "The checkout to act in (default: the current directory). Used by detect, status, " +
            "changed, head, mergeBase, commit, and as the source checkout for workspace.new.",
        },
        dir: {
          type: "string",
          description:
            "workspace.new: the directory to create the isolated workspace copy at, which must " +
            "not exist yet. workspace.rm: the workspace to remove. Required by both.",
        },
        from: {
          type: "string",
          description:
            "workspace.new: the revision to start the copy from. Without it a source checkout " +
            "holding uncommitted work is refused, because uncommitted work is not copied.",
        },
        name: {
          type: "string",
          description:
            "workspace.new: the workspace name (default: the last path segment of dir). It is " +
            "also the handle workspace.rm uses.",
        },
        message: {
          type: "string",
          description: "commit: the commit message, passed to the VCS verbatim. Required.",
        },
        bookmark: {
          type: "string",
          description:
            "commit: jj only — the bookmark to point at the commit this call makes, which is how " +
            "the work gets a name. Ignored on git.",
        },
      },
      required: ["verb"],
    },
    async execute(_toolCallId: string, params: any) {
      const verb = params?.verb;
      try {
        switch (verb) {
          case "detect": {
            const state = await detect(piExec(pi), whereOf(params));
            return jsonResult(describeCheckout(state), state);
          }
          case "status": {
            const state = await status(piExec(pi), whereOf(params));
            return jsonResult(describeStatus(state), state);
          }
          case "changed": {
            const where = whereOf(params);
            const files = await changed(piExec(pi), where);
            return jsonResult(describeChanged(files, where), { changed: files });
          }
          case "head": {
            const state = await head(piExec(pi), whereOf(params));
            return jsonResult(describeHead(state, "head"), state);
          }
          case "mergeBase": {
            const id = await mergeBase(piExec(pi), whereOf(params));
            return jsonResult(`mergeBase: ${id}`, { mergeBase: id });
          }
          case "workspace.new": {
            const dir = required(params?.dir, "workspace.new", "dir", "the directory to create the workspace at");
            const from = usable(params?.from);
            const name = usable(params?.name);
            const info = await workspaceNew(piExec(pi), {
              cwd: whereOf(params),
              dir,
              ...(from === undefined ? {} : { from }),
              ...(name === undefined ? {} : { name }),
            });
            return jsonResult(describeWorkspace(info), info);
          }
          case "workspace.rm": {
            const dir = required(params?.dir, "workspace.rm", "dir", "the workspace to remove");
            await workspaceRm(piExec(pi), dir);
            return jsonResult(`removed workspace ${dir}`, { removed: dir });
          }
          case "commit": {
            const where = whereOf(params);
            const message = required(params?.message, "commit", "message", "the commit message");
            const bookmark = usable(params?.bookmark);
            const made = await commit(piExec(pi), {
              where,
              message,
              ...(bookmark === undefined ? {} : { bookmark }),
            });
            // The bookmark line is only true when the call actually set one: the module ignores it
            // on git, and a jj commit without one has no bookmark to report.
            const text = [
              describeHead(made, "committed"),
              ...(made.vcs === "jj" && bookmark !== undefined ? [`bookmark: ${bookmark}`] : []),
            ].join("\n");
            return jsonResult(text, made);
          }
          default:
            // Unreachable through the schema; a codemode script can still call it, and any other
            // verb it invents gets the same answer rather than a crash.
            return errorResult(`vcs: unknown verb: ${String(verb)}`);
        }
      } catch (error) {
        if (error instanceof VcsError) return errorResult(error.message);
        // Not a refusal of this module's: a bug here or in a dependency. Rethrowing keeps it
        // visible rather than dressing it up as "this checkout cannot answer that".
        throw error;
      }
    },
  });
}
