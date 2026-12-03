// pi-beads-lean test suite — lightweight node:assert, no framework.
//
// Seam: the extension's internal `bd()` runner invokes the real `bd` binary via
// `execFile` (pexec), resolved from PATH at call time. This suite therefore
// shadows `bd` with a tiny fixture script on a prepended PATH entry: the fixture
// logs the exact argv of every invocation (so we can assert the argv each tool
// builds) and returns canned topology answers (so `resolveTopology` settles into
// either single-repo or umbrella mode). The extension's real `execute` and
// `afterWrite` code runs unmodified — this is a subprocess-boundary test double,
// not a rewrite of the logic under test, so the argv construction and the
// `beads:changed` emit are verified exactly as they happen in production.
//
// The fixture answers are mode-dependent (read from FAKE_BD_MODE) so one suite
// drives both single-repo and umbrella topology.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, realpathSync, existsSync, rmSync } from "node:fs";
import { dirname, join, delimiter } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { CONC_GUARD_SH, LOCK_GUARD_SH, concEnv } from "./helpers/fake-bd.mjs";

// ---------------------------------------------------------------------------
// fixture topology: a temp tree with a single "repo" and an "umbrella" that
// hydrates a "backend" sub-repo. All paths are real (os.tmpdir) so the child
// process cwd and our expectations agree on macOS (/tmp -> /private/tmp).
// ---------------------------------------------------------------------------
// realpathSync: macOS canonicalises /var -> /private/var after chdir, which
// would otherwise desync the fixture's baked-in patterns from `pwd`.
const root = realpathSync(mkdtempSync(join(tmpdir(), "pi-beads-test-")));
const binDir = join(root, "bin");
const repoDir = join(root, "repo"); // the single-repo DB root
const workspace = join(root, "ws"); // session cwd INSIDE the umbrella workspace
const projDir = join(workspace, "proj");
const umbrella = join(root, "umbrella"); // hydrates: aggregates repo + backend
const backendDir = join(umbrella, "sub", "backend");
const envRootDir = join(root, "env-root"); // PI_BEADS_ROOT target (unrelated to cwd)
const outsideDir = join(root, "outside");  // session cwd, NOT under envRootDir
for (const d of [binDir, repoDir, workspace, projDir, umbrella, backendDir, envRootDir, outsideDir])
  mkdirSync(d, { recursive: true });
const logFile = join(root, "bd.log");

// the package root, for structural guards that read the source as text (the
// `tool-surface.test.mjs` precedent).
const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, "..");

function shellQuote(s) {
  return `'${String(s).replaceAll("'", "'\\''")}'`;
}

const stub = `#!/bin/sh
# fixture bd: shadows the real binary for the test process only. Logs the full
# argv of every invocation to $FAKE_BD_LOG and answers topology probes from
# the FAKE_BD_MODE env var. Everything else is a no-op that "succeeds".
CWD="$(pwd)"
MODE="\${FAKE_BD_MODE:-single}"
{
  printf 'INV cwd=%s mode=%s\\n' "$CWD" "$MODE"
  for a in "$@"; do printf 'ARG %s\\n' "$a"; done
} >> "$FAKE_BD_LOG"
${CONC_GUARD_SH}
${LOCK_GUARD_SH}
lock_guard
case "$1" in
  where)
    if [ "$MODE" = "single-mol-only" ] || [ "$MODE" = "multi-mol-dashed" ] || [ "$MODE" = "single-mol-dashless" ]; then
      echo "no beads root: $CWD" >&2; exit 1
    fi
    if [ "$MODE" = "umbrella-collision" ]; then
      case "$CWD" in
        ${shellQuote(workspace)}*|${shellQuote(umbrella)}|${shellQuote(backendDir)}*)
          printf '  %s\\n  prefix: pi-packages\\n' ${shellQuote(join(umbrella, ".beads"))}; exit 0 ;;
        *) echo "no beads root: $CWD" >&2; exit 1 ;;
      esac
    fi
    if [ "$MODE" = "umbrella-dashed" ]; then
      case "$CWD" in
        ${shellQuote(workspace)}*|${shellQuote(umbrella)})
          printf '  %s\\n  prefix: pi-packages\\n' ${shellQuote(join(umbrella, ".beads"))}; exit 0 ;;
        *) echo "no beads root: $CWD" >&2; exit 1 ;;
      esac
    fi
    if [ "$MODE" = "umbrella" ]; then
      case "$CWD" in
        ${shellQuote(workspace)}*|${shellQuote(umbrella)})
          printf '  %s\\n' ${shellQuote(join(umbrella, ".beads"))}; echo "  prefix: umb"; exit 0 ;;
        *) echo "no beads root: $CWD" >&2; exit 1 ;;
      esac
    fi
    if [ "$MODE" = "single-dashed" ]; then
      case "$CWD" in
        ${shellQuote(repoDir)}*|${shellQuote(workspace)}*)
          printf '  %s\\n  prefix: pi-packages\\n' ${shellQuote(join(repoDir, ".beads"))}; exit 0 ;;
        *) echo "no beads root: $CWD" >&2; exit 1 ;;
      esac
    fi
    if [ "$MODE" = "env-root" ]; then
      case "$CWD" in
        ${shellQuote(envRootDir)}*)
          printf '  %s\\n  prefix: envr\\n' ${shellQuote(join(envRootDir, ".beads"))}; exit 0 ;;
        *) echo "no beads root: $CWD" >&2; exit 1 ;;
      esac
    fi
    case "$CWD" in
      ${shellQuote(repoDir)}*|${shellQuote(workspace)}*)
        printf '  %s\\n' ${shellQuote(join(repoDir, ".beads"))}; exit 0 ;;
      *) echo "no beads root: $CWD" >&2; exit 1 ;;
    esac
    ;;
  repo)
    if [ "$2" = "list" ]; then
      case "$MODE" in
        umbrella|umbrella-dashed|umbrella-collision)
          printf '  - %s\\n' ${shellQuote(backendDir)} ;;
      esac
    fi
    exit 0
    ;;
  info)
    if [ "$MODE" = "none" ]; then
      echo "Error: no beads database found" >&2
      exit 1
    fi
    if [ "$MODE" = "transient" ]; then
      if [ ! -f "$FAKE_BD_TRANSIENT_MARKER" ]; then
        : > "$FAKE_BD_TRANSIENT_MARKER"
        echo "Error: no beads database found" >&2
        exit 1
      fi
    fi
    if [ "$MODE" = "env-root" ]; then
      case "$CWD" in
        ${shellQuote(envRootDir)}*) echo "bd 1.2.2 (fixture)"; exit 0 ;;
        *) echo "Error: no beads database found" >&2; exit 1 ;;
      esac
    fi
    if [ "$MODE" = "cwd-only" ]; then
      case "$CWD" in
        ${shellQuote(repoDir)}*|${shellQuote(workspace)}*) echo "bd 1.2.2 (fixture)"; exit 0 ;;
        *) echo "Error: no beads database found" >&2; exit 1 ;;
      esac
    fi
    echo "bd 1.2.2 (fixture)"; exit 0 ;;
  prime)
    # The real prime answers from the workspace its cwd resolves to, so a session
    # outside every workspace has no prime of its own. This is the shape the
    # umbrella fallback exists for.
    if [ "$MODE" = "env-root" ]; then
      case "$CWD" in
        ${shellQuote(envRootDir)}*) echo "[bd prime] fixture prime at $CWD"; exit 0 ;;
        *) echo "Error: no beads workspace here: $CWD" >&2; exit 1 ;;
      esac
    fi
    echo "[bd prime] fixture prime at $CWD"
    exit 0
    ;;
  ready)
    if [ "$2" = "--mol" ]; then
      MOLP="proj"; [ "$MODE" = "umbrella" ] && MOLP="umb"
      if [ "\${FAKE_BD_READY_MOL_ARRAY:-0}" = "1" ]; then
        # defensive-symmetry shape: real bd returns an OBJECT here, but fmtMolReady tolerates an array
        printf '[{"molecule_id":"%s-m0","molecule_title":"Demo Mol","ready_steps":1,"total_steps":4,"steps":[{"issue":{"id":"%s-t1","priority":1,"status":"open","title":"Task one"}}]}]\n' "$MOLP" "$MOLP"
        exit 0
      fi
      case "$3" in
        *empty*)
          printf '{"molecule_id":"%s-m0","molecule_title":"Empty Mol","ready_steps":0,"total_steps":3,"steps":null}\n' "$MOLP" ;;
        *)
          printf '{"molecule_id":"%s-m0","molecule_title":"Demo Mol","ready_steps":2,"total_steps":4,"steps":[{"parallel_info":{"is_ready":true,"step_id":"%s-t1"},"issue":{"id":"%s-t1","priority":1,"status":"open","title":"Task one","is_template":true}},{"parallel_info":{"is_ready":true,"step_id":"%s-t2"},"issue":{"id":"%s-t2","priority":2,"status":"open","title":"Task two","is_template":true}}]}\n' "$MOLP" "$MOLP" "$MOLP" "$MOLP" "$MOLP" ;;
      esac
      exit 0
    fi
    if [ "\${FAKE_BD_READY_BODY:-0}" = "1" ]; then
      # a real bd row carries the whole body; a listing must return an index instead
      printf '%s\n' '[{"id":"proj-body1","title":"First","status":"open","priority":1,"description":"FULL BODY ONE"},{"id":"proj-body2","title":"Second","status":"open","priority":2,"description":"FULL BODY TWO"}]'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_FAIL:-0}" = "1" ]; then echo "boom" >&2; exit 1; fi
    if [ "\${FAKE_BD_READY_EMPTY:-0}" = "1" ]; then
      printf '%s\n' '[{"id":"superpowers-workflow.explore","priority":2,"status":"open","title":"Explore project context: {{topic}}","is_template":true}]'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_INTERLEAVED:-0}" = "1" ]; then
      printf '%s\n' '[{"id":"proj-1a2","priority":1,"status":"open","title":"Repo work"},{"id":"superpowers-workflow.explore","priority":2,"status":"open","title":"Explore project context: {{topic}}","is_template":true}]'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_FALSE:-0}" = "1" ]; then
      printf '%s\n' '[{"id":"proj-1a2","priority":1,"status":"open","title":"Repo work","is_template":false}]'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_WRAPPED:-0}" = "1" ]; then
      printf '%s\n' '{"issues":[{"id":"superpowers-workflow.explore","priority":2,"status":"open","title":"Explore project context: {{topic}}","is_template":true},{"id":"proj-1a2","priority":1,"status":"open","title":"Repo work"}]}'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_OBJECT:-0}" = "1" ]; then
      printf '%s\n' '{"meta":{"total":0}}'
      exit 0
    fi
    if [ "\${FAKE_BD_READY_OK:-0}" = "1" ]; then
      printf 'ok\n'
      exit 0
    fi
    if [ "$MODE" = "umbrella" ]; then
      printf '%s\n' '[{"id":"superpowers-workflow.explore","priority":2,"status":"open","title":"Explore project context: {{topic}}","is_template":true},{"id":"crmback-1a2","priority":1,"status":"open","title":"Backend work"}]'
    else
      printf '%s\n' '[{"id":"superpowers-workflow.explore","priority":2,"status":"open","title":"Explore project context: {{topic}}","is_template":true},{"id":"proj-1a2","priority":1,"status":"open","title":"Repo work"}]'
    fi
    exit 0
    ;;
  mol)
    if [ "$2" = "pour" ]; then
      DRYRUN=0
      for a in "$@"; do [ "$a" = "--dry-run" ] && DRYRUN=1; done
      if [ "$DRYRUN" = "1" ]; then
        printf -- "- superpowers-workflow (from superpowers-workflow)\n"
        printf -- "- Explore project context: FIXEDTOPIC (from superpowers-workflow.explore)\n"
        printf -- "- Ask clarifying questions (from superpowers-workflow.clarify)\n"
        printf -- "- Propose approaches (from superpowers-workflow.approaches)\n"
        printf -- "- Present design sections (from superpowers-workflow.design)\n"
        printf -- "- User approves design (from superpowers-workflow.design-approved)\n"
        printf -- "- Gate: human (from superpowers-workflow.gate-design-approved)\n"
        printf -- "- Write spec to docs/superpowers/specs/ (from superpowers-workflow.write-spec)\n"
        printf -- "- Spec self-review (from superpowers-workflow.spec-review)\n"
        printf -- "- User reviews written spec (from superpowers-workflow.spec-approved)\n"
        printf -- "- Gate: human (from superpowers-workflow.gate-spec-approved)\n"
        printf -- "- Implement FIXEDTOPIC (from superpowers-workflow.implement)\n"
        printf -- "- Verify (from superpowers-workflow.verify)\n"
        printf -- "- Smoke test / manual QA sign-off (from superpowers-workflow.smoke-test-approved)\n"
        printf -- "- Gate: human (from superpowers-workflow.gate-smoke-test-approved)\n"
        printf -- "- Finish development branch (from superpowers-workflow.finish)\n"
        if [ "$3" = "broken" ]; then
          printf -- "- Ghost step (from superpowers-workflow.ghost)\n"
        fi
      else
        case "$3" in
          f)   printf 'ok\n' ;;
          dup) printf '✓ Poured mol: created 16 issues\n  Root issue: proj-dup\n  Phase: liquid (persistent in .beads/)\n' ;;
          *)   printf '✓ Poured mol: created 16 issues\n  Root issue: proj-m1\n  Phase: liquid (persistent in .beads/)\n' ;;
        esac
      fi
      exit 0
    fi
    if [ "$2" = "show" ]; then
      case "$3" in
        *dup*)
          printf '%s\n' '{"issues":[{"id":"proj-xpl","title":"Explore project context: FIXEDTOPIC","issue_type":"task"},{"id":"proj-c1","title":"Ask clarifying questions","issue_type":"task"},{"id":"proj-c2","title":"Ask clarifying questions","issue_type":"task"},{"id":"proj-app","title":"Propose approaches","issue_type":"task"},{"id":"proj-des","title":"Present design sections","issue_type":"task"},{"id":"proj-apr","title":"User approves design","issue_type":"task"},{"id":"proj-g1","title":"Gate: human","issue_type":"gate"},{"id":"proj-wsp","title":"Write spec to docs/superpowers/specs/","issue_type":"task"},{"id":"proj-srv","title":"Spec self-review","issue_type":"task"},{"id":"proj-sap","title":"User reviews written spec","issue_type":"task"},{"id":"proj-g2","title":"Gate: human","issue_type":"gate"},{"id":"proj-imp","title":"Implement FIXEDTOPIC","issue_type":"task"},{"id":"proj-ver","title":"Verify","issue_type":"task"},{"id":"proj-smt","title":"Smoke test / manual QA sign-off","issue_type":"task"},{"id":"proj-g3","title":"Gate: human","issue_type":"gate"},{"id":"proj-fin","title":"Finish development branch","issue_type":"task"}],"dependencies":[{"depends_on_id":"proj-g1","issue_id":"proj-apr","type":"blocks"},{"depends_on_id":"proj-g2","issue_id":"proj-sap","type":"blocks"},{"depends_on_id":"proj-g3","issue_id":"proj-smt","type":"blocks"}]}'
          exit 0 ;;
        *closed-parent*)
          printf '%s\n' '[{"id":"proj-closed-parent","status":"closed"}]'
          exit 0 ;;
        *bad-parent*)
          printf '%s\n' '[{"id":"'"$3"'","status":"open"}]'
          exit 0 ;;
      esac
      printf '%s\n' '{"issues":[{"id":"proj-xpl","title":"Explore project context: FIXEDTOPIC","issue_type":"task"},{"id":"proj-clr","title":"Ask clarifying questions","issue_type":"task"},{"id":"proj-app","title":"Propose approaches","issue_type":"task"},{"id":"proj-des","title":"Present design sections","issue_type":"task"},{"id":"proj-apr","title":"User approves design","issue_type":"task"},{"id":"proj-g1","title":"Gate: human","issue_type":"gate"},{"id":"proj-wsp","title":"Write spec to docs/superpowers/specs/","issue_type":"task"},{"id":"proj-srv","title":"Spec self-review","issue_type":"task"},{"id":"proj-sap","title":"User reviews written spec","issue_type":"task"},{"id":"proj-g2","title":"Gate: human","issue_type":"gate"},{"id":"proj-imp","title":"Implement FIXEDTOPIC","issue_type":"task"},{"id":"proj-ver","title":"Verify","issue_type":"task"},{"id":"proj-smt","title":"Smoke test / manual QA sign-off","issue_type":"task"},{"id":"proj-g3","title":"Gate: human","issue_type":"gate"},{"id":"proj-fin","title":"Finish development branch","issue_type":"task"}],"dependencies":[{"depends_on_id":"proj-g1","issue_id":"proj-apr","type":"blocks"},{"depends_on_id":"proj-g2","issue_id":"proj-sap","type":"blocks"},{"depends_on_id":"proj-g3","issue_id":"proj-smt","type":"blocks"}]}'
      exit 0
    fi
    if [ "$2" = "current" ]; then
      # the pour guard's resume probe (bd mol current <root> --json) — keyed on the
      # root id so a refusal test can drive each shape bd can answer with.
      case "\${FAKE_BD_MOL_CURRENT:-ok}" in
        fail)    echo "boom" >&2; exit 1 ;;
        garbage) echo "not json"; exit 0 ;;
        empty)   printf '[]\n'; exit 0 ;;
      esac
      case "$3" in
        *cur-step*)
          # a current step WITHOUT labels: the step label must come from the listing row
          printf '%s\n' '[{"molecule_id":"'"$3"'","molecule_title":"superpowers-workflow","current_step":{"id":"proj-m2-imp","title":"Implement T2","status":"in_progress","issue_type":"task"},"next_step":{"id":"proj-m2-ver","title":"Verify","issue_type":"task","labels":["step:verify"]},"steps":[]}]'
          exit 0 ;;
        *next-step*)
          # no current step: the next_step is the resume point, labels and all
          printf '%s\n' '[{"molecule_id":"'"$3"'","molecule_title":"superpowers-workflow","current_step":null,"next_step":{"id":"proj-m2-ver","title":"Verify","status":"open","issue_type":"task","labels":["step:verify"]},"steps":[]}]'
          exit 0 ;;
        *nameless*)
          # a named step with an id but neither a step: label nor a title: only the id
          # may be printed (never a bare " (id)" with a stray leading space).
          printf '%s\n' '[{"molecule_id":"'"$3"'","molecule_title":"x","current_step":{"id":"proj-m3-x","status":"in_progress"},"next_step":null,"steps":[]}]'
          exit 0 ;;
      esac
      # real bd returns a top-level ARRAY (len=1) for mol current
      printf '%s\n' '[{"molecule_id":"proj-m0","molecule_title":"Demo Mol","ready_steps":2,"total_steps":4,"steps":[{"issue":{"id":"proj-t1","priority":1,"status":"open","title":"Task one"}}]}]'
      exit 0
    fi
    echo "ok"; exit 0
    ;;
  list)
    # the pour guard's workspace probe (bd list --type molecule --label ws:<key> --json)
    # answers from FAKE_BD_WS_MOLECULES (default: empty) so the pre-guard pour tests
    # still pour; it must come before the --parent handling below.
    for a in "$@"; do
      case "$a" in
        ws:*)
          if [ "\${FAKE_BD_WS_MOLECULES_FAIL:-0}" = "1" ]; then echo "boom" >&2; exit 1; fi
          printf '%s\\n' "\${FAKE_BD_WS_MOLECULES:-[]}"
          exit 0 ;;
      esac
    done
    if [ "\${FAKE_BD_LIST_BODY:-0}" = "1" ]; then
      printf '%s\n' '[{"id":"proj-body1","title":"First","status":"open","priority":1,"description":"FULL BODY ONE"},{"id":"proj-body2","title":"Second","status":"open","priority":2,"description":"FULL BODY TWO"}]'
      exit 0
    fi
    P=""
    INC=""
    prev=""
    for a in "$@"; do
      [ "$prev" = "--parent" ] && P="$a"
      [ "$a" = "--include-gates" ] && INC="1"
      prev="$a"
    done
    if [ -n "$P" ]; then
      case "$P" in
        *garbage*) printf 'not json\n' ;;
        *statuses*)
          # every raw bd status the refusal must print verbatim (Finding: no
          # collapse into open/closed)
          printf '{"issues":[{"id":"proj-s1","title":"Explore","status":"closed","labels":["step:explore"]},{"id":"proj-s2","title":"Implement","status":"in_progress","labels":["step:implement"]},{"id":"proj-s3","title":"Verify","status":"blocked","labels":["step:verify"]},{"id":"proj-s4","title":"Finish","status":"deferred","labels":["step:finish"]}],"meta":{"count":4}}' ;;
        *2*) printf '{"issues":[{"id":"proj-m2-imp","title":"Implement T2","status":"open","priority":2,"labels":["step:implement"]}],"meta":{"count":1}}' ;;
        *)   if [ "$INC" = "1" ]; then
               # gate rows only appear when the caller asked for them (real bd semantics)
               printf '{"issues":[{"id":"proj-m1-gate","title":"Gate: human","status":"open","priority":2,"issue_type":"gate","labels":["step:gate-design-approved"]},{"id":"proj-m1-imp","title":"Implement T1","status":"open","priority":2,"labels":["step:implement"]},{"id":"proj-m1-done","title":"Explore done","status":"closed","priority":2,"labels":["step:implement"]}],"meta":{"count":3}}'
             else
               printf '{"issues":[{"id":"proj-m1-imp","title":"Implement T1","status":"open","priority":2,"labels":["step:implement"]},{"id":"proj-m1-done","title":"Explore done","status":"closed","priority":2,"labels":["step:implement"]}],"meta":{"count":2}}'
             fi ;;
      esac
    elif [ "$MODE" = "umbrella" ] || [ "$MODE" = "umbrella-dashed" ] || [ "$MODE" = "umbrella-collision" ]; then
      if [ "$CWD" = ${shellQuote(backendDir)} ]; then
        # backend's samplePrefixOf call: two MOLECULE ids so the multi-id LCP path
        # is exercised (suffix stripping must yield the bare 'crmback' prefix).
        echo '[{"id": "crmback-mol-1", "title": "m"}, {"id": "crmback-mol-2", "title": "m"}]'
      else
        echo '[{"id": "crmback-1a2", "title": "sample"}]'
      fi
    elif [ "$MODE" = "single-dashed" ]; then
      echo '[{"id": "pi-packages-1zth", "title": "sample"}]'
    elif [ "$MODE" = "single-mol-only" ]; then
      echo '[{"id": "pi-packages-mol-1", "title": "m"}]'
    elif [ "$MODE" = "multi-mol-dashed" ]; then
      echo '[{"id": "pi-packages-mol-1", "title": "m"}, {"id": "pi-packages-mol-2", "title": "m"}]'
    elif [ "$MODE" = "single-mol-dashless" ]; then
      echo '[{"id": "crmback-mol-1", "title": "m"}]'
    else
      echo '[{"id": "proj-1a2", "title": "sample"}]'
    fi
    exit 0
    ;;
  dep)
    # bulk dep wiring: bd dep add --file <jsonl> — echo each edge line so tests
    # can assert the exact dependent->blocker edge set the tool writes.
    if [ "$2" = "add" ] && [ "$3" = "--file" ]; then
      if [ "\${FAKE_BD_DEP_FAIL:-0}" = "1" ]; then echo "boom" >&2; exit 1; fi
      while IFS= read -r line; do printf 'DEPS %s\\n' "$line" >> "$FAKE_BD_LOG"; done < "$4"
      exit 0
    fi
    # canned dependents for beads_gate_resolve tests
    if [ "$3" = "proj-g1" ] && [ "$5" = "up" ]; then
      printf '%s\n' '[{"id":"proj-apr","title":"User approves design","issue_type":"task","status":"open","dependency_type":"blocks"}]'
      exit 0
    fi
    if [ "$3" = "proj-t9" ] && [ "$5" = "down" ]; then
      printf '%s\n' '[{"id":"proj-imp2","title":"Implement 2","issue_type":"task","status":"open","labels":["step:implement"],"dependency_type":"parent-child"}]'
      exit 0
    fi
    if [ "$3" = "proj-imp2" ] && [ "$5" = "up" ]; then
      printf '%s\n' '[{"id":"proj-t9","title":"Task 9","issue_type":"task","status":"open","dependency_type":"parent-child"}]'
      exit 0
    fi
    if [ "$3" = "proj-imp2" ] && [ "$5" = "down" ]; then
      printf '%s\n' '[{"id":"proj-m1","title":"m1","issue_type":"molecule","status":"open","dependency_type":"parent-child"}]'
      exit 0
    fi
    if [ "$3" = "proj-g2" ] && [ "$5" = "up" ]; then
      printf '%s\n' '[{"id":"proj-sap","title":"User reviews written spec","issue_type":"task","status":"open","dependency_type":"blocks"}]'
      exit 0
    fi
    # gate resolve failure path: dep list returns non-JSON (no usable dependents)
    if [ "$3" = "proj-gx" ] && [ "$5" = "up" ]; then
      printf '%s\n' 'not json'
      exit 0
    fi
    # mixed-outcome fixture: one gated step closes, one stays blocked
    if [ "$3" = "proj-gm" ] && [ "$5" = "up" ]; then
      printf '%s\n' '[{"id":"proj-ok-step","title":"Ok step","issue_type":"task","status":"open","dependency_type":"blocks"},{"id":"proj-bad-step","title":"Bad step","issue_type":"task","status":"open","dependency_type":"blocks"}]'
      exit 0
    fi
    printf '%s\n' '[]'
    exit 0
    ;;
  gate)
    if [ "$2" = "create" ]; then
      # fail when the human-gate reason is the sentinel (argv: gate create --blocks <id> --type human --reason <reason> --json)
      if [ "$8" = "Doomed gate" ]; then
        echo "boom" >&2
        exit 1
      fi
      # mirrors real bd gate create --json (a gate issue with an id field);
      # mirrors real bd gate create --json (a gate issue with an id field);
      # beads_create_list parses it to return the human-gate id
      printf '%s\\n' '{"id":"proj-gate-1","issue_type":"gate","status":"open","title":"Gate: human"}'
      exit 0
    fi
    echo "ok"; exit 0
    ;;

  close)
    # one id refused for an open blocker, another failed for an unrelated reason: both
    # lines land on stderr in the same call, so a report that prints only the refusals
    # silently drops the other id's explanation.
    if [ "\${FAKE_BD_CLOSE_BOTH:-0}" = "1" ]; then
      echo "cannot close blocked issue: proj-blocked is blocked by [proj-gate1] (use --force to override)" >&2
      echo "Error: failed to close proj-missing: issue not found" >&2
      exit 1
    fi
    # TWO refusals in one call: a report that prints a single per-id remedy line would
    # satisfy every one-refusal test while sending the second refused id nowhere.
    if [ "\${FAKE_BD_CLOSE_TWO:-0}" = "1" ]; then
      echo "cannot close blocked issue: proj-blocked is blocked by [proj-gate1] (use --force to override)" >&2
      echo "cannot close blocked issue: proj-blocked-two is blocked by [proj-gate1 proj-step0] (use --force to override)" >&2
      exit 1
    fi
    # a refusal whose blocker list bd printed EMPTY: the parsed list must not render the
    # dangling "- X is blocked by : " shape this whole fix exists to delete.
    if [ "\${FAKE_BD_CLOSE_EMPTY:-0}" = "1" ]; then
      echo "cannot close blocked issue: proj-blocked is blocked by [] (use --force to override)" >&2
      exit 1
    fi
    for a in "$@"; do
      if [ "$a" = "proj-blocked" ] && [ "\${FAKE_BD_CLOSE_MIXED:-0}" = "1" ]; then
        # bd closes what it can, prints the successes on stdout, and exits non-zero for the rest
        echo "✓ Closed proj-ok — done"
        echo "cannot close blocked issue: proj-blocked is blocked by [proj-gate1] (use --force to override)" >&2
        echo "Error: 1 of 2 issues failed to close" >&2
        exit 1
      fi
      if [ "$a" = "proj-blocked" ]; then
        echo "cannot close blocked issue: proj-blocked is blocked by [proj-gate1] (use --force to override)" >&2
        exit 1
      fi
      # the live case: a close blocked by a gate AND the previous molecule step
      if [ "$a" = "proj-blocked-two" ]; then
        echo "cannot close blocked issue: proj-blocked-two is blocked by [proj-gate1 proj-step0] (use --force to override)" >&2
        exit 1
      fi
    done
    if [ "$2" = "proj-bad-step" ]; then
      echo "boom" >&2
      exit 1
    fi
    if [ "$2" = "crmback-fail" ]; then
      echo "boom" >&2
      exit 1
    fi
    echo "ok"; exit 0
    ;;
  create)
    conc_guard
    case "$2" in
      "Plan reviewed / ready to execute") printf 'proj-m1-imp.1\\n'; exit 0 ;;
      "Task 1: setup") printf 'proj-m1-imp.2\\n'; exit 0 ;;
      "Task 2: build") printf 'proj-m1-imp.3\\n'; exit 0 ;;
      "Task 3: verify") printf 'proj-m1-imp.4\\n'; exit 0 ;;
      "Doomed task") echo "boom" >&2; exit 1 ;;
      "Doomed gate") echo "boom" >&2; exit 1 ;;
      *) printf 'generic-id\\n'; exit 0 ;;
    esac
    ;;
  show)
    case "$2" in
      *desc-keep*)
        printf '%s\n' '{"id":"proj-desc","status":"open","priority":2,"issue_type":"task","title":"Bodied","description":"FULL BODY"}'
        exit 0 ;;
    esac
    echo "ok"; exit 0
    ;;
  comments)
    if [ "\${FAKE_BD_COMMENTS_ENVELOPE:-0}" = "1" ]; then
      # latent envelope shape (real bd returns a bare array): bd's envelope key is issues
      printf '%s\n' '{"issues":[{"author":"alice","created_at":"2026-09-14T10:00:00Z","text":"first"}]}'
      exit 0
    fi
    printf '%s\n' '[{"author":"alice","created_at":"2026-09-14T10:00:00Z","text":"first"},{"author":"bob","created_at":"2026-09-14T11:00:00Z","text":"second"}]'
    exit 0
    ;;
  promote)
    printf 'Promoted %s\n' "$2"
    exit 0 ;;
  remember) printf 'Remembered %s\n' "$2"; exit 0 ;;
  recall) printf '{"k":"v"}\n'; exit 0 ;;
  memories) printf '{"alpha":"one","beta":"two","schema_version":1}\n'; exit 0 ;;
  forget) printf 'Forgot %s\n' "$2"; exit 0 ;;
  stale) printf '[{"id":"proj-old","status":"in_progress","title":"Old work","priority":2,"description":"STALE BODY"}]\n'; exit 0 ;;
  lint) printf '{"total":1,"issues":1,"results":[{"id":"proj-1a2","title":"x","type":"task","missing":["## Acceptance Criteria"],"warnings":1}]}\n'; exit 0 ;;
  reopen)
    for a in "$@"; do [ "$a" = "crmback-fail" ] && { echo "boom" >&2; exit 1; }; done
    echo "ok"; exit 0 ;;
  update)
    if [ "\${FAKE_BD_UPDATE_FAIL:-0}" = "1" ]; then echo "boom" >&2; exit 1; fi
    if [ "$MODE" = "ws-fail" ]; then
      for a in "$@"; do case "$a" in ws:*) echo "boom" >&2; exit 1 ;; esac; done
    fi
    echo "ok"; exit 0
    ;;
  *) echo "ok"; exit 0 ;;
esac
`;
writeFileSync(join(binDir, "bd"), stub, { mode: 0o755 });
process.env.PATH = `${binDir}${delimiter}${process.env.PATH}`;
process.env.FAKE_BD_LOG = logFile;

