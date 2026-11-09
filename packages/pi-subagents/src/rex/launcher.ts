// The pane launcher's builders: the child's files and spec, the argv a terminal
// block runs, and the `session.new_layer` request that creates it.
//
// Everything here is value-in/values-out so the command shapes can be unit-tested
// without a Rex server and without spawning anything. The calls that actually
// create, minimize and close a pane — and the queue that serializes them — live
// next door in `pane-lifecycle.ts`, and the geometry its pane is placed at is in
// `pane-bounds.ts`. Those two are imported directly, never back through this
// module: the layering is lifecycle -> builders, one way, so nothing here may
// import `pane-lifecycle.ts`. The geometry is the one thing re-exported, because
// it is a leaf both sides read and callers look for it here.
//
// The one rule that must not drift: an agent type's `isolated`, `extensions`,
// `exclude_extensions` and `skills` have to mean in the child process what they
// mean to `runAgent()`'s in-process session. `confinementFlags` is that second
// implementation, and `test/rex-launcher.test.ts` drives it from the same
// fixture agent files the in-process template tests use, so a divergence shows
// up as a failing test rather than as a quietly less-confined child.

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import {
  extensionCanonicalName,
  extensionCanonicalNames,
  normalizeMaxTurns,
  parseExtensionsSpec,
} from "../agent-runner.js";
import { getMemoryToolNames, getReadOnlyMemoryToolNames, getToolNamesForType } from "../agent-types.js";
import { sessionTaskDir } from "../output-file.js";
import type { AgentConfig } from "../types.js";
import { type CompiledSchema, compileJsonSchema } from "../workflow/json-schema.js";

/** The `pi` flags' documented file forms: `--system-prompt <text|path>`. */
const REPLACE_PROMPT_FLAG = "--system-prompt";
const APPEND_PROMPT_FLAG = "--append-system-prompt";

/**
 * Everything the child needs to know that the prompt and the flags do not carry.
 * Written to the child's `spec.json` and handed over in
 * `PI_SUBAGENTS_CHILD_SPEC`, which is why the pane's own `pi` is thinner than
 * the in-process runner: the parent resolved the model, the prompt, the tool
 * scope and the depth cap already.
 */
export interface ChildSpec {
  /** The parent's durable id for this agent; also the child's pi session id. */
  agentId: string;
  /** The session that started the whole cascade — the child session store is keyed by it. */
  rootSessionId: string;
  /** Set when this child is itself a subagent's spawn. */
  parentAgentId?: string;
  /** 0 is the main session; a depth at `maxSubagentDepth` may not spawn. */
  depth: number;
  maxSubagentDepth: number;
  /** Resolved copy of the agent type's `allowed_subagents`; false means no delegation tools. */
  allowedSubagents: string[] | "all" | false;
  /** Where the child writes `{ text, failure, usage, … }` before it shuts itself down. */
  resultPath: string;
  /** The child's working directory — the pane block's `cwd`. */
  cwd: string;
  /** Where the type's config was discovered, when that is not `cwd`. */
  configCwd?: string;
  maxTurns?: number;
  /** Compiled structured-output schema the child must satisfy, when the caller asked for one. */
  structuredSchemaPath?: string;
  /**
   * The type's `ext:` tool selectors, verbatim. The in-process path narrows which
   * extension TOOLS surface with them (`parseExtSelectors()`); a pane child
   * cannot re-derive that from its tools, so it carries them here. Absent under
   * `isolated` and for a type that names none.
   */
  extSelectors?: string[];
  /** The active tool set and denylist, resolved from the type by the parent. */
  toolScope: { tools: string[]; excludeTools: string[] };
  model: string;
  thinking: string;
  /** The Rex session and window the pane lives in. Never a session other than the parent's. */
  pane: { sessionId: string; windowId: string };
}

/** The child's inputs on disk. `resultFile` is where the child reports back. */
export interface ChildFiles {
  /** The child's own directory, `<taskDir>/<agentId>/`. */
  dir: string;
  systemFile: string;
  promptFile: string;
  specFile: string;
  resultFile: string;
}

