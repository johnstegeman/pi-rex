// Behaviour tests for `jj-finish-audit` — the proof a merged branch may be deleted (`pair`,
// §4.1-4.2) and the inventory a cold start reads (`state`, §4.6).
//
// A squash merge is the doctrine's default, and GitHub authors the merged commit
// itself: after it, the local branch tip and `main@origin` are two commit objects
// with the same tree and different commit ids. Tree equality is therefore the whole
// proof, and the exit status is part of the contract — a `jj diff` that could not be
// run prints nothing, and nothing is exactly what a naive reading calls "identical".
// So the cases below pin both halves: identical trees pass, differing trees refuse,
// and a diff that fails refuses too.
//
// `state` answers the other question: what is in this store at all? It is an inventory
// and never a gate, so every case below ends at exit 0 — but each fact it prints is
// pinned against a repo that really holds it, because a report that quietly says
// `divergent: 0` while a divergent pair sits in the store is worse than no report.
//
// The fixture is a real jj repo, not a mock of jj's output: jj is part of the world
// this package runs in, and a fabricated divergence would test our own imagination.
// jj is required rather than skipped, so the suite can never pass by testing nothing.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

// A missing `jj` or `git` is a failure, never a skip (§6 of the design), and the failure
// has to say so rather than surface as an opaque `command -v` error.
function resolveBinary(name, why) {
  try {
    const found = execFileSync("bash", ["-c", `command -v ${name}`], { encoding: "utf8" }).trim();
    if (found !== "") return found;
  } catch {
    // fall through to the explicit error
  }
  throw new Error(`${name} is required for this suite (${why})`);
}

const jjPath = resolveBinary("jj", "design §6; install jj 0.46.0");
// git is here for one fixture only: `state`'s divergent pair has to be built out of raw
// commit objects, which jj itself cannot write (see `diverge`).
const gitPath = resolveBinary("git", "the divergence fixture needs git's object plumbing");
const jjBinDir = dirname(jjPath);
const JJ_IDENTITY = ["--config", "user.name=Test", "--config", "user.email=test@example.com"];

// The audit's own path, as Step 8 names it relative to the workspace root. It is what a
// `--delete-branch` fetch reverts away, and what `jj file show -r main@origin` gets back.
const SCRIPT_PATH = "packages/pi-superpowers-plus/skills/finishing-a-development-branch/scripts/jj-finish-audit";

/**
 * Run jj in `cwd` with a fixed identity, so the fixture does not need a global config.
 * stderr is piped and dropped: jj's hints (`jj bookmark delete` suggests a push) are not
 * findings here, and a suite's output should carry only its own assertions.
 */
function jj(cwd, ...args) {
  return execFileSync(jjPath, [...JJ_IDENTITY, ...args], {
    cwd,
    encoding: "utf8",
    stdio: ["pipe", "pipe", "pipe"],
  });
}

