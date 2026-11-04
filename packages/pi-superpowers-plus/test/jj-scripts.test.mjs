// Behaviour tests for the two SDD scripts that drive the VCS: `sdd-workspace`
// (where a plan's artifacts live) and `review-package` (the diff a reviewer
// reads). Both are run against a real jj repo with a `git` shim first on PATH,
// so a single git invocation fails the run loudly instead of quietly working —
// the doctrine is "no script in this package invokes git".
//
// The fixture is a real jj repo, not a fake: jj is part of the world now (the
// package gate installs it), and these tests exercise jj's own range, diff and
// workspace-root behaviour, not our parsing of it.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const scriptsSrc = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "skills",
  "subagent-driven-development",
  "scripts",
);

// The gate requires jj (§6 of the jj design): a missing jj is a failure, never a
// skip, so the suite can never pass by testing nothing — and the failure must say
// so, not surface as an opaque `command -v` failure.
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
/** Marker file the git shim touches; its presence proves git ran. */
const GIT_MARKER = "git-invoked";

/** Run jj in `cwd` with a fixed identity, so the fixture does not need a global config. */
function jj(cwd, ...args) {
  return execFileSync(jjPath, [...JJ_IDENTITY, ...args], { cwd, encoding: "utf8" });
}

/** The change id of revset `rev` in `cwd` — a change id, never a commit sha. */
function changeId(cwd, rev) {
  return jj(cwd, "log", "-r", rev, "--no-graph", "-T", "change_id.short()").trim();
}

/**
 * A jj repo with three changes, plus a `git` shim that fails loudly and copies
 * of both scripts in a sibling directory (review-package resolves sdd-workspace
 * from its own location, so the two must stay together; keeping them outside the
 * repo leaves the working copy untouched).
 */
function initFixture() {
  const root = mkdtempSync(join(tmpdir(), "jj-scripts-"));
  const repo = join(root, "repo");
  const scripts = join(root, "scripts");
  const shim = join(root, "shim");
  mkdirSync(repo);
  mkdirSync(scripts);
  mkdirSync(shim);
  jj(repo, "git", "init", "--colocate");

  writeFileSync(join(repo, "notes.md"), "zero\n");
  jj(repo, "commit", "-m", "zero");
  const base = changeId(repo, "@-");
  writeFileSync(join(repo, "a.txt"), "one\n");
  jj(repo, "commit", "-m", "one");
  writeFileSync(join(repo, "b.txt"), "two\n");
  jj(repo, "commit", "-m", "two");
  const head = changeId(repo, "@-");

  cpSync(join(scriptsSrc, "review-package"), join(scripts, "review-package"));
  cpSync(join(scriptsSrc, "sdd-workspace"), join(scripts, "sdd-workspace"));
  const gitShim = join(shim, "git");
  // The shim both says so on stderr and drops a marker file beside itself: a
  // `git … 2>/dev/null || true` would hide the message but not the marker.
  writeFileSync(
    gitShim,
    `#!/usr/bin/env bash\ntouch ${JSON.stringify(join(shim, GIT_MARKER))}\necho 'git must not be invoked' >&2\nexit 1\n`,
  );
  chmodSync(gitShim, 0o755);

  return { root, repo, scripts, base, head };
}

