/**
 * worktree-jj.test.ts — the same isolation seam, in a real jj checkout.
 *
 * Every other test in this package that exercises isolation builds a git repository, which is
 * exactly the shape the seam used to hard-code. This is the one test that proves the other half:
 * `createWorktree`/`cleanupWorktree` reach pi-vcs, pi-vcs chooses jj for a jj checkout, and the
 * whole cycle leaves what a jj user needs — the agent's work named by a **bookmark** and the
 * workspace registration gone.
 *
 * Deliberately real: a table-driven double would prove the command lines, and pi-vcs's own suite
 * already pins those. What can only be observed here is that jj accepts them, in the order this
 * seam issues them, in a repository jj itself created.
 *
 * jj is not on every machine, and a silently skipped test reads as a pass. When the binary is
 * absent the suite prints `SKIP: jj not installed` and the test reports as skipped; CI pins jj, so
 * the skip is a local convenience, never the norm.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanupWorktree, closureNote, createWorktree } from "../src/worktree.js";

vi.setConfig({ testTimeout: 30_000 });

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
 * The visible half of the skip. A skipped test in this suite would otherwise be one quiet line in
 * the count, indistinguishable from "this passed"; here the reason is printed and named. It runs
 * only when jj is missing — with jj installed there is nothing to report.
 */
it.skipIf(JJ !== undefined)("SKIP: jj not installed — the real-jj isolation test did not run", () => {
  console.log("SKIP: jj not installed — the real-jj isolation test did not run");
});

/**
 * A pi whose exec runs the command for real. Only the commands matter here, not their argv — that
 * is `worktree.test.ts`'s job — so this stays the smallest double that keeps jj real.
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
        return { stdout: err.stdout ?? "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
}

/** jj in `cwd`, with the identity jj needs to record a commit. */
function jj(cwd: string, ...args: string[]): string {
  return execFileSync(JJ ?? "jj", args, {
    cwd,
    stdio: "pipe",
    timeout: 20_000,
    env: { ...process.env, JJ_USER: "Test", JJ_EMAIL: "test@test.com" },
  })
    .toString()
    .trim();
}

/** A colocated jj repo with one commit, so `@-` names something a workspace can start from. */
function initJjRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "pi-wt-jj-"));
  jj(dir, "git", "init", "--colocate");
  writeFileSync(join(dir, "README.md"), "# Test repo");
  jj(dir, "commit", "-m", "initial");
  return dir;
}

/** The names `jj workspace list` reports, one per line. */
function workspaceNames(cwd: string): string[] {
  return jj(cwd, "workspace", "list", "-T", 'name ++ "\\n"')
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "");
}