/** Run git in `cwd`; `input` feeds stdin, which is how a commit object is rewritten. */
function git(cwd, args, input) {
  return execFileSync(gitPath, args, { cwd, encoding: "utf8", input, stdio: ["pipe", "pipe", "pipe"] });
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
 * Run any script by path in `cwd`, with real jj reachable and a fixed PATH. `shimDir`,
 * when given, goes first so a case can substitute a `jj` of its own. Separate from `audit`
 * so a case can run the audit from somewhere other than its home in the package — which
 * is exactly what Step 8 does when a `--delete-branch` fetch has taken the file away.
 */
function runScript(scriptPath, cwd, args, shimDir = "") {
  const dirs = shimDir === "" ? [jjBinDir] : [shimDir, jjBinDir];
  const env = { ...process.env, PATH: [...dirs, process.env.PATH].join(delimiter) };
  return spawnSync("bash", [scriptPath, ...args], { cwd, encoding: "utf8", env });
}

/** Run the script under test, as the package ships it, in `cwd`. */
function audit(cwd, args, shimDir = "") {
  return runScript(auditSrc, cwd, args, shimDir);
}

/**
 * Run one `bash -c` the way Step 8 spells an instruction, in `cwd`, with real jj on PATH.
 * The prose's own command is what runs, so a case can pin that the instruction executes.
 */
function shell(cwd, command) {
  const env = { ...process.env, PATH: [jjBinDir, process.env.PATH].join(delimiter) };
  return spawnSync("bash", ["-c", command], { cwd, encoding: "utf8", env });
}

/** The commit id of `rev` in `cwd`. */
function commitId(cwd, rev) {
  return capture(cwd, "log", "-r", rev, "--no-graph", "-T", "commit_id");
}

/**
 * The bookmark names a `state` run reported, in order. The grammar is one
 * `bookmark: <name> origin=<present|absent>` line per bookmark, so the extraction is
 * deliberately strict: a malformed line fails here rather than silently going uncounted.
 */
function bookmarkNames(stdout) {
  return stdout
    .split("\n")
    .filter((line) => line.startsWith("bookmark: "))
    .map((line) => {
      const match = /^bookmark: (\S+) origin=(?:present|absent)$/.exec(line);
      assert.ok(match, `a bookmark line carries a name and an origin: ${line}`);
      return match[1];
    });
}

/**
 * Make `cwd` hold a real divergent pair: two visible commits under one change id (§2).
 *
 * jj imports a second commit under an existing change id only when the commit object
 * carries a `change-id` header, so the fixture copies the tip's raw commit object, moves
 * its committer timestamp by a second, writes the copy back as a loose object and points a
 * git ref at it. It then asserts the divergence took: a fixture that quietly failed to
 * diverge would leave the `state` case asserting `divergent: 0` at a store with no
 * divergence, which is the one shape of green this suite must never produce.
 *
 * Returns the shared change id.
 */
function diverge(cwd) {
  const raw = git(cwd, ["cat-file", "commit", commitId(cwd, "@-")]);
  const moved = raw.replace(/^(committer .*) (\d+) ([+-]\d+)$/m, (_, who, seconds, zone) => {
    return `${who} ${Number(seconds) + 1} ${zone}`;
  });
  assert.notEqual(moved, raw, "the fixture must move the committer timestamp, or the copy is the same object");

  const copy = git(cwd, ["hash-object", "-t", "commit", "-w", "--stdin"], moved).trim();
  assert.match(copy, /^[0-9a-f]{40}$/, `the copy is a commit object: ${copy}`);
  git(cwd, ["update-ref", "refs/heads/side", copy]);
  jj(cwd, "git", "import");

  const changeIds = capture(cwd, "log", "-r", "divergent()", "--no-graph", "-T", 'change_id.short() ++ "\\n"')
    .split("\n")
    .filter((line) => line !== "");
  assert.equal(changeIds.length, 2, `the fixture must leave two visible commits; found ${changeIds.length}`);
  assert.equal(changeIds[0], changeIds[1], `the two commits must share one change id: ${changeIds.join(", ")}`);
  return changeIds[0];
}

/**
 * A colocated repo whose `main` is pushed to a bare remote named `origin`, so `main@origin`
 * resolves — §4.6's cold start starts from a fetch, and `base` is read against it.
 * Returns the repo directory and the remote, which are temp dirs the caller cleans up.
 */
function repoWithOrigin(files = { "a.txt": "one\n" }) {
  const remote = mkdtempSync(join(tmpdir(), "finish-audit-origin-"));
  git(remote, ["init", "--bare", "--initial-branch=main", "."]);
  const dir = repo(files);
  jj(dir, "git", "remote", "add", "origin", remote);
  jj(dir, "bookmark", "create", "main", "-r", "@-");
  jj(dir, "git", "push", "-b", "main");
  return { dir, remote };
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

  // The argument is checked as a revset and nothing else, so the refusal is jj's own
  // answer rather than a pattern match: "nope" does not resolve here.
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

test("pair proves a leftover named only by commit id, after its change was abandoned", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // The `--delete-branch` shape (§2): the merge commit's tree already holds everything the
  // branch had, so the local copy is abandoned and its change id stops resolving — only the
  // commit id captured before the merge still names the leftover. That is why the argument
  // is a revset and not a change id, and why the proof has to run on the commit id.
  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@");
  const changeId = capture(dir, "log", "-r", "@", "--no-graph", "-T", "change_id.short()");
  assert.notEqual(merge, leftover, "the fixture must hold two distinct commits, or the case proves nothing");

  jj(dir, "abandon", "@");
  // The abandon took the change id with it, so a proof that ran on the change id would have
  // nothing to compare — and a fixture that quietly kept it visible would prove the wrong case.
  assert.throws(
    () => jj(dir, "log", "-r", changeId, "--no-graph", "-T", "commit_id"),
    `the abandoned change id no longer resolves: ${changeId}`,
  );

  const r = audit(dir, ["pair", merge, leftover]);
  assert.equal(r.status, 0, `a captured commit id still proves the tree: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, new RegExp(`^leftover: ${leftover}$`, "m"), `the leftover is echoed in full: ${r.stdout}`);
  assert.match(r.stdout, /^tree: identical$/m, `the verdict's reason: ${r.stdout}`);
  assert.match(r.stdout, /^verdict: safe-to-delete$/m, `the verdict: ${r.stdout}`);
});

test("pair refuses a self-comparison", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // One commit compared against itself prints `tree: identical` and proves nothing — the
  // degenerate shape a caller reaches by passing the same name twice. Exit 0 there is a
  // pass to delete on, so it has to be refused before the diff runs.
  const same = commitId(dir, "@-");
  const r = audit(dir, ["pair", same, same]);
  assert.equal(r.status, 1, `a self-comparison proves nothing: ${r.stdout}${r.stderr}`);
  assert.match(
    r.stderr,
    /^error: both names resolve to one commit, so nothing is compared$/m,
    `stderr says why nothing was proven: ${r.stderr}`,
  );
  assert.equal(r.stdout, "verdict: do-not-delete\n", `nothing is compared, so nothing else is claimed: ${r.stdout}`);
  assert.doesNotMatch(r.stdout, /safe-to-delete/, `an unproven pair is never safe: ${r.stdout}`);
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

// ---- `state`: the cold-start inventory (§4.6) --------------------------------------
//
// A merge that happened in an earlier session has no recorded state, so the audit reports
// what the store can still answer: divergence, each bookmark's remote presence, and each
// workspace's base and dirtiness. It judges nothing and gates nothing — every case below
// ends at exit 0 — which is exactly why each printed fact has to be pinned to a repo that
// really holds it. A report is only worth its accuracy.

test("state reports an empty store without inventing anything", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  jj(dir, "bookmark", "create", "feat/one", "-r", "@-");

  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  // Step 8 reads non-empty stderr as "the picture is incomplete — stop", so a healthy store must
  // produce none: an inventory this quiet is the only kind worth acting on.
  assert.equal(r.stderr, "", `a healthy inventory says why only when a read failed: ${r.stderr}`);
  assert.match(r.stdout, /^divergent: 0$/m, `nothing is divergent here: ${r.stdout}`);
  // One line per local bookmark, two-space padding is the divergent block's alone — a stray
  // indented line here would read as a divergent commit that does not exist.
  assert.doesNotMatch(r.stdout, /^ {2}/m, `no per-commit lines without divergence: ${r.stdout}`);
  assert.deepEqual(bookmarkNames(r.stdout), ["feat/one"], `one line per local bookmark: ${r.stdout}`);
  assert.match(r.stdout, /^bookmark: feat\/one origin=absent$/m, `no remote, so no origin: ${r.stdout}`);
  // The three blocks come in the grammar's order, so a reader (and Task 5's prose) can
  // find each one by position rather than by scanning.
  const order = ["divergent:", "bookmark:", "workspace:"].map((block) => r.stdout.indexOf(block));
  assert.deepEqual(
    [...order].sort((a, b) => a - b),
    order,
    `divergent, then bookmarks, then workspaces: ${r.stdout}`,
  );
});

test("state counts divergence from a real divergent pair", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // `diverge` asserts its own fixture: two visible commits, one change id (§2). Without that
  // the case would be asserting a count of 2 against a store holding no divergence at all.
  const changeId = diverge(dir);

  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  // The divergence is real, so nothing here is a failed read: Step 8 treats any stderr as
  // "the picture is incomplete — stop", and a jj hint leaking in would trip that rule.
  assert.equal(r.stderr, "", `a real divergence is an answer, not a failed read: ${r.stderr}`);
  assert.match(r.stdout, /^divergent: 2$/m, `both halves of the pair are counted: ${r.stdout}`);

  const lines = r.stdout.split("\n").filter((line) => line.startsWith("  "));
  assert.equal(lines.length, 2, `one line per divergent commit: ${r.stdout}`);
  const commitIds = lines.map((line) => {
    const match = /^ {2}(\S+) ([0-9a-f]+)$/.exec(line);
    assert.ok(match, `a divergent line is a short change id and a short commit id: ${line}`);
    assert.equal(match[1], changeId, `each line names the divergent change id: ${line}`);
    return match[2];
  });
  // Two distinct commits, one change id: the shape that says "divergent" rather than "listed".
  assert.notEqual(commitIds[0], commitIds[1], `the two commits are distinct: ${lines.join(" / ")}`);
});

test("state reports bookmark origin presence", (t) => {
  const { dir, remote } = repoWithOrigin();
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
  });

  jj(dir, "bookmark", "create", "feat/pushed", "-r", "@-");
  jj(dir, "git", "push", "-b", "feat/pushed");
  jj(dir, "bookmark", "create", "feat/local", "-r", "@-");

  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^bookmark: feat\/pushed origin=present$/m, `a pushed bookmark has an origin: ${r.stdout}`);
  assert.equal(r.stderr, "", `a healthy inventory says why only when a read failed: ${r.stderr}`);
  assert.match(r.stdout, /^bookmark: feat\/local origin=absent$/m, `an unpushed one does not: ${r.stdout}`);
  // `main` is the base the report compares against, never a leftover to sweep.
  assert.doesNotMatch(r.stdout, /^bookmark: main\b/m, `main is excluded from the report: ${r.stdout}`);
  // A bookmark with a `@origin` twin is one bookmark with a remote, not two: jj lists the
  // twin separately, and a report that echoed both would double every pushed branch.
  assert.deepEqual(
    bookmarkNames(r.stdout).sort(),
    ["feat/local", "feat/pushed"],
    `each bookmark is reported once: ${r.stdout}`,
  );

  // §4 review focus 4: the local bookmark is gone and only its `@origin` twin survives. The
  // store must still name it — that is the case where the prose stops rather than guessing.
  jj(dir, "bookmark", "delete", "feat/pushed");
  const after = audit(dir, ["state"]);
  assert.equal(after.status, 0, `an inventory never gates: ${after.stdout}${after.stderr}`);
  assert.equal(
    bookmarkNames(after.stdout).filter((name) => name === "feat/pushed").length,
    1,
    `a bookmark left only as feat/pushed@origin is reported once: ${after.stdout}`,
  );
  assert.match(after.stdout, /^bookmark: feat\/pushed origin=present$/m, `and it still has an origin: ${after.stdout}`);
  assert.doesNotMatch(after.stdout, /feat\/pushed@/, `the remote suffix is never part of the name: ${after.stdout}`);
});

