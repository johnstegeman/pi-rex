// Provisioning a fresh workspace copy from its lockfiles.
//
// Provisioning is not VCS work: it walks the copy's directories for lockfiles and runs the
// matching install. So the trees here are real (`mkdtempSync` in `os.tmpdir()` — never the
// real repo, whose `.git` and `node_modules` would change what the walk sees), while `exec` is
// the table-driven double: what a test needs to pin is *which* install ran and *in which*
// directory, and a real `npm ci` would take minutes and prove neither.
//
// Two rules shape this file:
//   - the lockfile is the whole configuration. There is no config file, no environment
//     variable and no task runner: a directory with a lockfile is provisioned, and a directory
//     with a `package.json` and no lockfile is not (a guessed `npm install` would invent
//     dependencies that the repo's lockfile never agreed to).
//   - the order is deterministic — sorted by relative path — because the same copy must
//     provision the same way twice, and the reported lines are what a caller reads back.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { TIMEOUT_EXIT, VcsError, provisionWorkspace } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

/**
 * A real tree in `os.tmpdir()`, removed when the test ends. `files` maps a relative path to the
 * bytes to write there; the parent directories are created. An empty string is enough for a
 * lockfile — nothing in this module reads one.
 */
function tree(t, files) {
  const root = mkdtempSync(join(tmpdir(), "pi-vcs-provision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [path, contents] of Object.entries(files)) {
    const absolute = join(root, path);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, contents);
  }
  return root;
}

/**
 * The recorded calls reduced to what most of these tests are about — the command line and the
 * directory it ran in. The timeout is pinned once, in its own test below, so a test that only cares
 * about "which install ran where" does not have to repeat the bound.
 */
const where = (calls) => calls.map(({ line, cwd }) => ({ line, cwd }));

test("a package-lock.json is provisioned with npm ci, in its own directory", async (t) => {
  const root = tree(t, { "pkg/package.json": "{}", "pkg/package-lock.json": "{}" });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  assert.deepEqual(await provisionWorkspace(exec, root), ["npm ci in pkg"]);
  // Exactly one command, with the lockfile's directory as its cwd: `calls` is deep-equal to a
  // one-element list so a second install (or one run from the workspace root) fails the test
  // instead of hiding behind an `includes`.
  assert.deepEqual(where(calls), [{ line: "npm ci", cwd: join(root, "pkg") }]);
});

test("each lockfile picks its own install command", async (t) => {
  // The exact command line is the contract: `--frozen-lockfile` / `--immutable` are what make
  // an install reproduce the lockfile instead of quietly updating it.
  const cases = [
    { files: { "pkg/package.json": "{}", "pkg/pnpm-lock.yaml": "" }, command: "pnpm install --frozen-lockfile", line: "pnpm install in pkg" },
    { files: { "pkg/package.json": "{}", "pkg/yarn.lock": "" }, command: "yarn install --immutable", line: "yarn install in pkg" },
    { files: { "pkg/package.json": "{}", "pkg/bun.lock": "" }, command: "bun install --frozen-lockfile", line: "bun install in pkg" },
    { files: { "pkg/package.json": "{}", "pkg/bun.lockb": "" }, command: "bun install --frozen-lockfile", line: "bun install in pkg" },
    // uv.lock needs no package.json — a Python project has no reason to have one.
    { files: { "pkg/uv.lock": "" }, command: "uv sync", line: "uv sync in pkg" },
  ];

  for (const { files, command, line } of cases) {
    const root = tree(t, files);
    const { exec, calls } = fakeExec({ [command]: {} });
    assert.deepEqual(await provisionWorkspace(exec, root), [line], `${command} was not chosen`);
    assert.deepEqual(where(calls), [{ line: command, cwd: join(root, "pkg") }], `${command} ran in the wrong place`);
  }
});

test("a package.json with no lockfile provisions nothing", async (t) => {
  const root = tree(t, { "pkg/package.json": "{}", "pkg/src/index.ts": "export {};\n" });
  // The table is empty, so any command at all throws "unexpected command" — the assertion below
  // is the one that reads as a failure message.
  const { exec, calls } = fakeExec({});

  assert.deepEqual(await provisionWorkspace(exec, root), []);
  assert.equal(calls.length, 0, `provisioning guessed a command: ${lines(calls).join(" | ")}`);
});

