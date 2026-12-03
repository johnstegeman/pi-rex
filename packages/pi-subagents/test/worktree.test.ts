/**
 * worktree.test.ts — the agent-isolation seam, driven through real checkouts.
 *
 * `src/worktree.ts` is the only file in pi-subagents that talks to `pi-vcs`, and the properties
 * pinned here are the ones that file promises:
 *
 *   - **creation goes through the module.** Every isolated copy is made by pi-vcs, so the argv a
 *     git checkout sees carries pi-vcs's spelling (`--no-optional-locks worktree add --detach`)
 *     rather than a hand-rolled command. A local command here would be a second code path that
 *     knows nothing about jj.
 *   - **a dirty source checkout is refused, loudly.** The old seam answered `undefined` on every
 *     failure, so a repository holding uncommitted work silently produced an agent in a copy that
 *     lacked it. pi-vcs refuses that, and the refusal names `commit` as the remedy; the error has
 *     to reach the caller instead of being flattened into "not a repo".
 *   - **teardown commits before it removes anything.** The commit and the removal are two calls,
 *     and their order is the whole safety property: a removal first would take the agent's work
 *     with it. A teardown that fails (a refused commit, an unremovable copy) surfaces as an error
 *     and leaves the copy on disk — nothing in this file destroys work while reporting success.
 *
 * The checkouts are real — these are the only tests in the package that can notice a wrong
 * command line — and they live in `os.tmpdir()`, never in this repo.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { VcsStatus } from "pi-vcs";
import { VcsError } from "pi-vcs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupWorktree,
  closureNote,
  createWorktree,
  describeClosure,
  isWorktreeIsolationEnabled,
  pruneWorktrees,
  setWorktreeIsolationEnabled,
} from "../src/worktree.js";

/** One command as it reached the process, for the tests that assert on argv. */
interface Call {
  cmd: string;
  args: string[];
}

/** The whole command line, which is how pi-vcs's own tests spell a call too. */
function argvOf(call: Call): string {
  return [call.cmd, ...call.args].join(" ");
}

/**
 * Minimal stand-in for pi.exec(): runs the command for real, records every call, and — like the
 * host's implementation — REPORTS failure in the result instead of rejecting. The source has to
 * read `code`/`killed` rather than rely on a throw, so a stub that threw would hide the branch
 * that matters.
 */
function recordingPi(): { pi: ExtensionAPI; calls: Call[] } {
  const calls: Call[] = [];
  const pi = {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      calls.push({ cmd: command, args });
      try {
        const stdout = execFileSync(command, args, {
          cwd: options?.cwd,
          encoding: "utf-8",
          stdio: ["pipe", "pipe", "pipe"],
          timeout: options?.timeout,
        });
        return { stdout, stderr: "", code: 0, killed: false };
      } catch (err: any) {
        return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
  return { pi, calls };
}

/** A pi that answers nothing; for the tests that assert on behaviour rather than argv. */
function mockPi(): ExtensionAPI {
  return recordingPi().pi;
}

/**
 * A pi whose exec answers one git subcommand with a canned failure result and
 * runs everything else for real. `match` sees the argv git is called with.
 */
function failingPi(match: (args: string[]) => boolean, failure: { code: number; killed: boolean }): ExtensionAPI {
  const real = mockPi();
  return {
    exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      if (match(args)) return { stdout: "", stderr: "boom", ...failure };
      return real.exec(command, args, options);
    }),
  } as unknown as ExtensionAPI;
}

/**
 * Helper: create a temporary git repo with an initial commit.
 */
function initGitRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-wt-test-"));
  execFileSync("git", ["init"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.email", "test@test.com"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "pipe" });
  writeFileSync(join(dir, "README.md"), "# Test repo");
  execFileSync("git", ["add", "README.md"], { cwd: dir, stdio: "pipe" });
  execFileSync("git", ["commit", "-m", "initial"], { cwd: dir, stdio: "pipe" });
  return dir;
}

/** The index of the first call whose git argv matches, or -1. */
function callIndex(calls: Call[], ...argv: string[]): number {
  return calls.findIndex((call) => call.cmd === "git" && argv.every((arg) => call.args.includes(arg)));
}

describe("worktree", () => {
  let repoDir: string;
  let pi: ExtensionAPI;

  beforeEach(() => {
    repoDir = initGitRepo();
    pi = mockPi();
  });

  afterEach(async () => {
    // Clean up any lingering worktrees first, then remove repo
    try { await pruneWorktrees(pi, repoDir); } catch { /* ignore */ }
    rmSync(repoDir, { recursive: true, force: true });
  });

  describe("createWorktree", () => {
    it("creates an isolated copy through pi-vcs", async () => {
      const { pi: recording, calls } = recordingPi();
      const wt = await createWorktree(recording, repoDir, "test-id-1");
      expect(wt).toBeDefined();
      expect(existsSync(wt!.path)).toBe(true);
      expect(wt!.workspace).toBe("pi-agent-test-id-1");
      expect(wt!.baseSha).toBe(execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repoDir, stdio: "pipe",
      }).toString().trim());

      // pi-vcs's command line, not a local one: the flag and the detached start are the module's
      // contract, and a hand-rolled `worktree add` here would be a second code path that knows
      // nothing about jj.
      const add = calls.find(
        (call) => call.cmd === "git" && call.args.slice(0, 4).join(" ") === "--no-optional-locks worktree add --detach",
      );
      expect(add, `no pi-vcs workspace creation in: ${calls.map(argvOf).join(" | ")}`).toBeDefined();
      expect(add!.args).toContain(wt!.path);

      // Verify it's a valid worktree with the repo's files
      expect(existsSync(join(wt!.path, "README.md"))).toBe(true);

      // Cleanup
      try { execFileSync("git", ["worktree", "remove", "--force", wt!.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
    });

    it("does not provision the copy: the isolated agent installs when its gate needs it", async () => {
      // A lockfile in the copy used to cost five sequential installs at creation — inside the
      // spawn, while a pool slot is held, with no way for `abort()` to cancel them — for
      // dependencies the run may never touch. Automatic spawns now create the copy unprovisioned
      // and leave installing to the agent, at its first gate. (The isolation skill keeps the
      // provisioned default, which is pi-vcs's own: `provision: false` is passed here, not there.)
      writeFileSync(join(repoDir, "package.json"), "{}");
      writeFileSync(join(repoDir, "package-lock.json"), "{}");
      execFileSync("git", ["add", "package.json", "package-lock.json"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "add a lockfile"], { cwd: repoDir, stdio: "pipe" });

      const { pi: recording, calls } = recordingPi();
      const wt = await createWorktree(recording, repoDir, "unprovisioned-1");
      expect(wt).toBeDefined();
      expect(
        calls.filter((call) => call.cmd === "npm"),
        "no install may run inside the spawn",
      ).toEqual([]);
      // And the lockfile really is there, so the assertion above means something.
      expect(existsSync(join(wt!.path, "package-lock.json"))).toBe(true);
    });

    it("refuses a dirty source checkout, naming commit", async () => {
      // The refusal that used to be silent: `git worktree add HEAD` copies the commit, so the
      // uncommitted file would simply not be in the copy the agent edits.
      writeFileSync(join(repoDir, "uncommitted.txt"), "work in progress");
      const { pi: recording, calls } = recordingPi();

      await expect(createWorktree(recording, repoDir, "dirty-source")).rejects.toThrow(/dirty tree/);
      await expect(createWorktree(recording, repoDir, "dirty-source")).rejects.toThrow(/commit/);
      // Nothing was created, and the caller is not told "not a repo" instead of "commit first".
      expect(calls.some((call) => call.args.includes("add") && call.args.includes("--detach"))).toBe(false);
    });

    it("is a loud error outside a checkout, not undefined", async () => {
      // A missing checkout used to resolve to `undefined`, which the caller could only report as
      // an unhelpful "not a git repo". pi-vcs names the directory and the reason; swallowing it
      // here would put that back.
      const nonCheckout = mkdtempSync(join(tmpdir(), "pi-wt-nongit-"));
      try {
        await expect(createWorktree(pi, nonCheckout, "test-id-2")).rejects.toBeInstanceOf(VcsError);
      } finally {
        rmSync(nonCheckout, { recursive: true, force: true });
      }
    });

    it("is a loud error in a repository with no commits", async () => {
      const emptyRepo = mkdtempSync(join(tmpdir(), "pi-wt-empty-"));
      try {
        execFileSync("git", ["init"], { cwd: emptyRepo, stdio: "pipe" });
        await expect(createWorktree(pi, emptyRepo, "no-commits")).rejects.toBeInstanceOf(VcsError);
      } finally {
        rmSync(emptyRepo, { recursive: true, force: true });
      }
    });

    it("workPath equals path when created from the repo root", async () => {
      const wt = (await createWorktree(pi, repoDir, "root-wp"))!;
      expect(wt.workPath).toBe(wt.path);
      try { execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
    });

    it("workPath preserves subdirectory scoping (monorepo package cwd)", async () => {
      mkdirSync(join(repoDir, "packages", "api"), { recursive: true });
      writeFileSync(join(repoDir, "packages", "api", "index.ts"), "export {}");
      execFileSync("git", ["add", "-A"], { cwd: repoDir, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "add package"], { cwd: repoDir, stdio: "pipe" });

      const wt = (await createWorktree(pi, join(repoDir, "packages", "api"), "subdir-wp"))!;
      expect(wt).toBeDefined();
      expect(wt.workPath).toBe(join(wt.path, "packages", "api"));
      expect(existsSync(wt.workPath)).toBe(true);
      try { execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
    });

    it("uses unique paths for multiple worktrees", async () => {
      const wt1 = await createWorktree(pi, repoDir, "multi-1");
      const wt2 = await createWorktree(pi, repoDir, "multi-2");
      expect(wt1).toBeDefined();
      expect(wt2).toBeDefined();
      expect(wt1!.path).not.toBe(wt2!.path);

      // Cleanup
      try { execFileSync("git", ["worktree", "remove", "--force", wt1!.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
      try { execFileSync("git", ["worktree", "remove", "--force", wt2!.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
    });

    it("creates worktrees concurrently — the calls do not serialize on one another", async () => {
      // The reason for async exec: several isolated agents can start at once, so
      // no call may block the caller until the previous one has finished.
      const order: string[] = [];
      const tracking = {
        exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
          order.push(`start:${args[0]}`);
          const result = await pi.exec(command, args, options);
          order.push(`end:${args[0]}`);
          return result;
        },
      } as unknown as ExtensionAPI;

      const [a, b] = await Promise.all([
        createWorktree(tracking, repoDir, "par-1"),
        createWorktree(tracking, repoDir, "par-2"),
      ]);
      expect(a).toBeDefined();
      expect(b).toBeDefined();

      // Interleaving proves the two chains ran together: with blocking calls the
      // log would be strictly start/end paired.
      const interleaved = order.some((entry, i) => entry.startsWith("start:") && order[i + 1]?.startsWith("start:"));
      expect(interleaved).toBe(true);

      for (const wt of [a!, b!]) {
        try { execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
      }
    });
  });

  describe("cleanupWorktree", () => {
    it("removes the copy when no changes were made", async () => {
      const wt = (await createWorktree(pi, repoDir, "clean-1"))!;
      expect(wt).toBeDefined();

      const result = await cleanupWorktree(pi, repoDir, wt, "test cleanup");
      expect(result.hasChanges).toBe(false);
      expect(result.workspace).toBeUndefined();
      expect(existsSync(wt.path)).toBe(false);
    });

    it("commits through pi-vcs before removing the copy", async () => {
      const { pi: recording, calls } = recordingPi();
      const wt = (await createWorktree(recording, repoDir, "dirty-1"))!;
      calls.length = 0;

      // Make a change in the copy
      writeFileSync(join(wt.path, "new-file.txt"), "agent wrote this");

      const result = await cleanupWorktree(recording, repoDir, wt, "added new file");
      expect(result.hasChanges).toBe(true);
      expect(result.workspace).toBe("pi-agent-dirty-1");
      expect(result.path).toBe(wt.path);

      // The commit precedes the removal — the ordering that keeps the work from going with the
      // directory — and it carries the description pi-vcs was given.
      const commitAt = callIndex(calls, "commit");
      const removeAt = callIndex(calls, "worktree", "remove");
      expect(commitAt, calls.map(argvOf).join(" | ")).toBeGreaterThanOrEqual(0);
      expect(removeAt, calls.map(argvOf).join(" | ")).toBeGreaterThanOrEqual(0);
      expect(commitAt).toBeLessThan(removeAt);
      expect(calls[commitAt].args).toContain("pi-agent: added new file");
      expect(existsSync(wt.path)).toBe(false);
    });

    it("does not clobber a name an earlier run already used — and reports the one it got", async () => {
      // A second run of the same agent id must not move a ref the first run's work is reachable
      // through. The module suffixes the name instead, and the copy's result names the ref that
      // actually exists — a caller told the wrong name merges nothing.
      const wt1 = (await createWorktree(pi, repoDir, "conflict-1"))!;
      writeFileSync(join(wt1.path, "file1.txt"), "first run");
      const first = await cleanupWorktree(pi, repoDir, wt1, "first");
      expect(first.workspace).toBe("pi-agent-conflict-1");

      const wt2 = (await createWorktree(pi, repoDir, "conflict-1"))!;
      writeFileSync(join(wt2.path, "file2.txt"), "second run");
      const second = await cleanupWorktree(pi, repoDir, wt2, "second");

      expect(second.hasChanges).toBe(true);
      expect(second.workspace).toMatch(/^pi-agent-conflict-1-\d+$/);

      const listed = execFileSync("git", ["branch", "--list", "pi-agent-conflict-1*"], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(listed).toContain("pi-agent-conflict-1");
      expect(listed).toContain(second.workspace!);

      // Each name carries its own run's work: the first branch was not force-moved.
      const firstFiles = execFileSync("git", ["show", "--name-only", "--format=", "pi-agent-conflict-1"], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(firstFiles).toContain("file1.txt");
      expect(firstFiles).not.toContain("file2.txt");
      const secondFiles = execFileSync("git", ["show", "--name-only", "--format=", second.workspace!], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(secondFiles).toContain("file2.txt");
      // Each copy started from the checkout's HEAD, so the second run's branch carries the second
      // run's file and not the first's — the two names are independent, which is the point.
      expect(secondFiles).not.toContain("file1.txt");
    });

    it("commits the work even when a pre-commit hook rejects (--no-verify)", async () => {
      // A failing pre-commit hook in the main repo also applies to its
      // copies — without --no-verify it would abort the preservation commit.
      const hookPath = join(repoDir, ".git", "hooks", "pre-commit");
      writeFileSync(hookPath, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

      const wt = (await createWorktree(pi, repoDir, "hooked-1"))!;
      expect(wt).toBeDefined();
      writeFileSync(join(wt.path, "hooked-file.txt"), "agent wrote this");

      const result = await cleanupWorktree(pi, repoDir, wt, "hook should not block");
      expect(result.hasChanges).toBe(true);
      expect(result.workspace).toBe("pi-agent-hooked-1");
    });

    it("names the agent's own commit so it survives the removal", async () => {
      // The copy is clean but its tip moved: the agent committed in its own copy, which is exactly
      // what the task steps tell an implementer to do. There is nothing left to commit — the module
      // would fail on a checkout with nothing staged — but the removal takes the copy's HEAD and
      // reflog with it, so the commit needs a NAME or it is unreachable work, and the result would
      // point at a ref that never existed.
      const { pi: recording, calls } = recordingPi();
      const wt = (await createWorktree(recording, repoDir, "committed-1"))!;
      expect(wt).toBeDefined();

      writeFileSync(join(wt.path, "committed-file.txt"), "agent committed this");
      execFileSync("git", ["add", "committed-file.txt"], { cwd: wt.path, stdio: "pipe" });
      execFileSync("git", ["commit", "-m", "agent commit"], { cwd: wt.path, stdio: "pipe" });
      calls.length = 0;

      const result = await cleanupWorktree(recording, repoDir, wt, "already committed");
      expect(result.hasChanges).toBe(true);
      expect(result.workspace).toBe("pi-agent-committed-1");
      expect(existsSync(wt.path)).toBe(false);
      // No second, empty commit was attempted — only a name for the commit already there.
      expect(callIndex(calls, "commit")).toBe(-1);
      expect(callIndex(calls, "branch", "pi-agent-committed-1")).toBeGreaterThanOrEqual(0);

      // The name is real, and it carries the agent's work — asserted through git, not through the
      // string the function returned.
      const listed = execFileSync("git", ["branch", "--list", result.workspace!], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(listed).toContain(result.workspace!);
      const files = execFileSync("git", ["show", "--name-only", "--format=", result.workspace!], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(files).toContain("committed-file.txt");
      // And the commit the name points at is the agent's own, not the base it started from.
      const named = execFileSync("git", ["rev-parse", result.workspace!], { cwd: repoDir, encoding: "utf-8" }).trim();
      expect(named).not.toBe(wt.baseSha);
    });

    it("does not name a tip that moved without carrying a change", async () => {
      // The git half of the jj case: `git commit --allow-empty` moves the tip and writes nothing.
      // The copy is clean, its tip differs from `baseSha`, and naming that commit would tell a
      // human their work is on a branch that holds no work at all.
      const { pi: recording, calls } = recordingPi();
      const wt = (await createWorktree(recording, repoDir, "empty-1"))!;
      expect(wt).toBeDefined();

      execFileSync("git", ["commit", "--allow-empty", "-m", "nothing"], { cwd: wt.path, stdio: "pipe" });
      calls.length = 0;

      const result = await cleanupWorktree(recording, repoDir, wt, "nothing at all");
      expect(result.hasChanges).toBe(false);
      expect(result.workspace).toBeUndefined();
      // No branch was invented for it, and the copy is gone.
      expect(callIndex(calls, "branch")).toBe(-1);
      expect(existsSync(wt.path)).toBe(false);
      const listed = execFileSync("git", ["branch", "--list", "pi-agent-empty-1"], {
        cwd: repoDir,
        encoding: "utf-8",
      });
      expect(listed.trim()).toBe("");
    });

    it("handles an already-deleted copy gracefully", async () => {
      // Cleanup can be called twice (the settle path plus dispose), so it has to be idempotent.
      const wt = (await createWorktree(pi, repoDir, "gone-1"))!;
      rmSync(wt.path, { recursive: true, force: true });

      const result = await cleanupWorktree(pi, repoDir, wt, "already gone");
      expect(result.hasChanges).toBe(false);
    });

    it("truncates the commit message at 200 chars", async () => {
      const { pi: recording, calls } = recordingPi();
      const wt = (await createWorktree(recording, repoDir, "long-msg"))!;
      writeFileSync(join(wt.path, "change.txt"), "something");
      calls.length = 0;

      const longDesc = "x".repeat(300);
      const result = await cleanupWorktree(recording, repoDir, wt, longDesc);
      expect(result.hasChanges).toBe(true);

      const message = calls[callIndex(calls, "commit")].args.at(-1)!;
      expect(message).toBe(`pi-agent: ${"x".repeat(200)}`);
    });

    it("surfaces a refused teardown instead of claiming the copy is gone", async () => {
      // The removal failing is not "no changes": the old seam swallowed it, reported
      // `hasChanges: false`, and the caller believed the agent had done nothing.
      const wt = (await createWorktree(pi, repoDir, "remove-fails"))!;
      const failing = failingPi(
        args => args.includes("remove") && args.includes("--force"),
        { code: 1, killed: false },
      );

      await expect(cleanupWorktree(failing, repoDir, wt, "removal fails")).rejects.toBeInstanceOf(VcsError);
      expect(existsSync(wt.path)).toBe(true);
      try { execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
    });
  });

  describe("pruneWorktrees", () => {
    it("prunes stale registrations through pi-vcs", async () => {
      const { pi: recording, calls } = recordingPi();
      await pruneWorktrees(recording, repoDir);
      expect(
        calls.some((call) => call.cmd === "git" && call.args.join(" ") === "--no-optional-locks worktree prune"),
        calls.map(argvOf).join(" | "),
      ).toBe(true);
    });

    it("does not reject on a clean repo", async () => {
      await expect(pruneWorktrees(pi, repoDir)).resolves.toBeUndefined();
    });

    it("does not reject on a directory that is not a checkout", async () => {
      // Crash recovery runs on whatever cwd a session had; a directory that answers nothing is a
      // no-op, not an error the caller has to handle.
      const nonCheckout = mkdtempSync(join(tmpdir(), "pi-wt-nongit-"));
      try {
        await expect(pruneWorktrees(pi, nonCheckout)).resolves.toBeUndefined();
      } finally {
        rmSync(nonCheckout, { recursive: true, force: true });
      }
    });
  });
});

// Both failure paths below used to run through one `catch` that removed the copy and returned
// `{ hasChanges: false }` — the manager renders that as "the agent changed nothing", so a failed
// commit took the agent's work with it and nobody was told. Teardown now stops where the failure
// happened and leaves the copy in place, so the work is still there to recover.
describe("cleanupWorktree — failure path", () => {
  let repoDir: string;
  let pi: ExtensionAPI;

  beforeEach(() => { repoDir = initGitRepo(); pi = mockPi(); });
  afterEach(async () => {
    try { await pruneWorktrees(pi, repoDir); } catch { /* ignore */ }
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("short-circuits when the copy is already gone", async () => {
    // Hits the existsSync guard at the top of cleanupWorktree, not an error mid-teardown.
    const wt = (await createWorktree(pi, repoDir, "vanished"))!;
    expect(wt).toBeDefined();
    rmSync(wt.path, { recursive: true, force: true });

    const result = await cleanupWorktree(pi, repoDir, wt, "agent that vanished");

    expect(result.hasChanges).toBe(false);
    expect(result.workspace).toBeUndefined();
  });

  it("surfaces a failed commit and leaves the copy", async () => {
    // `git commit` failing resolves with a non-zero code rather than throwing. The work is still
    // in the copy, so teardown must not continue into the removal.
    const wt = (await createWorktree(pi, repoDir, "commit-fails"))!;
    writeFileSync(join(wt.path, "work.txt"), "agent output");

    await expect(
      cleanupWorktree(
        failingPi(args => args.includes("commit"), { code: 1, killed: false }),
        repoDir,
        wt,
        "commit fails",
      ),
    ).rejects.toBeInstanceOf(VcsError);

    expect(existsSync(join(wt.path, "work.txt"))).toBe(true);
    try { execFileSync("git", ["worktree", "remove", "--force", wt.path], { cwd: repoDir, stdio: "pipe" }); } catch { /* ignore */ }
  });

  it("surfaces a copy it cannot read instead of reporting no changes", async () => {
    // The directory exists — so the existsSync guard above does not fire — but nothing can read
    // it, which is what a corrupted or externally-detached copy looks like. Reporting success
    // here is how an agent's work disappears without a trace.
    const wt = (await createWorktree(pi, repoDir, "corrupt"))!;
    writeFileSync(join(wt.path, "work.txt"), "agent output");
    // Break the copy's link back to the repository.
    writeFileSync(join(wt.path, ".git"), "gitdir: /nonexistent/path/that/is/not/a/repo");

    await expect(cleanupWorktree(pi, repoDir, wt, "corrupted agent")).rejects.toBeInstanceOf(VcsError);
    expect(existsSync(join(wt.path, "work.txt"))).toBe(true);
  });
});

/**
 * The project switch itself (`worktreeIsolation`, #184). Its consumers —
 * agent-manager, both tool schemas, the invocation resolver — all mock this
 * module, so without this block the real singleton is never executed and its
 * default is never exercised. That default is what every "worktree isolation
 * still behaves as before" claim rests on.
 */
describe("worktree isolation switch", () => {
  afterEach(() => setWorktreeIsolationEnabled(true));

  it("defaults to enabled", () => {
    expect(isWorktreeIsolationEnabled()).toBe(true);
  });

  it("round-trips both ways", () => {
    setWorktreeIsolationEnabled(false);
    expect(isWorktreeIsolationEnabled()).toBe(false);
    setWorktreeIsolationEnabled(true);
    expect(isWorktreeIsolationEnabled()).toBe(true);
  });

  // The switch gates callers; it deliberately does not disarm createWorktree
  // itself, so a caller that has already decided (agent-manager checks first)
  // still gets a real copy rather than a silent no-op.
  it("does not disable createWorktree directly", async () => {
    const repoDir = initGitRepo();
    const pi = mockPi();
    try {
      setWorktreeIsolationEnabled(false);
      const wt = await createWorktree(pi, repoDir, "switch-test");
      expect(wt).toBeDefined();
      await cleanupWorktree(pi, repoDir, wt!, "switch test");
    } finally {
      await pruneWorktrees(pi, repoDir);
      rmSync(repoDir, { recursive: true, force: true });
    }
  });
});

/**
 * The sentence a result carries once a copy is gone and only its name survives.
 *
 * This is the one place a human is told what to do next with the agent's work, so it has to be
 * true of the VCS the checkout actually has: `git merge <branch>` on a jj checkout hands a
 * developer a command that cannot work, and it names an artifact ("branch") the copy never made.
 * The sentence is derived from pi-vcs's `status`, which is also where the current bookmark comes
 * from — never from a fixed string.
 */
describe("closure note", () => {
  /** The fields of a status that shape the sentence; the rest is not what this renders. */
  function at(vcs: "git" | "jj", ref?: string): VcsStatus {
    return {
      vcs,
      root: "/r",
      base: "/r",
      dirty: false,
      worktree: vcs === "git" ? "/r" : "default",
      notices: [],
      ...(ref === undefined ? {} : { ref }),
    };
  }

  it("names the git branch and the merge command that brings it in", () => {
    expect(describeClosure(at("git", "feat-0qhx"), "pi-agent-a")).toBe(
      "Changes saved to branch `pi-agent-a`. Merge with: `git merge pi-agent-a`",
    );
  });

  it("says which repo the merge runs in when the caller named one", () => {
    const note = describeClosure(at("git", "feat-0qhx"), "pi-agent-a", " in `/other`");
    expect(note).toContain("Changes saved to branch `pi-agent-a` in `/other`");
    expect(note).toContain("Merge with: `git merge pi-agent-a`");
  });

  it("names the jj bookmark and a landing step jj can run, never a git command", () => {
    const note = describeClosure(at("jj", "feat"), "pi-agent-a");

    expect(note).toContain("Changes saved to bookmark `pi-agent-a`");
    // The landing step is the verb, with the ref this note just named: `land merge` takes exactly
    // that. A rebase would not be the same operation — it rewrites the commit this note names, so
    // the id the implementer reported would stop pointing at anything — so it is not offered, by
    // name or as the fallback.
    expect(note).toContain("`vcs land merge` and ref `pi-agent-a`");
    expect(note).not.toContain("rebase");
    // The manual fallback spells the same merge for a human at a shell: a merge commit on the base
    // checkout's head, the bookmark moved onto it, then an empty working copy above it.
    expect(note).toContain("`jj new <base-head> pi-agent-a`");
    expect(note).toContain("`jj bookmark set feat -r @`");
    expect(note).toContain("`jj new`");
    // The obligation carried out of Task 9's review: a jj developer is never handed a git command.
    expect(note).not.toMatch(/git merge/);
    expect(note).not.toContain("branch");
  });

  it("still names a landing step when the jj workspace has no bookmark to move", () => {
    const note = describeClosure(at("jj"), "pi-agent-a");

    expect(note).toContain("Changes saved to bookmark `pi-agent-a`");
    expect(note).toContain("`vcs land merge` and ref `pi-agent-a`");
    expect(note).toContain("`jj new <base-head> pi-agent-a`");
    expect(note).toContain("point a bookmark at the merge commit");
    expect(note).not.toMatch(/git merge/);
    expect(note).not.toContain("rebase");
  });

  it("renders the checkout it was given, from pi-vcs's status", async () => {
    // The double answers pi-vcs's commands and throws on anything else, so a note that arrives
    // without `git merge` proves both halves: the status came from the module, and the sentence
    // came from the status.
    const jjStatus: Record<string, { code?: number; stdout?: string; stderr?: string }> = {
      "jj workspace root": { code: 0, stdout: "/w\n" },
      "git --no-optional-locks rev-parse --show-toplevel": { code: 0, stdout: "/w\n" },
      'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"': { code: 0, stdout: "default\t/w\n" },
      "git --no-optional-locks worktree list --porcelain": { code: 0, stdout: "worktree /w\n" },
      "git --no-optional-locks rev-parse --git-common-dir": { code: 0, stdout: "/w/.git\n" },
      "jj diff --from @- --to @ --name-only": { code: 0, stdout: "" },
      // One revision's three facts: the commit at `@`, whether it is empty, and the bookmark on it.
      'jj log --no-graph -r @ -T commit_id ++ " " ++ empty ++ " " ++ bookmarks ++ "\\n"': {
        code: 0,
        stdout: `${"a".repeat(40)} false feat\n`,
      },
    };
    const pi = {
      exec: async (command: string, args: string[]) => {
        const hit = jjStatus[[command, ...args].join(" ")];
        if (hit === undefined) throw new Error(`unexpected command: ${command} ${args.join(" ")}`);
        return { code: 0, stdout: "", stderr: "", ...hit, killed: false };
      },
    } as unknown as ExtensionAPI;

    const note = await closureNote(pi, "/w", "pi-agent-a");

    expect(note).toContain("Changes saved to bookmark `pi-agent-a`");
    expect(note).not.toMatch(/git merge/);
  });

  it("says only what it knows when the checkout cannot be read", async () => {
    // Both probes fail: there is no VCS to name, and guessing one is how a jj developer ends up
    // being told to run `git merge`. The name of the work is still true, so that is what it says.
    const pi = {
      exec: async () => ({ code: 1, stdout: "", stderr: "nope", killed: false }),
    } as unknown as ExtensionAPI;

    const note = await closureNote(pi, "/plain", "pi-agent-a");

    expect(note).toBe("Changes saved to `pi-agent-a`.");
  });
});