test("state reports workspaces with base and dirtiness", (t) => {
  const { dir, remote } = repoWithOrigin();
  const wsParent = mkdtempSync(join(tmpdir(), "finish-audit-ws-"));
  const ws2 = join(wsParent, "w2");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(wsParent, { recursive: true, force: true });
  });

  jj(dir, "workspace", "add", "--colocate", ws2, "--name=w2");
  // Uncommitted work in the second workspace: the report is the only thing that says so,
  // and §4.5 forbids moving or forgetting a workspace that holds any.
  writeFileSync(join(ws2, "wip.txt"), "uncommitted\n");

  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  // Both reads of this fixture are healthy, so any stderr here would stop the sweep it feeds.
  assert.equal(r.stderr, "", `a healthy inventory says why only when a read failed: ${r.stderr}`);
  assert.match(
    r.stdout,
    /^workspace: w2 @=[0-9a-f]+ base=main@origin dirty=yes$/m,
    `a workspace on the base with uncommitted work: ${r.stdout}`,
  );
  assert.match(
    r.stdout,
    /^workspace: default @=[0-9a-f]+ base=main@origin dirty=no$/m,
    `the primary workspace sits on the base and is clean: ${r.stdout}`,
  );

  // A commit of its own moves w2 off the base: `base=other` is the fact that says "this is
  // not the primary workspace's position, so do not touch it" (§4.5).
  jj(ws2, "commit", "-m", "work in w2");
  const after = audit(dir, ["state"]);
  assert.equal(after.status, 0, `an inventory never gates: ${after.stdout}${after.stderr}`);
  assert.equal(after.stderr, "", `a healthy inventory says why only when a read failed: ${after.stderr}`);
  assert.match(
    after.stdout,
    /^workspace: w2 @=[0-9a-f]+ base=other dirty=no$/m,
    `a workspace ahead of the base is still reported, clean: ${after.stdout}`,
  );
});

