// Modality detection: does a subagent run as a real `pi` process in a Rex pane,
// or as the in-process SDK session that has always run it?
//
// This sits on the spawn path, not at extension load, so the 1500 ms ceiling
// below is a cost a user can feel. Three questions, cheapest first: are the
// environment markers there, is anyone watching (a terminal), and does the Rex
// server answer. The last one costs a subprocess, so it is asked last and only
// once per process (`rexPaneDecision` memoizes a success).
//
// A "no" is not one answer but four, and they mean different things. Outside Rex,
// and with panes switched off, in-process is the ordinary modality and a spawn
// says nothing about it. Inside Rex, a probe that did not answer and a settings
// file that could not be read are failures: the caller has to be able to say so
// rather than let the run quietly take the in-process path, which is why
// `decideRexPanes` names its reason instead of returning a bare boolean.

import { spawn } from "node:child_process";
import { memoizeSuccess } from "../memo.js";
// `RexPanesSetting` is declared in settings.ts, beside the key that holds it, and
// re-exported here so callers that already import it from the detector keep
// working. `loadSettings` is the only value this module takes from there, so the
// layering runs one way: settings.ts knows nothing about Rex.
import { loadSettings, type RexPanesSetting } from "../settings.js";

export type { RexPanesSetting };

/**
 * How long `rex whoami --json` gets. One subprocess round trip to a local
 * server answers in tens of milliseconds; 1500 ms is the point past which the
 * probe has not answered, so the spawn is told `probe-failed` rather than left
 * waiting on a server that is not going to reply.
 */
export const DEFAULT_REX_PROBE_TIMEOUT_MS = 1500;

/**
 * How much of the probe's stdout is kept. `whoami --json` answers in a few
 * hundred bytes, so anything past this is not the answer: the body is dropped
 * and the shape check rejects whatever survived. The 1500 ms ceiling is a bound
 * on time, not on memory, and a CLI chattering for a second and a half must not
 * be able to grow this string without limit.
 */
const MAX_PROBE_STDOUT_LENGTH = 64 * 1024;

/** Everything detection reads, injected so the matrix is testable without a Rex server. */
export interface RexDetectDeps {
  env: NodeJS.ProcessEnv;
  isTTY: boolean;
  setting: RexPanesSetting | undefined;
  probe: () => Promise<boolean>;
}

/**
 * What detection decided, and — when it decided no — why.
 *
 * The two "no"s that are decisions are answered with `undefined` by every
 * caller, because in-process is the ordinary modality there. The other two are
 * failures: Rex is here, panes are wanted, and something did not answer. Nothing
 * above this module can tell them apart from a boolean, which is exactly how the
 * silent downgrade to in-process survived.
 *
 * `settings-unreadable` is a reason here but not a member of `RexDetectDeps`: a
 * settings file that could not be read never reaches detection, it replaces it
 * (see `askTheEnvironment`).
 */
export type RexPaneDecision =
  | { panes: true }
  | { panes: false; reason: "outside-rex" | "setting-off" | "settings-unreadable" | "probe-failed" };

/**
 * Should this process run subagents in Rex panes, and if not, why not?
 *
 * The checks are ordered cheapest-first and short-circuit before the probe,
 * which costs a subprocess. The order is also the precedence: a process with no
 * markers is outside Rex whatever its settings file says, and a setting of
 * "off" is the user's decision whatever the server would answer.
 */
export async function decideRexPanes(deps: RexDetectDeps): Promise<RexPaneDecision> {
  if (!rexTerminalMarkers(deps.env, deps.isTTY)) return { panes: false, reason: "outside-rex" };
  if (deps.setting === "off") return { panes: false, reason: "setting-off" };
  const answered = await settleWithin(deps.probe, DEFAULT_REX_PROBE_TIMEOUT_MS);
  return answered ? { panes: true } : { panes: false, reason: "probe-failed" };
}