describe.skipIf(JJ === undefined)("worktree isolation in a real jj checkout", () => {
  let repoDir: string;
  let pi: ExtensionAPI;

  beforeEach(() => {
    repoDir = initJjRepo();
    pi = realPi();
  });

  afterEach(() => {
    rmSync(repoDir, { recursive: true, force: true });
  });

  it("creates, works in, and cleans up a workspace, leaving a bookmark", async () => {
    const wt = await createWorktree(pi, repoDir, "jj-1");
    expect(wt).toBeDefined();
    expect(wt!.workspace).toBe("pi-agent-jj-1");
    // jj made a real directory AND registered it — the copy is a checkout, not an empty path.
    expect(existsSync(join(wt!.path, "README.md"))).toBe(true);
    expect(workspaceNames(repoDir)).toContain("pi-agent-jj-1");

    // The agent works in the copy.
    writeFileSync(join(wt!.workPath, "agent-work.txt"), "written in the isolated copy");

    const result = await cleanupWorktree(pi, repoDir, wt!, "jj agent work");
    expect(result.hasChanges).toBe(true);
    expect(result.workspace).toBe("pi-agent-jj-1");

    // The work survives as a bookmark: `jj workspace forget` alone would have dropped the only
    // handle on it, and the directory is gone by the end of the teardown.
    const bookmarks = jj(repoDir, "bookmark", "list");
    expect(bookmarks).toContain("pi-agent-jj-1");
    expect(jj(repoDir, "log", "--no-graph", "-r", "pi-agent-jj-1", "-T", "description"))
      .toContain("pi-agent: jj agent work");

    // And the registration is gone — no stale workspace left behind.
    expect(workspaceNames(repoDir)).not.toContain("pi-agent-jj-1");
    expect(existsSync(wt!.path)).toBe(false);
  });

  it("names the jj commit an agent made in its own copy, so it survives the teardown", async () => {
    // The same moved-tip case as the git sibling, through jj: the agent ran `jj commit` itself, so
    // the copy is clean and there is nothing left to record — but `jj workspace forget` drops the
    // registration and the directory goes with it, so the commit needs a bookmark or the teardown
    // leaves work that only the operation log knows about.
    const wt = await createWorktree(pi, repoDir, "jj-selfcommit");
    expect(wt).toBeDefined();

    writeFileSync(join(wt!.workPath, "selfcommitted.txt"), "the agent recorded its own work");
    jj(wt!.workPath, "commit", "-m", "agent: its own commit");

    const result = await cleanupWorktree(pi, repoDir, wt!, "jj already committed");
    expect(result.hasChanges).toBe(true);
    expect(result.workspace).toBe("pi-agent-jj-selfcommit");

    // A bookmark, pointing at the agent's own commit.
    const bookmarks = jj(repoDir, "bookmark", "list");
    expect(bookmarks).toContain("pi-agent-jj-selfcommit");
    expect(jj(repoDir, "log", "--no-graph", "-r", "pi-agent-jj-selfcommit", "-T", "description")).toContain(
      "agent: its own commit",
    );
    expect(jj(repoDir, "log", "--no-graph", "-r", "pi-agent-jj-selfcommit", "-T", "commit_id")).not.toBe(
      wt!.baseSha,
    );
    // And the copy is gone, registration included.
    expect(workspaceNames(repoDir)).not.toContain("pi-agent-jj-selfcommit");
    expect(existsSync(wt!.path)).toBe(false);
  });

  it("does not name a tip that moved without carrying a change", async () => {
    // `jj new` moves `@-` and changes nothing: the copy is clean and its tip differs from the
    // commit it started at, which is exactly the shape that used to be reported as saved work —
    // "Changes saved to bookmark `pi-agent-jj-empty`" for a commit holding no changes at all.
    const wt = await createWorktree(pi, repoDir, "jj-empty");
    expect(wt).toBeDefined();
    jj(wt!.workPath, "new");

    const result = await cleanupWorktree(pi, repoDir, wt!, "no work at all");
    expect(result.hasChanges).toBe(false);
    expect(result.workspace).toBeUndefined();
    // No bookmark was invented for it, and the copy is gone.
    expect(jj(repoDir, "bookmark", "list")).not.toContain("pi-agent-jj-empty");
    expect(workspaceNames(repoDir)).not.toContain("pi-agent-jj-empty");
    expect(existsSync(wt!.path)).toBe(false);
  });

  it("describes the landing step in jj's terms, never as a git merge", async () => {
    // The result line is prose a human acts on, so it is written from the checkout pi-vcs names —
    // not from a fixed string. In a real jj repo the module's own status says jj, and the sentence
    // that comes back is one jj can actually run.
    const wt = await createWorktree(pi, repoDir, "jj-closure");
    writeFileSync(join(wt!.workPath, "closure.txt"), "the agent's work");
    const result = await cleanupWorktree(pi, repoDir, wt!, "jj closure work");
    expect(result.hasChanges).toBe(true);

    const note = await closureNote(pi, repoDir, result.workspace!, "");
    expect(note).toContain(`Changes saved to bookmark \`${result.workspace}\``);
    expect(note).toContain(`\`vcs land merge\` and ref \`${result.workspace}\``);
    // A rebase is named nowhere: it would rewrite the commit this note just named.
    expect(note).not.toContain("rebase");
    expect(note).not.toMatch(/git merge/);

    // The fallback the note spells, run for real in this repo: a merge commit whose parents are
    // the base checkout's head and the item, the bookmark moved onto it, then an empty working copy
    // above it. `@` of this repo is its empty working-copy commit, so the head is `@-`.
    const baseHead = jj(repoDir, "log", "--no-graph", "-r", "@-", "-T", "commit_id");
    jj(repoDir, "new", baseHead, result.workspace!);
    jj(repoDir, "bookmark", "set", "landed", "-r", "@");
    jj(repoDir, "new");
    // The work is in the landed tree, and the name the teardown reported still names the item's
    // **own** commit — which is the property a rebase would have destroyed.
    expect(jj(repoDir, "file", "list", "-r", "landed")).toContain("closure.txt");
    expect(jj(repoDir, "log", "--no-graph", "-r", result.workspace!, "-T", "description")).toContain(
      "pi-agent: jj closure work",
    );
  });

  it("refuses a dirty source checkout the same way it does on git", async () => {
    // jj's `@` is a commit, so a dirty source is the ordinary state of a jj developer rather than
    // an exception. The refusal has to come from the module, before anything is created.
    writeFileSync(join(repoDir, "uncommitted.txt"), "work in progress");

    await expect(createWorktree(pi, repoDir, "jj-dirty")).rejects.toThrow(/dirty tree/);
    expect(workspaceNames(repoDir)).not.toContain("pi-agent-jj-dirty");
  });
});