test("state reports a workspace whose root is gone, and keeps reporting the rest", (t) => {
  const { dir, remote } = repoWithOrigin();
  const wsParent = mkdtempSync(join(tmpdir(), "finish-audit-ws-gone-"));
  const ws2 = join(wsParent, "w2");
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(wsParent, { recursive: true, force: true });
  });

  jj(dir, "workspace", "add", "--colocate", ws2, "--name=w2");
  // jj reports its own resolved root, and on macOS `/var` is a symlink into `/private/var`,
  // so the expected path is the real one — taken while the directory still exists.
  const wsReal = realpathSync(ws2);
  // A workspace whose directory is gone is still registered in the store: `jj workspace list`
  // names it, so `state` must say it could not read it rather than drop it silently or invent
  // a line for it. Non-empty stderr is Step 8's "the picture is incomplete — stop".
  rmSync(ws2, { recursive: true, force: true });

  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  assert.match(
    r.stderr,
    new RegExp(`^error: workspace w2 cannot be read at ${wsReal}$`, "m"),
    `the unreadable workspace is named, not dropped: ${r.stderr}`,
  );
  // The failure is per-workspace: the one that can be read is still reported, so a cold start
  // with one broken workspace is a complete picture of everything else.
  assert.match(
    r.stdout,
    /^workspace: default @=[0-9a-f]+ base=main@origin dirty=no$/m,
    `the surviving workspace is still inventoried: ${r.stdout}`,
  );
  assert.doesNotMatch(r.stdout, /^workspace: w2 /m, `no line for a workspace it could not read: ${r.stdout}`);
});

