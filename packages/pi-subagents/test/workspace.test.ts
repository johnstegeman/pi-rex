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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanupWorkspace,
  createWorkspace,
  forgetWorkspace,
  isWorkspaceIsolationEnabled,
  pruneWorkspaces,
  setWorkspaceIsolationEnabled,
} from "../src/workspace.js";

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

/**
 * A pi whose exec always comes back killed by its timeout: `killed: true` with
 * exit code 0, the one failure shape that looks like success if only the exit
 * code is checked. The canned stdout is a real workspace root, so a wrapper
 * that ignored `killed` would sail through the probe and hand back a workspace
 * that was never created — this stub only resolves `undefined` if `killed` is
 * read.
 */
function timedOutPi(root: string): ExtensionAPI {
  return {
    exec: async () => ({ stdout: root, stderr: "timeout", code: 0, killed: true }),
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
  /** Every directory a test creates: a failed assertion must not leak them. */
  let created: string[];

  beforeEach(() => {
    // A fresh repo per test: a test that forgot one must not inherit the previous
    // test's already-deleted path.
    repoDir = mkRepo();
    pi = realPi();
    created = [];
  });

  afterEach(() => {
    for (const path of created) rmSync(path, { recursive: true, force: true });
    setWorkspaceIsolationEnabled(true);
    if (repoDir) rmSync(repoDir, { recursive: true, force: true });
  });

  /** createWorkspace plus leak tracking, so the tmpdir copy is removed either way. */
  async function newWorkspace(agentId: string) {
    const ws = (await createWorkspace(pi, repoDir, agentId))!;
    expect(ws).toBeDefined();
    created.push(ws.path);
    return ws;
  }

  it("creates a workspace whose parent is the caller's @-", async () => {
    const ws = await newWorkspace("t1");

    // The caller's uncommitted edit is invisible: the copy is rooted at @-, not
    // at the working copy.
    expect(existsSync(join(ws.path, "parent-edit.txt"))).toBe(false);
    expect(ws.baseChange).toBe(jj(repoDir, "log", "-r", "@-", "--no-graph", "-T", "change_id"));
    expect(jj(ws.path, "log", "-r", "@-", "--no-graph", "-T", "change_id")).toBe(ws.baseChange);

    await forgetWorkspace(pi, repoDir, ws);
    expect(existsSync(ws.path)).toBe(false);
  });

  it("returns undefined outside a jj workspace", async () => {
    const plain = mkdtempSync(join(tmpdir(), "pi-ws-plain-"));
    created.push(plain);

    await expect(createWorkspace(pi, plain, "t2")).resolves.toBeUndefined();
  });

  it("returns undefined when a jj call is killed by its timeout", async () => {
    // `killed` with exit code 0 is the shape that reads as success if only
    // `code` is checked (see this module's own jj wrapper).

    await expect(createWorkspace(timedOutPi(repoDir), repoDir, "timed-out")).resolves.toBeUndefined();
  });

  it("snapshots an edit the agent never committed", async () => {
    const ws = await newWorkspace("snap");

    // No jj command runs inside the workspace after this: the new file has never
    // been seen by jj, and the deletion exists only as a working-copy change.
    // `jj workspace forget` would discard both.
    writeFileSync(join(ws.path, "done.txt"), "agent wrote this\n");
    rmSync(join(ws.path, "a.txt"));

    const result = await cleanupWorkspace(pi, repoDir, ws, "wrote and deleted");

    expect(result.hasChanges).toBe(true);
    const summary = jj(repoDir, "diff", "-r", result.bookmark!, "--summary");
    expect(summary).toContain("done.txt");
    // A deletion is work too: a predicate that only looked for new files would
    // call this "nothing to keep" and throw it away.
    expect(summary).toMatch(/^D\s+.*a\.txt/m);
    expect(existsSync(ws.path)).toBe(false);
  });

  it("collects a committed child stack whole", async () => {
    const ws = await newWorkspace("stack");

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
    const ws = await newWorkspace("empty");

    const result = await cleanupWorkspace(pi, repoDir, ws, "did nothing");

    expect(result.hasChanges).toBe(false);
    expect(existsSync(ws.path)).toBe(false);
    expect(jj(repoDir, "workspace", "list")).not.toContain(ws.name);
    expect(existsSync(join(repoDir, ".git", "worktrees", ws.name))).toBe(false);
  });

  it("suffixes a taken bookmark", async () => {
    jj(repoDir, "bookmark", "set", "pi-agent-taken", "-r", "@");

    const ws = await newWorkspace("taken");
    writeFileSync(join(ws.path, "work.txt"), "work\n");

    const result = await cleanupWorkspace(pi, repoDir, ws, "did work");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).not.toBe("pi-agent-taken");
    expect(result.bookmark!.startsWith("pi-agent-taken-")).toBe(true);
  });

  it("pruneWorkspaces never forgets a foreign live workspace", async () => {
    const humanRoot = mkdtempSync(join(tmpdir(), "pi-ws-human-"));
    created.push(humanRoot);
    const other = join(humanRoot, "human-feat");
    jj(repoDir, "workspace", "add", other, "--name", "human-feat");

    await pruneWorkspaces(pi, repoDir, []);

    expect(jj(repoDir, "workspace", "list")).toContain("human-feat");
    expect(existsSync(other)).toBe(true);
  });

  it("pruneWorkspaces forgets a tracked workspace whose directory is gone", async () => {
    const ws = await newWorkspace("orphan");

    rmSync(ws.path, { recursive: true, force: true });
    await pruneWorkspaces(pi, repoDir, [ws.name]);

    expect(jj(repoDir, "workspace", "list")).not.toContain(ws.name);
  });

  it("pruneWorkspaces forgets an orphaned agent workspace it never tracked", async () => {
    // The name segment is deliberately not a plain id: `pi-agent-a.b-0123abcd`
    // pins the widened `.+` in AGENT_WORKSPACE against a re-narrowing to
    // `[A-Za-z0-9-]+`, which would leave this registration leaked forever.
    const humanRoot = mkdtempSync(join(tmpdir(), "pi-ws-orphan-"));
    created.push(humanRoot);
    const other = join(humanRoot, "pi-agent-a.b-0123abcd");
    jj(repoDir, "workspace", "add", other, "--name", "pi-agent-a.b-0123abcd");
    rmSync(other, { recursive: true, force: true });

    await pruneWorkspaces(pi, repoDir, []);

    expect(jj(repoDir, "workspace", "list")).not.toContain("pi-agent-a.b-0123abcd");
  });

  it("toggles the project-wide isolation switch", () => {
    expect(isWorkspaceIsolationEnabled()).toBe(true);

    setWorkspaceIsolationEnabled(false);
    expect(isWorkspaceIsolationEnabled()).toBe(false);

    setWorkspaceIsolationEnabled(true);
    expect(isWorkspaceIsolationEnabled()).toBe(true);
  });
});

