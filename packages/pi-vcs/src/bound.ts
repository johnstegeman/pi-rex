/**
 * One deadline wrapper for every caller that puts a bound on pi-vcs.
 *
 * Three packages had grown their own three-line copy of this (`pi-beads`, the molecule widget, and
 * `pi-subagents`' env probe — the last the same three lines with a hardcoded constant), which is
 * three places to get the same two rules wrong. Both rules are here instead:
 *
 *   - **The caller's own bound wins.** A caller that set `timeoutMs` on a call has said what it
 *     wants for that call, and a wrapper that overrode it would be silently ignoring it.
 *   - **The read bound does not cover the conversion.** `detect` runs exactly one mutating command
 *     (`jj git colocation enable`, when a jj checkout is not colocated), and it is not a probe: a
 *     first conversion of a large repository can legitimately take longer than any sensible read
 *     deadline, and killing it mid-write is the one outcome worse than waiting — it leaves a
 *     repository half-converted, which the next call then has to interpret. So the conversion gets
 *     its own deadline (`conversionMs`), and its default is *no deadline at all*.
 *
 * That second rule is why this is not simply a `Promise.race` in each caller: recognising the one
 * mutating command takes knowledge of the module's own commands, and the copy that did not know it
 * would bound a write. Everything else — every probe of every verb — gets `readMs`.
 */
import { COLOCATE_ARGV } from "./detect.ts";
import type { Exec } from "./exec.ts";

/**
 * `exec` with a deadline per call.
 *
 * `readMs` bounds every read. `conversionMs` bounds `jj git colocation enable`, and omitting it
 * leaves that command unbounded on purpose — see the header. Pass a number only if waiting is
 * genuinely worse than a half-converted repository.
 */
export function bounded(exec: Exec, readMs: number, conversionMs?: number): Exec {
  return (cmd, argv, opts) => {
    if (opts.timeoutMs !== undefined) return exec(cmd, argv, opts);
    const timeoutMs = isConversion(cmd, argv) ? conversionMs : readMs;
    return exec(cmd, argv, timeoutMs === undefined ? opts : { ...opts, timeoutMs });
  };
}

/** The one mutating command a read-only verb can run, recognised by the argv the module runs. */
function isConversion(cmd: string, argv: string[]): boolean {
  return cmd === "jj" && argv.length === COLOCATE_ARGV.length && argv.every((arg, i) => arg === COLOCATE_ARGV[i]);
}
