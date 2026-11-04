// Structural regression test for scripts/wave-parallel.js. The script cannot be
// executed outside a live pi session (bare top-level return in a vm sandbox),
// so this guards its source shape: meta literal, args normalization, the
// pipeline(implement → review) shape, IMPLEMENT_RESULT/REVIEW schemas, the
// gate-conditional, the non-done short-circuit, the fail-closed shape guard
// (invalid-args), the per-workspace dispatch prompt and the quoted
// change-id-scoped review package build, the envelope, the sandbox-forbidden
// globals — plus a live review-package scoping check against a self-contained
// jj fixture repo. Every git-shape assertion is replaced by its jj counterpart
// (one workspace per wave item, `jj commit`, a change-id range ending at `@-`);
// none is dropped.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { runWorkflow } from "./run-workflow.mjs";

const scriptPath = join(dirname(fileURLToPath(import.meta.url)), "wave-parallel.js");
const src = readFileSync(scriptPath, "utf8");

let failures = 0;
const tests = [];
function test(name, fn) { tests.push([name, fn]); }
async function run() {
  for (const [name, fn] of tests) {
    try { await fn(); console.log(`ok - ${name}`); }
    catch (e) { failures++; console.error(`FAIL - ${name}\n${e.stack ?? e}`); }
  }
  if (failures) { console.error(`\nwave-parallel: ${failures} test(s) failed`); process.exit(1); }
  console.log("\nwave-parallel: all assertions passed");
}

