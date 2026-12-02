// Extension-entry wiring test for the repo-local shadow warning in formula-seed.ts.
// Node strips the TS types; the entry's only pi import is `import type`, erased.
// The warning is the one thing that must be visible when a repo-local formula silently
// shadows the seeded user-level symlink (bd search path #2 wins over path #3).
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { warnOnRepoLocalShadow } from "../extensions/formula-seed.ts";

const FORMULA = "superpowers-workflow.formula.toml";

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "fshadow-"));
  const sourceDir = join(dir, "pkg", "formulas");
  mkdirSync(sourceDir, { recursive: true });
  const source = join(sourceDir, FORMULA);
  writeFileSync(source, '[formula]\nid = "superpowers-workflow"\n');
  return { dir, source, repoPath: join(dir, ".beads", "formulas", FORMULA) };
}

/**
 * A fake `pi.exec` that answers the probes pi-vcs's `status` asks, and nothing else. Every answer is
 * the caller's, so a case can build the checkout shape it is about — a plain git checkout, a jj
 * checkout git cannot see, or a secondary jj workspace whose `base` is another directory — without
 * a real repository (except for the files the shadow check itself reads).
 *
 *   - `jjRoot`     what `jj workspace root` prints; absent fails the probe (`Code` 1 = not a jj repo)
 *   - `gitToplevel` a root for every directory, or a function of `{ cwd, colocated }` (null = git
 *     cannot see a repository there); `colocated` flips true once `jj git colocation enable` runs
 *   - `workspaces` `jj workspace list -T ...` output — one `name<TAB>root` line per workspace
 *   - `worktrees`  `git worktree list --porcelain` output — the main worktree first, `bare` on it
 */
function fakeExec(answers = {}) {
  const calls = [];
  let colocated = answers.colocated === true;
  const exec = async (cmd, args, opts) => {
    const cwd = opts?.cwd;
    calls.push([cmd, ...args, cwd]);
    const verb = args.filter((a) => a !== "--no-optional-locks").join(" ");
    const denied = { code: 128, stdout: "", stderr: "fatal: not a git repository" };
    if (cmd === "jj") {
      if (verb === "workspace root") {
        if (answers.jjRoot === undefined) return { code: 1, stdout: "", stderr: 'Error: no jj repo in "."' };
        return { code: 0, stdout: `${answers.jjRoot}\n`, stderr: "" };
      }
      if (verb.startsWith("workspace list")) return { code: 0, stdout: answers.workspaces ?? "", stderr: "" };
      if (verb === "git colocation enable") {
        colocated = true;
        return { code: 0, stdout: "Workspace is already colocated with Git.\n", stderr: "" };
      }
      if (verb === "diff --from @- --to @ --name-only") return { code: 0, stdout: "", stderr: "" };
      if (verb.startsWith("log ")) return { code: 0, stdout: "\n", stderr: "" };
      return { code: 1, stdout: "", stderr: `Error: unexpected jj ${verb}` };
    }
    if (cmd === "git") {
      const toplevel =
        typeof answers.gitToplevel === "function" ? answers.gitToplevel({ cwd, colocated }) : answers.gitToplevel;
      if (verb === "rev-parse --show-toplevel") {
        if (toplevel === undefined || toplevel === null) return denied;
        return { code: 0, stdout: `${toplevel}\n`, stderr: "" };
      }
      if (verb === "rev-parse --is-bare-repository")
        return toplevel === undefined || toplevel === null ? denied : { code: 0, stdout: "false\n", stderr: "" };
      if (verb === "worktree list --porcelain") return { code: 0, stdout: answers.worktrees ?? "", stderr: "" };
      if (verb === "status --porcelain") return { code: 0, stdout: "", stderr: "" };
      // Exit 1 is git's answer "HEAD is not a symbolic ref": a checkout with no branch.
      if (verb === "symbolic-ref --short HEAD") return { code: 1, stdout: "", stderr: "" };
      return { code: 128, stdout: "", stderr: `Error: unexpected git ${verb}` };
    }
    return { code: 1, stdout: "", stderr: `Error: unexpected command ${cmd}` };
  };
  return { calls, exec };
}

/** `git worktree list --porcelain` for one main worktree: the root, marked bare (this repo's shape). */
const mainWorktree = (root) => `worktree ${root}\nHEAD 0123456789abcdef\nbare\n\n`;

const captureWarn = () => {
  const warnings = [];
  return { warnings, warn: (msg) => warnings.push(msg) };
};

