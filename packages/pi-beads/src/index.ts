/**
 * pi-beads-lean
 * -------------
 * Context-lean integration between pi and the beads (`bd`) task tracker.
 *
 * Design goals (measured on bd 1.0.3):
 *  - `bd prime` (full)      ~1065 tok  -> injected EVERY turn by other plugins = 1065 x N
 *  - `bd prime --mcp` (lean) ~141 tok  -> we inject ONCE per session segment instead
 *  - compact read tools turn `bd ... --json` (148-569 tok raw) into digests (~16-208 tok)
 *  - writes are already cheap (3-19 tok) so they pass through bd directly
 *
 * Multi-repo (hydration) aware:
 *  - READS (ready/list/show/prime) run against the umbrella aggregate (~/OpenProdent or
 *    $PI_BEADS_ROOT) so the agent sees tasks from EVERY repo at once, tagged by id prefix.
 *  - WRITES (create/update/close/dep) are ROUTED to the owning repo by the issue-id prefix
 *    (crmback-* -> crm-backend, lguard-* -> logtoorgguard, ...), then the repo's JSONL is
 *    re-exported and the umbrella re-synced so reads stay fresh. Writing into the aggregate
 *    directly would hit throwaway copies, so we never do that.
 *  - If no umbrella is found, it degrades to plain single-repo mode (original behavior).
 *
 * Pure CLI: the agent interacts with beads through in-process tools (no MCP transport).
 * beads' MCP server is deliberately NOT used — per beads' own docs it adds ~10-50k tokens
 * of tool schemas and only exists for shell-less clients (Claude Desktop, Amp).
 *
 * Typed as `any` to keep the extension dependency-free at load time; the live API is
 * injected by pi. See https://pi.dev / context7 /earendil-works/pi for the typed surface.
 */

import { execFile } from "node:child_process";
import { writeFileSync, mkdtempSync, rmSync, realpathSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { promisify } from "node:util";
import * as path from "node:path";
import { fileURLToPath } from "node:url";
import { bounded, detect, nodeExec } from "pi-vcs";
import { classifyBdFailure, formatBdTimeout, withTransientRetry } from "./lock-retry.ts";

const pexec = promisify(execFile);

/**
 * How long one probe of the checkout may take, for the workspace key.
 *
 * The one probe this replaced was given five seconds; pi-vcs's `status` issues several subprocesses
 * on the same question, and an unbounded one would hang a pour on a wedged jj or git with nothing to
 * report. The bound goes on the exec, not on a verb, because `status` decides for itself which
 * commands to run — and pi-vcs's `bounded` is the one place that rule lives, including the exception
 * it makes for the single mutating command `status` can reach (a first `jj git colocation enable`),
 * which a read deadline must not kill half-way.
 */
const WORKSPACE_KEY_TIMEOUT_MS = 5000;


// Skill ships INSIDE this plugin (../skills relative to src/index.ts) and is
// registered via the `resources_discover` event — so it travels with the package
// and never depends on a file being hand-placed in the agent's skills folder.
const SKILLS_DIR = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "skills",
);

const TOOL = {
  ready: "beads_ready",
  list: "beads_list",
  show: "beads_show",
  deps: "beads_deps",
  create: "beads_create",
  createList: "beads_create_list",
  update: "beads_update",
  close: "beads_close",
  dep: "beads_dep",
  undep: "beads_undep",
  comment: "beads_comment",
  comments: "beads_comments",
  reopen: "beads_reopen",
  gateCreate: "beads_gate_create",
  gateResolve: "beads_gate_resolve",
  molPour: "beads_mol_pour",
  molShow: "beads_mol_show",
  promote: "beads_promote",
  memories: "beads_memories",
  stale: "beads_stale",
  lint: "beads_lint",
  molCurrent: "beads_mol_current",
  molReady: "beads_mol_ready",
};

// ---- code-mode exposure ---------------------------------------------------
// Design: docs/superpowers/specs/2026-09-30-codemode-adoption-design.md
// Every beads tool leaves `direct` exposure. The codemode tool lists these under
// one namespace; `deferred` tools are reachable only through `searchTools()` /
// `ALL_TOOLS` inside a script, which keeps them out of its inline token budget.
export const BEADS_NAMESPACE = {
  name: "beads",
  description: "Beads issue tracker — umbrella aggregate across all repos",
} as const;

/** Listed by the codemode tool, subject to its inline budget. */
export const BEADS_CODEMODE_TOOLS = [
  "beads_ready",
  "beads_list",
  "beads_show",
  "beads_deps",
  "beads_create",
  "beads_create_list",
  "beads_update",
  "beads_close",
  "beads_comment",
  "beads_comments",
  "beads_dep",
  "beads_undep",
] as const;

/** Reachable only via searchTools()/ALL_TOOLS inside a codemode script. */
export const BEADS_DEFERRED_TOOLS = [
  "beads_reopen",
  "beads_promote",
  "beads_gate_create",
  "beads_gate_resolve",
  "beads_mol_pour",
  "beads_mol_show",
  "beads_mol_current",
  "beads_mol_ready",
  "beads_memories",
  "beads_stale",
  "beads_lint",
] as const;

export const BEADS_TOOL_EXPOSURE: Record<string, "codemode" | "deferred"> =
  Object.fromEntries([
    ...BEADS_CODEMODE_TOOLS.map((n) => [n, "codemode"] as const),
    ...BEADS_DEFERRED_TOOLS.map((n) => [n, "deferred"] as const),
  ]);

/** Spread into every tool definition in this file. */
const beadsExposure = (name: string) => ({
  exposure: BEADS_TOOL_EXPOSURE[name],
  namespace: BEADS_NAMESPACE,
});

// ---- undeclared-argument guard ---------------------------------------------
// A tool's `parameters.properties` is the contract the *model* is held to, but pi itself
// does not filter arguments against it: pi 0.99.2's `validateToolArguments`
// structuredClones the arguments, normalises null-valued *declared* optional keys
// (`normalizeOptionalNulls`), runs TypeBox `Convert` (declared keys only) and returns the
// object UNCHANGED as soon as the schema check passes. Nothing deletes an undeclared key.
// Both paths run through that same function: the direct path via `prepareToolCall`, the
// codemode nested path via `NestedToolCallRunner._executeNestedToolCall` -> `runToolCall`
// -> `prepareToolCall`.
//
// The probe that looked like pi stripping (pi 0.99.2: a tool declaring only `foo`, called
// with {"foo":"a","bar":"b"}, received {"foo":"a"}, silently; adding
// `additionalProperties: false` did not make pi reject either) was measuring the *provider*:
// pi asks for strict tool sampling via `makeStrictJsonSchema`, which sets
// `additionalProperties = false` on the schema sent upstream - and that request defaults OFF
// (`convertResponsesTools`: `defaultStrict = options?.strict === undefined ? false :
// options.strict`; only `resolveJsonSchemaStrictSampling` on a strict-capable model turns it
// on). So whether a *direct* call carries an undeclared key depends on the provider/model,
// and when it does this guard is the only thing that makes the key loud.
//
// The codemode nested path is where the bug was found: `tools.beads_update({ ... })` inside
// a script hands the object over intact, and an undeclared key used to be ignored while the
// tool answered success (pi-packages-5ov5). This guard closes both paths by naming the keys
// it will not apply. Do not delete it as unreachable: the scripted path always delivers the
// object intact, and the direct path can too - that is how the bug was found.
//
// Deliberate limits: top-level keys only (a `tasks[]` item in beads_create_list is a
// nested surface with no schema of its own to derive from), and write-capable tools only.
// Every mutating tool is in the set, including the two that declare an `outputSchema`
// (`beads_memories`, `beads_ready`): a rejection carries `structuredContent` whenever the
// tool declares one, so schema-declaring tools are guarded rather than excluded.
// The contract this enforces is documented in `docs/pi-extension-args-contract.md`.
const WRITE_TOOLS = new Set<string>([
  // `beads_ready` is a read tool except for `claim: true`, which runs
  // `bd update <id> --claim`; guarded because it can mutate.
  TOOL.ready,
  TOOL.memories,
  TOOL.create,
  TOOL.createList,
  TOOL.update,
  TOOL.close,
  TOOL.dep,
  TOOL.undep,
  TOOL.comment,
  TOOL.reopen,
  TOOL.promote,
  TOOL.gateCreate,
  TOOL.gateResolve,
  TOOL.molPour,
]);

// Type allowlists, enforced before the value reaches bd (a typo must not
// silently persist a junk edge; bd itself accepts arbitrary --type strings).
// Verified against `bd link --help` / `bd gate create --help` on bd 1.2.2.
export const DEP_LINK_TYPES = [
  "blocks",
  "tracks",
  "related",
  "parent-child",
  "discovered-from",
];
export const GATE_TYPES = ["human", "timer", "gh:run", "gh:pr"];

export function workspaceKey(canonicalPath: string): string {
  const canonical = String(canonicalPath ?? "")
    .trim()
    .replace(/\/+$/, "");
  return createHash("sha256").update(canonical).digest("hex").slice(0, 12);
}

export interface BeadsRuntime {
  bd: (
    args: string[],
    cwd?: string,
    timeout?: number,
  ) => Promise<{ ok: boolean; out: string; err: string }>;
  dirForPrefix: (id: string) => string | null;
  afterWrite: (repoDir: string) => Promise<void>;
}

// shared runtime for sibling extensions (e.g. cost-tracking): populated when
// the factory runs so a separate extension module can write beads safely.
let beadsRuntime: BeadsRuntime | null = null;
export function getBeadsRuntime(): BeadsRuntime | null {
  return beadsRuntime;
}