/**
 * Should this process run subagents in Rex panes?
 *
 * The boolean view of `decideRexPanes`. Nothing in `src/` asks it any more: the
 * spawn path needs the reason, and asking only for the boolean is how the silent
 * downgrade happened. It is kept deliberately, because the signature is part of
 * this module's contract — the eight-row detection table in
 * `test/rex-detect.test.ts` is written against it, and the task that wants the
 * boolean question back (an in-process caller that genuinely has nothing to say
 * about a "no") should have one honest way to ask it rather than re-deriving
 * `.panes` or, worse, re-implementing the matrix.
 */
export async function detectRexPanes(deps: RexDetectDeps): Promise<boolean> {
  return (await decideRexPanes(deps)).panes;
}

/**
 * The cheap half of detection: everything answerable without a subprocess.
 *
 * Exported because the spawn path can use it to skip the whole question. A
 * caller that gets `false` here knows there is no pane to be had, synchronously,
 * so a spawn outside Rex does not have to wait on a promise to learn it is
 * running in-process — which keeps the manager's timing exactly as it was for
 * every session that is not inside Rex.
 */
export function rexTerminalMarkers(
  env: NodeJS.ProcessEnv = process.env,
  isTTY: boolean = process.stdout.isTTY === true,
): boolean {
  // A child `pi` launched in a pane inherits REX_BLOCK and its own TTY, so
  // without this marker every child would try to spawn panes of its own.
  // `index.ts` sets it on the pane child and the child mode deletes it, so its
  // presence means "I am already somebody's subagent".
  if (env.PI_SUBAGENTS_CHILD_SPEC) return false;
  // REX_BLOCK is the one marker Rex sets on a terminal it opens, and it is the
  // whole question this function is asked: it names the pane, and Rex answers
  // which session holds that pane (`pane-target.ts` asks, through `block
  // inspect`). REX_SESSION was required here too and must not be: Rex
  // 0.1.0-preview.26 stopped exporting it, and gating on a marker the server no
  // longer sets turned every spawn inside Rex into a silent in-process run.
  // Empty counts as absent: `REX_BLOCK=` in a wrapper script is not a pane.
  if (!env.REX_BLOCK) return false;
  // A print-mode or RPC-driven parent has nobody watching capsules and may exit
  // mid-run, leaving an orphan pane behind.
  return isTTY;
}

/**
 * Run the probe, but never let it outlive the ceiling or reject. The probe
 * bounds its own child; this bounds the probe, so a future implementation that
 * forgets to cannot hang a spawn.
 */
function settleWithin(probe: () => Promise<boolean>, timeoutMs: number): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    // unref: a probe that answers instantly must not hold the process open for
    // the rest of the window.
    const timer = setTimeout(() => finish(false), timeoutMs);
    timer.unref();
    let pending: Promise<boolean>;
    try {
      pending = probe();
    } catch {
      finish(false);
      return;
    }
    pending.then(finish, () => finish(false));
  });
}

/**
 * Ask the Rex server, through its CLI, whether there is one to answer.
 *
 * `rex whoami --json` exits non-zero when no server is listening, so exit status
 * carries the answer; the body is parsed only to reject a CLI that exits 0 while
 * printing something that is not whoami JSON. A missing `rex` (spawn ENOENT) and
 * a CLI that hangs are both `false`: `spawn`'s own timeout kills the child, so
 * nothing is left running behind a `false`.
 */
