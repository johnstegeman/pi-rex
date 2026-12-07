// scripts/ci/mise-toml.mjs
// A line-oriented reader for the two facts `dev-loop.test.mjs` asserts about the committed
// `mise.toml`: which tools are pinned, and which tasks exist. No TOML dependency, matching
// the rest of scripts/ci — the file it reads is one this repo writes, in the shape below.
//
// A `[header]` table is the lines after its header up to the next line starting with `[`.
// Inside a table, `KEY = value` is an entry; comments and blank lines are not. A quoted
// string loses its quotes, and anything else (`experimental = true`) is kept as written —
// the settings table needs the boolean, so a quoted-only match would read nothing there.

const ENTRY = /^([A-Za-z0-9_.:-]+)\s*=\s*(.*)$/;
const TASK_HEADER = /^\[tasks\.(?:"([^"]+)"|([A-Za-z0-9_.:-]+))\]$/;

/** The lines of the `[header]` table, comments kept; `''` when the table is absent. */
export function tableBody(toml, header) {
  const lines = toml.split('\n');
  const start = lines.findIndex((line) => line.startsWith(`[${header}]`));
  if (start === -1) return '';
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith('['));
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
  const quoted = /^"([^"]*)"$/.exec(text) ?? /^'([^']*)'$/.exec(text);
  if (quoted) return quoted[1];
  return text.replace(/\s+#.*$/, '');
}
