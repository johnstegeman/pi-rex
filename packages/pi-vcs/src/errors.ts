/**
 * The one error type pi-vcs throws, so a caller can tell "the checkout is not usable" from
 * "a command failed" (a failed probe is a normal answer; a failed verb is an error).
 *
 * `verb` names the operation that gave up, so a message can be acted on without reading a
 * stack trace.
 *
 * `code` names *which* kind of refusal this is, for the callers that must react differently to
 * them rather than print them the same way. Only one code exists so far, and it exists because two
 * very different situations used to be indistinguishable:
 *
 *   - `"no-checkout"` — this directory is neither a git nor a jj checkout. That is an ordinary
 *     fact about the directory ("there is nothing to describe here"), and a consumer that only
 *     decorates something may state it as such.
 *   - everything else — colocation refused, a probe that timed out, a read that could not be
 *     parsed. Those are failures of an attempt to *use* the repository, they carry a remedy, and a
 *     caller may never downgrade one to "no checkout": that is a false statement about the
 *     developer's directory, and the plan forbids degrading those into a quiet mode.
 *
 * Every other verb keeps `code` undefined, so an unmarked `VcsError` keeps the loud reading it had
 * before this field existed. Nothing needs to be exhaustive here: the absence of a code is the
 * answer.
 *
 * Deliberately not a TypeScript parameter property: node runs these `.ts` sources with types
 * stripped only, and a parameter property needs the transformer.
 */
export type VcsErrorCode = "no-checkout";

export class VcsError extends Error {
  readonly verb?: string;
  readonly code?: VcsErrorCode;

  constructor(message: string, verb?: string, code?: VcsErrorCode) {
    super(message);
    this.name = "VcsError";
    this.verb = verb;
    this.code = code;
  }
}
