// How many terminal cells a piece of text takes.
//
// Two processes need this and neither may depend on the other: the owner renders the widget's
// lines to a width (`extensions/beads-molecule-widget.mjs`) and the pane clamps whatever it is
// given to its own (`widget-pane.mjs`). So it lives here, in the pane's own plain-ESM layer,
// and both sides import it — the extension side already imports `pane/pane-layout.mjs`, and the
// pane side must never drag a 700-line extension module into every pane process.
//
// The rule the widget keeps is: measure the plain-text twin, and only paint fragments that were
// already cut to width.

/**
 * The cells one code point takes: two for the full-width blocks (CJK, Hangul, emoji), none for
 * the zero-width marks that compose onto their neighbour, one for everything else.
 */
export function charWidth(cp) {
  if (cp === 0x200d) return 0;
  if ((cp >= 0x0300 && cp <= 0x036f) || (cp >= 0xfe00 && cp <= 0xfe0f)) return 0;
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0x1f300 && cp <= 0x1f9ff)
  )
    return 2;
  return 1;
}

/** The displayed width of `s` in terminal cells, not in bytes or characters. */
export function displayWidth(s) {
  let w = 0;
  for (const ch of String(s)) w += charWidth(ch.codePointAt(0));
  return w;
}
