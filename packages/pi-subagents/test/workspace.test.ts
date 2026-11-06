// Behaviour tests for jj workspace isolation.
//
// The fixture is a real jj repo, not a fake: every case exercises what jj
// actually does with workspaces, snapshots, revsets and bookmarks — the three
// teardown bugs this module exists to avoid (a discarded unsnapshotted edit, a
// destroyed committed stack, a clobbered bookmark) are all jj behaviour, and a
// stub would prove nothing about them.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import { cleanupWorkspace, createWorkspace, forgetWorkspace, pruneWorkspaces } from "../src/workspace.js";

const jj = (cwd: string, ...args: string[]) =>
  execFileSync("jj", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Minimal stand-in for pi.exec(): runs the command for real, and — like the
 * host's implementation — REPORTS failure in the result instead of rejecting.
 * The source has to read `code`/`killed` rather than rely on a throw, so a stub
 * that threw would hide the branch that matters.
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

/** A colocated jj repo with one commit, left with an uncommitted edit at `@`. */
function mkRepo() {
  const dir = mkdtempSync(join(tmpdir(), "pi-ws-"));
  jj(dir, "git", "init", "--colocate");
  writeFileSync(join(dir, "a.txt"), "a\n");
  jj(dir, "commit", "-m", "base");
  writeFileSync(join(dir, "parent-edit.txt"), "only the parent may see this\n");
  return dir;
}

describe("workspace", () => {
  let repoDir: string;
  let pi: ExtensionAPI;

  afterEach(() => {
    // Every workspace inside the repo is removed with it; the ones the tests
    // deliberately leave live are forgotten by the test itself, so the tmpdir
    // never accumulates directories.
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  it("creates a workspace whose parent is the caller's @-", async () => {
    repoDir = mkRepo();
    pi = realPi();

    const ws = await createWorkspace(pi, repoDir, "t1");
    expect(ws).toBeDefined();

    // The caller's uncommitted edit is invisible: the copy is rooted at @-, not
    // at the working copy.
    expect(existsSync(join(ws!.path, "parent-edit.txt"))).toBe(false);
    expect(ws!.baseChange).toBe(jj(repoDir, "log", "-r", "@-", "--no-graph", "-T", "change_id"));
    expect(jj(ws!.path, "log", "-r", "@-", "--no-graph", "-T", "change_id")).toBe(ws!.baseChange);

    await forgetWorkspace(pi, repoDir, ws!);
    expect(existsSync(ws!.path)).toBe(false);
  });

  it("returns undefined outside a jj workspace", async () => {
    const plain = mkdtempSync(join(tmpdir(), "pi-ws-plain-"));
    pi = realPi();
    try {
      await expect(createWorkspace(pi, plain, "t2")).resolves.toBeUndefined();
    } finally {
      rmSync(plain, { recursive: true, force: true });
    }
  });

  it("snapshots an edit the agent never committed", async () => {
    repoDir = mkRepo();
    pi = realPi();
    const ws = (await createWorkspace(pi, repoDir, "snap"))!;

    // No jj command runs inside the workspace: the file has never been seen by
    // jj, and `jj workspace forget` would discard it.
    writeFileSync(join(ws.path, "done.txt"), "agent wrote this\n");

    const result = await cleanupWorkspace(pi, repoDir, ws, "wrote a file");

    expect(result.hasChanges).toBe(true);
    expect(jj(repoDir, "diff", "-r", result.bookmark!, "--summary")).toContain("done.txt");
    expect(existsSync(ws.path)).toBe(false);
  });

  it("collects a committed child stack whole", async () => {
    repoDir = mkRepo();
    pi = realPi();
    const ws = (await createWorkspace(pi, repoDir, "stack"))!;

    writeFileSync(join(ws.path, "one.txt"), "one\n");
    jj(ws.path, "commit", "-m", "first");
    writeFileSync(join(ws.path, "two.txt"), "two\n");

    const result = await cleanupWorkspace(pi, repoDir, ws, "built a stack");

    expect(result.hasChanges).toBe(true);
    const changeIds = result.changeIds!;
    expect(changeIds.length).toBe(2);
    // Oldest first, and the bookmark sits on the root so a rebase carries the
    // descendants with it.
    expect(jj(repoDir, "log", "-r", changeIds[0], "--no-graph", "-T", "description")).toBe("first");
    expect(jj(repoDir, "diff", "-r", `${changeIds[0]}..${changeIds[1]}`, "--summary")).toContain("two.txt");
    expect(jj(repoDir, "log", "-r", result.bookmark!, "--no-graph", "-T", "change_id")).toBe(changeIds[0]);
  });

  it("forgets and deletes an empty workspace", async () => {
    repoDir = mkRepo();
    pi = realPi();
    const ws = (await createWorkspace(pi, repoDir, "empty"))!;

    const result = await cleanupWorkspace(pi, repoDir, ws, "did nothing");

    expect(result.hasChanges).toBe(false);
    expect(existsSync(ws.path)).toBe(false);
    expect(jj(repoDir, "workspace", "list")).not.toContain(ws.name);
    expect(existsSync(join(repoDir, ".git", "worktrees", ws.name))).toBe(false);
  });

  it("suffixes a taken bookmark", async () => {
    repoDir = mkRepo();
    pi = realPi();
    jj(repoDir, "bookmark", "set", "pi-agent-taken", "-r", "@");

    const ws = (await createWorkspace(pi, repoDir, "taken"))!;
    writeFileSync(join(ws.path, "work.txt"), "work\n");

    const result = await cleanupWorkspace(pi, repoDir, ws, "did work");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).not.toBe("pi-agent-taken");
    expect(result.bookmark!.startsWith("pi-agent-taken-")).toBe(true);
  });

  it("pruneWorkspaces never forgets a foreign live workspace", async () => {
    repoDir = mkRepo();
    pi = realPi();
    const other = join(mkdtempSync(join(tmpdir(), "pi-ws-human-")), "human-feat");
    jj(repoDir, "workspace", "add", other, "--name", "human-feat");

    await pruneWorkspaces(pi, repoDir, []);

    expect(jj(repoDir, "workspace", "list")).toContain("human-feat");
    expect(existsSync(other)).toBe(true);

    jj(repoDir, "workspace", "forget", "human-feat");
    rmSync(join(other, ".."), { recursive: true, force: true });
  });

  it("pruneWorkspaces forgets a tracked workspace whose directory is gone", async () => {
    repoDir = mkRepo();
    pi = realPi();
    const ws = (await createWorkspace(pi, repoDir, "orphan"))!;

    rmSync(ws.path, { recursive: true, force: true });
    await pruneWorkspaces(pi, repoDir, [ws.name]);

    expect(jj(repoDir, "workspace", "list")).not.toContain(ws.name);
  });
});