/** Run one script in the fixture repo with the shim ahead of jj on PATH. */
function runScript(fixture, script, args) {
  const result = spawnSync("bash", [join(fixture.scripts, script), ...args], {
    cwd: fixture.repo,
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(fixture.root, "shim")}:${jjBinDir}:${process.env.PATH}` },
  });
  assert.ok(
    !existsSync(join(fixture.root, "shim", GIT_MARKER)),
    `${script} must not invoke git (the shim ran): ${result.stdout}${result.stderr}`,
  );
  assert.ok(
    !`${result.stdout}${result.stderr}`.includes("git must not be invoked"),
    `${script} must not invoke git: ${result.stdout}${result.stderr}`,
  );
  return result;
}

/** The lines of the `## <heading>` section of a review package, up to the next `## `. */
function section(text, heading) {
  const lines = text.split("\n");
  const start = lines.indexOf(`## ${heading}`);
  assert.notEqual(start, -1, `review package has no '## ${heading}' section:\n${text}`);
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return (end === -1 ? rest : rest.slice(0, end)).filter((line) => line.trim() !== "");
}

/** Remove a fixture, shim and all. */
function cleanup(fixture) {
  rmSync(fixture.root, { recursive: true, force: true });
}

test("review-package: lists jj change ids for the range and diffs it", () => {
  const fixture = initFixture();
  try {
    const result = runScript(fixture, "review-package", ["mol-test", fixture.base, fixture.head]);
    assert.equal(result.status, 0, `review-package must exit 0: ${result.stdout}${result.stderr}`);

    const out = join(fixture.repo, ".superpowers", "sdd", "mol-test", `review-${fixture.base}..${fixture.head}.diff`);
    assert.ok(existsSync(out), `default OUTFILE must live in the plan workspace; looked for ${out}`);
    const text = readFileSync(out, "utf8");

    const commits = section(text, "Commits");
    assert.equal(commits.length, 2, `one line per change in the range:\n${text}`);
    for (const line of commits) {
      const id = line.split(" ")[0];
      // jj change ids are 12 lowercase letters; a commit sha would be hex and 40 long.
      assert.match(id, /^[a-z]{12}$/, `the commit list must carry change ids, not shas: ${line}`);
    }
    assert.match(commits.join("\n"), /\bone\b/, "the first change's description is listed");
    assert.match(commits.join("\n"), /\btwo\b/, "the second change's description is listed");

    const diff = section(text, "Diff").join("\n");
    assert.match(diff, /diff --git a\/a\.txt b\/a\.txt/, "the range's first file is diffed");
    assert.match(diff, /diff --git a\/b\.txt b\/b\.txt/, "the range's second file is diffed");
    assert.ok(!diff.includes("notes.md"), "a change outside the range is not diffed");

    assert.match(result.stdout, /^wrote .*review-.*: 2 commit\(s\), \d+ bytes$/m, `stdout contract: ${result.stdout}`);
  } finally {
    cleanup(fixture);
  }
});

test("review-package: '-- <paths>' scopes the diff to those paths only", () => {
  const fixture = initFixture();
  try {
    const out = join(fixture.repo, "scoped.diff");
    const result = runScript(fixture, "review-package", ["mol-test", fixture.base, fixture.head, out, "--", "b.txt"]);
    assert.equal(result.status, 0, `scoped review-package must exit 0: ${result.stdout}${result.stderr}`);
    const text = readFileSync(out, "utf8");
    const diffs = text.match(/^diff --git/gm) ?? [];
    assert.equal(diffs.length, 1, `a path-scoped package carries one diff, not the whole range:\n${text}`);
    assert.match(text, /diff --git a\/b\.txt b\/b\.txt/, "the scoped path is diffed");
    assert.ok(!text.includes("diff --git a/a.txt"), "the unscoped sibling file must not be diffed");
    assert.match(text, /## Files changed \(scoped to 1 path\(s\)\)/, "the scoped heading is kept");

    // A declared path is literal. jj's bare filesets are prefix-glob patterns, so a
    // bare '*.txt' here would match a.txt AND b.txt (a fail-open in exactly the mode
    // wave-parallel relies on); with the literal-prefix matcher it matches nothing.
    const wildcardOut = join(fixture.repo, "wildcard.diff");
    const wildcard = runScript(fixture, "review-package", [
      "mol-test",
      fixture.base,
      fixture.head,
      wildcardOut,
      "--",
      "*.txt",
    ]);
    assert.equal(
      wildcard.status,
      0,
      `a wildcard path is a literal, not an error: ${wildcard.stdout}${wildcard.stderr}`,
    );
    const wildcardText = readFileSync(wildcardOut, "utf8");
    assert.equal(
      (wildcardText.match(/^diff --git/gm) ?? []).length,
      0,
      `a declared path must be literal, so '*.txt' matches no file: \n${wildcardText}`,
    );

    // Two declared paths must not turn into two separators: a second '--' would be
    // parsed as a fileset of its own and warn 'No matching entries' on every
    // multi-file wave review (wave-parallel forwards item.files verbatim).
    const twoOut = join(fixture.repo, "two.diff");
    const two = runScript(fixture, "review-package", [
      "mol-test",
      fixture.base,
      fixture.head,
      twoOut,
      "--",
      "a.txt",
      "b.txt",
    ]);
    assert.equal(two.status, 0, `two-path review-package must exit 0: ${two.stdout}${two.stderr}`);
    assert.ok(!two.stderr.includes("No matching entries"), `two paths must not leave a stray separator: ${two.stderr}`);
    const twoText = readFileSync(twoOut, "utf8");
    assert.equal((twoText.match(/^diff --git/gm) ?? []).length, 2, `both declared paths are diffed:\n${twoText}`);
    assert.match(twoText, /## Files changed \(scoped to 2 path\(s\)\)/, "the scoped count is the declared paths'");
  } finally {
    cleanup(fixture);
  }
});

test("review-package: '--' with no paths exits 2 instead of widening the diff", () => {
  const fixture = initFixture();
  try {
    const result = runScript(fixture, "review-package", [
      "mol-test",
      fixture.base,
      fixture.head,
      join(fixture.repo, "empty.diff"),
      "--",
    ]);
    assert.equal(result.status, 2, `the empty-paths guard must exit 2: ${result.stdout}${result.stderr}`);
    assert.match(result.stderr, /'--' given with no paths/);
    assert.ok(!existsSync(join(fixture.repo, "empty.diff")), "the guard fires before anything is written");
  } finally {
    cleanup(fixture);
  }
});

test("review-package: a bad BASE or HEAD exits 2 naming the operand", () => {
  const fixture = initFixture();
  try {
    const badBase = runScript(fixture, "review-package", [
      "mol-test",
      "not-a-change",
      fixture.head,
      join(fixture.repo, "bad.diff"),
    ]);
    assert.equal(badBase.status, 2, `a bad BASE must exit 2: ${badBase.stdout}${badBase.stderr}`);
    assert.match(badBase.stderr, /bad BASE: not-a-change/);

    const badHead = runScript(fixture, "review-package", [
      "mol-test",
      fixture.base,
      "not-a-change",
      join(fixture.repo, "bad.diff"),
    ]);
    assert.equal(badHead.status, 2, `a bad HEAD must exit 2: ${badHead.stdout}${badHead.stderr}`);
    assert.match(badHead.stderr, /bad HEAD: not-a-change/);
  } finally {
    cleanup(fixture);
  }
});

test("sdd-workspace: prints the workspace-local plan directory and creates it", () => {
  const fixture = initFixture();
  try {
    const result = runScript(fixture, "sdd-workspace", ["mol-test"]);
    assert.equal(result.status, 0, `sdd-workspace must exit 0: ${result.stdout}${result.stderr}`);
    const printed = result.stdout.trim();
    assert.ok(
      printed.endsWith(join(".superpowers", "sdd", "mol-test")),
      `sdd-workspace prints the plan's directory: ${printed}`,
    );
    assert.equal(
      printed,
      join(realpathSync(fixture.repo), ".superpowers", "sdd", "mol-test"),
      "an absolute path inside the current jj workspace",
    );
    assert.ok(existsSync(printed), "the plan directory exists");
    assert.equal(
      readFileSync(join(fixture.repo, ".superpowers", "sdd", ".gitignore"), "utf8"),
      "*\n",
      "the workspace keeps its self-ignoring root .gitignore",
    );

    // Nothing the scripts wrote may show up as an unignored file: the self-ignoring
    // .gitignore is what keeps artifacts out of the working-copy snapshot.
    const status = jj(fixture.repo, "status");
    assert.ok(!status.includes(".superpowers"), `.superpowers must stay ignored:\n${status}`);

    const badSlug = runScript(fixture, "sdd-workspace", ["../escape"]);
    assert.equal(badSlug.status, 2, "a slug with a path separator must be rejected");
    assert.match(badSlug.stderr, /invalid slug: \.\.\/escape/);
  } finally {
    cleanup(fixture);
  }
});