test("a JS lockfile without a package.json provisions nothing", async (t) => {
  // "Both" is the condition, not "either": a stray package-lock.json (a copied artifact, a
  // deleted manifest) names a package that is not here.
  const root = tree(t, { "pkg/package-lock.json": "{}" });
  const { exec, calls } = fakeExec({});

  assert.deepEqual(await provisionWorkspace(exec, root), []);
  assert.equal(calls.length, 0, `provisioning guessed a command: ${lines(calls).join(" | ")}`);
});

test("nested packages are each provisioned, in sorted order by relative path", async (t) => {
  const root = tree(t, {
    "zeta/package.json": "{}",
    "zeta/package-lock.json": "{}",
    "alpha/package.json": "{}",
    "alpha/yarn.lock": "",
    "alpha/deep/package.json": "{}",
    "alpha/deep/package-lock.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": {}, "yarn install --immutable": {} });

  // Sorted by path, not by command line: "yarn install in alpha" sorts first even though
  // "npm ci …" would sort first as a string. Both the answer and the runs follow that order, so
  // two identical copies provision identically.
  assert.deepEqual(await provisionWorkspace(exec, root), [
    "yarn install in alpha",
    "npm ci in alpha/deep",
    "npm ci in zeta",
  ]);
  assert.deepEqual(where(calls), [
    { line: "yarn install --immutable", cwd: join(root, "alpha") },
    { line: "npm ci", cwd: join(root, "alpha", "deep") },
    { line: "npm ci", cwd: join(root, "zeta") },
  ]);
});

test("the workspace root itself is provisioned as \".\"", async (t) => {
  const root = tree(t, { "package.json": "{}", "package-lock.json": "{}" });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  assert.deepEqual(await provisionWorkspace(exec, root), ["npm ci in ."]);
  assert.deepEqual(where(calls), [{ line: "npm ci", cwd: root }]);
});

test("node_modules, .git, .jj, .venv, dist, build and target are not walked", async (t) => {
  // Every one of these can hold a manifest that must not be provisioned: installed packages,
  // VCS internals, a virtualenv, and build output. Walking them would run an install inside a
  // dependency, or rewrite a build artifact's tree.
  const root = tree(t, {
    "node_modules/x/package.json": "{}",
    "node_modules/x/package-lock.json": "{}",
    ".git/hooks/package.json": "{}",
    ".git/hooks/yarn.lock": "",
    ".jj/package.json": "{}",
    ".jj/bun.lock": "",
    ".venv/package.json": "{}",
    ".venv/uv.lock": "",
    "dist/package.json": "{}",
    "dist/pnpm-lock.yaml": "",
    "build/package.json": "{}",
    "build/bun.lockb": "",
    "target/package.json": "{}",
    "target/uv.lock": "",
  });
  const { exec, calls } = fakeExec({});

  assert.deepEqual(await provisionWorkspace(exec, root), []);
  assert.equal(calls.length, 0, `provisioning walked a skipped directory: ${lines(calls).join(" | ")}`);
});

test("a failing install throws, naming the directory and the command", async (t) => {
  const root = tree(t, { "pkg/package.json": "{}", "pkg/package-lock.json": "{}" });
  const { exec } = fakeExec({ "npm ci": { code: 1, stderr: "boom\n" } });

  await assert.rejects(
    () => provisionWorkspace(exec, root),
    (error) =>
      error instanceof VcsError &&
      error.verb === "workspace.new" &&
      /npm ci in pkg/.test(error.message) &&
      error.message.includes(join(root, "pkg")) &&
      /boom/.test(error.message),
    "a failed install must name the command and the directory in the copy that is left half-provisioned",
  );
});

test("a failing install stops the walk, so later packages are not installed over it", async (t) => {
  const root = tree(t, {
    "a/package.json": "{}",
    "a/package-lock.json": "{}",
    "b/package.json": "{}",
    "b/package-lock.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": { code: 127, stderr: "npm: not found" } });

  await assert.rejects(() => provisionWorkspace(exec, root), (error) => error instanceof VcsError);
  assert.deepEqual(lines(calls), ["npm ci"]);
});

