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
 * The result has three parts, and the split is not decorative. `content` is what the model reads.
 * `structuredContent` is what a codemode script receives *instead of* the text — pi hands a tool
 * without an `outputSchema` to scripts as its text, so the schema is declared here and every
 * result carries both halves. `details` is the host's own render/debug slot, and it holds the same
 * value. Every verb's data is keyed by the verb that produced it — `{ status: … }`,
 * `{ "workspace.new": … }` — and every failure is `{ error: message }`, so a script reads one key
 * whose name it already knows. (`workspace.rm` returns nothing, so its value is the one fact worth
 * reporting: `{ removed: <dir> }`.)
 */
import { changed } from "./changed.ts";
import { commit } from "./commit.ts";
import { detect } from "./detect.ts";
import type { VcsState } from "./detect.ts";
import { VcsError } from "./errors.ts";
import { piExec } from "./exec.ts";
import { head, type VcsHead } from "./head.ts";
import { LAND_OUTCOMES, land, type LandOutcome } from "./land.ts";
import { mergeBase } from "./mergeBase.ts";
import { status } from "./status.ts";
import type { VcsStatus } from "./status.ts";
import { workspaceNew, workspaceRm } from "./workspace.ts";
import type { WorkspaceInfo } from "./workspace.ts";

/**
 * Every verb the tool accepts, in the order the schema lists them.
 *
 * `land` is the last one and the only one that mutates on the model's word, so it carries the gate:
 * an `outcome` a human chose plus `confirm: true`, both refused by the module when they are missing.
 * It is listed here because nothing else can execute a landing — hiding it would leave the finishing
 * flow with no way to finish except printing commands at a human.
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
  "land",
] as const;

export type VcsVerb = (typeof VCS_VERBS)[number];

/** The one result shape: model text, the host's details slot, and what a script actually receives. */
type VcsResult = {
  content: { type: "text"; text: string }[];
  details: unknown;
  structuredContent: unknown;
};

/**
 * Both halves of a result, always together.
 *
 * `structuredContent` is not optional: a tool that declares `outputSchema` must set it on every
 * return path, including failures, or a script reading a refusal gets `undefined` and the failure
 * looks like an empty answer.
 */
function jsonResult(text: string, data: unknown): VcsResult {
  return { content: [{ type: "text", text }], details: data, structuredContent: data };
}