/**
 * What the parent discovered about the resources an agent file names.
 *
 * `extensions: [name]` and `skills: [name]` are bare names, not paths, so
 * something has to resolve them against the same discovery the in-process
 * loader does; that pass is the caller's. `cwd` rides here because the
 * agent-file syntax resolves relative path entries against the config cwd, and
 * `parseExtensionsSpec()` needs it.
 */
export interface ResolvedResources {
  /** The directory relative extension paths resolve against — the spawn's config cwd. */
  cwd: string;
  /**
   * Every extension the parent's loader discovered, by every name it answers to
   * (lowercased canonical name and, for a package entry, the package's short
   * name), to its absolute path.
   */
  extensionPaths: Map<string, string>;
  /** Skill name as written in `skills:` → the skill file or directory to load. */
  skillPaths: Map<string, string>;
  /** Whether the parent session has the built-in codemode extension active. */
  codemodeAutoLoads: boolean;
  /** Whether the parent session has the built-in tool search extension active. */
  toolSearchAutoLoads: boolean;
}

/**
 * Reproduce an agent type's extension/skill restrictions as `pi` flags.
 *
 * Mirrors `runAgent()` (`agent-runner.ts:719-724`, `:775-860`) — the in-process
 * path is the authority on what these fields mean:
 *
 *   - `isolated: true` overrides everything: no extensions, no skills, no
 *     context files, no MCP. It also suppresses `exclude_extensions`, because
 *     there is nothing left to exclude.
 *   - `extensions: false` → `-ne`. `extensions: true` → nothing (the child's own
 *     discovery is the same discovery the parent has).
 *   - `extensions: [names, paths, "*"]` → `-ne` plus one `-e <path>` per
 *     survivor, because a shared loader cannot be filtered from here: the child
 *     is a fresh process and only explicit paths load under `-ne`.
 *     `builtin:codemode` (and `builtin:tool-search`) are re-added: the
 *     in-process path injects codemode as an inline factory regardless of the
 *     allowlist, so dropping it would hand an allowlisted child fewer tools than
 *     its in-process sibling.
 *   - `exclude_extensions` is subtracted from the include set first — exclude
 *     wins, exactly as the in-process override does.
 *   - `skills: false` → `-ns`; `skills: [a, b]` → `-ns --skill <path>` per skill.
 *
 * A name that resolves to no path is skipped: it is already absent in the
 * parent (a typo, or an extension that failed to load), and loading fewer
 * extensions confines the child more, never less.
 */
export function confinementFlags(input: {
  agentConfig: AgentConfig | undefined;
  isolated: boolean | undefined;
  resolved: ResolvedResources;
}): string[] {
  const isolated = input.isolated === true;
  const config = input.agentConfig;
  // `isolated` is the override, not another source of truth: it forces both
  // fields false before anything else reads them.
  const extensions = isolated ? false : (config?.extensions ?? true);
  const excludeExtensions = isolated ? undefined : config?.excludeExtensions;
  const skills = isolated ? false : (config?.skills ?? true);

  const flags: string[] = [];
  const excludeNames = new Set((excludeExtensions ?? []).map((name) => name.toLowerCase()));

  if (extensions === false) {
    flags.push("-ne");
  } else if (Array.isArray(extensions) || excludeNames.size > 0) {
    flags.push("-ne");
    for (const path of survivingExtensionPaths(extensions, excludeNames, input.resolved)) {
      flags.push("-e", path);
    }
    // Always on in the in-process path (Divergence 4), so always on here unless
    // the parent says otherwise.
    if (input.resolved.codemodeAutoLoads) flags.push("-e", "builtin:codemode");
    if (input.resolved.toolSearchAutoLoads) flags.push("-e", "builtin:tool-search");
  }

  if (skills === false) {
    flags.push("-ns");
  } else if (Array.isArray(skills)) {
    // The in-process path preloads the text into the prompt; the child loads them
    // as skills. Same knowledge, different carrier — and `-ns` keeps every skill
    // the type did not name out of the child.
    flags.push("-ns");
    for (const name of skills) {
      const path = input.resolved.skillPaths.get(name);
      if (path) flags.push("--skill", path);
    }
  }

  if (isolated) flags.push("-nc", "--no-mcp");
  return flags;
}

