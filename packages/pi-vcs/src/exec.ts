/**
 * The two exec adapters, and the one place a git argv is assembled.
 *
 * Every VCS command in this package goes through an injected `Exec`, so every unit test can
 * answer commands from a table instead of building a real checkout. Two implementations exist:
 * `nodeExec` (real commands, no shell) and `piExec` (the host's exec, for the extension).
 */
import { execFile } from "node:child_process";

export type ExecResult = { code: number; stdout: string; stderr: string };

export type Exec = (
  cmd: string,
  argv: string[],
  opts: { cwd: string; timeoutMs?: number },
) => Promise<ExecResult>;

/** What a command killed by its timeout reports: a failure, never a silent success. */
const TIMEOUT_EXIT = 124;

/**
 * `execFile` reports an exit code only for a command that exited. A timeout, a signal or a
 * spawn failure (ENOENT and friends) carries a string or no code at all — map those to a
 * non-zero code so a caller can never read a killed command as a clean exit.
 */
function exitCode(error: { code?: unknown }): number {
  return typeof error.code === "number" ? error.code : TIMEOUT_EXIT;
}

/**
 * Real commands via `node:child_process.execFile` — never a shell, so an argument carrying a
 * space or a quote reaches the VCS as that one argument.
 *
 * The result is returned rather than thrown: a non-zero exit is a normal answer here, since
 * detection asks "is this a git checkout?" by running a command that fails when it is not.
 */
export const nodeExec: Exec = (cmd, argv, opts) =>
  new Promise<ExecResult>((resolve) => {
    execFile(
      cmd,
      argv,
      { cwd: opts.cwd, timeout: opts.timeoutMs, maxBuffer: 64 * 1024 * 1024, encoding: "utf8" },
      (error, stdout, stderr) => {
        resolve({
          code: error === null ? 0 : exitCode(error as { code?: unknown }),
          stdout: stdout ?? "",
          stderr: stderr ?? "",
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
 */
export function piExec(pi: {
  exec: (
    cmd: string,
    argv: string[],
    opts?: any,
  ) => Promise<{ code: number; stdout: string; stderr?: string; killed?: boolean }>;
}): Exec {
  return async (cmd, argv, opts) => {
    const result = await pi.exec(cmd, argv, { cwd: opts.cwd, timeout: opts.timeoutMs });
    return {
      code: result.killed ? TIMEOUT_EXIT : result.code,
      stdout: result.stdout ?? "",
      stderr: result.stderr ?? "",
    };
  };
}

/**
 * A git command that reads.
 *
 * Every git invocation in this package is a read — in a jj checkout git must never mutate, and
 * `--no-optional-locks` also keeps a read from taking the index lock (which in a colocated
 * checkout would contend with jj's own writes). Funnelling every git argv through here is what
 * makes that rule auditable in one place.
 */
export async function gitRead(exec: Exec, cwd: string, argv: string[]): Promise<ExecResult> {
  return exec("git", ["--no-optional-locks", ...argv], { cwd });
}