/** The one shape a failure takes: the message is what the model reads, and `{ error }` what a script sees. */
function errorResult(message: string): VcsResult {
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
 * a `status` result and a script that reads the structured half see the same vocabulary — with one
 * exception: the module's `worktree` field is printed as `workspace`, because the model-facing
 * vocabulary is "isolated workspace copy", never a VCS-specific word for one. `details` keeps the
 * module's own field name.
 */
function describeStatus(state: VcsStatus): string {
  return [
    `vcs: ${state.vcs}`,
    `root: ${state.root}`,
    `base: ${state.base}`,
    `dirty: ${state.dirty ? "true" : "false"}`,
    `workspace: ${state.worktree}`,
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
 * The shape of `structuredContent`, one key per verb plus `error`.
 *
 * A codemode script receives this object *instead of* the text, so the keys are a contract: a
 * script that reads `(await tools.vcs({ verb: "land", … })).land` gets the sentence the model
 * read, and one that reads `.error` gets the refusal. Declaring the keys here (rather than leaving
 * the object opaque) is what lets a host validate a result and a reader see the surface at a
 * glance — a verb added to `VCS_VERBS` without a key here is a script that reads `undefined`, which
 * `tool.test.mjs` pins against.
 */
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    error: { type: "string" },
    detect: { type: "object" },
    status: { type: "object" },
    changed: { type: "array", items: { type: "string" } },
    head: { type: "object" },
    mergeBase: { type: "string" },
    "workspace.new": { type: "object" },
    "workspace.rm": { type: "object" },
    commit: { type: "object" },
    land: { type: "string" },
  },
  additionalProperties: true,
};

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
    outputSchema: OUTPUT_SCHEMA,
    label: "VCS",
    description:
      "Every version-control question about a checkout, in one tool: which VCS owns a directory " +
      "(git or jj) and where its root is (`detect`), the checkout in one call including whether it " +
      "holds uncommitted work (`status`), the changed paths (`changed`), the current commit " +
      "(`head`), the base commit a range should start from (`mergeBase`), creating and removing an " +
      "isolated workspace copy (`workspace.new`, `workspace.rm`), committing (`commit`), and " +
      "landing the outcome a human chose (`land`: merge, push, keep or discard — every mutating " +
      "one requires `confirm: true`). No " +
      "configuration is needed and no VCS has to be chosen: detection comes from the checkout " +
      "itself, and a jj checkout that is not yet colocated with git is converted once, with the " +
      "result saying so. The structured result is keyed by the verb that produced it — " +
      "`{ status: … }`, `{ changed: … }`, `{ \"workspace.new\": … }` — and a failure is always " +
      "`{ error: <message> }`.",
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
            "not exist yet; its parent directory is created if it is not there, so a caller can " +
            "name `<checkout>/.workspaces/<name>` on a first run. The copy's dependencies are then " +
            "installed from its lockfiles (nothing is installed when it has none, and the result " +
            "says so). workspace.rm: the workspace to remove, which is identified by this path " +
            "alone. Required by both.",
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
            "workspace.new: the workspace name (default: the last path segment of dir). " +
            "workspace.rm takes no name — it identifies the workspace by dir.",
        },
        message: {
          type: "string",
          description: "commit: the commit message, passed to the VCS verbatim. Required.",
        },
        bookmark: {
          type: "string",
          description:
            "commit: the name the new commit gets — a bookmark on jj, a branch on git. This is how " +
            "the work stays findable after the copy it was made in is gone; a name already in use " +
            "gets a suffix, and the name that exists comes back in the result.",
        },
        outcome: {
          type: "string",
          enum: [...LAND_OUTCOMES],
          description:
            "land: the outcome the human chose — `merge` folds the work into the checkout main " +
            "lives in (advancing the branch or bookmark that was on its head, as a merge does), " +
            "`push` publishes it, `keep` leaves everything as it is, `discard` removes the " +
            "isolated workspace copy. Required, and never chosen by the agent: it is the answer " +
            "the human just gave.",
        },
        ref: {
          type: "string",
          description:
            "land: the name of the work — the branch/bookmark the commit report gave as `ref`, " +
            "which may carry a suffix. `merge` folds that tip and `push` publishes it; without it " +
            "the name the checkout is on is used, and a checkout with no name is refused rather " +
            "than guessed.",
        },
        confirm: {
          type: "boolean",
          description:
            "land: `true` confirms the mutating outcomes (`merge`, `push`, `discard`). Without it " +
            "they are refused by name, and nothing is run; `keep` needs no confirmation.",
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
            return jsonResult(describeCheckout(state), { detect: state });
          }
          case "status": {
            const state = await status(piExec(pi), whereOf(params));
            return jsonResult(describeStatus(state), { status: state });
          }
          case "changed": {
            const where = whereOf(params);
            const files = await changed(piExec(pi), where);
            return jsonResult(describeChanged(files, where), { changed: files });
          }
          case "head": {
            const state = await head(piExec(pi), whereOf(params));
            return jsonResult(describeHead(state, "head"), { head: state });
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
            return jsonResult(describeWorkspace(info), { "workspace.new": info });
          }
          case "workspace.rm": {
            const dir = required(params?.dir, "workspace.rm", "dir", "the workspace to remove");
            await workspaceRm(piExec(pi), dir);
            return jsonResult(`removed workspace ${dir}`, { "workspace.rm": { removed: dir } });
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
            // The name line reports the ref that now exists, from the result rather than from the
            // request: a git branch may have had to take a suffix, and a call without a name has no
            // ref to report.
            const text = [
              describeHead(made, "committed"),
              ...(made.ref === undefined ? [] : [`named: ${made.ref}`]),
            ].join("\n");
            return jsonResult(text, { commit: made });
          }
          case "land": {
            const where = whereOf(params);
            const outcome = required(
              params?.outcome,
              "land",
              "outcome",
              "the outcome the human chose: merge, push, keep or discard",
            );
            const ref = usable(params?.ref);
            const summary = await land(piExec(pi), {
              where,
              // The value is passed through as the caller sent it: `land` refuses anything that is
              // not one of the four by name, which is a better answer than a schema mismatch.
              outcome: outcome as LandOutcome,
              ...(ref === undefined ? {} : { ref }),
              // Only a boolean `true` confirms. A model that sends `"true"` has not confirmed
              // anything a human said, and the refusal says so.
              confirm: params?.confirm === true,
            });
            return jsonResult(summary, { land: summary });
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