test("meta: pure literal with name/description/phases", () => {
  assert.match(src, /export const meta = \{\n\s*name: 'sdd-wave-parallel'/);
  assert.match(src, /description: 'Wave-parallel implementation/);
  assert.match(src, /phases: \[\{ title: 'Implement' \}, \{ title: 'Review' \}\]/);
});

test("args normalization + required-field and non-empty-wave guards", () => {
  assert.match(src, /typeof args === 'string'/);
  assert.match(src, /missing required args: /);
  assert.match(src, /args\.wave must be a non-empty array/);
});

test("IMPLEMENT_RESULT_SCHEMA: status enum + required reportFile", () => {
  assert.match(src, /const IMPLEMENT_RESULT_SCHEMA = \{/);
  assert.match(src, /status: \{ enum: \['done', 'done_with_concerns', 'needs_context', 'blocked'\] \}/);
  assert.match(src, /required: \['status', 'reportFile'\]/);
});

test("REVIEW_SCHEMA: specCompliant + severity enum + issues required", () => {
  assert.match(src, /const REVIEW_SCHEMA = \{/);
  assert.match(src, /specCompliant: \{ type: 'boolean' \}/);
  assert.match(src, /severity: \{ enum: \['critical', 'important', 'minor'\] \}/);
  assert.match(src, /required: \['severity', 'file', 'description'\]/);
});

test("gate is conditional on item.gate (spread) + gate-failed mapping", () => {
  // The host runs a child's gate in the CONTROLLER's cwd, so the gate handed to
  // agent() must carry the item's workspace — a bare item.gate would verify the
  // trunk and either fail every item or pass against the old tree.
  assert.match(src, /const itemGate = \(item\) => "cd '" \+ item\.workspace \+ "' && " \+ item\.gate/);
  assert.match(src, /\.\.\.\(item\.gate \? \{ gate: itemGate\(item\) \} : \{\}\)/);
  // ...and the covering-test block prints that same wrapped string, so the
  // implementer runs what the host gates on.
  assert.match(src, /'  ' \+ itemGate\(item\)\]/);
  assert.match(src, /'gate-failed'/);
});

test("implement stage: labelled per task, implementer agentType, no declared gate branch", () => {
  assert.match(src, /label: 'implement:' \+ item\.taskBeadId/);
  assert.match(src, /agentType: 'implementer'/);
  assert.match(src, /There is no declared gate;/);
});

test("short-circuit: review stage skips non-done statuses", () => {
  assert.match(src, /prev\.status !== 'done' && prev\.status !== 'done_with_concerns'/);
  // the descriptive invalid-args reason survives the short-circuit (fix round 2)
  assert.match(src, /skipped: true, reason: prev\.reason \?\? prev\.status/);
});

test("review stage: change-id range ending at @-, file-scoped, every operand quoted", () => {
  // The range's end is `@-`: the implementer's own committed change in its own
  // jj workspace. The implementer's uncommitted work lives in `@` and is
  // deliberately outside every range (§3.2), so a task that never committed
  // yields an empty package rather than a mislabelled one.
  assert.match(src, /ARGS\.base \+ "' '@-' -- "/);
  // the review child's shell starts in the controller's cwd, so the command must
  // cd into the item's own workspace, where @- is the implementer's change
  assert.match(src, /"cd '" \+ item\.workspace \+ "' && '"/);
  // every interpolated path is single-quoted (reviewPackage, taskBeadId, base,
  // each file) so spaces cannot split the child's bash command
  assert.match(src, /\.map\(\(f\) => "'" \+ f \+ "'"\)\.join\(' '\)/);
  // the reviewPackage operand stays quoted too, immediately after the workspace
  // cd — unquoting it would let a spaced path split the child's bash command
  assert.ok(
    src.includes("\"' && '\" + ARGS.reviewPackage"),
    'the reviewPackage operand must follow the quoted workspace cd'
  );
  assert.match(src, /agentType: 'task-reviewer'/);
});

test("fail-closed shape guard: invalid-args before any dispatch, non-empty taskBeadId and files, no quotes in file paths", () => {
  assert.match(src, /status: 'invalid-args'/);
  assert.match(src, /reason: 'bad item shape: '/);
  assert.match(src, /item\.taskBeadId\.length === 0/);
  assert.match(src, /item\.files\.length === 0/);
  assert.match(src, /f\.includes\("'"\)/);
  // the workspace path is single-quoted into the review command too, so it carries
  // the same quote guard as the file paths
  assert.match(src, /item\.workspace\.includes\("'"\)/);
  // the workspace is cd-ed into by a shell command, so a relative path would
  // resolve against the controller's cwd while reading like a path
  assert.match(src, /item\.workspace\.startsWith\('\/'\)/);
});

test("envelope: per-task entries keyed by taskBeadId, degraded when any non-done", () => {
  assert.match(src, /const wave = results\.map\(\(r, i\) =>/);
  assert.match(src, /taskBeadId: WAVE\[i\]\?\.taskBeadId \?\? 'unknown'/);
  assert.match(src, /const degraded = wave\.some\(/);
  assert.match(src, /return \{ wave, degraded \}/);
});

test("implementer discipline: owns its jj workspace and commits with jj", () => {
  // One workspace per wave item (§3.1): the shared-branch choreography is
  // gone, so there is no index to lock and no branch to commit onto.
  assert.match(src, /You own this workspace: ' \+ item\.workspace/);
  assert.match(src, /Your base change id is ' \+ ARGS\.base/);
  assert.match(src, /jj commit -m/);
  assert.match(src, /Never rebase, merge, or push/);
  assert.doesNotMatch(src, /SHARED branch/);
  assert.doesNotMatch(src, /index\.lock/);
});

test("no git invocation: the wave script speaks jj only", () => {
  // §4's doctrine, pinned at the source: the script cannot run a VCS (the
  // sandbox has no child_process), but a git command left in a prompt is
  // instruction an implementer will follow.
  assert.doesNotMatch(src, /git (add|commit|rev-parse|diff|log|status|push|pull)/);
  assert.doesNotMatch(stripComments(src), /\bgit\b/);
});

/**
 * Source with comments removed, so a count over it cannot be inflated by prose.
 * Block comments and `//` comments — whole-line or trailing — go; a `//` with no
 * whitespace before it stays, so a `https://` inside a string is not mangled.
 */
const stripComments = (src) =>
  src
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^[ \t]*\/\/.*$/gm, "")
    .replace(/[ \t]+\/\/.*$/gm, "");

test("stall window: the call-site count ignores comments", () => {
  // The count is a source assertion by design — it catches a call site the
  // behaviour test cannot enumerate — but it must not be tripped by prose. A
  // comment that mentions the option used to count as a call site, in either
  // form: a line of its own, or trailing real code.
  const withWholeLine = src + "\n// was stallTimeout: 3600 before the refactor\n";
  assert.equal((stripComments(withWholeLine).match(/stallTimeout: 3600/g) ?? []).length, 2);
  // The trailing line carries one real call site and one comment mention: the
  // code still counts (3); 4 would mean the comment leaked through.
  const withTrailing = src + "\nagent(p, { stallTimeout: 3600 }); // was stallTimeout: 3600\n";
  assert.equal((stripComments(withTrailing).match(/stallTimeout: 3600/g) ?? []).length, 3);
});

test("stall window: every agent() call site raises the window to 3600 s", () => {
  // Wave implementers legitimately run long test suites, so the 600 s default
  // would kill a slow-but-alive child. The high explicit window is per call
  // site, not per script: a spread or a new branch that forgot it would be
  // invisible to the behavior test below, so count the source too.
  assert.equal((stripComments(src).match(/stallTimeout: 3600/g) ?? []).length, 2);
});

test("no sandbox-forbidden globals", () => {
  for (const forbidden of ["Date.now(", "Math.random(", "eval(", "new Date"]) {
    assert.ok(!src.includes(forbidden), `forbidden global present: ${forbidden}`);
  }
});

test("script parses as valid JS (vm: runtime wrapper compile)", () => {
  // Bare `node --check` is not a valid parse gate for this format: the
  // pi-subagents loader strips the `export ` keyword (extractMeta) and then
  // compiles the body inside its async wrapper via new vm.Script, where the
  // canonical top-level `return` envelope is legal — the platform's own
  // example workflow scripts fail `node --check` for the same reason. Mirror
  // the loader's compile here so a syntax error (like the unescaped quote
  // that broke final-review.js in a live run) fails this test instead.
  const metaAt = src.indexOf("export const meta");
  const body = src.slice(0, metaAt) + "      " + src.slice(metaAt + 6);
  assert.doesNotThrow(() => {
    new Script("(async () => {\n" + body + "\n})()", { filename: scriptPath });
  }, "script must compile under the runtime's async wrapper");
});


const reviewPackagePath = join(dirname(fileURLToPath(import.meta.url)), "review-package");

// review-package reads the change range from jj in its cwd and resolves the
// workspace root from its own file location, so it is exercised against a
// self-contained fixture repo rather than this repository's history — CI checks
// out shallow (depth 1), where ancestor changes do not exist. The head change
// touches a second file so a scoped diff is genuinely narrowed: an unscoped
// diff would contain two '^diff --git' lines.
function initReviewPackageFixture() {
  const dir = mkdtempSync(join(tmpdir(), "wave-parallel-"));
  const specPath = "docs/superpowers/specs/2026-09-10-wave-parallel-implementation-design.md";
  const otherPath = "roadmap.md";
  // A fixed identity so the fixture never depends on a global jj config; jj
  // takes global flags before the subcommand.
  const jj = (...args) =>
    execFileSync("jj", ["--config", "user.name=fixture", "--config", "user.email=fixture@example.com", ...args], {
      cwd: dir,
      encoding: "utf8",
    });
  const changeId = (rev) => jj("log", "-r", rev, "--no-graph", "-T", "change_id.short()").trim();
  jj("git", "init", "--colocate");
  mkdirSync(join(dir, "docs/superpowers/specs"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, specPath), "# Wave-parallel implementation design\n\nfirst\n");
  writeFileSync(join(dir, otherPath), "first\n");
  jj("commit", "-m", "spec: initial design doc");
  const base = changeId("@-");
  writeFileSync(join(dir, specPath), "# Wave-parallel implementation design\n\nfirst\nsecond\n");
  writeFileSync(join(dir, otherPath), "first\nsecond\n");
  jj("commit", "-m", "spec: extend design doc");
  const head = changeId("@-");
  cpSync(reviewPackagePath, join(dir, "scripts", "review-package"));
  return { dir, base, head, specPath };
}

test("review-package scoping check: the '-- <paths>' diff stays file-scoped; '--' with no paths and a bad BASE fail loud", () => {
  const { dir, base, head, specPath } = initReviewPackageFixture();
  const script = join(dir, "scripts", "review-package");
  try {
    const scopedOut = join(dir, "scoped.diff");
    const scoped = spawnSync("bash", [script, "slug", base, head, scopedOut, "--", specPath], { encoding: "utf8", cwd: dir });
    assert.equal(scoped.status, 0, "scoped review-package must exit 0: " + scoped.stdout + scoped.stderr);
    const scopedText = readFileSync(scopedOut, "utf8");
    assert.equal((scopedText.match(/^diff --git/gm) ?? []).length, 1, "scoped diff must contain exactly one '^diff --git' line (only the spec doc, not the other file changed by the same change)");

    const empty = spawnSync("bash", [script, "slug", base, head, join(dir, "empty.diff"), "--"], { encoding: "utf8", cwd: dir });
    assert.notEqual(empty.status, 0, "'--' with no paths must exit non-zero");
    assert.match(empty.stderr, /'--' given with no paths/);

    const badBase = spawnSync("bash", [script, "slug", "not-a-commit", head, join(dir, "bad.diff")], { encoding: "utf8", cwd: dir });
    assert.notEqual(badBase.status, 0, "a bad BASE must exit non-zero");
    assert.match(badBase.stderr, /bad BASE: not-a-commit/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ----- behavior tests (executed through the vm harness) -----

const waveArgs = {
  wave: [
    { taskBeadId: 'a', files: ['f1'], workspace: '/ws/a' },
    { taskBeadId: 'b', files: ['f2'], workspace: '/ws/b' },
  ],
  base: 'b', reportDir: '/r', gateBeadId: 'g', reviewPackage: '/rp',
}

test("behavior: done+compliant wave returns clean entries", async () => {
  const reviewCalls = []
  const agent = async (prompt, opts) => {
    const label = opts?.label ?? ''
    if (label.startsWith('implement:')) {
      const id = label.slice('implement:'.length)
      return { status: 'done', reportFile: '/r/' + id + '-report.md' }
    }
    if (label.startsWith('review:')) { reviewCalls.push(label); return { specCompliant: true, issues: [], assessment: 'ok' } }
    return null
  }
  const result = await runWorkflow(src, { args: waveArgs, agent })
  assert.equal(result.wave.length, 2);
  for (const entry of result.wave) {
    assert.equal(entry.status, 'done');
    assert.equal(entry.spec.specCompliant, true);
    assert.ok(Array.isArray(entry.spec.issues));
  }
  assert.equal(result.degraded, null);
  assert.deepEqual(reviewCalls, ['review:a', 'review:b']);
})

test("behavior: needs_context short-circuits review", async () => {
  const reviewCalls = []
  const agent = async (prompt, opts) => {
    const label = opts?.label ?? ''
    if (label === 'implement:a') return { status: 'needs_context', reportFile: '/r/a-report.md' }
    if (label.startsWith('review:')) { reviewCalls.push(label); return { specCompliant: true, issues: [], assessment: 'ok' } }
    return null
  }
  const result = await runWorkflow(src, { args: waveArgs, agent })
  const entry = result.wave.find((w) => w.taskBeadId === 'a')
  assert.equal(entry.status, 'needs_context');
  assert.equal(entry.skipped, true);
  assert.ok(!('spec' in entry), 'needs_context entry must carry no spec');
  assert.equal(reviewCalls.length, 0, 'review agent must never be called for the short-circuited item');
})

test("behavior: invalid-args reason survives", async () => {
  const agent = async () => { throw new Error('must not be called') }
  const result = await runWorkflow(src, {
    args: { wave: [{ taskBeadId: 'a', files: [], workspace: '/ws/a' }], base: 'b', reportDir: '/r', gateBeadId: 'g', reviewPackage: '/rp' },
    agent,
  })
  const entry = result.wave[0]
  assert.equal(entry.status, 'invalid-args');
  assert.match(entry.reason, /bad item shape/);
  assert.equal(entry.skipped, true);
})

test("behavior: the implementer prompt names its workspace and base change id, and the review prompt passes a change-id range", async () => {
  const prompts = []
  const gates = []
  const agent = async (prompt, opts) => {
    const label = opts?.label ?? ''
    prompts.push({ prompt, label })
    gates.push({ label, gate: opts?.gate })
    if (label.startsWith('implement:')) return { status: 'done', reportFile: '/r/a-report.md' }
    if (label.startsWith('review:')) return { specCompliant: true, issues: [], assessment: 'ok' }
    return null
  }
  // A realistic change id — lowercase letters, never hex — so a prompt operand
  // cannot be mistaken for a commit sha. The spaced file name pins that the
  // scoped paths stay single-quoted. The gate pins that agent() is handed a
  // command that cds into the item's workspace.
  const args = {
    ...waveArgs,
    base: 'nnqtxwvllzmp',
    wave: [{ taskBeadId: 'a', files: ['f one'], workspace: '/ws/a', gate: 'npm test' }],
  }
  await runWorkflow(src, { args, agent })
  // The host runs a child's gate in the CONTROLLER's cwd, so a bare gate would
  // verify the trunk.
  const wrapped = "cd '/ws/a' && npm test"
  assert.equal(
    gates.find((g) => g.label === 'implement:a').gate,
    wrapped,
    'the dispatched gate must run in the item workspace'
  )
  const impl = prompts.find((p) => p.label === 'implement:a')
  assert.ok(impl, 'the implementer must have run')
  assert.ok(impl.prompt.includes('/ws/a'), 'the implementer must be told which workspace it owns')
  assert.ok(impl.prompt.includes('nnqtxwvllzmp'), 'the implementer must be told its base change id')
  assert.ok(impl.prompt.includes(wrapped), 'the covering-test block must print the wrapped gate the host runs')
  const review = prompts.find((p) => p.label === 'review:a')
  assert.ok(review, 'the review must have run')
  const expected = `'/rp' 'a' 'nnqtxwvllzmp' '@-' -- 'f one'`
  assert.ok(
    review.prompt.includes(expected),
    `the review package must be built on the change-id range; expected:\n  ${expected}`
  )
  // An implementer that never committed leaves fixBase..@- empty; the reviewer
  // must stop rather than verdict an empty diff, and the schema has a slot for it.
  assert.match(review.prompt, /0 commit\(s\)/, 'the review prompt must name the empty-package signal')
  assert.match(review.prompt, /specCompliant: false/, 'the empty-package case needs a legal verdict in the existing schema')
})

test("behavior: a workspace-less or relative workspace is invalid-args and dispatches nothing", async () => {
  // The controller creates one jj workspace per wave item (§3.1) and it is
  // cd-ed into before the gate and the review run: an item that does not name one
  // would send an implementer into a shared working copy, and a relative one
  // would resolve against the controller's cwd while reading like a path. Both
  // fail closed, like any other shape bug.
  // `undefined` covers the absent field; the relative case covers a plausible bug.
  for (const workspace of [undefined, 'feat-x-w1']) {
    let calls = 0
    const agent = async () => { calls++; throw new Error('must not be called') }
    const item = { taskBeadId: 'a', files: ['f1'], ...(workspace === undefined ? {} : { workspace }) }
    const result = await runWorkflow(src, { args: { ...waveArgs, wave: [item] }, agent })
    const entry = result.wave[0]
    assert.equal(entry.status, 'invalid-args', 'workspace=' + workspace)
    assert.match(entry.reason, /workspace/, 'workspace=' + workspace)
    assert.equal(calls, 0, 'no agent dispatch for workspace=' + workspace)
  }
})

test("behavior: malformed and incomplete args fail loud", async () => {
  const agent = async () => null
  await assert.rejects(runWorkflow(src, { args: '{not json', agent }),
    /wave-parallel\.js: args was a JSON string but did not parse/)
  await assert.rejects(runWorkflow(src, { args: {}, agent }),
    /wave-parallel\.js: missing required args: base, reportDir, gateBeadId, reviewPackage/)
  await assert.rejects(runWorkflow(src, { args: { ...waveArgs, wave: [] }, agent }),
    /wave-parallel\.js: args\.wave must be a non-empty array/)
})

const CORE =
  "Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator"
const TAIL_IMPL =
  ", who closes this task's bead only after the review passes. Report DONE; the controller handles the bead."
const TAIL_REVIEW =
  ". Your beads access is READ-ONLY — reading the task/gate bead is fine; never write. Report your verdict; the controller records it."

test("behavior: every emitted agent() call carries stallTimeout: 3600", async () => {
  const calls = []
  const agent = async (prompt, opts) => {
    calls.push(opts)
    const label = opts?.label ?? ""
    if (label.startsWith("implement:")) {
      const id = label.slice("implement:".length)
      return { status: "done", reportFile: "/r/" + id + "-report.md" }
    }
    if (label.startsWith("review:")) return { specCompliant: true, issues: [], assessment: "ok" }
    return null
  }
  const result = await runWorkflow(src, { args: waveArgs, agent })
  assert.equal(result.degraded, null)
  assert.deepEqual(
    calls.map((o) => o.label),
    ["implement:a", "review:a", "implement:b", "review:b"],
  )
  for (const o of calls) {
    assert.equal(o.stallTimeout, 3600, o.label + " must pass stallTimeout: 3600")
  }
})

test("behavior: every emitted prompt carries the beads guardrail, with the right tail", async () => {
  const prompts = []
  const agent = async (prompt, opts) => {
    const label = opts?.label ?? ""
    prompts.push({ prompt, label })
    if (label.startsWith("implement:")) {
      const id = label.slice("implement:".length)
      return { status: "done", reportFile: "/r/" + id + "-report.md" }
    }
    if (label.startsWith("review:")) return { specCompliant: true, issues: [], assessment: "ok" }
    return null
  }
  const result = await runWorkflow(src, { args: waveArgs, agent })
  assert.equal(result.degraded, null)
  assert.deepEqual(
    prompts.map((p) => p.label),
    ["implement:a", "review:a", "implement:b", "review:b"],
  )
  for (const p of prompts) {
    assert.ok(p.prompt.includes(CORE), p.label + " must carry CORE")
    const tail = p.label.startsWith("review:") ? TAIL_REVIEW : TAIL_IMPL
    assert.ok(p.prompt.includes(tail), p.label + " must carry its audience tail")
  }
})

run();
