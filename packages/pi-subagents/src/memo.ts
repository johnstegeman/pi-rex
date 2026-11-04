// The one memoization rule the spawn path depends on, in one place.
//
// Two questions cost a subprocess or a Rex call and are asked on the spawn path:
// whether this process has panes at all (`rex/detect.ts`) and where its pane
// would go (`index.ts`). Both memoize, and both have to answer the same way
// about a failure: it must cost ONE spawn, not every spawn until pi restarts. A
// rejected question is therefore answered and forgotten, and the in-flight
// promise is shared so a fan-out that starts while the work runs pays for it
// once.
//
// Kept here rather than duplicated at the two call sites because the rule is the
// part that has to hold: `test/rex-detect.test.ts` pins it, and both questions
// get that test.

/**
 * Wrap `work` so it is asked at most once per kept answer.
 *
 * A fulfilled value is remembered unless `keep` says otherwise — detection's
 * "no" is an answer it deliberately does not keep (a probe that timed out must
 * not decide the session), while the pane target keeps everything but a
 * failure. A rejection is only ever passed through: the next call asks again.
 *
 * The returned question shares the in-flight promise, and the memo is reassigned
 * before `work()`'s outcome can run, so nothing observes a half-open state: a
 * caller that arrives while the work is running waits on the same promise rather
 * than starting a second one.
 */
export function memoizeSuccess<T>(work: () => Promise<T>, keep: (value: T) => boolean = () => true): () => Promise<T> {
  let memo: Promise<T> | undefined;
  return () => {
    const asked = memo;
    if (asked !== undefined) return asked;
    const pending = work().then(
      (value) => {
        // Runs a microtask after the assignment below, never during it.
        if (!keep(value)) memo = undefined;
        return value;
      },
      (error: unknown) => {
        // A failure is not an answer: dropping it here is what keeps a single
        // unlucky attempt from becoming the process's answer.
        memo = undefined;
        throw error;
      },
    );
    memo = pending;
    return pending;
  };
}