/**
 * The absolute paths of the extensions that survive the include set and the
 * denylist, in the order the agent file named them.
 *
 * An exclude binds an extension however it is spelled: `exclude_extensions` is
 * matched against every canonical name of the resolved path, exactly as the
 * in-process override does (`agent-runner.ts:827-829`), so an extension named by
 * a path and an exclude naming its package short name still meet.
 */
function survivingExtensionPaths(
  extensions: true | string[],
  excludeNames: Set<string>,
  resolved: ResolvedResources,
): string[] {
  const spec = Array.isArray(extensions) ? parseExtensionsSpec(extensions, resolved.cwd) : undefined;
  const paths: string[] = [];
  const add = (path: string | undefined) => {
    if (path && !paths.includes(path)) paths.push(path);
  };
  // `if (path)`, not `path !== undefined`, matching `add`'s guard: an empty path
  // is no path, and both halves of this function should say so the same way.
  const isExcluded = (name: string, path: string | undefined): boolean => {
    if (excludeNames.has(name)) return true;
    return path ? extensionCanonicalNames(path).some((alias) => excludeNames.has(alias)) : false;
  };
  // Path entries carry their own absolute path; they are also the only source of
  // one for an entry written as a path.
  const byCanonicalName = new Map<string, string>();
  for (const path of spec?.paths ?? []) byCanonicalName.set(extensionCanonicalName(path), path);

  // `extensions: true` with excludes, or a "*" wildcard, means "everything
  // discovered" — which only the caller's discovery pass can enumerate. Two map
  // keys pointing at one path are one extension, so `add` de-duplicates the path.
  if (!spec || spec.wildcard) {
    for (const [name, path] of resolved.extensionPaths) {
      if (!isExcluded(name, path)) add(path);
    }
  }
  for (const name of spec?.names ?? []) {
    // Resolve the path first: the exclude answers to the extension, not to the
    // spelling the include list happened to use.
    const path = byCanonicalName.get(name) ?? resolved.extensionPaths.get(name);
    if (isExcluded(name, path)) continue; // exclude wins
    add(path);
  }
  return paths;
}

/**
 * Write the child's inputs into `<taskDir>/<agentId>/`.
 *
 * `taskDir` is the session scratch directory (`sessionTaskDir()`); the child gets
 * a subdirectory of it so a fan-out keeps one directory per agent. The result
 * file is not created here — the child writes it — so it is returned from the
 * spec, which is the single source for that path.
 */
export function writeChildFiles(input: {
  taskDir: string;
  systemPrompt: string;
  prompt: string;
  spec: ChildSpec;
}): ChildFiles {
  const dir = join(input.taskDir, input.spec.agentId);
  mkdirSync(dir, { recursive: true });
  const systemFile = join(dir, "system.md");
  const promptFile = join(dir, "prompt.md");
  const specFile = join(dir, "spec.json");
  writeFileSync(systemFile, input.systemPrompt, "utf-8");
  writeFileSync(promptFile, input.prompt, "utf-8");
  writeFileSync(specFile, JSON.stringify(input.spec, null, 2), "utf-8");
  return { dir, systemFile, promptFile, specFile, resultFile: input.spec.resultPath };
}

/**
 * Write the schema the child recompiles, and prove the round trip works.
 *
 * The child reads this file and runs the same validator over it, so a file it
 * cannot compile leaves it with no `StructuredOutput` tool at all — a run that
 * answers in prose its caller cannot read. Reading the file back here is the
 * parent's half of that contract: a schema that survives the write echoes the
 * caller's compiled one, and anything else is reported while the in-process
 * path is still available rather than discovered by a child that has already
 * started.
 *
 * The directory is created here, not by the caller: this runs before anything
 * else touches `<taskDir>/<agentId>/` (`sessionTaskDir()` creates only
 * `<…>/tasks`), and a writer that owns its own directory is one a caller cannot
 * re-order into an `ENOENT` that would quietly cost the whole run its pane.
 *
 * Returns the problem, or undefined when the file is good.
 */
export function writeStructuredSchema(path: string, schema: CompiledSchema): string | undefined {
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, JSON.stringify(schema.schema, null, 2), "utf-8");
    const verdict = compileJsonSchema(JSON.parse(readFileSync(path, "utf-8")));
    return verdict.ok ? undefined : verdict.message;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/**
 * The built-in tool names a child is scoped to, with the memory tools its scope
 * needs added — the same widening `runAgent()` does before it builds the memory
 * block (`agent-runner.ts:746-767`), so a pane child and its in-process sibling
 * are told the same thing about the same set.
 *
 * The capability question is asked of the *effective* set: a `tools: read,
 * write` agent whose `disallowed_tools` denies `write` cannot write, and gets
 * the read-only widening (and, in the prompt, the read-only block).
 */
