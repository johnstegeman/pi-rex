// scripts/ci/mise-toml.mjs
// A line-oriented reader for the two facts `dev-loop.test.mjs` asserts about the committed
// `mise.toml`: which tools are pinned, and which tasks exist. No TOML dependency, matching
// the rest of scripts/ci — the file it reads is one this repo writes, in the shape below.
//
// A `[header]` table is the lines after its header up to the next line whose first non-blank
// character is `[`; the header may be indented and may carry a trailing comment, with or
// without a space before its `#`. Inside a table, `KEY = value` is an entry; comments and
// blank lines are not. A quoted string loses its quotes — an inline comment after the closing
// quote goes with them — and anything else (`experimental = true`) is kept as written, minus
// an unquoted trailing comment: the settings table needs the boolean, so a quoted-only match
// would read nothing there.
//
// Values must be single-line. A multi-line array or a `"""` block reads as its opener
// line — `sources = [` is the entry `sources` with the value `[`, and `description = """` is
// the entry `description` with the value `"""` — which is why every table this module is
// pointed at keeps one value per line.

const ENTRY = /^([A-Za-z0-9_.:-]+)\s*=\s*(.*)$/;
const TASK_HEADER = /^\[tasks\.(?:"([^"]+)"|([A-Za-z0-9_:-]+))\]$/;
// A line's header form: indentation and a trailing comment removed.
const headerLine = (line) => line.trim().replace(/\s*#.*$/, '');

/** The lines of the `[header]` table, comments kept; `''` when the table is absent. */
export function tableBody(toml, header) {
  const lines = toml.split('\n');
  const start = lines.findIndex((line) => headerLine(line) === `[${header}]`);
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.trim().startsWith('['));
  return (end === -1 ? rest : rest.slice(0, end)).join('\n');
}

/** `[key, value]` for every entry in a table body, in file order. */
export function tableEntries(body) {
  return body
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && !line.startsWith('#'))
    .map((line) => ENTRY.exec(line))
    .filter((match) => match !== null)
    .map(([, key, raw]) => [key, scalar(raw)]);
}

/** The `[tools]` table as `{ name: version }`. */
export function toolPins(toml) {
  return Object.fromEntries(tableEntries(tableBody(toml, 'tools')));
}

/** Every `[tasks.NAME]` header's NAME, in file order. */
export function taskNames(toml) {
  return toml
    .split('\n')
    .map((line) => TASK_HEADER.exec(line.trim()))
    .filter((match) => match !== null)
    .map(([, quoted, bare]) => quoted ?? bare);
}

function scalar(raw) {
  const text = raw.trim();
  const quote = text[0];
  // A `"""` or `'''` opener is the first line of a multi-line block, not a closed empty string:
  // it falls through to the bare branch and is kept as written, exactly as `sources = [` is.
  if ((quote === '"' || quote === "'") && !text.startsWith(quote.repeat(3))) {
    const close = text.indexOf(quote, 1);
    return close === -1 ? text : text.slice(1, close);
  }
  // Whitespace before the `#` is required here: a bare value may contain one of its own.
  return text.replace(/\s+#.*$/, '');
}
