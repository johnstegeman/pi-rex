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
import { execFileSync, execSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { detectEnv } from "../src/env.js";

/** A result table keyed by the whole command line, which is how pi-vcs spells a call too. */
type Answers = Record<string, { code?: number; stdout?: string; stderr?: string }>;

/** The command line `[cmd, ...argv]` of one `pi.exec` call, recorded for the assertions below. */
interface Call {
  line: string;
  cwd?: string;
}

/**
 * A `pi` whose `exec` answers from `table`. A miss THROWS: an unexpected command is a bug in
 * `detectEnv` (a VCS command it should not be issuing) and must not pass as an empty answer.
 */
function scriptedPi(table: Answers): { pi: ExtensionAPI; calls: Call[] } {
  const calls: Call[] = [];
  const pi = {
    exec: async (command: string, args: string[], options?: { cwd?: string }) => {
      const line = [command, ...args].join(" ");
      calls.push({ line, cwd: options?.cwd });
      const hit = table[line];
      if (hit === undefined) throw new Error(`unexpected command: ${line}`);
      return { code: 0, stdout: "", stderr: "", ...hit, killed: false };
    },
  } as unknown as ExtensionAPI;
  return { pi, calls };
}

/** Minimal mock of pi.exec() that shells out via child_process, for the real-checkout tests. */
function mockPi(): ExtensionAPI {
  return {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      try {
        const stdout = execSync(`${command} ${args.join(" ")}`, {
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
const JJ_WORKSPACES = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
const JJ_BOOKMARKS = 'jj log --no-graph -r @ -T bookmarks ++ "\\n"';

/** A colocated jj workspace at `/w`: jj answers both probes, and names the workspace `default`. */
function jjTable(bookmarks: string): Answers {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/w\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    [JJ_WORKSPACES]: { code: 0, stdout: "default\t/w\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /w\nHEAD 1111111\nbranch refs/heads/main\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [JJ_BOOKMARKS]: { code: 0, stdout: bookmarks },
  };
}

/** A plain git checkout at `/g` on `branch`, with no jj anywhere. */
function gitTable(branch: { code: number; stdout?: string; stderr?: string }): Answers {
  return {
    [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/g\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /g\nHEAD 1111111\nbranch refs/heads/main\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: branch,
  };
}

describe("detectEnv", () => {
  it("maps a jj status to the workspace name and the bookmark at @", async () => {
    const { pi } = scriptedPi(jjTable("feat\n"));

    const env = await detectEnv(pi, "/w");

    // A jj developer has no branch; what names their work is the workspace and the bookmark.
    expect(env).toEqual({ vcs: "jj", workspace: "default", branch: "feat", platform: process.platform });
  });

  it("omits the bookmark when the jj workspace has none", async () => {
    const { pi } = scriptedPi(jjTable("\n"));

    const env = await detectEnv(pi, "/w");

    // An empty string would print as `bookmark ` — a value the prompt would report as fact.
    expect(env).toEqual({ vcs: "jj", workspace: "default", platform: process.platform });
  });

  it("maps a git status to the branch, and invents no workspace name", async () => {
    const { pi } = scriptedPi(gitTable({ code: 0, stdout: "main\n" }));

    const env = await detectEnv(pi, "/g");

    expect(env).toEqual({ vcs: "git", branch: "main", platform: process.platform });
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

      const env = await detectEnv(mockPi(), tmpDir);

      expect(env.vcs).toBe("git");
      expect(env.branch).toBe("test-branch");
      expect(env.platform).toBe(process.platform);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("detects a directory that is not a checkout at all", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "pi-env-test-"));
    try {
      const env = await detectEnv(mockPi(), tmpDir);

      expect(env).toEqual({ platform: process.platform });
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