const { default: piBeadsLean, getBeadsRuntime, workspaceKey } = await import("../src/index.ts");
/** jj's version string, or nothing when there is no binary: a test that needs it prints SKIP. */
const jj = (() => {
  try {
    return { version: execFileSync("jj", ["--version"], { encoding: "utf8" }).trim() };
  } catch {
    return {};
  }
})();
const { DEP_LINK_TYPES, GATE_TYPES } = await import("../src/index.ts");

// ---------------------------------------------------------------------------
// minimal runner: node:assert + a tiny async harness (mirrors the other
// node:assert suites; this one also runs async tool executes).
// `run()` is invoked at the very end of the file, after registrations.
// ---------------------------------------------------------------------------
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
  if (failures > 0) {
    console.error(`\npi-beads: ${failures} test(s) failed`);
    process.exit(1);
  }
  console.log("\npi-beads: all assertions passed");
}

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------
function makePi() {
  const emitted = [];
  const status = [];
  const handlers = {};
  const tools = [];
  const commands = [];
  const pi = {
    events: { emit: (name) => emitted.push(name) },
    on: (ev, fn) => (handlers[ev] ??= []).push(fn),
    registerTool: (t) => tools.push(t),
    registerCommand: (name, def) => commands.push({ name, def }),
  };
  piBeadsLean(pi);
  const byName = new Map(tools.map((t) => [t.name, t]));
  return { pi, emitted, status, handlers, byName, tools, commands };
}

async function openSession(env, cwd) {
  process.env.FAKE_BD_MODE = env;
  const s = makePi();
  const ui = { setStatus: (...args) => s.status.push(args) };
  await s.handlers.session_start[0]({}, { cwd, ui });
  return s;
}

function resetLog() {
  writeFileSync(logFile, "");
}

function invocations() {
  const invs = [];
  let cur = null;
  for (const ln of readFileSync(logFile, "utf8").split("\n")) {
    if (ln.startsWith("INV ")) {
      cur = [];
      invs.push(cur);
    } else if (ln.startsWith("ARG ") && cur) {
      cur.push(ln.slice(4));
    }
  }
  return invs;
}

// like invocations(), but keeps each call's cwd so a test can assert that a
// routed write actually ran in the owning repo's directory.
function invocationsWithCwd() {
  const invs = [];
  let cur = null;
  for (const ln of readFileSync(logFile, "utf8").split("\n")) {
    if (ln.startsWith("INV ")) {
      const m = ln.match(/cwd=(\S+)/);
      cur = { cwd: m ? m[1] : null, args: [] };
      invs.push(cur);
    } else if (ln.startsWith("ARG ") && cur) {
      cur.args.push(ln.slice(4));
    }
  }
  return invs;
}

// bulk dep wiring: parse the `DEPS <json>` lines the fixture echoes for a
// `bd dep add --file <path>` call. Each line is one {"from","to","type"} edge.
function depEdges() {
  return readFileSync(logFile, "utf8").split("\n")
    .filter((l) => l.startsWith("DEPS "))
    .map((l) => JSON.parse(l.slice(5)));
}

// Independent direction model: bd's `dep add --file` JSONL is
// {from: <dependent>, to: <blocker>, type}. expectedCreateListEdges derives the
// set from the PLAN, not from the tool's echoed JSONL, so an inverted tool
// convention cannot pass.
test("dep-direction oracle pins from=dependent / to=blocker", () => {
  const good = expectedCreateListEdges("gate-1", ["t1"]);
  assert.deepEqual(good, [{ from: "t1", to: "gate-1", type: "blocks" }]);
  // Hand-written 3-task golden pins the full chain (gate fan-in + i>0 chain)
  // independently of the source's edge-construction loop.
  assert.deepEqual(expectedCreateListEdges("g", ["t1", "t2", "t3"]), [
    { from: "t1", to: "g", type: "blocks" },
    { from: "t2", to: "g", type: "blocks" },
    { from: "t2", to: "t1", type: "blocks" },
    { from: "t3", to: "g", type: "blocks" },
    { from: "t3", to: "t2", type: "blocks" },
  ]);
  const inverted = good.map((e) => ({ from: e.to, to: e.from, type: e.type }));
  assert.notDeepEqual(inverted, good, "an inverted edge set must not equal the oracle's");
});
function expectedCreateListEdges(gateId, taskIds) {
  const edges = [];
  for (let i = 0; i < taskIds.length; i++) {
    if (gateId) edges.push({ from: taskIds[i], to: gateId, type: "blocks" });
    if (i > 0) edges.push({ from: taskIds[i], to: taskIds[i - 1], type: "blocks" });
  }
  return edges;
}
const edgeKey = (e) => `${e.from}->${e.to}(${e.type})`;

function findInvocation(args) {
  const argsStr = JSON.stringify(args);
  const found = invocations().find(
    (inv) => inv.length === args.length && args.every((a, i) => inv[i] === a),
  );
  assert.ok(found, `expected bd argv ${argsStr}; got:\n${JSON.stringify(invocations(), null, 1)}`);
  return found;
}

function assertNoInvocation(args) {
  const found = invocations().some(
    (inv) => inv.length === args.length && args.every((a, i) => inv[i] === a),
  );
  assert.ok(!found, `bd argv unexpectedly invoked: ${JSON.stringify(args)}`);
}

const okResult = (r) => r && Array.isArray(r.content) && r.content[0]?.type === "text";

