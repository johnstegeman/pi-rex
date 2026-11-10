// Structural contract test for the Superpowers skill/prompt set
// (docs/superpowers/specs/2026-09-11-superpowers-skill-prompt-contradictions-design.md).
// Plain node, no dependencies.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, "..");

function walk(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = join(dir, e.name);
    return e.isDirectory() ? walk(p) : [p];
  });
}

const skillFiles = () => walk(join(root, "skills")).filter((f) => f.endsWith(".md") || f.endsWith(".js"));

const ALLOWED_PHASES = new Set(["brainstorming", "development", ""]);

let failures = 0;
const tests = [];
function test(name, fn) {
  tests.push([name, fn]);
}
async function run() {
  for (const [name, fn] of tests) {
    try {
      await fn();
      console.log(`ok - ${name}`);
    } catch (e) {
      failures++;
      console.error(`FAIL - ${name}\n${e.stack ?? e}`);
    }
  }
  if (failures) {
    console.error(`\nskills-contract: ${failures} test(s) failed`);
    process.exit(1);
  }
  console.log("\nskills-contract: all assertions passed");
}

test("set_phase uses only the canonical vocabulary", () => {
  const re = /set_phase\(\{\s*phase:\s*["']([^"']*)["']\s*\}\)/g;
  const offenders = [];
  for (const f of skillFiles()) {
    const src = readFileSync(f, "utf8");
    for (const m of src.matchAll(re)) {
      if (!ALLOWED_PHASES.has(m[1])) offenders.push(`${f}: ${m[1]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("the SDD prompt set emits one aligned phase", () => {
  const dir = join(root, "skills", "subagent-driven-development");
  const files = ["implementer-prompt.md", "re-review-prompt.md", "task-reviewer-prompt.md"];
  const phases = files.map((f) => {
    const src = readFileSync(join(dir, f), "utf8");
    const m = [...src.matchAll(/set_phase\(\{\s*phase:\s*["']([^"']*)["']\s*\}\)/g)];
    assert.ok(m.length, `${f} must emit set_phase`);
    return m.map((x) => x[1]);
  });
  assert.deepEqual([...new Set(phases.flat())], ["development"]);
});

test("plan-approval gate placeholders are not conflated", () => {
  for (const f of skillFiles()) {
    const src = readFileSync(f, "utf8");
    assert.ok(!src.includes("<plan-approved-gate-id>"), `${f} still uses <plan-approved-gate-id>`);
    for (const m of src.matchAll(/beads_gate_resolve\(\{\s*id:\s*["']([^"']*)["']/g)) {
      assert.ok(!m[1].includes("gate-bead-id"), `${f} passes a gate task bead to beads_gate_resolve: ${m[1]}`);
    }
  }
});

test("no HEAD~1 review base in shipped skills", () => {
  for (const f of skillFiles()) {
    for (const [i, line] of readFileSync(f, "utf8").split("\n").entries()) {
      if (line.includes("HEAD~1") && !/\bnever\b/.test(line)) {
        assert.fail(`${f}:${i + 1} uses HEAD~1 as a review base (only "never HEAD~1" warnings are allowed)`);
      }
    }
  }
});

test("no shipped skill restates the code-reviewer identity", () => {
  for (const f of skillFiles()) {
    assert.ok(
      !readFileSync(f, "utf8").includes("You are a Senior Code Reviewer"),
      `${f} restates the code-reviewer identity (canonical source is agent-templates/code-reviewer.md)`,
    );
  }
});

// --- reference-material contract ---
const skillsRoot = join(root, "skills");
function skillDirs() {
  return readdirSync(skillsRoot, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => join(skillsRoot, e.name));
}
function readRefFiles(dir) {
  try {
    return readdirSync(join(dir, "reference"));
  } catch (e) {
    if (e && e.code === "ENOENT") return [];
    throw e;
  }
}

test("every reference file is linked from its SKILL.md", () => {
  const offenders = [];
  for (const dir of skillDirs()) {
    const skill = readFileSync(join(dir, "SKILL.md"), "utf8");
    for (const f of readRefFiles(dir)) {
      if (!skill.includes(`reference/${f}`)) offenders.push(`${dir}: reference/${f} unlinked`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("every relative markdown link in a SKILL.md or reference file resolves", () => {
  const offenders = [];
  for (const dir of skillDirs()) {
    const files = [join(dir, "SKILL.md")];
    try {
      for (const f of readdirSync(join(dir, "reference"))) {
        if (f.endsWith(".md")) files.push(join(dir, "reference", f));
      }
    } catch {
      // no reference/ directory for this skill
    }
    for (const file of files) {
      const src = readFileSync(file, "utf8");
      for (const m of src.matchAll(/\[[^\]]*\]\(([^)\s]+)\)/g)) {
        const t = m[1];
        if (/^[a-z][a-z0-9+.-]*:/.test(t) || t.startsWith("#")) continue;
        if (!existsSync(join(dirname(file), t))) offenders.push(`${file} -> ${t}`);
      }
    }
  }
  assert.deepEqual(offenders, []);
});

test("read-gate lines match the marker and target real files", () => {
  const offenders = [];
  for (const dir of skillDirs()) {
    const src = readFileSync(join(dir, "SKILL.md"), "utf8");
    for (const line of src.split("\n")) {
      if (!/^>\s*\*\*Read now:\*\*/.test(line)) continue;
      const m = line.match(/^>\s*\*\*Read now:\*\*\s*\[[^\]]*\]\(([^)\s]+)\)\s+—\s+\S/);
      if (!m) {
        offenders.push(`${dir}: read-gate malformed (missing em-dash description): ${line.trim()}`);
        continue;
      }
      if (!existsSync(join(dir, m[1]))) offenders.push(`${dir}: read-gate -> ${m[1]}`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("no set_phase call lives in reference material", () => {
  const offenders = [];
  for (const dir of skillDirs()) {
    for (const f of readRefFiles(dir)) {
      const src = readFileSync(join(dir, "reference", f), "utf8");
      if (/set_phase\(\{/.test(src)) offenders.push(`${dir}/reference/${f}`);
    }
  }
  assert.deepEqual(offenders, []);
});

// ----- resume contract (docs/superpowers/specs/2026-10-12-implementer-resume-durable-id-design.md §4) -----
// The fix loop resumes the implementer by its handle, and says what happens when that resume
// degrades. The pin fails against prose that tells the controller to record and resume by an id
// the dispatch result never surfaced.
test("the fix loop resumes by the handle and records the degradation", () => {
  const sdd = join(root, "skills", "subagent-driven-development");
  const read = (p) => readFileSync(join(sdd, p), "utf8");

  // SKILL.md §1: both fields recorded, the handle named as the resume key.
  const skill = read("SKILL.md");
  assert.match(skill, /Record \*\*both\*\* the implementer's `agent:` id and its `handle:`/);
  assert.doesNotMatch(skill, /Record the implementer's agent ID from the `Agent\(\.\.\.\)` dispatch result/);

  // fix-loop.md: the resume call, and both new ledger forms.
  const fixLoop = read("reference/fix-loop.md");
  assert.match(fixLoop, /resume: "<handle>"/);
  assert.match(fixLoop, /implementer resumed from disk/);
  assert.match(fixLoop, /resume failed \(<cause>\); re-dispatched fresh implementer with the report file/);

  // dispatch-implementer.md: the spawn response now reports the handle it assigned.
  assert.match(read("reference/dispatch-implementer.md"), /echoes the resolved handle/);

  // recovery.md: the two claims the tool change falsified.
  const recovery = read("reference/recovery.md");
  assert.doesNotMatch(recovery, /resolve live records only/);
  assert.doesNotMatch(recovery, /a tool-bound controller cannot type mentions/);
});

// ----- beads guardrail (docs/superpowers/specs/2026-10-05-workflow-child-bead-guardrail-design.md) -----
// Every prompt a child receives must forbid beads writes; the controller alone owns bead state.
// CORE is byte-identical everywhere, followed by an audience tail. Each copy must sit on ONE
// unbroken line — a hard-wrap makes it invisible to a human reader scanning for the rule.

const CORE =
  "Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator";
const TAIL_IMPL =
  ", who closes this task's bead only after the review passes. Report DONE; the controller handles the bead.";
const TAIL_REVIEW =
  ". Your beads access is READ-ONLY — reading the task/gate bead is fine; never write. Report your verdict; the controller records it.";
const GUARDRAIL_IMPL = `**${CORE}${TAIL_IMPL}**`;
const GUARDRAIL_REVIEW = `**${CORE}${TAIL_REVIEW}**`;
const IMPL = "IMPL";
const REVIEW = "REVIEW";
const rendering = (variant) => {
  if (variant !== IMPL && variant !== REVIEW) throw new Error(`unknown guardrail variant: ${variant}`);
  return variant === IMPL ? GUARDRAIL_IMPL : GUARDRAIL_REVIEW;
};

test("beads guardrail: implementer-prompt.md stays the canonical IMPL copy", () => {
  const p = join(root, "skills", "subagent-driven-development", "implementer-prompt.md");
  assert.ok(
    readFileSync(p, "utf8").includes(GUARDRAIL_IMPL),
    "implementer-prompt.md:48 must keep CORE + TAIL_IMPL verbatim on one line",
  );
});

test("beads guardrail: every prompt source carries the audience-correct variant", () => {
  const guarded = [
    ["skills/subagent-driven-development/implementer-prompt.md", [IMPL]],
    ["skills/subagent-driven-development/re-review-prompt.md", [REVIEW]],
    ["skills/subagent-driven-development/task-reviewer-prompt.md", [REVIEW]],
    ["skills/subagent-driven-development/scripts/fix-loop.js", [IMPL, REVIEW]],
    ["skills/subagent-driven-development/scripts/wave-parallel.js", [IMPL, REVIEW]],
    ["skills/subagent-driven-development/scripts/final-review.js", [REVIEW]],
    ["agent-templates/implementer.md", [IMPL]],
    ["agent-templates/worker.md", [IMPL]],
    ["agent-templates/task-reviewer.md", [REVIEW]],
    ["agent-templates/code-reviewer.md", [REVIEW]],
    ["agent-templates/verifier.md", [REVIEW]],
  ];
  const offenders = [];
  for (const [rel, variants] of guarded) {
    const src = readFileSync(join(root, rel), "utf8");
    for (const v of variants) {
      if (!src.includes(rendering(v))) offenders.push(`${rel} (missing ${v})`);
    }
  }
  assert.deepEqual(offenders, []);
});

test("beads guardrail: no prompt source is left unguarded", () => {
  const offenders = [];
  // 1. every prompt template the SDD skill ships. Deliberately SDD-scoped, not skills/**: another
  // skill's prompt template is not this package's beads guardrail to impose (spec, Out of scope).
  const sddDir = join(root, "skills", "subagent-driven-development");
  for (const f of skillFiles()) {
    if (!f.startsWith(sddDir)) continue;
    if (f.endsWith("-prompt.md") && !readFileSync(f, "utf8").includes(CORE)) offenders.push(f);
  }
  // 2. every SDD workflow script that emits a prompt. `.js` only: the workflow loader runs `.js`
  // scripts and `run-workflow.mjs` is the test harness, not a prompt source. This is a file-level
  // presence check — per-prompt coverage is each script's own behavioural test (the retry-path
  // prompts only exist on the gate-failed branch, which a source scan cannot see).
  const scriptsDir = join(root, "skills", "subagent-driven-development", "scripts");
  for (const e of readdirSync(scriptsDir)) {
    if (!e.endsWith(".js")) continue;
    const src = readFileSync(join(scriptsDir, e), "utf8");
    if (/\bagent\s*\(/.test(src) && !src.includes(CORE)) offenders.push(join(scriptsDir, e));
  }
  // 3. every agent template except the read-only research agent
  const templatesDir = join(root, "agent-templates");
  for (const e of readdirSync(templatesDir)) {
    if (!e.endsWith(".md") || e === "explore.md") continue;
    if (!readFileSync(join(templatesDir, e), "utf8").includes(CORE)) offenders.push(join(templatesDir, e));
  }
  assert.deepEqual(offenders, [], "every prompt source must carry CORE — see the spec's inventory");
});

test("the brainstorming pour runs first and can refuse", () => {
  const skill = readFileSync(join(root, "skills", "brainstorming", "SKILL.md"), "utf8");
  const flat = skill.replace(/^> ?/gm, "").replace(/\s+/g, " ");
  assert.match(flat, /\*\*Pour before you speak — and stop if it refuses\.\*\*/);
  assert.match(flat, /If the pour refuses/);
  // The resume point comes from the refusal's explicit line, not from reading its listing's order.
  assert.match(flat, /the refusal's `resume here` line names the step to resume at/);
  assert.doesNotMatch(flat, /Once the private check says something non-trivial/);
  assert.doesNotMatch(flat, /there is no molecule, no widget, and no step/);
  assert.match(flat, /\*\*A document is named\*\*/);
  assert.match(flat, /the molecule stays, and its skipped steps are closed as skipped/);
});

// `bd mol pour --var` splits a string form on every comma, so the old example's
// `vars: "topic=<topic>"` is the one shape that cannot carry a topic with a comma in it.
// The skill teaches an agent; whatever it teaches is what gets called. Pin the absence across
// every skill file, then pin the object form where the pour example lives.
test('no shipped skill pours a topic through the comma-split string form', () => {
  const offenders = [];
  // Every file `skillFiles()` yields — `.md` and `.js` alike: a script that emits the call
  // teaches the same broken shape that prose does.
  for (const f of skillFiles()) {
    if (readFileSync(f, "utf8").includes('vars: "topic=')) offenders.push(f);
  }
  assert.deepEqual(offenders, [], 'a skill still teaches vars: "topic=<topic>", which a comma breaks');
});
test("the brainstorming pour example uses the object form", () => {
  const skill = readFileSync(join(root, "skills", "brainstorming", "SKILL.md"), "utf8");
  assert.match(
    skill,
    /beads_mol_pour\(\{ proto: "superpowers-workflow", vars: \{ topic: "<topic>" \} \}\)/,
    "the pour example must show the form that survives a comma",
  );
});

test("the brainstorming step table carries explore and the document-coverage close", () => {
  const skill = readFileSync(join(root, "skills", "brainstorming", "SKILL.md"), "utf8");
  // Flatten whitespace first: these phrases live in prose wrapped at ~80 columns, so a
  // literal-space match would pin the wrap point rather than the content (the human's ruling on
  // Task 2's review; see the fix commit 87e7367 for the same pattern).
  const flat = skill.replace(/^> ?/gm, "").replace(/\s+/g, " ");
  // Scope the row check to the step table itself: a bare /\|\s*`explore`\s*\|/ would match
  // an `explore` cell in any table in the file, not necessarily the step table.
  const stepTableStart = flat.indexOf("| Step | Close it when |");
  assert.notEqual(stepTableStart, -1, "the step table header must be present");
  const stepTable = flat.slice(stepTableStart);
  assert.match(stepTable, /\|\s*`explore`\s*\|/);
  assert.match(stepTable, /It runs \*\*before\*\* your first message and is never skipped/);
  assert.match(flat, /what the document `explore` read says/);
  assert.match(flat, /the written document is approved later, at `spec-approved`/);
  assert.doesNotMatch(flat, /by reading the document for a project/);
  // Count, don't just match: a duplicated carve-out still satisfies a plain match.
  assert.equal(
    flat.split("you read as `explore`, without asking").length - 1,
    1,
    "the Offer recon carve-out appears exactly once",
  );
});

test("the fast route is human-approved, with its own skip sequence", () => {
  const skill = readFileSync(join(root, "skills", "brainstorming", "SKILL.md"), "utf8");
  // Flatten whitespace first: these phrases live in prose wrapped at ~80 columns, so a
  // literal-space match would pin the wrap point rather than the content (the human's ruling on
  // Task 2's review; see the fix commit 87e7367 for the same pattern). The `release you from pouring:` assertion below
  // deliberately tests the raw text, because the newline after the colon is the thing it pins.
  const flat = skill.replace(/^> ?/gm, "").replace(/\s+/g, " ");
  assert.match(flat, /A fast task \(they took the opt-out\)/);
  assert.match(flat, /\*\*Fast task:\*\*/);
  assert.equal(flat.split("**Fast task:**").length - 1, 1, "the Fast task paragraph appears exactly once");
  assert.match(flat, /fast route: the opt-out is the approval/);
  assert.match(flat, /they were considered and declined/);
  assert.match(flat, /Only they can take it — you never take it for them/);
  assert.match(flat, /this is the branch that decides which steps you work/);
  assert.match(flat, /approves `design-approved` with the opt-out itself/);
  assert.doesNotMatch(flat, /closes every pre-implement step as skipped/);
  assert.match(flat, /\| A fast task \(they took the opt-out\) \| yes \|/);
  assert.match(flat, /a fast task and a small change both do not/);
  assert.match(skill, /release you from pouring:\n/);
  assert.doesNotMatch(flat, /This path uses no tracking steps/);
  assert.doesNotMatch(flat, /decides the molecule's fate/);
  // Important 5: the pre-check names a fast-route *candidate*, not a decided size — the
  // human's opt-out is what makes it a fast task. Pin the phrase so the labelling can't regress.
  assert.match(flat, /This is a fast-route candidate:/);
  const verdict = readFileSync(join(root, "skills", "brainstorming", "reference", "verdict-recording.md"), "utf8");
  assert.match(verdict, /## The fast route/);
  assert.match(verdict, /step:gate-design-approved/);
  // The skip ORDER is the point: close order is enforced, so a reorder or a dropped
  // gate-resolve must fail. Flatten like `skill` above, then pin every step's position.
  // Scope to the fast-route section first: the small-change section above also names
  // `step:gate-spec-approved`, so a whole-file indexOf would find that earlier occurrence.
  const verdictFlat = verdict.slice(verdict.indexOf("## The fast route")).replace(/\s+/g, " ");
  const fastRouteOrder = [
    "<conversation-id>",
    "<playback-id>",
    "<design-approved-id>",
    "step:gate-design-approved",
    "<write-spec-id>",
    "<spec-review-id>",
    "step:gate-spec-approved",
  ].map((marker) => verdictFlat.indexOf(marker));
  assert.ok(
    fastRouteOrder.every((at) => at >= 0),
    `every fast-route step is present in verdict-recording.md: ${fastRouteOrder}`,
  );
  for (let i = 1; i < fastRouteOrder.length; i++) {
    assert.ok(
      fastRouteOrder[i] > fastRouteOrder[i - 1],
      `fast-route step ${i} follows step ${i - 1}: ${fastRouteOrder}`,
    );
  }
});

test("the CHANGELOG's [Unreleased] formula bullet matches the shipped formula version", () => {
  // Guard against the class of contradiction this branch shipped: prose A updated, prose B
  // left behind. The shipped formula's `version` must be the newest formula version the
  // [Unreleased] notes name — if someone bumps the formula and leaves the notes stale, fail.
  // Scope the match to the bullets that state the shipped version ("The workflow formula
  // is/went to vN"): a version named elsewhere in [Unreleased] — an older pour described in
  // `Fixed`, or a future-looking note — must not trip the guard.
  const formula = readFileSync(join(root, "formulas", "superpowers-workflow.formula.toml"), "utf8");
  const version = formula.match(/^version\s*=\s*(\d+)/m)?.[1];
  assert.ok(version, "the shipped formula declares a version");
  const changelog = readFileSync(join(root, "CHANGELOG.md"), "utf8");
  const start = changelog.indexOf("## [Unreleased]");
  assert.notEqual(start, -1, "the CHANGELOG has an [Unreleased] section");
  const rest = changelog.slice(start + "## [Unreleased]".length);
  const next = rest.indexOf("\n## [");
  const unreleased = next === -1 ? rest : rest.slice(0, next);
  const named = [...unreleased.matchAll(/The workflow formula (?:is|went to) v(\d+)/g)].map((m) => Number(m[1]));
  assert.ok(named.length > 0, "the [Unreleased] section names a formula version");
  const newest = Math.max(...named);
  assert.equal(
    newest,
    Number(version),
    `the newest [Unreleased] formula version (v${newest}) matches the shipped formula (v${version})`,
  );
});

// ----- one PR shape (docs/superpowers/specs/2026-11-05-jj-finishing-doctrine-design.md §3.1) -----
// Option 2 used to offer two PR shapes, and pre-squashed locally for one of them. A local squash
// makes the new tip a sibling of the old one, which is how a rebase-merge produced divergence (§2).
// The doctrine is one shape now: push the branch's real commits and let GitHub squash them, and the
// merge is the human's. The pin is that the squash machinery is gone and the forge merge is named.
test("the finishing skill has one PR shape: squash on the forge", () => {
  const src = readFileSync(join(root, "skills", "finishing-a-development-branch", "SKILL.md"), "utf8");
  for (const gone of ["--allow-backwards", "jj squash --from", "Which PR shape?"]) {
    assert.ok(!src.includes(gone), `finishing-a-development-branch still contains ${gone}`);
  }
  for (const required of ["gh pr merge", "--squash", "Compose the PR title and body"]) {
    assert.ok(src.includes(required), `finishing-a-development-branch is missing ${required}`);
  }
});

// ----- Step 7 reports and hands off; nothing deletes the directory (§3.3, §4.7) -----
// The skill used to end by forgetting the workspace and removing its directory. The doctrine now
// is that the store is what this skill makes clean and the directory belongs to whoever created
// it, so the two destructive commands must stay gone — while Option 1's one collapse recipe, the
// rebuild `jj restore --from "$TIP"`, must stay present, because it *is* how a local merge lands.
test("the finishing skill hands the workspace off instead of deleting it", () => {
  const src = readFileSync(join(root, "skills", "finishing-a-development-branch", "SKILL.md"), "utf8");
  for (const gone of ["rm -rf", "jj workspace forget"]) {
    assert.ok(!src.includes(gone), `finishing-a-development-branch still contains ${gone}`);
  }
  assert.ok(
    src.includes('jj restore --from "$TIP"'),
    "finishing-a-development-branch is missing the one collapse recipe's `jj restore --from`",
  );
});

// ----- Step 8: prove, then delete, then hand off (design §4) -----
// Option 2 ends on the human's word that the PR merged, and the doctrine is that nothing is
// deleted until a mechanical proof says the leftover holds no work the merge commit does not.
// The proof is `jj-finish-audit pair`, the cold start is `jj-finish-audit state`, and both are
// read-only — so these pins are the wiring: the two subcommands, the exit-code rule, and the
// three cases where the prose must stop instead of sweep.
test("the finishing skill pins the post-merge doctrine to the script", () => {
  const src = readFileSync(join(root, "skills", "finishing-a-development-branch", "SKILL.md"), "utf8");
  for (const required of [
    "jj-finish-audit pair",
    "jj-finish-audit state",
    "Step 8: After the Merge",
    "do-not-delete",
  ]) {
    assert.ok(src.includes(required), `finishing-a-development-branch is missing ${required}`);
  }
});

test("Step 8 proves before it deletes, and stops instead of sweeping", () => {
  const src = readFileSync(join(root, "skills", "finishing-a-development-branch", "SKILL.md"), "utf8");
  // Flatten whitespace and scope to the section: these phrases live in prose wrapped at ~100
  // columns, so a literal-space match would pin the wrap point rather than the content.
  const start = src.indexOf("## Step 8: After the Merge");
  assert.notEqual(start, -1, "the skill must carry a `## Step 8: After the Merge` section");
  const next = src.indexOf("\n## ", start + 1);
  const step8 = src.slice(start, next === -1 ? undefined : next).replace(/\s+/g, " ");

  // The script is read-only, and one exit status is a pass: a failed diff prints nothing, so
  // empty output alone would read as clean.
  assert.match(step8, /read-only/);
  assert.match(step8, /with exit status 0 is the only pass/);
  // `gh repo view` reports what the forge permits, never what this PR did, so the merge-mode
  // check belongs in Option 2, before the human merges (design §5). Step 8 reads the store's own
  // evidence instead: divergence, or a change id still equal to the branch's — never a `change-id`
  // header, which jj consumes on import and which therefore always reads clean.
  assert.ok(!step8.includes("squashMergeAllowed"), "the merge-mode check must run before the merge, not after it");
  assert.match(step8, /divergent:/);
  assert.match(step8, /change-id/);
  assert.match(step8, /change_id\.short\(\)/);
  assert.match(step8, /count above zero/);
  const option2Start = src.indexOf("### Option 2: Push and Create PR");
  assert.notEqual(option2Start, -1, "the skill must carry Option 2");
  const option2End = src.indexOf("### Option 3", option2Start);
  const option2 = src.slice(option2Start, option2End === -1 ? undefined : option2End).replace(/\s+/g, " ");
  assert.match(option2, /squashMergeAllowed/);
  // The tip's commit id is the only name a `--delete-branch` fetch leaves resolvable, so the
  // deadline for capturing it is before the merge, not after.
  assert.match(option2, /Capture the pushed tip's commit id before the merge/);

  // The exit contract has three outcomes, not two: a revision that does not resolve is exit 2
  // with no verdict line at all, so waiting for one hangs on the Review Focus 2 case.
  assert.match(step8, /Exit status 2 prints no `verdict:` line/);
  // The script is not on `PATH`, and it answers for the store of the workspace it runs in: it is
  // invoked by path from that workspace, never as a relative path whose meaning depends on where
  // the package happens to be installed.
  assert.match(step8, /bash <this skill's directory>\/scripts\/jj-finish-audit pair/);
  assert.match(step8, /from the workspace whose store you are auditing/);
  // A branch the human chose to keep is never swept.
  assert.match(step8, /history branch/);

  // Review Focus 3, 4 and 5: each stop rule is prose the agent must obey rather than a state
  // the script can judge.
  assert.match(step8, /dirty=yes` is reported, never moved/);
  assert.match(step8, /@origin` twin is reported, not deleted/);
  assert.match(step8, /no `main@origin` stops the run/);

  // `state` exits 0 either way, so the prose, not the exit status, has to say that a partial
  // read is a stop — and that the store's dolt bookmark is noise.
  assert.match(step8, /inventory, not a verdict/);
  assert.match(step8, /stderr/);
  assert.match(step8, /__dolt_remote_info__/);
});

test("Step 8 survives the two hazards the live run hit", () => {
  // Bead pi-rex-b9y: the doctrine's Step 8 was run for real on PR #5 and lost the audit to the
  // fetch, then reached for a blanket `all() ~ ::main@origin` that the store refuses. Both fixes
  // are prose, so both are pinned here — the tests in test/finish-audit.test.mjs prove the
  // commands work, and this one proves the prose still carries them.
  const src = readFileSync(join(root, "skills", "finishing-a-development-branch", "SKILL.md"), "utf8");
  const start = src.indexOf("## Step 8: After the Merge");
  assert.notEqual(start, -1, "the skill must carry a `## Step 8: After the Merge` section");
  const next = src.indexOf("\n## ", start + 1);
  const step8 = src.slice(start, next === -1 ? undefined : next).replace(/\s+/g, " ");

  // Hazard 1: a `--delete-branch` fetch reverts the working copy, so the audit's own file can be
  // gone when the proof is due. The recovery names its source (`main@origin`, where the merge put
  // it) and joins extraction to invocation with `&&` — a failed redirect still creates the file,
  // and `bash` exits 0 on an empty script, which is silence a caller must never read as a verdict.
  assert.match(step8, /fetch can take the audit with it/);
  assert.match(step8, /No such file or directory/);
  assert.match(step8, /jj file show -r main@origin/);
  assert.match(step8, /relative to the repo root/);
  assert.match(step8, /Failed to parse fileset/);
  assert.match(step8, /&& bash "\$STAGED" pair/);
  assert.match(step8, /runs an empty script happily/);

  // Hazard 2: the leftovers a cold start may find are history, and the end state they leave is
  // named — otherwise `jj log` reads as unfinished business and invites the sweep.
  assert.match(step8, /Old leftovers are history/);
  assert.match(step8, /never a list you must clear/);
  // The operand, both halves: `mutable()` for the immutable set, and the heads from the store.
  assert.match(step8, /\(all\(\) ~ ::main@origin\) & mutable\(\) ~ \(\$HEADS\)/);
  assert.match(step8, /jj workspace list -T/);
  // The dolt commit cannot be swept, so it is named as expected rather than left to be discovered.
  assert.match(step8, /untracked\*\* remote bookmark/);
  assert.match(step8, /expected in a clean end state/);
  // Both caveats the review of this change found: the operand still contains an unmerged branch,
  // and excluding the heads does not stop their ancestors from being rebased.
  assert.match(step8, /it still contains every change of a branch that has not merged yet/);
  assert.match(step8, /never a substitute for the proof/);
  assert.match(step8, /one empty `@` per workspace/);

  // The summary the agent actually reads first must not contradict the step it summarizes.
  const quick = readFileSync(
    join(root, "skills", "finishing-a-development-branch", "reference", "quick-reference.md"),
    "utf8",
  );
  // The summary wraps like the step does, so it is flattened the same way before matching.
  const quickFlat = quick.replace(/\s+/g, " ");
  assert.match(quickFlat, /jj file show -r main@origin/);
  assert.match(quickFlat, /&& bash "\$STAGED" pair/);
  assert.match(quickFlat, /not the sweep operand/);
  assert.match(quickFlat, /unless `pair` has proven them/);
});

run();
