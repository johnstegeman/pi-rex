/**
 * The two exec adapters, and the one place a git argv is assembled.
 *
 * Every VCS command in this package goes through an injected `Exec`, so every unit test can
 * answer commands from a table instead of building a real checkout. Two implementations exist:
 * `nodeExec` (real commands, no shell) and `piExec` (the host's exec, for the extension).
 *
 * A non-zero exit is a normal answer here, not an exception: detection asks "is this a git
 * checkout?" by running a command that fails when it is not. Two failures are *not* answers and
 * get their own codes, because conflating them with "the command ran and said no" makes
 * detection take the wrong branch — and a wrong branch means running a mutating command on a
 * checkout whose state was already right.
 */
import { execFile } from "node:child_process";

export type ExecResult = { code: number; stdout: string; stderr: string };

export type Exec = (
  cmd: string,
  argv: string[],
  opts: { cwd: string; timeoutMs?: number },
) => Promise<ExecResult>;

/** A command that ran and was killed at its timeout. */
export const TIMEOUT_EXIT = 124;

/**
 * A command that never ran: the binary is missing (ENOENT), not executable (EACCES), or the
 * spawn failed some other way, so the exit status means nothing. Distinct from
 * `TIMEOUT_EXIT` on purpose — the remedies differ, and detection has to know that the answer
 * "this is not a git checkout" was never actually given.
 */
export const SPAWN_FAILED_EXIT = 127;

/**
 * `execFile` reports a numeric exit code only for a command that exited. A timeout arrives with
 * `killed`/`signal`, and a spawn failure with a string errno — map both to their own code, and
 * keep the error's message for the spawn case, since stderr is empty there and the errno is the
 * only surviving explanation.
 */
function classify(error: { code?: unknown; killed?: boolean; signal?: unknown; message?: string }): {
  code: number;
  stderr?: string;
} {
  if (typeof error.code === "number") return { code: error.code };
  if (error.killed === true || (error.signal !== undefined && error.signal !== null)) {
    return { code: TIMEOUT_EXIT };
  }
  return { code: SPAWN_FAILED_EXIT, stderr: error.message ?? "" };
}

/**
 * Real commands via `node:child_process.execFile` — never a shell, so an argument carrying a
 * space or a quote reaches the VCS as that one argument.
 */
export const nodeExec: Exec = (cmd, argv, opts) =>
  new Promise<ExecResult>((resolve) => {
    execFile(
      cmd,
      argv,
      { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        if (error === null) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        const failure = classify(error as { code?: unknown; killed?: boolean; signal?: unknown; message?: string });
        resolve({
          code: failure.code,
          stdout: stdout ?? "",
          stderr: stderr === undefined || stderr === "" ? (failure.stderr ?? "") : stderr,
        });
      },
    );
  });

/**
 * The host's `pi.exec`, adapted to `Exec`.
 *
 * Two normalizations, both load-bearing: `pi.exec` reports failure in the result (it never
 * rejects) and may omit `stderr`, and a command it kills on timeout comes back with `killed`
 * set and exit code 0 — which would otherwise read as success.
 *
 * The host reports a spawn failure as an ordinary non-zero code, so this adapter cannot tell it
 * apart; only `nodeExec` marks `SPAWN_FAILED_EXIT`.
 */
export function piExec(pi: {
  exec: (
    cmd: string,
    argv: string[],
    opts?: any,
  ) => Promise<{ code: number; stdout: string; stderr?: string; killed?: boolean }>;
}): Exec {
  return async (cmd, argv, opts) => {
    const result = await pi.exec(
      cmd,
      argv,
      // An explicit `timeout: undefined` is not the same as no timeout to every host, so the
      // key is only present when the caller set one.
      opts.timeoutMs === undefined || opts.timeoutMs === null
        ? { cwd: opts.cwd }
        : { cwd: opts.cwd, timeout: opts.timeoutMs },
    );
    return {
      code: result.killed ? TIMEOUT_EXIT : result.code,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
}

/**
 * A git command, spelled with `--no-optional-locks`.
 *
 * Every git invocation in this package goes through here — reads, and the one set of mutations that
 * is git's alone (`worktree add`/`remove`/`prune`, gated on the detected VCS). In a jj checkout git
 * must never mutate, and `--no-optional-locks` also keeps a read from taking the index lock (which
 * in a colocated checkout would contend with jj's own writes). Funnelling every git argv through
 * here is what makes that rule auditable in one place: the mutation gate is the subcommand and the
 * detected VCS, not the flag — the flag only ever suppresses locks git did not need.
 */
export async function gitRead(
  exec: Exec,
  cwd: string,
  argv: string[],
  timeoutMs?: number,
): Promise<ExecResult> {
  return exec(
    "git",
    ["--no-optional-locks", ...argv],
    timeoutMs === undefined || timeoutMs === null ? { cwd } : { cwd, timeoutMs },
  );
}
