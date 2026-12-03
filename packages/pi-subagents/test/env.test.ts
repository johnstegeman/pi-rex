/**
 * env.test.ts — the checkout facts every subagent prompt is built from.
 *
 * `detectEnv` answers one question: which checkout is the agent working in, and what does the
 * module call the thing the work sits on? It used to shell `git rev-parse` and `git branch`
 * itself, which is why every prompt carried "Git repository: yes" and an empty `Branch:` in a jj
 * checkout. The facts are pi-vcs's now — the VCS, jj's workspace name, and the branch or bookmark
 * that actually resolves — and a directory neither probe can answer for is `{ platform }` alone,
 * so the prompt says "Not a version-controlled checkout" instead of inventing one.
 *
 * Two kinds of test. A table-driven `pi.exec` double pins the mapping and, with it, which commands
 * answer which field — including the two shapes that have nothing to name (a detached git HEAD, a
 * jj workspace with no bookmark), where the field has to be absent rather than empty. Real
 * checkouts in `os.tmpdir()` pin that the mapping still holds against a VCS that is really there.
 */
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { detectEnv } from "../src/env.js";
import { describeCheckout } from "../src/prompts.js";

/** A result table keyed by the whole command line, which is how pi-vcs spells a call too. */
type Answer = { code?: number; stdout?: string; stderr?: string };
/**
 * A key answered by a list is consumed in order, which is how a probe that answers differently the
 * second time (git not seeing a repo until `jj git colocation enable` has run) is expressed.
 */
type Answers = Record<string, Answer | Answer[]>;

/** The command line `[cmd, ...argv]` of one `pi.exec` call, recorded for the assertions below. */
interface Call {
  line: string;
  cwd?: string;
  /** `pi.exec`'s own spelling of the bound, recorded so "was this call bounded" is checkable. */
  timeout?: number;
}

/**
 * A `pi` whose `exec` answers from `table`. A miss THROWS: an unexpected command is a bug in
 * `detectEnv` (a VCS command it should not be issuing) and must not pass as an empty answer.
 */
function scriptedPi(table: Answers): { pi: ExtensionAPI; calls: Call[] } {
  const calls: Call[] = [];
  const pi = {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      const line = [command, ...args].join(" ");
      calls.push({ line, cwd: options?.cwd, timeout: options?.timeout });
      const entry = table[line];
      if (entry === undefined) throw new Error(`unexpected command: ${line}`);
      const hit = Array.isArray(entry) ? (entry.length > 1 ? entry.shift()! : entry[0]) : entry;
      return { code: 0, stdout: "", stderr: "", ...hit, killed: false };
    },
  } as unknown as ExtensionAPI;
  return { pi, calls };
}

/**
 * A `pi` whose exec runs the command for real, argv intact.
 *
 * Never through a shell: jj's `-T name ++ "\t" ++ …` template is ONE argument, and a shell would
 * word-split it into six — which is not a defect pi-vcs has, only one a shell-shaped double
 * invents.
 */
