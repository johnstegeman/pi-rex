// Behaviour tests for `jj-finish-audit pair` — the proof a merged branch may be
// deleted (docs/superpowers/specs/2026-11-05-jj-finishing-doctrine-design.md §4.1-4.2).
//
// A squash merge is the doctrine's default, and GitHub authors the merged commit
// itself: after it, the local branch tip and `main@origin` are two commit objects
// with the same tree and different commit ids. Tree equality is therefore the whole
// proof, and the exit status is part of the contract — a `jj diff` that could not be
// run prints nothing, and nothing is exactly what a naive reading calls "identical".
// So the cases below pin both halves: identical trees pass, differing trees refuse,
// and a diff that fails refuses too.
//
// The fixture is a real jj repo, not a mock of jj's output: jj is part of the world
// this package runs in, and a fabricated divergence would test our own imagination.
// jj is required rather than skipped, so the suite can never pass by testing nothing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const auditSrc = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "skills",
  "finishing-a-development-branch",
  "scripts",
  "jj-finish-audit",
);

// A missing jj is a failure, never a skip (§6 of the design), and the failure has to
// say so rather than surface as an opaque `command -v` error.
function resolveJj() {
  try {
    const found = execFileSync("bash", ["-c", "command -v jj"], { encoding: "utf8" }).trim();
    if (found !== "") return found;
  } catch {
    // fall through to the explicit error
  }
  throw new Error("jj is required for this suite (design §6); install jj 0.46.0");
}

const jjPath = resolveJj();
const jjBinDir = dirname(jjPath);
const JJ_IDENTITY = ["--config", "user.name=Test", "--config", "user.email=test@example.com"];

/** Run jj in `cwd` with a fixed identity, so the fixture does not need a global config. */
function jj(cwd, ...args) {
  return execFileSync(jjPath, [...JJ_IDENTITY, ...args], { cwd, encoding: "utf8" });
}

/** What jj prints for one log invocation, trimmed — a commit id, in these tests. */
function capture(cwd, ...args) {
  return jj(cwd, ...args).trim();
}

/** A colocated jj repo with `files` committed as one change; returns its directory. */
function repo(files) {
  const dir = mkdtempSync(join(tmpdir(), "finish-audit-"));
  jj(dir, "git", "init", "--colocate");
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body);
  jj(dir, "commit", "-m", "initial");
  return dir;
}

/**
 * Run the script under test in `cwd`. `shimDir`, when given, goes first on PATH so a
 * case can substitute a `jj` of its own; without it the script sees the real jj.
 */
function audit(cwd, args, shimDir = "") {
  const dirs = shimDir === "" ? [jjBinDir] : [shimDir, jjBinDir];
  const env = { ...process.env, PATH: [...dirs, process.env.PATH].join(delimiter) };
  return spawnSync("bash", [auditSrc, ...args], { cwd, encoding: "utf8", env });
}

/** The commit id of `rev` in `cwd`. */
function commitId(cwd, rev) {
  return capture(cwd, "log", "-r", rev, "--no-graph", "-T", "commit_id");
}

/** A temp directory holding a `jj` shim, cleaned up by the test that made it. */
function shim(script) {
  const dir = mkdtempSync(join(tmpdir(), "finish-audit-shim-"));
  const path = join(dir, "jj");
  writeFileSync(path, script);
  chmodSync(path, 0o755);
  return dir;
}

test("pair passes on identical trees", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // The squash-merge shape: two commit objects, one tree. `@` is a fresh change on
  // top of `@-`, so it carries the same files under a different commit id — exactly
  // what GitHub's squash merge leaves behind.
  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@");
  assert.notEqual(merge, leftover, "the fixture must hold two distinct commits, or the case proves nothing");

  const r = audit(dir, ["pair", merge, leftover]);
  assert.equal(r.status, 0, `identical trees must pass: ${r.stdout}${r.stderr}`);
  // The exact ids, not merely their shape: a swapped merge/leftover order would still
  // match a 40-hex pattern, and it is the mapping that makes the echo meaningful.
  assert.match(r.stdout, new RegExp(`^merge: ${merge}$`, "m"), `the merge commit is echoed in full: ${r.stdout}`);
  assert.match(r.stdout, new RegExp(`^leftover: ${leftover}$`, "m"), `the leftover is echoed in full: ${r.stdout}`);
  assert.match(r.stdout, /^tree: identical$/m, `the verdict's reason: ${r.stdout}`);
  assert.match(r.stdout, /^verdict: safe-to-delete$/m, `the verdict: ${r.stdout}`);
});

