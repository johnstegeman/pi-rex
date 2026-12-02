/**
 * The one error type pi-vcs throws, so a caller can tell "the checkout is not usable" from
 * "a command failed" (a failed probe is a normal answer; a failed verb is an error).
 *
 * `verb` names the operation that gave up, so a message can be acted on without reading a
 * stack trace.
 *
 * Deliberately not a TypeScript parameter property: node runs these `.ts` sources with types
 * stripped only, and a parameter property needs the transformer.
 */
export class VcsError extends Error {
  readonly verb?: string;

  constructor(message: string, verb?: string) {
    super(message);
    this.name = "VcsError";
    this.verb = verb;
  }
}
