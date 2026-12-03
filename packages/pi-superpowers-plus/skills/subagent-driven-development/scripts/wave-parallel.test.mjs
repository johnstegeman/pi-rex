// Structural regression test for scripts/wave-parallel.js. The script cannot be
// executed outside a live pi session (bare top-level return in a vm sandbox),
// so this guards its source shape: meta literal, args normalization, the
// pipeline(implement → review) shape, IMPLEMENT_RESULT/REVIEW schemas, the
// gate-conditional, the non-done short-circuit, the fail-closed shape guard
// (invalid-args, per-item workspace included), the per-item workspace the
// controller creates and every gate is scoped to (`cd '<copy>' && …`), the
// quoted file-scoped review package build whose two ends are real commit ids,
// the envelope carrying workspace/baseSha/head, the sandbox-forbidden globals —
// plus a live review-package scoping check against a self-contained fixture repo.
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

test("gate is conditional on the scoped per-item command (spread) + gate-failed mapping", () => {
  assert.match(src, /\.\.\.\(gate === undefined \? \{\} : \{ gate \}\)/);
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

test("review stage: file-scoped package whose two ends are real ids, never a shell read", () => {
  // The range's tip comes from the module, read by the child in this item's
  // workspace: a $(git rev-parse HEAD) substitution would resolve in whatever
  // checkout the child happens to stand in, which with one copy per item is no
  // longer where the task's commits are — and Task 9's review pinned the rule
  // that review-package is handed ids, never the literal HEAD.
  assert.ok(!src.includes("git rev-parse HEAD"), "no shell read of HEAD may remain");
  assert.ok(!src.includes("$("), "no shell substitution may remain");
  assert.match(src, /const \{ head \} = await tools\.vcs\(\{ verb: "head", where: "' \+ item\.workspace \+ '" \}\)/);
  // every interpolated path is single-quoted (reviewPackage, taskBeadId, baseSha,
  // each file) so spaces cannot split the child's bash command
  // The placeholder is pinned, not merely "some quote": replacing the operand
  // with the literal HEAD must fail this test (mutation-checked), because a
  // detached copy's HEAD is not the task's range. Whitespace is not part of the
  // claim — a reformat is a reformat — so the pieces are matched across any run
  // of spaces, and the range's two ends are still both real interpolations.
  assert.match(
    src,
    /'" \+\s*item\.baseSha\s*\+\s*"'\s+<head\.id>\s+--\s/,
    "reviewPackage must be handed a quoted baseSha and the child's real head id",
  );
  assert.match(src, /\.map\(\(f\) => "'" \+ f \+ "'"\)\.join\(' '\)/);
  // the reviewPackage operand must stay quoted too — unquoting it would let a
  // spaced path split the child's bash command
  assert.match(src, /"'" \+ ARGS\.reviewPackage \+ "' /);
  assert.match(src, /agentType: 'task-reviewer'/);
});

test("fail-closed shape guard: invalid-args before any dispatch, non-empty taskBeadId/files/workspace/baseSha, no quotes in file paths or the copy path", () => {
  assert.match(src, /status: 'invalid-args'/);
  assert.match(src, /reason: 'bad item shape: '/);
  assert.match(src, /item\.taskBeadId\.length === 0/);
  assert.match(src, /item\.files\.length === 0/);
  assert.match(src, /f\.includes\("'"\)/);
  // A wave item without its copy is the controller's bug, and it must fail
  // before a child is spawned: an implementer with no workspace would commit
  // into the controller's checkout.
  assert.match(src, /item\.workspace\.length === 0/);
  assert.match(src, /item\.workspace\.includes\("'"\)/);
  assert.match(src, /item\.baseSha\.length === 0/);
});

test("envelope: per-task entries keyed by taskBeadId carrying the copy and its base, degraded when any non-done", () => {
  assert.match(src, /const wave = results\.map\(\(r, i\) =>/);
  assert.match(src, /taskBeadId: WAVE\[i\]\?\.taskBeadId \?\? 'unknown'/);
  // The controller derives the next wave's base from these rows: the copy each
  // item worked in, the commit it was created from, and the tip the implementer
  // read back from the module once it committed.
  assert.match(src, /workspace: WAVE\[i\]\?\.workspace/);
  assert.match(src, /baseSha: WAVE\[i\]\?\.baseSha/);
  assert.match(src, /const degraded = wave\.some\(/);
  // The wave's own base is echoed beside the rows: the ledger cursor the
  // controller recorded before dispatching, never re-derived here.
  assert.match(src, /return \{ wave, base: ARGS\.base, degraded \}/);
});

test("implementer discipline: the copy replaces the shared branch, and commits go through the module", () => {
  // The shared-branch sentence is gone with the shared branch: each item has its
  // own copy, so "commit exactly your own files" would name a rule that no
  // longer exists (and a shared index.lock retry with it).
  assert.ok(!src.includes("SHARED branch"), "the shared-branch instruction must be gone");
  assert.ok(!src.includes("Commit exactly your own files"), "the shared-branch commit rule must be gone");
  assert.ok(!src.includes("git add <your files>"), "no child may stage by hand on a shared index");
  assert.ok(!src.includes("index.lock"), "the shared-index retry has no subject left");
  // What replaced it: the workspace, its base, and the module's commit verb.
  assert.match(src, /'Your workspace is ' \+ item\.workspace \+ ' — an isolated copy/);
  assert.match(src, /tools\.vcs\(\{ verb: "commit", where: "' \+ item\.workspace \+ '", message: /);
  // A copy is torn down, so an unnamed commit is unreachable work: the prompt
  // must ask for the ref and the schema must carry it back to the envelope.
  assert.match(src, /bookmark: "sdd-' \+ item\.taskBeadId \+ '"/);
  assert.match(src, /ref: \{ type: 'string' \}/);
  assert.match(src, /Never merge, rebase, or push\./);
  assert.ok(src.includes("never touch another item\\'s workspace"));
});

test("per-item workspace: every gate runs in the item's copy and no copy is created here", () => {
  // A workflow script has no filesystem or tool access (pi-subagents
  // docs/workflows.md, "What workflows can't do"), so the copies are created by
  // the controller with vcs.workspace.new before the wave and handed in. The
  // script's half of the contract is the scoped gate: a child's gate otherwise
  // runs in the controller's cwd, where the task's commits are not.
  assert.match(src, /const scopedCommand = \(item, command\) => "cd '" \+ item\.workspace \+ "' && " \+ command/);
  // Not even a call of it: the script has no tool access, so a create here would
  // be dead code at best. The guard message may name the verb as the remedy.
  assert.ok(!src.includes('verb: "workspace.new"'), "the copies are the controller's to create, not the script's");
  assert.match(src, /'  ' \+ scopedCommand\(item, item\.gate\)/);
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

// review-package reads the commit range from git in its cwd and resolves the repo
// root from its own file location, so it is exercised against a self-contained
// fixture repo rather than this repository's history — CI checks out shallow
// (depth 1), where ancestor commits do not exist. The head commit changes a
// second file so a scoped diff is genuinely narrowed: an unscoped diff would
// contain two '^diff --git' lines, the literal pathspec one.
function initReviewPackageFixture() {
  const dir = mkdtempSync(join(tmpdir(), "wave-parallel-"));
  const specPath = "docs/superpowers/specs/2026-09-10-wave-parallel-implementation-design.md";
  const otherPath = "roadmap.md";
  const git = (...args) =>
    execFileSync("git", ["-c", "user.email=fixture@example.com", "-c", "user.name=fixture", ...args], { cwd: dir, encoding: "utf8" });
  git("init", "-q");
  mkdirSync(join(dir, "docs/superpowers/specs"), { recursive: true });
  mkdirSync(join(dir, "scripts"), { recursive: true });
  writeFileSync(join(dir, specPath), "# Wave-parallel implementation design\n\nfirst\n");
  writeFileSync(join(dir, otherPath), "first\n");
  git("add", "-A");
  git("commit", "-q", "-m", "spec: initial design doc");
  const base = git("rev-parse", "HEAD").trim();
  writeFileSync(join(dir, specPath), "# Wave-parallel implementation design\n\nfirst\nsecond\n");
  writeFileSync(join(dir, otherPath), "first\nsecond\n");
  git("add", "-A");
  git("commit", "-q", "-m", "spec: extend design doc");
  const head = git("rev-parse", "HEAD").trim();
  cpSync(reviewPackagePath, join(dir, "scripts", "review-package"));
  return { dir, base, head, specPath };
}

test("review-package scoping check: literal pathspecs keep the diff file-scoped; '--' with no paths and a bad BASE fail loud", () => {
  const { dir, base, head, specPath } = initReviewPackageFixture();
  const script = join(dir, "scripts", "review-package");
  try {
    const scopedOut = join(dir, "scoped.diff");
    const scoped = spawnSync("bash", [script, "slug", base, head, scopedOut, "--", specPath], { encoding: "utf8", cwd: dir });
    assert.equal(scoped.status, 0, "scoped review-package must exit 0: " + scoped.stdout + scoped.stderr);
    const scopedText = readFileSync(scopedOut, "utf8");
    assert.equal((scopedText.match(/^diff --git/gm) ?? []).length, 1, "scoped diff must contain exactly one '^diff --git' line (only the spec doc, not the other file changed by the same commit)");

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
    { taskBeadId: 'a', files: ['f1'], workspace: '/ws/a', baseSha: 'b' },
    { taskBeadId: 'b', files: ['f2'], workspace: '/ws/b', baseSha: 'b' },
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

test("behavior: every item works and is gated in its own copy, and the envelope names it", async () => {
  const prompts = []
  const gates = []
  const agent = async (prompt, opts) => {
    prompts.push({ prompt, label: opts?.label })
    gates.push({ label: opts?.label, gate: opts?.gate })
    const label = opts?.label ?? ""
    if (label.startsWith("implement:")) {
      const id = label.slice("implement:".length)
      // The implementer reads the tip back from the module and reports it; the
      // envelope carries it so the controller can base the next wave on it.
      return { status: "done", reportFile: "/r/" + id + "-report.md", head: "tip-" + id, ref: "sdd-" + id }
    }
    if (label.startsWith("review:")) return { specCompliant: true, issues: [], assessment: "ok" }
    return null
  }
  const result = await runWorkflow(src, {
    args: {
      ...waveArgs,
      wave: [
        { taskBeadId: "a", files: ["f1"], gate: "npm test", workspace: "/ws/a", baseSha: "b" },
        { taskBeadId: "b", files: ["f2"], workspace: "/ws/b", baseSha: "b" },
      ],
    },
    agent,
  })
  assert.equal(result.degraded, null)

  const implementA = prompts.find((p) => p.label === "implement:a")
  assert.ok(implementA.prompt.includes("Your workspace is /ws/a"), "the implementer must be told which copy is its own")
  assert.ok(implementA.prompt.includes("cd '/ws/a' && npm test"), "the covering-test command shown must run in the item's copy")
  assert.ok(!implementA.prompt.includes("SHARED"), "no shared branch remains")

  const reviewA = prompts.find((p) => p.label === "review:a")
  assert.ok(reviewA.prompt.includes("/ws/a"), "the reviewer must be told which copy holds the task's commits")
  assert.ok(reviewA.prompt.includes('where: "/ws/a"'), "the reviewer is told which copy to read the tip from")
  assert.ok(reviewA.prompt.includes("<head.id> --"), "the range's tip is the placeholder for the id the module returns")
  assert.ok(!/ HEAD --/.test(reviewA.prompt), "no literal HEAD may end the range")

  // The gate handed to the framework runs where the framework stands — the
  // controller's checkout — so it must carry the cd, or it tests the wrong tree.
  assert.equal(gates.find((g) => g.label === "implement:a").gate, "cd '/ws/a' && npm test")
  assert.equal(gates.find((g) => g.label === "implement:b").gate, undefined, "an item with no declared gate passes none")

  assert.deepEqual(
    result.wave.map((w) => [w.taskBeadId, w.workspace, w.baseSha, w.head, w.ref]),
    [
      ["a", "/ws/a", "b", "tip-a", "sdd-a"],
      ["b", "/ws/b", "b", "tip-b", "sdd-b"],
    ],
  )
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

test("behavior: an item with no workspace is invalid-args and never reaches a child", async () => {
  // files is populated on purpose: this case exercises the workspace/baseSha
  // guards, not the files one, and the child must not be spawned at all.
  const agent = async () => { throw new Error("must not be called") }
  const result = await runWorkflow(src, {
    args: { wave: [{ taskBeadId: "a", files: ["f1"] }], base: "b", reportDir: "/r", gateBeadId: "g", reviewPackage: "/rp" },
    agent,
  })
  const entry = result.wave[0]
  assert.equal(entry.status, "invalid-args")
  assert.match(entry.reason, /workspace must be a non-empty string/)
  assert.equal(entry.skipped, true)
  assert.ok(!("spec" in entry), "no review may run on a malformed item")
})

test("behavior: invalid-args reason survives", async () => {
  const agent = async () => { throw new Error('must not be called') }
  const result = await runWorkflow(src, {
    args: { wave: [{ taskBeadId: 'a', files: [] }], base: 'b', reportDir: '/r', gateBeadId: 'g', reviewPackage: '/rp' },
    agent,
  })
  const entry = result.wave[0]
  assert.equal(entry.status, 'invalid-args');
  assert.match(entry.reason, /bad item shape/);
  assert.equal(entry.skipped, true);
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