function memoryAwareToolNames(type: string, config: AgentConfig | undefined): string[] {
  const names = config?.builtinToolNames ?? getToolNamesForType(type);
  if (config?.memory === undefined) return names;
  const existing = new Set(names);
  const denied = config.disallowedTools === undefined ? undefined : new Set(config.disallowedTools);
  const effectivelyHas = (name: string) => existing.has(name) && denied?.has(name) !== true;
  const extra =
    effectivelyHas("write") || effectivelyHas("edit")
      ? getMemoryToolNames(existing)
      : getReadOnlyMemoryToolNames(existing);
  return extra.length === 0 ? names : [...names, ...extra];
}

/**
 * The spec for one pane child, resolved from the parent's spawn options.
 *
 * Not pure in the strictest sense: it calls `sessionTaskDir()`, which creates
 * `<tmp>/pi-subagents-<uid>/<cwd>/<rootSessionId>/tasks` if it is missing. That is
 * the same directory the parent's own transcript and workflow scripts live in,
 * and the one call that guarantees it exists.
 *
 * `isolated` is not in the design's list of spawn options, but it has to be
 * here: `runAgent()` only injects the nested delegation tools when the type opted
 * in *and* the run is not isolated (`agent-runner.ts:952`), and the child cannot
 * make that call itself because the spec is the only thing it reads.
 *
 * `description` is likewise absent: it is the pane's label, not the child's
 * input — `buildNewLayerArgs()` takes it as `label`, and the task text reaches
 * the child as `prompt.md`.
 *
 * `toolScope.tools` is the *effective* set, not the type's raw `tools:` list:
 * `memoryAwareToolNames()` applies the same widening `runAgent()` does, so a
 * memory agent's pane child has the tools its memory block tells it to use.
 */
export function childSpecFromSpawn(input: {
  agentId: string;
  rootSessionId: string;
  parentAgentId?: string;
  depth: number;
  maxSubagentDepth: number;
  agentConfig: AgentConfig | undefined;
  type: string;
  cwd: string;
  configCwd?: string;
  isolated?: boolean;
  maxTurns?: number;
  structuredSchemaPath?: string;
  model: string;
  thinking: string;
  pane: { sessionId: string; windowId: string };
}): ChildSpec {
  // The result file lives beside the agent's other scratch files, in the
  // *parent's* task directory: a workspace spawn changes the child's cwd, but the
  // parent that reads the result back still lives where the config was found.
  const taskDir = sessionTaskDir(input.configCwd ?? input.cwd, input.rootSessionId);
  const config = input.agentConfig;
  // Same precedence as the in-process runner (`resolveEffectiveMaxTurns`): the
  // caller's override, else the type's own `max_turns`, with 0 meaning unlimited.
  // The project default is not carried here — the child loads the same settings
  // and applies it itself, so copying it would only risk disagreeing.
  const maxTurns = normalizeMaxTurns(input.maxTurns ?? config?.maxTurns);
  const spec: ChildSpec = {
    agentId: input.agentId,
    rootSessionId: input.rootSessionId,
    depth: input.depth,
    maxSubagentDepth: input.maxSubagentDepth,
    allowedSubagents: input.isolated ? false : (config?.allowedSubagents ?? false),
    resultPath: join(taskDir, `${input.agentId}.result.json`),
    cwd: input.cwd,
    toolScope: {
      tools: memoryAwareToolNames(input.type, config),
      excludeTools: config?.disallowedTools ?? [],
    },
    model: input.model,
    thinking: input.thinking,
    pane: input.pane,
  };
  // Absent rather than undefined: the spec is JSON on disk, and a null field reads
  // as "explicitly unset" to anyone debugging it.
  if (input.parentAgentId !== undefined) spec.parentAgentId = input.parentAgentId;
  if (input.configCwd !== undefined) spec.configCwd = input.configCwd;
  if (maxTurns !== undefined) spec.maxTurns = maxTurns;
  if (input.structuredSchemaPath !== undefined) spec.structuredSchemaPath = input.structuredSchemaPath;
  // `ext:` selectors are dropped when the run is isolated, exactly as
  // `parseExtSelectors()` receives nothing in that case in-process.
  const extSelectors = input.isolated ? undefined : config?.extSelectors;
  if (extSelectors && extSelectors.length > 0) spec.extSelectors = extSelectors;
  return spec;
}