export function rexProbe(timeoutMs: number = DEFAULT_REX_PROBE_TIMEOUT_MS): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    let stdout = "";
    let settled = false;
    const finish = (value: boolean) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const child = spawn("rex", ["whoami", "--json"], {
      // stdin closed so a CLI that would prompt cannot wait on it; stderr
      // ignored because "no server" is an expected answer, not a diagnostic.
      stdio: ["ignore", "pipe", "ignore"],
      timeout: timeoutMs,
      killSignal: "SIGKILL",
    });
    child.stdout?.on("data", (chunk: Buffer) => {
      // Past the cap the body is no longer the answer, so it is not kept — but
      // the listener stays attached: an unread pipe would fill and block the
      // child instead of letting the ceiling kill it.
      if (stdout.length >= MAX_PROBE_STDOUT_LENGTH) return;
      stdout += chunk.toString("utf8");
    });
    child.on("error", () => finish(false));
    // 'close', not 'exit': the whoami JSON arrives on the pipe, and a large
    // enough body can still be draining when the process exits.
    child.on("close", (code) => {
      if (code !== 0) {
        finish(false);
        return;
      }
      try {
        const parsed: unknown = JSON.parse(stdout);
        // An object, not merely parseable: `whoami --json` answers with an
        // object, so `true`, a bare string or an array is some other CLI
        // answering to the same name.
        finish(typeof parsed === "object" && parsed !== null && !Array.isArray(parsed));
      } catch {
        finish(false);
      }
    });
  });
}

// Memoized per process, and only ever a "yes".
//
// Detection runs on the spawn path and costs a subprocess, and a successful
// answer cannot usefully change mid-session: a fan-out whose spawns disagreed on
// the modality would be the one genuinely confusing outcome.
//
// A "no" is deliberately NOT kept. The one that matters is `probe-failed`: the
// probe gives up after 1500 ms, and a server that was busy for a moment must
// cost one spawn, not every spawn until pi restarts. `memoizeSuccess()` is where
// that rule lives, because the pane target asks the same kind of question and
// must fail the same way; `keep` below is this question's half of it.
let decision: (() => Promise<RexPaneDecision>) | undefined;

/**
 * The spawn path's single question, with its reason.
 *
 * A "yes" is memoized for the process; a "no" is answered and forgotten, so the
 * next spawn asks again. Sharing the in-flight promise is what makes the failure
 * path cheap: two spawns in the same tick still cost one probe.
 */
export function rexPaneDecision(cwd: string = process.cwd()): Promise<RexPaneDecision> {
  // Built on first use, because the cwd is: the answer is one per process, so
  // the first spawn's cwd is the one that is asked about, exactly as before.
  decision ??= memoizeSuccess(() => askTheEnvironment(cwd), (answer) => answer.panes);
  return decision();
}

/**
 * The boolean view of the same memoized question, for a caller with nothing to
 * say about a "no". Kept for the same reason as `detectRexPanes`, whose
 * signature it shares: the memoized question is one question, and this is its
 * plainest answer.
 */
export async function rexPanesEnabled(cwd: string = process.cwd()): Promise<boolean> {
  return (await rexPaneDecision(cwd)).panes;
}

/**
 * The detection itself, with the setting read where it can fail.
 *
 * The markers are asked FIRST, and before the settings read. `decideRexPanes`
 * documents that precedence — a process with no markers is outside Rex whatever
 * its settings file says — and this is the module that has to enforce it, not a
 * caller: outside Rex, in-process is the ordinary modality and says nothing, so
 * a settings file nobody can read must not turn this process into a failure to
 * answer about panes it was never going to use.
 *
 * Inside Rex, `loadSettings` throwing (an agent dir pi cannot read, a settings
 * file that vanishes between the stat and the read) is not a "no": it is a
 * failure to answer, so it is reported as its own reason and never probed for —
 * a run that cannot tell whether panes were wanted must not be turned into an
 * in-process run on the quiet.
 */
async function askTheEnvironment(cwd: string): Promise<RexPaneDecision> {
  if (!rexTerminalMarkers()) return { panes: false, reason: "outside-rex" };
  let setting: RexPanesSetting | undefined;
  try {
    setting = loadSettings(cwd).runInRexPanes;
  } catch {
    return { panes: false, reason: "settings-unreadable" };
  }
  return decideRexPanes({
    env: process.env,
    isTTY: process.stdout.isTTY === true,
    setting,
    probe: rexProbe,
  });
}

/** Test seam: drop the memoized answer so a suite can observe detection again. */
export function resetRexDetectionForTests(): void {
  decision = undefined;
}
