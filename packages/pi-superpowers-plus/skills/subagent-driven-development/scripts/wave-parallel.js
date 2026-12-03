// Wave-parallel implementation as a deterministic SubagentWorkflow (pi >=0.84).
// Invoked by the SDD controller for a wave of DISJOINT-file tasks from the
// beads ready frontier:
//   SubagentWorkflow({ scriptPath: "<skill>/scripts/wave-parallel.js", args: {
//     wave: [{ taskBeadId, workspace, baseSha, gate?, files: [...] }], base,
//     reportDir, gateBeadId, reviewPackage } })
// One item = one task, through pipeline stages [implement, review]. The review
// stage exists only for done/done_with_concerns items (anything else
// short-circuits back to the controller). Every item works in its OWN isolated
// workspace copy: the controller creates one per item with vcs.workspace.new
// before the wave and hands in { workspace, baseSha } (a workflow script has no
// filesystem or tool access — pi-subagents docs/workflows.md, "What workflows
// can't do"). So each item's gate is scoped with `cd '<copy>' && …`: an
// unscoped gate would run the suite in the controller's checkout, where that
// item's commits are not. The review stage builds each task's package from two
// real commit ids — the item's baseSha and the tip the child reads from the
// module — file-scoped, so nothing is derived from the controller's HEAD.
// Read-only on beads; only the return envelope persists (the resume journal
// is session-scoped).

export const meta = {
  name: 'sdd-wave-parallel',
  description: 'Wave-parallel implementation: concurrent disjoint-file implementations gated by declared covering tests, schema-validated per-task reviews',
  phases: [{ title: 'Implement' }, { title: 'Review' }],
}

// Malformed/missing args are a caller bug: fail loud rather than no-op a wave.
function failArgs(message) {
  throw new Error('wave-parallel.js: ' + message)
}
let parsedArgs = args
if (typeof args === 'string') {
  try {
    parsedArgs = JSON.parse(args)
  } catch (e) {
    failArgs('args was a JSON string but did not parse: ' + e.message)
  }
}
if (parsedArgs === null || typeof parsedArgs !== 'object' || Array.isArray(parsedArgs)) {
  failArgs('args must be an object; got ' + (parsedArgs === null ? 'null' : Array.isArray(parsedArgs) ? 'array' : typeof parsedArgs))
}
const ARGS = parsedArgs
const REQUIRED_ARGS = ['base', 'reportDir', 'gateBeadId', 'reviewPackage']
const missingArgs = REQUIRED_ARGS.filter((f) => typeof ARGS[f] !== 'string' || ARGS[f].trim() === '')
if (missingArgs.length > 0) failArgs('missing required args: ' + missingArgs.join(', '))
if (!Array.isArray(ARGS.wave) || ARGS.wave.length === 0) {
  failArgs('args.wave must be a non-empty array')
}
const WAVE = ARGS.wave

// Beads guardrail: workflow children are read-only on beads. implementer-prompt.md:48 carries the
// identical IMPL text, and skills-contract.test.mjs pins every copy byte-for-byte against CORE +
// its audience tail. Keep each rendered string on ONE line.
const BEADS_GUARDRAIL_IMPL =
  "**Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator, who closes this task's bead only after the review passes. Report DONE; the controller handles the bead.**"
const BEADS_GUARDRAIL_REVIEW =
  "**Do NOT create, update, or close any beads issues (beads_* tools / bd commands) — task tracking belongs to the orchestrator. Your beads access is READ-ONLY — reading the task/gate bead is fine; never write. Report your verdict; the controller records it.**"

const IMPLEMENT_RESULT_SCHEMA = {
  type: 'object',
  properties: {
    status: { enum: ['done', 'done_with_concerns', 'needs_context', 'blocked'] },
    commits: { type: 'string' },
    head: { type: 'string' },
    ref: { type: 'string' },
    testSummary: { type: 'string' },
    coveringTestCommand: { type: 'string' },
    concerns: { type: 'string' },
    reportFile: { type: 'string' },
  },
  required: ['status', 'reportFile'],
}