// ---------------------------------------------------------------------------
// 0. module surface: the new tools are registered and the type allowlists export
// ---------------------------------------------------------------------------
test("registers every expected tool", async () => {
  const { tools } = makePi();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    "beads_close",
    "beads_comment",
    "beads_comments",
    "beads_create",
    "beads_create_list",
    "beads_dep",
    "beads_deps",
    "beads_gate_create",
    "beads_gate_resolve",
    "beads_lint",
    "beads_list",
    "beads_memories",
    "beads_mol_current",
    "beads_mol_pour",
    "beads_mol_ready",
    "beads_mol_show",
    "beads_promote",
    "beads_ready",
    "beads_reopen",
    "beads_show",
    "beads_stale",
    "beads_undep",
    "beads_update",
  ]);
  for (const t of tools) assert.equal(typeof t.execute, "function");
});

test("type allowlists are exactly the bd-verified sets", async () => {
  assert.deepEqual(DEP_LINK_TYPES, [
    "blocks",
    "tracks",
    "related",
    "parent-child",
    "discovered-from",
  ]);
  assert.deepEqual(GATE_TYPES, ["human", "timer", "gh:run", "gh:pr"]);
});

test("runtime: getBeadsRuntime exposes bd/dirForPrefix/afterWrite after factory init", async () => {
  makePi(); // runs piBeadsLean(pi), which must populate the registry
  const rt = getBeadsRuntime();
  assert.equal(typeof rt?.bd, "function");
  assert.equal(typeof rt?.dirForPrefix, "function");
  assert.equal(typeof rt?.afterWrite, "function");
});

test("runtime: dirForPrefix routes ids to owning repo in umbrella mode", async () => {
  await openSession("umbrella", projDir);
  const rt = getBeadsRuntime();
  assert.equal(rt.dirForPrefix("crmback-1"), backendDir); // crmback-* -> backendDir per the fixture
  assert.equal(rt.dirForPrefix("nosuch-1"), null);
});

test("umbrella-dashed: dirForPrefix routes the umbrella's dashed native prefix", async () => {
  await openSession("umbrella-dashed", projDir);
  const rt = getBeadsRuntime();
  assert.equal(rt.dirForPrefix("pi-packages-1zth"), umbrella);
  assert.equal(rt.dirForPrefix("pi-packages-mol-0vre.2"), umbrella);
  assert.equal(rt.dirForPrefix("crmback-1"), backendDir);
  assert.equal(rt.dirForPrefix("nosuch-1"), null);
});

test("umbrella-collision: member resolving upward does not steal the umbrella prefix", async () => {
  await openSession("umbrella-collision", projDir);
  const rt = getBeadsRuntime();
  assert.equal(rt.dirForPrefix("pi-packages-1zth"), umbrella, "umbrella keeps its dashed prefix");
  assert.equal(rt.dirForPrefix("crmback-1a2"), backendDir, "member keeps its own prefix");
});

test("single-dashed: dirForPrefix routes the repo's dashed native prefix (nativePrefixOf probe)", async () => {
  await openSession("single-dashed", repoDir);
  const rt = getBeadsRuntime();
  assert.equal(rt.dirForPrefix("pi-packages-1zth"), repoDir);
  assert.equal(rt.dirForPrefix("pi-packages-mol-0vre.2"), repoDir);
  assert.equal(rt.dirForPrefix("nosuch-1"), null);
});

test("single-mol-only: conservative prefix derivation refuses a bogus dashed prefix", async () => {
  await openSession("single-mol-only", repoDir);
  const rt = getBeadsRuntime();
  // sampled id 'pi-packages-mol-1' strips to 'pi-packages'; 'packages' is not a
  // minted suffix, so no prefix may be invented and 'pi-...' must not route.
  assert.equal(rt.dirForPrefix("pi-packages-1zth"), null);
  assert.equal(rt.dirForPrefix("pi-1a2"), null);
});

test("multi-mol-dashed: two dashed-prefix molecule roots keep the full dashed prefix", async () => {
  await openSession("multi-mol-dashed", repoDir);
  const rt = getBeadsRuntime();
  // sampled ids 'pi-packages-mol-1' / '-mol-2' both normalize to 'pi-packages';
  // the >=2-id LCP equals the full dashed prefix and must be kept intact, not
  // truncated to the bogus 'pi' prefix (which would misroute 'pi-*' ids).
  assert.equal(rt.dirForPrefix("pi-packages-1zth"), repoDir);
  assert.equal(rt.dirForPrefix("pi-1a2"), null, "the truncated 'pi' prefix must not be registered");
});

test("single-mol-dashless: a dashless molecule-root sample still routes", async () => {
  await openSession("single-mol-dashless", repoDir);
  const rt = getBeadsRuntime();
  // sampled id 'crmback-mol-1' strips to the dashless 'crmback'; the whole string
  // is the prefix (no hyphen to truncate at), so 'crmback-*' ids must route.
  assert.equal(rt.dirForPrefix("crmback-1a2"), repoDir);
});

test("samplePrefixOf multi-id LCP strips molecule suffixes (matches single-id path)", async () => {
  await openSession("umbrella", projDir);
  const rt = getBeadsRuntime();
  // backend's sampled ids are molecule ids crmback-mol-1 / crmback-mol-2: the
  // normalized LCP must yield bare 'crmback', not 'crmback-mol' or "".
  assert.equal(rt.dirForPrefix("crmback-1a2"), backendDir);
  assert.equal(rt.dirForPrefix("crmback-mol-1"), backendDir);
});

test("samplePrefixOf fallback still derives a dashless prefix when bd where fails", async () => {
  await openSession("umbrella-dashed", projDir);
  assert.equal(getBeadsRuntime().dirForPrefix("crmback-1a2"), backendDir);
});

// ---------------------------------------------------------------------------
// 1. single-repo mode: argv construction + beads:changed emit after mutations
// ---------------------------------------------------------------------------
test("single-repo: session_start resolves, registers tools, emits nothing", async () => {
  const s = await openSession("single", repoDir);
  assert.equal(s.emitted.length, 0, "session_start must not emit beads:changed");
  assert.equal(s.tools.length, 23);
});

test("unusable DB: startup probes info once, sets no status, emits nothing", async () => {
  resetLog();
  const s = await openSession("none", repoDir);
  assert.equal(s.emitted.length, 0, "must not emit beads:changed");
  assert.deepEqual(s.status, [], "must not set a status segment when beads is absent");
  const invs = invocations();
  assert.equal(invs.length, 1, `expected exactly one bd call; got ${JSON.stringify(invs)}`);
  assert.deepEqual(invs[0], ["info"], "the single startup probe is bd info");
});

test("env-root: PI_BEADS_ROOT unrelated to cwd still resolves at startup", async () => {
  process.env.FAKE_BD_MODE = "env-root";
  process.env.PI_BEADS_ROOT = envRootDir;
  try {
    resetLog();
    const s = makePi();
    const ui = { setStatus: (...args) => s.status.push(args) };
    await s.handlers.session_start[0]({}, { cwd: outsideDir, ui });
    assert.deepEqual(s.status, [["beads", "bd✓"]], "a ready segment is set when PI_BEADS_ROOT is a valid root");
    assert.equal(s.tools.length, 23, "tools are still registered");
    const probe = invocationsWithCwd().find((iv) => iv.args[0] === "info");
    assert.ok(probe, `expected an info probe; got ${JSON.stringify(invocationsWithCwd())}`);
    assert.equal(probe.cwd, envRootDir, "the usable-DB probe runs at PI_BEADS_ROOT, not cwd");
  } finally {
    delete process.env.PI_BEADS_ROOT;
    delete process.env.FAKE_BD_MODE;
  }
});

test("prime: the block is asked from the session's cwd, not the umbrella aggregate", async () => {
  // bd picks the prime text by the workspace it runs in: a linked git worktree
  // gets the profile-aware close protocol, while the primary checkout gets one
  // that asserts there is no git remote at all (bd 1.3.4) even when one is
  // configured. So the rules an agent reads have to come from the checkout it is
  // actually working in, not from whichever directory happens to hold the DB.
  const s = await openSession("umbrella", projDir);
  resetLog();
  const out = await s.handlers.before_agent_start[0]({ systemPrompt: "SYS" }, {});
  assert.ok(out?.systemPrompt?.startsWith("SYS"), "the prime is appended to the system prompt");
  const primes = invocationsWithCwd().filter((iv) => iv.args[0] === "prime");
  assert.equal(primes.length, 1, `exactly one prime, from cwd: ${JSON.stringify(primes)}`);
  assert.deepEqual(primes[0].args, ["prime", "--mcp"]);
  assert.equal(primes[0].cwd, realpathSync(projDir), "asked from the session cwd, not the aggregate");
  assert.match(out.systemPrompt, /fixture prime at .*proj/, "the cwd's own text is what gets injected");
});

test("prime: a session outside every workspace still gets the aggregate's prime", async () => {
  // The fallback, and the reason it exists: from a cwd with no workspace above it
  // bd has nothing to say, and dropping the block would lose the only place the
  // workflow rules are injected at all.
  process.env.PI_BEADS_ROOT = envRootDir;
  try {
    const s = await openSession("env-root", outsideDir);
    resetLog();
    const out = await s.handlers.before_agent_start[0]({ systemPrompt: "SYS" }, {});
    assert.ok(out?.systemPrompt, "the block is still injected");
    const primes = invocationsWithCwd().filter((iv) => iv.args[0] === "prime");
    assert.deepEqual(
      primes.map((iv) => iv.cwd),
      [outsideDir, envRootDir],
      "cwd first, then the aggregate as the fallback",
    );
  } finally {
    delete process.env.PI_BEADS_ROOT;
    delete process.env.FAKE_BD_MODE;
  }
});

test("cwd-only: PI_BEADS_ROOT with no DB stays silent even when cwd has one", async () => {
  // The configured root (not cwd) governs readiness: cwd has a valid DB, but
  // PI_BEADS_ROOT points at a dir with no DB, so startup must not fall back.
  process.env.FAKE_BD_MODE = "cwd-only";
  process.env.PI_BEADS_ROOT = outsideDir;
  try {
    resetLog();
    const s = makePi();
    const ui = { setStatus: (...args) => s.status.push(args) };
    await s.handlers.session_start[0]({}, { cwd: repoDir, ui });
    assert.deepEqual(s.status, [], "must not report ready when the configured root has no DB");
    const probe = invocationsWithCwd().find((iv) => iv.args[0] === "info");
    assert.ok(probe, `expected an info probe; got ${JSON.stringify(invocationsWithCwd())}`);
    assert.equal(probe.cwd, outsideDir, "the probe runs at PI_BEADS_ROOT, not the DB-bearing cwd");
  } finally {
    delete process.env.PI_BEADS_ROOT;
    delete process.env.FAKE_BD_MODE;
  }
});
test("transient startup failure: first routed write re-resolves and succeeds", async () => {
  const marker = join(root, "transient.marker");
  rmSync(marker, { force: true });
  process.env.FAKE_BD_TRANSIENT_MARKER = marker;
  process.env.FAKE_BD_MODE = "transient";
  try {
    resetLog();
    const s = makePi();
    const ui = { setStatus: (...args) => s.status.push(args) };
    await s.handlers.session_start[0]({}, { cwd: repoDir, ui });
    assert.deepEqual(s.status, [], "failed startup probe must be silent");
    assert.equal(s.emitted.length, 0, "startup must not emit");
    resetLog();

    const r = await s.byName.get("beads_create").execute("c", { title: "After recovery" });
    assert.ok(okResult(r), JSON.stringify(r));
    const invs = invocations();
    assert.ok(
      invs.some((iv) => iv[0] === "where"),
      `expected a re-resolve (bd where); got ${JSON.stringify(invs)}`,
    );
    findInvocation(["create", "After recovery"]);
  } finally {
    delete process.env.FAKE_BD_TRANSIENT_MARKER;
    delete process.env.FAKE_BD_MODE;
  }
});

test("repeated resolution failures are throttled to one probe per window", async () => {
  process.env.FAKE_BD_MODE = "none";
  resetLog();
  const s = makePi();
  const ui = { setStatus: (...args) => s.status.push(args) };
  await s.handlers.session_start[0]({}, { cwd: repoDir, ui });
  resetLog();

  await s.byName.get("beads_show").execute("c", { id: "proj-1a2" });
  const afterFirst = invocations().filter((iv) => iv[0] === "info").length;
  assert.ok(afterFirst >= 1, `first call should attempt a resolve; got ${JSON.stringify(invocations())}`);
  await s.byName.get("beads_show").execute("c", { id: "proj-1a2" });
  const afterSecond = invocations().filter((iv) => iv[0] === "info").length;
  assert.equal(afterSecond, afterFirst, "second call within the throttle window must make no resolve probe");
});

test("single-repo: beads_create builds argv and emits beads:changed", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", { title: "Do the thing" });
  assert.ok(okResult(r), `create failed: ${JSON.stringify(r)}`);
  findInvocation(["create", "Do the thing"]);
  assert.equal(s.emitted.length, before + 1);
  assert.equal(s.emitted.at(-1), "beads:changed");
});

test("single-repo: beads_create rejects an unknown repo instead of using the default", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", { title: "Doomed", repo: "bakcend" });
  assert.match(r?.content?.[0]?.text ?? "", /unknown repo 'bakcend'/);
  assert.equal(invocations().length, 0, "no bd create may run");
});

test("single-repo: beads_create still defaults when repo is omitted", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", { title: "Do the thing" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["create", "Do the thing"]);
});

test("single-repo: beads_create passes --acceptance when supplied", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", { title: "Do the thing", acceptance: "it works" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["create", "Do the thing", "--acceptance", "it works"]);
});

test("single-repo: beads_create omits --acceptance when not supplied", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", { title: "Do the thing" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["create", "Do the thing"]);
});

test("single-repo: beads_create_list passes per-task --acceptance", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    gate: { description: "c", reason: "Plan approval" },
    tasks: [{ title: "Task 1: setup", acceptance: "test passes" }],
  });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["create", "Task 1: setup", "--parent", "proj-m1-imp", "--acceptance", "test passes", "--silent"]);
});

test("single-repo: beads_mol_pour rejects an unknown repo", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", repo: "bakcend", vars: "topic=x" });
  assert.match(r?.content?.[0]?.text ?? "", /unknown repo 'bakcend'/);
  assert.equal(invocations().length, 0);
});

test("single-repo: beads_create_list creates sequentially, wires gate+chain deps, emits", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();

  // concurrency instrumentation: with a buggy Promise.all implementation two creates
  // would be in flight at once and the fixture would write the marker + fail. A
  // correct sequential (awaited) loop never overlaps, so the marker must stay absent.
  const concDir = join(root, "conc");
  const concMarker = join(root, "conc.marker");
  const restoreConc = concEnv(concDir, concMarker);
  try {
    const r = await s.byName.get("beads_create_list").execute("c", {
      parent: "proj-m1-imp",
      gate: {
        title: "Plan reviewed / ready to execute",
        description: "constraints",
        reason: "Plan approval",
      },
      tasks: [
        { title: "Task 1: setup", description: "d1" },
        { title: "Task 2: build", description: "d2", type: "feature" },
        { title: "Task 3: verify", description: "d3", labels: "a,b" },
      ],
    });
    assert.ok(okResult(r), JSON.stringify(r));

    // exact argv of every bd call: gate bead, human gate, three task creates (no --deps),
    // then ONE bulk `bd dep add --file <tmp>` (edges wired in the correct direction).
    findInvocation(["create", "Plan reviewed / ready to execute", "--parent", "proj-m1-imp", "-t", "task", "-d", "constraints", "--silent"]);
    findInvocation(["gate", "create", "--blocks", "proj-m1-imp.1", "--type", "human", "--reason", "Plan approval", "--json"]);
    findInvocation(["create", "Task 1: setup", "--parent", "proj-m1-imp", "-d", "d1", "--silent"]);
    findInvocation(["create", "Task 2: build", "--parent", "proj-m1-imp", "-t", "feature", "-d", "d2", "--silent"]);
    findInvocation(["create", "Task 3: verify", "--parent", "proj-m1-imp", "-d", "d3", "-l", "a,b", "--silent"]);
    assert.ok(!invocations().some((iv) => iv[0] === "link"), "no link calls");
    assert.ok(!invocations().some((iv) => iv.some((a) => a === "--deps")), "no create --deps");
    // one bulk dep add with a --file tmp path (unstable name, so match the prefix)
    assert.ok(
      invocations().some((iv) => iv[0] === "dep" && iv[1] === "add" && iv[2] === "--file"),
      `expected a 'bd dep add --file' invocation; got:\n${JSON.stringify(invocations(), null, 1)}`
    );
    // the edge set: from = dependent, to = blocker; each task blocks the gate,
    // task i+1 blocks task i (plan chain).
    const edges = depEdges();
    const expected = expectedCreateListEdges("proj-m1-imp.1", ["proj-m1-imp.2", "proj-m1-imp.3", "proj-m1-imp.4"]);
    assert.deepEqual(edges.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b))), expected.sort((a, b) => edgeKey(a).localeCompare(edgeKey(b))), JSON.stringify(edges));

    // the whole point: one atomic call, creates issued SEQUENTIALLY in gate -> t1 -> t2 -> t3 order
    // (each awaited before the next) so ids come out parent.1..N in plan order.
    const seq = invocations().map((inv) => {
      if (inv[0] === "create") {
        if (inv[1] === "Plan reviewed / ready to execute") return "GATE_CREATE";
        if (inv[1] === "Task 1: setup") return "T1_CREATE";
        if (inv[1] === "Task 2: build") return "T2_CREATE";
        if (inv[1] === "Task 3: verify") return "T3_CREATE";
        return "OTHER_CREATE";
      }
      if (inv[0] === "gate") return "GATE";
      if (inv[0] === "dep") return "DEP";
      return "OTHER";
    });
    assert.deepEqual(seq, [
      "GATE_CREATE",
      "GATE",
      "T1_CREATE",
      "T2_CREATE",
      "T3_CREATE",
      "DEP",
    ]);

    // output maps the input task index -> minted id (gate first, then human gate)
    const text = r.content[0].text;
    assert.match(text, /gate: proj-m1-imp\.1/);
    assert.match(text, /human-gate: proj-gate-1/);
    assert.match(text, /t1: proj-m1-imp\.2/);
    assert.match(text, /t2: proj-m1-imp\.3/);
    assert.match(text, /t3: proj-m1-imp\.4/);

    // a single afterWrite at the very end (gate/task creates are raw bd, not tool calls)
    assert.equal(s.emitted.length, before + 1);
    assert.equal(s.emitted.at(-1), "beads:changed");

    // prove the instrumentation was active (conc dir is mkdir -p'd on the first
    // FAKE_BD_CONC=1 create) — otherwise the marker guard below would be vacuous.
    assert.ok(existsSync(concDir), `concurrency instrumentation never ran (${concDir} missing)`);
    // concurrency guard: no two creates were ever in flight — the marker must be empty/absent
    let marker = "";
    try {
      marker = readFileSync(concMarker, "utf8");
    } catch {
      /* never written: no concurrency — the sequential semantics held */
    }
    assert.equal(marker.trim(), "", `concurrent creates observed: '${marker}'`);
  } finally {
    restoreConc();
  }
});