export default function piBeadsLean(pi: any) {
  let activeCwd: string = process.cwd();

  // ---- multi-repo state (resolved at session_start) ----
  let umbrella: string = activeCwd; // dir whose .beads is the read aggregate (or the single repo)
  let isUmbrella = false; // true when umbrella hydrates additional repos
  const prefixToDir = new Map<string, string>(); // issue-id prefix -> owning repo dir (write routing)
  const basenameToDir = new Map<string, string>(); // repo folder name -> repo dir (create targeting)
  let defaultRepoDir: string | null = null; // repo that contains activeCwd (default create target)

  let beadsReady = false; // umbrella .beads reachable
  let needPrime = true; // inject lean prime on next turn (reset at start + after compaction)
  let needSync = true; // umbrella aggregate may be stale -> resync before next read
  let topologyReady = false; // resolveTopology completed against a reachable DB
  let topologyInFlight: Promise<void> | null = null;
  let lastResolveFailedAt = 0; // Date.now() of the last failed pass
  const RESOLVE_RETRY_MS = 5000; // failure throttle

  // ---- bd runner (execFile = no shell injection); cwd selects which DB bd resolves ----
  // Every bd call is wrapped in withTransientRetry: a transient embedded-dolt
  // lock (non-zero exit + lock text) OR a timeout/cancellation kill is retried
  // with bounded backoff, while any other failure is returned immediately
  // unchanged via the same { ok, out, err }. An exhausted cancellation returns a
  // concise formatted timeout message instead of the raw `context canceled`.
  async function bd(
    args: string[],
    cwd: string = umbrella,
    timeout = 15000,
  ): Promise<{ ok: boolean; out: string; err: string }> {
    let lastClass: "lock" | "cancel" | null = null;
    let attempts = 0;
    const value = await withTransientRetry<{ ok: boolean; out: string; err: string }>(async () => {
      attempts += 1;
      try {
        const { stdout } = await pexec("bd", args, {
          cwd: cwd || process.cwd(),
          maxBuffer: 8 * 1024 * 1024,
          timeout,
        });
        lastClass = null;
        return { value: { ok: true, out: stdout ?? "", err: "" }, class: null as "lock" | "cancel" | null };
      } catch (e: any) {
        const err = (e?.stderr || e?.message || "bd failed").toString().trim();
        const cls = classifyBdFailure(err, { killed: e?.killed === true });
        lastClass = cls;
        return { value: { ok: false, out: e?.stdout ?? "", err }, class: cls };
      }
    });
    if (lastClass === "cancel") {
      return { ok: false, out: "", err: formatBdTimeout(attempts, timeout) };
    }
    return value;
  }

  // ---- workspace label helpers (multi-worktree disambiguation) ----
  function canonicalWorkspacePath(p: string): string {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  }

  // The key names the CHECKOUT, never the directory a session happens to sit in: the pour guard
  // compares `ws:<key>` labels across runs, so it has to be the same in every subdirectory and
  // stable from one run to the next. pi-vcs's `detect` answers `root` for either VCS (a branch or a
  // bookmark would move under the same work, so the key stays a path) and nothing else, which is
  // what this needs: `status` would also read the branch, the dirty diff and the workspace list,
  // and the key would throw all three away. The module owns its own subprocess boundary
  // (`nodeExec`, never a shell) exactly as `bd` above does — bounded, so a wedged probe costs a
  // fallback rather than a hung tool.
  async function resolveWorkspaceKey(cwd: string): Promise<string> {
    let top = canonicalWorkspacePath(cwd);
    try {
      const { root } = await detect(bounded(nodeExec, WORKSPACE_KEY_TIMEOUT_MS), cwd);
      if (root) top = canonicalWorkspacePath(root);
    } catch {
      // no checkout here (or one that could not be read): fall back to the session cwd
    }
    return workspaceKey(top);
  }

  // ---- pour guard: refuse a second molecule for a workspace that already has one ----
  // `bd list --json` answers as a bare array or an `{issues:[...]}` envelope; anything
  // else is unreadable. A FAILED probe is not an empty one: an unreadable answer reports
  // `failed` so the caller pours anyway with a loud note instead of stalling the whole
  // workflow (the guard has no override).
  const rowsOrNull = (o: any) => (Array.isArray(o) ? o : o?.issues);
  async function probeWorkspaceMolecules(
    wsKey: string,
    repoDir: string,
  ): Promise<{ molecules: { id: string; beadId: string | null }[]; failed: boolean }> {
    const r = await bd(["list", "--type", "molecule", "--label", `ws:${wsKey}`, "--json"], repoDir);
    if (!r.ok) return { molecules: [], failed: true };
    const rows = rowsOrNull(jparse(r.out));
    if (!Array.isArray(rows)) return { molecules: [], failed: true }; // unrecognized != empty
    const molecules: { id: string; beadId: string | null }[] = [];
    for (const row of rows as any[]) {
      // A finished molecule must never refuse a pour. bd excludes closed issues from
      // `bd list` today, so a closed root cannot reach us — but the guard states the
      // invariant itself instead of depending on that default.
      if (row?.status === "closed") continue;
      if (typeof row?.id !== "string" || !row.id) return { molecules: [], failed: true };
      const beadId =
        (Array.isArray(row.dependencies) ? row.dependencies : [])
          .map((d: any) => d?.depends_on_id)
          .find((x: any) => typeof x === "string" && x) ?? null;
      molecules.push({ id: row.id, beadId });
    }
    return { molecules, failed: false };
  }

  const stepLabelOf = (s: any) =>
    (Array.isArray(s?.labels) ? s.labels : []).find(
      (l: any) => typeof l === "string" && l.startsWith("step:"),
    ) ?? "step:?";

  // `bd mol current <root> --json` answers as an array of molecule frames (bd may also
  // hand back a bare object); the first frame is the one for the root we asked about.
  function molCurrentFrame(o: any): any {
    const first = Array.isArray(o) ? o[0] : o;
    return first && typeof first === "object" ? first : null;
  }

  // Render one step bd named (a `current_step` or a `next_step`) as
  // `step:<key> \u2014 <title> (<id>)`. The `step:` label comes from the step itself when bd
  // stamps it, else from the listing row with the same id — steps are resolved by that
  // label, never by title.
  function namedStepRef(s: any, rows: any[] | null): string | null {
    if (!s || typeof s !== "object") return null;
    const id = typeof s.id === "string" ? s.id : "";
    const title = typeof s.title === "string" ? s.title : "";
    if (!id && !title) return null;
    let labels: any[] = Array.isArray(s.labels) ? s.labels : [];
    if (labels.length === 0) {
      const row = (rows ?? []).find((x: any) => !!id && x?.id === id);
      labels = Array.isArray(row?.labels) ? row.labels : [];
    }
    const label = labels.find((l: any) => typeof l === "string" && l.startsWith("step:"));
    const name = [label, title].filter(Boolean).join(" \u2014 ");
    // A named step with an id but neither a `step:` label nor a title has only the id
    // to name it by: print that alone, never a bare " (id)" with a stray leading space.
    if (!name) return id ? `(${id})` : null;
    return id ? `${name} (${id})` : name;
  }

  // The resume point is bd's to name, not the listing's: `bd list --parent <root> --all
  // --include-gates` answers in bead-id order, which is NOT workflow order (a real molecule
  // lists `step:verify` before `step:implement`), so "the first row that is not closed" is
  // only a fallback — and it says so when it is used.
  async function describeResumePoint(
    root: string,
    rows: any[] | null,
    repoDir: string,
  ): Promise<string> {
    const r = await bd(["mol", "current", root, "--json"], repoDir);
    const answer = r.ok ? jparse(r.out) : null;
    const frame = r.ok ? molCurrentFrame(answer) : null;
    const named =
      namedStepRef(frame?.current_step, rows) ?? namedStepRef(frame?.next_step, rows);
    if (named) return `    resume here: ${named}`;
    // bd answered with a readable empty frame list (`[]`) names no current or next step —
    // that is NOT output we could not read, so the two must not share a label.
    const namedNothing = !!frame || (Array.isArray(answer) && answer.length === 0);
    const why = !r.ok
      ? `bd mol current failed: ${firstLine(r.err) || "unknown error"}`
      : namedNothing
        ? "bd names no current or next step"
        : "bd mol current output was unreadable";
    // a gate is resolved, not worked: the fallback names the first unclosed row that is
    // not a gate, since the listing now includes gate rows (`--include-gates`).
    const first = (rows ?? []).find(
      (s: any) => s?.status !== "closed" && s?.issue_type !== "gate",
    );
    if (!first)
      return rows
        ? `    resume here: none \u2014 every step in the listing above is closed (${why})`
        : `    resume here: unknown \u2014 ${why}`;
    return (
      `    resume here: ${stepLabelOf(first)} \u2014 ${trunc(String(first?.title ?? first?.id ?? ""), 60)} (${first?.id})\n` +
      `      (${why}; this is the first unclosed row in the listing above \u2014 the listing's order, not the workflow's)`
    );
  }

  // One refusal detail per unfinished molecule: root id, the bead it is linked to,
  // done/total, every step's `step:<key>` label + raw bd status, and the resume point bd
  // names \u2014 so the reader never has to re-derive step keys or trust listing order.
  async function describeWorkspaceMolecule(
    m: { id: string; beadId: string | null },
    repoDir: string,
  ): Promise<string> {
    const head = `${m.id}${m.beadId ? ` (bead ${m.beadId})` : " (no linked bead)"}`;
    const r = await bd(["list", "--parent", m.id, "--all", "--include-gates", "--json"], repoDir);
    const rows = r.ok ? rowsOrNull(jparse(r.out)) : null;
    const list = Array.isArray(rows) ? rows : null;
    const resume = await describeResumePoint(m.id, list, repoDir);
    if (!list) {
      const why = r.ok ? "unrecognized bd output" : firstLine(r.err) || "bd list failed";
      return [
        `${head} \u2014 progress unknown (could not read its steps: ${why})`,
        resume,
      ].join("\n");
    }
    const done = list.filter((s: any) => s?.status === "closed").length;
    const steps = list.map((s: any) => {
      // the RAW bd status: in_progress/blocked/deferred say where work stopped
      const status = typeof s?.status === "string" && s.status ? s.status : "unknown";
      return `    - ${stepLabelOf(s)} [${status}] ${trunc(String(s?.title ?? s?.id ?? ""), 60)}`;
    });
    return [`${head} \u2014 ${done}/${list.length} steps done`, ...steps, resume].join("\n");
  }

  function workspaceMoleculeRefusal(details: string[], rootIds: string[]): string {
    const clears = rootIds.map((r) => `      bd delete ${r} --cascade --force`).join("\n");
    return [
      "bd mol pour refused: this workspace already has a molecule in flight.",
      ...details,
      "",
      "Nothing was poured. Ask the user which way to go:",
      "  - carry on with it: use the root id above and resume at the step the 'resume here' line names;",
      "  - clear it and pour fresh:",
      clears,
      "    \u2014 removes the molecule, its steps, and the beads created under them.",
    ].join("\n");
  }

  // ---- resolution helpers ----
  const firstLine = (s: string) => (s.split("\n")[0] ?? "").trim();
  // `bd create --silent` prints JUST the minted id on the last (non-empty) stdout line
  const lastId = (s: string) => (s.trim().split("\n").pop() ?? "").trim();

  async function beadsDirOf(dir: string): Promise<string> {
    const r = await bd(["where"], dir);
    if (!r.ok) return "";
    const l = firstLine(r.out);
    return l.includes(".beads") ? l : "";
  }
  async function repoRootOf(dir: string): Promise<string> {
    const b = await beadsDirOf(dir);
    return b ? path.dirname(b) : "";
  }
  async function additionalRepos(root: string): Promise<string[]> {
    const r = await bd(["repo", "list"], root);
    const dirs: string[] = [];
    for (const ln of r.out.split("\n")) {
      const m = ln.match(/^\s*-\s+(\/.+?)\s*$/);
      if (m) dirs.push(m[1]);
    }
    return dirs;
  }
  async function nativePrefixOf(dir: string): Promise<string> {
    // a repo's native prefix from `bd where` ("  prefix: prod"); called for
    // every repo (umbrella and each hydrated sub-repo)
    const r = await bd(["where"], dir);
    const m = r.out.match(/^\s*prefix:\s*(\S+)/m);
    return m ? m[1] : "";
  }
  function longestCommonPrefix(strings: string[]): string {
    if (strings.length === 0) return "";
    let p = strings[0];
    for (const s of strings.slice(1)) {
      let i = 0;
      while (i < p.length && i < s.length && p[i] === s[i]) i++;
      p = p.slice(0, i);
      if (!p) break;
    }
    return p;
  }
  // strip a trailing `.N` step suffix and any `-mol-…` segment so a molecule
  // step id (e.g. proj-mol-1.2) and its root (proj-mol-1) normalize alike.
  function stripIdSuffix(id: string): string {
    let s = String(id).replace(/\.[^.]*$/, "");
    const mol = s.indexOf("-mol-");
    if (mol > 0) s = s.slice(0, mol);
    return s;
  }
  // A minted id suffix is short and alphanumeric (e.g. '1a2', 'c4fj'). Only when the
  // tail after the last hyphen looks like one do we treat what precedes it as a
  // prefix; otherwise a molecule-root id (stripped to 'pi-packages') would yield a
  // bogus 'pi'. Returning "" lets routing fall back to basename/default.
  const ID_SUFFIX_RE = /^[0-9a-z]{1,6}$/i;
  function prefixFromId(id: string): string {
    const s = stripIdSuffix(id);
    const dash = s.lastIndexOf("-");
    if (dash < 0) return s; // dashless prefix is itself — no truncation risk
    if (dash === 0) return ""; // malformed leading hyphen
    return ID_SUFFIX_RE.test(s.slice(dash + 1)) ? s.slice(0, dash) : "";
  }
  // Derive a repo prefix from sampled ids. With >=2 ids the longest common prefix
  // recovers a DASHED native prefix (e.g. pi-packages) rather than the first
  // hyphen-delimited token; suffixes are already stripped by normalization, so the
  // LCP cannot end in '-mol'. A dashless LCP is itself the prefix. A fully empty
  // LCP falls back to the conservative single-id rule.
  function derivePrefixFromIds(ids: string[]): string {
    const norm = ids.map(stripIdSuffix).filter(Boolean);
    if (norm.length === 0) return "";
    if (norm.length === 1) return prefixFromId(norm[0]);
    const lcp = longestCommonPrefix(norm);
    if (!lcp) return prefixFromId(norm[0]);
    const cut = lcp.lastIndexOf("-");
    if (cut <= 0) return lcp; // dashless LCP (e.g. 'crmback') is the prefix
    const tail = lcp.slice(cut + 1);
    // The LCP may end exactly at the separator ('pi-packages-'), or leave a
    // partial minted-suffix fragment ('crmback-1a'). Only those mean the part
    // before the hyphen is the prefix; otherwise the hyphen belongs to a dashed
    // prefix ('pi-packages') and must be kept.
    if (tail === "" || ID_SUFFIX_RE.test(tail)) return lcp.slice(0, cut);
    return lcp;
  }
  async function samplePrefixOf(repoDir: string): Promise<string> {
    // a per-repo DB only holds its own issues -> any id reveals the prefix.
    const r = await bd(["list", "--all", "-n", "5", "--json"], repoDir);
    if (r.ok) {
      try {
        const a = JSON.parse(r.out);
        const rows = Array.isArray(a) ? a : (a?.issues ?? []);
        const ids = rows.map((x: any) => x?.id).filter(Boolean).map(String);
        return derivePrefixFromIds(ids);
      } catch {
        /* ignore */
      }
    }
    return "";
  }

  // PI_BEADS_ROOT names a repo registry from outside the cwd walk. It is trimmed,
  // `~`-expanded and resolved here and nowhere else, so the path the unknown-repo
  // message names is the path resolution actually consulted (never a raw `~/ws`).
  // Blank input maps to "" rather than resolving to the cwd, which keeps "override
  // not set" distinct from a real path.
  const expandRootPath = (raw: string) => {
    const t = String(raw).trim();
    return t ? path.resolve(t.replace(/^~(?=$|\/)/, process.env.HOME || "~")) : "";
  };

  async function resolveTopology(): Promise<void> {
    topologyReady = false;
    prefixToDir.clear();
    basenameToDir.clear();
    defaultRepoDir = null;

    // 1) find the umbrella root. The helper returns "" for an unset/blank override, which
    // is what keeps the "no override" case distinct from a resolved path.
    let root = expandRootPath(process.env.PI_BEADS_ROOT || "");
    // Usable-DB gate at the same root readiness is decided from: PI_BEADS_ROOT when
    // set (the umbrella may be unrelated to cwd), else the session cwd. One probe on
    // the bail path; the healthy path still re-probes the umbrella below. When beads
    // is absent, bail before any topology walk (vle7).
    if (!(await bd(["info"], root || activeCwd)).ok) {
      beadsReady = false;
      return;
    }
    if (!root) {
      // walk up: a hydrated umbrella is a .beads whose config lists additional repos
      let d = activeCwd;
      for (let i = 0; i < 12 && d; i++) {
        const bdir = await beadsDirOf(d);
        if (!bdir) break;
        const cand = path.dirname(bdir);
        if ((await additionalRepos(cand)).length > 0) {
          root = cand;
          break;
        }
        const parent = path.dirname(cand);
        if (parent === cand) break;
        d = parent;
      }
    }

    if (root) {
      umbrella = root;
      isUmbrella = true;
      const repos = await additionalRepos(umbrella);
      const umbrellaPrefix = await nativePrefixOf(umbrella);
      basenameToDir.set(path.basename(umbrella), umbrella);
      // Members claim prefixes FIRST: a member's `bd where` can resolve upward to
      // the umbrella, which would otherwise let it steal the umbrella's prefix and
      // misroute umbrella writes. When a member reports the umbrella's own prefix,
      // fall back to sampling the member's DB. First claim wins (no overwrite).
      for (const dir of repos) {
        basenameToDir.set(path.basename(dir), dir);
        const np = await nativePrefixOf(dir);
        const pfx = np && np !== umbrellaPrefix ? np : await samplePrefixOf(dir);
        if (pfx && !prefixToDir.has(pfx)) prefixToDir.set(pfx, dir);
      }
      if (umbrellaPrefix && !prefixToDir.has(umbrellaPrefix)) prefixToDir.set(umbrellaPrefix, umbrella);
      const ar = await repoRootOf(activeCwd);
      defaultRepoDir = ar && ar !== umbrella ? ar : null;
    } else {
      // single-repo / no umbrella -> behave like the original plugin
      umbrella = (await repoRootOf(activeCwd)) || activeCwd;
      isUmbrella = false;
      basenameToDir.set(path.basename(umbrella), umbrella);
      const pfx = (await nativePrefixOf(umbrella)) || (await samplePrefixOf(umbrella));
      if (pfx) prefixToDir.set(pfx, umbrella);
      defaultRepoDir = umbrella;
    }

    beadsReady = (await bd(["info"], umbrella)).ok;
    topologyReady = beadsReady;
    needSync = true;
    needPrime = true;
  }

  // Lazy, single-flight, throttled topology resolution. Routed tools await this so a
  // transient failure at session_start does not poison the session. A healthy topology
  // is a no-op; after a failed pass, retry at most once per RESOLVE_RETRY_MS.
  async function ensureTopology(): Promise<void> {
    if (topologyReady) return;
    if (topologyInFlight) return topologyInFlight;
    if (Date.now() - lastResolveFailedAt < RESOLVE_RETRY_MS) return;
    topologyInFlight = resolveTopology()
      .catch(() => {
        /* bd() never throws; guard only */
      })
      .finally(() => {
        topologyInFlight = null;
        if (!beadsReady) lastResolveFailedAt = Date.now();
      });
    return topologyInFlight;
  }

  // refresh the aggregate before a read, at most once per "dirty" window
  async function ensureFresh(): Promise<void> {
    if (!isUmbrella || !needSync) return;
    await bd(["repo", "sync"], umbrella, 60000);
    needSync = false;
  }
  // after a routed write: re-export the repo's JSONL so the next `repo sync` sees it
  async function afterWrite(repoDir: string): Promise<void> {
    if (isUmbrella) {
      await bd(["export", "-o", ".beads/issues.jsonl"], repoDir, 30000);
      needSync = true;
    }
    pi.events.emit("beads:changed");
  }

  function dirForPrefix(id: string): string | null {
    const s = String(id);
    let bestKey: string | null = null;
    for (const pfx of prefixToDir.keys()) {
      if ((s === pfx || s.startsWith(pfx + "-")) && (bestKey === null || pfx.length > bestKey.length)) {
        bestKey = pfx;
      }
    }
    return bestKey ? (prefixToDir.get(bestKey) ?? null) : null;
  }
  function resolveRepoTarget(repoParam?: string): string | null {
    if (!repoParam) return null;
    const k = String(repoParam).trim();
    return (
      basenameToDir.get(k) ??
      prefixToDir.get(k) ??
      (basenameToDir.get(path.basename(k)) || null)
    );
  }
  const errText = (r: { err?: string | null }) => (r?.err ?? "").trim() || "unknown error";

  // ---- blocked-close refusals ------------------------------------------------
  // `bd close` refuses to close an issue whose blockers are open:
  //   cannot close blocked issue: X is blocked by [Y Z] (use --force to override)
  // Relayed verbatim, that message advertises `--force`, which this tool cannot pass (there is no
  // force parameter, deliberately: force-closing a molecule step breaks the gate chain), so 83
  // refusals in a 21-day sweep left the caller with an instruction it could not follow — 11
  // retried the same close and 4 shelled out to `bd close --force`. The refusal now names the
  // blockers and, for EACH one, the move that actually works: a caller cannot tell a gate
  // from a plain step by its id alone, and the two need different calls (resolve the gate, or
  // close the plain step first). The `--force` hint is stripped everywhere.
  const BLOCKED_CLOSE_LINE = /cannot close blocked issue:\s*(\S+)\s+is blocked by\s*\[([^\]]*)\]/;
  // bd prints "✓ Closed <id> — …" on stdout. The glyph is cosmetic (bd suppresses marks when
  // stdout is not a TTY), so only the word is required: without this half, a partial close looks
  // like a total failure, which is the lie this branch removes.
  const CLOSED_LINE = /^\s*(?:\u2713\s*)?Closed\s+(\S+)/;

  const stripForceHint = (text: string) =>
    text.replace(/\s*\(use --force to override\)/gi, "").trim();

  // Refusal lines a blocked clause already accounts for, removed from the text of an unrelated
  // failure. Used only where another id's error is appended: the refusal names an id that has
  // its own clause above, so echoing it there reads as though THIS id were the blocked one.
  const withoutRefusalLines = (text: string) =>
    text
      .split("\n")
      .filter((line) => !BLOCKED_CLOSE_LINE.test(line))
      .join("\n")
      .trim();

  const parseBlockedRefusals = (err: string) => {
    const out: { id: string; blockers: string[] }[] = [];
    for (const line of stripForceHint(err).split("\n")) {
      const m = BLOCKED_CLOSE_LINE.exec(line);
      if (m) out.push({ id: m[1], blockers: m[2].split(/\s+/).filter(Boolean) });
    }
    return out;
  };

  // bd closes what it can and exits non-zero for the rest, printing the successes on stdout.
  // The per-repo loop used to discard that half, so a mixed batch reported a total failure.
  const parseClosedIds = (out: string) => {
    const ids: string[] = [];
    for (const line of out.split("\n")) {
      const m = CLOSED_LINE.exec(line);
      if (m) ids.push(m[1]);
    }
    return ids;
  };

  // One line per refused issue, one clause per blocker. The blocker list itself is NOT repeated
  // here — the refusal clause already spells out `blocked: X by A, B`, and saying it twice buries
  // the move this half exists to deliver. The caller cannot tell a gate from a plain step by its
  // id, so every blocker carries BOTH legal calls and the probe that decides.
  const blockedSummary = (blocked: { id: string; blockers: string[] }[]) =>
    blocked
      .map((b) => (b.blockers.length ? `${b.id} by ${b.blockers.join(", ")}` : b.id))
      .join("; ");
  const blockedRemedy = (blocked: { id: string; blockers: string[] }[]) =>
    blocked
      .map((b) => {
        // bd can print an empty blocker list. Rendering it produced `- X is blocked by : ` — a
        // clause with nothing after it, which is the non-actionable shape this fix removes.
        if (b.blockers.length === 0) {
          return `  - ${b.id}: no blocker named — beads_deps({ ids: "${b.id}" }) shows what holds it`;
        }
        const per = b.blockers
          .map(
            (x) =>
              `${x} — beads_gate_resolve({ id: "${x}" }) if it is a gate, ` +
              `else beads_close({ ids: "${x}" }) first`,
          )
          .join("; ");
        return `  - ${b.id}: ${per}`;
      })
      .join("\n") +
    // The probe is beads_show, not beads_deps: the beads_deps TEXT digest carries no issue_type
    // (only its structured payload does), so it cannot answer "gate or plain step?" from text.
    '\n  beads_deps({ ids: "<blocker>" }) shows the tree; beads_show({ id: "<blocker>" })' +
    " names the blocker's type, which the beads_deps digest omits." +
    // Demoted to the last line, with its argument shape: beads_undep deletes a gate edge.
    '\n  beads_undep({ issue, blocker }) only when the dependency itself is wrong.';
  function resolveCreateTarget(repoParam?: string, verb = "create"): { dir: string } | { error: string } {
    const supplied = repoParam !== undefined && repoParam !== null && String(repoParam).trim() !== "";
    if (!supplied) {
      return defaultRepoDir
        ? { dir: defaultRepoDir }
        : { error: `specify repo (one of: ${knownRepos()}) — cannot ${verb} in the umbrella aggregate` };
    }
    const dir = resolveRepoTarget(repoParam);
    return dir ? { dir } : { error: unknownRepoMessage(repoParam) };
  }
  const knownRepos = () =>
    Array.from(new Set([...basenameToDir.keys(), ...prefixToDir.keys()])).join(", ");

  // The one unknown-repo message, shared by every tool that accepts a `repo` name.
  //
  // It used to read `unknown repo 'x' (known: )` when the registry was empty — the normal
  // single-repo state, where `knownRepos()` names at most this one database. The caller
  // was left with a message that named no source and nothing to act on. It now names the
  // registry source it consulted (PI_BEADS_ROOT or the upward walk from the session cwd)
  // and, when there are no registry entries, the one repo that does exist.
  //
  // In single-repo mode the maps describe *this* database rather than a *registry* of
  // members, so they are not listed as known repos: with one repo there is nothing to
  // choose between, and the message names it instead.
  //
  // The supplied name is trimmed HERE, once, for the same reason the lookup trims it: a
  // padded `repo: " nope "` is unknown under its trimmed name, so every tool that asks
  // must quote the same trimmed name (they used to disagree on the padding).
  //
  // `kind` selects the head only. The id family used to build its own text at four-plus
  // sites — `unknown repo for id 'X' (known prefixes: pi-rex)` — which names no source and
  // degrades to nothing when prefix sampling failed (a live case: a model mis-parsed an id
  // and was told `unknown repo for id 'Status:' (known prefixes: pi-rex)`). Both kinds now
  // share the tail: same known-repo clause, same resolved-from clause, same trimmed name.
  const unknownRepoMessage = (supplied: unknown, kind: "repo" | "id" = "repo") => {
    const name = String(supplied ?? "").trim();
    const envRoot = expandRootPath(process.env.PI_BEADS_ROOT || "");
    const source = envRoot
      ? "PI_BEADS_ROOT=" + envRoot
      : "the upward walk from session cwd " + activeCwd;
    const known = isUmbrella ? knownRepos() : "";
    // A PASS THAT POPULATES the registry always seeds basenameToDir with the repo that
    // owns the database: the umbrella branch with the umbrella basename (plus every
    // member), the single-repo branch with its one repo. In single-repo mode the map
    // describes this database rather than a registry of members, so it is not listed:
    // with one repo there is nothing to choose between and the sentence names it instead.
    // An empty list while isUmbrella is set therefore means the topology pass bailed
    // before populating (beads not initialised) and the maps are empty, not that the
    // registry had no members.
    const knownPart = known
      ? "known repos: " + known
      : "known repos: none (single-repo mode has one repo: " + path.basename(umbrella) + ")";
    const head = kind === "id" ? "unknown repo for id '" + name + "'" : "unknown repo '" + name + "'";
    return head + " — " + knownPart + ". Resolved from " + source + ".";
  };

  // ---- compact formatters ----
  const trunc = (s: string, n = 70) =>
    s.length > n ? s.slice(0, n - 1) + "\u2026" : s;

  function jparse(s: string): any {
    const t = (s ?? "").trim();
    const i = t.search(/[[{]/);
    if (i < 0) return null;
    try {
      return JSON.parse(t.slice(i));
    } catch {
      return null;
    }
  }

  // A proto/template `bd ready` row carries no labels (the `template` label sits on
  // the molecule ROOT), so bd's label/type filters cannot drop it. `is_template` is
  // the only reliable per-row marker; strip those rows client-side.
  // FAILS OPEN by design: when the payload is neither a bare array nor `{issues:[]}`
  // (e.g. an unparseable envelope or a new bd shape) the input is returned UNCHANGED,
  // so a bd envelope change degrades to today's behaviour instead of hiding rows.
  function stripTemplates(json: string): string {
    const o = jparse(json);
    const arr = Array.isArray(o) ? o : o?.issues;
    if (!Array.isArray(arr)) return json; // fail open — see the note above
    return JSON.stringify(arr.filter((r: any) => r?.is_template !== true));
  }

  // Structured counterpart of `fmtRows`'s envelope handling: bd may return a bare
  // array or `{issues:[...]}` (e.g. `list --parent`). Keeps the structured payload
  // array-shaped so it agrees with the text and with READ_SCHEMAS.issues.
  const issueArray = (json: string) => {
    const p = jparse(json);
    if (Array.isArray(p)) return p;
    return Array.isArray(p?.issues) ? p.issues : [];
  };

  // Index view of a listing: the same rows with each issue's body dropped.
  //
  // A `bd ... --json` row carries the full `description` — measured on four ready issues, the
  // structured payload was 9,460 chars against 446 for the `fmtRows` digest (21×), with the body
  // 80% of it. The digest is the *text* half of `jsonResult`; codemode resolves `tools.beads_*`
  // to the structured half, and every beads tool has codemode/deferred exposure only, so the
  // compact form was unreachable and 45 list reads came back truncated (largest 49k tokens).
  // A listing is an index: `beads_show` is the one tool that returns a body.
  const indexArray = (json: string | any[]) =>
    (Array.isArray(json) ? json : issueArray(json)).map((issue: any) => {
      if (!issue || typeof issue !== "object" || !("description" in issue)) return issue;
      const { description: _body, ...index } = issue;
      return index;
    });

  // Select-and-claim core shared by `beads_ready` and `beads_close`'s claimNext.
  // `filtered` is already-template-stripped `bd ready --json`. It does NOT emit —
  // each caller decides when (beads_close batches one emit per repo).
  async function claimHead(
    filtered: string,
  ): Promise<{ id?: string; dir?: string; error?: string }> {
    const parsed = jparse(filtered);
    const arr = Array.isArray(parsed) ? parsed : parsed?.issues;
    const head = Array.isArray(arr) ? arr[0] : null;
    const id = head?.id ? String(head.id) : null;
    if (!id) return {};
    const dir = dirForPrefix(id);
    if (!dir) return {}; // unresolvable owner → nothing claimed
    const c = await bd(["update", id, "--claim"], dir);
    if (!c.ok) return { error: `could not claim ${id}: ${c.err}` };
    return { id, dir };
  }

  function fmtRows(json: string): string {
    let arr: any[];
    try {
      arr = JSON.parse(json);
      if (arr && !Array.isArray(arr) && Array.isArray(arr.issues)) arr = arr.issues;
    } catch {
      return json.trim();
    }
    if (!Array.isArray(arr) || arr.length === 0) return "(none)";
    return arr
      .map((i) => {
        const dep = i.dependency_count ? ` dep:${i.dependency_count}` : "";
        const labels =
          Array.isArray(i.labels) && i.labels.length
            ? ` labels:${i.labels.slice(0, 4).join(",")}`
            : "";
        return `${i.id} P${i.priority} [${i.status}] ${trunc(i.title ?? "")}${dep}${labels}`;
      })
      .join("\n");
  }

  function fmtMolReady(obj: any, limit?: number): string {
    const mo = Array.isArray(obj) ? obj[0] : obj;
    if (!mo || typeof mo !== "object") return "(not found)";
    const total = mo.total_steps ?? mo.steps?.length ?? 0;
    const ready = mo.ready_steps ?? 0;
    const header = `molecule: ${mo.molecule_id ?? "?"} — ${trunc(mo.molecule_title ?? "")} · ${ready}/${total} ready`;
    const rows = (Array.isArray(mo.steps) ? mo.steps : [])
      .slice(0, limit)
      .map((st: any) => {
        const i = st?.issue ?? st;
        if (!i?.id) return "";
        const dep = i.dependency_count ? ` dep:${i.dependency_count}` : "";
        return `${i.id} P${i.priority} [${i.status}] ${trunc(i.title ?? "")}${dep}`;
      })
      .filter(Boolean);
    if (ready > 0) return [header, ...rows].join("\n");
    return `${header}\nno ready steps (all blocked or completed)`;
  }

  // Parse `bd mol pour <proto> --dry-run` output: ordered (title, key) steps plus
  // a preceding-step -> gate-key map (bd generates the gate-* keys at dry-run).
  function parseDryRun(out: string): {
    steps: Array<[string, string]>;
    stepToGate: Map<string, string>;
  } {
    const steps: Array<[string, string]> = [];
    const stepToGate = new Map<string, string>();
    let lastStep: string | null = null;
    for (const ln of out.split("\n")) {
      const m = ln.match(/^\s*-\s+(.*?)\s+\(from\s+\S+\.([^)]+)\)\s*$/);
      if (!m) continue;
      const title = m[1];
      const key = m[2];
      if (key.startsWith("gate-")) {
        if (lastStep) stepToGate.set(lastStep, key);
      } else {
        steps.push([title, key]);
        lastStep = key;
      }
    }
    return { steps, stepToGate };
  }

  // The ONE place the `vars` parameter becomes `--var` fragments: the real pour and
  // molKeyToId's dry run are both built from this array, so the two cannot diverge.
  //
  // `bd mol pour --var` is a repeatable key=value with no quoting, so a comma inside a
  // value is indistinguishable from a pair separator. The string form therefore keeps
  // splitting on commas, and a fragment that yields no usable key=value pair is rejected
  // HERE — naming the fragment and the object form — instead of reaching bd, where it
  // fails as `invalid variable format 'PR flow'` or silently truncates the topic.
  //
  // Callers run this FIRST in the tool, before any probe (see beads_mol_pour): a value
  // it rejects must cost no bd invocation at all, on a cold topology as much as a warm
  // one.
  //
  // The result is an explicit union rather than a bare array: an array return would
  // force the caller to discriminate on `Array.isArray`, and a third return shape
  // added later would fall through to "no vars" and silently drop every pair.
  type MolVarsParse = { pairs: string[] } | { error: string };
  //
  // One sentence for every rejected fragment, whichever form produced it — the
  // string form split on a comma, or an object key read verbatim — because the
  // requirement it states (a fragment is `key=value`) is the same and so is the
  // remedy (the object form). `why` is the one clause that differs: what the
  // offending fragment actually got wrong.
  function varsFragmentError(fragment: string, why: string): { error: string } {
    return {
      error:
        `vars is comma-separated key=value pairs, so a comma inside a value splits it: ` +
        `"${fragment}" ${why}. Pass vars as an object instead, e.g. {"topic": "Design a, b"}`,
    };
  }
  function parseMolVars(vars: unknown): MolVarsParse {
    if (vars === undefined || vars === null || vars === "") return { pairs: [] };
    if (typeof vars === "string") {
      const pairs: string[] = [];
      for (const raw of vars.split(",")) {
        const fragment = raw.trim();
        if (fragment === "") continue;
        const eq = fragment.indexOf("=");
        if (eq === -1) return varsFragmentError(fragment, 'has no "="');
        // `=x` has no key: bd would read it as one variable with an empty name
        // and answer `invalid variable format`, a layer further from the cause
        // than this rejection is.
        if (fragment.slice(0, eq).trim() === "") return varsFragmentError(fragment, "has an empty key");
        pairs.push(fragment);
      }
      return { pairs };
    }
    if (typeof vars === "object" && !Array.isArray(vars)) {
      const pairs: string[] = [];
      for (const [rawKey, rawValue] of Object.entries(vars as Record<string, unknown>)) {
        // --var cannot carry anything but text, and String(3) would hide the mistake
        if (typeof rawValue !== "string")
          return { error: `vars.${rawKey} must be a string, got ${typeof rawValue}.` };
        // Both sides are trimmed: `{" topic ": " x "}` is the same pair as
        // `topic=x`, and forwarded verbatim it would name a key bd never defined.
        const key = rawKey.trim();
        const value = rawValue.trim();
        // Only trimming can empty a key here, so this is the same rejection the
        // string form's `=x` gets.
        if (key === "") return varsFragmentError(`${key}=${value}`, "has an empty key");
        pairs.push(`${key}=${value}`);
      }
      return { pairs };
    }
    const kind = Array.isArray(vars) ? "array" : typeof vars;
    return { error: `vars must be a string or an object of strings, got ${kind}.` };
  }

  // Resolve formula step/gate keys -> runtime ids AFTER a pour. All reads run against the
  // owning repo `dir` (freshest data, avoids umbrella aggregation staleness). Returns null
  // whenever the map is incomplete — the caller then hard-fails WITHOUT partial labels.
  async function molKeyToId(
    proto: string,
    vars: string[],
    root: string,
    dir: string,
  ): Promise<Map<string, string> | null> {
    const dryArgs = ["mol", "pour", proto];
    for (const v of vars) dryArgs.push("--var", v);
    dryArgs.push("--dry-run");
    const dry = await bd(dryArgs, dir);
    if (!dry.ok) return null;
    const { steps, stepToGate } = parseDryRun(dry.out);
    if (steps.length === 0) return null;
    const show = await bd(["mol", "show", root, "--json"], dir);
    if (!show.ok) return null;
    const o = jparse(show.out);
    if (!o) return null;
    const issues: any[] = Array.isArray(o) ? o : o.issues ?? [];
    const deps: any[] = Array.isArray(o) ? [] : o.dependencies ?? [];
    const byId = new Map<string, any>(issues.map((i: any) => [i.id, i]));
    const result = new Map<string, string>();
    for (const [title, key] of steps) {
      const hits = issues.filter((i: any) => i.issue_type !== "gate" && i.title === title);
      if (hits.length !== 1) return null; // missing or ambiguous -> hard fail
      result.set(key, hits[0].id);
    }
    const gateIssues = issues.filter((i: any) => i.issue_type === "gate");
    if (gateIssues.length === 0) return null;
    for (const i of gateIssues) {
      const blocked = deps
        .filter((e: any) => e.type === "blocks" && e.depends_on_id === i.id)
        .map((e: any) => byId.get(e.issue_id))
        .filter(Boolean);
      const stepKey = blocked
        .map((b: any) => [...result.entries()].find(([, id]) => id === b.id)?.[0])
        .find(Boolean);
      const gateKey = stepKey ? stepToGate.get(stepKey) : undefined;
      if (!gateKey) return null;
      result.set(gateKey, i.id);
    }
    if (result.size !== steps.length + gateIssues.length) return null;
    return result;
  }

  function fmtShow(
    o: any,
    childInfo?: { done: number; total: number; openIds: string[] } | null,
    full?: boolean,
  ): string {
    if (Array.isArray(o)) o = o[0];
    if (!o) return "(not found)";
    const blockers: any[] = Array.isArray(o.dependencies) ? o.dependencies : [];
    const blocked = blockers.some((b) => b && b.status !== "closed");
    const lines = [
      `${o.id} [${o.status}]${blocked ? " BLOCKED" : ""} P${o.priority} ${o.issue_type ?? "task"}`,
      `title: ${o.title ?? ""}`,
    ];
    if (o.description) lines.push(`desc: ${full ? String(o.description) : trunc(String(o.description), 240)}`);
    if (blockers.length) {
      lines.push(
        `blocked_by: ${blockers.map((b) => `${b.id}${b.status === "closed" ? "\u2713" : `[${b.status}]`}`).join(", ")}`,
      );
    } else if (o.dependency_count) {
      lines.push(`blocked_by: ${o.dependency_count}`);
    }
    if (o.dependent_count) lines.push(`blocks: ${o.dependent_count}`);
    if (childInfo) {
      const openPart = childInfo.openIds.length
        ? ` · open: ${childInfo.openIds.slice(0, 10).join(", ")}`
        : "";
      lines.push(`children: ${childInfo.done}/${childInfo.total}${openPart}`);
    }
    if (o.assignee) lines.push(`assignee: ${o.assignee}`);
    return lines.join("\n");
  }

  function fmtComments(json: string): string {
    const o = jparse(json);
    if (!Array.isArray(o)) return (json ?? "").trim() || "(no comments)";
    if (o.length === 0) return "(no comments)";
    return o
      .map((c: any) => {
        if (!c || typeof c !== "object") return String(c ?? "");
        const who = c.author ?? c.actor ?? c.user ?? "?";
        const when = c.created_at ?? c.timestamp ?? c.time ?? "";
        const body = String(c.text ?? c.body ?? c.content ?? "");
        return `${who}${when ? " " + when : ""}: ${body}`;
      })
      .join("\n");
  }

  function fmtMemories(json: string): string {
    const o = jparse(json);
    if (o && typeof o === "object" && !Array.isArray(o)) {
      const entries = Object.entries(o).filter(([k]) => k !== "schema_version");
      if (entries.length === 0) return "(no memories)";
      return entries.map(([k, v]) => `${k}: ${v}`).join("\n");
    }
    return (json ?? "").trim() || "(no memories)";
  }

  function fmtLint(json: string): string {
    const o = jparse(json);
    const results = o?.results;
    if (!Array.isArray(results)) return (json ?? "").trim() || "no template warnings";
    if (results.length === 0) return "no template warnings";
    return results
      .map((x: any) => {
        const miss = Array.isArray(x.missing) ? x.missing : null;
        if (!miss || miss.length === 0) return `${x.id}: no missing sections`;
        return `${x.id}: missing ${miss.join(", ")}`;
      })
      .join("\n");
  }

  // strip bd's promotional / hint lines to keep tool output lean
  function clean(s: string): string {
    return s
      .split("\n")
      .filter((l) => !/^\s*(\u{1F4A1}|Tip:|\u{1F4A1} Tip:)/u.test(l))
      .join("\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  const textResult = (text: string, structuredContent?: unknown) => ({
    content: [{ type: "text", text: clean(text) }],
    details: {},
    ...(structuredContent === undefined ? {} : { structuredContent }),
  });

  // Undeclared-argument guard, applied through `registerTool` below. See the comment
  // on WRITE_TOOLS for why it exists and what it cannot cover, and
  // `docs/pi-extension-args-contract.md` for the contract it enforces.
  function guardUnknownKeys(def: any): any {
    const declared = Object.keys(def?.parameters?.properties ?? {});
    if (declared.length === 0) return def;
    const allowed = new Set(declared);
    const run = def.execute.bind(def);
    return {
      ...def,
      // Forward the whole argument list: pi calls execute(toolCallId, params, signal,
      // onUpdate, ctx), and truncating it here would silently drop ctx/signal for the
      // guarded tools only - the same silent-drop footgun this guard exists to remove.
      async execute(...args: any[]) {
        const [, params] = args;
        const unknown = Object.keys(params ?? {}).filter((k) => !allowed.has(k));
        if (unknown.length > 0) {
          const msg = `${def.name}: unknown argument(s): ${unknown.join(", ")} (accepted: ${declared.join(", ")})`;
          // A tool that declares an `outputSchema` must carry `structuredContent` on every
          // return path (see `jsonResult`). Every pi-beads output schema spreads
          // `ERROR_PROP`, so `{ error }` is valid for all of them.
          return def.outputSchema === undefined ? textResult(msg) : textResult(msg, { error: msg });
        }
        return run(...args);
      },
    };
  }

  /** Every tool registers through here, so the guard's coverage is one auditable set. */
  const registerTool = (def: any) =>
    pi.registerTool(WRITE_TOOLS.has(def.name) ? guardUnknownKeys(def) : def);

  // `outputSchema` tools must always set structuredContent, including failures.
  // Not a pass-through alias: the check is what makes the name a contract, and a
  // caller that forgets it fails loudly here instead of shipping a result that
  // violates the schema pi declared to the model. (A throw inside a tool surfaces
  // as an error tool result, so this can only fire on a programming mistake.)
  const jsonResult = (text: string, structuredContent: unknown) => {
    if (structuredContent === undefined) {
      throw new Error("jsonResult requires structuredContent — the tool declares an outputSchema");
    }
    return textResult(text, structuredContent);
  };

  const ISSUE_SCHEMA = {
    type: "object",
    properties: {
      id: { type: "string" },
      title: { type: "string" },
      status: { type: "string" },
      priority: { type: "number" },
      issue_type: { type: "string" },
      dependency_count: { type: "number" },
      labels: { type: "array", items: { type: "string" } },
      assignee: { type: "string" },
    },
    required: ["id"],
    additionalProperties: true,
  };
  const ERROR_PROP = { error: { type: "string" } };
  const OBJECT = { type: "object", additionalProperties: true };
  const ISSUE_LIST = { type: "array", items: ISSUE_SCHEMA };

  const READ_SCHEMAS = {
    issues: { type: "object", properties: { ...ERROR_PROP, issues: ISSUE_LIST }, additionalProperties: true },
    show: { type: "object", properties: { ...ERROR_PROP, issue: ISSUE_SCHEMA, children: OBJECT }, additionalProperties: true },
    deps: { type: "object", properties: { ...ERROR_PROP, blocked: { type: "boolean" }, nodes: { type: "array", items: OBJECT }, by_id: OBJECT }, additionalProperties: true },
    comments: { type: "object", properties: { ...ERROR_PROP, comments: { type: "array", items: OBJECT } }, additionalProperties: true },
    memories: { type: "object", properties: { ...ERROR_PROP, memories: OBJECT }, additionalProperties: true },
    lint: { type: "object", properties: { ...ERROR_PROP, lint: OBJECT }, additionalProperties: true },
    molecule: { type: "object", properties: { ...ERROR_PROP, molecule: OBJECT }, additionalProperties: true },
  } as const;

  // ---- lean prime block (injected once per segment) ----
  async function buildPrimeBlock(): Promise<string | null> {
    await ensureFresh();
    // Asked from the session's own directory, not the aggregate: the block bd
    // prints is chosen by where it runs. A linked git worktree gets the
    // profile-aware close protocol, while the primary checkout gets a template
    // that asserts there is no git remote at all (bd 1.3.4) even when one is
    // configured — so the rules an agent reads have to come from the checkout it
    // is working in. The umbrella answers only for a session that is not inside
    // any workspace, where a prime from cwd has nothing to say.
    let prime = await bd(["prime", "--mcp"], activeCwd);
    if (!prime.ok && activeCwd !== umbrella) prime = await bd(["prime", "--mcp"], umbrella);
    if (!prime.ok) return null;
    let focus = "none";
    const inProgress = await bd(
      ["list", "--status", "in_progress", "--json"],
      umbrella,
    );
    if (inProgress.ok) {
      try {
        const a = JSON.parse(inProgress.out);
        if (Array.isArray(a) && a[0])
          focus = `${a[0].id} ${trunc(a[0].title ?? "")}`;
      } catch {
        /* ignore */
      }
    }
    const routes = Array.from(prefixToDir.entries())
      .map(([p, d]) => `${p}-=${path.basename(d)}`)
      .join(", ");
    const guide = isUmbrella
      ? [
          `Beads here is a MULTI-REPO umbrella at ${umbrella}: each repo has its own DB + this aggregate read view. For the full workflow, USE THE \`beads\` SKILL.`,
          `Essentials: reads (beads_ready/list/show) span ALL repos; an id prefix names its project (${routes}). Create with beads_create repo=<folder-or-prefix> (never into the aggregate). beads_update/beads_close auto-route by id prefix. Deps stay within one repo. Do NOT reorganize tasks across repos.`,
        ].join("\n")
      : `Beads scope: single repo at ${umbrella}.`;
    return [
      prime.out.trim(),
      guide,
      `Current focus: ${focus}`,
      "Prefer the compact beads_* tools (ready/show/create/update/close) over raw `bd` dumps to keep context small.",
    ].join("\n\n");
  }

  function setStatusLine(ctx: any) {
    try {
      ctx?.ui?.setStatus?.("beads", beadsReady ? "bd\u2713" : "bd\u2717");
    } catch {
      /* ignore */
    }
  }

  // ============ lifecycle ============
  // ship our beads skill with the plugin (no hand-placed file in ~/.pi/agent/skills)
  pi.on("resources_discover", async () => ({ skillPaths: [SKILLS_DIR] }));

  pi.on("session_start", async (_event: any, ctx: any) => {
    try {
      activeCwd = ctx?.cwd ?? process.cwd();
      await resolveTopology();
      if (beadsReady) setStatusLine(ctx);
    } catch (e: any) {
      ctx?.ui?.notify?.(
        `pi-beads-lean init failed: ${e?.message ?? e}`,
        "error",
      );
    }
  });

  // re-prime after compaction (matches beads' PreCompact refresh behavior)
  pi.on("session_compact", () => {
    needPrime = true;
    needSync = true;
  });

  // inject the lean prime exactly once per segment, into the system prompt for that turn
  pi.on("before_agent_start", async (event: any) => {
    if (!beadsReady || !needPrime) return;
    needPrime = false;
    const block = await buildPrimeBlock();
    if (!block) return;
    return { systemPrompt: `${event.systemPrompt}\n\n${block}` };
  });

  // ============ tools (read) — always against the umbrella aggregate ============
  registerTool({
    name: TOOL.ready,
    ...beadsExposure(TOOL.ready),
    outputSchema: READ_SCHEMAS.issues,
    label: "Beads ready",
    description:
      "List beads issues that are ready to work (open, unblocked) across ALL repos, newest-priority first. An index, not a body: each row carries no description — call beads_show for one issue's text. Compact digest as text; id prefix shows the owning project.",
    parameters: {
      type: "object",
      properties: {
        limit: { type: "number", description: "Max issues (default 15)" },
        repo: {
          type: "string",
          description: "Optional repo filter (folder name or id prefix)",
        },
        label: {
          type: "string",
          description:
            "Require ALL of these labels (comma-separated, bd --label semantics)",
        },
        labelAny: {
          type: "string",
          description:
            "Require AT LEAST ONE of these labels (comma-separated, bd --label-any semantics)",
        },
        claim: {
          type: "boolean",
          description:
            "Claim the first ready issue matching the filters. Selection is client-side (over filtered `bd ready` rows); the claim is then persisted in the owning repo via `bd update <id> --claim` and emits beads:changed. This is a write. Read-only when omitted.",
        },
      },
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const scope = resolveRepoTarget(params?.repo) ?? umbrella;
      if (params?.repo && !resolveRepoTarget(params.repo)) {
        const msg = unknownRepoMessage(params.repo);
        return jsonResult(msg, { error: msg });
      }
      await ensureFresh();
      const claim = params?.claim === true || params?.claim === "true";
      const rargs = ["ready", "--json", "--include-ephemeral", "-n", String(params?.limit ?? 15)];
      if (params?.label) rargs.push("--label", String(params.label));
      if (params?.labelAny) rargs.push("--label-any", String(params.labelAny));
      const r = await bd(rargs, scope);
      if (!r.ok) {
        const msg = `bd ready failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      // bd applies `-n <limit>` BEFORE this client-side filter, so a limited window can
      // under-report when template rows occupy slots (and `claim:true` with a very small
      // limit can find nothing even though real work exists). Accepted: at the default
      // limit and with typically one template head this is negligible.
      const filtered = stripTemplates(r.out);
      // issueArray, not `jparse(filtered) ?? []`: stripTemplates fails OPEN, so a
      // parseable non-array payload would otherwise land an object under an
      // `issues` key that READ_SCHEMAS declares as an array. Same helper (and
      // same double-parse saving) as the other structured reads.
      const structured = { issues: indexArray(filtered) };
      if (!claim) return jsonResult(fmtRows(filtered), structured);
      // Select client-side so a template head can never be claimed. The owning-repo
      // `bd update <id> --claim` is the sole durable claim path (it also emits
      // beads:changed once); nothing mutates the aggregate read-replica.
      const cn = await claimHead(filtered);
      if (cn.error) return jsonResult(cn.error, { error: cn.error });
      if (cn.id && cn.dir) await afterWrite(cn.dir);
      return jsonResult(fmtRows(filtered), structured);
    },
  });

  registerTool({
    name: TOOL.list,
    ...beadsExposure(TOOL.list),
    outputSchema: READ_SCHEMAS.issues,
    label: "Beads list",
    description:
      "List beads issues across ALL repos, optionally filtered by status (open,in_progress,blocked,deferred,closed). An index, not a body: each row carries no description — call beads_show for one issue's text. Compact digest as text; id prefix shows the owning project.",
    parameters: {
      type: "object",
      properties: {
        status: {
          type: "string",
          description: "Comma-separated status filter, e.g. 'open,in_progress'",
        },
        limit: { type: "number", description: "Max issues (default 30)" },
        repo: {
          type: "string",
          description: "Optional repo filter (folder name or id prefix)",
        },
        label: {
          type: "string",
          description:
            "Require ALL of these labels (comma-separated, bd --label semantics)",
        },
        labelAny: {
          type: "string",
          description:
            "Require AT LEAST ONE of these labels (comma-separated, bd --label-any semantics)",
        },
        mol: {
          type: "string",
          description:
            "Optional molecule root id — scope results to that molecule's steps/gates, including closed (bd list --all --parent + --include-gates)",
        },
      },
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const scoped = params?.repo ? resolveRepoTarget(params.repo) : null;
      if (params?.repo && !scoped) {
        const msg = unknownRepoMessage(params.repo);
        return jsonResult(msg, { error: msg });
      }
      await ensureFresh();
      const args = ["list", "--json", "-n", String(params?.limit ?? 30)];
      if (params?.status) args.push("--status", String(params.status));
      if (params?.label) args.push("--label", String(params.label));
      if (params?.labelAny) args.push("--label-any", String(params.labelAny));
      if (params?.mol)
        args.push("--all", "--parent", String(params.mol), "--include-gates");
      const r = await bd(args, scoped ?? umbrella);
      if (!r.ok) {
        const msg = `bd list failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(fmtRows(r.out), { issues: indexArray(r.out) });
    },
  });

  registerTool({
    name: TOOL.show,
    ...beadsExposure(TOOL.show),
    outputSchema: READ_SCHEMAS.show,
    label: "Beads show",
    description:
      "Show essential details of one beads issue (status, priority, type, description, dependency counts). Works for any repo by id.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Issue id, e.g. 'crmback-1a2'" },
        full: { type: "boolean", description: "Include the full description body (compact mode truncates to 240 chars)" },
      },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return jsonResult("id is required", { error: "id is required" });
      const full = params.full === true || params.full === "true";
      await ensureFresh();
      const r = await bd(["show", String(params.id), "--json"], umbrella);
      if (!r.ok) {
        const msg = `bd show failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      const o = jparse(r.out);
      if (!o) return jsonResult(r.out.trim(), { error: r.out.trim() });
      let childInfo: { done: number; total: number; openIds: string[] } | null =
        null;
      const obj = Array.isArray(o) ? o[0] : o;
      if (obj && obj.issue_type === "epic") {
        const c = await bd(["children", String(params.id), "--json"], umbrella);
        const arr = jparse(c.out);
        if (Array.isArray(arr)) {
          childInfo = {
            total: arr.length,
            done: arr.filter((x: any) => x.status === "closed").length,
            openIds: arr
              .filter((x: any) => x.status !== "closed")
              .map((x: any) => x.id),
          };
        }
      }
      return jsonResult(fmtShow(obj, childInfo, full), { issue: obj, children: childInfo ?? undefined });
    },
  });

  registerTool({
    name: TOOL.deps,
    ...beadsExposure(TOOL.deps),
    outputSchema: READ_SCHEMAS.deps,
    label: "Beads dependencies",
    description:
      "Inspect dependencies across ALL repos: blockers (what must finish first) or dependents (what this blocks). Pass ONE id to get the blocker/dependent tree; pass SEVERAL ids to get one compact line each (ideal for triaging a set of epics). An index, not a body: no description per node — call beads_show for one issue. Read-only.",
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "string",
          description: "One or more issue ids, space or comma separated",
        },
        direction: {
          type: "string",
          description:
            "'blockers' (default, what must finish first) or 'dependents' (what this blocks)",
        },
      },
      required: ["ids"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.ids) return jsonResult("ids is required", { error: "ids is required" });
      const ids = String(params.ids)
        .split(/[\s,]+/)
        .filter(Boolean);
      if (ids.length === 0) return jsonResult("no valid ids", { error: "no valid ids" });
      const up = /^(dependents|up|blocks)$/i.test(
        String(params?.direction ?? ""),
      );
      const dir = up ? "up" : "down";
      const label = up ? "blocks" : "blocked_by";
      await ensureFresh();
      if (ids.length === 1) {
        const r = await bd(
          ["dep", "tree", ids[0], "--direction", dir, "--json"],
          umbrella,
        );
        if (!r.ok) {
          const msg = `bd dep tree failed: ${errText(r)}`;
          return jsonResult(msg, { error: msg });
        }
        const arr = jparse(r.out);
        if (!Array.isArray(arr) || arr.length <= 1) {
          const msg = `${ids[0]} ${label}: (none)`;
          return jsonResult(msg, { blocked: false, nodes: [] });
        }
        const body = arr
          .map(
            (n: any) =>
              `${"  ".repeat(Math.max(0, n.depth || 0))}${(n.depth || 0) > 0 ? "\u2514 " : ""}${n.id} [${n.status}] P${n.priority} ${trunc(n.title ?? "", 56)}`,
          )
          .join("\n");
        const blocked =
          dir === "down" &&
          arr.some((n: any) => (n.depth || 0) > 0 && n.status !== "closed");
        return jsonResult((blocked ? "BLOCKED\n" : "") + body, {
          blocked,
          nodes: indexArray(arr),
        });
      }
      const lines: string[] = [];
      const by_id: Record<string, unknown> = {};
      for (const id of ids) {
        const r = await bd(
          ["dep", "list", id, "--direction", dir, "--json"],
          umbrella,
        );
        const arr = jparse(r.out);
        const items = Array.isArray(arr) ? arr : [];
        by_id[id] = indexArray(items);
        lines.push(
          `${id} ${label}: ${items.length ? items.map((x: any) => `${x.id}[${x.status}]`).join(", ") : "(none)"}`,
        );
      }
      return jsonResult(lines.join("\n"), { by_id });
    },
  });

  // ============ tools (write) — routed to the owning repo, then aggregate refreshed ============
  registerTool({
    name: TOOL.create,
    ...beadsExposure(TOOL.create),
    label: "Beads create",
    description:
      "Create a beads issue in the OWNING repo. Pass `repo` (folder name or id prefix) to choose the project; if omitted, the repo containing the session cwd is used. Returns the new id. Use BEFORE starting non-trivial work.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short issue title" },
        repo: {
          type: "string",
          description:
            "Target repo (folder name or id prefix). Required when running from the umbrella root.",
        },
        type: {
          type: "string",
          description:
            "task|bug|feature|chore|epic|decision|spike|story (default task)",
        },
        priority: { type: "number", description: "0-4, 0=highest (default 2)" },
        description: {
          type: "string",
          description: "Optional longer description",
        },
        acceptance: { type: "string", description: "Optional acceptance criteria (bd create --acceptance)" },
        parent: {
          type: "string",
          description: "Optional parent/epic id in the SAME repo",
        },
        labels: {
          type: "string",
          description: "Optional labels (comma-separated)",
        },
        notes: { type: "string", description: "Optional notes" },
        design: { type: "string", description: "Optional design notes" },
        ephemeral: {
          type: "boolean",
          description:
            "Create as an ephemeral bead (wisp) by passing --ephemeral to bd create. Wisps stay out of federation sync and can be purged with `bd mol wisp gc` / `bd purge --force` once closed. Boolean true or the string \"true\" both work.",
        },
      },
      required: ["title"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.title) return textResult("title is required");
      const target = resolveCreateTarget(params?.repo);
      if ("error" in target) return textResult(target.error);
      const repoDir = target.dir;
      const args = ["create", String(params.title)];
      if (params.type) args.push("-t", String(params.type));
      if (params.priority !== undefined && params.priority !== null)
        args.push("-p", String(params.priority));
      if (params.description) args.push("-d", String(params.description));
      if (params.acceptance) args.push("--acceptance", String(params.acceptance));
      if (params.parent) {
        if (
          dirForPrefix(String(params.parent)) &&
          dirForPrefix(String(params.parent)) !== repoDir
        )
          return textResult("parent must be in the same repo as the new issue");
        args.push("--parent", String(params.parent));
      }
      if (params.labels) args.push("-l", String(params.labels));
      if (params.notes) args.push("--notes", String(params.notes));
      if (params.design) args.push("--design", String(params.design));
      if (params.ephemeral === true || params.ephemeral === "true")
        args.push("--ephemeral");
      const r = await bd(args, repoDir);
      if (!r.ok) return textResult(`bd create failed: ${r.err}`);
      await afterWrite(repoDir);
      return textResult(`${r.out.trim()}  (repo: ${path.basename(repoDir)})`);
    },
  });

  registerTool({
    name: TOOL.createList,
    ...beadsExposure(TOOL.createList),
    label: "Beads create list",
    description:
      "Create a gate bead (optional) and then a sequence of task beads under one parent, each via a sequential `bd create --parent` call so ids come out parent.1..N in declared order, then wire the blocks-chain (every task → gate; task N → task N-1). One call replaces N beads_create + beads_dep + beads_gate_create rounds. Tasks array order is the plan order. Returns `gate:` (task bead) and `human-gate:` ids when a gate is requested, then `t1:..tN:` in plan order. Partial failures report ids created so far.",
    parameters: {
      type: "object",
      properties: {
        parent: { type: "string", description: "Parent/implement step issue id; owning repo is where all creates route." },
        gate: {
          type: "object",
          description: "Optional first bead + human gate (default title 'Plan reviewed / ready to execute')",
          properties: {
            title: { type: "string" },
            description: { type: "string", description: "Global Constraints block (becomes gate bead description)" },
            reason: { type: "string", description: "Human gate reason (default 'Plan approval')" },
          },
        },
        tasks: {
          type: "array",
          description: "Task beads in PLAN ORDER (index order). Each: { title, type?, description?, acceptance?, labels?, priority? }",
          items: {
            type: "object",
            properties: {
              title: { type: "string" },
              type: { type: "string", description: "task|bug|feature|chore|epic|decision... (default task)" },
              description: { type: "string" },
              acceptance: { type: "string", description: "Optional acceptance criteria (--acceptance)" },
              labels: { type: "string", description: "Comma-separated" },
              priority: { type: "number", description: "0-4" },
            },
            required: ["title"],
          },
        },
      },
      required: ["parent", "tasks"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.parent || !Array.isArray(params?.tasks) || params.tasks.length === 0)
        return textResult("parent and tasks[] are required (tasks must be non-empty)");
      const repoDir = dirForPrefix(String(params.parent));
      if (!repoDir) return textResult(unknownRepoMessage(params.parent, "id"));
      const gateTitle = params.gate?.title ?? "Plan reviewed / ready to execute";
      const gateReason = params.gate?.reason ?? "Plan approval";
      // (1) gate bead + human gate (abort on failure — nothing partial)
      let gateId: string | null = null;
      let humanGateId: string | null = null;
      if (params.gate) {
        const gArgs = ["create", gateTitle, "--parent", String(params.parent), "-t", "task"];
        if (params.gate.description) gArgs.push("-d", String(params.gate.description));
        gArgs.push("--silent");
        const g = await bd(gArgs, repoDir);
        if (!g.ok) return textResult(`gate create failed before any task: ${g.err}`);
        gateId = lastId(g.out);
        const gc = await bd(
          ["gate", "create", "--blocks", gateId, "--type", "human", "--reason", gateReason, "--json"],
          repoDir,
        );
        if (!gc.ok) {
          await afterWrite(repoDir);
          return textResult(`gate created (${gateId}) but human-gate setup failed: ${gc.err}`);
        }
        // bd gate create --json prints the gate issue with an `id` field (the human-gate
        // id); fall back to the text form's "Resolve with: bd gate resolve <id>" line.
        try {
          const gateJson = JSON.parse(gc.out);
          if (gateJson && typeof gateJson.id === "string") humanGateId = gateJson.id;
        } catch {
          /* not JSON — try the text fallback below */
        }
        if (!humanGateId) {
          const m = gc.out.match(/Resolve with: bd gate resolve (\S+)/);
          if (m) humanGateId = m[1];
        }
      }
      // (2) sequential create of every task, awaiting each so ids come out parent.1..N in order
      const taskIds: string[] = [];
      for (let i = 0; i < params.tasks.length; i++) {
        const t = params.tasks[i];
        const a = ["create", String(t.title), "--parent", String(params.parent)];
        if (t.type) a.push("-t", String(t.type));
        if (t.description) a.push("-d", String(t.description));
        if (t.acceptance) a.push("--acceptance", String(t.acceptance));
        if (t.labels) a.push("-l", String(t.labels));
        if (t.priority !== undefined && t.priority !== null) a.push("-p", String(t.priority));
        a.push("--silent");
        const r = await bd(a, repoDir);
        if (!r.ok) {
          const ids = [...(gateId ? [gateId] : []), ...taskIds];
          if (gateId || taskIds.length) await afterWrite(repoDir);
          return textResult(`${taskIds.length} of ${params.tasks.length} tasks created before failure: ${ids.join(", ")}`);
        }
        taskIds.push(lastId(r.out));
      }
      // (3) wire the blocks-graph in ONE bd call: each task blocks the gate; task i+1
      // blocks task i (plan chain). bd dep add --file takes JSONL edges with
      // {from:<dependent>, to:<blocker>, type:"blocks"} — the correct direction
      // (the old per-create --deps form made the NEW issue the BLOCKER, inverting it).
      const edges: Array<{ from: string; to: string; type: string }> = [];
      for (let i = 0; i < taskIds.length; i++) {
        if (gateId) edges.push({ from: taskIds[i], to: gateId, type: "blocks" });
        if (i > 0) edges.push({ from: taskIds[i], to: taskIds[i - 1], type: "blocks" });
      }
      if (edges.length) {
        // Write the bulk-dep JSONL inside a unique private dir under the shared
        // tmpdir (a predictable path there is a symlink/collision footgun), and
        // always clean up. A write failure must still run afterWrite so the
        // partial-success report and JSONL re-export are not lost.
        let depErr: string | null = null;
        let depDir: string | null = null;
        try {
          depDir = mkdtempSync(path.join(tmpdir(), "pi-beads-deps-"));
          const depFile = path.join(depDir, "edges.jsonl");
          writeFileSync(depFile, edges.map((e) => JSON.stringify(e)).join("\n") + "\n", "utf8");
          const dr = await bd(["dep", "add", "--file", depFile], repoDir);
          if (!dr.ok) depErr = errText(dr);
        } catch (e: any) {
          depErr = e?.message ?? String(e);
        } finally {
          if (depDir) try { rmSync(depDir, { recursive: true, force: true }); } catch { /* best effort */ }
        }
        if (depErr) {
          await afterWrite(repoDir);
          const ids = [...(gateId ? [gateId] : []), ...(humanGateId ? [humanGateId] : []), ...taskIds];
          return textResult(`deps: bulk wiring failed (${depErr}); created ${ids.length} bead(s): ${ids.join(", ")}`);
        }
      }
      await afterWrite(repoDir);
      const lines = gateId ? [`gate: ${gateId}`] : [];
      if (humanGateId) lines.push(`human-gate: ${humanGateId}`);
      taskIds.forEach((id, i) => lines.push(`t${i + 1}: ${id}`));
      return textResult(lines.join("\n"));
    },
  });

  registerTool({
    name: TOOL.update,
    ...beadsExposure(TOOL.update),
    label: "Beads update",
    description:
      "Update a beads issue: status (open|in_progress|blocked|deferred|closed), priority (0-4), title, type, acceptance, claim (assignee=you + status=in_progress), setMetadata, description, labels, notes, and/or parent. Auto-routed to the owning repo by id prefix.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Issue id" },
        status: {
          type: "string",
          description: "open|in_progress|blocked|deferred|closed",
        },
        priority: { type: "number", description: "0-4, 0=highest" },
        title: { type: "string", description: "New title" },
        parent: {
          type: "string",
          description:
            "New parent issue ID (same repo). Empty string removes parent.",
        },
        notes: { type: "string", description: "Replace notes with this text" },
        appendNotes: {
          type: "string",
          description: "Append text to existing notes",
        },
        addLabels: {
          type: "string",
          description: "Comma-separated labels to add",
        },
        removeLabels: {
          type: "string",
          description: "Comma-separated labels to remove",
        },
        claim: { type: "boolean", description: "Atomically claim the issue (assignee=you, status=in_progress)" },
        setMetadata: { type: "string", description: "key=value metadata to set (comma-separated for multiple, e.g. review.verdict=done,foo=bar)" },
        description: { type: "string", description: "Replace the issue's description body" },
        type: {
          type: "string",
          description: "New type (task|bug|feature|chore|epic|decision|spike|story|milestone; passed to bd update --type)",
        },
        acceptance: { type: "string", description: "Acceptance criteria (bd update --acceptance)" },
      },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return textResult("id is required");
      const repoDir = dirForPrefix(String(params.id));
      if (!repoDir)
        return textResult(unknownRepoMessage(params.id, "id"));
      const args = ["update", String(params.id)];
      if (params.status) args.push("--status", String(params.status));
      if (params.priority !== undefined && params.priority !== null)
        args.push("-p", String(params.priority));
      if (params.title) args.push("--title", String(params.title));
      if (params.parent !== undefined) {
        const p = String(params.parent);
        if (p && dirForPrefix(p) && dirForPrefix(p) !== repoDir)
          return textResult("parent must be in the same repo as the issue");
        args.push("--parent", p);
      }
      if (params.notes) args.push("--notes", String(params.notes));
      if (params.appendNotes)
        args.push("--append-notes", String(params.appendNotes));
      if (params.addLabels) args.push("--add-label", String(params.addLabels));
      if (params.removeLabels)
        args.push("--remove-label", String(params.removeLabels));
      if (params.claim === true || params.claim === "true") args.push("--claim");
      if (params.setMetadata) {
        for (const pair of String(params.setMetadata).split(",").map((s: string) => s.trim()).filter(Boolean)) {
          args.push("--set-metadata", pair);
        }
      }
      if (params.description !== undefined) args.push("--description", String(params.description));
      if (params.type) args.push("--type", String(params.type));
      if (params.acceptance !== undefined) args.push("--acceptance", String(params.acceptance));
      if (args.length === 2)
        return textResult(
          "nothing to update (pass status, priority, title, parent, notes, label changes, claim, setMetadata, description, type, or acceptance)",
        );
      const r = await bd(args, repoDir);
      if (!r.ok) return textResult(`bd update failed: ${r.err}`);
      await afterWrite(repoDir);
      return textResult(r.out.trim() || "updated");
    },
  });

  registerTool({
    name: TOOL.close,
    ...beadsExposure(TOOL.close),
    label: "Beads close",
    description:
      "Close one or more beads issues by id (any repos). Run this when work is done before reporting completion. Auto-routed to owning repos by id prefix. Closes exactly the ids you pass — no parent or step is closed automatically. Takes ids (space or comma separated) or a single id — the same call.",
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "string",
          description: "One or more issue ids, space or comma separated",
        },
        id: { type: "string", description: "Single issue id — an alias for ids (ignored when ids is given)" },
        reason: { type: "string", description: "Optional closing reason" },
        continue: { type: "boolean", description: "Auto-advance to the next molecule step (--continue)" },
        suggestNext: { type: "boolean", description: "Show newly unblocked issues after closing (--suggest-next)" },
        claimNext: { type: "boolean", description: "After closing, claim the next highest-priority ready issue; selected client-side so template protos are skipped" },
        noAuto: { type: "boolean", description: "With --continue, show the next step but don't claim it (--no-auto)" },
      },
      required: [],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const rawIds = params?.ids ?? params?.id;
      if (!rawIds) return textResult("ids (or id) is required");
      const ids = String(rawIds)
        .split(/[\s,]+/)
        .filter(Boolean);
      if (ids.length === 0) return textResult("no valid ids");
      const byRepo = new Map<string, string[]>();
      for (const id of ids) {
        const dir = dirForPrefix(id);
        if (!dir)
          return textResult(unknownRepoMessage(id, "id"));
        (byRepo.get(dir) ?? byRepo.set(dir, []).get(dir)!).push(id);
      }
      const closedIds: string[] = [];
      let failure: string | null = null;
      const claimNext = params?.claimNext === true || params?.claimNext === "true";
      const claimedNext: string[] = [];
      let claimError = false;
      for (const [dir, rids] of byRepo) {
        let changed = false;
        const args = ["close", ...rids];
        if (params.reason) args.push("-r", String(params.reason));
        if (params?.continue === true || params?.continue === "true") args.push("--continue");
        if (params?.suggestNext === true || params?.suggestNext === "true") args.push("--suggest-next");
        if (params?.noAuto === true || params?.noAuto === "true") args.push("--no-auto");
        const r = await bd(args, dir);
        if (!r.ok) {
          const blocked = parseBlockedRefusals(r.err);
          // Whatever bd did close stays closed; report it instead of calling the batch a failure.
          for (const id of parseClosedIds(r.out)) {
            if (!closedIds.includes(id)) closedIds.push(id);
            changed = true;
          }
          const failedHere = rids.filter((id) => !closedIds.includes(id));
          // A batch can fail BOTH ways: some ids refused for open blockers (which get the
          // remedy clause) and others for an unrelated reason whose stderr is the only
          // explanation. The blocked branch used to report only the refusals, silently
          // dropping the other id's error, so anything the refusals do not account for is
          // named separately with the stripped stderr.
          const refused = new Set(blocked.map((b) => b.id));
          const unaccounted = failedHere.filter((id) => !refused.has(id));
          const stripped = stripForceHint(errText(r));
          const rest = withoutRefusalLines(stripped) || "bd named no other reason on stderr";
          const msg = blocked.length
            ? `blocked: ${blockedSummary(blocked)}.\n${blockedRemedy(blocked)}` +
              (unaccounted.length ? `\nbd close also failed for ${unaccounted.join(", ")}: ${rest}` : "")
            : `bd close failed for ${failedHere.join(", ")}: ${stripped}`;
          failure = failure ? `${failure}; ${msg}` : msg;
          // A partial close is still a write: re-export and emit beads:changed for the ids bd
          // did close, or the report claims a close the aggregate never hears about.
          if (changed) await afterWrite(dir);
          // each repo's close is independent: keep going so later repos are
          // neither silently skipped nor omitted from the accumulated failure.
          continue;
        }
        changed = true;
        closedIds.push(...rids);
        if (claimNext) {
          const rr = await bd(["ready", "--json", "--include-ephemeral", "-n", "50"], dir);
          if (!rr.ok) {
            claimError = true;
            const msg = `bd ready failed: ${rr.err}`;
            failure = failure ? `${failure}; ${msg}` : msg;
          } else {
            const cn = await claimHead(stripTemplates(rr.out));
            if (cn.id) {
              claimedNext.push(cn.id);
              changed = true;
            }
            if (cn.error) {
              claimError = true;
              failure = failure ? `${failure}; ${cn.error}` : cn.error;
            }
          }
        }
        if (changed) await afterWrite(dir);
      }
      const claimNote = claimNext
        ? claimedNext.length
          ? `; claimed next: ${claimedNext.join(", ")}`
          : claimError
            ? "" // the warning: line already reports the failed claim
            : "; no claimable next issue"
        : "";
      if (failure) {
        const done = closedIds.length ? `closed ${closedIds.join(", ")}${claimNote}\nwarning: ${failure}` : failure;
        return textResult(done);
      }
      return textResult(`closed ${closedIds.join(", ")}${claimNote}`);
    },
  });

  registerTool({
    name: TOOL.reopen,
    ...beadsExposure(TOOL.reopen),
    label: "Beads reopen",
    description:
      "Reopen one or more closed beads issues by id. Auto-routed to owning repos by id prefix. Takes ids (space or comma separated) or a single id — the same call.",
    parameters: {
      type: "object",
      properties: {
        ids: { type: "string", description: "One or more issue ids, space or comma separated" },
        id: { type: "string", description: "Single issue id — an alias for ids (ignored when ids is given)" },
        reason: { type: "string", description: "Optional reason for reopening" },
      },
      required: [],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const rawIds = params?.ids ?? params?.id;
      if (!rawIds) return textResult("ids (or id) is required");
      const ids = String(rawIds)
        .split(/[\s,]+/)
        .filter(Boolean);
      if (ids.length === 0) return textResult("no valid ids");
      const byRepo = new Map<string, string[]>();
      for (const id of ids) {
        const dir = dirForPrefix(id);
        if (!dir)
          return textResult(unknownRepoMessage(id, "id"));
        (byRepo.get(dir) ?? byRepo.set(dir, []).get(dir)!).push(id);
      }
      const reopenedIds: string[] = [];
      let failure: string | null = null;
      for (const [dir, rids] of byRepo) {
        const args = ["reopen", ...rids];
        if (params.reason) args.push("-r", String(params.reason));
        const r = await bd(args, dir);
        if (!r.ok) {
          const msg = `bd reopen failed for ${rids.join(", ")}: ${errText(r)}`;
          failure = failure ? `${failure}; ${msg}` : msg;
          // each repo's reopen is independent: keep going so later repos are
          // neither silently skipped nor omitted from the accumulated failure.
          continue;
        }
        await afterWrite(dir);
        reopenedIds.push(...rids);
      }
      if (failure) {
        const done = reopenedIds.length ? `reopened ${reopenedIds.join(", ")}\nwarning: ${failure}` : failure;
        return textResult(done);
      }
      return textResult(`reopened ${reopenedIds.join(", ")}`);
    },
  });

  registerTool({
    name: TOOL.promote,
    ...beadsExposure(TOOL.promote),
    label: "Beads promote",
    description:
      "Promote a wisp (ephemeral issue) to a permanent bead, preserving its id and links. Routed to the owning repo by id prefix.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Wisp id" },
        reason: { type: "string", description: "Optional reason for promotion" },
      },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return textResult("id is required");
      const dir = dirForPrefix(String(params.id));
      if (!dir)
        return textResult(unknownRepoMessage(params.id, "id"));
      const args = ["promote", String(params.id)];
      if (params.reason) args.push("--reason", String(params.reason));
      const r = await bd(args, dir);
      if (!r.ok) return textResult(`bd promote failed: ${r.err}`);
      await afterWrite(dir);
      return textResult(r.out.trim() || "promoted");
    },
  });

  registerTool({
    name: TOOL.memories,
    ...beadsExposure(TOOL.memories),
    outputSchema: READ_SCHEMAS.memories,
    label: "Beads memories",
    description:
      "Persistent memories injected at prime time: action=remember|recall|list|forget. All run against the umbrella so they surface in every session.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", description: "remember | recall | list | forget" },
        key: { type: "string", description: "Memory key (recall/forget; optional for remember)" },
        content: { type: "string", description: "Memory content (remember)" },
        query: { type: "string", description: "Search text (list)" },
      },
      required: ["action"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const action = String(params?.action ?? "").toLowerCase();
      if (!["remember", "recall", "list", "forget"].includes(action)) {
        const msg = `invalid action '${params?.action}' (allowed: remember|recall|list|forget)`;
        return jsonResult(msg, { error: msg });
      }
      await ensureFresh();
      if (action === "remember") {
        if (!params?.content)
          return jsonResult("content is required for remember", { error: "content is required for remember" });
        const args = ["remember", String(params.content)];
        if (params.key) args.push("--key", String(params.key));
        const r = await bd(args, umbrella);
        if (!r.ok) {
          const msg = `bd remember failed: ${r.err}`;
          return jsonResult(msg, { error: msg });
        }
        await afterWrite(umbrella);
        return jsonResult(r.out.trim() || "remembered", { memories: jparse(r.out) ?? {} });
      }
      if (action === "recall") {
        if (!params?.key) return jsonResult("key is required for recall", { error: "key is required for recall" });
        const r = await bd(["recall", String(params.key), "--json"], umbrella);
        if (!r.ok) {
          const msg = `bd recall failed: ${r.err}`;
          return jsonResult(msg, { error: msg });
        }
        return jsonResult(fmtMemories(r.out), { memories: jparse(r.out) ?? {} });
      }
      if (action === "forget") {
        if (!params?.key) return jsonResult("key is required for forget", { error: "key is required for forget" });
        const r = await bd(["forget", String(params.key)], umbrella);
        if (!r.ok) {
          const msg = `bd forget failed: ${r.err}`;
          return jsonResult(msg, { error: msg });
        }
        await afterWrite(umbrella);
        return jsonResult(r.out.trim() || "forgotten", { memories: jparse(r.out) ?? {} });
      }
      const args = ["memories"];
      if (params?.query) args.push(String(params.query));
      args.push("--json");
      const r = await bd(args, umbrella);
      if (!r.ok) {
        const msg = `bd memories failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(fmtMemories(r.out), { memories: jparse(r.out) ?? {} });
    },
  });

  registerTool({
    name: TOOL.stale,
    ...beadsExposure(TOOL.stale),
    outputSchema: READ_SCHEMAS.issues,
    label: "Beads stale",
    description:
      "List stale issues (not updated recently) across ALL repos — abandoned in_progress work is visible at session start. An index, not a body: no description per row — call beads_show for one issue.",
    parameters: {
      type: "object",
      properties: {
        days: { type: "number", description: "Issues not updated in this many days (default 30)" },
        status: { type: "string", description: "Filter by status: open|in_progress|blocked|deferred" },
        limit: { type: "number", description: "Max issues (default 50)" },
      },
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (params?.status) {
        const st = String(params.status);
        if (!["open", "in_progress", "blocked", "deferred"].includes(st)) {
          const msg = `invalid status '${st}' (allowed: open|in_progress|blocked|deferred)`;
          return jsonResult(msg, { error: msg });
        }
      }
      await ensureFresh();
      const args = ["stale", "--json", "-n", String(params?.limit ?? 50)];
      if (params?.days !== undefined && params?.days !== null) args.push("-d", String(params.days));
      if (params?.status) args.push("-s", String(params.status));
      const r = await bd(args, umbrella);
      if (!r.ok) {
        const msg = `bd stale failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(fmtRows(r.out), { issues: indexArray(r.out) });
    },
  });

  registerTool({
    name: TOOL.lint,
    ...beadsExposure(TOOL.lint),
    outputSchema: READ_SCHEMAS.lint,
    label: "Beads lint",
    description:
      "Check issues for missing recommended sections (e.g. Acceptance Criteria). Pass ids to lint specific issues, or status/type filters to lint a set.",
    parameters: {
      type: "object",
      properties: {
        ids: { type: "string", description: "One or more issue ids, space or comma separated" },
        status: { type: "string", description: "Filter by status (default open, 'all' for all)" },
        type: { type: "string", description: "Filter by type: bug|task|feature|epic|chore" },
      },
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      const ids = params?.ids ? String(params.ids).split(/[\s,]+/).filter(Boolean) : [];
      if (params?.status) {
        const st = String(params.status);
        if (!["open", "in_progress", "blocked", "deferred", "closed", "all"].includes(st)) {
          const msg = `invalid status '${st}' (allowed: open|in_progress|blocked|deferred|closed|all)`;
          return jsonResult(msg, { error: msg });
        }
      }
      if (params?.type) {
        const ty = String(params.type);
        if (!["bug", "task", "feature", "epic", "chore"].includes(ty))
          return jsonResult(`invalid type '${ty}' (allowed: bug|task|feature|epic|chore)`, {
            error: `invalid type '${ty}' (allowed: bug|task|feature|epic|chore)`
          });
      }
      await ensureFresh();
      const args = ["lint", ...ids, "--json"];
      if (params?.status) args.push("--status", String(params.status));
      if (params?.type) args.push("--type", String(params.type));
      const r = await bd(args, umbrella);
      if (!r.ok) {
        const msg = `bd lint failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(fmtLint(r.out), { lint: jparse(r.out) ?? {} });
    },
  });

  registerTool({
    name: TOOL.gateCreate,
    ...beadsExposure(TOOL.gateCreate),
    label: "Beads gate create",
    description:
      "Create an async gate that blocks an issue until resolved (bd gate resolve/beads_gate_resolve). Routed to the owning repo by the blocked issue's id prefix.",
    parameters: {
      type: "object",
      properties: {
        blocks: { type: "string", description: "Issue id the gate blocks" },
        type: { type: "string", description: "human|timer|gh:run|gh:pr (default human)" },
        reason: { type: "string", description: "Reason for the gate" },
        timeout: { type: "string", description: "Timeout duration for timer gates, e.g. 2h, 30m" },
        awaitId: { type: "string", description: "Condition identifier for gh:run/gh:pr gates" },
      },
      required: ["blocks"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.blocks) return textResult("blocks is required");
      const dir = dirForPrefix(String(params.blocks));
      if (!dir) return textResult(unknownRepoMessage(params.blocks, "id"));
      const args = ["gate", "create", "--blocks", String(params.blocks)];
      if (params.type) {
        const t = String(params.type);
        if (!GATE_TYPES.includes(t))
          return textResult(`invalid gate type '${t}' (allowed: ${GATE_TYPES.join("|")})`);
        args.push("--type", t);
      }
      if (params.reason) args.push("--reason", String(params.reason));
      if (params.timeout) args.push("--timeout", String(params.timeout));
      if (params.awaitId) args.push("--await-id", String(params.awaitId));
      const r = await bd(args, dir);
      if (!r.ok) return textResult(`bd gate create failed: ${r.err}`);
      await afterWrite(dir);
      return textResult(r.out.trim() || "gate created");
    },
  });

  registerTool({
    name: TOOL.gateResolve,
    ...beadsExposure(TOOL.gateResolve),
    label: "Beads gate resolve",
    description:
      "Resolve a human gate (unblocks dependents) and close the gated step(s) it was blocking in one call, so dependents' later beads_close never fails with 'blocked by open issues'.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Gate issue id" } },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return textResult("id is required");
      const id = String(params.id);
      const dir = dirForPrefix(id);
      if (!dir) return textResult(unknownRepoMessage(id, "id"));
      const rr = await bd(["gate", "resolve", id], dir);
      if (!rr.ok) return textResult(`bd gate resolve failed: ${rr.err}`);
      await afterWrite(dir);
      // bd 1.2.2: `gate resolve` already closes the gate. Don't double-close.
      // Instead close the step(s) this gate was gating (its open non-gate dependents),
      // so nothing resolved-but-left-open blocks later beads_close calls.
      const dep = await bd(["dep", "list", id, "--direction", "up", "--json"], dir);
      const depList = jparse(dep.out);
      if (!dep.ok || !Array.isArray(depList)) {
        return textResult(`gate ${id} resolved but could not look up gated step (dep list failed)`);
      }
      const dependentList = depList as any[];
      const gated = dependentList.filter(
        (x: any) => x && x.id != null && x.issue_type !== "gate" && x.status !== "closed",
      );
      const closed: string[] = [];
      const stillBlocked: string[] = [];
      for (const g of gated) {
        const rc = await bd(["close", String(g.id)], dir);
        if (rc.ok) {
          closed.push(String(g.id));
          await afterWrite(dir);
        } else {
          stillBlocked.push(String(g.id));
        }
      }
      if (closed.length === 0) {
        return textResult(
          stillBlocked.length
            ? `gate ${id} resolved; gated step(s) still blocked: ${stillBlocked.join(", ")}`
            : `gate ${id} resolved`,
        );
      }
      return textResult(
        stillBlocked.length
          ? `gate ${id} resolved and gated step ${closed.join(", ")} closed; ` +
              `steps still blocked: ${stillBlocked.join(", ")}`
          : `gate ${id} resolved and gated step ${closed.join(", ")} closed`,
      );
    },
  });

  registerTool({
    name: TOOL.molPour,
    ...beadsExposure(TOOL.molPour),
    label: "Beads molecule pour",
    description:
      "Instantiate a proto formula as a persistent molecule (bd mol pour). Prints the root issue id from bd's output. Refuses when the workspace already has an unfinished molecule, naming it (root id, linked bead, progress) so the human can choose: carry on with it, or clear it with bd delete <root> --cascade --force. A value containing a comma must be passed in the object form. Repo-scoped like beads_create.",
    parameters: {
      type: "object",
      properties: {
        proto: { type: "string", description: "Proto/formula id, e.g. superpowers-workflow" },
        vars: {
          // A `description` beside `oneOf` is an annotation: it changes no validation, but it is
          // the only copy pi's codemode declaration renders (it reads the property's own
          // description, never a branch's), so it has to carry both forms on its own.
          description:
            "Variable name to value as an object, or comma-separated key=value pairs, e.g. topic=foo,owner=bar. A value containing a comma must use the object form.",
          oneOf: [
            { type: "string", description: "Comma-separated key=value pairs, e.g. topic=foo,owner=bar" },
            {
              type: "object",
              additionalProperties: { type: "string" },
              description: "Variable name to value; use this form when a value may contain a comma",
            },
          ],
        },
        repo: { type: "string", description: "Target repo (folder name or id prefix); defaults to the session cwd's repo" },
      },
      required: ["proto"],
    },
    async execute(_id: string, params: any, _signal?: any, _onUpdate?: any, ctx?: any) {
      // Vars are parsed before ANYTHING else in this tool — above the topology probe
      // and the proto check. `ensureTopology()` runs `bd info`/`bd where` whenever the
      // topology is not resolved yet, so anything it precedes is only bd-free on a
      // warm session; invalid vars must cost no bd call on a cold one either.
      const parsed = parseMolVars(params?.vars);
      if ("error" in parsed) return textResult(parsed.error);
      const varPairs = parsed.pairs;
      await ensureTopology();
      if (!params?.proto) return textResult("proto is required");
      const target = resolveCreateTarget(params?.repo, "pour");
      if ("error" in target) return textResult(target.error);
      const repoDir = target.dir;
      const wsKey = await resolveWorkspaceKey(activeCwd);
      const probe = await probeWorkspaceMolecules(wsKey, repoDir);
      if (!probe.failed && probe.molecules.length > 0) {
        const refusal = workspaceMoleculeRefusal(
          await Promise.all(probe.molecules.map((m) => describeWorkspaceMolecule(m, repoDir))),
          probe.molecules.map((m) => m.id),
        );
        // The stop must be user-visible even if the model fails to relay it.
        ctx?.ui?.notify?.(refusal, "warning");
        return textResult(refusal);
      }
      const guardNote = probe.failed
        ? "\nworkspace molecule check failed — poured without the duplicate guard"
        : "";
      const args = ["mol", "pour", String(params.proto)];
      for (const pair of varPairs) args.push("--var", pair);
      const r = await bd(args, repoDir);
      if (!r.ok) return textResult(`bd mol pour failed: ${r.err}`);
      await afterWrite(repoDir);
      const rootMatch = r.out.match(/Root issue:\s*(\S+)/);
      if (!rootMatch)
        return textResult(
          `bd mol pour created ${String(params.proto)} but could not determine the molecule root — pour is UNLABELED; do not use` +
            guardNote,
        );
      const root = rootMatch[1];
      const map = await molKeyToId(String(params.proto), varPairs, root, repoDir);
      if (!map)
        return textResult(
          `bd mol pour created ${String(params.proto)} but could not stamp step labels (dry-run/map incomplete) — root ${root} is UNLABELED; do not use` +
            guardNote,
        );
      for (const [key, id] of map) {
        const u = await bd(["update", id, "--add-label", `step:${key}`], repoDir);
        if (!u.ok)
          return textResult(`bd mol pour failed: step:${key} on ${id}: ${u.err}` + guardNote);
      }
      const ws = await bd(["update", root, "--add-label", `ws:${wsKey}`], repoDir);
      const wsNote = ws.ok
        ? ""
        : `\nws label: FAILED (ws:${wsKey}) — widget will fall back to single-molecule inference`;
      await afterWrite(repoDir);
      return textResult((r.out.trim() || "poured") + wsNote + guardNote);
    },
  });

  registerTool({
    name: TOOL.molShow,
    ...beadsExposure(TOOL.molShow),
    outputSchema: READ_SCHEMAS.molecule,
    label: "Beads molecule show",
    description: "Show a molecule/proto's structure (bd mol show <id> --json). Read-only.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Molecule or step id" } },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return jsonResult("id is required", { error: "id is required" });
      await ensureFresh();
      const r = await bd(["mol", "show", String(params.id), "--json"], umbrella);
      if (!r.ok) {
        const msg = `bd mol show failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(r.out.trim(), { molecule: jparse(r.out) ?? {} });
    },
  });

  registerTool({
    name: TOOL.molCurrent,
    ...beadsExposure(TOOL.molCurrent),
    outputSchema: READ_SCHEMAS.molecule,
    label: "Beads molecule current",
    description: "Show the current position in a molecule's workflow (bd mol current <id> --json). Read-only.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Molecule root id" } },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return jsonResult("id is required", { error: "id is required" });
      await ensureFresh();
      const r = await bd(["mol", "current", String(params.id), "--json"], umbrella);
      if (!r.ok) {
        const msg = `bd mol current failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      const mo = jparse(r.out);
      return jsonResult(r.out.trim(), { molecule: (Array.isArray(mo) ? mo[0] : mo) ?? {} });
    },
  });

  registerTool({
    name: TOOL.molReady,
    ...beadsExposure(TOOL.molReady),
    outputSchema: READ_SCHEMAS.molecule,
    label: "Beads molecule ready",
    description:
      "Show the ready frontier of one molecule's steps (bd ready --mol <id>): which steps/tasks are unblocked right now. Accepts a molecule id or a step id (e.g. the implement step with task children). Read-only; aggregate-aware; id prefix shows the owning project.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Molecule or step id, e.g. the implement step id" },
        limit: { type: "number", description: "Max steps shown (optional)" },
      },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return jsonResult("id is required", { error: "id is required" });
      await ensureFresh();
      // Deliberate asymmetry with beads_ready: this tool is scoped to ONE molecule and
      // MUST return a template's steps, so it deliberately does NOT call stripTemplates.
      // Unlike beads_ready, beads_mol_ready intentionally omits --include-ephemeral
      // (durable molecule steps; matches molShow/molCurrent).
      const args = ["ready", "--mol", String(params.id), "--json"];
      if (params?.limit) args.push("-n", String(params.limit));
      const r = await bd(args, umbrella);
      if (!r.ok) {
        const msg = `bd ready --mol failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      const o = jparse(r.out);
      return jsonResult(o ? fmtMolReady(o, params?.limit) : r.out.trim(), { molecule: (Array.isArray(o) ? o[0] : o) ?? {} });
    },
  });

  registerTool({
    name: TOOL.dep,
    ...beadsExposure(TOOL.dep),
    label: "Beads dependency",
    description:
      "Add a dependency: 'blocker' blocks 'issue' (issue depends on blocker). Both must live in the same repo; routed by the issue's id prefix.",
    parameters: {
      type: "object",
      properties: {
        issue: { type: "string", description: "The dependent issue id" },
        blocker: {
          type: "string",
          description: "The issue that must be done first",
        },
        type: { type: "string", description: "Dependency type: blocks|tracks|related|parent-child|discovered-from (default blocks)" },
      },
      required: ["issue", "blocker"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.issue || !params?.blocker)
        return textResult("issue and blocker are required");
      const dir = dirForPrefix(String(params.issue));
      if (!dir) return textResult(unknownRepoMessage(params.issue, "id"));
      if (
        dirForPrefix(String(params.blocker)) &&
        dirForPrefix(String(params.blocker)) !== dir
      )
        return textResult(
          "cross-repo dependencies are not supported by beads; both ids must be in the same repo",
        );
      const linkArgs = ["link", String(params.issue), String(params.blocker)];
      if (params.type) {
        const t = String(params.type);
        if (!DEP_LINK_TYPES.includes(t))
          return textResult(
            `invalid dependency type '${t}' (allowed: ${DEP_LINK_TYPES.join("|")})`,
          );
        linkArgs.push("--type", t);
      }
      const r = await bd(linkArgs, dir);
      if (!r.ok) return textResult(`bd link failed: ${r.err}`);
      await afterWrite(dir);
      return textResult(r.out.trim() || "linked");
    },
  });

  registerTool({
    name: TOOL.undep,
    ...beadsExposure(TOOL.undep),
    label: "Beads unlink dependency",
    description:
      "Remove a dependency: the issue will no longer depend on blocker. Both ids must be in the same repo; routed by the issue id prefix.",
    parameters: {
      type: "object",
      properties: {
        issue: { type: "string", description: "The dependent issue id" },
        blocker: {
          type: "string",
          description: "The blocker/dependency to remove",
        },
      },
      required: ["issue", "blocker"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.issue || !params?.blocker)
        return textResult("issue and blocker are required");
      const dir = dirForPrefix(String(params.issue));
      if (!dir) return textResult(unknownRepoMessage(params.issue, "id"));
      if (
        dirForPrefix(String(params.blocker)) &&
        dirForPrefix(String(params.blocker)) !== dir
      )
        return textResult(
          "cross-repo dependencies are not supported by beads; both ids must be in the same repo",
        );
      // bd dep remove has no --type flag (confirmed via `bd dep remove --help`); it removes
      // whatever dependency edge exists between the two ids regardless of type.
      const r = await bd(
        ["dep", "remove", String(params.issue), String(params.blocker)],
        dir,
      );
      if (!r.ok) return textResult(`bd dep remove failed: ${errText(r)}`);
      await afterWrite(dir);
      return textResult(r.out.trim() || "dependency removed");
    },
  });

  registerTool({
    name: TOOL.comment,
    ...beadsExposure(TOOL.comment),
    label: "Beads comment",
    description: "Add a progress note/comment to an issue in its owning repo.",
    parameters: {
      type: "object",
      properties: {
        id: { type: "string", description: "Issue id" },
        text: { type: "string", description: "Comment text" },
      },
      required: ["id", "text"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id || !params?.text)
        return textResult("id and text are required");
      const dir = dirForPrefix(String(params.id));
      if (!dir) return textResult(unknownRepoMessage(params.id, "id"));
      const r = await bd(
        ["comment", String(params.id), String(params.text)],
        dir,
      );
      if (!r.ok) return textResult(`bd comment failed: ${r.err}`);
      await afterWrite(dir);
      return textResult(r.out.trim() || "comment added");
    },
  });

  registerTool({
    name: TOOL.comments,
    ...beadsExposure(TOOL.comments),
    outputSchema: READ_SCHEMAS.comments,
    label: "Beads comments",
    description:
      "Read the comments on one beads issue in time order. Works for any repo by id; use after beads_comment to read back SDD blocker/revision context.",
    parameters: {
      type: "object",
      properties: { id: { type: "string", description: "Issue id" } },
      required: ["id"],
    },
    async execute(_id: string, params: any) {
      await ensureTopology();
      if (!params?.id) return jsonResult("id is required", { error: "id is required" });
      await ensureFresh();
      const r = await bd(["comments", String(params.id), "--json"], umbrella);
      if (!r.ok) {
        const msg = `bd comments failed: ${r.err}`;
        return jsonResult(msg, { error: msg });
      }
      return jsonResult(fmtComments(r.out), { comments: issueArray(r.out) });
    },
  });

  // ============ slash commands (human, no LLM-context cost) ============
  pi.registerCommand("beads", {
    description:
      "Show a compact beads board across all repos (ready + in-progress)",
    async handler(_args: string, ctx: any) {
      if (!beadsReady) {
        ctx?.ui?.notify?.(
          "beads not initialized here. Run /beads-init.",
          "warning",
        );
        return;
      }
      await ensureFresh();
      const ready = await bd(["ready", "--json", "--include-ephemeral", "-n", "10"], umbrella);
      const inProgress = await bd(
        ["list", "--status", "in_progress", "--json"],
        umbrella,
      );
      const out = [
        "In progress:",
        inProgress.ok ? fmtRows(inProgress.out) : "(error)",
        "",
        "Ready:",
        ready.ok ? fmtRows(stripTemplates(ready.out)) : "(error)",
      ].join("\n");
      ctx?.ui?.notify?.(out, "info");
    },
  });

  pi.registerCommand("beads-sync", {
    description: "Re-hydrate the umbrella aggregate from all repos now",
    async handler(_args: string, ctx: any) {
      if (!isUmbrella) {
        ctx?.ui?.notify?.("single-repo mode — nothing to hydrate.", "info");
        return;
      }
      const r = await bd(["repo", "sync"], umbrella, 60000);
      needSync = false;
      ctx?.ui?.notify?.(
        r.ok ? "umbrella re-synced." : `repo sync: ${r.err || r.out}`,
        r.ok ? "info" : "error",
      );
    },
  });

  pi.registerCommand("beads-init", {
    description: "Initialize beads (bd init) in the current project",
    async handler(_args: string, ctx: any) {
      // --skip-agents/--skip-hooks: bd must not write AGENTS.md/CLAUDE.md/.claude/.codex
      // /.agents or install git hooks (core.hooksPath) into the user's project.
      const r = await bd(["init", "--skip-agents", "--skip-hooks"], activeCwd);
      await resolveTopology();
      setStatusLine(ctx);
      ctx?.ui?.notify?.(
        r.ok ? "beads initialized." : `bd init: ${r.err || r.out}`,
        r.ok ? "info" : "error",
      );
    },
  });

  pi.registerCommand("beads-mode", {
    description: "Show current beads mode and context economics",
    async handler(_args: string, ctx: any) {
      const mode = beadsReady
        ? isUmbrella
          ? "UMBRELLA LEAN \u2713 (reads span all repos; writes auto-route by id prefix)"
          : "CLI LEAN \u2713 (single repo; prime ~141 tok once/segment; digests ~16-208 tok)"
        : "NOT INITIALIZED \u2014 run /beads-init";
      const lines = [
        `pi-beads-lean mode: ${mode}`,
        `umbrella: ${umbrella}${isUmbrella ? "" : " (no aggregate)"}`,
        `session cwd: ${activeCwd}`,
        `default create repo: ${defaultRepoDir ? path.basename(defaultRepoDir) : "(must pass repo)"}`,
        isUmbrella ? `repos: ${knownRepos()}` : "",
        isUmbrella
          ? `prefix routes: ${Array.from(prefixToDir.entries())
              .map(([p, d]) => `${p}->${path.basename(d)}`)
              .join(", ")}`
          : "",
        `Tools: ${Object.values(TOOL).join(", ")}`,
      ].filter(Boolean);
      ctx?.ui?.notify?.(lines.join("\n"), "info");
    },
  });

  // ---- shared runtime for sibling extensions (e.g. cost-tracking) ----
  beadsRuntime = { bd, dirForPrefix, afterWrite };
}