const REVIEW_SCHEMA = {
  type: 'object',
  properties: {
    specCompliant: { type: 'boolean' },
    cannotVerify: { type: 'array', items: { type: 'string' } },
    issues: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          severity: { enum: ['critical', 'important', 'minor'] },
          file: { type: 'string' },
          line: { type: 'integer' },
          description: { type: 'string' },
        },
        required: ['severity', 'file', 'description'],
      },
    },
    assessment: { type: 'string' },
  },
  required: ['specCompliant', 'issues', 'assessment'],
}

// A gate runs wherever the framework stands — the controller's checkout — so
// every gate carries the cd into the item's own copy. Single-quoted because a
// workspace path is controller-supplied and may hold spaces; badItemShape
// rejects a quote, so the quoting cannot be broken by the value.
const scopedCommand = (item, command) => "cd '" + item.workspace + "' && " + command

const implementPrompt = (item) => [
  'You are implementing Task N. The covering-test command below is your hard exit criterion — do not report done until it passes (a non-zero exit fails you).',
  '',
  'Task bead (the exact task text), from a codemode script: return await tools.beads_show({ id: "' + item.taskBeadId + '", full: true }). The beads_* tools have code-mode exposure, so they are not in your declared tool list — reach them through `codemode`.',
  'Report file (write your full report there; return the path): ' + (ARGS.reportDir ?? '.') + '/' + item.taskBeadId + '-report.md',
  'Global Constraints (attention lens), from a codemode script: return await tools.beads_show({ id: "' + ARGS.gateBeadId + '", full: true }).',
  BEADS_GUARDRAIL_IMPL,
  '',
  'Your workspace is ' + item.workspace + ' — an isolated copy of the repository for this task alone, created from ' + item.baseSha + ' before you started. Your shell opens in the controller\'s checkout, so cd into your workspace first and run every command there; keep every change inside it, and never touch another item\'s workspace (every item in this wave has its own copy, so a stray write lands in someone else\'s task).',
  'Commit your work through the vcs tool when it is done — from a codemode script: const { commit } = await tools.vcs({ verb: "commit", where: "' + item.workspace + '", message: "feat(<scope>): <what> (' + item.taskBeadId + ')", bookmark: "sdd-' + item.taskBeadId + '" }). The message names the bead, commit.id is the head your report returns, and commit.ref is the name that keeps this work reachable after your copy is torn down — it is what the controller folds, so a commit without it is a commit nobody can find. Never merge, rebase, or push.',
  ...(item.gate
    ? ['Covering-test command (must pass before you report done):', '', '  ' + scopedCommand(item, item.gate)]
    : ['There is no declared gate; report the covering tests you ran with their output.']),
  '',
  'Return the IMPLEMENT_RESULT schema object: status (done | done_with_concerns | needs_context | blocked), commits, head (the commit id the vcs tool reported for the commit you made), ref (the commit.ref it returned — the name that keeps the work reachable), testSummary, coveringTestCommand, concerns, reportFile.',
].join('\n')

