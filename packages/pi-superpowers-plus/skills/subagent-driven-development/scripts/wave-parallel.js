// Wave-parallel implementation as a deterministic SubagentWorkflow (pi >=0.84).
// Invoked by the SDD controller for a wave of DISJOINT-file tasks from the
// beads ready frontier:
//   SubagentWorkflow({ scriptPath: "<skill>/scripts/wave-parallel.js", args: {
//     wave: [{ taskBeadId, workspace, gate?, files: [...] }], base, reportDir,
//     gateBeadId, reviewPackage } })
// One item = one task, through pipeline stages [implement, review]. The review
// stage exists only for done/done_with_concerns items (anything else
// short-circuits back to the controller). Each implementer works in its OWN jj
// workspace — the controller creates one per wave item, records the wave's base
// change id and integrates the change afterwards — so this script's job is the
// prompt, not the choreography: jj cannot be run from a workflow script (the
// sandbox has no child_process). Each item's `workspace` is that workspace's
// path and `base` is a jj change id. The review stage builds each task's
// package file-scoped, on a change-id range, so interleaved work cannot
// contaminate the review.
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

// A workflow child's `gate` command runs in the CONTROLLER's cwd (the child's own cwd applies
// only to an isolated spawn, which this script never uses), so a bare gate would verify the
// trunk instead of the tree the implementer edited. Prefix every gate with the item's workspace —
// and print that same wrapped command, so the prompt and the host run one string.
const itemGate = (item) => "cd '" + item.workspace + "' && " + item.gate

const implementPrompt = (item) => [
  'You are implementing Task N. The covering-test command below is your hard exit criterion — do not report done until it passes (a non-zero exit fails you).',
  '',
  'Task bead (the exact task text), from a codemode script: return await tools.beads_show({ id: "' + item.taskBeadId + '", full: true }). The beads_* tools have code-mode exposure, so they are not in your declared tool list — reach them through `codemode`.',
  'Report file (write your full report there; return the path): ' + (ARGS.reportDir ?? '.') + '/' + item.taskBeadId + '-report.md',
  'Global Constraints (attention lens), from a codemode script: return await tools.beads_show({ id: "' + ARGS.gateBeadId + '", full: true }).',
  BEADS_GUARDRAIL_IMPL,
  '',
  'You own this workspace: ' + item.workspace,
  "Your shell starts in the controller's cwd: cd into that workspace before you start, and change only your own files there — jj snapshots the WHOLE workspace when you commit, so anything left in your tree lands in your change.",
  'Your base change id is ' + ARGS.base + ' — a jj change id (lowercase letters), never a commit sha. Read your own work against it: jj diff --from ' + ARGS.base + ' --to @',
  'When the covering tests pass, commit once: jj commit -m "<the task>" — then report the change id it leaves behind (jj log -r @- --no-graph -T \'change_id.short()\') in `commits`. Uncommitted work stays in @ and is outside every review range, so a task that never commits reviews as empty: never report done with uncommitted work.',
  'Never rebase, merge, or push: the controller integrates your change and forgets this workspace afterwards.',
  ...(item.gate
    ? ['Covering-test command (must pass before you report done):', '', '  ' + itemGate(item)]
    : ['There is no declared gate; report the covering tests you ran with their output.']),
  '',
  'Return the IMPLEMENT_RESULT schema object: status (done | done_with_concerns | needs_context | blocked), commits, testSummary, coveringTestCommand, concerns, reportFile.',
].join('\n')