test("single-repo: beads_create_list reports partial failure with created-so-far ids", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    tasks: [
      { title: "Task 1: setup", description: "d1" }, // ok -> proj-m1-imp.2
      { title: "Doomed task", description: "d2" }, // fails (fixture)
      { title: "Task 3: verify", description: "d3" }, // never attempted: sequential
    ],
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /1 of 3 tasks created before failure: proj-m1-imp\.2/, text);
  assert.doesNotMatch(text, /human-gate:/, "no gate requested -> no human-gate line");
  const invs = invocations();
  assert.equal(invs.filter((iv) => iv[0] === "create").length, 2, JSON.stringify(invs));
  assert.ok(!invs.some((iv) => iv[0] === "link"), `no dep wiring after a task failure: ${JSON.stringify(invs)}`);
});

test("single-repo: create_list re-exports after a partial task failure", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  s.emitted.length = 0;
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    tasks: [{ title: "Task 1: setup" }, { title: "Doomed task" }],
  });
  assert.match(r?.content?.[0]?.text ?? "", /1 of 2 tasks created before failure/);
  assert.equal(s.emitted.at(-1), "beads:changed", "afterWrite must run after minted beads");
});

test("single-repo: create_list does not re-export when no bead was minted", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  s.emitted.length = 0;
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    tasks: [{ title: "Doomed task" }],
  });
  assert.match(r?.content?.[0]?.text ?? "", /0 of 1 tasks created before failure/);
  assert.equal(s.emitted.length, 0, "no beads minted -> no beads:changed");
});

test("single-repo: beads_create_list gate-failure aborts before any task", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    gate: { title: "Doomed gate", reason: "Plan approval" },
    tasks: [{ title: "Task 1: setup", description: "d1" }],
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /gate create failed before any task/, text);
  const invs = invocations();
  assert.equal(invs.length, 1, JSON.stringify(invs));
  assert.deepEqual(invs[0], ["create", "Doomed gate", "--parent", "proj-m1-imp", "-t", "task", "--silent"]);
});

test("single-repo: create_list re-exports after a human-gate setup failure", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  s.emitted.length = 0;
  const r = await s.byName.get("beads_create_list").execute("c", {
    parent: "proj-m1-imp",
    gate: { title: "Plan reviewed / ready to execute", reason: "Doomed gate" },
    tasks: [{ title: "Task 1: setup" }],
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /gate created \(proj-m1-imp\.1\) but human-gate setup failed/, text);
  assert.equal(s.emitted.at(-1), "beads:changed", "afterWrite must run after minted gate bead");
});

test("single-repo: beads_create_list validates parent and non-empty tasks before touching bd", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r1 = await s.byName.get("beads_create_list").execute("c", { parent: "proj-m1-imp", tasks: [] });
  assert.match(r1?.content?.[0]?.text ?? "", /parent and tasks\[\] are required/);
  resetLog();
  const r2 = await s.byName.get("beads_create_list").execute("c", { tasks: [{ title: "Task 1: setup" }] });
  assert.match(r2?.content?.[0]?.text ?? "", /parent and tasks\[\] are required/);
  resetLog();
  const r3 = await s.byName.get("beads_create_list").execute("c", { parent: "nope-1", tasks: [{ title: "Task 1: setup" }] });
  assert.match(r3?.content?.[0]?.text ?? "", /unknown repo for id 'nope-1'/);
  assert.equal(invocations().length, 0, "validation errors must not call bd");
});

test("single-repo: beads_update claim/setMetadata/description/title plumbing", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_update").execute("c", {
    id: "proj-1a2",
    status: "in_progress",
    title: "New title",
    claim: true,
    setMetadata: "review.verdict=done,foo=bar",
    description: "new body",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation([
    "update",
    "proj-1a2",
    "--status",
    "in_progress",
    "--title",
    "New title",
    "--claim",
    "--set-metadata",
    "review.verdict=done",
    "--set-metadata",
    "foo=bar",
    "--description",
    "new body",
  ]);
  assert.equal(s.emitted.length, before + 1);
});

test("single-repo: beads_update applies type and acceptance", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_update").execute("c", {
    id: "proj-1a2",
    title: "Re-scoped",
    type: "bug",
    acceptance: "- [ ] a criterion",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["update", "proj-1a2", "--title", "Re-scoped", "--type", "bug", "--acceptance", "- [ ] a criterion"]);
  assert.equal(invocations().filter((inv) => inv[0] === "update").length, 1, "exactly one bd update");
  assert.equal(s.emitted.length, before + 1);
});

test("single-repo: beads_update rejects an undeclared argument without touching bd", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_update").execute("c", { id: "proj-1a2", title: "New title", typoKey: 1 });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /beads_update: unknown argument\(s\): typoKey/, text);
  assert.match(text, /accepted: .*\bstatus\b/, text);
  assert.equal(invocations().length, 0, "an undeclared argument must not reach bd");
  assert.equal(s.emitted.length, before, "a rejected call must not emit beads:changed");
});

test("single-repo: the undeclared-argument guard covers every write tool, not one", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-1a2", reson: "typo" });
  assert.match(r?.content?.[0]?.text ?? "", /beads_close: unknown argument\(s\): reson/);
  assert.equal(invocations().length, 0);
});

test("single-repo: the guard runs before the tool's own validation", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_update").execute("c", { typoKey: 1 });
  assert.match(r?.content?.[0]?.text ?? "", /unknown argument\(s\): typoKey/, "the unknown key is reported even with id missing");
  assert.equal(invocations().length, 0);
});

// beads_ready mutates with `claim: true` (`bd update <id> --claim`), so it is a write tool
// and must be guarded like the rest: a typo must not silently drop the filter and claim.
test("single-repo: beads_ready rejects an undeclared argument instead of claiming", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_ready").execute("c", { claim: true, limt: 5 });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /beads_ready: unknown argument\(s\): limt/, text);
  assert.equal(invocations().length, 0, "an undeclared argument must not reach bd");
});

// beads_memories mutates (`bd remember` / `bd forget`) and emits beads:changed, so it is a
// write tool and must be guarded like the rest: a typo must not be silently dropped.
test("single-repo: beads_memories rejects an undeclared argument instead of mutating", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_memories").execute("c", {
    action: "remember",
    content: "x",
    keys: "k",
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /beads_memories: unknown argument\(s\): keys/, text);
  assert.equal(invocations().length, 0, "an undeclared argument must not reach bd");
  assert.equal(s.emitted.length, before, "a rejected call must not emit beads:changed");
});

// Both schema-declaring write tools must reject with structuredContent, not text alone: the
// package's own invariant is that an outputSchema tool always sets it (see jsonResult).
test("single-repo: a schema-declaring write tool rejects with structuredContent", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  for (const [name, args] of [
    ["beads_memories", { action: "remember", content: "x", keys: "k" }],
    ["beads_ready", { claim: true, limt: 5 }],
  ]) {
    const r = await s.byName.get(name).execute("c", args);
    const text = r?.content?.[0]?.text ?? "";
    assert.match(text, new RegExp(`${name}: unknown argument\\(s\\)`), text);
    assert.equal(r?.structuredContent?.error, text, `${name} must carry { error }`);
  }
  assert.equal(invocations().length, 0, "no rejected call may reach bd");
});

// Structural guard: the undeclared-argument guard's membership is one auditable set, and every
// member must actually be guarded (pi-packages-7vzw). The source is read as text, the way
// tool-surface.test.mjs reads it.
//
// Residual gap, deliberately not papered over: a NEW mutating tool that is registered but never
// added to WRITE_TOOLS is still invisible here, because nothing in the source can be asked
// "do you mutate?" statically. This test pins the inventory and its coverage; the inventory is
// the human-reviewed list that has to be extended by hand when a write tool is added.
const WRITE_TOOLS_SRC = readFileSync(join(pkgRoot, "src", "index.ts"), "utf8");
const writeKeys = [
  ...(WRITE_TOOLS_SRC.match(/const WRITE_TOOLS = new Set<string>\(\[([\s\S]*?)\]\);/)?.[1] ?? "")
    .matchAll(/TOOL\.(\w+)/g),
].map((m) => m[1]);
// Scoped to the `TOOL = { … }` object body: an unrelated `key: "beads_*"` literal elsewhere
// in the file must not silently shadow an entry here.
const TOOL_BLOCK = WRITE_TOOLS_SRC.match(/const TOOL = \{([\s\S]*?)\n\};/)?.[1] ?? "";
const toolNames = new Map(
  [...TOOL_BLOCK.matchAll(/^\s*(\w+):\s*"(beads_[a-z_]+)"/gm)].map((m) => [m[1], m[2]]),
);
const MUTATING = [
  "beads_create",
  "beads_create_list",
  "beads_update",
  "beads_close",
  "beads_dep",
  "beads_undep",
  "beads_comment",
  "beads_reopen",
  "beads_promote",
  "beads_gate_create",
  "beads_gate_resolve",
  "beads_mol_pour",
  "beads_ready",
  "beads_memories",
];

test("single-repo: the guard's membership is exactly the mutating inventory", () => {
  const fromSource = writeKeys.map((k) => toolNames.get(k)).sort();
  assert.ok(writeKeys.length > 0, "could not parse WRITE_TOOLS from src/index.ts");
  assert.deepEqual(fromSource, [...MUTATING].sort());
});

test("single-repo: every inventory tool is guarded, and the inventory is the source's set", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  for (const name of MUTATING) {
    const r = await s.byName.get(name).execute("c", { zzzUndeclared: 1 });
    const text = r?.content?.[0]?.text ?? "";
    assert.match(text, new RegExp(`${name}: unknown argument\\(s\\): zzzUndeclared`), text);
  }
  assert.equal(invocations().length, 0, "no rejected call may reach bd");
});

// Every write tool that declares an `outputSchema` must reject with `structuredContent.error`:
// the guard branches on `def.outputSchema` and assumes every output schema carries an optional
// `error` property. Derived from the registered tools, so a future schema-declaring write tool
// is covered without editing this test.
test("single-repo: every schema-declaring write tool rejects with structuredContent.error", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const schemaDeclaring = writeKeys
    .map((k) => toolNames.get(k))
    .filter((name) => s.byName.get(name)?.outputSchema !== undefined);
  assert.ok(schemaDeclaring.length > 0, "expected at least one schema-declaring write tool");
  for (const name of schemaDeclaring) {
    const r = await s.byName.get(name).execute("c", { zzzUndeclared: 1 });
    const text = r?.content?.[0]?.text ?? "";
    assert.match(text, new RegExp(`${name}: unknown argument\\(s\\): zzzUndeclared`), text);
    assert.equal(r?.structuredContent?.error, text, `${name} must carry { error }`);
  }
  assert.equal(invocations().length, 0, "no rejected call may reach bd");
});

test("single-repo: beads_dep --type plumbing and default (no --type)", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  await s.byName.get("beads_dep").execute("c", {
    issue: "proj-1a2",
    blocker: "proj-2b3",
    type: "discovered-from",
  });
  findInvocation(["link", "proj-1a2", "proj-2b3", "--type", "discovered-from"]);
  resetLog();
  await s.byName.get("beads_dep").execute("c", {
    issue: "proj-1a2",
    blocker: "proj-2b3",
  });
  findInvocation(["link", "proj-1a2", "proj-2b3"]);
});

test("single-repo: beads_show --full changes only the digest, not argv; no emit", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_show").execute("c", { id: "proj-1a2", full: true });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["show", "proj-1a2", "--json"]);
  assert.equal(s.emitted.length, before, "beads_show must not emit");
});

test("single-repo: beads_stale builds argv and never emits", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_stale").execute("c", { days: 14, status: "in_progress", limit: 10 });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["stale", "--json", "-n", "10", "-d", "14", "-s", "in_progress"]);
  assert.equal(s.emitted.length, 0);
  assert.match(r.content[0].text, /proj-old/);
});

test("single-repo: beads_lint formats missing sections and never emits", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_lint").execute("c", { ids: "proj-1a2 proj-2b3", type: "task" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["lint", "proj-1a2", "proj-2b3", "--json", "--type", "task"]);
  assert.match(r.content[0].text, /proj-1a2: missing ## Acceptance Criteria/);
  assert.equal(s.emitted.length, 0);
});

test("single-repo: beads_lint rejects invalid status/type before any bd call", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const rs = await s.byName.get("beads_lint").execute("c", { status: "nonsense" });
  assert.match(
    rs.content[0].text,
    /invalid status 'nonsense' \(allowed: open\|in_progress\|blocked\|deferred\|closed\|all\)/,
    rs.content[0].text,
  );
  assert.equal(invocations().length, 0, "validation must not call bd");
  const rt = await s.byName.get("beads_lint").execute("c", { type: "nonsense" });
  assert.match(rt.content[0].text, /invalid type 'nonsense' \(allowed: bug\|task\|feature\|epic\|chore\)/, rt.content[0].text);
  assert.equal(invocations().length, 0, "validation must not call bd");
});

test("single-repo: beads_stale rejects an invalid status before bd", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_stale").execute("c", { status: "nonsense" });
  assert.match(r.content[0].text, /invalid status 'nonsense'/);
  assert.equal(invocations().length, 0);
});

test("single-repo: beads_comments reads comments and never emits", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_comments").execute("c", { id: "proj-1a2" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["comments", "proj-1a2", "--json"]);
  assert.equal(s.emitted.length, 0, "read must not emit");
  assert.match(r.content[0].text, /alice/);
  assert.match(r.content[0].text, /second/);
});

test("single-repo: beads_comments unwraps an enveloped comments response", async () => {
  // real bd returns a bare array; this drives the latent {issues:[...]} envelope so the
  // structured payload stays array-shaped (the text path fmtComments does not normalise).
  process.env.FAKE_BD_COMMENTS_ENVELOPE = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_comments").execute("c", { id: "proj-1a2" });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.ok(Array.isArray(r.structuredContent.comments), "comments must be an array");
    assert.equal(r.structuredContent.comments[0]?.text, "first");
    assert.equal(s.emitted.length, 0, "a read must not emit");
  } finally {
    delete process.env.FAKE_BD_COMMENTS_ENVELOPE;
  }
});

test("single-repo: beads_promote routes by prefix and emits", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_promote").execute("c", { id: "proj-1a2", reason: "keep" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["promote", "proj-1a2", "--reason", "keep"]);
  assert.equal(s.emitted.at(-1), "beads:changed");
});

test("single-repo: beads_promote rejects an unknown prefix before bd", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_promote").execute("c", { id: "nosuch-1" });
  assert.match(r.content[0].text, /unknown repo for id 'nosuch-1'/);
  assert.equal(invocations().length, 0);
});

test("single-repo: beads_memories remember routes to bd and emits", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_memories").execute("c", { action: "remember", content: "always test", key: "test-rule" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["remember", "always test", "--key", "test-rule"]);
  assert.equal(s.emitted.at(-1), "beads:changed");
});

test("single-repo: beads_memories list and recall are reads that do not emit", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r1 = await s.byName.get("beads_memories").execute("c", { action: "list" });
  assert.match(r1.content[0].text, /alpha: one/);
  findInvocation(["memories", "--json"]);
  resetLog();
  const r2 = await s.byName.get("beads_memories").execute("c", { action: "recall", key: "k" });
  assert.ok(okResult(r2), JSON.stringify(r2));
  findInvocation(["recall", "k", "--json"]);
  assert.equal(s.emitted.length, 0);
});

test("single-repo: beads_memories forget emits; invalid action rejected before bd", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const rf = await s.byName.get("beads_memories").execute("c", { action: "forget", key: "k" });
  findInvocation(["forget", "k"]);
  assert.equal(s.emitted.at(-1), "beads:changed");
  resetLog();
  const rb = await s.byName.get("beads_memories").execute("c", { action: "nope" });
  assert.match(rb.content[0].text, /invalid action 'nope'/);
  assert.equal(invocations().length, 0);
});

test("single-repo: beads_gate_resolve resolves gate then closes its gated step (no double-close)", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_gate_resolve").execute("c", { id: "proj-g2" });
  assert.ok(okResult(r), JSON.stringify(r));
  const invs = invocations();
  findInvocation(["gate", "resolve", "proj-g2"]);
  findInvocation(["dep", "list", "proj-g2", "--direction", "up", "--json"]);
  const closeAt = invs.findIndex((iv) => iv[0] === "close" && iv[1] === "proj-sap");
  const depAt = invs.findIndex((iv) => iv[0] === "dep" && iv[1] === "list");
  assert.ok(closeAt >= 0, `expected close of gated step, got ${JSON.stringify(invs)}`);
  assert.ok(closeAt > depAt, "close AFTER dep list");
  // bd 1.2.2 gate resolve already closes the gate -> no separate close on the gate id
  assert.ok(!invs.some((iv) => iv[0] === "close" && iv[1] === "proj-g2"), "no redundant close of the gate");
  assert.equal(s.emitted.length, 2, "emits after gate resolve AND after closing the gated step");
});

test("single-repo: beads_gate_resolve reports lookup failure when dep list is non-JSON (no false success)", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_gate_resolve").execute("c", { id: "proj-gx" });
  assert.ok(okResult(r), JSON.stringify(r));
  const text = r.content[0].text;
  assert.match(text, /could not look up gated step/, `expected lookup-failure message, got: ${text}`);
  assert.ok(!/resolved$/u.test(text.trim()), `must not report plain success, got: ${text}`);
  assert.ok(
    !invocations().some((iv) => iv[0] === "close"),
    "no close attempted when dep list failed",
  );
});

test("single-repo: beads_gate_resolve reports still-blocked steps alongside closed ones", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_gate_resolve").execute("c", { id: "proj-gm" });
  assert.ok(okResult(r), JSON.stringify(r));
  const text = r.content[0].text;
  assert.match(text, /proj-ok-step/, `expected closed step in message, got: ${text}`);
  assert.match(text, /steps still blocked: proj-bad-step/, `expected still-blocked step in message, got: ${text}`);
  findInvocation(["close", "proj-ok-step"]);
  findInvocation(["close", "proj-bad-step"]);
});

