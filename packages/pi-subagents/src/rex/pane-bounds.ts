// The pane's geometry: how big a child's pane is, and where the nth concurrent
// one lands.
//
// A leaf module on purpose. `launcher.ts` builds values with it and
// `pane-lifecycle.ts` executes with it, and neither may be imported here — that
// is part of what keeps those two a single one-way edge (lifecycle -> builders):
// the lifecycle imports the builders, the builders import nothing back, and both
// meet here instead of importing each other.

/**
 * The pane's size and cascade.
 *
 * A pane is created readable and then minimized to a capsule. The creation
 * rectangle stays the pane's bounds for its whole life — minimizing only hides
 * it — so the rectangle has to be a terminal worth un-minimizing into. Given a
 * capsule-sized one, un-minimizing gives the user the prompt line and the status
 * line and nothing else.
 *
 * The pane sits in the right-hand column and each one lands a little lower and
 * a little further right than the last. The stagger is deliberately small — a
 * 0.03 step against a 0.50-tall pane leaves neighbours about 94% overlapping —
 * because separating them is not its job: they are on screen only for the moment
 * before the minimize call, so the offsets only have to read as a cascade while
 * they are. Six fit without leaving the window, so the seventh starts the column
 * again — by then the earlier panes are minimized and overlap costs nothing.
 */
const PANE_ORIGIN: [number, number] = [0.4, 0.05];
const PANE_SIZE: [number, number] = [0.55, 0.5];
const PANE_STACK = 6;
const PANE_STEP_X = 0.008;
const PANE_STEP_Y = 0.03;

/**
 * Where the pane for the nth concurrent subagent of this parent sits, as
 * `[x, y, w, h]` fractions of its window.
 */
export function paneBoundsForIndex(index: number): [number, number, number, number] {
  const lane = (Number.isFinite(index) ? Math.max(0, Math.trunc(index)) : 0) % PANE_STACK;
  return [
    PANE_ORIGIN[0] + lane * PANE_STEP_X,
    PANE_ORIGIN[1] + lane * PANE_STEP_Y,
    PANE_SIZE[0],
    PANE_SIZE[1],
  ];
}