const reviewPrompt = (item) => [
  "You are reviewing one task's wave implementation: spec compliance, then code quality. This is a task-scoped gate, not a merge review.",
  '',
  'Task bead (the exact task text), from a codemode script: return await tools.beads_show({ id: "' + item.taskBeadId + '", full: true }). The beads_* tools have code-mode exposure, so they are not in your declared tool list — reach them through `codemode`.',
  'Global Constraints (attention lens), from a codemode script: return await tools.beads_show({ id: "' + ARGS.gateBeadId + '", full: true }).',
  BEADS_GUARDRAIL_REVIEW,
  '',
  "This task's workspace is " + item.workspace + ' — the isolated copy its implementer worked in, created from ' + item.baseSha + '. It holds this task\'s commits and no other item\'s work.',
  '',
  'Build the scoped review package yourself, from two real commit ids — never the literal HEAD. Resolve the tip first, in a codemode script: const { head } = await tools.vcs({ verb: "head", where: "' + item.workspace + '" }). Then run, with <head.id> replaced by the id that returned:',
  // Every operand is single-quoted so spaces cannot split args; the shape guard
  // (badItemShape below) already rejected any file or workspace containing a
  // quote, so single-quoting is safe by construction. Both range ends are ids:
  // the base the copy was created from and the tip the module just reported, so
  // the package needs no shell substitution and cannot resolve in the wrong tree.
  '  ' + "'" + ARGS.reviewPackage + "' '" + item.taskBeadId + "' '" + item.baseSha + "' <head.id> -- " + (item.files ?? []).map((f) => "'" + f + "'").join(' '),
  "Both ids are commits in the repository you stand in (the copy shares it), so the package script's plain read resolves them. If it reports '0 commit(s)', the implementer committed nothing: say so in your assessment and set specCompliant to false — never verdict an empty diff.",
  "Read the printed diff file once — it is scoped to this task's files. It can still be large: check its line count first, and when it exceeds 600 lines read the stat summary before the diff and then take the diff in 400-line slices (read with offset/limit), never re-reading a slice you already have. Do not re-run any VCS command beyond building the package. Your review is READ-ONLY: do not mutate the working tree, the index, HEAD, or branch state.",
  '',
  "Read the implementer's report: " + (ARGS.reportDir ?? '.') + '/' + item.taskBeadId + '-report.md',
  '',
  'Verdict spec compliance (missing/extra/misunderstood). Judge code quality (separation of concerns, error handling, DRY, edge cases, tests). Cite file:line for every issue. Requirements you cannot verify from the scoped diff: list under cannotVerify.',
  '',
  'Severity calibration: Critical = must fix; Important = cannot be trusted until fixed; Minor = polish.',
  '',
  'Return the REVIEW schema: specCompliant, cannotVerify, issues [{severity, file, line?, description}], assessment.',
].join('\n')

phase('Implement')

// Fail-closed item shape guard, checked before ANY dispatch: a malformed wave
// item is the CONTROLLER's bug, so it must fail loudly as invalid-args, never
// reach a child and never pass through unreviewed. Files must be non-empty
// strings without single quotes — the review command single-quotes each path,
// so a quote would break the child's bash invocation.
const badItemShape = (item) => {
  // A null / primitive / array wave entry must fail loudly as invalid-args too,
  // never throw while probing item.taskBeadId below.
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { status: 'invalid-args', skipped: true, reason: 'bad item shape: item must be an object', reportFile: (ARGS.reportDir ?? '.') + '/unknown-report.md' }
  }
  if (typeof item.taskBeadId !== 'string' || item.taskBeadId.length === 0) return 'taskBeadId must be a non-empty string'
  // The copy is the controller's to create, but the item must name it: an
  // implementer dispatched without one would work and commit in the
  // controller's checkout, which is the shared-branch behaviour this replaced.
  if (typeof item.workspace !== 'string' || item.workspace.length === 0) {
    return 'workspace must be a non-empty string (the item\'s isolated copy, created with vcs.workspace.new before the wave)'
  }
  if (item.workspace.includes("'")) return 'workspace must not contain a single quote'
  if (typeof item.baseSha !== 'string' || item.baseSha.length === 0) {
    return 'baseSha must be a non-empty string (the commit the item\'s copy was created from)'
  }
  if (item.baseSha.includes("'")) return 'baseSha must not contain a single quote'
  if (!Array.isArray(item.files) || item.files.length === 0) return 'files must be a non-empty array'
  for (const f of item.files) {
    if (typeof f !== 'string' || f.length === 0) return 'every file must be a non-empty string'
    if (f.includes("'")) return 'file paths must not contain single quotes'
  }
  return null
}