test("single-repo: closing the last task under a step:implement parent leaves the parent open", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  // proj-t9 is the only child of proj-imp2, which carries the label the real
  // superpowers-workflow implement step carries (pi-packages-oq1f8): closing the
  // last task must close that task and nothing else.
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(r.content[0].text, "closed proj-t9", r.content[0].text);
  findInvocation(["close", "proj-t9", "-r", "done"]);
  assertNoInvocation(["close", "proj-imp2"]);
  assertNoInvocation(["dep", "list", "proj-t9", "--direction", "down", "--json"]);
});

test("single-repo: beads_close closes exactly the named ids and never touches a parent", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t1", reason: "done" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(r.content[0].text, "closed proj-t1", r.content[0].text);
  const closes = invocations().filter((iv) => iv[0] === "close");
  assert.equal(closes.length, 1, "exactly one bd close call; got " + JSON.stringify(closes));
  assert.deepEqual(closes[0], ["close", "proj-t1", "-r", "done"]);
  assert.ok(
    !invocations().some((iv) => iv[0] === "dep" && iv[1] === "list"),
    "beads_close must not walk the dependency graph",
  );
});

// ---------------------------------------------------------------------------
// id is an alias for ids
//
// Every sibling tool that acts on one issue (beads_show, beads_update,
// beads_comment) takes `id`, so a caller that just read an issue naturally
// writes beads_close({ id }) and used to get "unknown argument(s): id" from
// the undeclared-key guard. The alias must reach the same code path: same
// argv, same partial-close report, same beads:changed emit.
// ---------------------------------------------------------------------------
test("single-repo: beads_close accepts id as an alias for ids", async () => {
  const s = await openSession("single", repoDir);
  // The registration schema is the contract a real pi call validates against: an id-only
  // call must survive TypeBox, not merely reach execute(). Assert the shape itself, or a
  // revert of required: ["ids"] stays invisible to every assertion in this suite (the
  // undeclared-key guard reads `properties` only, and a schema rejection also produces a
  // text result, which is all okResult looks at).
  const p = s.byName.get("beads_close").parameters;
  assert.equal(p.properties.id?.type, "string", "id must be a declared string parameter");
  assert.deepEqual(p.required, [], "nothing is required: either ids or id satisfies a call");
  assert.equal(
    p.properties.ids?.type,
    "string",
    "ids stays the primary parameter — the alias must not replace it",
  );
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", { id: "proj-t1", reason: "done" });
  assert.ok(okResult(r), "id must be accepted, not rejected by the schema or the guard");
  findInvocation(["close", "proj-t1", "-r", "done"]);
  assert.deepEqual(s.emitted, ["beads:changed"]);
});

test("single-repo: beads_close prefers ids when both ids and id are given", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t1", id: "proj-t2", reason: "done" });
  // Positive outcome first: a rejected call or an empty close list would also produce no
  // argv mentioning proj-t2, so the negative alone never proves precedence.
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(r.content[0].text, "closed proj-t1", r.content[0].text);
  const closes = invocations().filter((iv) => iv[0] === "close");
  assert.equal(closes.length, 1, "exactly one bd close call; got " + JSON.stringify(closes));
  assert.deepEqual(closes[0], ["close", "proj-t1", "-r", "done"]);
  assert.ok(invocations().every((inv) => !inv.includes("proj-t2")), "id must not be added to an explicit ids list");
});

test("single-repo: beads_close with neither ids nor id says what is required", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", {});
  assert.match(r?.content?.[0]?.text ?? "", /ids \(or id\) is required/);
});

test("single-repo: beads_close with id keeps the partial-close report", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { id: "proj-blocked" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /blocked: proj-blocked/);
  assert.ok(!/--force/.test(text), "the impossible --force hint must stay stripped");
});

// ---------------------------------------------------------------------------
// beads_reopen takes the same id alias as beads_close
//
// The two tools are symmetric: both act on a batch of ids, both are written by a
// caller that just read ONE issue and naturally passes `id`. The alias has to live
// in the declared schema, not only in the handler: the undeclared-key guard derives
// its allowlist from `parameters.properties`, so a handler-only alias is unreachable.
// ---------------------------------------------------------------------------
test("single-repo: beads_reopen accepts id as an alias for ids", async () => {
  const s = await openSession("single", repoDir);
  // Same schema lock as beads_close: an id-only call must survive TypeBox.
  const p = s.byName.get("beads_reopen").parameters;
  assert.equal(p.properties.id?.type, "string", "id must be a declared string parameter");
  assert.deepEqual(p.required, [], "nothing is required: either ids or id satisfies a call");
  assert.equal(
    p.properties.ids?.type,
    "string",
    "ids stays the primary parameter — the alias must not replace it",
  );
  resetLog();
  const r = await s.byName.get("beads_reopen").execute("c", { id: "proj-t1", reason: "done" });
  assert.ok(okResult(r), "id must be accepted, not rejected by the schema or the guard");
  assert.equal(r.content[0].text, "reopened proj-t1", r.content[0].text);
  findInvocation(["reopen", "proj-t1", "-r", "done"]);
  assert.deepEqual(s.emitted, ["beads:changed"], "exactly one emit for the alias call");
});

test("single-repo: beads_reopen prefers ids when both ids and id are given", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_reopen").execute("c", { ids: "proj-t1", id: "proj-t2", reason: "done" });
  // Positive outcome first: a rejected call or an empty reopen list would also produce no
  // argv mentioning proj-t2, so the negative alone never proves precedence.
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(r.content[0].text, "reopened proj-t1", r.content[0].text);
  const reopens = invocations().filter((iv) => iv[0] === "reopen");
  assert.equal(reopens.length, 1, "exactly one bd reopen call; got " + JSON.stringify(reopens));
  assert.deepEqual(reopens[0], ["reopen", "proj-t1", "-r", "done"]);
  assert.ok(invocations().every((inv) => !inv.includes("proj-t2")), "id must not be added to an explicit ids list");
});

test("single-repo: beads_reopen with neither ids nor id says what is required", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_reopen").execute("c", {});
  assert.match(r?.content?.[0]?.text ?? "", /ids \(or id\) is required/);
});

test("single-repo: beads_ready excludes template rows", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
  assert.ok(okResult(r), JSON.stringify(r));
  const text = r.content[0].text;
  assert.match(text, /proj-1a2/);
  assert.doesNotMatch(text, /superpowers-workflow/);
  findInvocation(["ready", "--json", "--include-ephemeral", "-n", "5"]);
  assert.equal(s.emitted.length, 0, "a read must not emit");
});

test("single-repo: beads_ready claim skips the template head and claims the first real row", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_ready").execute("c", { limit: 5, claim: true });
  assert.ok(okResult(r), JSON.stringify(r));
  // no server-side --claim any more; the fixture's first row is a template
  findInvocation(["ready", "--json", "--include-ephemeral", "-n", "5"]);
  assertNoInvocation(["ready", "--json", "--include-ephemeral", "-n", "5", "--claim"]);
  findInvocation(["update", "proj-1a2", "--claim"]);
  assert.doesNotMatch(r.content[0].text, /superpowers-workflow/);
  assert.equal(s.emitted.length, 1);
  assert.equal(s.emitted.at(-1), "beads:changed");
});

test("single-repo: beads_ready claim with only a template row mutates nothing", async () => {
  process.env.FAKE_BD_READY_EMPTY = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5, claim: true });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.doesNotMatch(r.content[0].text, /superpowers-workflow/);
    assertNoInvocation(["update", "proj-1a2", "--claim"]);
    assert.equal(s.emitted.length, 0, "no claim -> no beads:changed");
  } finally {
    delete process.env.FAKE_BD_READY_EMPTY;
  }
});
test("single-repo: /beads board excludes template rows", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const board = s.commands.find((c) => c.name === "beads");
  assert.ok(board, "the /beads command must be registered");
  let notified = "";
  await board.def.handler("", { ui: { notify: (t) => { notified = t; } } });
  assert.match(notified, /proj-1a2/);
  assert.doesNotMatch(notified, /superpowers-workflow/);
});

test("single-repo: beads_ready filters a template row that appears after a real row", async () => {
  process.env.FAKE_BD_READY_INTERLEAVED = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    assert.match(text, /proj-1a2/, "the real row after the template must be listed");
    assert.doesNotMatch(text, /superpowers-workflow/, "the later template row must be filtered");
  } finally {
    delete process.env.FAKE_BD_READY_INTERLEAVED;
  }
});

test("single-repo: beads_ready keeps a row with an explicit is_template:false", async () => {
  process.env.FAKE_BD_READY_FALSE = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /proj-1a2/, "is_template:false must be kept");
  } finally {
    delete process.env.FAKE_BD_READY_FALSE;
  }
});

test("single-repo: beads_ready filters templates from an {issues:[...]} envelope", async () => {
  process.env.FAKE_BD_READY_WRAPPED = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    assert.match(text, /proj-1a2/, "the object-wrapped real row must be listed");
    assert.doesNotMatch(text, /superpowers-workflow/, "the object-wrapped template row must be filtered");
  } finally {
    delete process.env.FAKE_BD_READY_WRAPPED;
  }
});

test("single-repo: beads_ready keeps structuredContent.issues array-shaped on a non-array payload", async () => {
  // stripTemplates fails OPEN, so a parseable object carrying no `issues` key
  // passes through untouched. structuredContent must still be array-shaped:
  // READ_SCHEMAS.issues declares an array, and an object here is the shape
  // mismatch the other structured reads already normalise away.
  process.env.FAKE_BD_READY_OBJECT = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.ok(
      Array.isArray(r.structuredContent.issues),
      `issues must be an array even when the payload is not; got ${JSON.stringify(r.structuredContent.issues)}`,
    );
  } finally {
    delete process.env.FAKE_BD_READY_OBJECT;
  }
});

test("single-repo: beads_ready fails open on an unparseable payload", async () => {
  process.env.FAKE_BD_READY_OK = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_ready").execute("c", { limit: 5 });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.equal(r.content[0].text, "ok", "an unparseable payload must be returned unchanged");
  } finally {
    delete process.env.FAKE_BD_READY_OK;
  }
});

test("single-repo: read tools declare outputSchema and only read tools carry structuredContent", async () => {
  const { byName } = makePi();
  const read = [
    "beads_ready", "beads_list", "beads_show", "beads_deps", "beads_comments",
    "beads_memories", "beads_stale", "beads_lint", "beads_mol_show",
    "beads_mol_current", "beads_mol_ready",
  ];
  for (const n of read) assert.ok(byName.get(n).outputSchema, `${n} must declare outputSchema`);
  for (const [n, t] of byName) {
    if (!read.includes(n)) assert.equal(t.outputSchema, undefined, `${n} must not declare outputSchema`);
  }
});

test("single-repo: beads_ready returns structuredContent (issues array) and an error object on failure", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const ready = s.byName.get("beads_ready");
  const r = await ready.execute("t1", {});
  assert.ok(okResult(r), JSON.stringify(r));
  assert.ok(r.structuredContent, "beads_ready must set structuredContent");
  assert.ok(Array.isArray(r.structuredContent.issues), "issues must be an array");
  assert.ok(
    r.structuredContent.issues.some((i) => i.id === "proj-1a2"),
    "the real row must be present in structuredContent",
  );
  assert.ok(
    r.structuredContent.issues.every((i) => i.is_template !== true),
    "template rows must be absent from structuredContent",
  );
  // pi requires a tool declaring outputSchema to set structuredContent on EVERY
  // path, so the validation/failure path must carry { error } too.
  const bad = await ready.execute("t1", { repo: "nope" });
  assert.ok(bad.structuredContent, "the unknown-repo path must set structuredContent");
  assert.equal(typeof bad.structuredContent.error, "string");
  assert.equal(bad.structuredContent.error, bad.content[0].text);
});

test("single-repo: beads_mol_ready still returns a template molecule's steps", async () => {
  // Deliberate asymmetry (DoD): beads_mol_ready must NOT strip template rows — it is
  // scoped to one molecule and has to return its steps, even when they are is_template.
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_ready").execute("c", { id: "proj-m1" });
  assert.ok(okResult(r), JSON.stringify(r));
  const t = r.content[0].text;
  assert.match(t, /proj-t1 P1 \[open\] Task one/);
  assert.match(t, /proj-t2 P2 \[open\] Task two/);
});

test("single-repo: beads_close maps continue/next flags and claims client-side", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", {
    ids: "proj-t9", reason: "done", continue: true, suggestNext: true, claimNext: true, noAuto: true,
  });
  assert.ok(okResult(r), JSON.stringify(r));
  // bd's server-side --claim-next is gone; the close argv keeps the other flags
  findInvocation(["close", "proj-t9", "-r", "done", "--continue", "--suggest-next", "--no-auto"]);
  assertNoInvocation(["close", "proj-t9", "-r", "done", "--continue", "--suggest-next", "--claim-next", "--no-auto"]);
  // the next issue is selected client-side: a filtered ready query then an update --claim
  findInvocation(["ready", "--json", "--include-ephemeral", "-n", "50"]);
  findInvocation(["update", "proj-1a2", "--claim"]);
  assert.match(r.content[0].text, /claimed next: proj-1a2/);
  assert.doesNotMatch(r.content[0].text, /superpowers-workflow/);
});

test("single-repo: beads_close claimNext never claims a template step", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done", claimNext: true });
  assert.ok(okResult(r), JSON.stringify(r));
  assertNoInvocation(["update", "superpowers-workflow.explore", "--claim"]);
  findInvocation(["update", "proj-1a2", "--claim"]);
});

test("single-repo: beads_close claimNext reports when only template rows are ready", async () => {
  process.env.FAKE_BD_READY_EMPTY = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done", claimNext: true });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /no claimable next issue/);
    assertNoInvocation(["update", "proj-1a2", "--claim"]);
    assertNoInvocation(["update", "superpowers-workflow.explore", "--claim"]);
  } finally {
    delete process.env.FAKE_BD_READY_EMPTY;
  }
});

test("single-repo: beads_close claimNext surfaces a bd ready failure as a warning, not 'no next'", async () => {
  process.env.FAKE_BD_READY_FAIL = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done", claimNext: true });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /bd ready failed/);
    assert.match(r.content[0].text, /warning:/);
    assert.doesNotMatch(r.content[0].text, /no claimable next issue/);
  } finally {
    delete process.env.FAKE_BD_READY_FAIL;
  }
});

test("single-repo: beads_close claimNext surfaces a claim-write failure as a warning, not 'no next'", async () => {
  process.env.FAKE_BD_UPDATE_FAIL = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done", claimNext: true });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /could not claim/);
    assert.match(r.content[0].text, /warning:/);
    assert.doesNotMatch(r.content[0].text, /no claimable next issue/);
  } finally {
    delete process.env.FAKE_BD_UPDATE_FAIL;
  }
});

test("single-repo: beads_close batches one beads:changed per repo when claimNext claims", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  s.emitted.length = 0;
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-t9", reason: "done", claimNext: true });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(s.emitted.filter((e) => e === "beads:changed").length, 1, "one emit per repo");
  assert.match(r.content[0].text, /claimed next: proj-1a2/);
});

test("umbrella: a failing repo close does not skip later repos (no order-dependent silent failure)", async () => {
  const s = await openSession("umbrella", projDir);
  resetLog();
  // backend (crmback-fail) is iterated FIRST and fails; umbrella (umb-1a2)
  // SECOND must still be attempted and reported in the same result.
  const r = await s.byName.get("beads_close").execute("c", { ids: "crmback-fail umb-1a2" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /bd close failed for crmback-fail/, text);
  assert.match(text, /closed umb-1a2/, text);
  findInvocation(["close", "umb-1a2"]);
});

test("umbrella: unknown-repo error lists both folder names and id prefixes", async () => {
  const s = await openSession("umbrella", projDir);
  const r = await s.byName.get("beads_create").execute("c", { title: "x", repo: "nope" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /unknown repo 'nope'/, text);
  assert.match(text, /known repos: .*backend/, text);
  assert.match(text, /known repos: .*crmback/, text);
});

test("single-repo: beads_mol_pour builds argv (--var split) and emits", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "topic=foo, owner=bar",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation([
    "mol",
    "pour",
    "superpowers-workflow",
    "--var",
    "topic=foo",
    "--var",
    "owner=bar",
  ]);
  assert.equal(s.emitted.length, before + 2);
});

// beads_mol_pour's `vars` becomes repeated `--var` flags, and the real pour and
// molKeyToId's `--dry-run` must receive the same fragments. These helpers read the
// fragments back out of the logged argv so each case can compare the two pair lists
// directly instead of trusting the argv shape twice.
function pourCalls() {
  return invocations().filter((inv) => inv[0] === "mol" && inv[1] === "pour");
}
function varFragments(inv) {
  return inv.flatMap((a, i) => (a === "--var" ? [inv[i + 1]] : []));
}
// both invocations' pairs, asserting each happened exactly once (a missing pour or a
// missing dry run is a failure, never an empty list that compares equal by accident).
function pourFragments() {
  const calls = pourCalls();
  const real = calls.filter((inv) => !inv.includes("--dry-run"));
  const dry = calls.filter((inv) => inv.includes("--dry-run"));
  assert.equal(real.length, 1, `expected one real pour; got ${JSON.stringify(calls)}`);
  assert.equal(dry.length, 1, `expected one dry run; got ${JSON.stringify(calls)}`);
  return { real: varFragments(real[0]), dry: varFragments(dry[0]) };
}

test("single-repo: beads_mol_pour takes an object var, so a comma needs no escaping", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: { topic: "Design a, b" },
  });
  assert.ok(okResult(r), JSON.stringify(r));
  const { real, dry } = pourFragments();
  assert.deepEqual(real, ["topic=Design a, b"], "the comma stays inside one pair");
  assert.deepEqual(dry, real, "the dry run carries byte-identical fragments");
});

test("single-repo: beads_mol_pour rejects a comma-bearing string var before any bd call", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "topic=Design a, b",
  });
  assert.match(
    r?.content?.[0]?.text ?? "",
    /vars is comma-separated key=value pairs, so a comma inside a value splits it: "b" has no "="\. Pass vars as an object instead, e\.g\. \{"topic": "Design a, b"\}/,
  );
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

test("single-repo: beads_mol_pour rejects a non-string object value by key", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: { topic: 3 },
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /vars\.topic must be a string, got number\./, text);
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

// An array is the plausible mistake for "repeated pairs", and Object.entries would turn
// it into `0=topic=a,b` — a fragment with an '=' that bd would accept and misread.
test("single-repo: beads_mol_pour rejects a vars value that is neither a string nor an object", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: ["topic=foo,bar"],
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /vars must be a string or an object of strings, got array\./, text);
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