/**
 * The trust answer a pane child is launched with. `-a` trusts the project's
 * `.pi` files for the run, `-na` ignores them — the same two answers pi offers a
 * human, so the child runs under the trust decision the parent session made
 * rather than stopping to ask in a pane nobody is reading.
 *
 * `-a` is only ever passed for a child whose working directory is the parent's
 * own project (or the parent's own workspace copy of it) — see
 * `childMayTrustProject()`. A spawn pointed at another repo gets `-na`, which is
 * what a human would have answered after seeing the trust prompt rather than a
 * free pass for files this session was never trusted with.
 */
const TRUST_FLAG = "-a";
const NO_TRUST_FLAG = "-na";

/**
 * Whether a child's `cwd` is covered by the parent's trust answer.
 *
 * `-a`/`-na` is a statement about the project-local `.pi` files of the
 * directory the child starts in. The parent was asked about *its* project, so
 * that answer covers a child working there — and a workspace spawn, which is the
 * parent's own copy of it (`options.workspaceBase` names what it was copied
 * from). Anywhere else is a different project with its own `.pi` files, and
 * vouching for them would grant a child what pi would have asked a human about.
 *
 * Lexical, not `realpath`: a symlinked path to the same tree is a trust
 * question pi itself cannot answer better, and `-na` on a doubt confines more.
 */
export function childMayTrustProject(input: {
  /** The parent session's own answer, from `ctx.isProjectTrusted()`. */
  parentTrusted: boolean;
  /** The parent session's own directory — the project it was trusted for. */
  projectRoot: string;
  /** The directory the child starts in. */
  childCwd: string;
  /** True when the child's `cwd` is a workspace copy of `projectRoot`. */
  projectCopy: boolean;
}): boolean {
  if (!input.parentTrusted) return false;
  if (input.projectCopy) return true;
  const root = resolve(input.projectRoot);
  const child = resolve(input.childCwd);
  return child === root || child.startsWith(root.endsWith(sep) ? root : root + sep);
}

/**
 * The argv the pane runs: `pi` as the parent's own build, told which spec it is
 * the child of.
 *
 * The prompt travels as `@<promptFile>` and the system prompt as a file path, so
 * argv stays a few hundred bytes however large the task is. `--provider` and
 * `--model` are passed by the caller and must both be there: `-ne` (or an
 * allowlist that omits the provider's own extension) makes `--provider`
 * unresolvable, so nothing may be inferred from the environment.
 *
 * The child's pi session id is the agent id. That is what lets the parent find
 * the transcript it tails (`<agentSessionDir>/…<id>.jsonl`) and reopen it from
 * `/agents` after the pane is gone; a uuid slice starts and ends alphanumeric,
 * which is what pi requires of a session id. `--name` is the record's handle
 * instead — what a person types, and the only name the agent answers to inside
 * the pane's own session.
 *
 * A resume passes `sessionFile` instead, and then pi is told to open that file:
 * the same transcript continues under a second process, which is the only way
 * a pane run can be continued after its first child has exited.
 */
