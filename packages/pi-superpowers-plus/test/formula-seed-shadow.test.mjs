// Extension-entry wiring test for the repo-local shadow warning in formula-seed.ts.
// Node strips the TS types; the entry's only pi import is `import type`, erased.
// The warning is the one thing that must be visible when a repo-local formula silently
// shadows the seeded user-level symlink (bd search path #2 wins over path #3).
// The checkout root is the jj WRAPPER, derived as the design's §3.3 says: `jj workspace
// root` names the workspace, `<root>/.jj/repo` is a file holding a relative path to the
// shared store, and the store's dirname twice is the wrapper. Never git.
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { deriveCheckoutRoot } from "../extensions/formula-seed.mjs";
import { warnOnRepoLocalShadow } from "../extensions/formula-seed.ts";

const FORMULA = "superpowers-workflow.formula.toml";
// What jj writes into a colocated workspace's `.jj/repo`: a relative path to the shared store.
const REPO_POINTER = "../../.jj/repo\n";

// A `git` ahead on PATH that touches a marker and fails: the entry must never spawn it.
const SHIM_DIR = mkdtempSync(join(tmpdir(), "fshadow-shim-"));
const GIT_MARKER = join(SHIM_DIR, "git-ran");
writeFileSync(join(SHIM_DIR, "git"), `#!/bin/sh\ntouch ${JSON.stringify(GIT_MARKER)}\nexit 1\n`);
chmodSync(join(SHIM_DIR, "git"), 0o755);
process.env.PATH = `${SHIM_DIR}:${process.env.PATH}`;

/**
 * The wrapper layout: `<dir>/wrapper/.jj/repo` is the shared store; `<dir>/wrapper/main`
 * is a workspace whose `.jj/repo` file points back at it. bd's checkout root is the
 * WRAPPER, so that is where the shadowing formula belongs.
 */
function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fshadow-"));
  const wrapper = join(dir, "wrapper");
  const workspace = join(wrapper, "main");
  mkdirSync(join(wrapper, ".jj", "repo"), { recursive: true });
  mkdirSync(join(workspace, ".jj"), { recursive: true });
  writeFileSync(join(workspace, ".jj", "repo"), REPO_POINTER);
  const sourceDir = join(dir, "pkg", "formulas");
  mkdirSync(sourceDir, { recursive: true });
  const source = join(sourceDir, FORMULA);
  writeFileSync(source, '[formula]\nid = "superpowers-workflow"\n');
  return {
    dir,
    wrapper,
    workspace,
    source,
    repoPath: join(wrapper, ".beads", "formulas", FORMULA),
    workspaceRepoPath: join(workspace, ".beads", "formulas", FORMULA),
  };
}

/** A fake pi.exec that answers one `jj workspace root` probe; null = not a jj workspace. */
function fakeExec(workspaceRoot) {
  const calls = [];
  return {
    calls,
    exec: async (cmd, args, opts) => {
      calls.push([cmd, ...args, opts?.cwd]);
      if (cmd === "git") throw new Error("formula-seed must probe jj, not git");
      if (cmd !== "jj") return { code: 0, stdout: "", stderr: "" };
      // jj's real shape outside a repo: exit 1, no stdout.
      if (workspaceRoot === null) return { code: 1, stdout: "", stderr: 'Error: There is no jj repo in "."' };
      return { code: 0, stdout: `${workspaceRoot}\n`, stderr: "" };
    },
  };
}

const captureWarn = () => {
  const warnings = [];
  return { warnings, warn: (msg) => warnings.push(msg) };
};

const jjCalls = (calls) => calls.filter((c) => c[0] === "jj");
const gitCalls = (calls) => calls.filter((c) => c[0] === "git");

const realIo = {
  statRepoPointer: (file) => {
    try {
      const st = statSync(file);
      return { isDirectory: st.isDirectory() };
    } catch {
      return null;
    }
  },
  readRepoPointer: (file) => {
    try {
      return readFileSync(file, "utf8");
    } catch {
      return null;
    }
  },
  realpath: (p) => {
    try {
      return realpathSync(p);
    } catch {
      return null;
    }
  },
};