test("state reports base=none when main@origin does not resolve", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // No remote at all: there is no base to invent, so the report says so and still exits 0 —
  // §4 review focus 5. The alternative, guessing a base, is how a sweep deletes the wrong thing.
  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  assert.equal(r.stderr, "", `a missing base is an answer, not a failed read: ${r.stderr}`);
  assert.match(r.stdout, /^workspace: default @=[0-9a-f]+ base=none dirty=no$/m, `no base, no guess: ${r.stdout}`);
});

test("state stays an inventory where jj cannot answer at all", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "finish-audit-state-norepo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  // `state` is not a gate, so a store it cannot read is exit 0 with nothing claimed on
  // stdout — never a `divergent: 0` it did not measure, and never the exit 2 of a bad
  // argument, since no argument was given.
  const r = audit(dir, ["state"]);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  assert.equal(r.stdout, "", `nothing was read, so nothing is claimed: ${r.stdout}`);
  assert.match(r.stderr, /^error: jj is unusable here$/m, `stderr says why the report is empty: ${r.stderr}`);
});

test("state never claims a fact it could not read", (t) => {
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  diverge(dir);

  // The divergence read is the one a stale jj could fail. A `divergent: 0` printed anyway
  // would be the worst line this report can emit: the prose reads it as a clean store. So
  // the block is omitted and stderr names the read — the inventory answers only what it
  // measured, and still exits 0, because it is not a gate.
  const jjShim = shim(
    `#!/usr/bin/env bash\nfor a in "$@"; do\n  if [ "$a" = 'divergent()' ]; then\n    echo 'shim: divergent() refused' >&2\n    exit 1\n  fi\ndone\nexec ${JSON.stringify(jjPath)} "$@"\n`,
  );
  t.after(() => rmSync(jjShim, { recursive: true, force: true }));

  const r = audit(dir, ["state"], jjShim);
  assert.equal(r.status, 0, `an inventory never gates: ${r.stdout}${r.stderr}`);
  assert.doesNotMatch(r.stdout, /^divergent:/m, `nothing was counted, so nothing is counted out: ${r.stdout}`);
  assert.match(r.stderr, /^error: divergence could not be read \(exit 1\)$/m, `stderr names the read: ${r.stderr}`);
  // The reads that did succeed are still reported: a partial inventory beats no inventory.
  assert.match(r.stdout, /^workspace: default @=[0-9a-f]+ base=none dirty=no$/m, `the rest still reports: ${r.stdout}`);
});