export function buildChildCommand(input: {
  files: ChildFiles;
  spec: ChildSpec;
  agentConfig: AgentConfig | undefined;
  isolated: boolean | undefined;
  resolved: ResolvedResources;
  /** `process.execPath`, so the child is the same build as the parent. */
  piBinary: string;
  /** `["--provider", <name>, "--model", <id>]`, from the resolved model. */
  modelFlag: string[];
  /** `["--thinking", <level>]`, or empty when nothing set it. Must mirror `spec.thinking`: the spec is what the child reads for its own turn loop, this is what pi starts with. */
  thinkingFlag: string[];
  toolFlags: string[];
  /** `<getAgentDir()>/subagent-sessions/<rootSessionId>/`, outside the user's `/resume` list. */
  agentSessionDir: string;
  /**
   * What to tell the child about this project's trust — already narrowed by
   * `childMayTrustProject()` to "the parent trusts the project *and* the child
   * works in it".
   *
   * Not optional: a child that inherits no answer stops on a trust prompt in a
   * pane nobody is looking at, and each of the two answers is wrong for the
   * other case. `-na` is what a human gets for an untrusted project, so the
   * child sees exactly the project-local files its parent was allowed to.
   */
  projectTrusted: boolean;
  /**
   * What pi calls the child's session in its own UI: the record's handle
   * (`explore-2`), which is the name the user types to reach the agent. The
   * durable id stays in `--session-id` — a session is found by that, not by
   * this.
   */
  name: string;
  /**
   * The child's session file, when it is being relaunched on an existing one
   * (a resume). Replaces `--session-id`/`--session-dir`: `--session <path>`
   * opens the file itself, and passing both would be two answers to one
   * question.
   */
  sessionFile?: string;
}): string[] {
  // A terminal block's options have no `env` field, so the marker rides in the
  // command; child mode deletes it from `process.env` once read.
  // An unknown type keeps the in-process fallback's mode: `getConfig()` resolves
  // it to the general-purpose agent, whose `prompt_mode` is `append`
  // (`default-agents.ts`), so the parent prompt flows in exactly as it would
  // have in an SDK session. A known type that omits the field is `replace`.
  const promptMode = input.agentConfig?.promptMode ?? "append";
  const systemPromptFlag = promptMode === "append" ? APPEND_PROMPT_FLAG : REPLACE_PROMPT_FLAG;
  // The child's pi session is the agent id, which is what lets the parent find
  // the transcript it tails and reopen it from `/agents` after the pane is gone.
  const sessionFlags =
    input.sessionFile !== undefined
      ? ["--session", input.sessionFile]
      : ["--session-id", input.spec.agentId, "--session-dir", input.agentSessionDir];
  return [
    "/usr/bin/env",
    `PI_SUBAGENTS_CHILD_SPEC=${input.files.specFile}`,
    input.piBinary,
    ...sessionFlags,
    "--name",
    input.name,
    input.projectTrusted ? TRUST_FLAG : NO_TRUST_FLAG,
    systemPromptFlag,
    input.files.systemFile,
    ...confinementFlags({
      agentConfig: input.agentConfig,
      isolated: input.isolated,
      resolved: input.resolved,
    }),
    ...input.modelFlag,
    ...input.thinkingFlag,
    ...input.toolFlags,
    `@${input.files.promptFile}`,
  ];
}

/**
 * The `rex` argument vector that creates the child's pane: a floating terminal
 * layer in the parent's own window, created unfocused and running the command
 * verbatim.
 *
 * The `shell` option is deliberately absent. Measured on Rex 0.0.1793420730,
 * `"shell": "none"` with the default `login: true` runs the command under
 * `/usr/bin/login`, which then reports `exit_code: 0` for every outcome; leaving
 * the key out keeps argv verbatim and reports the real status, which is what the
 * pane run needs to tell a crash from a clean exit.
 *
 * `exit.on_completion` is left at Rex's default of true: the pane closes itself
 * when the child finishes, a failing one included — a `pi` that dies takes its
 * pane with it within a second or two rather than leaving it open. Completion
 * and failure are therefore read from the child's result file and its exit
 * status, never from a pane that survived the exit.
 *
 * The returned vector excludes the `rex` executable itself — the caller spawns
 * it.
 */
export function buildNewLayerArgs(input: {
  sessionId: string;
  windowId: string;
  label: string;
  command: string[];
  cwd: string;
  bounds: [number, number, number, number];
}): string[] {
  const request = {
    session_id: input.sessionId,
    window_id: input.windowId,
    bounds: input.bounds,
    focus: false,
    layout: {
      block: {
        flavor: "com.superlogical.terminal.shell",
        label: input.label,
        options: {
          command: input.command,
          cwd: input.cwd,
          exit: { on_completion: true },
        },
      },
    },
  };
  return ["api", "call", "-s", input.sessionId, "session.new_layer", JSON.stringify(request)];
}

export { paneBoundsForIndex } from "./pane-bounds.js";
