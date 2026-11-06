// How tall should the pane be?
//
// Rex asks a block for a fractional height, and the pane reports how many rows it actually got.
// Those two are affine, not proportional: a layer border or a snapped rect contributes a
// constant, so "ten rows" is not "ten row-fractions" of the window. The owner measures rows at
// two heights and this module solves the line through those two points for the height that
// yields the row count the widget wants - two resize calls, never a search.
//
// Pure arithmetic plus the two defaults. No Rex, no files, no pi: plain ESM with nothing
// outside the language, so the pane program can load it too.
//
// A solved height is clamped into [0.05, 0.95]: outside that band the widget is either
// unreadably short or has swallowed the window, and no measurement glitch should do that.

/** Where the widget pane sits: top right, `[x, y, width, height]` as fractions of the window. */
export const PANE_BOUNDS = [0.63, 0.02, 0.36, 0.35];

/** The widget is deliberately small: ten rows, header included. */
/** The widget is deliberately small: ten rows, header included. */
export const PANE_ROWS = 10;

/**
 * The width a frame is rendered to before the pane has reported its own - and the width the
 * pane paints at when it cannot count its terminal. One number in both places, because the two
 * sides have to agree about what a pane that has not measured itself yet looks like.
 */
export const PANE_FALLBACK_COLS = 40;

const MIN_HEIGHT = 0.05;
/**
 * The tallest fraction any solved or probed height may take: the band's ceiling, exported so the
 * owner's calibration probe and the solver agree about it instead of each carrying a 0.95.
 */
export const MAX_HEIGHT = 0.95;

/**
 * The height fraction that gives `target` rows on the line through two measurements, each
 * `{ height, rows }`, clamped into `[0.05, 0.95]`.
 *
 * Returns `null` when the two measurements cannot describe a line - equal row counts, or one
 * height measured twice - because then there is no slope to solve with and the caller's best
 * move is to keep the height it already has. A target that is not a number is `null` too, so a
 * caller never gets a NaN back to hand to a resize.
 */
export function solveHeightFraction(p1, p2, target) {
  // rows = slope * height + intercept
  const slope = (p2.rows - p1.rows) / (p2.height - p1.height);
  if (p1.rows === p2.rows || !Number.isFinite(slope)) {
    return null;
  }
  const intercept = p1.rows - slope * p1.height;
  const height = (target - intercept) / slope;
  if (!Number.isFinite(height)) {
    return null;
  }
  return Math.min(MAX_HEIGHT, Math.max(MIN_HEIGHT, height));
}