test("every install is bounded by a timeout — a stalled install must not hold a slot forever", async (t) => {
  // Provisioning happens inside workspace creation, which happens while a subagent's pool slot is
  // held. An install with no timeout could hold that slot for the rest of the session, and nothing
  // upstream would ever interrupt it. 15 minutes is the bound; the literal is asserted so lowering
  // it is a visible edit rather than a quiet policy change.
  const root = tree(t, { "package-lock.json": "", "package.json": "{}" });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  await provisionWorkspace(exec, root);

  assert.equal(calls[0].line, "npm ci");
  assert.equal(calls[0].timeoutMs, 15 * 60 * 1000);
});

test("a timed-out install that left stderr still says it timed out", async (t) => {
  // stderr usually wins the error text, but here it would hide the only signal that matters: an
  // install killed at its bound can leave a progress line, and "npm notice: still resolving" reads
  // as an ordinary failure rather than "this install hung".
  const root = tree(t, { "package-lock.json": "", "package.json": "{}" });
  const { exec } = fakeExec({ "npm ci": { code: TIMEOUT_EXIT, stderr: "npm notice: still resolving\n" } });

  await assert.rejects(
    () => provisionWorkspace(exec, root),
    (error) =>
      error instanceof VcsError &&
      /npm notice: still resolving/.test(error.message) &&
      /exited 124/.test(error.message),
  );
});

test("an install that hits its timeout is reported as the existing 124 failure", async (t) => {
  // The bound produces TIMEOUT_EXIT (124), not a special case: the failure text already says
  // "exited 124", which is what every other bounded command in this package says.
  const root = tree(t, { "package-lock.json": "", "package.json": "{}" });
  const { exec } = fakeExec({ "npm ci": { code: TIMEOUT_EXIT, stderr: "" } });

  await assert.rejects(
    () => provisionWorkspace(exec, root),
    (error) =>
      error instanceof VcsError && /npm ci in \. failed/.test(error.message) && /exited 124/.test(error.message),
  );
});

// ---------------------------------------------------------------------------------------------
// Narrowing the run: one package, one budget, and a way to stop
//
// The whole-tree walk is five sequential cold installs in this repo, and a copy made for one gate
// needs one of them. The three knobs below are what a caller uses to say so; none of them changes
// what the default walk does.
// ---------------------------------------------------------------------------------------------

