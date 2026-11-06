/**
 * workspace-dispose.test.ts — quitting pi with an isolated agent still running.
 *
 * Real jj, real `createWorkspace`/`cleanupWorkspace`/`pruneWorkspaces`, real
 * `AgentManager.dispose`; only the run itself is mocked, because the point is a
 * run that has NOT settled when the session ends.
 *
 * This is a regression the worktree era could not have had: its `prune` dropped
 * *metadata for missing directories* and touched nothing else, while
 * `jj workspace forget` discards unsnapshotted edits and this prune also deletes
 * the directory. Disposing mid-run therefore deleted a live agent's only copy of
 * its work. Two separate rules hold it back, and both are pinned here: the prune
 * snapshots before forgetting (test/workspace.test.ts), and here — it is never
 * handed the name of a workspace whose record has not settled.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager } from "../src/agent-manager.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

// Partial: the pruning itself has to be REAL (it is what would delete the live
// workspace), but which names it was handed is the decision under test, and that
// is only visible by spying on the call.
vi.mock("../src/workspace.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/workspace.js")>();
  return { ...actual, pruneWorkspaces: vi.fn(actual.pruneWorkspaces) };
});

import { runAgent } from "../src/agent-runner.js";
import { pruneWorkspaces } from "../src/workspace.js";

vi.setConfig({ testTimeout: 60_000 });

const jj = (cwd: string, ...args: string[]): string =>
  execFileSync("jj", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A colocated jj repo with one commit, so `jj workspace add -r @-` has a parent. */
function initJjRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ws-dispose-"));
  jj(dir, "git", "init", "--colocate");
  writeFileSync(join(dir, "a.txt"), "a\n");
  jj(dir, "commit", "-m", "base");
  return dir;
}

/**
 * Minimal stand-in for pi.exec(): runs jj for real and reports failure in the
 * result rather than rejecting, exactly as the host's implementation does.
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

describe("AgentManager.dispose — a running agent keeps its workspace", () => {
  const repos: string[] = [];

  afterEach(() => {
    vi.mocked(pruneWorkspaces).mockClear();
    for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("prunes the settled agent's workspace and leaves the running one registered", async () => {
    const repo = initJjRepo();
    repos.push(repo);
    const pi = realPi();

    // The running agent's run never settles on its own: dispose is what ends it,
    // which is exactly what quitting pi mid-run does.
    vi.mocked(runAgent).mockImplementation(((_ctx: any, _type: string, prompt: string) =>
      prompt === "running"
        ? new Promise(() => {})
        : Promise.resolve({
            responseText: "done",
            session: { dispose: vi.fn() },
            aborted: false,
            steered: false,
          })) as never);

    const manager = new AgentManager();
    const settledId = manager.spawn(pi, { cwd: repo } as any, "X", "settled", {
      description: "settled",
      isBackground: true,
      isolation: "workspace",
    });
    await vi.waitFor(() => expect(manager.getRecord(settledId)!.status).toBe("completed"));

    const runningId = manager.spawn(pi, { cwd: repo } as any, "X", "running", {
      description: "running",
      isBackground: true,
      isolation: "workspace",
    });
    // "running" is claimed before the awaited copy, so the workspace appears a
    // tick later — wait for the record, not for the status string.
    await manager.awaitStartup(runningId);
    await vi.waitFor(() => expect(manager.getRecord(runningId)!.workspace).toBeDefined());

    const settled = manager.getRecord(settledId)!.workspace!;
    const running = manager.getRecord(runningId)!.workspace!;
    expect(existsSync(running.path)).toBe(true);

    await manager.dispose(pi);

    // The prune is detached on purpose — the shutdown path cannot wait for jj —
    // so let it finish before asserting on what it did. It is reached here for
    // the temp repo only; the call for the session's own cwd is not this test's.
    const prunedFor = () =>
      vi.mocked(pruneWorkspaces).mock.calls.filter((call) => call[1] === repo).map((call) => [...call[2] as string[]]);
    await vi.waitFor(() => expect(prunedFor().length).toBeGreaterThan(0));

    // The settled agent's name is prunable; the running agent's never is.
    expect(prunedFor()[0]).toEqual([settled.name]);

    // And the live workspace is still there — registration AND directory, which
    // is what a `jj workspace forget` plus `rm -rf` would have taken away.
    expect(existsSync(running.path)).toBe(true);
    expect(jj(repo, "workspace", "list")).toContain(running.name);

    // The settled one is gone, as it should be: its work was collected first.
    expect(existsSync(settled.path)).toBe(false);
    expect(jj(repo, "workspace", "list")).not.toContain(settled.name);
  });
});
