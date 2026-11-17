// Structural guard: the beads tool surface is documented everywhere it is
// enumerated (pi-packages-3iej.7 M23/M24). Drift between the toolMap and the
// docs is a red test, not a future bug report.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");
const repoRoot = join(pkgRoot, "..", "..");

const src = readFileSync(join(pkgRoot, "src", "index.ts"), "utf8");
const tools = [...src.matchAll(/^\s*\w+:\s*"(beads_[a-z_]+)"/gm)].map((m) => m[1]);

const readme = readFileSync(join(pkgRoot, "README.md"), "utf8");
// An explicitly supplied PI_TOOLS_PATH is a request to run the cross-check now, so a
// value that does not resolve is a configuration error: fail loudly rather than skip.
// (Unset is different - the default path may legitimately be absent, and the loud skip
// below is the whole point. Empty string counts as set: `??` alone would not catch it.)
const piToolsOverride = process.env.PI_TOOLS_PATH;
if (piToolsOverride !== undefined && !existsSync(piToolsOverride)) {
  throw new Error(`PI_TOOLS_PATH is set to "${piToolsOverride}" but no such file exists`);
}
const piToolsPath =
  piToolsOverride ??
  join(repoRoot, "packages", "pi-superpowers-plus", "skills", "using-superpowers", "references", "pi-tools.md");
const piTools = existsSync(piToolsPath) ? readFileSync(piToolsPath, "utf8") : null;
if (piTools === null) {
  console.log(
    "ok - pi-tools.md cross-check SKIPPED (pi-superpowers-plus is not in this repo yet; the check reactivates the moment that file exists)",
  );
}

const skill = readFileSync(join(pkgRoot, "skills", "beads", "SKILL.md"), "utf8");

const WORKFLOW_CRITICAL = [
  "beads_create_list",
  "beads_reopen",
  "beads_gate_create",
  "beads_gate_resolve",
  "beads_mol_pour",
  "beads_mol_show",
  "beads_mol_current",
  "beads_mol_ready",
  "beads_promote",
];

const missing = (haystack, names) => names.filter((n) => !new RegExp(`\\b${n}\\b`).test(haystack));

// The pi-tools.md check goes through this instead of calling `missing` inline so it
// can be exercised whether or not the file exists: a doc-contract check that only
// ever runs conditionally is one that can quietly stop meaning anything.
export function auditPiTools(text, toolNames) {
  return missing(text, toolNames);
}

let failures = 0;
function test(name, fn) {
  try {
    fn();
    console.log(`ok - ${name}`);
  } catch (e) {
    failures++;
    console.error(`FAIL - ${name}\n${e.stack ?? e}`);
  }
}

// --- tool surfaces vs the schemas -------------------------------------------
const piBeadsLean = (await import("../src/index.ts")).default;
const registeredTools = [];
piBeadsLean({
  events: { emit: () => {} },
  on: () => {},
  registerTool: (t) => registeredTools.push(t),
  registerCommand: () => {},
});
const propsOf = (name) =>
  Object.keys(registeredTools.find((t) => t.name === name)?.parameters?.properties ?? {});

// Non-vacuity: `propsOf` returns [] for a name the capture never saw, so every assertion
// built on it below would pass while asserting nothing (the discipline the packaging guard
// carries too). Fail loudly here instead.
for (const tool of ["beads_create", "beads_update"]) {
  assert.ok(
    propsOf(tool).length > 0,
    `the registration capture yielded no declared properties for ${tool}`
  );
}