// The plan's anti-goal — never lose an agent's work during teardown — outranks the
// old best-effort catch: a teardown that cannot name the work must keep the
// directory and say there is something to look at, never delete it and report
// `hasChanges: false`.
describe("cleanupWorkspace — failure path", () => {
  let repoDir: string;
  let created: string[];
  let pi: ExtensionAPI;

  beforeEach(() => {
    repoDir = mkRepo();
    pi = realPi();
    created = [];
  });

  afterEach(() => {
    for (const path of created) rmSync(path, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  /** Real jj, except the calls `match` claims — the only place a fake is used. */
  function failingPi(match: (args: string[]) => boolean): ExtensionAPI {
    const real = realPi();
    return {
      exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        if (match(args)) return { stdout: "", stderr: "boom", code: 1, killed: false };
        return real.exec(command, args, options);
      }),
    } as unknown as ExtensionAPI;
  }

  async function workspaceWithWork(agentId: string) {
    const ws = (await createWorkspace(pi, repoDir, agentId))!;
    expect(ws).toBeDefined();
    created.push(ws.path);
    writeFileSync(join(ws.path, "keep.txt"), "work that must survive\n");
    return ws;
  }

  it("keeps the workspace and reports work when the bookmark cannot be set", async () => {
    const ws = await workspaceWithWork("unbookmarkable");
    const refusing = failingPi((args) => args.includes("bookmark") && args.includes("set"));

    const result = await cleanupWorkspace(refusing, repoDir, ws, "did work");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).toBeUndefined();
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);
    expect(jj(repoDir, "workspace", "list")).toContain(ws.name);
  });

  it("keeps the workspace when the change list comes back empty", async () => {
    // jj should never say "diff non-empty, no changes" — but a `bookmark set -r
    // undefined` would throw into a path that reads as "no work" and delete it.
    const ws = await workspaceWithWork("no-changes");
    const contradictory = failingPi((args) => args.includes("log") && args.includes(`${ws.baseChange}..@`));

    const result = await cleanupWorkspace(contradictory, repoDir, ws, "did work");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).toBeUndefined();
    expect(result.changeIds).toBeUndefined();
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);
  });

  it("keeps the workspace when the snapshot cannot be read", async () => {
    // `hasChanges: true` here means "state unreadable", not "no work": a status
    // that timed out says nothing about what the agent left, and the old branch
    // forgot the workspace — discarding exactly the unsnapshotted edits the
    // snapshot existed to preserve — before reporting that nothing happened.
    const ws = await workspaceWithWork("unreadable");
    const unreadable = failingPi((args) => args.includes("-R") && args.includes("status"));

    const result = await cleanupWorkspace(unreadable, repoDir, ws, "did work");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).toBeUndefined();
    expect(result.changeIds).toBeUndefined();
    expect(existsSync(join(ws.path, "keep.txt"))).toBe(true);
    expect(jj(repoDir, "workspace", "list")).toContain(ws.name);
  });
});