// Step 8's two execution hazards, both measured on this repo's own PR #5 (bead pi-rex-b9y).
// Neither is about the audit's judgment: one is that the audit can be missing from the working
// copy at the moment the proof is due, the other that "everything not on main" is an operand this
// store refuses to modify and a sweep this doctrine does not want.

test("the proof still runs when the fetch left the audit off disk", (t) => {
  // `gh pr merge --squash --delete-branch` followed by `jj git fetch` reverts the working copy to
  // `main`, so Step 8's invocation answered `No such file or directory` (exit 127) in the live run
  // and the audit had to be re-extracted from the merged tree. That instruction is what runs here:
  // not a reimplementation of it — the command as the prose spells it.
  const script = readFileSync(auditSrc, "utf8");
  const remote = mkdtempSync(join(tmpdir(), "finish-audit-origin-"));
  const stage = mkdtempSync(join(tmpdir(), "finish-audit-stage-"));
  git(remote, ["init", "--bare", "--initial-branch=main", "."]);
  const dir = repo({ "a.txt": "one\n" });
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  });

  // The audit lives in the branch, and the branch's tree is what the merge puts on `main@origin`.
  mkdirSync(join(dir, dirname(SCRIPT_PATH)), { recursive: true });
  writeFileSync(join(dir, SCRIPT_PATH), script, { mode: 0o755 });
  jj(dir, "commit", "-m", "add the audit");
  jj(dir, "git", "remote", "add", "origin", remote);
  jj(dir, "bookmark", "create", "main", "-r", "@-");
  jj(dir, "git", "push", "-b", "main");

  // The squash shape the proof compares: the merged commit's tree, and a leftover holding it.
  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@");
  assert.notEqual(merge, leftover, "the fixture must hold two distinct commits, or the case proves nothing");

  // Then the reverted working copy: a fresh `@` and the audit's file deleted from disk. The
  // assertion is what keeps the case honest — with the file still there the proof would run on the
  // package's copy and say nothing at all about the extraction.
  jj(dir, "new");
  rmSync(join(dir, SCRIPT_PATH));
  assert.equal(existsSync(join(dir, SCRIPT_PATH)), false, "the working copy must not hold the audit");

  const staged = join(stage, "jj-finish-audit");
  const r = shell(
    dir,
    `jj file show -r main@origin ${SCRIPT_PATH} > ${staged} && bash ${staged} pair ${merge} ${leftover}`,
  );
  assert.equal(r.status, 0, `the extracted audit still proves the merge: ${r.stdout}${r.stderr}`);
  assert.match(r.stdout, /^tree: identical$/m, `the proof is the same one, on the same two commits: ${r.stdout}`);
  assert.match(r.stdout, /^verdict: safe-to-delete$/m, `and the same verdict: ${r.stdout}`);
});

