// Counting assertions for the pane tests.
//
// Each pane test is a plain script with no runner of its own, so a file that asserted nothing at
// all exits 0 exactly like a file that asserted sixty things. Counting the checks lets every file
// end with one line that says how much it really verified - "pane-layout: 14 assertions passed"
// and not a bare "passed" that a gutted file would also print.
//
// The wrapper is a proxy over `node:assert`: every method still behaves exactly as it did, it
// just adds one to the count first. Calls that are not methods (`assert.strict`, …) pass through.
export function countAssertions(nodeAssert) {
  let count = 0;
  const counted = new Proxy(nodeAssert, {
    get(target, prop) {
      const value = Reflect.get(target, prop);
      if (typeof value !== "function") return value;
      return (...args) => {
        count += 1;
        return value.apply(target, args);
      };
    },
  });
  return { assert: counted, assertions: () => count };
}