async function implementStage(item) {
  const bad = badItemShape(item)
  if (bad !== null) {
    // No agent, no review, no pass-through: the malformed item is the wave's
    // input bug and the controller must see it (and fix the wave), loudly.
    // badItemShape returns the full invalid-args entry for a null / primitive /
    // array item (which this function's own probes could not safely touch) and
    // a reason string otherwise — wrap the string, pass the entry through.
    return typeof bad === 'string'
      ? {
          status: 'invalid-args',
          skipped: true,
          reason: 'bad item shape: ' + bad,
          reportFile: (ARGS.reportDir ?? '.') + '/' + (typeof item.taskBeadId === 'string' ? item.taskBeadId : 'unknown') + '-report.md',
        }
      : bad
  }
  // An implementer legitimately runs a long test suite, and the watchdog judges
  // inactivity, not duration: a slow `npm test` and a hung one look identical to
  // the parent. The high explicit window keeps a long gate alive while still
  // catching a truly hung child eventually (R1, design §3).
  // agent() runs the gate after the child settles, from the controller's cwd —
  // so the command must carry its own cd, or it tests a tree the task never
  // touched. This is the only gate the framework sees; the prompt shows the same
  // string, so the child and the watchdog run one command.
  const gate = item.gate ? scopedCommand(item, item.gate) : undefined
  const result = await agent(implementPrompt(item), {
    label: 'implement:' + item.taskBeadId,
    phase: 'Implement',
    agentType: 'implementer',
    schema: IMPLEMENT_RESULT_SCHEMA,
    stallTimeout: 3600,
    ...(gate === undefined ? {} : { gate }),
  })
  if (result === null) {
    // Gate non-zero / child crash: the child was failed after writing its
    // report. The controller routes this to the fix loop with the declared
    // gate (or the prose path); nothing is silently dropped.
    return { status: item.gate ? 'gate-failed' : 'failed', reportFile: (ARGS.reportDir ?? '.') + '/' + item.taskBeadId + '-report.md' }
  }
  return result
}

async function reviewStage(prev, item) {
  if (prev.status !== 'done' && prev.status !== 'done_with_concerns') {
    return { ...prev, skipped: true, reason: prev.reason ?? prev.status }
  }
  phase('Review')
  // Same window as the implement stage: this reviewer's long step is one large
  // tool call (reading a full diff), which the watchdog cannot tell from a hang.
  const spec = await agent(reviewPrompt(item), {
    label: 'review:' + item.taskBeadId,
    phase: 'Review',
    agentType: 'task-reviewer',
    schema: REVIEW_SCHEMA,
    stallTimeout: 3600,
  })
  if (spec === null) {
    return { ...prev, status: 'review-failed', skipped: true, reason: 'reviewer returned null' }
  }
  return { ...prev, spec }
}

const results = await pipeline(WAVE, implementStage, reviewStage)

// One entry per wave item; a dropped item (stage threw) degrades to failed.
// The copy and its base are reported per item, from the wave's own input, so
// the controller never has to guess where a task's work lives. `head` arrives
// from the implementer's report (a module read of its own copy) when it
// committed — that is the tip wave N+1 bases on, never the controller's HEAD.
const wave = results.map((r, i) => ({
  taskBeadId: WAVE[i]?.taskBeadId ?? 'unknown',
  workspace: WAVE[i]?.workspace,
  baseSha: WAVE[i]?.baseSha,
  ...(r ?? { status: 'failed', skipped: true, reason: 'pipeline item dropped' }),
}))

const degraded = wave.some((w) => w.status !== 'done' && w.status !== 'done_with_concerns')
  ? wave.filter((w) => w.status !== 'done' && w.status !== 'done_with_concerns').map((w) => w.taskBeadId + ':' + w.status).join(', ')
  : null

// `base` is echoed, not re-read: it is the wave the controller recorded in the
// ledger, and each row's `baseSha` says which commit its copy was created from.
return { wave, base: ARGS.base, degraded }