test("a failed extraction claims nothing, and the && is what makes it claim nothing", (t) => {
  // A redirect creates the file even when `jj file show` fails, and `bash` runs an empty script
  // happily: exit 0, no output. Step 8 joins the two with `&&` for exactly that reason, and both
  // halves are pinned here — the guard refuses, and the form without it is the trap it closes.
  const { dir, remote } = repoWithOrigin();
  const stage = mkdtempSync(join(tmpdir(), "finish-audit-stage-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(stage, { recursive: true, force: true });
  });

  const merge = commitId(dir, "@-");
  jj(dir, "describe", "-r", "@", "-m", "squashed by the forge");
  const leftover = commitId(dir, "@");
  const staged = join(stage, "jj-finish-audit");
  const missing = "nope/jj-finish-audit";

  const guarded = shell(
    dir,
    `jj file show -r main@origin ${missing} > ${staged} && bash ${staged} pair ${merge} ${leftover}`,
  );
  assert.notEqual(guarded.status, 0, `a failed extraction is not a pass: ${guarded.stdout}${guarded.stderr}`);
  assert.doesNotMatch(guarded.stdout, /verdict:/, `and it claims no verdict: ${guarded.stdout}`);

  const naive = shell(
    dir,
    `jj file show -r main@origin ${missing} > ${staged}; bash ${staged} pair ${merge} ${leftover}`,
  );
  assert.equal(naive.status, 0, `an empty script exits 0 — the trap the && closes: ${naive.stdout}${naive.stderr}`);
  assert.equal(naive.stdout, "", `and prints nothing, so that silence must never read as a verdict: ${naive.stdout}`);
});

test("the sweep operand Step 8 names leaves only what cannot be swept", (t) => {
  // `jj abandon 'all() ~ ::main@origin'` (the bead's second hazard) refuses on the immutable dolt
  // remote-info commit and, on its own, would also abandon every workspace's empty `@` — another
  // workspace's working copy is somebody else's to move. Step 8 names the operand that excludes
  // both, so this runs that revset in a store with a second workspace and requires nothing to be
  // left to abandon: the end state a "only main" report would call dirty.
  const { dir, remote } = repoWithOrigin();
  const wsParent = mkdtempSync(join(tmpdir(), "finish-audit-sweep-"));
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    rmSync(remote, { recursive: true, force: true });
    rmSync(wsParent, { recursive: true, force: true });
  });
  jj(dir, "workspace", "add", "--colocate", join(wsParent, "w2"), "--name=w2");

  // The heads come from Step 8's own snippet — `jj workspace list` piped through `paste` — so the
  // template and the join are exercised rather than re-derived here: a `paste` that joined wrongly
  // would build a revset matching nothing, and the assertion below would pass on a lie.
  const headsLine = shell(dir, `jj workspace list -T 'target.change_id().short() ++ "\\n"' | paste -sd'|' -`);
  assert.equal(headsLine.status, 0, `the snippet's heads command runs: ${headsLine.stderr}`);
  const heads = headsLine.stdout.trim().split("|");
  assert.equal(heads.length, 2, `the fixture must hold two workspaces, or the exclusion proves nothing: ${heads}`);
  for (const head of heads) assert.match(head, /^[a-z]+$/, `each entry is a short change id: ${head}`);

  const leftover = (revset) =>
    capture(dir, "log", "-r", revset, "--no-graph", "-T", 'commit_id.short() ++ "\n"')
      .split("\n")
      .filter((line) => line !== "");

  // Without the head exclusion, every leftover here is a workspace's `@` — including the one this
  // run is not standing in, which is how a sweep rewrites somebody else's working copy.
  assert.equal(
    leftover("(all() ~ ::main@origin) & mutable()").length,
    2,
    "the fixture must leave every workspace head as a leftover, or the exclusion proves nothing",
  );

  const operand = `(all() ~ ::main@origin) & mutable() ~ (${heads.join("|")})`;
  assert.deepEqual(leftover(operand), [], `no workspace head is sweepable: ${leftover(operand)}`);
});