const reviewPrompt = (item) => [
  "You are reviewing one task's wave implementation: spec compliance, then code quality. This is a task-scoped gate, not a merge review.",
  '',
  'Task bead (the exact task text), from a codemode script: return await tools.beads_show({ id: "' + item.taskBeadId + '", full: true }). The beads_* tools have code-mode exposure, so they are not in your declared tool list — reach them through `codemode`.',
  'Global Constraints (attention lens), from a codemode script: return await tools.beads_show({ id: "' + ARGS.gateBeadId + '", full: true }).',
  BEADS_GUARDRAIL_REVIEW,
  '',
  'Build the scoped review package yourself — the range ends at @-, the last committed change in the item workspace:',
  // Every operand is single-quoted so a path containing a space cannot split the
  // command, and the shape guard (badItemShape below) already rejected a quote in
  // any of them, so single-quoting is safe by construction. The command cds into
  // the item's workspace first: your shell starts in the controller's cwd, and
  // `@-` and the declared paths are resolved there, where the implementer's change
  // lives. Uncommitted work stays in `@`, outside the range, by design.
  '  ' + "cd '" + item.workspace + "' && '" + ARGS.reviewPackage + "' '" + item.taskBeadId + "' '" + ARGS.base + "' '@-' -- " + (item.files ?? []).map((f) => "'" + f + "'").join(' '),
  'BASE (' + ARGS.base + ') and @- are jj change ids (lowercase letters, never a commit sha): BASE is the change id this task started from, @- the change the implementer committed in that workspace.',
  'If it reports `0 commit(s)`, the implementer never committed — report specCompliant: false with that as the issue and stop: an empty range is not a clean diff.',
  "Read the printed diff file once — it is scoped to this task's files. It can still be large: check its line count first, and when it exceeds 600 lines read the stat summary before the diff and then take the diff in 400-line slices (read with offset/limit), never re-reading a slice you already have. Do not re-run jj commands beyond building the package. Your review is READ-ONLY: do not mutate the working copy, @, or any bookmark.",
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
// strings without single quotes — the review command single-quotes each path and
// the workspace path, so a quote would break the child's bash invocation.
const badItemShape = (item) => {
  // A null / primitive / array wave entry must fail loudly as invalid-args too,
  // never throw while probing item.taskBeadId below.
  if (item === null || typeof item !== 'object' || Array.isArray(item)) {
    return { status: 'invalid-args', skipped: true, reason: 'bad item shape: item must be an object', reportFile: (ARGS.reportDir ?? '.') + '/unknown-report.md' }
  }
  if (typeof item.taskBeadId !== 'string' || item.taskBeadId.length === 0) return 'taskBeadId must be a non-empty string'
  // The controller creates one jj workspace per wave item (§3.1). An item that
  // does not name its workspace would send an implementer into a shared working
  // copy, where one snapshot swallows a sibling's edits — fail closed instead.
  if (typeof item.workspace !== 'string' || item.workspace.length === 0) {
    return 'workspace must be a non-empty string (the controller creates one jj workspace per wave item)'
  }
  if (item.workspace.includes("'")) return 'workspace paths must not contain single quotes'
  // The gate and the review command prefix the workspace into a shell command, so
  // a relative path would cd relative to the controller's cwd while reading like
  // a path — require the absolute form the controller records.
  if (!item.workspace.startsWith('/')) return 'workspace must be an absolute path (the gate and the review command cd into it)'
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
  const result = await agent(implementPrompt(item), {
    label: 'implement:' + item.taskBeadId,
    phase: 'Implement',
    agentType: 'implementer',
    schema: IMPLEMENT_RESULT_SCHEMA,
    stallTimeout: 3600,
    ...(item.gate ? { gate: itemGate(item) } : {}),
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
const wave = results.map((r, i) => ({
  taskBeadId: WAVE[i]?.taskBeadId ?? 'unknown',
  ...(r ?? { status: 'failed', skipped: true, reason: 'pipeline item dropped' }),
}))

const degraded = wave.some((w) => w.status !== 'done' && w.status !== 'done_with_concerns')
  ? wave.filter((w) => w.status !== 'done' && w.status !== 'done_with_concerns').map((w) => w.taskBeadId + ':' + w.status).join(', ')
  : null

return { wave, degraded }