// ---------- deriveCheckoutRoot: the two-dirname derivation, without a repository ----------
{
  const s = scratch();
  try {
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: s.workspace, ...realIo }),
      realpathSync(s.wrapper),
      "workspace root + `.jj/repo` POINTER -> the wrapper",
    );
    // The other shape jj writes: `<root>/.jj/repo` is the store DIRECTORY itself (the
    // wrapper's own workspace, or any plain jj project), where dirname twice is the root.
    const plain = join(s.dir, "plain", "project");
    mkdirSync(join(plain, ".jj", "repo"), { recursive: true });
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: plain, ...realIo }),
      realpathSync(plain),
      "workspace root + `.jj/repo` DIRECTORY -> the workspace root itself",
    );
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: s.wrapper, ...realIo }),
      realpathSync(s.wrapper),
      "the wrapper as its own workspace (directory store) -> the wrapper",
    );
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: join(s.wrapper, "absent"), ...realIo }),
      null,
      "no `.jj/repo` at all -> null, never a guessed root",
    );
    assert.equal(deriveCheckoutRoot({ workspaceRoot: null, ...realIo }), null, "no workspace root -> null");
    assert.equal(deriveCheckoutRoot({ workspaceRoot: "  ", ...realIo }), null, "a blank workspace root -> null");
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: s.workspace, ...realIo, readRepoPointer: () => "  \n" }),
      null,
      "a blank pointer -> null",
    );
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: s.workspace, ...realIo, realpath: () => null }),
      null,
      "a pointer that does not resolve -> null",
    );
    assert.equal(
      deriveCheckoutRoot({
        workspaceRoot: s.workspace,
        ...realIo,
        readRepoPointer: () => {
          throw new Error("EACCES");
        },
      }),
      null,
      "an unreadable pointer -> null, never a throw",
    );
    assert.equal(
      deriveCheckoutRoot({
        workspaceRoot: s.workspace,
        ...realIo,
        statRepoPointer: () => {
          throw new Error("EACCES");
        },
      }),
      null,
      "an un-stat-able pointer -> null, never a throw",
    );
    assert.equal(
      deriveCheckoutRoot({
        workspaceRoot: s.workspace,
        ...realIo,
        statRepoPointer: undefined,
        readRepoPointer: undefined,
        realpath: undefined,
      }),
      null,
      "an incomplete injection -> null, never a throw",
    );

    // A pointer that resolves somewhere other than a `<wrapper>/.jj/repo` store is not a wrapper.
    mkdirSync(join(s.dir, "elsewhere", "store"), { recursive: true });
    writeFileSync(join(s.workspace, ".jj", "repo"), "../../../elsewhere/store\n");
    assert.equal(
      deriveCheckoutRoot({ workspaceRoot: s.workspace, ...realIo }),
      null,
      "a pointer into a non-`.jj/repo` store -> null",
    );
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- differing repo-local file -> one warning naming both paths ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale copy with no wrap-up step\n");
    const { warnings, warn } = captureWarn();
    const { exec, calls } = fakeExec(s.workspace);
    await warnOnRepoLocalShadow({ exec, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 1, `warns exactly once; got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /repo-local formula shadows the packaged one/);
    assert.ok(warnings[0].includes(s.repoPath), "names the repo-local path in the wrapper");
    assert.ok(warnings[0].includes(s.source), "names the packaged path");
    assert.match(warnings[0], /bd reads the repo-local copy/);
    assert.equal(jjCalls(calls).length, 1, "one jj call at most");
    assert.equal(gitCalls(calls).length, 0, "the probe asks jj, never git");
    assert.equal(
      readFileSync(s.repoPath, "utf8"),
      "stale copy with no wrap-up step\n",
      "no writes to the repo-local path",
    );
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- the wrapper as its own workspace (DIRECTORY store) -> warns ----------
{
  const s = scratch();
  try {
    // `<wrapper>/.jj/repo` is the store DIRECTORY here: the shape jj writes for the wrapper's
    // own workspace and for any plain jj project. The wrapper is where bd's search-path-#2
    // `.beads/formulas` lives, so the shadow check must fire there too.
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale copy with no wrap-up step\n");
    const { warnings, warn } = captureWarn();
    const { exec, calls } = fakeExec(s.wrapper);
    await warnOnRepoLocalShadow({ exec, cwd: s.wrapper, sourcePath: s.source, warn });
    assert.equal(warnings.length, 1, `warns exactly once; got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /repo-local formula shadows the packaged one/);
    assert.ok(
      warnings[0].includes(realpathSync(s.wrapper)),
      "names the repo-local path under the directory-store root",
    );
    assert.ok(warnings[0].includes(s.source), "names the packaged path");
    assert.equal(jjCalls(calls).length, 1, "one jj call at most");
    assert.equal(gitCalls(calls).length, 0, "the probe asks jj, never git");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- no repo-local file -> silent ----------
{
  const s = scratch();
  try {
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec(s.workspace);
    await warnOnRepoLocalShadow({ exec, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "silent when no repo-local file exists");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- byte-identical repo-local file -> silent ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, readFileSync(s.source));
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec(s.workspace);
    await warnOnRepoLocalShadow({ exec, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "silent when the repo-local copy matches the package");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- a shadow in the WORKSPACE, not the wrapper -> silent (bd reads the wrapper) ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.workspaceRepoPath), { recursive: true });
    writeFileSync(s.workspaceRepoPath, "stale copy with no wrap-up step\n");
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec(s.workspace);
    await warnOnRepoLocalShadow({ exec, cwd: s.workspace, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "only the wrapper is bd's checkout root");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- not a jj workspace -> silent, no throw ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale\n");
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec(null);
    await warnOnRepoLocalShadow({ exec, cwd: s.workspace, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "silent when the checkout root cannot be resolved");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- a jj workspace whose pointer is unusable -> silent, no throw ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale\n");
    rmSync(join(s.workspace, ".jj", "repo"));
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec(s.workspace);
    await warnOnRepoLocalShadow({ exec, cwd: s.workspace, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "no derivable wrapper means no shadow check");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- exec throwing -> silent, no throw ----------
{
  const s = scratch();
  try {
    const { warnings, warn } = captureWarn();
    const exec = async () => {
      throw new Error("no jj on PATH");
    };
    await warnOnRepoLocalShadow({ exec, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "a jj failure never throws or warns");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- no exec available (pi-less load) -> silent, no throw ----------
{
  const s = scratch();
  try {
    const { warnings, warn } = captureWarn();
    await warnOnRepoLocalShadow({ exec: undefined, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "missing exec is a silent no-op");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

assert.ok(!existsSync(GIT_MARKER), "formula-seed must never spawn git (the PATH shim ran)");
rmSync(SHIM_DIR, { recursive: true, force: true });

console.log("\nformula-seed-shadow: all assertions passed");