test("single-repo: beads_mol_pour still splits a plain string var into two pairs", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "topic=foo,owner=bar",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  const { real, dry } = pourFragments();
  assert.deepEqual(real, ["topic=foo", "owner=bar"]);
  assert.deepEqual(dry, real, "the dry run carries byte-identical fragments");
});

test("single-repo: beads_mol_pour splits a var on its first '=' and omits --var with no vars", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "topic=a=b",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.deepEqual(pourFragments(), { real: ["topic=a=b"], dry: ["topic=a=b"] });

  resetLog();
  const bare = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
  assert.ok(okResult(bare), JSON.stringify(bare));
  assert.deepEqual(pourFragments(), { real: [], dry: [] });
  assert.ok(!pourCalls().some((inv) => inv.includes("--var")), "no --var flag without vars");
});

test("single-repo: beads_mol_pour stamps step:<key> on every step and gate", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=whatever" });

  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /Root issue: proj-m1/);
  assert.doesNotMatch(r.content[0].text, /workspace molecule check failed/);
  const expect = [
    ["proj-xpl", "step:explore"],
    ["proj-clr", "step:clarify"],
    ["proj-app", "step:approaches"],
    ["proj-des", "step:design"],
    ["proj-apr", "step:design-approved"],
    ["proj-g1", "step:gate-design-approved"],
    ["proj-wsp", "step:write-spec"],
    ["proj-srv", "step:spec-review"],
    ["proj-sap", "step:spec-approved"],
    ["proj-g2", "step:gate-spec-approved"],
    ["proj-imp", "step:implement"],
    ["proj-ver", "step:verify"],
    ["proj-smt", "step:smoke-test-approved"],
    ["proj-g3", "step:gate-smoke-test-approved"],
    ["proj-fin", "step:finish"],
  ];
  for (const [id, lbl] of expect) findInvocation(["update", id, "--add-label", lbl]);
  assertNoInvocation(["update", "proj-m1", "--add-label", "step:superpowers-workflow"]);
  findInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=whatever", "--dry-run"]);
  assert.equal(invocations().filter((inv) => inv[0] === "update").length, 16);
});

// The parse has to be the first thing execute does, not merely the first thing after
// the topology probe: `ensureTopology()` runs `bd info`/`bd where` whenever the
// topology is not resolved yet, so on a cold or stale session an invalid value
// would cost bd invocations before the error the caller needs. A session that was
// never started (no session_start, hence no resolved topology) is that cold case.
test("single-repo: beads_mol_pour parses vars before the topology probe", async () => {
  process.env.FAKE_BD_MODE = "single";
  const s = makePi();
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "=x",
  });
  assert.match(r?.content?.[0]?.text ?? "", /has an empty key/);
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

// `=x` names no variable: bd answers `invalid variable format` for it, one layer
// away from the caller's actual mistake.
test("single-repo: beads_mol_pour rejects a string var with an empty key", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: "=x",
  });
  assert.match(
    r?.content?.[0]?.text ?? "",
    /vars is comma-separated key=value pairs, so a comma inside a value splits it: "=x" has an empty key\. Pass vars as an object instead, e\.g\. \{"topic": "Design a, b"\}/,
  );
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

// The object form is the documented way around the comma split, so its keys and
// values have to arrive as the same pair the string form would have produced.
test("single-repo: beads_mol_pour trims a padded object key and value", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: { " topic ": " x " },
  });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.deepEqual(pourFragments(), { real: ["topic=x"], dry: ["topic=x"] });
});

// Trimming is what can empty a key, so the object form needs the same rejection:
// forwarded, `--var " =x"` is a variable bd cannot name.
test("single-repo: beads_mol_pour rejects an object key that trims to nothing", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", {
    proto: "superpowers-workflow",
    vars: { "   ": "x" },
  });
  assert.match(r?.content?.[0]?.text ?? "", /has an empty key/);
  assert.equal(invocations().length, 0, `bd must not run: ${JSON.stringify(invocations())}`);
});

test("single-repo: beads_mol_pour fails loudly when the step map is incomplete", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "broken" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /could not stamp step labels/);
  assert.equal(invocations().filter((inv) => inv[0] === "update").length, 0);
});

test("single-repo: beads_mol_pour hard-fails on an ambiguous step title (no partial labels)", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "dup" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /could not stamp step labels/);
  assert.equal(invocations().filter((inv) => inv[0] === "update").length, 0);
});

test("single-repo: beads_mol_pour refuses when the workspace already has a molecule", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    {
      id: "proj-m9",
      title: "superpowers-workflow",
      status: "open",
      issue_type: "molecule",
      updated_at: "2026-10-19T11:13:02Z",
      dependencies: [{ issue_id: "proj-m9", depends_on_id: "proj-1a2", type: "discovered-from" }],
    },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    assert.match(text, /proj-m9/, text);
    assert.match(text, /proj-1a2/, text);
    // the listing now includes gate rows (`--include-gates`), so they count too
    assert.match(text, /1\/3/, text);
    assert.match(text, /- step:gate-design-approved \[open\] Gate: human/, text);
    assert.match(text, /bd delete/, text);
    assert.match(text, /--cascade/, text);
    // the resume point is bd's to name, and this molecule has no current or next step —
    // so the refusal falls back to the listing, and says that is what it did
    assert.match(text, /resume here: step:implement — Implement T1 \(proj-m1-imp\)/, text);
    assert.match(text, /the listing's order, not the workflow's/, text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=x"]);
    // A second pour in the same session is the same refusal: the guard is stateless.
    const again = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.match(again.content[0].text, /proj-m9/, again.content[0].text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: the refusal names bd's current step as the resume point", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m2-cur-step", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    findInvocation(["mol", "current", "proj-m2-cur-step", "--json"]);
    // the listing is bead-id order, so only bd may name the resume point
    assert.match(text, /resume here: step:implement — Implement T2 \(proj-m2-imp\)/, text);
    assert.doesNotMatch(text, /listing's order/, text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: with no current step the refusal resumes at bd's next step", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m2-next-step", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    assert.match(text, /resume here: step:verify — Verify \(proj-m2-ver\)/, text);
    assert.doesNotMatch(text, /listing's order/, text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: a failing or unreadable resume probe still refuses, falling back to the listing", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m9", status: "open", issue_type: "molecule" },
  ]);
  try {
    // bd fails outright
    process.env.FAKE_BD_MOL_CURRENT = "fail";
    resetLog();
    let r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    // the refusal survives the failed probe: it degrades to the listing, and says so
    assert.match(r.content[0].text, /resume here: step:implement — Implement T1 \(proj-m1-imp\)/, r.content[0].text);
    assert.match(r.content[0].text, /bd mol current failed/, r.content[0].text);
    assert.match(r.content[0].text, /the listing's order, not the workflow's/, r.content[0].text);
    // ... and bd answers something we cannot read at all
    process.env.FAKE_BD_MOL_CURRENT = "garbage";
    resetLog();
    r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /bd mol current output was unreadable/, r.content[0].text);
    assert.match(r.content[0].text, /resume here: step:implement — Implement T1 \(proj-m1-imp\)/, r.content[0].text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
    delete process.env.FAKE_BD_MOL_CURRENT;
  }
});

test("single-repo: a readable but empty resume probe is not reported as unreadable", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m9", status: "open", issue_type: "molecule" },
  ]);
  try {
    process.env.FAKE_BD_MOL_CURRENT = "empty";
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    // bd answered `[]`: it names no current or next step — that is NOT unreadable output
    assert.match(text, /bd names no current or next step/, text);
    assert.doesNotMatch(text, /unreadable/, text);
    assert.match(text, /resume here: step:implement — Implement T1 \(proj-m1-imp\)/, text);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
    delete process.env.FAKE_BD_MOL_CURRENT;
  }
});

test("single-repo: a named step with only an id is named by its id alone", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m3-nameless", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    // neither a `step:` label nor a title: the id alone names it (no stray leading space)
    assert.match(text, /resume here: \(proj-m3-x\)/, text);
    assert.doesNotMatch(text, /resume here: {2}/, text);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: the refusal prints each step's raw bd status", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-statuses-mol", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    assert.match(text, /1\/4/, text);
    assert.match(text, /\[closed\]/, text);
    assert.match(text, /\[in_progress\]/, text);
    assert.match(text, /\[blocked\]/, text);
    assert.match(text, /\[deferred\]/, text);
    // in_progress/blocked/deferred are not collapsed into `open`
    assert.doesNotMatch(text, /\[open\]/, text);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: an unreadable step listing still names the resume point", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-garbage-mol", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    // progress is unknown, but the resume line is still there — and honest about it
    assert.match(text, /progress unknown \(could not read its steps: unrecognized bd output\)/, text);
    assert.match(text, /resume here: unknown — bd names no current or next step/, text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: a closed workspace molecule never refuses a pour", async () => {
  const s = await openSession("single", repoDir);
  // bd excludes closed issues today; the guard must not depend on that default
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-m9", title: "superpowers-workflow", status: "closed", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    assert.ok(okResult(r), JSON.stringify(r));
    findInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=x"]);
    assert.doesNotMatch(r.content[0].text, /refused/, r.content[0].text);
    assert.doesNotMatch(r.content[0].text, /proj-m9/, r.content[0].text);
    assert.doesNotMatch(r.content[0].text, /bd delete/, r.content[0].text);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: a closed molecule beside an open one still refuses", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([
    { id: "proj-mold", status: "closed", issue_type: "molecule" },
    { id: "proj-m9", status: "open", issue_type: "molecule" },
  ]);
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" });
    assert.ok(okResult(r), JSON.stringify(r));
    assert.match(r.content[0].text, /proj-m9/, r.content[0].text);
    assert.doesNotMatch(r.content[0].text, /proj-mold/, r.content[0].text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: the pour guard reads the {issues:[...]} envelope as a molecule found", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify({
    issues: [
      {
        id: "proj-m9",
        title: "superpowers-workflow",
        status: "open",
        issue_type: "molecule",
        dependencies: [{ issue_id: "proj-m9", depends_on_id: "proj-1a2", type: "discovered-from" }],
      },
    ],
  });
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    // an envelope is a molecule FOUND, not an unreadable shape
    assert.match(text, /proj-m9/, text);
    assert.match(text, /proj-1a2/, text);
    assert.match(text, /1\/3/, text);
    assertNoInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=x"]);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: an unreadable workspace probe pours, with the check-failed note", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = "not json";
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    assert.ok(okResult(r), JSON.stringify(r));
    findInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=x"]);
    assert.match(r.content[0].text, /workspace molecule check failed/);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: a failing workspace probe pours, with the check-failed note", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES_FAIL = "1";
  try {
    resetLog();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    assert.ok(okResult(r), JSON.stringify(r));
    findInvocation(["mol", "pour", "superpowers-workflow", "--var", "topic=x"]);
    assert.match(r.content[0].text, /workspace molecule check failed/);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES_FAIL;
  }
});

test("single-repo: the pour refusal notifies the ui when a ctx is present", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_WS_MOLECULES = JSON.stringify([{ id: "proj-m9", status: "open", issue_type: "molecule" }]);
  const notes = [];
  try {
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow" }, undefined, undefined, {
      ui: { notify: (m, level) => notes.push([m, level]) },
    });
    assert.equal(notes.length, 1);
    assert.equal(notes[0][1], "warning");
    assert.match(notes[0][0], /proj-m9/);
    assert.match(r.content[0].text, /proj-m9/);
  } finally {
    delete process.env.FAKE_BD_WS_MOLECULES;
  }
});

test("single-repo: read tools never emit beads:changed", async () => {
  const s = await openSession("single", repoDir);
  const reads = [
    ["beads_ready", { limit: 5 }, ["ready", "--json", "--include-ephemeral", "-n", "5"]],
    ["beads_list", { status: "open,in_progress", limit: 7 }, ["list", "--json", "-n", "7", "--status", "open,in_progress"]],
    ["beads_list", { label: "step:implement", mol: "proj-m1" }, ["list", "--json", "-n", "30", "--label", "step:implement", "--all", "--parent", "proj-m1", "--include-gates"]],
    ["beads_list", { mol: "proj-m1" }, ["list", "--json", "-n", "30", "--all", "--parent", "proj-m1", "--include-gates"]],
    ["beads_show", { id: "proj-1a2" }, ["show", "proj-1a2", "--json"]],
    ["beads_deps", { ids: "proj-1a2" }, ["dep", "tree", "proj-1a2", "--direction", "down", "--json"]],
    ["beads_mol_show", { id: "proj-m1" }, ["mol", "show", "proj-m1", "--json"]],
    ["beads_mol_current", { id: "proj-m1" }, ["mol", "current", "proj-m1", "--json"]],
    ["beads_mol_ready", { id: "proj-m1" }, ["ready", "--mol", "proj-m1", "--json"]],
    ["beads_mol_ready", { id: "proj-m1", limit: 2 }, ["ready", "--mol", "proj-m1", "--json", "-n", "2"]],
  ];
  for (const [name, params, argv] of reads) {
    resetLog();
    const r = await s.byName.get(name).execute("c", params);
    assert.ok(okResult(r), `${name} failed: ${JSON.stringify(r)}`);
    findInvocation(argv); // the read really went to bd with the right argv
    assert.equal(s.emitted.length, 0, `${name} must not emit beads:changed`);
  }
});

test("single-repo: bd retries a transient embedded-dolt lock and the read still succeeds", async () => {
  const s = await openSession("single", repoDir);
  const counter = join(root, "lock-counter-transient");
  rmSync(counter, { force: true });
  process.env.FAKE_BD_LOCK_UNTIL = "1";
  process.env.FAKE_BD_LOCK_COUNTER = counter;
  try {
    resetLog();
    const r = await s.byName.get("beads_show").execute("c", { id: "proj-1a2" });
    assert.ok(okResult(r), JSON.stringify(r));
    // the lock cleared within the retry budget: the read result is the normal one,
    // with no lock text and no surfaced failure
    assert.doesNotMatch(r.content[0].text, /database is locked/i);
    assert.doesNotMatch(r.content[0].text, /bd show failed/i);
    // the same argv was issued twice: the first attempt hit the lock, the retry passed
    const invs = invocations();
    assert.equal(invs.length, 2, `expected the argv issued twice; got ${JSON.stringify(invs)}`);
    assert.deepEqual(invs[0], ["show", "proj-1a2", "--json"]);
    assert.deepEqual(invs[1], ["show", "proj-1a2", "--json"]);
  } finally {
    delete process.env.FAKE_BD_LOCK_UNTIL;
    delete process.env.FAKE_BD_LOCK_COUNTER;
  }
});

test("single-repo: a persistent embedded-dolt lock surfaces the failure exactly once", async () => {
  const s = await openSession("single", repoDir);
  const counter = join(root, "lock-counter-persistent");
  rmSync(counter, { force: true });
  process.env.FAKE_BD_LOCK_UNTIL = "100";
  process.env.FAKE_BD_LOCK_COUNTER = counter;
  try {
    resetLog();
    const r = await s.byName.get("beads_show").execute("c", { id: "proj-1a2" });
    assert.ok(okResult(r), JSON.stringify(r));
    const text = r.content[0].text;
    // the retry budget is bounded and exhausted: the tool reports its normal failure,
    // once, with the original lock text intact
    assert.match(text, /bd show failed/);
    assert.match(text, /database is locked by another dolt process/);
    const invs = invocations();
    assert.equal(invs.length, 5, `expected exactly 5 bounded attempts; got ${JSON.stringify(invs)}`);
  } finally {
    delete process.env.FAKE_BD_LOCK_UNTIL;
    delete process.env.FAKE_BD_LOCK_COUNTER;
  }
});

test("single-repo: beads_list mol scope isolates the same step:implement label across two molecules", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r1 = await s.byName.get("beads_list").execute("c", { label: "step:implement", mol: "proj-m1" });
  assert.match(r1.content[0].text, /proj-m1-imp/);
  assert.doesNotMatch(r1.content[0].text, /proj-m2-imp/);
  resetLog();
  const r2 = await s.byName.get("beads_list").execute("c", { label: "step:implement", mol: "proj-m2" });
  assert.match(r2.content[0].text, /proj-m2-imp/);
  assert.doesNotMatch(r2.content[0].text, /proj-m1-imp/);
  findInvocation(["list", "--json", "-n", "30", "--label", "step:implement", "--all", "--parent", "proj-m2", "--include-gates"]);
});

test("single-repo: beads_list formats object-shape --parent output (normalizes {issues,meta})", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_list").execute("c", { mol: "proj-m1" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /proj-m1-imp/);
  // the fixture returns a `{issues:[...],meta:{...}}` envelope for --parent; the
  // structured payload must be array-shaped (agrees with the text and READ_SCHEMAS.issues)
  assert.ok(Array.isArray(r.structuredContent.issues), "enveloped list must yield an issues array");
  assert.ok(
    r.structuredContent.issues.some((i) => i.id === "proj-m1-imp"),
    "the enveloped row must be present in structuredContent",
  );
});

test("single-repo: beads_list mol resolves closed labeled steps too (--all)", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_list").execute("c", { label: "step:implement", mol: "proj-m1" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /proj-m1-done/); // closed step still resolves
  findInvocation(["list", "--json", "-n", "30", "--label", "step:implement", "--all", "--parent", "proj-m1", "--include-gates"]);
});

test("single-repo: beads_mol_ready digest (ready + empty) without emitting", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r1 = await s.byName.get("beads_mol_ready").execute("c", { id: "proj-m1" });
  const t1 = r1?.content?.[0]?.text ?? "";
  assert.match(t1, /molecule: proj-m0 — Demo Mol · 2\/4 ready/);
  assert.match(t1, /proj-t1 P1 \[open\] Task one/);
  assert.match(t1, /proj-t2 P2 \[open\] Task two/);
  resetLog();
  const r2 = await s.byName.get("beads_mol_ready").execute("c", { id: "proj-empty-m0" });
  const t2 = r2?.content?.[0]?.text ?? "";
  assert.match(t2, /molecule: proj-m0 — Empty Mol · 0\/3 ready/);
  assert.match(t2, /no ready steps \(all blocked or completed\)/);
  assert.equal(s.emitted.length, 0);
});

test("single-repo: beads_mol_current normalises the array envelope into an object", async () => {
  // real `bd mol current <id> --json` returns a top-level ARRAY (len=1); the declared
  // schema says molecule is an OBJECT, so the payload must unwrap it (fmtMolReady's
  // `Array.isArray(obj) ? obj[0] : obj` convention) while the text stays raw bd JSON.
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_current").execute("c", { id: "proj-m1" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["mol", "current", "proj-m1", "--json"]);
  const m = r.structuredContent?.molecule;
  assert.ok(m && typeof m === "object" && !Array.isArray(m), "molecule must be a non-array object");
  assert.equal(m.molecule_id, "proj-m0");
  assert.match(r.content[0].text, /proj-m0/, "text output stays the raw bd JSON");
  assert.equal(s.emitted.length, 0, "a read must not emit");
});

