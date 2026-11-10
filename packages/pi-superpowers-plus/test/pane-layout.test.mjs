// The pane's height is a fraction of the window, but the rows the pane's program reports are
// affine in that fraction, not proportional to it: a layer border or a snapped rect adds a
// constant. The owner therefore measures rows at two heights and solves that line for the ten
// rows the widget wants - two resize calls, never a search.
//
// This module is only that arithmetic and the two pane defaults: no Rex, no files, no pi.
import nodeAssert from "node:assert/strict";
import { MAX_HEIGHT, PANE_BOUNDS, PANE_ROWS, solveHeightFraction } from "../pane/pane-layout.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

// ---------- the defaults: top right, and ten rows of body ----------
// The header is gone - the pane's title carries `Superpowers: <topic>` - so the ten rows are
// content plus the `+N more…` tail when the view overflows it.
assert.deepEqual(PANE_BOUNDS, [0.63, 0.02, 0.36, 0.35]);
assert.equal(PANE_ROWS, 10);
// One ceiling for the whole package: the owner's probe (pane-bridge) imports this instead of
// carrying its own 0.95, so a taller solve and a taller probe can never disagree.
assert.equal(MAX_HEIGHT, 0.95);

// ---------- an affine map with a non-zero intercept solves exactly ----------
// rows(h) = 40h + 2, so ten rows sit at height 0.2 - not at a tenth of the window.
const tall = { height: 0.5, rows: 22 };
const short = { height: 0.3, rows: 14 };
assert.equal(solveHeightFraction(tall, short, 10), 0.2);
assert.equal(solveHeightFraction(tall, short, 30), 0.7);

// The line is the same whichever measurement is passed first, and each measurement is its
// own witness: solving for a measured row count returns that measurement's height.
assert.equal(solveHeightFraction(short, tall, 10), 0.2);
assert.equal(solveHeightFraction(tall, short, 22), 0.5);
assert.equal(solveHeightFraction(tall, short, 14), 0.3);

// A fraction stays a fraction: never rounded to a whole row or a cell count.
assert.equal(solveHeightFraction(tall, short, 15), 0.325);

// ---------- no slope, no answer, so the caller keeps the height it has ----------
assert.equal(solveHeightFraction(tall, { height: 0.5, rows: 22 }, 10), null);
assert.equal(solveHeightFraction({ height: 0.5, rows: 22 }, tall, 10), null);
// One height measured twice says nothing about the slope either.
assert.equal(solveHeightFraction(tall, { height: 0.5, rows: 30 }, 10), null);
// A nonsense target yields null, never a NaN height for the caller to pass to a resize.
assert.equal(solveHeightFraction(tall, short, Number.NaN), null);

// ---------- targets off the end of the line stop at the pane's limits ----------
// rows(h) = 40h + 2 spans 204..240 rows, so 900 rows is off the high end and clamps low
// (-0.41 unclamped); an upper clamp needs a target above the top of that range (1.2 here).
assert.equal(solveHeightFraction({ height: 0.5, rows: 22 }, { height: 0.3, rows: 214 }, 900), 0.05);
assert.equal(solveHeightFraction(tall, short, 50), MAX_HEIGHT);
// Below the bottom of the range: -5.025 unclamped.
assert.equal(solveHeightFraction({ height: 0.5, rows: 222 }, { height: 0.3, rows: 214 }, 1), 0.05);

console.log(`pane-layout: ${assertions()} assertions passed`);