test("pair refuses when the trees differ", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const merge = commitId(dir, "@-");
  // Two differing paths, so the indenting loop is exercised with more than one entry —
  // a loop that prints only its first line would otherwise pass this suite.
  writeFileSync(join(dir, "b.txt"), "two\n");
  writeFileSync(join(dir, "c.txt"), "three\n");
  jj(dir, "commit", "-m", "add b and c");
  const leftover = commitId(dir, "@-");
  assert.notEqual(merge, leftover, "the leftover must be a later commit than the merge commit");

  const r = audit(dir, ["pair", merge, leftover]);
  assert.equal(r.status, 1, `differing trees must refuse: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, new RegExp(`^merge: ${merge}$`, "m"), `the merge commit is echoed in full: ${r.stdout}`);
  assert.match(r.stdout, new RegExp(`^leftover: ${leftover}$`, "m"), `the leftover is echoed in full: ${r.stdout}`);
  assert.match(r.stdout, /^tree: differs$/m, `the verdict's reason: ${r.stdout}`);
  assert.match(r.stdout, /^ {2}b\.txt$/m, `each differing path is listed, two-space indented: ${r.stdout}`);
  assert.match(r.stdout, /^ {2}c\.txt$/m, `each differing path is listed, two-space indented: ${r.stdout}`);
  assert.match(r.stdout, /^verdict: do-not-delete$/m, `the verdict: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /safe-to-delete/, `a difference is never safe: ${r.stdout}`);
});

test("pair rejects an unresolvable revision", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // A leftover named by commit id survives a `--delete-branch` fetch whose abandon
  // takes its change id with it (§2), so the argument is checked as a revset and
  // nothing else — "nope" is not one.
  const r = audit(dir, ["pair", "nope", commitId(dir, "@-")]);
  assert.equal(r.status, 2, `an unresolved revision is a usage error: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^error: unknown revision nope$/m, `stderr names the argument: ${r.stderr}`);
  assert.equal(r.stdout, "", `nothing is compared, so nothing is claimed: ${r.stdout}`);
});

test("pair names the leftover by bookmark", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // The task's contract says both arguments are revsets, so a bookmark name must land on
  // the same commit id a full id would. Naming it by bookmark is how a careless caller
  // writes it, and the echo is what proves the name resolved instead of merely parsing.
  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@-", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@-");
  jj(dir, "bookmark", "create", "audit-leftover", "-r", leftover);

  const r = audit(dir, ["pair", merge, "audit-leftover"]);
  assert.equal(r.status, 0, `a bookmark names the leftover: ${r.stdout}${r.stderr}`);
  assert.match(
    r.stdout,
    new RegExp(`^leftover: ${leftover}$`, "m"),
    `the bookmark resolved to the leftover commit: ${r.stdout}`,
  );
  assert.match(r.stdout, /^tree: identical$/m, `the verdict's reason: ${r.stdout}`);
  assert.match(r.stdout, /^verdict: safe-to-delete$/m, `the verdict: ${r.stdout}`);
});

test("pair reports usage on a missing or short argument list", (t) => {
  // A usage error is decided before jj is consulted at all, so this case needs no repo —
  // and an empty directory proves that: if the argument check ever moved behind the
  // environment probe, this would report the environment instead of the usage.
  const dir = mkdtempSync(join(tmpdir(), "finish-audit-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const bare = audit(dir, []);
  assert.equal(bare.status, 2, `no subcommand is a usage error: ${bare.stdout}${bare.stderr}`);
  assert.match(
    bare.stderr,
    /^usage: jj-finish-audit pair MERGE LEFTOVER$/m,
    `stderr carries the usage line: ${bare.stderr}`,
  );
  assert.equal(bare.stdout, "", `a usage error claims nothing: ${bare.stdout}`);

  const short = audit(dir, ["pair", "abcdef"]);
  assert.equal(short.status, 2, `a missing argument is a usage error: ${short.stdout}${short.stderr}`);
  assert.match(
    short.stderr,
    /^usage: jj-finish-audit pair MERGE LEFTOVER$/m,
    `stderr carries the usage line: ${short.stderr}`,
  );
  assert.equal(short.stdout, "", `a usage error claims nothing: ${short.stdout}`);
});

test("pair refuses when jj cannot run here at all", (t) => {
  // Not a repo: the revsets were never the problem, jj itself cannot answer. That is a
  // check that could not be run, so it is exit 1 with a verdict on stdout — never the
  // exit 2 of an unresolvable revision, which would blame the arguments for it, and
  // never a `tree:` line, because nothing was compared.
  const dir = mkdtempSync(join(tmpdir(), "finish-audit-norepo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const r = audit(dir, ["pair", "@-", "@"]);
  assert.equal(r.status, 1, `an unrunnable jj is not a usage error: ${r.stdout}${r.stderr}`);
  assert.match(r.stderr, /^error: jj is unusable here$/m, `stderr says which failure it is: ${r.stderr}`);
  assert.match(r.stdout, /^verdict: do-not-delete$/m, `the verdict refuses: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /safe-to-delete/, `nothing proven is never safe: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /^tree:/m, `no comparison ran, so no tree line: ${r.stdout}`);
});

test("a failed diff is never a pass", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // Two commits with the same tree, so a working `jj diff` would say identical and
  // the verdict would be safe-to-delete. The shim makes that diff fail: a failed
  // diff prints nothing, and an empty stdout read as "clean" is the one way this
  // audit could lose work — so the verdict must be do-not-delete.
  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@");
  assert.notEqual(merge, leftover, "the fixture must hold two distinct commits");

  const jjShim = shim(
    `#!/usr/bin/env bash\nfor a in "$@"; do\n  if [ "$a" = diff ]; then\n    echo 'shim: jj diff refused' >&2\n    exit 1\n  fi\ndone\nexec ${JSON.stringify(jjPath)} "$@"\n`,
  );
  t.after(() => rmSync(jjShim, { recursive: true, force: true }));

  const r = audit(dir, ["pair", merge, leftover], jjShim);
  assert.equal(r.status, 1, `a check that could not run is not a pass: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^verdict: do-not-delete$/m, `the verdict: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /safe-to-delete/, `a failed diff is never safe: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /tree: identical/, `trees that were not compared are not identical: ${r.stdout}`);
  assert.match(r.stderr, /shim: jj diff refused/, `the failure is reported, not swallowed: ${r.stderr}`);
});