// ---------- differing repo-local file -> one warning naming both paths ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale copy with no wrap-up step\n");
    const { warnings, warn } = captureWarn();
    const { exec, calls } = fakeExec({ gitToplevel: s.dir, worktrees: mainWorktree(s.dir) });
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 1, `warns exactly once; got ${JSON.stringify(warnings)}`);
    assert.match(warnings[0], /repo-local formula shadows the packaged one/);
    assert.ok(warnings[0].includes(s.repoPath), "names the repo-local path");
    assert.ok(warnings[0].includes(s.source), "names the packaged path");
    assert.match(warnings[0], /bd reads the repo-local copy/);
    // The probe goes through pi-vcs, which reads git only through its own read-only flag: a bare
    // `git rev-parse --git-common-dir` reaching this fake would be the git-only probe coming back.
    assert.ok(
      calls.some((call) => call[0] === "git" && call.includes("--no-optional-locks")),
      "the checkout root is read through pi-vcs's own git probe",
    );
    assert.ok(!calls.some((call) => call.includes("--git-common-dir")), "and no longer by hand");
    assert.equal(
      readFileSync(s.repoPath, "utf8"),
      "stale copy with no wrap-up step\n",
      "no writes to the repo-local path",
    );
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- no repo-local file -> silent ----------
{
  const s = scratch();
  try {
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec({ gitToplevel: s.dir, worktrees: mainWorktree(s.dir) });
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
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
    const { exec } = fakeExec({ gitToplevel: s.dir, worktrees: mainWorktree(s.dir) });
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "silent when the repo-local copy matches the package");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- not a checkout at all -> silent, no throw ----------
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale\n");
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec({}); // neither probe answers
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "silent when no checkout root can be resolved");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- a jj checkout git cannot see -> the same warning ----------
// `git rev-parse --git-common-dir` answers nothing in a non-colocated jj repo, so the old probe
// was silent there and a shadowed formula was never reported to a jj developer. pi-vcs reads the
// checkout in either VCS (colocating a non-colocated jj repo on the way), and its `base` is where
// bd's search path #2 resolves.
{
  const s = scratch();
  try {
    mkdirSync(dirname(s.repoPath), { recursive: true });
    writeFileSync(s.repoPath, "stale jj copy\n");
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec({
      jjRoot: s.dir,
      colocated: false,
      // git sees the jj checkout only once jj has colocated it: before that, the probe fails.
      gitToplevel: ({ colocated }) => (colocated ? s.dir : null),
      workspaces: `default\t${s.dir}\n`,
      worktrees: mainWorktree(s.dir),
    });
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 1, `one warning for a jj checkout too; got ${JSON.stringify(warnings)}`);
    assert.ok(warnings[0].includes(s.repoPath), "names the repo-local path");
    assert.match(warnings[0], /bd reads the repo-local copy/);
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- a secondary jj workspace -> the checkout bd reads is `base`, not the copy ----------
// bd's search path #2 is the root of the checkout `main` lives in, never the feature workspace the
// session stands in — a shadowed formula in the primary workspace is the one that wins, and it is
// the one this warning has to name.
{
  const s = scratch();
  try {
    const primary = join(s.dir, "primary");
    const secondary = join(primary, "feat");
    mkdirSync(dirname(join(primary, ".beads", "formulas", FORMULA)), { recursive: true });
    writeFileSync(join(primary, ".beads", "formulas", FORMULA), "stale primary copy\n");
    // And a different stale copy in the workspace itself: naming that one would mean the probe
    // read the session's directory instead of the checkout the work is based on.
    mkdirSync(dirname(join(secondary, ".beads", "formulas", FORMULA)), { recursive: true });
    writeFileSync(join(secondary, ".beads", "formulas", FORMULA), "stale secondary copy\n");
    const { warnings, warn } = captureWarn();
    const { exec } = fakeExec({
      jjRoot: secondary,
      colocated: true,
      gitToplevel: () => secondary, // colocated: git sees the workspace it is standing in
      workspaces: `default\t${primary}\nfeat\t${secondary}\n`,
      worktrees: `${mainWorktree(primary)}worktree ${secondary}\nHEAD 0123456789abcdef\nbranch refs/heads/feat\n\n`,
    });
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: secondary, sourcePath: s.source, warn });
    assert.equal(warnings.length, 1, `one warning for the primary's copy; got ${JSON.stringify(warnings)}`);
    assert.ok(
      warnings[0].includes(join(primary, ".beads", "formulas", FORMULA)),
      `names the primary workspace's copy: ${warnings[0]}`,
    );
    assert.ok(
      !warnings[0].includes(join(secondary, ".beads", "formulas", FORMULA)),
      "and not the secondary workspace's own",
    );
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
      throw new Error("no git on PATH");
    };
    await warnOnRepoLocalShadow({ pi: { exec }, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "a git failure never throws or warns");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

// ---------- no exec available (pi-less load) -> silent, no throw ----------
{
  const s = scratch();
  try {
    const { warnings, warn } = captureWarn();
    await warnOnRepoLocalShadow({ pi: undefined, cwd: s.dir, sourcePath: s.source, warn });
    assert.equal(warnings.length, 0, "missing exec is a silent no-op");
  } finally {
    rmSync(s.dir, { recursive: true, force: true });
  }
}

console.log("\nformula-seed-shadow: all assertions passed");