// `bd mol pour --var` is a repeatable key=value with no quoting, so the string form splits on
// every comma a VALUE contains. The schema therefore has to offer the object form too, and the
// description has to say which one survives a comma — otherwise the fix in `parseMolVars` is
// unreachable through a validated tool call.
test("beads_mol_pour declares vars as a string or an object of strings", () => {
  const tool = registeredTools.find((t) => t.name === "beads_mol_pour");
  assert.ok(tool, "the registration capture saw beads_mol_pour");
  const vars = tool.parameters?.properties?.vars;
  assert.ok(vars, "beads_mol_pour declares a vars parameter");
  // The flat `{ type: "string" }` was the whole gap: nothing but a string could pass validation.
  assert.equal(vars.type, undefined, "vars must not be declared as a bare string any more");
  assert.ok(Array.isArray(vars.oneOf), "vars carries oneOf");
  const stringBranch = vars.oneOf.find((b) => b?.type === "string");
  const objectBranch = vars.oneOf.find((b) => b?.type === "object");
  assert.ok(stringBranch, "vars offers the comma-separated string form");
  assert.ok(objectBranch, "vars offers the object form");
  assert.deepEqual(
    objectBranch.additionalProperties,
    { type: "string" },
    "the object form admits string values only — bd --var cannot carry anything else",
  );
  // The branch copy is what a direct-call model reads when it picks a form, so pin it too:
  // the string branch must warn about the shape, the object branch about the comma.
  assert.match(stringBranch.description ?? "", /key=value/, "the string branch says what it takes");
  assert.match(objectBranch.description ?? "", /comma/, "the object branch says when to use it");
  // pi's codemode declaration renders a property's comment from the property's OWN description;
  // a branch description never reaches it. Without this the declaration loses its comment.
  assert.match(vars.description ?? "", /comma|object/, "the vars property itself carries the guidance");
  assert.match(tool.description, /comma/, "the description names the comma hazard");
  assert.match(tool.description, /object form/, "the description says which form survives a comma");
});

// Fields that exist only on beads_create. There is no update counterpart, so passing one
// to beads_update is unusable on a direct call (pi holds the model to the schema; whether an
// undeclared key even arrives depends on the provider) and rejected by the tool's own guard
// from a script - which is why the asymmetry is declared here rather than discovered later.
const CREATE_ONLY = ["repo", "design", "ephemeral"];

// Create fields whose update counterpart is a different name rather than absent. `labels`
// is one comma-separated string on create; update splits it into `addLabels`/
// `removeLabels`. Naming it here keeps CREATE_ONLY honest (labels IS updatable) while still
// forcing the asymmetry to be declared instead of discovered.
const RENAMED_ON_UPDATE = { labels: ["addLabels", "removeLabels"] };

test("beads_update covers every beads_create field or declares it create-only", () => {
  const create = propsOf("beads_create");
  const update = propsOf("beads_update");
  const covered = (k) =>
    update.includes(k) ||
    CREATE_ONLY.includes(k) ||
    (RENAMED_ON_UPDATE[k]?.every((u) => update.includes(u)) ?? false);
  assert.deepEqual(
    create.filter((k) => !covered(k)),
    [],
    "beads_create fields with no beads_update counterpart and no CREATE_ONLY entry",
  );
});

test("CREATE_ONLY is not a hiding place: those fields really are create-only", () => {
  const update = propsOf("beads_update");
  assert.deepEqual(CREATE_ONLY.filter((k) => update.includes(k)), [], "a CREATE_ONLY field is also on beads_update");
});

test("toolMap exposes the expected 23 tools", () => {
  assert.equal(tools.length, 23, `src/index.ts toolMap has ${tools.length} tools`);
});
test("pi-beads README enumerates every tool", () => {
  assert.deepEqual(missing(readme, tools), [], "tools missing from README");
});
// The title carries the skip, so a zero-assertion run cannot print two `ok` lines that
// read as though the cross-check ran and passed.
test(
  "pi-tools.md enumerates every tool and SubagentWorkflow" + (piTools === null ? " (SKIPPED: file absent)" : ""),
  () => {
    if (piTools === null) return;
    assert.deepEqual(auditPiTools(piTools, tools), [], "tools missing from pi-tools.md");
    assert.ok(piTools.includes("SubagentWorkflow"), "pi-tools.md must list SubagentWorkflow");
  },
);
test("auditPiTools names exactly the tools absent from a pi-tools.md text", () => {
  assert.deepEqual(auditPiTools("beads_create beads_show SubagentWorkflow", ["beads_create", "beads_list"]), ["beads_list"]);
  assert.deepEqual(auditPiTools("beads_create beads_list SubagentWorkflow", ["beads_create", "beads_list"]), []);
});