test("scoped to a package: the workspace root and that package, and nothing else", async (t) => {
  const root = tree(t, {
    "package.json": "{}",
    "package-lock.json": "",
    "packages/a/package.json": "{}",
    "packages/a/package-lock.json": "",
    "packages/b/package.json": "{}",
    "packages/b/package-lock.json": "",
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  const done = await provisionWorkspace(exec, root, { packageDir: "packages/b" });

  assert.deepEqual(where(calls), [
    { line: "npm ci", cwd: root },
    { line: "npm ci", cwd: join(root, "packages/b") },
  ]);
  assert.deepEqual(done, ["npm ci in .", "npm ci in packages/b"]);
});

test("scoped into a workspace copy installs the root alone: its lock covers the member", async (t) => {
  // A workspace member in a healthy monorepo has no lockfile of its own — the root's frozen install
  // builds the whole tree, members included. Refusing that as "there is no lockfile to install in
  // packages/b" was wrong for exactly the copies a scoped provision exists to serve, so a root that
  // holds a lock and declares `workspaces` is the whole answer.
  const root = tree(t, {
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    "package-lock.json": "{}",
    "packages/b/package.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  assert.deepEqual(await provisionWorkspace(exec, root, { packageDir: "packages/b" }), ["npm ci in ."]);
  assert.deepEqual(where(calls), [{ line: "npm ci", cwd: root }]);
});

test("scoped into a workspace copy at a directory that is not there is still a refusal", async (t) => {
  // The workspace early return above answers "the root's lock covers the member" — but only for a
  // member that exists. Fired before anything looked at `packageDir`, it turned a typo'd directory
  // into a silent success: the caller got `["npm ci in ."]` and then ran its gate somewhere that
  // is not there. A misspelt directory is a refusal that lists what the copy holds, workspace or
  // not.
  const root = tree(t, {
    "package.json": JSON.stringify({ name: "root", workspaces: ["packages/*"] }),
    "package-lock.json": "{}",
    "packages/b/package.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  await assert.rejects(
    () => provisionWorkspace(exec, root, { packageDir: "packages/nope" }),
    (error) =>
      error instanceof VcsError && error.verb === "workspace.new" && /packages\/nope/.test(error.message),
  );
  assert.deepEqual(lines(calls), [], "a directory that is not there must not be provisioned");
});

test("scoped to a package with no lockfile is a refusal, not an empty provision", async (t) => {
  // A copy scoped to a package that has nothing to install would come back "provisioned with
  // nothing" — which reads as a complete answer. The caller named a gate; there is no lockfile for
  // it to run against, and that is worth stopping for.
  const root = tree(t, { "package.json": "{}", "package-lock.json": "", "packages/b/package.json": "{}" });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  await assert.rejects(
    () => provisionWorkspace(exec, root, { packageDir: "packages/b" }),
    (error) =>
      error instanceof VcsError && error.verb === "workspace.new" && /packages\/b/.test(error.message),
  );
  assert.deepEqual(lines(calls), []);
});

test("scoped to a directory outside the copy is refused", async (t) => {
  const root = tree(t, { "package.json": "{}", "package-lock.json": "" });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  await assert.rejects(
    () => provisionWorkspace(exec, root, { packageDir: "../elsewhere" }),
    (error) => error instanceof VcsError && /not inside the copy/.test(error.message),
  );
  assert.deepEqual(lines(calls), [], "nothing outside the copy may be installed into");
});

test("a cancelled run stops between installs, and says the copy is not provisioned", async (t) => {
  const root = tree(t, {
    "package-lock.json": "",
    "package.json": "{}",
    "packages/a/package-lock.json": "",
    "packages/a/package.json": "{}",
    "packages/b/package-lock.json": "",
    "packages/b/package.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });
  let installs = 0;

  await assert.rejects(
    () =>
      provisionWorkspace(exec, root, {
        // Cancelled as soon as the first install has run: the loop must notice before the second.
        cancelled: () => installs++ > 0,
      }),
    (error) =>
      error instanceof VcsError &&
      /cancelled between installs/.test(error.message) &&
      /not provisioned/.test(error.message),
  );
  assert.equal(calls.length, 1, `only the first install may run: ${lines(calls).join(" | ")}`);
});

test("one budget for the whole run, and each install gets what is left of it", async (t) => {
  // The aggregate bound is the caller's, not per install: five cold installs at fifteen minutes
  // each is seventy-five minutes of a held pool slot, which is what provisioning with no budget
  // means.
  const root = tree(t, {
    "package-lock.json": "",
    "package.json": "{}",
    "packages/a/package-lock.json": "",
    "packages/a/package.json": "{}",
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });

  await provisionWorkspace(exec, root, { budgetMs: 60_000 });

  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.ok(call.timeoutMs > 0 && call.timeoutMs <= 60_000, `bounded by the budget: ${call.timeoutMs}`);
  }
  // And the per-install bound still caps it: a budget larger than 15 minutes does not raise any
  // single install's bound.
  const large = fakeExec({ "npm ci": {} });
  await provisionWorkspace(large.exec, root, { budgetMs: 60 * 60 * 1000 });
  assert.equal(large.calls[0].timeoutMs, 15 * 60 * 1000);
});

test("a single root lockfile installs once, at the copy's root", async (t) => {
  // The collapsed tree: one lockfile at the workspace root, and members that have a manifest but
  // no lockfile of their own. A workspace install covers every member, so the answer is one
  // install at the root — not one per package (five cold installs in this repo, each producing a
  // tree of its own).
  const root = tree(t, {
    "package.json": '{"workspaces":["packages/*"]}',
    "package-lock.json": "{}",
    "packages/a/package.json": '{"name":"a"}',
    "packages/b/package.json": '{"name":"b"}',
  });
  const { exec, calls } = fakeExec({ "npm ci": {} });
  assert.deepEqual(await provisionWorkspace(exec, root), ["npm ci in ."]);
  assert.deepEqual(where(calls), [{ line: "npm ci", cwd: root }]);
});