function realPi(): ExtensionAPI {
  return {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      try {
        const stdout = execFileSync(command, args, {
          cwd: options?.cwd,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: options?.timeout,
        });
        return { stdout, stderr: "", code: 0, killed: false };
      } catch (err: any) {
        return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
}

// pi-vcs's own command lines, verbatim: these are what a status call issues, and spelling them
// here is what makes "detectEnv asks the module" checkable rather than assumed.
const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
const GIT_BRANCH = "git --no-optional-locks symbolic-ref --short HEAD";
const GIT_BARE = "git --no-optional-locks rev-parse --is-bare-repository";
const GIT_COMMON_DIR = "git --no-optional-locks rev-parse --git-common-dir";
const JJ_COLOCATE = "jj git colocation enable";
const JJ_WORKSPACES = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
// One revision's three facts, as pi-vcs asks for them: `commit_id ++ " " ++ empty ++ " " ++ bookmarks`.
const jjFacts = (rev: string) =>
  `jj log --no-graph -r ${rev} -T commit_id ++ " " ++ empty ++ " " ++ bookmarks ++ "\\n"`;
const AT_ID = "a".repeat(40);

/**
 * A colocated jj workspace at `/w`: jj answers both probes, and names the workspace `default`.
 *
 * `names` is the bookmark the work carries, or "" for a checkout whose work has none. The commit at
 * `@` is not empty in the named case on purpose: naming the empty working copy is the other shape
 * (`jj edit main`), and status must answer both.
 */
function jjTable(names: string): Answers {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/w\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/w\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /w\nHEAD 1111111\nbranch refs/heads/main\n" },
    // Where `main` lives: the jj checkout is the primary workspace, so its own common git dir is
    // the answer — status asks this of a colocated jj checkout too.
    [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false${names === "" ? "" : ` ${names}`}\n` },
  };
}

/** A plain git checkout at `/g` on `branch`, with no jj anywhere. */
function gitTable(branch: { code: number; stdout?: string; stderr?: string }): Answers {
  return {
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/g\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /g\nHEAD 1111111\nbranch refs/heads/main\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: branch,
  };
}

/** jj's own name for itself, when it can be run at all. */
function jjBinary(): string | undefined {
  try {
    execFileSync("jj", ["--version"], { stdio: "pipe", timeout: 10_000 });
    return "jj";
  } catch {
    return undefined;
  }
}

const JJ = jjBinary();

/**
 * The visible half of the skip, as `worktree-jj.test.ts` has it: a skipped test would otherwise be
 * one quiet line in the count, indistinguishable from a pass. Runs only when jj is missing.
 */
it.skipIf(JJ !== undefined)("SKIP: jj not installed — the real-jj env test did not run", () => {
  console.log("SKIP: jj not installed — the real-jj env test did not run");
});

describe("detectEnv", () => {
  it("maps a jj status to the workspace name and the bookmark at @", async () => {
    const { pi } = scriptedPi(jjTable("feat"));

    const env = await detectEnv(pi, "/w");

    // A jj developer has no branch; what names their work is the workspace and the bookmark.
    expect(env).toEqual({ vcs: "jj", workspace: "default", ref: "feat", platform: process.platform });
  });

  it("omits the bookmark when the jj workspace has none", async () => {
    const { pi } = scriptedPi(jjTable(""));

    const env = await detectEnv(pi, "/w");

    // An empty string would print as `bookmark ` — a value the prompt would report as fact.
    expect(env).toEqual({ vcs: "jj", workspace: "default", platform: process.platform });
  });

  it("maps a git status to the branch, and invents no workspace name", async () => {
    const { pi } = scriptedPi(gitTable({ code: 0, stdout: "main\n" }));

    const env = await detectEnv(pi, "/g");

    expect(env).toEqual({ vcs: "git", ref: "main", platform: process.platform });
  });

  it("omits the branch when git has none to name (detached HEAD)", async () => {
    // `symbolic-ref` exits 1 for a detached HEAD; that is the answer "no branch", not a failure.
    const { pi } = scriptedPi(gitTable({ code: 1, stderr: "fatal: ref HEAD is not a symbolic ref\n" }));

    const env = await detectEnv(pi, "/g");

    expect(env).toEqual({ vcs: "git", platform: process.platform });
  });

  it("answers with the platform alone when the checkout cannot be read", async () => {
    // Neither probe answers: the module refuses, and env detection has no checkout to describe.
    // Guessing "git" here is exactly the bug this file exists for.
    const { pi } = scriptedPi({
      [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
      [GIT_TOPLEVEL]: { code: 1, stderr: "fatal: not a git repository\n" },
    });

    const env = await detectEnv(pi, "/plain");

    expect(env).toEqual({ platform: process.platform });
  });

  it("reads the checkout through pi-vcs rather than a VCS command of its own", async () => {
    // The double throws on any command it was not given, so reaching the assertion at all is the
    // claim: every command issued is one pi-vcs's status issues, and none of them is
    // `git branch --show-current` or `git rev-parse --is-inside-work-tree`.
    const { pi, calls } = scriptedPi(gitTable({ code: 0, stdout: "main\n" }));

    await detectEnv(pi, "/g");

    expect(calls.map((call) => call.line)).toContain(GIT_TOPLEVEL);
    expect(calls.every((call) => call.cwd === "/g")).toBe(true);
  });

  it("carries detect's notice when the checkout had to be converted", async () => {
    // A jj repo git cannot see: `detect` colocated it just now, and that is the only signal a
    // developer ever gets for a mutation nobody asked for. Dropping it (as the first version of
    // this mapping did) converts a repository during ordinary prompt building and tells no one.
    const { pi } = scriptedPi({
      [JJ_ROOT]: { code: 0, stdout: "/w\n" },
      // Before colocation git sees nothing; afterwards it sees /w. This is the notice's origin.
      [GIT_TOPLEVEL]: [
        { code: 128, stderr: "fatal: not a git repository" },
        { code: 0, stdout: "/w\n" },
      ],
      [GIT_BARE]: { code: 0, stdout: "false\n" },
      [JJ_COLOCATE]: { code: 0, stdout: "Workspace is now colocated with Git\n" },
      [JJ_WORKSPACES]: { code: 0, stdout: "default\t/w\n" },
      [GIT_WORKTREES]: { code: 0, stdout: "worktree /w\n" },
      [GIT_COMMON_DIR]: { code: 0, stdout: "/w/.git\n" },
      [JJ_DIFF]: { code: 0, stdout: "" },
      [jjFacts("@")]: { code: 0, stdout: `${AT_ID} false feat\n` },
    });

    const env = await detectEnv(pi, "/w");

    expect(env.ref).toBe("feat");
    expect(env.notices).toEqual(["colocated /w with git (jj git colocation enable)"]);
    expect(describeCheckout(env)).toBe("VCS: jj, workspace default, bookmark feat");
  });

  it("says a checkout could not be read instead of calling it no checkout", async () => {
    // `jj workspace root` answered — this IS a jj repo — and the conversion failed (an old jj, or
    // a repo that cannot be colocated). Reporting that as "Not a version-controlled checkout"
    // would state a false fact about the developer's directory in every subagent prompt; the plan
    // requires a loud, named failure instead of a degraded quiet one.
    const { pi } = scriptedPi({
      [JJ_ROOT]: { code: 0, stdout: "/w\n" },
      [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
      [GIT_BARE]: { code: 0, stdout: "false\n" },
      [JJ_COLOCATE]: { code: 1, stderr: "Error: cannot colocate" },
    });

    const env = await detectEnv(pi, "/w");

    expect(env.vcs).toBeUndefined();
    // One line, ending where the remedy starts: what follows the first sentence belongs in the
    // error a human acts on, not in a prompt header. No newlines, and no dangling whitespace from
    // the sentence split.
    expect(env.unreadable).toBe(
      "this jj repo could not be colocated with git: jj git colocation enable exited 1 " +
        "(Error: cannot colocate).",
    );
    // The whole claim: what a prompt renders for this checkout.
    const line = describeCheckout(env);
    expect(line).toMatch(/^VCS: unknown — this jj repo could not be colocated with git/);
    expect(line).not.toContain("Not a version-controlled checkout");
  });

  it("keeps the 'no checkout' answer for a directory where neither probe found one", async () => {
    // The contrast that makes the test above worth having: a plain directory IS the honest
    // "nothing here" case, and it is the only one this mapping may read that way.
    const { pi } = scriptedPi({
      [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
      [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    });

    const env = await detectEnv(pi, "/plain");

    expect(env.vcs).toBeUndefined();
    expect(env.unreadable).toBeUndefined();
    expect(describeCheckout(env)).toBe("Not a version-controlled checkout");
  });

  it("bounds every read it issues", async () => {
    // The two probes this replaced passed `{ timeout: 5000 }`. `status` issues five or six
    // subprocesses, and an unbounded one hangs a spawn with no way to tell.
    const { pi, calls } = scriptedPi(jjTable("feat"));

    await detectEnv(pi, "/w");

    expect(calls.length).toBeGreaterThan(1);
    expect(calls.map((call) => call.timeout)).toEqual(calls.map(() => 5000));
  });

  it("detects a real git checkout and its branch", async () => {
    // Create a temp repo on a known branch: the mapping has to hold against a VCS that answers.
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-branch-"));
    try {
      // No shell here: each command is its own process, so a failure names the step that failed.
      const git = (...args: string[]) => execFileSync("git", args, { cwd: tmpDir, stdio: "pipe" });
      git("init");
      git("config", "user.email", "test@test.com");
      git("config", "user.name", "Test");
      git("checkout", "-b", "test-branch");
      git("commit", "--allow-empty", "-m", "init");

      const env = await detectEnv(realPi(), tmpDir);

      expect(env.vcs).toBe("git");
      expect(env.ref).toBe("test-branch");
      expect(env.platform).toBe(process.platform);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it.skipIf(JJ === undefined)("detects a real jj workspace and the bookmark on its working copy", async () => {
    // The mirror of the git test above, and the shape this whole task exists for: a colocated jj
    // checkout, described in jj's terms by a VCS that is really answering.
    const jjDir = mkdtempSync(join(tmpdir(), "pi-env-jj-"));
    try {
      const jj = (...args: string[]) =>
        execFileSync("jj", args, {
          cwd: jjDir,
          stdio: "pipe",
          env: { ...process.env, JJ_USER: "Test", JJ_EMAIL: "test@test.com" },
        });
      jj("git", "init", "--colocate");
      // Written through one commit so `@-` names something, then a bookmark on the working copy —
      // the ordinary jj developer shape.
      writeFileSync(join(jjDir, "a.txt"), "a");
      jj("commit", "-m", "initial");
      writeFileSync(join(jjDir, "b.txt"), "b");
      jj("bookmark", "set", "feat-0qhx", "-r", "@");

      const env = await detectEnv(realPi(), jjDir);

      expect(env.vcs).toBe("jj");
      expect(env.workspace).toBe("default");
      expect(env.ref).toBe("feat-0qhx");
      expect(env.platform).toBe(process.platform);
      expect(describeCheckout(env)).toBe("VCS: jj, workspace default, bookmark feat-0qhx");
    } finally {
      rmSync(jjDir, { recursive: true, force: true });
    }
  });

  it("detects a directory that is not a checkout at all", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-test-"));
    try {
      const env = await detectEnv(realPi(), tmpDir);

      expect(env).toEqual({ platform: process.platform });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