// A check that skips whenever the file is unreadable is a check that can be silenced
// forever by an empty or stale PI_TOOLS_PATH in a shell profile or CI job. The value is
// read at module load, so the only honest way to prove this is a child run of this very
// file with the variable set; the child sets a marker so the parent does not recurse.
const CHILD_MARKER = "TOOL_SURFACE_CHILD_RUN";
test("a set PI_TOOLS_PATH that does not resolve fails the suite instead of skipping", () => {
  if (process.env[CHILD_MARKER]) return;
  const cases = [
    ["a nonexistent path", "/tmp/tool-surface-does-not-exist-" + process.pid + ".md"],
    ["an empty string", ""],
  ];
  for (const [label, value] of cases) {
    // A hung child would otherwise hang the whole suite with no diagnostic. The deadline
    // turns it into a failed assertion instead, and the message says which way it failed.
    const child = spawnSync(process.execPath, [fileURLToPath(import.meta.url)], {
      env: { ...process.env, PI_TOOLS_PATH: value, [CHILD_MARKER]: "1" },
      encoding: "utf8",
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    const why = child.error
      ? ` (child error: ${child.error.message})`
      : child.signal
        ? ` (killed by ${child.signal})`
        : "";
    assert.notEqual(
      child.status,
      0,
      `PI_TOOLS_PATH set to ${label} must fail the suite, not skip it${why}`
    );
    assert.match(
      String(child.stderr),
      /PI_TOOLS_PATH is set to .* but no such file exists/,
      `PI_TOOLS_PATH set to ${label} must fail loudly and name the variable${why}`
    );
    assert.doesNotMatch(String(child.stdout), /SKIPPED/, `PI_TOOLS_PATH set to ${label} must not print a skip line`);
  }
});
test("beads SKILL.md surfaces the workflow-critical tools", () => {
  assert.deepEqual(missing(skill, WORKFLOW_CRITICAL), [], "workflow-critical tools missing from SKILL.md");
});
test("beads_ready docs state the template exclusion", () => {
  const readyRow = (doc) => doc.split("\n").find((l) => /^\|\s*`beads_ready/.test(l)) ?? "";
  for (const [name, doc] of [["README.md", readme], ["skills/beads/SKILL.md", skill]]) {
    const row = readyRow(doc);
    assert.match(row, /template protos are excluded/i, `${name} beads_ready row must state the template exclusion`);
  }
});

// The doctrine lives outside the code on purpose: the sandbox is QuickJS, so a script that
// writes TypeScript, swallows a backtick, or awaits an unbounded wait fails in ways no tool
// schema can prevent. Prose is the only guard, so prose is what this test pins.
test("SKILL.md carries the codemode sandbox doctrine (JS-only, no unbounded waits)", () => {
  assert.match(skill, /QuickJS/, "the sandbox runtime must be named");
  assert.match(skill, /JavaScript only/i, "the tool is JS-only — TypeScript syntax is a SyntaxError");
  assert.match(skill, /as any/, "the as-any trap must be named");
  assert.match(skill, /nested backticks/i, "the nested-backtick trap must be named");
  assert.match(skill, /unbounded wait/i, "the blocking-wait rule must be stated");
  assert.match(skill, /get_subagent_result\(\{ wait: true \}\)/, "the blocking case must be named");
  assert.match(skill, /PI_CODEMODE_MAX_WORKERS/, "the worker limit must be stated");
  assert.match(readme, /JavaScript only/i, "the README must carry the same rule for readers who never load the skill");
  assert.match(readme, /unbounded wait/i, "the README must forbid the unbounded wait too");
  assert.match(readme, /PI_CODEMODE_MAX_WORKERS/, "the README must state the worker limit too");
});

const FIELD_TABLE_MARKER = "<!-- fields:surface-table";

function readmeFieldRow(tool) {
  const lines = readme.split("\n");
  const start = lines.findIndex((l) => l.includes(FIELD_TABLE_MARKER));
  assert.notEqual(start, -1, "README is missing the field-surface table marker");
  const row = lines.slice(start).find((l) => new RegExp(`^\\|\\s*\`${tool}\``).test(l));
  assert.ok(row, `README field table has no row for ${tool}`);
  return row;
}

test("the README field table names every declared field of both surfaces", () => {
  for (const tool of ["beads_create", "beads_update"]) {
    const row = readmeFieldRow(tool);
    const missing = propsOf(tool).filter((k) => !row.includes(`\`${k}\``));
    assert.deepEqual(missing, [], `${tool}: fields missing from the README field table`);
  }
});

test("the README field table keeps create-only fields off the update row", () => {
  const row = readmeFieldRow("beads_update");
  const leaked = CREATE_ONLY.filter((k) => row.includes(`\`${k}\``));
  assert.deepEqual(leaked, [], "create-only fields must not appear on the beads_update row");
});

if (failures) {
  console.error(`\ntool-surface: ${failures} test(s) failed`);
  process.exit(1);
}
console.log("\ntool-surface: all assertions passed");