test("single-repo: beads_mol_ready unwraps an array response into an object", async () => {
  // real bd 1.3.0 returns an OBJECT for ready --mol, but fmtMolReady already tolerates
  // an array; the structured payload must match that tolerance (same as beads_mol_current).
  process.env.FAKE_BD_READY_MOL_ARRAY = "1";
  try {
    const s = await openSession("single", repoDir);
    resetLog();
    const r = await s.byName.get("beads_mol_ready").execute("c", { id: "proj-m1" });
    assert.ok(okResult(r), JSON.stringify(r));
    const m = r.structuredContent?.molecule;
    assert.ok(m && typeof m === "object" && !Array.isArray(m), "molecule must be a non-array object");
    assert.equal(m.molecule_id, "proj-m0");
    assert.equal(s.emitted.length, 0, "a read must not emit");
  } finally {
    delete process.env.FAKE_BD_READY_MOL_ARRAY;
  }
});

test("single-repo: beads_mol_ready limit truncates the step rows client-side", async () => {
  const s = await openSession("single", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_ready").execute("c", { id: "proj-m1", limit: 1 });
  const t = r?.content?.[0]?.text ?? "";
  assert.match(t, /molecule: proj-m0 — Demo Mol · 2\/4 ready/); // header still reports full counts
  assert.match(t, /proj-t1 P1 \[open\] Task one/);
  assert.ok(!/proj-t2 P2 \[open\] Task two/.test(t), "limit=1 must hide the second ready step row");
  assert.equal(s.emitted.length, 0);
});
// ---------------------------------------------------------------------------
// 2. type allowlists rejected (Imp #3): error text, no bd call, no emit
// ---------------------------------------------------------------------------
test("beads_dep rejects an invalid dependency type with the allowed set", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_dep").execute("c", {
    issue: "proj-1a2",
    blocker: "proj-2b3",
    type: "bogus",
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.ok(/invalid dependency type 'bogus'/.test(text), `expected error, got: ${text}`);
  assert.ok(
    DEP_LINK_TYPES.every((t) => text.includes(t)),
    `error must name the allowed set: ${text}`,
  );
  assertNoInvocation(["link", "proj-1a2", "proj-2b3", "--type", "bogus"]);
  assert.equal(s.emitted.length, before, "rejected dep must not emit");
});

test("beads_gate_create rejects an invalid gate type with the allowed set", async () => {
  const s = await openSession("single", repoDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_gate_create").execute("c", {
    blocks: "proj-1a2",
    type: "bogus",
  });
  const text = r?.content?.[0]?.text ?? "";
  assert.ok(/invalid gate type 'bogus'/.test(text), `expected error, got: ${text}`);
  assert.ok(
    GATE_TYPES.every((t) => text.includes(t)),
    `error must name the allowed set: ${text}`,
  );
  assertNoInvocation(["gate", "create", "--blocks", "proj-1a2", "--type", "bogus"]);
  assert.equal(s.emitted.length, before, "rejected gate must not emit");
});

// ---------------------------------------------------------------------------
// 3. umbrella mode: prefix-routed writes emit; reads against the aggregate don't
// ---------------------------------------------------------------------------
test("umbrella: session_start hydrates the umbrella + backend repo", async () => {
  const s = await openSession("umbrella", projDir);
  assert.equal(s.emitted.length, 0);
  // prefix routing table exists: reads must run against the umbrella
  resetLog();
  const r = await s.byName.get("beads_list").execute("c", { limit: 3 });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["repo", "sync"]); // ensureFresh before a read
  findInvocation(["list", "--json", "-n", "3"]);
});

test("umbrella: beads_lint ensureFresh runs repo sync before lint", async () => {
  const s = await openSession("umbrella", projDir);
  resetLog();
  const r = await s.byName.get("beads_lint").execute("c", { ids: "crmback-1a2", type: "task" });
  assert.ok(okResult(r), JSON.stringify(r));
  const invs = invocations();
  const syncIdx = invs.findIndex((inv) => inv[0] === "repo" && inv[1] === "sync");
  const lintIdx = invs.findIndex((inv) => inv[0] === "lint");
  assert.ok(syncIdx !== -1, `expected repo sync; got ${JSON.stringify(invs)}`);
  assert.ok(lintIdx !== -1, `expected lint; got ${JSON.stringify(invs)}`);
  assert.ok(syncIdx < lintIdx, `repo sync must precede lint; got ${JSON.stringify(invs)}`);
  findInvocation(["lint", "crmback-1a2", "--json", "--type", "task"]);
});

test("umbrella: beads_create routes to the owning repo, re-exports JSONL, emits", async () => {
  const s = await openSession("umbrella", projDir);
  const before = s.emitted.length;
  resetLog();
  const r = await s.byName.get("beads_create").execute("c", {
    title: "Feature X",
    repo: "backend",
    type: "feature",
    priority: 1,
    description: "d",
    labels: "a,b",
    notes: "n",
    design: "x",
    ephemeral: "true",
  });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation([
    "create",
    "Feature X",
    "-t",
    "feature",
    "-p",
    "1",
    "-d",
    "d",
    "-l",
    "a,b",
    "--notes",
    "n",
    "--design",
    "x",
    "--ephemeral",
  ]);
  // afterWrite in umbrella mode also exports the repo's JSONL, then emits
  findInvocation(["export", "-o", ".beads/issues.jsonl"]);
  assert.equal(s.emitted.length, before + 1);
});

test("umbrella: update/close/reopen/gate create/mol pour route to owning repo and emit", async () => {
  const s = await openSession("umbrella", projDir);
  resetLog();
  await s.byName.get("beads_update").execute("c", { id: "crmback-1a2", claim: true });
  findInvocation(["update", "crmback-1a2", "--claim"]);
  resetLog();
  await s.byName.get("beads_reopen").execute("c", { ids: "crmback-1a2 crmback-2b3", reason: "retry" });
  findInvocation(["reopen", "crmback-1a2", "crmback-2b3", "-r", "retry"]);
  resetLog();
  await s.byName.get("beads_gate_create").execute("c", {
    blocks: "crmback-1a2",
    type: "gh:pr",
    reason: "waiting",
    awaitId: "42",
  });
  findInvocation([
    "gate",
    "create",
    "--blocks",
    "crmback-1a2",
    "--type",
    "gh:pr",
    "--reason",
    "waiting",
    "--await-id",
    "42",
  ]);
  resetLog();
  await s.byName.get("beads_mol_pour").execute("c", { proto: "f", repo: "backend" });
  findInvocation(["mol", "pour", "f"]);
  assert.equal(s.emitted.length, 4);
  assert.ok(s.emitted.every((e) => e === "beads:changed"), `all emits are beads:changed: ${s.emitted}`);
});

test("umbrella: beads_ready claim routes the re-assert to the owning repo and emits", async () => {
  const s = await openSession("umbrella", projDir);
  resetLog();
  const r = await s.byName.get("beads_ready").execute("c", { limit: 5, claim: true });
  assert.ok(okResult(r), JSON.stringify(r));
  // selection now runs client-side against the aggregate; no --claim is passed
  findInvocation(["ready", "--json", "--include-ephemeral", "-n", "5"]);
  assertNoInvocation(["ready", "--json", "--include-ephemeral", "-n", "5", "--claim"]);
  // the durable re-assert is routed to the claimed id's owning repo (backend)
  const upd = invocationsWithCwd().find(
    (iv) =>
      iv.args.length === 3 &&
      iv.args[0] === "update" &&
      iv.args[1] === "crmback-1a2" &&
      iv.args[2] === "--claim",
  );
  assert.ok(upd, `expected routed update; got ${JSON.stringify(invocationsWithCwd())}`);
  assert.equal(upd.cwd, backendDir, "claim re-assert must run in the owning repo");
  assert.equal(s.emitted.length, 1);
  assert.equal(s.emitted.at(-1), "beads:changed");
});

test("umbrella: gate_resolve resolves, lists dependents, closes none when dep list empty, one emit", async () => {
  const s = await openSession("umbrella", projDir);
  const before = s.emitted.length;
  resetLog();
  await s.byName.get("beads_gate_resolve").execute("c", { id: "crmback-g1" });
  findInvocation(["gate", "resolve", "crmback-g1"]);
  findInvocation(["dep", "list", "crmback-g1", "--direction", "up", "--json"]);
  // no canned dependents for crmback-g1 -> no gated step to close, no redundant gate close
  assertNoInvocation(["close", "crmback-g1"]);
  assert.equal(s.emitted.length, before + 1);
});

test("umbrella: read tools never emit beads:changed", async () => {
  const s = await openSession("umbrella", projDir);
  const names = [
    ["beads_ready", { limit: 5 }],
    ["beads_list", { status: "open" }],
    ["beads_show", { id: "crmback-1a2" }],
    ["beads_deps", { ids: "crmback-1a2" }],
    ["beads_mol_show", { id: "crmback-m1" }],
    ["beads_mol_current", { id: "crmback-m1" }],
    ["beads_mol_ready", { id: "crmback-m1" }],
  ];
  for (const [name, params] of names) {
    resetLog();
    const r = await s.byName.get(name).execute("c", params);
    assert.ok(okResult(r), `${name} failed: ${JSON.stringify(r)}`);
    assert.equal(s.emitted.length, 0, `${name} must not emit beads:changed`);
  }
});

test("umbrella: reopen accumulates cross-repo failures and still reopens the rest", async () => {
  const s = await openSession("umbrella", projDir);
  resetLog();
  const r = await s.byName.get("beads_reopen").execute("c", { ids: "crmback-fail umb-1" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /reopened umb-1/);
  assert.match(text, /bd reopen failed for crmback-fail/);
});

test("umbrella: mol_pour without a repo reports the pour-specific aggregate error", async () => {
  const s = await openSession("umbrella", projDir);
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "f" });
  assert.match(r?.content?.[0]?.text ?? "", /cannot pour in the umbrella aggregate/);
});

test("single-repo: bulk dep wiring failure reports the minted ids", async () => {
  const s = await openSession("single", repoDir);
  process.env.FAKE_BD_DEP_FAIL = "1";
  try {
    resetLog();
    const r = await s.byName.get("beads_create_list").execute("c", {
      parent: "proj-m1-imp",
      gate: { title: "Plan reviewed / ready to execute", description: "constraints", reason: "Plan approval" },
      tasks: [{ title: "Task 1: setup", description: "d1" }],
    });
    const text = r?.content?.[0]?.text ?? "";
    assert.match(text, /bulk wiring failed/);
    assert.match(text, /proj-m1-imp\.1/); // gate
    assert.match(text, /proj-gate-1/);    // human gate
    assert.match(text, /proj-m1-imp\.2/); // task
  } finally {
    delete process.env.FAKE_BD_DEP_FAIL;
  }
});

test("single-repo: a temp-dir failure during dep wiring still runs afterWrite", async () => {
  const s = await openSession("single", repoDir);
  const prevTmp = process.env.TMPDIR;
  process.env.TMPDIR = join(root, "no-such-tmpdir");
  try {
    resetLog();
    s.emitted.length = 0;
    const r = await s.byName.get("beads_create_list").execute("c", {
      parent: "proj-m1-imp",
      gate: { title: "Plan reviewed / ready to execute", description: "constraints", reason: "Plan approval" },
      tasks: [{ title: "Task 1: setup", description: "d1" }],
    });
    assert.match(r?.content?.[0]?.text ?? "", /bulk wiring failed/);
    assert.equal(s.emitted.filter((e) => e === "beads:changed").length, 1, "afterWrite must still emit");
  } finally {
    process.env.TMPDIR = prevTmp;
  }
});

test("workspaceKey matches the shared golden fixture (pi-beads)", () => {
  const fx = JSON.parse(
    readFileSync(new URL("../../../scripts/fixtures/workspace-key-vectors.json", import.meta.url), "utf8"),
  );
  for (const { path: p, key } of fx) assert.equal(workspaceKey(p), key, `key for ${p}`);
  // trailing slash + surrounding whitespace normalise to the same key
  assert.equal(workspaceKey("  /Users/me/repo/  "), "35696fd2bb77");
});

test("single-repo: beads_mol_pour stamps ws:<key> on the root only", async () => {
  // Open in a cwd that differs from the owning repo dir (the `where` stub still
  // resolves `workspace` to repoDir's .beads). This fails if the key were ever
  // derived from `repo` instead of the session's activeCwd.
  const s = await openSession("single-dashed", workspace);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(workspace)}`]);
  assertNoInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(repoDir)}`]);
  // ws: is WRITTEN exactly once, and never on a step id. (The pour guard also READS a
  // ws:<key> label via `bd list --type molecule --label ws:...`, so count updates only.)
  assert.equal(
    invocations().filter((inv) => inv[0] === "update" && inv.some((a) => a.startsWith("ws:"))).length,
    1,
  );
  assert.equal(invocations().filter((inv) => inv[0] === "update").length, 16);
});

test("single-repo: beads_mol_pour still succeeds when the ws label write fails", async () => {
  const s = await openSession("ws-fail", repoDir);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.match(r.content[0].text, /ws label: FAILED/);
  assert.equal(
    invocations().filter((inv) => inv[0] === "update" && inv.some((a) => a.startsWith("step:"))).length,
    15,
    "step labels still applied",
  );
});

// The `ws:` key names the CHECKOUT, not whatever directory the session happens to sit in: the pour
// guard compares `ws:<key>` labels across runs, so the key must be the same in every subdirectory of
// a checkout and stable from one run to the next (a path, never a branch).
//
// The checkout used here is a real non-colocated jj repo: a git-only probe answers nothing there, so
// the old `git rev-parse --show-toplevel` fell back to the cwd and keyed the subdirectory.
test("single-repo: the ws: key is the checkout root, in a jj checkout too", async () => {
  if (jj.version === undefined) {
    console.log("SKIP: jj not installed - the jj workspace key needs the real jj");
    return;
  }
  // Under `workspace`, so the fixture's topology answers this cwd exactly as it answers a
  // subdirectory of the workspace (bd resolves the DB from the cwd, which is the shape under test).
  mkdirSync(join(workspace, "jjrepo", "sub"), { recursive: true });
  const jjRoot = realpathSync(join(workspace, "jjrepo"));
  const jjSub = join(jjRoot, "sub");
  execFileSync("jj", ["git", "init", "--no-colocate", jjRoot], { stdio: "ignore" });

  const s = await openSession("single-dashed", jjSub);
  resetLog();
  const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
  assert.ok(okResult(r), JSON.stringify(r));
  findInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(jjRoot)}`]);
  assertNoInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(jjSub)}`]);
});

// The probe reads the root and nothing else. `detect` answers it with the two root probes; the
// `status` call this used to make also read the branch, the dirty diff and the workspace list, and
// threw all three away. A `jj` that answers `workspace root` and wedges on `diff` is therefore a
// pour that still keys the checkout — the reads it does not need are the ones that would have hung.
test("single-repo: the ws: key does not pay for reads it discards", async () => {
  mkdirSync(join(workspace, "jjroot", "sub"), { recursive: true });
  const jjRoot = realpathSync(join(workspace, "jjroot"));
  execFileSync("jj", ["git", "init", "--colocate", jjRoot], { stdio: "ignore" });

  // A jj that answers the root probe and sleeps on everything else — `diff` above all, which is
  // where a `status`-based key would have spent its deadline.
  const shimDir = join(root, "root-only-bin");
  mkdirSync(shimDir, { recursive: true });
  writeFileSync(
    join(shimDir, "jj"),
    `#!/bin/sh\nif [ "$1" = "workspace" ] && [ "$2" = "root" ]; then echo "${jjRoot}"; exit 0; fi\n` +
      "exec sleep 60\n",
    { mode: 0o755 },
  );
  const prevPath = process.env.PATH;
  process.env.PATH = `${shimDir}${delimiter}${prevPath}`;
  try {
    const s = await openSession("single-dashed", join(jjRoot, "sub"));
    resetLog();
    const started = Date.now();
    const r = await s.byName.get("beads_mol_pour").execute("c", { proto: "superpowers-workflow", vars: "topic=x" });
    const elapsed = Date.now() - started;
    assert.ok(okResult(r), JSON.stringify(r));
    assert.ok(elapsed < 3000, `the pour waited ${elapsed} ms: the key must not read what it discards`);
    findInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(jjRoot)}`]);
  } finally {
    process.env.PATH = prevPath;
  }
});

// A probe that never answers must not become a hung tool. The single `git rev-parse` this key used
// to come from was bounded at five seconds; `detect` runs more than one subprocess on the same
// question, so the bound goes on the exec. A `jj` that hangs therefore costs the pour a fallback to
// the session's directory, not the session.
test("single-repo: a wedged jj probe is bounded, so a pour still completes", async () => {
  // Run from a SUBDIRECTORY of the repo, not from the repo root: from the root the fallback key
  // and the root key are the same string, so a probe that never answered and a probe that answered
  // `root` would produce the same label and this test could not tell them apart.
  mkdirSync(join(repoDir, "sub"), { recursive: true });
  // `exec` so the shell is replaced by the sleep: the timeout kills the process it started, and no
  // stray child outlives the test.
  const slowDir = join(root, "slow-bin");
  mkdirSync(slowDir, { recursive: true });
  writeFileSync(join(slowDir, "jj"), "#!/bin/sh\nexec sleep 60\n", { mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = `${slowDir}${delimiter}${prevPath}`;
  try {
    const s = await openSession("single", join(repoDir, "sub"));
    resetLog();
    const started = Date.now();
    const r = await s.byName.get("beads_mol_pour").execute("c", {
      proto: "superpowers-workflow",
      vars: "topic=x",
    });
    const elapsed = Date.now() - started;
    assert.ok(okResult(r), JSON.stringify(r));
    // The probe's own bound is five seconds; the ceiling is the pour around it, not a second
    // budget for the probe. A wedged binary can only ever cost this much, and a hang would blow
    // past it by an order of magnitude rather than by a little.
    assert.ok(elapsed < 15000, `the pour waited ${elapsed} ms on a wedged jj: the probe must be bounded`);
    // A timeout is a failed probe, not an empty answer: no root is claimed, so the key is the
    // directory the session stands in — and that is now a different string from the checkout root.
    findInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(join(repoDir, "sub"))}`]);
    assertNoInvocation(["update", "proj-m1", "--add-label", `ws:${workspaceKey(repoDir)}`]);
  } finally {
    process.env.PATH = prevPath;
  }
});

// ---------------------------------------------------------------------------
// D — a listing is an index, not a body
//
// Measured 2026-10-22: the structured payload of four ready issues was 9,460
// chars against 446 for the fmtRows digest, with `description` 80% of it — and
// codemode is the only surface these tools have, so 45 list reads came back
// truncated. beads_show stays the one tool that returns a body.
// ---------------------------------------------------------------------------
const withEnv = async (kv, fn) => {
  const prev = kv.map(([k]) => [k, process.env[k]]);
  for (const [k, v] of kv) process.env[k] = v;
  try {
    return await fn();
  } finally {
    for (const [k, v] of prev) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
};

test("single-repo: beads_list returns an index — no description in the payload", async () => {
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_LIST_BODY", "1"]], () =>
    s.byName.get("beads_list").execute("c", {}),
  );
  assert.ok(okResult(r), JSON.stringify(r));
  const issues = r.structuredContent.issues;
  assert.equal(issues.length, 2);
  for (const i of issues) {
    assert.ok(!("description" in i), `description must be stripped: ${JSON.stringify(i)}`);
    assert.ok(i.id && i.title, "the index still carries the row facts");
  }
  // the digest half is unchanged: the index is what a listing is for
  assert.match(r.content[0].text, /proj-body1 P1 \[open\] First/);
});

test("single-repo: beads_ready returns an index — no description in the payload", async () => {
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_READY_BODY", "1"]], () =>
    s.byName.get("beads_ready").execute("c", {}),
  );
  assert.ok(okResult(r), JSON.stringify(r));
  for (const i of r.structuredContent.issues) {
    assert.ok(!("description" in i), `description must be stripped: ${JSON.stringify(i)}`);
  }
});

test("single-repo: beads_stale returns an index too", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_stale").execute("c", {});
  assert.ok(okResult(r), JSON.stringify(r));
  for (const i of r.structuredContent.issues) {
    assert.ok(!("description" in i), `description must be stripped: ${JSON.stringify(i)}`);
  }
});

test("single-repo: beads_show still returns the body", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_show").execute("c", { id: "proj-desc-keep", full: true });
  assert.ok(okResult(r), JSON.stringify(r));
  assert.equal(r.structuredContent.issue.description, "FULL BODY");
});

// ---------------------------------------------------------------------------
// F — a close refusal states what is legal
//
// bd refuses with "cannot close blocked issue: X is blocked by [Y] (use --force
// to override)" and relays it verbatim today. This tool has no force parameter
// (deliberately: forcing a molecule step breaks the gate chain), so the hint was
// an instruction the caller could not follow — 83 refusals, 11 retried as-is and
// 4 shelling out to `bd close --force`.
// ---------------------------------------------------------------------------
test("single-repo: a blocked close names the blockers and the legal moves, never --force", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-blocked" });
  const text = r.content[0].text;
  assert.match(text, /blocked: proj-blocked by proj-gate1/);
  assert.match(text, /beads_undep/);
  assert.match(text, /beads_deps/);
  // the remedy must show the ARG SHAPE with the blocker's own id: beads_gate_resolve takes the
  // gate id, and a bare tool name here is how a refusal sends a model into a second failure loop.
  assert.match(text, /beads_gate_resolve\(\{ id: "proj-gate1" \}\)/);
  assert.match(text, /beads_deps\(\{ ids: "<blocker>" \}\)/);
  assert.ok(!/--force/.test(text), `must not advertise a flag the tool cannot pass: ${text}`);
  assert.ok(!/^closed /m.test(text), "nothing was closed, so nothing may claim to be");
});

test("single-repo: a mixed batch reports the closed id AND the blocked one", async () => {
  // bd closes what it can and exits non-zero for the rest, printing the success
  // on stdout. The loop used to discard that half and call the batch a failure.
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_CLOSE_MIXED", "1"]], () =>
    s.byName.get("beads_close").execute("c", { ids: "proj-ok proj-blocked" }),
  );
  const text = r.content[0].text;
  assert.match(text, /^closed proj-ok/);
  assert.match(text, /blocked: proj-blocked by proj-gate1/);
  assert.ok(!/--force/.test(text), `must not advertise --force: ${text}`);
  // A partial close is still a write: the id reported closed must have emitted the change event,
  // or the aggregate never hears about it and the report disagrees with the tooling.
  assert.equal(s.emitted.at(-1), "beads:changed");
  // and the blocked id must not also be named as a failed close of the whole batch
  assert.ok(!/bd close failed for [^:]*proj-ok/.test(text), `closed id named as failed: ${text}`);
});

test("single-repo: a batch failing both ways reports the blocked refusal and the other error", async () => {
  // One id is refused for an open blocker (handled by the remedy clause) while another
  // fails for an unrelated reason. The blocked branch used to print only the refusals,
  // so the second id's stderr — the only explanation the caller has — was dropped.
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_CLOSE_BOTH", "1"]], () =>
    s.byName.get("beads_close").execute("c", { ids: "proj-blocked proj-missing" }),
  );
  const text = r.content[0].text;
  assert.match(text, /blocked: proj-blocked by proj-gate1/);
  assert.match(text, /bd close also failed for proj-missing: [\s\S]*issue not found/);
  assert.ok(!/--force/.test(text), `must not advertise --force: ${text}`);
  // the refused id must not also be listed as an unrelated failure
  assert.ok(!/also failed for [^:]*proj-blocked/.test(text), `refused id re-reported: ${text}`);
  // ... and the stderr line that refusal already produced must not be echoed inside the
  // "also failed" clause: it names proj-blocked, so appending it wholesale reads as if the
  // OTHER id (proj-missing) were the blocked one.
  const alsoClause = text.split("bd close also failed for")[1] ?? "";
  assert.ok(alsoClause, `expected an also-failed clause: ${text}`);
  assert.doesNotMatch(
    alsoClause,
    /is blocked by/,
    `the appended clause must not echo the blocked-refusal line: ${text}`
  );
  assert.doesNotMatch(alsoClause, /cannot close blocked issue/, `refusal line echoed: ${text}`);
  // the blocked refusal itself stays whole in the clause that owns it
  assert.match(text, /^blocked: .*proj-blocked by proj-gate1\.$/m);
});

// Every blocker gets its own legal move. Gates are resolved with beads_gate_resolve,
// plain steps are closed first — and the caller cannot tell which is which from an id, so
// each one must carry both calls rather than one generic sentence for the batch.
test("single-repo: a blocked close names a legal call for the blocker id", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-blocked", reason: "done" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /blocked: proj-blocked by proj-gate1/);
  assert.match(text, /beads_gate_resolve\(\{ id: "proj-gate1" \}\)/);
  assert.match(text, /beads_close\(\{ ids: "proj-gate1" \}\)/);
  assert.ok(!/--force/.test(text));
});

test("single-repo: every blocker of a multiply-blocked close is named", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-blocked-two", reason: "done" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /proj-step0 — beads_gate_resolve\(\{ id: "proj-step0" \}\)/);
  assert.match(text, /proj-gate1 — beads_gate_resolve\(\{ id: "proj-gate1" \}\)/);
  assert.match(text, /beads_close\(\{ ids: "proj-step0" \}\)/);
  assert.ok(!/--force/.test(text));
});

test("single-repo: two refused ids in one batch get one remedy line each", async () => {
  // One line per refused id. A single line for the batch passes every one-refusal test
  // while leaving the second blocked id with no move at all.
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_CLOSE_TWO", "1"]], () =>
    s.byName.get("beads_close").execute("c", { ids: "proj-blocked proj-blocked-two" }),
  );
  const text = r.content[0].text;
  assert.match(text, /^ {2}- proj-blocked: /m, `no remedy line for proj-blocked: ${text}`);
  assert.match(text, /^ {2}- proj-blocked-two: /m, `no remedy line for proj-blocked-two: ${text}`);
  // and each line carries that id's own blockers
  assert.match(text, /^ {2}- proj-blocked: proj-gate1 — beads_gate_resolve/m, text);
  assert.match(text, /^ {2}- proj-blocked-two: proj-gate1 — beads_gate_resolve/m, text);
  assert.ok(!/--force/.test(text), `must not advertise --force: ${text}`);
});

test("single-repo: a refusal with no parsed blocker says where to look instead", async () => {
  // bd can print an empty blocker list. Rendering it produced `- X is blocked by : ` /
  // `blocked: X by .` — a clause with nothing after it, which is the shape this fix
  // exists to delete. The caller gets a lookup instruction instead.
  const s = await openSession("single", repoDir);
  const r = await withEnv([["FAKE_BD_CLOSE_EMPTY", "1"]], () =>
    s.byName.get("beads_close").execute("c", { ids: "proj-blocked" }),
  );
  const text = r.content[0].text;
  assert.match(text, /blocked: proj-blocked\./, `dangling summary: ${text}`);
  assert.match(text, /^ {2}- proj-blocked: .*beads_deps\(\{ ids: "proj-blocked" \}\)/m, text);
  assert.doesNotMatch(text, /is blocked by\s*:/, `dangling clause: ${text}`);
  assert.doesNotMatch(text, /by \./, `dangling summary clause: ${text}`);
});

test("single-repo: the blocker list is stated once, not repeated per id and per line", async () => {
  // `blocked: X by A, B.` already names them; a per-id line repeating "X is blocked by A, B"
  // says the same thing twice and buries the move it was there to deliver.
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-blocked-two" });
  const text = r.content[0].text;
  assert.doesNotMatch(text, /is blocked by/, `the blocker list is repeated: ${text}`);
  // the list appears in the summary line and nowhere else
  assert.equal(
    (text.match(/proj-gate1, proj-step0/g) ?? []).length,
    1,
    `the blocker list must be stated once: ${text}`
  );
});

test("single-repo: the refusal names beads_show for the blocker's type, and shapes beads_undep", async () => {
  // beads_deps' text digest carries no issue_type (only its structured payload does), so it
  // cannot answer "gate or plain step?". beads_undep deletes a gate edge, so it is offered
  // last, with its argument shape, and only for a dependency that is actually wrong.
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_close").execute("c", { ids: "proj-blocked" });
  const text = r.content[0].text;
  const lines = text.split("\n");
  assert.ok(
    lines.some((l) => /beads_show\(\{ id: "<blocker>" \}\)/.test(l)),
    `beads_show must be named alongside beads_deps: ${text}`
  );
  const undepLine = lines.find((l) => l.includes("beads_undep")) ?? "";
  assert.match(
    undepLine,
    /beads_undep\(\{ issue, blocker \}\) only when the dependency itself is wrong/,
    `beads_undep must be demoted and carry its arg shape: ${text}`
  );
  assert.ok(
    !/^ {2}- /.test(undepLine),
    `beads_undep must not sit at the same level as the primary moves: ${text}`
  );
});

// ---------------------------------------------------------------------------
// unknown-repo messages name the source they consulted (rkdep.8b)
// ---------------------------------------------------------------------------
// `unknown repo 'x' (known: )` names nothing: with an empty registry — the single-repo
// normal case — the caller has nothing to act on. The message now states where the repo
// registry came from and, when it is empty, the one repo that does exist.
test("single-repo: an unknown repo names the source and the one repo that exists", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_create").execute("c", { title: "t", repo: "nope" });
  const text = r?.content?.[0]?.text ?? "";
  assert.match(text, /unknown repo 'nope'/, text);
  assert.match(text, /known repos: none/, text);
  assert.match(text, /single-repo mode has one repo: repo/, text);
  assert.match(text, /upward walk from session cwd/, text);
  assert.doesNotMatch(text, /\(known: \)/, "the empty-known-list form must be gone");
});

test("umbrella: an unknown repo lists the known repos and the umbrella source", async () => {
  const s = await openSession("umbrella", projDir);
  const r = await s.byName.get("beads_create").execute("c", { title: "t", repo: "nope" });
  const text = r?.content?.[0]?.text ?? "";
  // Pinned whole, source clause included: /umbrella/ alone is satisfied by the known-repo
  // list, so it could not catch the source sentence going missing or changing shape.
  const expected =
    "unknown repo 'nope' — known repos: umbrella, backend, crmback, umb. " +
    `Resolved from the upward walk from session cwd ${projDir}.`;
  assert.equal(text, expected);
});

test("single-repo: every repo-taking tool emits the one unknown-repo text", async () => {
  // The message was built inline at three call sites, which is the same defect in another
  // form: a caller retrying in a different tool got a different answer. Pin one text —
  // including for a padded name, whose untrimmed form used to reach two of the three
  // sites verbatim (`unknown repo ' nope '`), so the tools disagreed again.
  const s = await openSession("single", repoDir);
  for (const supplied of ["nope", "  nope  "]) {
    const texts = [];
    for (const name of ["beads_create", "beads_ready", "beads_list"]) {
      const params = name === "beads_create" ? { title: "t", repo: supplied } : { repo: supplied };
      const r = await s.byName.get(name).execute("c", params);
      texts.push(r?.content?.[0]?.text ?? "");
    }
    const expected =
      `unknown repo '${supplied.trim()}' — known repos: none (single-repo mode has one repo: repo). ` +
      `Resolved from the upward walk from session cwd ${repoDir}.`;
    assert.deepEqual(texts, [expected, expected, expected]);
  }
});

test("env-root: an unknown repo names PI_BEADS_ROOT as the source it consulted", async () => {
  // Both a plain and an un-normalised (trailing-slash) value must name the same path: the
  // message reports the root resolution actually consulted, not the raw env string.
  for (const raw of [envRootDir, envRootDir + "/"]) {
    process.env.PI_BEADS_ROOT = raw;
    try {
      const s = await openSession("env-root", envRootDir);
      const r = await s.byName.get("beads_create").execute("c", { title: "t", repo: "nope" });
      const text = r?.content?.[0]?.text ?? "";
      assert.match(text, /unknown repo 'nope'/, text);
      assert.match(text, /known repos: .*env-root/, text);
      assert.ok(
        text.includes(`Resolved from PI_BEADS_ROOT=${envRootDir}.`),
        `the message must name the resolved env-var root (${raw} -> ${envRootDir}): ${text}`,
      );
      assert.ok(!/upward walk/.test(text), `PI_BEADS_ROOT was set, so the cwd walk is not the source: ${text}`);
    } finally {
      delete process.env.PI_BEADS_ROOT;
    }
  }
});

// ---------------------------------------------------------------------------
// every `unknown repo for id 'x'` message is the same message as `unknown repo 'x'`
// ---------------------------------------------------------------------------
// Four id-routing sites built their own text — `unknown repo for id 'X' (known prefixes: pi-rex)`
// — which degrades to nothing useful when prefix sampling failed and names no source at all.
// A live instance during the load smoke: a model mis-parsed an id and was told
// `unknown repo for id 'Status:' (known prefixes: pi-rex)`. The id family now renders through
// the one helper, so the two kinds differ only in their head and share the source-and-known tail.
test("single-repo: an unrouteable id names the source and the one repo that exists", async () => {
  const s = await openSession("single", repoDir);
  const r = await s.byName.get("beads_update").execute("c", { id: "nope-1", status: "open" });
  const text = r?.content?.[0]?.text ?? "";
  assert.equal(
    text,
    `unknown repo for id 'nope-1' — known repos: none (single-repo mode has one repo: repo). ` +
      `Resolved from the upward walk from session cwd ${repoDir}.`,
  );
  assert.doesNotMatch(text, /known prefixes/, "the degraded prefix list must be gone");
});

test("single-repo: the repo and id kinds differ only in their head", async () => {
  // Both kinds go through the shared helper, so the tail (known repos + source) must be
  // byte-identical while the head names what the caller actually supplied: a repo name or
  // an id. Comparing the two live texts is the closest a black-box suite gets to the
  // helper's own branch, and it fails if either kind re-grows its own sentence.
  const s = await openSession("single", repoDir);
  const repoText =
    (await s.byName.get("beads_create").execute("c", { title: "t", repo: "nope" }))?.content?.[0]?.text ?? "";
  const idText =
    (await s.byName.get("beads_comment").execute("c", { id: "nope-1", text: "x" }))?.content?.[0]?.text ?? "";
  const tail = ` — known repos: none (single-repo mode has one repo: repo). Resolved from the upward walk from session cwd ${repoDir}.`;
  assert.equal(repoText, `unknown repo 'nope'${tail}`);
  assert.equal(idText, `unknown repo for id 'nope-1'${tail}`);
  assert.notEqual(repoText, idText, "the two kinds must not render the same head");
  assert.ok(repoText.endsWith(tail) && idText.endsWith(tail), "both kinds must share the tail");
});

test("single-repo: every id-routing tool emits the one unknown-id text", async () => {
  // The id family was built inline at four-plus sites, so the same typo got a different
  // answer from beads_update than from beads_comment. Pin ONE text across every tool that
  // routes by id prefix, including the padded id that used to reach the sites verbatim.
  const s = await openSession("single", repoDir);
  const cases = [
    ["beads_update", { id: "nope-1", status: "open" }],
    ["beads_close", { ids: "nope-1" }],
    ["beads_reopen", { ids: "nope-1" }],
    ["beads_promote", { id: "nope-1" }],
    ["beads_gate_create", { blocks: "nope-1" }],
    ["beads_gate_resolve", { id: "nope-1" }],
    ["beads_dep", { issue: "nope-1", blocker: "proj-1a2" }],
    ["beads_undep", { issue: "nope-1", blocker: "proj-1a2" }],
    ["beads_comment", { id: "nope-1", text: "x" }],
    ["beads_create_list", { parent: "nope-1", tasks: [{ title: "T1" }] }],
  ];
  for (const supplied of ["nope-1", "  nope-1  "]) {
    const expected =
      `unknown repo for id '${supplied.trim()}' — known repos: none (single-repo mode has one repo: repo). ` +
      `Resolved from the upward walk from session cwd ${repoDir}.`;
    resetLog();
    const texts = [];
    for (const [name, params] of cases) {
      const actual = { ...params };
      for (const key of ["id", "ids", "blocks", "parent"])
        if (actual[key] !== undefined) actual[key] = supplied;
      if (actual.issue !== undefined) actual.issue = supplied;
      const r = await s.byName.get(name).execute("c", actual);
      texts.push(`${name}: ${r?.content?.[0]?.text ?? ""}`);
    }
    for (const line of texts)
      assert.equal(line, `${line.slice(0, line.indexOf(": "))}: ${expected}`, line);
    assert.equal(invocations().length, 0, "an unrouteable id must not shell out to bd");
  }
});


// ---------------------------------------------------------------------------
// run everything (all test() registrations above must complete first)
// ---------------------------------------------------------------------------
await run();
