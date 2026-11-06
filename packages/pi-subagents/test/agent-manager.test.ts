import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentManager, type ManagerRunner } from "../src/agent-manager.js";
import type { AgentRecord } from "../src/types.js";
import type { WorkspaceInfo } from "../src/workspace.js";

vi.mock("../src/agent-runner.js", () => ({
  runAgent: vi.fn(),
  resumeAgent: vi.fn(),
}));

vi.mock("../src/workspace.js", () => ({
  createWorkspace: vi.fn(),
  cleanupWorkspace: vi.fn(() => ({ hasChanges: false })),
  pruneWorkspaces: vi.fn(),
  isWorkspaceIsolationEnabled: vi.fn(() => true),
}));

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import { addUsage } from "../src/usage.js";
import { isWorkspaceIsolationEnabled } from "../src/workspace.js";

const mockPi = {} as any;
const mockCtx = { cwd: "/tmp" } as any;

const mockSession = () => ({ dispose: vi.fn() } as any);

const resolvedRun = () =>
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "done",
    session: mockSession(),
    aborted: false,
    steered: false,
  });

/**
 * A `WorkspaceInfo` as the real `createWorkspace` returns one: the temp
 * directory, the jj workspace name and the bookmark the teardown will place
 * on the agent's work. Overridable per case, so a test only states the part it
 * cares about.
 */
const workspaceInfo = (over: Partial<WorkspaceInfo> = {}): WorkspaceInfo => ({
  path: "/ws/copy",
  name: "pi-agent-a-0123abcd",
  bookmark: "pi-agent-a",
  baseChange: "abc",
  workPath: "/ws/copy",
  ...over,
});

describe("AgentManager — Bug 1 race condition (resultConsumed vs onComplete)", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("reproduces bug: onComplete fires with resultConsumed=false when set after await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    // Simulate the buggy get_subagent_result: await THEN mark consumed
    await record.promise;
    record.resultConsumed = true; // too late — onComplete already fired

    // onComplete saw resultConsumed as falsy (undefined) — would queue a notification (the bug)
    expect(seenConsumed).toBeFalsy();
  });

  it("fix: onComplete sees resultConsumed=true when pre-marked before await", async () => {
    let seenConsumed: boolean | undefined;
    manager = new AgentManager((r) => {
      seenConsumed = r.resultConsumed;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    // The fix: pre-mark BEFORE awaiting
    record.resultConsumed = true;
    await record.promise;

    expect(seenConsumed).toBe(true);
  });

  it("normal case: onComplete fires with resultConsumed falsy when no explicit polling", async () => {
    let completedRecord: AgentRecord | undefined;
    manager = new AgentManager((r) => {
      completedRecord = r;
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(completedRecord).toBeDefined();
    expect(completedRecord!.resultConsumed).toBeFalsy();
  });

  it("onComplete IS called for foreground agents (lifecycle symmetry)", async () => {
    let completedRecord: AgentRecord | undefined;
    manager = new AgentManager((r) => {
      completedRecord = r;
    });
    resolvedRun();

    const { record } = await manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });

    expect(completedRecord).toBeDefined();
    expect(completedRecord!.status).toBe("completed");
    // resultConsumed is set by spawnAndWait so onComplete skips notifications
    expect(completedRecord!.resultConsumed).toBe(true);
    expect(record).toBe(completedRecord);
  });
});

describe("AgentManager — spawnAndWait onSpawned + foreground output file wiring (#105)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("fields set on the record in onSpawned are visible when onSessionCreated fires", async () => {
    // The load-bearing ordering guarantee: onSpawned fires synchronously inside
    // spawn(), before runAgent's async onSessionCreated fires. index.ts relies on
    // this to set record.outputFile so streamToOutputFile can pick it up.
    manager = new AgentManager();
    let capturedId: string | undefined;
    let outputFileSeenAtSessionCreated: string | undefined;

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      const session = mockSession();
      // Yield one microtask to mirror real behavior: in production, onSessionCreated
      // fires async (after network/session setup). onSpawned fires synchronously
      // inside spawn() before runAgent's promise even starts. This await lets the
      // remainder of startAgent (record.promise = …, onSpawned?.()) finish first.
      await Promise.resolve();
      opts.onSessionCreated?.(session);
      outputFileSeenAtSessionCreated = capturedId
        ? manager.getRecord(capturedId)?.outputFile
        : undefined;
      return { responseText: "done", session, aborted: false, steered: false };
    });

    await manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    }, (fgId) => {
      capturedId = fgId;
      manager.getRecord(fgId)!.outputFile = "/fake/agent.jsonl";
    });

    expect(outputFileSeenAtSessionCreated).toBe("/fake/agent.jsonl");
  });

  it("onSpawned id matches the id returned by spawnAndWait", async () => {
    manager = new AgentManager();
    let spawnedId: string | undefined;
    resolvedRun();

    const { id } = await manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    }, (fgId) => { spawnedId = fgId; });

    expect(spawnedId).toBe(id);
  });

  it("restores the shared onSpawned callback before awaiting the foreground run", async () => {
    manager = new AgentManager();
    let finishFirst: ((value: any) => void) | undefined;
    vi.mocked(runAgent)
      .mockImplementationOnce(() => new Promise(resolve => { finishFirst = resolve; }))
      .mockResolvedValueOnce({
        responseText: "second",
        session: mockSession(),
        aborted: false,
        steered: false,
      });
    const firstCallback = vi.fn();

    const first = manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "first", {
      description: "first",
    }, firstCallback);
    const secondId = manager.spawn(mockPi, mockCtx, "general-purpose", "second", {
      description: "second",
      isBackground: true,
    });

    expect(firstCallback).toHaveBeenCalledTimes(1);
    await manager.getRecord(secondId)!.promise;
    finishFirst?.({
      responseText: "first",
      session: mockSession(),
      aborted: false,
      steered: false,
    });
    await first;
  });

  it("onComplete fires on the error path with resultConsumed=true", async () => {
    // The .then path is covered by the lifecycle-symmetry test above; this guards
    // the .catch path which lacks try/catch around onComplete (a known asymmetry).
    //
    // The spawn itself fails: a run that died before it had a session is a startup
    // failure (`record.startupFailure`), which `spawnAndWait` rethrows so the
    // caller's tool call fails. The record must still reach onComplete — already
    // marked consumed, so the same failure is not also announced to the session.
    let completedRecord: AgentRecord | undefined;
    let announcedId: string | undefined;
    manager = new AgentManager((r) => { completedRecord = r; });
    vi.mocked(runAgent).mockRejectedValue(new Error("agent failed"));

    await expect(
      manager.spawnAndWait(
        mockPi,
        mockCtx,
        "general-purpose",
        "test",
        { description: "test" },
        // The id the caller was handed: spawning reports it synchronously, before
        // the run has failed, which is the only way to reach the record now that
        // the call itself rejects.
        (id) => { announcedId = id; },
      ),
    ).rejects.toThrow("agent failed");

    expect(completedRecord).toBeDefined();
    expect(completedRecord!.status).toBe("error");
    expect(completedRecord!.resultConsumed).toBe(true);
    // The same record, not a copy: what onComplete saw is what the manager holds
    // under the id the caller was given.
    expect(announcedId).toBeDefined();
    expect(manager.getRecord(announcedId!)).toBe(completedRecord);
  });
});

describe("AgentManager — nested runtime propagation", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  it("stores nesting metadata and passes the owning manager/runtime to runAgent", async () => {
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "scout", "nested", {
      description: "nested",
      isBackground: true,
      depth: 2,
      parentAgentId: "parent-1",
      maxSubagentDepth: 3,
      configCwd: "/trusted/config",
    });
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)).toEqual(expect.objectContaining({
      depth: 2,
      parentAgentId: "parent-1",
      maxSubagentDepth: 3,
    }));
    expect(runAgent).toHaveBeenLastCalledWith(
      mockCtx,
      "scout",
      "nested",
      expect.objectContaining({
        configCwd: "/trusted/config",
        nestedRuntime: {
          manager,
          parentAgentId: id,
          depth: 2,
          maxSubagentDepth: 3,
        },
      }),
    );
  });

  it("tells the runner which spawns are nested, so only top-level ones persist", async () => {
    // `rememberAgents` exists so `@handle` can reopen a conversation. A nested
    // child never gets a handle, so persisting it writes a session file nothing
    // can ever reach — the runner needs the fact to decline.
    resolvedRun();
    manager = new AgentManager();
    const child = manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child", isBackground: true, depth: 2, parentAgentId: "parent-1",
    });
    await manager.getRecord(child)!.promise;
    expect(runAgent).toHaveBeenLastCalledWith(
      mockCtx, "scout", "child", expect.objectContaining({ nested: true }),
    );

    const top = manager.spawn(mockPi, mockCtx, "scout", "top", { description: "top", isBackground: true });
    await manager.getRecord(top)!.promise;
    expect(runAgent).toHaveBeenLastCalledWith(
      mockCtx, "scout", "top", expect.objectContaining({ nested: false }),
    );
  });

  it("defaults top-level subagents to depth one", async () => {
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "scout", "top", {
      description: "top",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)?.depth).toBe(1);
    expect(vi.mocked(runAgent).mock.lastCall?.[3].nestedRuntime).toEqual(expect.objectContaining({
      parentAgentId: id,
      depth: 1,
    }));
  });

  it("starts a nested background child even when the concurrency pool is full", async () => {
    // A parent holding the only slot and waiting on its own child would
    // otherwise deadlock: the child can never be drained from the queue.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager = new AgentManager(undefined, 1);

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent",
      isBackground: true,
    });
    const childId = manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child",
      isBackground: true,
      depth: 2,
      parentAgentId: parentId,
    });
    // A second top-level background agent still queues — the pool is untouched.
    const siblingId = manager.spawn(mockPi, mockCtx, "general-purpose", "sibling", {
      description: "sibling",
      isBackground: true,
    });

    expect(manager.getRecord(childId)?.status).toBe("running");
    expect(manager.getRecord(siblingId)?.status).toBe("queued");
  });

  it("starts a workflow's children regardless of the concurrency pool", async () => {
    // A workflow bounds its own fan-out. Routing its agents through the session
    // pool as well would let one run fill it and starve everything else — and
    // the run itself is not in the pool to be drained behind them.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager = new AgentManager(undefined, 1);

    const holder = manager.spawn(mockPi, mockCtx, "general-purpose", "holder", {
      description: "holder",
      isBackground: true,
    });
    const childId = manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child",
      isBackground: true,
      workflowId: "wf_run1",
    });
    // A second top-level background agent still queues — the pool is untouched.
    const siblingId = manager.spawn(mockPi, mockCtx, "general-purpose", "sibling", {
      description: "sibling",
      isBackground: true,
    });

    expect(manager.getRecord(holder)?.status).toBe("running");
    expect(manager.getRecord(childId)?.status).toBe("running");
    expect(manager.getRecord(siblingId)?.status).toBe("queued");
  });

  it("gives a workflow's child no handle, so nothing can address it", () => {
    // Same reasoning as a nested child: it is filtered out of every top-level
    // surface, so a handle would name something unreachable and consume a name
    // a visible agent could have taken.
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      workflowId: "wf_run1",
    });
    expect(manager.getRecord(id)?.handle).toBeUndefined();

    const visible = manager.spawn(mockPi, mockCtx, "general-purpose", "mine", { description: "mine" });
    expect(manager.getRecord(visible)?.handle).toBe("general-purpose");
  });

  it("aborts owned children when the parent settles", async () => {
    let finishParent: ((value: any) => void) | undefined;
    // Children settle on abort, as a real run does when its signal fires.
    const abortable = (_ctx: any, _type: any, _prompt: any, opts: any) =>
      new Promise<any>(resolve => {
        opts.signal?.addEventListener("abort", () =>
          resolve({ responseText: "", session: mockSession(), aborted: true, steered: false }),
        );
      });
    vi.mocked(runAgent)
      .mockImplementationOnce(() => new Promise(resolve => { finishParent = resolve; }))
      .mockImplementation(abortable as any);
    manager = new AgentManager();

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent",
      isBackground: true,
    });
    const runningChild = manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child",
      isBackground: true,
      depth: 2,
      parentAgentId: parentId,
    });
    const grandchild = manager.spawn(mockPi, mockCtx, "scout", "grandchild", {
      description: "grandchild",
      isBackground: true,
      depth: 3,
      parentAgentId: runningChild,
    });

    finishParent?.({ responseText: "done", session: mockSession(), aborted: false, steered: false });
    await manager.getRecord(parentId)!.promise;

    expect(manager.getRecord(runningChild)?.status).toBe("stopped");
    // The child's own settle path stops the generation below it.
    await manager.getRecord(runningChild)!.promise;
    expect(manager.getRecord(grandchild)?.status).toBe("stopped");
  });

  it("aborts children spawned during a resumed turn", async () => {
    // The spawn settle path already ran, so only resume() can stop what the
    // resumed turn launched — otherwise the child runs on, invisible.
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: mockSession(),
      aborted: false,
      steered: false,
    });
    manager = new AgentManager();

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent",
      isBackground: true,
    });
    await manager.getRecord(parentId)!.promise;

    let childId = "";
    vi.mocked(resumeAgent).mockImplementation(async () => {
      vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
      childId = manager.spawn(mockPi, mockCtx, "scout", "child", {
        description: "child",
        isBackground: true,
        depth: 2,
        parentAgentId: parentId,
      });
      return { text: "resumed" } as any;
    });

    await manager.resume(parentId, "keep going");

    expect(manager.getRecord(childId)?.status).toBe("stopped");
  });
});

describe("AgentManager — completion callbacks", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not let onComplete errors turn a completed agent into a failed run", async () => {
    manager = new AgentManager(() => {
      throw new Error("stale extension context");
    });
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await expect(manager.getRecord(id)!.promise).resolves.toBe("done");

    expect(manager.getRecord(id)!.status).toBe("completed");
  });
});

describe("AgentManager — cleanup timer", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("does not keep the process alive on its own", () => {
    manager = new AgentManager();

    expect((manager as any).cleanupInterval.hasRef()).toBe(false);
  });
});

describe("AgentManager — Bug 3 clearCompleted", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("clearCompleted removes completed records", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(manager.listAgents()).toHaveLength(1);
    manager.clearCompleted();
    expect(manager.listAgents()).toHaveLength(0);
  });

  it("clearCompleted does not remove running or queued agents", async () => {
    // Use maxConcurrent=0 to keep agents queued, then spawn one running via foreground
    manager = new AgentManager(undefined, 1);

    // Mock runAgent to never resolve (keeps agent "running")
    vi.mocked(runAgent).mockImplementation(
      () => new Promise(() => {}), // hangs forever
    );

    const id1 = manager.spawn(mockPi, mockCtx, "general-purpose", "test1", {
      description: "running agent",
      isBackground: true,
    });
    // Second agent should be queued (limit=1)
    const id2 = manager.spawn(mockPi, mockCtx, "general-purpose", "test2", {
      description: "queued agent",
      isBackground: true,
    });

    expect(manager.getRecord(id1)!.status).toBe("running");
    expect(manager.getRecord(id2)!.status).toBe("queued");

    manager.clearCompleted();

    // Both should still be present
    expect(manager.getRecord(id1)).toBeDefined();
    expect(manager.getRecord(id2)).toBeDefined();

    // Abort to allow cleanup
    manager.abort(id1);
    manager.abort(id2);
  });

  it("clearCompleted calls dispose on sessions of removed records", async () => {
    manager = new AgentManager();
    const disposeSpy = vi.fn();
    const sess = { dispose: disposeSpy };
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "done",
      session: sess as any,
      aborted: false,
      steered: false,
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    manager.clearCompleted();

    expect(disposeSpy).toHaveBeenCalledOnce();
  });

  it("clearCompleted removes error and stopped records", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("error");

    manager.clearCompleted();
    expect(manager.getRecord(id)).toBeUndefined();
  });

  it("clearCompleted(true) preserves completed records with resultConsumed=false", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("completed");
    expect(manager.getRecord(id)!.resultConsumed).toBeFalsy();

    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeDefined();
  });

  it("clearCompleted(true) removes completed records with resultConsumed=true", async () => {
    manager = new AgentManager();
    resolvedRun();

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    await record.promise;
    record.resultConsumed = true;

    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeUndefined();
  });

  it("clearCompleted(true) still removes running=false queued=false records when resultConsumed=false for error status", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;
    expect(manager.getRecord(id)!.status).toBe("error");
    expect(manager.getRecord(id)!.resultConsumed).toBeFalsy();

    // Error records with unread results are also preserved — the LLM should
    // be able to read the error message via get_subagent_result before the
    // record is evicted.
    manager.clearCompleted(true);
    expect(manager.getRecord(id)).toBeDefined();
  });
});

// The manager-level usage hook is the ONE place every assistant message is seen
// exactly once, which is what parent-session accounting (#193) is built on.
// `record.lifetimeUsage` cannot serve: nested spend is deliberately double-booked
// into every ancestor so a hidden child shows up on a record a human can see.
describe("AgentManager — the usage hook fires once per assistant message", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("fires once per message, with the same delta the record accumulates", async () => {
    const seen: any[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (r, u) => seen.push({ id: r.id, u }));
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 10, cost: 0.01 });
      opts.onAssistantUsage?.({ input: 200, output: 80, cacheWrite: 20, cost: 0.02 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(seen.map(s => s.u)).toEqual([
      { input: 100, output: 50, cacheWrite: 10, cost: 0.01 },
      { input: 200, output: 80, cacheWrite: 20, cost: 0.02 },
    ]);
    expect(seen.every(s => s.id === id)).toBe(true);
  });

  it("fires once for a nested child, even though its spend is booked to ancestors too", async () => {
    // Mimics `nested-tools.ts`: the caller's own onAssistantUsage walks the
    // ancestor chain. If the hook sat below that walk — or if accounting read
    // the records it writes — one child message would be billed twice.
    const seen: any[] = [];
    manager = new AgentManager(undefined, undefined, undefined, undefined, (_r, u) => seen.push(u));
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      opts.onAssistantUsage?.({ input: 10, output: 5, cacheWrite: 0, cost: 0.001 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent",
      isBackground: true,
    });
    await manager.getRecord(parentId)!.promise;
    seen.length = 0;

    const childId = manager.spawn(mockPi, mockCtx, "general-purpose", "child", {
      description: "child",
      isBackground: true,
      parentAgentId: parentId,
      onAssistantUsage: (u: any) => { addUsage(manager.getRecord(parentId)!.lifetimeUsage, u); },
    } as any);
    await manager.getRecord(childId)!.promise;

    expect(seen).toEqual([{ input: 10, output: 5, cacheWrite: 0, cost: 0.001 }]);
    // And here is why the hook has to exist: the parent's record now carries the
    // child's message on top of its own identical one, so anything that summed
    // records would bill this session for two messages when one was sent. The
    // double-booking stays — it is what makes a hidden child visible.
    expect(manager.getRecord(parentId)!.lifetimeUsage).toEqual({ input: 20, output: 10, cacheWrite: 0, cost: 0.002 });
  });
});

// Eager init removes the optional/required asymmetry that previously required
// `??=` defaults at the callback sites and `?? 0` / `?? 1` at the read sites.
describe("AgentManager — lifetime usage + compaction count are eagerly initialized", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("spawn initializes lifetimeUsage to zeros and compactionCount to 0", () => {
    manager = new AgentManager();
    // Don't resolve the run — we just want to inspect the record at spawn time.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;

    expect(record.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0, cost: 0 });
    expect(record.compactionCount).toBe(0);

    manager.abort(id);
  });

  it("onAssistantUsage from runAgent accumulates into record.lifetimeUsage", async () => {
    manager = new AgentManager();

    // Capture the options passed to runAgent so we can drive callbacks
    let captured: any;
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      captured = opts;
      // Two assistant messages with usage
      opts.onAssistantUsage?.({ input: 100, output: 50, cacheWrite: 10, cost: 0.01 });
      opts.onAssistantUsage?.({ input: 200, output: 80, cacheWrite: 20, cost: 0.02 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(captured).toBeDefined();
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({
      input: 300, output: 130, cacheWrite: 30, cost: 0.03,
    });
  });

  it("onCompaction from runAgent increments record.compactionCount", async () => {
    manager = new AgentManager();
    const compactSeen: any[] = [];

    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, opts: any) => {
      // Compaction fires while the agent is still running — the record passed to
      // onCompact should reflect the just-incremented count.
      opts.onCompaction?.({ reason: "threshold", tokensBefore: 12345 });
      opts.onCompaction?.({ reason: "manual", tokensBefore: 22222 });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false };
    });

    manager = new AgentManager(undefined, undefined, undefined, (record, info) => {
      compactSeen.push({ count: record.compactionCount, reason: info.reason });
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    expect(compactSeen).toEqual([
      { count: 1, reason: "threshold" },
      { count: 2, reason: "manual" },
    ]);
    expect(manager.getRecord(id)!.compactionCount).toBe(2);
  });

  it("resume() also accumulates usage and increments compactions on the same record", async () => {
    manager = new AgentManager();

    // First, spawn with a session that resume can latch onto
    const session = { ...mockSession() };
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "first",
      session: session as any,
      aborted: false,
      steered: false,
    });

    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;

    // Pre-resume: lifetimeUsage from spawn was zero (mock didn't call onAssistantUsage)
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 0, output: 0, cacheWrite: 0, cost: 0 });
    expect(manager.getRecord(id)!.compactionCount).toBe(0);

    // Now resume — drive callbacks via the mocked resumeAgent
    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockImplementation(async (_session, _prompt, opts: any) => {
      opts.onAssistantUsage?.({ input: 70, output: 30, cacheWrite: 5, cost: 0.007 });
      opts.onCompaction?.({ reason: "overflow", tokensBefore: 999 });
      return { text: "second" };
    });

    await manager.resume(id, "more");

    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 70, output: 30, cacheWrite: 5, cost: 0.007 });
    expect(manager.getRecord(id)!.compactionCount).toBe(1);
  });
});

// Regression: `isolation: "workspace"` MUST fail loud when the cwd can't host
// a workspace. The previous behavior silently fell back to the main tree and
// injected a warning into the LLM's prompt — invisible to the caller.
describe("AgentManager — isolation: workspace", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  it("creates one workspace for an isolated agent and records it", async () => {
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockClear();
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await manager.getRecord(id)!.promise;

    // Created from the base cwd, once, named for this agent.
    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(createWorkspace).toHaveBeenCalledWith(mockPi, "/tmp", id);
    // And recorded where every surface reads it from.
    expect(manager.getRecord(id)!.workspace).toEqual(workspaceInfo());
    expect(manager.getRecord(id)!.workspace?.name).toMatch(/^pi-agent-.+-[0-9a-f]{8}$/);
    expect(manager.getRecord(id)!.workspace?.bookmark).toMatch(/^pi-agent-.+/);
  });

  it("still isolates a caller that delivers the pre-rename `worktree` spelling", async () => {
    // The tool schema, agent frontmatter and schedule jobs each normalise before
    // they reach here; a cross-extension RPC caller does not, and `spawn` checks
    // the value itself rather than trusting the boundary to have spelled it the
    // new way. Nothing else in this suite exercises that half of the alias.
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockClear();
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "worktree" as never,
    });
    await manager.awaitStartup(id);
    await manager.getRecord(id)!.promise;

    expect(createWorkspace).toHaveBeenCalledTimes(1);
    expect(manager.getRecord(id)!.workspace).toEqual(workspaceInfo());
  });

  it("fails loud when the workspace cannot be created", async () => {
    // The failure is async — the workspace copy is an awaited jj call — so it
    // arrives through awaitStartup instead of a throw out of spawn(). Everything
    // observable about it is unchanged: same message, nothing runs, no record.
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(undefined);
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    });
    await expect(manager.awaitStartup(id)).rejects.toThrow(
      /Cannot run with isolation: "workspace" — not a jj workspace/,
    );

    // Cleaned up — no orphan in listAgents()
    expect(manager.listAgents()).toEqual([]);
    // runAgent never invoked — strict, no silent fallback
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("a foreground spawn surfaces the same failure by rejecting spawnAndWait", async () => {
    // The other half of the strict contract: the top-level Agent tool awaits
    // this call, and pi only marks a tool result failed when execute throws.
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(undefined);
    vi.mocked(runAgent).mockClear();

    manager = new AgentManager();
    await expect(manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    })).rejects.toThrow(/Cannot run with isolation: "workspace"/);

    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("names the bookmark and the jj rebase command in the completion note", async () => {
    // The workspace directory does not survive, so the bookmark is the only
    // artifact — and the caller has to be told the jj command that brings it
    // in, not a branch to merge.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, bookmark: "pi-agent-go", changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("completed"));

    const text = manager.getRecord(id)!.result!;
    expect(text).toContain("Changes are on bookmark `pi-agent-go`");
    expect(text).toContain("jj rebase -r pi-agent-go -d @");
    expect(text).not.toMatch(/\bgit\b/);
  });

  it("names the repo the bookmark lives in when the cwd was caller-supplied", async () => {
    // Same note, but the bookmark is in the caller's repo, not the parent
    // session's — an orchestrator that rebases in the wrong repo loses it.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, bookmark: "pi-agent-go", changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace", cwd: "/",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("completed"));

    expect(manager.getRecord(id)!.result).toContain("Changes are on bookmark `pi-agent-go` in `/`");
  });

  it("tells the caller to look when teardown could not collect the work", async () => {
    // A bookmark-less `hasChanges: true` is a "go look" signal: the workspace is
    // still registered and its directory is the only copy of the agent's work.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("completed"));

    // Neither the bookmark note nor a rebase command: there is no bookmark to
    // name, and the caller is told where the only copy of the work is.
    const text = manager.getRecord(id)!.result!;
    expect(text).toContain("/ws/copy");
    expect(text).not.toContain("Changes are on bookmark");
  });

  it("reports the bookmark of a failed run that edited files", async () => {
    // A failed run is the one a caller cannot inspect afterwards, and its tree is
    // gone either way: without the note the caller is told "error" and never
    // learns the work is on a bookmark, so it is left behind (or worse, rebased
    // over). The success path's two notes are therefore the error path's too.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, bookmark: "pi-agent-go", changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    vi.mocked(runAgent).mockRejectedValueOnce(new Error("provider exploded"));

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("error"));

    const record = manager.getRecord(id)!;
    expect(record.error).toContain("provider exploded");
    expect(record.workspaceResult).toMatchObject({ hasChanges: true, bookmark: "pi-agent-go" });
    expect(record.result).toContain("Changes are on bookmark `pi-agent-go`");
    expect(record.result).toContain("jj rebase -r pi-agent-go -d @");
  });

  it("tells the caller where the only copy is when a failed run's teardown could not collect it", async () => {
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    vi.mocked(runAgent).mockRejectedValueOnce(new Error("provider exploded"));

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("error"));

    const text = manager.getRecord(id)!.result!;
    expect(text).toContain("still only in `/ws/copy`");
    expect(text).toContain("jj workspace forget pi-agent-a-0123abcd");
    expect(text).not.toContain("Changes are on bookmark");
  });

  it("keeps the concurrency slot accounting straight while the workspace is being created", async () => {
    // The slot is claimed before the awaited copy, so drainQueue can't read a
    // stale runningBackground and start every queued agent at once — and it is
    // given back if the copy fails, or the queue would be stuck forever.
    const { createWorkspace } = await import("../src/workspace.js");
    let releaseCopy!: () => void;
    vi.mocked(createWorkspace).mockImplementationOnce(
      () => new Promise(resolve => { releaseCopy = () => resolve(undefined); }),
    );
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager(undefined, 1);
    const slowId = manager.spawn(mockPi, mockCtx, "X", "slow", {
      description: "slow", isBackground: true, isolation: "workspace",
    });
    const queuedId = manager.spawn(mockPi, mockCtx, "X", "queued", {
      description: "queued", isBackground: true,
    });

    // The slot is taken while the copy is still in flight.
    expect(manager.getRecord(queuedId)!.status).toBe("queued");
    expect(runAgent).not.toHaveBeenCalled();

    releaseCopy();
    await expect(manager.awaitStartup(slowId)).rejects.toThrow(
      /Cannot run with isolation: "workspace"/,
    );
    await manager.getRecord(queuedId)!.promise;

    // Slot released on failure — the queued agent got to run.
    expect(runAgent).toHaveBeenCalledTimes(1);
    expect(manager.getRecord(queuedId)!.status).toBe("completed");
  });

  it("keeps a structured payload parseable when the workspace note is appended", async () => {
    // `record.result` is prose for a reader and picks up a bookmark note on the
    // way out. A schema'd payload living in the same field would stop parsing
    // for every `agent({ schema, isolation: "workspace" })` call.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, bookmark: "pi-agent-a", changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "I edited two files",
      session: mockSession(),
      aborted: false,
      steered: false,
      structuredJson: '{"answer":"42"}',
    } as never);

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "go", {
      description: "go", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("completed"));

    const record = manager.getRecord(id)!;
    expect(JSON.parse(record.structuredJson!)).toEqual({ answer: "42" });
    // The note still reaches the prose, which is where a human reads it.
    expect(record.result).toContain("Changes are on bookmark");
  });

  it("a stop that lands during the copy discards the fresh workspace instead of running", async () => {
    // Window that did not exist when creation was synchronous: abort() can mark
    // the record stopped while the workspace is still being created.
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    let releaseCopy!: () => void;
    const ws = workspaceInfo();
    vi.mocked(createWorkspace).mockImplementationOnce(
      () => new Promise(resolve => { releaseCopy = () => resolve(ws); }),
    );
    vi.mocked(cleanupWorkspace).mockClear();
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "stopped", {
      description: "stopped", isBackground: true, isolation: "workspace",
    });
    expect(manager.abort(id)).toBe(true);

    releaseCopy();
    await manager.awaitStartup(id);

    expect(runAgent).not.toHaveBeenCalled();
    expect(cleanupWorkspace).toHaveBeenCalledWith(mockPi, "/tmp", ws, "stopped");
    expect(manager.getRecord(id)!.status).toBe("stopped");
  });
});

// The startup-failure rule has two sides, and this is the one that keeps a real
// failure readable: only a run that died before it ever had a session fails the
// spawn call. A run that reached a session settles as an `error` record the
// caller reads — the complement is pinned next to the workspace case above,
// which is the no-session arm on a foreground spawn.
describe("AgentManager — a run that announced a session and then failed", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  it("resolves spawnAndWait with an error record, and no startup failure", async () => {
    const session = mockSession();
    vi.mocked(runAgent).mockImplementation(async (_ctx, _type, _prompt, options: any) => {
      options.onSessionCreated?.(session);
      throw new Error("the child gave up");
    });

    manager = new AgentManager();
    const { record } = await manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });

    expect(record.status).toBe("error");
    expect(record.error).toBe("the child gave up");
    // The distinction that matters: the caller gets a record, not a rejection,
    // and nothing claims the run never started.
    expect(record.startupFailure).toBeUndefined();
  });
});

// The workspace is bookmarked and deleted inside the settle path, so a caller
// holding the finished record can no longer see what the child wrote.
// `onBeforeWorkspaceCleanup` is the one window where it still exists — a workflow
// `gate` runs there, and a gate pointed at the wrong tree is worse than none.
describe("AgentManager — onBeforeWorkspaceCleanup", () => {
  let manager: AgentManager;
  const ws = workspaceInfo();

  /** Records call order across the hook and the (mocked) cleanup. */
  async function trace() {
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    const order: string[] = [];
    vi.mocked(createWorkspace).mockResolvedValue(ws as never);
    vi.mocked(cleanupWorkspace).mockReset();
    vi.mocked(cleanupWorkspace).mockImplementation(async () => {
      order.push("cleanup");
      return { hasChanges: false };
    });
    return { order, cleanupWorkspace: vi.mocked(cleanupWorkspace) };
  }

  afterEach(async () => {
    manager?.dispose();
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockReset();
    vi.mocked(cleanupWorkspace).mockReset();
    vi.mocked(cleanupWorkspace).mockImplementation(async () => ({ hasChanges: false }));
  });

  it("fires with the workspace path, before the workspace is cleaned up", async () => {
    const { order } = await trace();
    resolvedRun();
    const seen: string[] = [];

    manager = new AgentManager();
    await manager.spawnAndWait(mockPi, mockCtx, "X", "test", {
      description: "test",
      isolation: "workspace",
      onBeforeWorkspaceCleanup: async (path) => {
        order.push("hook");
        seen.push(path);
      },
    });

    expect(seen).toEqual([ws.path]);
    // Order is the whole point: after cleanup the path is a bookmark, not a tree.
    expect(order).toEqual(["hook", "cleanup"]);
  });

  it("cleans up anyway when the hook throws", async () => {
    const { order } = await trace();
    resolvedRun();

    manager = new AgentManager();
    const { record } = await manager.spawnAndWait(mockPi, mockCtx, "X", "test", {
      description: "test",
      isolation: "workspace",
      onBeforeWorkspaceCleanup: async () => {
        order.push("hook");
        throw new Error("gate blew up");
      },
    });

    // A hook that fails must not leak a workspace, and must not fail the agent.
    expect(order).toEqual(["hook", "cleanup"]);
    expect(record.status).toBe("completed");
  });

  it("does not fire on the error path, which still cleans up", async () => {
    const { order } = await trace();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    // A run that never got a session fails the spawn (`record.startupFailure`),
    // so the record is reached through onComplete rather than through a return
    // value. What this test is about is unchanged: the hook does not fire, and
    // the workspace is still cleaned up.
    let errorRecord: AgentRecord | undefined;
    manager = new AgentManager((r) => {
      if (r.status === "error") errorRecord = r;
    });
    await expect(
      manager.spawnAndWait(mockPi, mockCtx, "X", "test", {
        description: "test",
        isolation: "workspace",
        onBeforeWorkspaceCleanup: async () => {
          order.push("hook");
        },
      }),
    ).rejects.toThrow("boom");
    expect(order).toEqual(["cleanup"]);
    expect(errorRecord?.status).toBe("error");
    expect(errorRecord?.startupFailure).toBe("boom");
  });

  it("does not fire for a stop that lands while the workspace is still being created", async () => {
    // That path discards a workspace the child never wrote in, so there is
    // nothing to inspect and nothing may delay the discard.
    const { createWorkspace } = await import("../src/workspace.js");
    const { order } = await trace();
    let releaseCopy!: () => void;
    vi.mocked(createWorkspace).mockImplementationOnce(
      () => new Promise(resolve => { releaseCopy = () => resolve(ws); }),
    );
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "stopped", {
      description: "stopped",
      isBackground: true,
      isolation: "workspace",
      onBeforeWorkspaceCleanup: async () => {
        order.push("hook");
      },
    });
    expect(manager.abort(id)).toBe(true);
    releaseCopy();
    await manager.awaitStartup(id);

    expect(order).toEqual(["cleanup"]);
  });

  it("does not fire for an agent that has no workspace", async () => {
    const { order } = await trace();
    resolvedRun();

    manager = new AgentManager();
    await manager.spawnAndWait(mockPi, mockCtx, "X", "test", {
      description: "test",
      onBeforeWorkspaceCleanup: async () => {
        order.push("hook");
      },
    });

    expect(order).toEqual([]);
  });
});

// The project switch has to bite below the tool boundary: cross-extension RPC
// forwards its options straight to spawn(), so a schema that omits the
// isolation parameter can't stop a caller that never saw the schema (#184).
describe("AgentManager — workspaceIsolation: false refuses workspaces", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
    vi.mocked(isWorkspaceIsolationEnabled).mockReturnValue(true);
  });

  it("creates no workspace for an RPC-shaped spawn when the project disabled it", async () => {
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockClear();
    vi.mocked(isWorkspaceIsolationEnabled).mockReturnValue(false);

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    });

    // Downgraded, not rejected — the user opted out, so the call still runs.
    expect(createWorkspace).not.toHaveBeenCalled();
    expect(manager.getRecord(id)!.workspace).toBeUndefined();
  });

  it("does not mask a genuine workspace failure while enabled", async () => {
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(undefined);
    vi.mocked(isWorkspaceIsolationEnabled).mockReturnValue(true);

    manager = new AgentManager();
    // The refusal above is silent, but a real failure still surfaces — through
    // awaitStartup rather than a throw out of spawn(), since the workspace copy
    // is an awaited jj call.
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    });
    await expect(manager.awaitStartup(id)).rejects.toThrow(/isolation: "workspace"/);
  });
});

describe("AgentManager — SpawnOptions.cwd passthrough (#96)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("passes cwd to runAgent as the working dir, parent cwd as configCwd", async () => {
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/", // absolute and always exists
    });
    await manager.getRecord(id)!.promise;

    expect(runAgent).toHaveBeenCalledWith(
      mockCtx, "general-purpose", "test",
      expect.objectContaining({ cwd: "/", configCwd: "/tmp" }),
    );
  });

  it("without cwd, configCwd stays unset — existing behavior untouched", async () => {
    // mockClear + lastCall: toHaveBeenCalledWith would scan the file's whole
    // accumulated call history, where earlier no-cwd spawns already match.
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
    });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBeUndefined();
    expect(opts.configCwd).toBeUndefined();
  });

  it("cwd: null (RPC 'unset') behaves exactly like omitting cwd", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: null as any,
    });
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBeUndefined();
    expect(opts.configCwd).toBeUndefined();
  });

  it("cwd + isolation: workspace — workspace created FROM cwd, session runs at the copy's workPath, cleanup targets cwd's repo", async () => {
    const { createWorkspace, cleanupWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(
      workspaceInfo({ path: "/ws/copy", workPath: "/ws/copy/packages/api" }) as never,
    );
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/",
      isolation: "workspace",
    });
    // The run only exists once the copy does — the agent is not running when
    // spawn() returns under workspace isolation.
    await manager.awaitStartup(id);
    await manager.getRecord(id)!.promise;

    expect(createWorkspace).toHaveBeenCalledWith(mockPi, "/", id);
    // The workspace wins for the working dir — at workPath, so subdirectory
    // scoping survives isolation. Config still anchored to the parent.
    expect(runAgent).toHaveBeenCalledWith(
      mockCtx, "general-purpose", "test",
      expect.objectContaining({ cwd: "/ws/copy/packages/api", configCwd: "/tmp", workspaceBase: "/" }),
    );
    expect(cleanupWorkspace).toHaveBeenCalledWith(mockPi, "/", expect.anything(), "test");
  });

  it("plain workspace (no cwd) keeps the historical root working dir even when workPath differs", async () => {
    // Parent session sitting in a repo subdirectory: workPath would point at
    // the copied subdir. Without SpawnOptions.cwd the agent must stay at the
    // copy's root — moving it would also move .pi config discovery.
    const { createWorkspace } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(
      workspaceInfo({ path: "/ws/copy", workPath: "/ws/copy/sub/dir" }) as never,
    );
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await manager.getRecord(id)!.promise;

    const opts = vi.mocked(runAgent).mock.lastCall![3];
    expect(opts.cwd).toBe("/ws/copy");
    expect(opts.configCwd).toBeUndefined();
    // The copy came from the parent session's cwd — that is what the prompt
    // must name as off-limits (#187).
    expect(opts.workspaceBase).toBe("/tmp");
  });

  it("no workspace — no workspaceBase, so no isolation block in the prompt", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(id)!.promise;

    expect(vi.mocked(runAgent).mock.lastCall![3].workspaceBase).toBeUndefined();
  });

  it("passes `workflow` to the runner exactly when the spawn carries a workflowId", async () => {
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    const owned = manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      workflowId: "wf_abc123",
    });
    await manager.getRecord(owned)!.promise;
    expect(vi.mocked(runAgent).mock.lastCall![3].workflow).toBe(true);

    const plain = manager.spawn(mockPi, mockCtx, "general-purpose", "test", { description: "test" });
    await manager.getRecord(plain)!.promise;
    expect(vi.mocked(runAgent).mock.lastCall![3].workflow).toBe(false);
  });

  it("relative cwd throws immediately; no orphan record", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "relative/path",
    })).toThrow(/absolute path/);
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("nonexistent cwd throws immediately; no orphan record", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: "/nonexistent-pi-subagents-test-dir",
    })).toThrow(/does not exist/);
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("cwd pointing at a regular file throws a curated 'not a directory' error", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: fileURLToPath(import.meta.url), // this test file: absolute, exists, not a directory
    })).toThrow(/not a directory/);
    expect(manager.listAgents()).toEqual([]);
    expect(runAgent).not.toHaveBeenCalled();
  });

  it("non-string cwd (RPC junk) throws the curated error, not a TypeError from path internals", () => {
    vi.mocked(runAgent).mockClear();
    manager = new AgentManager();
    expect(() => manager.spawn(mockPi, mockCtx, "general-purpose", "test", {
      description: "test",
      cwd: 123 as any,
    })).toThrow(/must be an absolute path/);
    expect(manager.listAgents()).toEqual([]);
  });
});

describe("AgentManager — abort() state machine", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("returns false for an unknown id (no record, no side-effects)", () => {
    manager = new AgentManager();
    expect(manager.abort("does-not-exist")).toBe(false);
  });

  it("removes a queued agent from the queue and marks it stopped", () => {
    // Concurrency=1: the second background spawn queues behind the first
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    manager.spawn(mockPi, mockCtx, "X", "blocker", { description: "block", isBackground: true });
    const queuedId = manager.spawn(mockPi, mockCtx, "Y", "queued", {
      description: "q",
      isBackground: true,
    });
    const queuedRecord = manager.getRecord(queuedId)!;
    expect(queuedRecord.status).toBe("queued");

    expect(manager.abort(queuedId)).toBe(true);
    expect(queuedRecord.status).toBe("stopped");
    expect(queuedRecord.completedAt).toBeGreaterThan(0);
    // Aborting again is a no-op — status is no longer "queued" or "running"
    expect(manager.abort(queuedId)).toBe(false);
  });

  it("aborts a running agent by firing its AbortController and setting status='stopped'", () => {
    manager = new AgentManager();
    let receivedSignal: AbortSignal | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      receivedSignal = (opts as { signal?: AbortSignal })?.signal;
      return new Promise(() => {});
    });

    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "r",
      isBackground: true,
    });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");
    expect(receivedSignal?.aborted).toBe(false);

    expect(manager.abort(id)).toBe(true);
    expect(record.status).toBe("stopped");
    expect(record.completedAt).toBeGreaterThan(0);
    expect(receivedSignal?.aborted).toBe(true);
  });

  it("returns false (and does not change status) for an already-completed agent", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
      isBackground: false,
    });
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.status).toBe("completed");

    expect(manager.abort(id)).toBe(false);
    expect(manager.getRecord(id)?.status).toBe("completed");
  });

  it("a user abort survives the agent settling — stays 'stopped', never 'completed'", async () => {
    // Guards the `if (record.status !== "stopped")` check in the completion
    // handler: after a user abort, runAgent's promise still settles (here with
    // aborted:false, as a non-cooperative mock would), and must NOT flip the
    // user-stopped status back to "completed" — otherwise the parent agent
    // would read the partial output as a finished result.
    manager = new AgentManager();
    let resolveRun!: (v: unknown) => void;
    vi.mocked(runAgent).mockImplementation(() => new Promise((res) => { resolveRun = res as (v: unknown) => void; }));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r", isBackground: true });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");

    expect(manager.abort(id)).toBe(true);
    expect(record.status).toBe("stopped");

    // The agent loop ends and the promise settles "normally".
    resolveRun({ responseText: "partial output", session: mockSession(), aborted: false, steered: false });
    await record.promise;

    expect(record.status).toBe("stopped");        // not overwritten to "completed"
    expect(record.result).toBe("partial output"); // partial result still captured
  });

  it("does not attach a stopped run's failure to the record", async () => {
    // Inside Rex the stop can land while the run is still resolving its runner,
    // and the run then rejects with the failure that stop caused — Rex's "no
    // pane" text. `record.error` is surfaced by `get_subagent_result`
    // (`structuredContent` included), so writing it here would show Rex-blame
    // prose beside `status: "stopped"` for a stop the user chose. Same guard as
    // the `startupFailure` write, for the same reason.
    manager = new AgentManager();
    let failRun!: (error: Error) => void;
    vi.mocked(runAgent).mockImplementation(
      () => new Promise((_resolve, reject) => {
        failRun = reject as (error: Error) => void;
      }),
    );

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r", isBackground: true });
    const record = manager.getRecord(id)!;
    expect(manager.abort(id)).toBe(true);

    failRun(new Error("`rex whoami` did not answer, so there is no Rex pane for this run"));
    await record.promise;

    expect(record.status).toBe("stopped");
    expect(record.error).toBeUndefined();
  });
});

// Regression for #44: ESC during a foreground Agent call must propagate to
// the child. Pi delivers parent abort via AbortSignal; the manager wires the
// signal's "abort" event to this.abort(id).
describe("AgentManager — steer()", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("returns false for an unknown id", () => {
    manager = new AgentManager();
    expect(manager.steer("nope", "hi")).toBe(false);
  });

  it("delivers to a live session via session.steer()", () => {
    manager = new AgentManager();
    const steer = vi.fn(() => Promise.resolve());
    let captured: ((s: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx, _type, _prompt, opts) => {
      captured = (opts as any)?.onSessionCreated;
      return new Promise(() => {});
    });
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r", isBackground: true });
    // Simulate the session becoming ready.
    captured?.({ steer, dispose: vi.fn() });

    expect(manager.steer(id, "go left")).toBe(true);
    expect(steer).toHaveBeenCalledWith("go left");
  });

  it("queues onto pendingSteers when the session isn't ready yet", () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "r", isBackground: true });
    const record = manager.getRecord(id)!;
    record.session = undefined; // not ready

    expect(manager.steer(id, "first")).toBe(true);
    expect(manager.steer(id, "second")).toBe(true);
    expect(record.pendingSteers).toEqual(["first", "second"]);
  });

  it("refuses to steer an agent that is no longer running", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: false });
    await manager.getRecord(id)?.promise;
    expect(manager.getRecord(id)?.status).toBe("completed");
    expect(manager.steer(id, "too late")).toBe(false);
  });
});

describe("AgentManager — parent abort signal forwarding (#44)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("aborts the child when the parent signal aborts", () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const parent = new AbortController();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
      isBackground: false,
      signal: parent.signal,
    });
    const record = manager.getRecord(id)!;
    expect(record.status).toBe("running");

    parent.abort();
    expect(record.status).toBe("stopped");
    expect(record.completedAt).toBeGreaterThan(0);
  });
});

describe("AgentManager — listAgents() ordering", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("returns records sorted by startedAt descending (most recent first)", () => {
    manager = new AgentManager();
    resolvedRun();

    const a = manager.spawn(mockPi, mockCtx, "X", "1", { description: "a" });
    const b = manager.spawn(mockPi, mockCtx, "X", "2", { description: "b" });
    const c = manager.spawn(mockPi, mockCtx, "X", "3", { description: "c" });

    // Force deterministic startedAt — Date.now() can collide on fast runs
    manager.getRecord(a)!.startedAt = 100;
    manager.getRecord(b)!.startedAt = 200;
    manager.getRecord(c)!.startedAt = 300;

    expect(manager.listAgents().map((r) => r.id)).toEqual([c, b, a]);
  });
});

describe("AgentManager — abortAll", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("stops both queued and running agents and returns the total count", () => {
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    const running = manager.spawn(mockPi, mockCtx, "X", "r", {
      description: "r",
      isBackground: true,
    });
    const queued = manager.spawn(mockPi, mockCtx, "Y", "q", {
      description: "q",
      isBackground: true,
    });
    expect(manager.getRecord(running)?.status).toBe("running");
    expect(manager.getRecord(queued)?.status).toBe("queued");

    expect(manager.abortAll()).toBe(2);
    expect(manager.getRecord(running)?.status).toBe("stopped");
    expect(manager.getRecord(queued)?.status).toBe("stopped");
    expect(manager.hasRunning()).toBe(false);
  });

  it("returns 0 when there are no running or queued agents", () => {
    manager = new AgentManager();
    expect(manager.abortAll()).toBe(0);
  });
});

describe("AgentManager — hasRunning", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("is true while a background agent is running, false after it completes", async () => {
    manager = new AgentManager();
    resolvedRun();

    expect(manager.hasRunning()).toBe(false);
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
      isBackground: true,
    });
    expect(manager.hasRunning()).toBe(true);

    await manager.getRecord(id)?.promise;
    expect(manager.hasRunning()).toBe(false);
  });

  it("is true when an agent is queued behind the concurrency limit", () => {
    manager = new AgentManager(undefined, 1);
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));

    manager.spawn(mockPi, mockCtx, "X", "r", { description: "r", isBackground: true });
    manager.spawn(mockPi, mockCtx, "Y", "q", { description: "q", isBackground: true });
    expect(manager.hasRunning()).toBe(true);
  });
});

describe("AgentManager — runAgent rejection leaves the record visible with error status", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  it("sets status='error', captures the error message, and stamps completedAt", async () => {
    manager = new AgentManager();
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "x",
      isBackground: false,
    });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.error).toBe("boom");
    expect(record.completedAt).toBeGreaterThan(0);
  });
});

// #144 — a run that RESOLVES with a failed final turn (pi never rejects on
// retry exhaustion) must map to status "error", not "completed".
describe("AgentManager — resolved runs with a failed final turn map to error (#144)", () => {
  let manager: AgentManager;
  afterEach(() => manager?.dispose());

  const failedRun = (failure: string, responseText = "") =>
    vi.mocked(runAgent).mockResolvedValue({
      responseText,
      session: mockSession(),
      aborted: false,
      steered: false,
      failure,
    } as any);

  it("sets status='error' and captures the provider message", async () => {
    manager = new AgentManager();
    failedRun("retries exhausted: 529 overloaded");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.error).toBe("retries exhausted: 529 overloaded");
    expect(record.completedAt).toBeGreaterThan(0);
  });

  it("keeps earlier-turn text available as result context, but never as a clean completion", async () => {
    manager = new AgentManager();
    failedRun("provider died", "partial progress from an earlier turn");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;

    expect(record.status).toBe("error");
    expect(record.result).toBe("partial progress from an earlier turn");
  });

  it("onComplete sees the error status (routes to subagents:failed in the host)", async () => {
    let completed: AgentRecord | undefined;
    manager = new AgentManager((r) => { completed = r; });
    failedRun("boom");

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    await manager.getRecord(id)!.promise;

    expect(completed?.status).toBe("error");
  });

  it("an external stop still wins over a late failure resolution", async () => {
    manager = new AgentManager();
    let resolveRun: ((v: unknown) => void) | undefined;
    const session = mockSession();
    vi.mocked(runAgent).mockImplementation(() => new Promise((r) => { resolveRun = r; }));

    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    const record = manager.getRecord(id)!;
    record.status = "stopped"; // external abort() path
    resolveRun!({ responseText: "", session, aborted: false, steered: false, failure: "late error" });
    await record.promise;

    expect(record.status).toBe("stopped");
    expect(record.error).toBeUndefined();
  });

  it("resume(): a failed final turn on the resumed prompt maps to error too", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;
    expect(record.status).toBe("completed");

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    // resumeAgent bounds its fallback to this invocation, so a failed empty
    // resume yields text "" — never the prior turn's answer (#144 root-fix).
    vi.mocked(resumeMock).mockResolvedValue({
      text: "",
      failure: "retries exhausted on resume",
    });

    await manager.resume(id, "more");

    expect(record.status).toBe("error");
    expect(record.error).toBe("retries exhausted on resume");
    expect(record.result).toBe(""); // no stale prior answer
  });

  it("resume(): partial text produced before the failure is kept as result", async () => {
    manager = new AgentManager();
    resolvedRun();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "x", isBackground: true });
    const record = manager.getRecord(id)!;
    await record.promise;

    const { resumeAgent: resumeMock } = await import("../src/agent-runner.js");
    vi.mocked(resumeMock).mockResolvedValue({
      text: "new partial progress",
      failure: "provider died mid-turn",
    });

    await manager.resume(id, "more");

    expect(record.status).toBe("error");
    expect(record.result).toBe("new partial progress"); // salvageable, this-run text
  });
});

// The pool counter is decremented when a background agent settles, but ONLY for
// records that took a slot in the first place. Nested children bypass the pool
// (occupiesPoolSlot), so decrementing on their behalf drives runningBackground
// negative and permanently lifts maxConcurrent. Only the START side of that rule
// had coverage.
describe("AgentManager — pool slot accounting on settle", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  /** A run that only settles when its returned resolver is called. */
  function controllableRuns() {
    const resolvers = new Map<string, (v: any) => void>();
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
      new Promise<any>(resolve => {
        resolvers.set(prompt as string, () => resolve({
          responseText: "done",
          session: mockSession(),
          aborted: false,
          steered: false,
        }));
      }),
    );
    return resolvers;
  }

  it("a nested child settling does not free a pool slot it never held", async () => {
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent", isBackground: true,
    });
    manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child", isBackground: true, depth: 2, parentAgentId: parentId,
    });
    const siblingId = manager.spawn(mockPi, mockCtx, "general-purpose", "sibling", {
      description: "sibling", isBackground: true,
    });
    expect(manager.getRecord(siblingId)?.status).toBe("queued");

    resolvers.get("child")!(undefined);
    await manager.getRecord(manager.listAgents().find(a => a.description === "child")!.id)?.promise;

    // The parent still holds the only slot, so the sibling must stay queued.
    expect(manager.getRecord(siblingId)?.status).toBe("queued");
  });

  it("a nested child failing does not free a pool slot either", async () => {
    const rejectors = new Map<string, (e: any) => void>();
    // Nothing resolves here — only the child is settled, by rejection.
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
      new Promise<any>((_resolve, reject) => {
        rejectors.set(prompt as string, reject);
      }),
    );
    manager = new AgentManager(undefined, 1);

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent", isBackground: true,
    });
    const childId = manager.spawn(mockPi, mockCtx, "scout", "child", {
      description: "child", isBackground: true, depth: 2, parentAgentId: parentId,
    });
    const siblingId = manager.spawn(mockPi, mockCtx, "general-purpose", "sibling", {
      description: "sibling", isBackground: true,
    });

    rejectors.get("child")!(new Error("child blew up"));
    await manager.getRecord(childId)?.promise;

    expect(manager.getRecord(childId)?.status).toBe("error");
    expect(manager.getRecord(siblingId)?.status).toBe("queued");
  });

  it("a top-level agent settling DOES free its slot", async () => {
    // The other half of the rule — guards against over-correcting the fix into
    // "never decrement", which would wedge the queue permanently.
    const resolvers = controllableRuns();
    manager = new AgentManager(undefined, 1);

    const parentId = manager.spawn(mockPi, mockCtx, "general-purpose", "parent", {
      description: "parent", isBackground: true,
    });
    const siblingId = manager.spawn(mockPi, mockCtx, "general-purpose", "sibling", {
      description: "sibling", isBackground: true,
    });
    expect(manager.getRecord(siblingId)?.status).toBe("queued");

    resolvers.get("parent")!(undefined);
    await manager.getRecord(parentId)?.promise;

    expect(manager.getRecord(siblingId)?.status).toBe("running");
  });
});

describe("AgentManager — drainQueue failure handling", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  it("a spawn that throws at drain time errors that record and keeps draining", async () => {
    // Strict workspace isolation is the documented drain-time failure: the check
    // runs in startAgent, which drainQueue calls minutes after spawn() returned.
    // If the throw escaped drainQueue, every agent still queued behind it would
    // be stranded forever — a hang, not an error.
    const { createWorkspace } = await import("../src/workspace.js");
    const completed: AgentRecord[] = [];
    manager = new AgentManager(r => { completed.push(r); }, 1);

    let blocker: ((v: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
      new Promise<any>(resolve => {
        if (prompt === "first") blocker = () => resolve({
          responseText: "ok", session: mockSession(), aborted: false, steered: false,
        });
      }),
    );
    vi.mocked(createWorkspace).mockResolvedValueOnce(undefined); // "not a jj workspace"

    const firstId = manager.spawn(mockPi, mockCtx, "X", "first", { description: "first", isBackground: true });
    const boomId = manager.spawn(mockPi, mockCtx, "X", "boom", {
      description: "boom", isBackground: true, isolation: "workspace",
    });
    const lastId = manager.spawn(mockPi, mockCtx, "X", "last", { description: "last", isBackground: true });
    expect(manager.getRecord(boomId)?.status).toBe("queued");

    blocker!(undefined);
    await manager.getRecord(firstId)?.promise;

    const boom = manager.getRecord(boomId)!;
    expect(boom.status).toBe("error");
    expect(boom.error).toContain('isolation: "workspace"');
    expect(boom.completedAt).toBeGreaterThan(0);
    expect(completed.map(r => r.id)).toContain(boomId);
    // ...and the drain continued past the failure rather than stopping there.
    expect(manager.getRecord(lastId)?.status).toBe("running");
  });

  it("a cwd deleted between enqueue and drain is caught by the re-validation", async () => {
    // spawn() validated this cwd when it was still there. startAgent checks
    // again precisely because a queued agent can start minutes later (TOCTOU) —
    // that second check has never run in a test.
    manager = new AgentManager(undefined, 1);

    let blocker: ((v: any) => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
      new Promise<any>(resolve => {
        if (prompt === "first") blocker = () => resolve({
          responseText: "ok", session: mockSession(), aborted: false, steered: false,
        });
      }),
    );

    const firstId = manager.spawn(mockPi, mockCtx, "X", "first", { description: "first", isBackground: true });
    const goneDir = mkdtempSync(join(tmpdir(), "pi-mgr-gone-"));
    const goneId = manager.spawn(mockPi, mockCtx, "X", "gone", {
      description: "gone", isBackground: true, cwd: goneDir,
    });
    expect(manager.getRecord(goneId)?.status).toBe("queued");

    rmSync(goneDir, { recursive: true, force: true }); // vanishes while queued

    blocker!(undefined);
    await manager.getRecord(firstId)?.promise;

    const gone = manager.getRecord(goneId)!;
    expect(gone.status).toBe("error");
    expect(gone.error).toContain(goneDir); // the curated message, not a raw ENOENT
  });

  it("raising maxConcurrent releases queued agents immediately", async () => {
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager = new AgentManager(undefined, 1);

    manager.spawn(mockPi, mockCtx, "X", "a", { description: "a", isBackground: true });
    const bId = manager.spawn(mockPi, mockCtx, "X", "b", { description: "b", isBackground: true });
    expect(manager.getRecord(bId)?.status).toBe("queued");

    manager.setMaxConcurrent(2);
    expect(manager.getRecord(bId)?.status).toBe("running");
  });

  it("setMaxConcurrent clamps to at least 1", () => {
    manager = new AgentManager(undefined, 4);
    manager.setMaxConcurrent(0);
    expect(manager.getMaxConcurrent()).toBe(1);
  });
});

describe("AgentManager — pendingSteers flush", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  it("delivers steers queued before the session existed, in order, then clears them", async () => {
    // A steer sent in the window between spawn and session creation is parked on
    // the record. If the flush breaks, the user's course correction is silently
    // dropped — steer_subagent already told them it was queued.
    const steer = vi.fn().mockResolvedValue(undefined);
    let release: (() => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, _prompt: any, opts: any) =>
      new Promise<any>(resolve => {
        release = () => {
          opts.onSessionCreated?.({ steer, dispose: vi.fn() });
          resolve({ responseText: "ok", session: mockSession(), aborted: false, steered: false });
        };
      }),
    );

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "p", isBackground: true });
    const record = manager.getRecord(id)!;

    manager.steer(id, "first correction");
    manager.steer(id, "second correction");
    expect(record.pendingSteers).toEqual(["first correction", "second correction"]);

    release!();
    await record.promise;

    expect(steer.mock.calls.map(c => c[0])).toEqual(["first correction", "second correction"]);
    // Cleared, or every later session creation would re-deliver the same steers.
    expect(record.pendingSteers).toBeUndefined();
  });

  it("a steer that rejects does not fail the run", async () => {
    const steer = vi.fn().mockRejectedValue(new Error("session closed"));
    let release: (() => void) | undefined;
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, _prompt: any, opts: any) =>
      new Promise<any>(resolve => {
        release = () => {
          opts.onSessionCreated?.({ steer, dispose: vi.fn() });
          resolve({ responseText: "ok", session: mockSession(), aborted: false, steered: false });
        };
      }),
    );

    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "p", isBackground: true });
    const record = manager.getRecord(id)!;
    manager.steer(id, "hello");

    release!();
    await expect(record.promise).resolves.toBe("ok");
    expect(record.status).toBe("completed");
  });
});

// waitForAll() had zero coverage despite backing the Symbol.for registry entry
// and the print-mode host's shutdown hold. Its loop exists BECAUSE drainQueue
// respects maxConcurrent: a single Promise.allSettled pass would return while
// queued agents had not even started. That reads like a redundant loop, which
// is exactly why it needs a test — collapsing it resolves early and silently.
describe("AgentManager — waitForAll", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  it("waits for agents that were still QUEUED when it was called", async () => {
    const resolvers = new Map<string, () => void>();
    vi.mocked(runAgent).mockImplementation((_ctx: any, _type: any, prompt: any) =>
      new Promise<any>(resolve => {
        resolvers.set(prompt as string, () => resolve({
          responseText: "done", session: mockSession(), aborted: false, steered: false,
        }));
      }),
    );

    manager = new AgentManager(undefined, 1);
    const ids = ["a", "b", "c"].map(p =>
      manager.spawn(mockPi, mockCtx, "X", p, { description: p, isBackground: true }),
    );
    // Only the first can be running; the other two are behind the pool.
    expect(manager.getRecord(ids[1])?.status).toBe("queued");

    let settled = false;
    const all = manager.waitForAll().then(() => { settled = true; });

    // Release ONLY the running one. A queued record has no `.promise` yet — it
    // is created when the queue starts it — so a single `Promise.allSettled`
    // pass sees just this one agent and would resolve here, with two agents
    // still unstarted. The retry loop is what makes that not happen, and
    // asserting after releasing everything would hide the difference entirely.
    await new Promise(r => setImmediate(r));
    resolvers.get("a")!();
    await new Promise(r => setImmediate(r));
    await new Promise(r => setImmediate(r));
    expect(settled, "waitForAll resolved while agents were still queued").toBe(false);

    for (const p of ["b", "c"]) {
      resolvers.get(p)!();
      await new Promise(r => setImmediate(r));
      await new Promise(r => setImmediate(r));
    }
    await all;

    expect(settled).toBe(true);
    for (const id of ids) {
      expect(manager.getRecord(id)?.status, id).toBe("completed");
    }
  });

  it("resolves immediately when nothing is pending", async () => {
    manager = new AgentManager();
    await expect(manager.waitForAll()).resolves.toBeUndefined();
  });

  it("waits for an agent whose workspace is still being created", async () => {
    // The startup gap: the record is "running" but has no `.promise` yet,
    // because the workspace copy is an awaited jj call. Waiting only on
    // `.promise` would let a `/wait` return before the agent had run at all.
    const { createWorkspace } = await import("../src/workspace.js");
    let releaseCopy!: () => void;
    vi.mocked(createWorkspace).mockImplementationOnce(
      () => new Promise(resolve => {
        releaseCopy = () => resolve(workspaceInfo() as never);
      }),
    );
    vi.mocked(runAgent).mockClear();
    resolvedRun();

    manager = new AgentManager();
    manager.spawn(mockPi, mockCtx, "X", "copying", {
      description: "copying", isBackground: true, isolation: "workspace",
    });

    let settled = false;
    const all = manager.waitForAll().then(() => { settled = true; });
    await new Promise(r => setImmediate(r));
    expect(settled, "waitForAll resolved while the workspace was still being created").toBe(false);
    expect(runAgent).not.toHaveBeenCalled();

    releaseCopy();
    await all;
    expect(runAgent).toHaveBeenCalledTimes(1);
  });

  it("does not reject when an agent fails", async () => {
    // allSettled, not all — one failing agent must not leave the caller hanging
    // on a rejection it never asked for.
    vi.mocked(runAgent).mockRejectedValue(new Error("boom"));
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", { description: "p", isBackground: true });

    await expect(manager.waitForAll()).resolves.toBeUndefined();
    expect(manager.getRecord(id)?.status).toBe("error");
  });
});

describe("AgentManager — dispose prunes workspaces", () => {
  it("prunes only the workspaces it created, in every repo it touched", async () => {
    // Pruning needs pi (the jj calls are async), so it is handed in at dispose.
    // A manager disposed without one just skips it.
    const { createWorkspace, pruneWorkspaces } = await import("../src/workspace.js");
    vi.mocked(createWorkspace)
      .mockResolvedValueOnce(workspaceInfo({ name: "pi-agent-p-0123abcd", bookmark: "pi-agent-p" }) as never)
      .mockResolvedValueOnce(workspaceInfo({ name: "pi-agent-q-01234567", bookmark: "pi-agent-q" }) as never);
    vi.mocked(pruneWorkspaces).mockClear().mockResolvedValue(undefined);
    resolvedRun();

    const manager = new AgentManager();
    // One workspace from a caller-supplied cwd, one from the parent's.
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "p", cwd: "/", isolation: "workspace",
    });
    const parentId = manager.spawn(mockPi, mockCtx, "X", "q", {
      description: "q", isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await manager.awaitStartup(parentId);
    await manager.getRecord(id)!.promise;
    await manager.getRecord(parentId)!.promise;

    manager.dispose();
    expect(pruneWorkspaces).not.toHaveBeenCalled();

    manager.dispose(mockPi);
    // Each teardown collected its own workspace — forgot the registration and
    // deleted the directory — so the name is dropped rather than handed over:
    // pruning a collected workspace would be nothing to do, and keeping the name
    // would grow the set for the life of the session.
    const prunedIn = (repo: string) =>
      [...(vi.mocked(pruneWorkspaces).mock.calls.find(c => c[1] === repo)?.[2] ?? [])].sort();
    expect(prunedIn("/")).toEqual([]);
    // Both repos are still visited: the map keeps its repo keys, so a workspace
    // left behind in either one is still reached. The names are the ones THIS
    // manager created — never a pattern match, which could forget a concurrent
    // session's workspace and its work.
    expect(vi.mocked(pruneWorkspaces).mock.calls.map(c => c[1]).sort()).toEqual(["/", "/tmp", process.cwd()].sort());
    expect(prunedIn("/tmp")).toEqual([]);
    expect(prunedIn(process.cwd())).toEqual([]);
  });

  it("tracks two workspaces in the same repo as separately-named entries", async () => {
    // Two isolated agents in one repo at once: distinct workspace names, both
    // remembered, and neither teardown forgets the other's registration. Both
    // copies are still being made when the session ends, so neither teardown has
    // run and both registrations are the prune's to drop.
    const { createWorkspace, pruneWorkspaces } = await import("../src/workspace.js");
    const releases: Array<() => void> = [];
    const pendingCopy = (info: WorkspaceInfo) => () =>
      new Promise<WorkspaceInfo>(resolve => { releases.push(() => resolve(info)); });
    vi.mocked(createWorkspace)
      .mockImplementationOnce(pendingCopy(workspaceInfo({ name: "pi-agent-a-11111111", bookmark: "pi-agent-a" })))
      .mockImplementationOnce(pendingCopy(workspaceInfo({ name: "pi-agent-b-22222222", bookmark: "pi-agent-b" })));
    vi.mocked(pruneWorkspaces).mockClear().mockResolvedValue(undefined);
    resolvedRun();

    const manager = new AgentManager();
    const first = manager.spawn(mockPi, mockCtx, "X", "a", { description: "a", isolation: "workspace" });
    const second = manager.spawn(mockPi, mockCtx, "X", "b", { description: "b", isolation: "workspace" });
    await vi.waitFor(() => expect(releases).toHaveLength(2));

    // Stopped while both copies are in flight: neither run launches, so no
    // teardown runs and neither name is dropped — the child never launched, so
    // there is no work a retained name could be protecting.
    expect(manager.abort(first)).toBe(true);
    expect(manager.abort(second)).toBe(true);
    for (const release of releases) release();
    await manager.awaitStartup(first);
    await manager.awaitStartup(second);

    manager.dispose(mockPi);
    const pruned = vi.mocked(pruneWorkspaces).mock.calls.find(c => c[1] === "/tmp")?.[2] ?? [];
    expect([...pruned].sort()).toEqual(["pi-agent-a-11111111", "pi-agent-b-22222222"]);
  });

  it("never hands a still-running agent's workspace to the prune", async () => {
    // dispose aborts the run a few lines after it prunes, so at prune time the
    // workspace is the only copy of everything that agent has written and its
    // teardown has not run yet. `pruneWorkspaces` forgets AND deletes whatever
    // it is handed — quitting pi mid-run would otherwise destroy live work.
    const { createWorkspace, pruneWorkspaces } = await import("../src/workspace.js");
    vi.mocked(createWorkspace)
      .mockResolvedValueOnce(workspaceInfo({ name: "pi-agent-settled-11111111" }) as never)
      .mockResolvedValueOnce(workspaceInfo({ name: "pi-agent-live-22222222" }) as never);
    vi.mocked(pruneWorkspaces).mockClear().mockResolvedValue(undefined);
    resolvedRun();

    const manager = new AgentManager();
    const settledId = manager.spawn(mockPi, mockCtx, "X", "settled", {
      description: "settled", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(settledId);
    await vi.waitFor(() => expect(manager.getRecord(settledId)!.status).toBe("completed"));

    // The second run never settles: it is still going when the session ends.
    vi.mocked(runAgent).mockImplementationOnce(() => new Promise(() => {}));
    const liveId = manager.spawn(mockPi, mockCtx, "X", "live", {
      description: "live", isBackground: true, isolation: "workspace",
    });
    await manager.awaitStartup(liveId);
    expect(manager.getRecord(liveId)!.status).toBe("running");

    const liveName = manager.getRecord(liveId)!.workspace!.name;

    await manager.dispose(mockPi);

    // The live workspace is the one this guards: its own teardown has not run, so
    // handing its name over would forget the registration and delete the only
    // copy of everything the agent has written. The settled one was collected by
    // its own teardown, so it is not the prune's business either.
    const pruned = vi.mocked(pruneWorkspaces).mock.calls.flatMap(c => [...c[2]]);
    expect(pruned).not.toContain(liveName);
    expect(pruned).toEqual([]);
  });

  it("does not prune a workspace whose teardown could not collect the work", async () => {
    // A bookmark-less `hasChanges: true` keeps the registration and the
    // directory: it is the only copy of the agent's work. Pruning it at dispose
    // would forget the registration and delete that copy.
    const { createWorkspace, cleanupWorkspace, pruneWorkspaces } = await import("../src/workspace.js");
    vi.mocked(createWorkspace).mockResolvedValueOnce(workspaceInfo() as never);
    vi.mocked(cleanupWorkspace).mockReturnValueOnce(
      { hasChanges: true, changeIds: ["abc"], path: "/ws/copy" } as never,
    );
    vi.mocked(pruneWorkspaces).mockClear().mockResolvedValue(undefined);
    resolvedRun();

    const manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "X", "p", {
      description: "p", isolation: "workspace",
    });
    await manager.awaitStartup(id);
    await vi.waitFor(() => expect(manager.getRecord(id)!.status).toBe("completed"));

    manager.dispose(mockPi);
    // Untracked when the teardown failed to collect it, so the shutdown cannot
    // forget the registration and delete the only copy of the work.
    const pruned = vi.mocked(pruneWorkspaces).mock.calls.find(c => c[1] === "/tmp");
    expect([...(pruned?.[2] ?? [])]).toEqual([]);
  });
});

describe("AgentManager — background resume", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose();
  });

  // Spawn a background agent and let it settle so it holds a session to resume.
  async function spawnSettled(mgr: AgentManager): Promise<string> {
    vi.mocked(runAgent).mockResolvedValue({
      responseText: "first",
      session: mockSession(),
      aborted: false,
      steered: false,
    });
    const id = mgr.spawn(mockPi, mockCtx, "general-purpose", "task", {
      description: "task",
      isBackground: true,
    });
    await mgr.getRecord(id)!.promise;
    return id;
  }

  it("returns immediately with a running record + promise, then settles and fires onComplete", async () => {
    const onComplete = vi.fn();
    manager = new AgentManager(onComplete);
    const id = await spawnSettled(manager);
    onComplete.mockClear(); // drop the spawn's own completion

    // Deferred resumeAgent so we can observe the mid-flight state.
    let finish!: (v: { text: string; failure?: string }) => void;
    vi.mocked(resumeAgent).mockImplementation(
      () => new Promise((resolve) => { finish = resolve; }),
    );

    const record = await manager.resume(id, "keep going", undefined, { isBackground: true });
    // Returned immediately: still running, with a tracked promise, no notify yet.
    expect(record?.status).toBe("running");
    expect(record?.promise).toBeDefined();
    expect(onComplete).not.toHaveBeenCalled();

    finish({ text: "second" });
    await record!.promise;

    expect(manager.getRecord(id)!.status).toBe("completed");
    expect(manager.getRecord(id)!.result).toBe("second");
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("a failed final turn on a background resume maps to error and still notifies", async () => {
    const onComplete = vi.fn();
    manager = new AgentManager(onComplete);
    const id = await spawnSettled(manager);
    onComplete.mockClear();

    vi.mocked(resumeAgent).mockResolvedValue({
      text: "partial",
      failure: "provider exploded",
    } as any);

    const record = await manager.resume(id, "again", undefined, { isBackground: true });
    await record!.promise;

    expect(manager.getRecord(id)!.status).toBe("error");
    expect(manager.getRecord(id)!.error).toBe("provider exploded");
    expect(manager.getRecord(id)!.result).toBe("partial"); // #144: keep this-run text
    expect(onComplete).toHaveBeenCalledTimes(1);
  });

  it("forwards activity/usage callbacks to the resumed run", async () => {
    manager = new AgentManager();
    const id = await spawnSettled(manager);

    const onToolActivity = vi.fn();
    const onAssistantUsage = vi.fn();
    vi.mocked(resumeAgent).mockImplementation(async (_session, _prompt, opts: any) => {
      opts.onToolActivity?.({ type: "end", toolName: "grep" });
      opts.onAssistantUsage?.({ input: 5, output: 3, cacheWrite: 0, cost: 0 });
      return { text: "ok" };
    });

    const record = await manager.resume(id, "go", undefined, {
      isBackground: true,
      onToolActivity,
      onAssistantUsage,
    });
    await record!.promise;

    expect(onToolActivity).toHaveBeenCalledWith({ type: "end", toolName: "grep" });
    expect(onAssistantUsage).toHaveBeenCalledWith({ input: 5, output: 3, cacheWrite: 0, cost: 0 });
    // Internal record bookkeeping still runs alongside the forwarded callbacks.
    expect(manager.getRecord(id)!.toolUses).toBe(1);
    expect(manager.getRecord(id)!.lifetimeUsage).toEqual({ input: 5, output: 3, cacheWrite: 0, cost: 0 });
  });

  it("queues a background resume when the concurrency pool is full", async () => {
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    const id = await spawnSettled(manager);

    // Occupy the single slot with a never-settling background spawn.
    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    const blockerId = manager.spawn(mockPi, mockCtx, "general-purpose", "blocker", {
      description: "blocker",
      isBackground: true,
    });
    expect(manager.getRecord(blockerId)!.status).toBe("running");

    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    vi.mocked(resumeAgent).mockClear(); // drop call history from earlier tests
    const record = await manager.resume(id, "later", undefined, { isBackground: true });

    expect(record?.status).toBe("queued");
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  it("foreground resume is unchanged: awaits inline and does not fire onComplete", async () => {
    const onComplete = vi.fn();
    manager = new AgentManager(onComplete);
    const id = await spawnSettled(manager);
    onComplete.mockClear();

    vi.mocked(resumeAgent).mockResolvedValue({ text: "inline result" } as any);
    const record = await manager.resume(id, "sync");

    expect(record?.status).toBe("completed");
    expect(record?.result).toBe("inline result");
    // Foreground resume returns its result inline and never notified (historical).
    expect(onComplete).not.toHaveBeenCalled();
  });

  // A detached resume returns while the record is still "running", so nothing
  // stops a second resume of the same agent. Starting one would replace
  // record.abortController — leaving the live run unreachable from /agents stop
  // and abortAll() — and then reject from session.prompt(), whose settle path
  // would report a failure and abort the children of a run still in progress.
  it("refuses to background-resume an agent whose run is still in flight", async () => {
    const onComplete = vi.fn();
    manager = new AgentManager(onComplete);
    const id = await spawnSettled(manager);
    onComplete.mockClear();

    vi.mocked(resumeAgent).mockClear();
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));

    const first = await manager.resume(id, "go", undefined, { isBackground: true });
    expect(first?.status).toBe("running");
    const liveController = manager.getRecord(id)!.abortController;

    const second = await manager.resume(id, "go again", undefined, { isBackground: true });

    expect(second).toBeUndefined();
    expect(resumeAgent).toHaveBeenCalledTimes(1);
    // The in-flight run is untouched: same controller, still running, no
    // spurious completion notification.
    expect(manager.getRecord(id)!.abortController).toBe(liveController);
    expect(manager.getRecord(id)!.status).toBe("running");
    expect(onComplete).not.toHaveBeenCalled();
    // Still stoppable — the point of keeping the original controller.
    expect(manager.abort(id)).toBe(true);
    expect(liveController!.signal.aborted).toBe(true);
  });

  it("refuses to background-resume an agent that is still queued", async () => {
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    const id = await spawnSettled(manager);

    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager.spawn(mockPi, mockCtx, "general-purpose", "blocker", {
      description: "blocker",
      isBackground: true,
    });

    vi.mocked(resumeAgent).mockClear();
    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    expect((await manager.resume(id, "later", undefined, { isBackground: true }))?.status).toBe("queued");

    expect(await manager.resume(id, "later again", undefined, { isBackground: true })).toBeUndefined();
    expect(resumeAgent).not.toHaveBeenCalled();
  });

  // onStarted is where the Agent tool hangs output-file streaming. It must fire
  // when the run actually begins — not when resume() returns — or a resume that
  // is stopped while queued leaves a live session subscription behind: abort()
  // drops a queued record without reaching settle(), which is what tears that
  // subscription down.
  it("fires onStarted when the run starts, not when a queued resume is registered", async () => {
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    const id = await spawnSettled(manager);

    // Occupy the only slot with a run we can release on demand.
    let releaseBlocker!: (v: any) => void;
    vi.mocked(runAgent).mockImplementation(() => new Promise((resolve) => { releaseBlocker = resolve; }));
    manager.spawn(mockPi, mockCtx, "general-purpose", "blocker", {
      description: "blocker",
      isBackground: true,
    });

    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    const onStarted = vi.fn();
    const record = await manager.resume(id, "later", undefined, { isBackground: true, onStarted });

    expect(record?.status).toBe("queued");
    expect(onStarted).not.toHaveBeenCalled();

    releaseBlocker({ responseText: "blocker done", session: mockSession(), aborted: false, steered: false });
    await manager.getRecord(record!.id)!.promise?.catch(() => {});
    await new Promise((r) => setTimeout(r, 0));

    expect(manager.getRecord(id)!.status).toBe("running");
    expect(onStarted).toHaveBeenCalledTimes(1);
  });

  it("never fires onStarted for a queued resume that is stopped before it drains", async () => {
    manager = new AgentManager(undefined, 1); // maxConcurrent = 1
    const id = await spawnSettled(manager);

    vi.mocked(runAgent).mockImplementation(() => new Promise(() => {}));
    manager.spawn(mockPi, mockCtx, "general-purpose", "blocker", {
      description: "blocker",
      isBackground: true,
    });

    vi.mocked(resumeAgent).mockImplementation(() => new Promise(() => {}));
    const onStarted = vi.fn();
    await manager.resume(id, "later", undefined, { isBackground: true, onStarted });

    expect(manager.abort(id)).toBe(true);
    expect(manager.getRecord(id)!.status).toBe("stopped");
    expect(onStarted).not.toHaveBeenCalled();
  });
});

// The last road to a silent in-process run on the resume side: a record whose
// remembered runner is gone. `startWith` remembers the runner every run was
// started with, so nothing a spawn does produces this state — a record
// rehydrated from a session file does, and so does any future path that adopts
// one. The manager used to answer `this.runner` for it without asking anybody;
// inside Rex that is the downgrade, so a miss asks the provider and lets its
// rejection fail the resume.
describe("AgentManager — a resume whose runner cannot be resolved", () => {
  let manager: AgentManager | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  /** What `index.ts`'s provider rejects with when Rex has no pane to give. */
  const noPane = () => new Error("`rex whoami` did not answer, so there is no Rex pane for this run");

  /**
   * A manager whose default runner is a stub, holding one settled record that
   * has a session to continue and no remembered runner.
   *
   * The memory is removed by hand because nothing else can remove it: it is a
   * WeakMap keyed by record and filled at start. Deleting the entry is what a
   * record rehydrated from disk looks like from here — the session exists, and
   * this process never chose a runner for it.
   */
  async function settledWithoutRunner(
    /** What the provider answers for the RESUME, after the spawn was started. */
    afterSpawn: () => Promise<ManagerRunner | undefined>,
    onComplete?: (record: AgentRecord) => void,
    onWarning?: (record: unknown, message: string) => void,
  ): Promise<{ inProcess: ManagerRunner; id: string }> {
    // The provider is asked once per spawn, so this answers the spawn with the
    // ordinary "no pane here" (in-process) — there has to be a real record with
    // a real session to resume — and hands every later ask to the test.
    let asked = 0;
    const provider = async () => (asked++ === 0 ? undefined : afterSpawn());
    // One handle, announced and reported: the manager trusts the settled
    // result's `session` over the announcement, and resume reads `record.session`.
    const session = mockSession();
    const inProcess: ManagerRunner = {
      start: vi.fn(async (_ctx, _type, _prompt, options) => {
        options.onSessionCreated?.(session);
        return { responseText: "first", session, aborted: false, steered: false } as any;
      }),
      resume: vi.fn(async () => ({ text: "in-process" }) as any),
    };
    manager = new AgentManager(
      onComplete === undefined ? undefined : (record) => onComplete(record),
      undefined,
      undefined,
      undefined,
      undefined,
      { runner: inProcess, runnerFor: provider, onWarning: onWarning ?? (() => {}) },
    );
    const id = manager.spawn(mockPi, mockCtx, "general-purpose", "task", {
      description: "task",
      isBackground: true,
    });
    await manager.getRecord(id)!.promise;
    const record = manager.getRecord(id)!;
    expect(record.session).toBeDefined();
    (manager as unknown as { recordRunners: WeakMap<AgentRecord, ManagerRunner> }).recordRunners.delete(record);
    return { inProcess, id };
  }

  it("fails a resume rather than moving it in-process when the runner cannot be resolved", async () => {
    const { inProcess, id } = await settledWithoutRunner(async () => {
      throw noPane();
    });
    // Foreground: the caller is holding a tool call, and a resume that cannot be
    // placed must fail it — not return a record whose error the caller has to
    // notice on its own.
    await expect(manager!.resume(id, "go on")).rejects.toThrow(/no Rex pane/);
    expect(inProcess.resume).not.toHaveBeenCalled();
  });

  it("lands a background resume as an error on the record, and announces it", async () => {
    const announced: AgentRecord[] = [];
    const { inProcess, id } = await settledWithoutRunner(
      async () => {
        throw noPane();
      },
      (record) => announced.push(record),
    );
    announced.length = 0; // drop the spawn's own completion

    // Detached: there is no caller to reject to, so the failure settles the
    // record and reaches the user as a notification — the same pair Task 8
    // gives a background spawn that cannot get its pane.
    //
    // `startResume` announces `running` BEFORE the run is kicked off, exactly as
    // the spawn path does (`startAgent`'s status write), so the record is briefly
    // "running" while the provider is still being asked and the failure has not
    // landed. That is deliberate and not a race to fix by blocking: a detached
    // resume returns immediately by contract, and holding the record still until
    // the ask answers would make the caller wait on a probe it never asked for.
    const record = await manager!.resume(id, "go on", undefined, { isBackground: true });
    await record!.promise;
    expect(record!.status).toBe("error");
    expect(record!.error).toMatch(/no Rex pane/);
    expect(announced).toContain(record);
    expect(inProcess.resume).not.toHaveBeenCalled();
  });

  it("still uses the default runner when the provider answers no pane here", async () => {
    // The escape hatch a resume must keep: `runInRexPanes: "off"` (and, outside
    // Rex, the ordinary case) is the provider answering `undefined`, which is
    // the same answer a spawn acts on — in-process, and nothing is said about it.
    const { inProcess, id } = await settledWithoutRunner(async () => undefined);
    const record = await manager!.resume(id, "go on");
    expect(inProcess.resume).toHaveBeenCalledTimes(1);
    expect(record?.status).toBe("completed");
  });

  it("keeps a shutdown from waiting on a provider that never answers", async () => {
    // A shutdown cannot ask anybody anything: `dispose` runs as the process ends,
    // and a record with no remembered runner never started a run through one in
    // this process, so there is nothing outside it for that record to stop. A
    // provider asked here would put a Rex probe — or, as here, a promise that
    // never settles — on the path that has to finish. This is deliberately the
    // opposite decision from the resume paths above, which fail loudly.
    const { id } = await settledWithoutRunner(() => new Promise(() => {}));

    await expect(manager!.dispose()).resolves.toBeUndefined();
    expect(id).toBeTruthy();
    manager = undefined; // already disposed
  });
});

// The other arm of `askRunnerProvider`: a provider that THROWS. Every provider
// this package installs is an `async` arrow, so its failure arrives as a
// rejection and the throw arm had no coverage at all. It matters because a throw
// that escaped `startAgent` would take the spawn path's record-deletion branch
// instead, and because the alternative answer — the default runner — is exactly
// the silent in-process downgrade the resume paths above remove.
describe("AgentManager — a provider that throws synchronously", () => {
  let manager: AgentManager | undefined;

  afterEach(async () => {
    await manager?.dispose();
    manager = undefined;
  });

  it("rejects the spawn with the provider's error and keeps the record as the report", async () => {
    const inProcess: ManagerRunner = {
      start: vi.fn(async () => ({ responseText: "in-process", session: mockSession(), aborted: false, steered: false })),
      resume: vi.fn(async () => ({ text: "in-process" })),
    };
    manager = new AgentManager(undefined, 10, undefined, undefined, undefined, {
      runner: inProcess,
      runnerFor: (() => {
        throw new Error("boom");
      }) as never,
      onWarning: () => {},
    });

    let spawned: string | undefined;
    await expect(
      manager.spawnAndWait(mockPi, mockCtx, "general-purpose", "task", { description: "task" }, (id) => {
        spawned = id;
      }),
    ).rejects.toThrow("boom");

    // The record survives as the report of that failure rather than being
    // deleted with the spawn, and it never reached the default runner.
    const record = manager.getRecord(spawned!)!;
    expect(record.status).toBe("error");
    expect(record.error).toBe("boom");
    expect(record.session).toBeUndefined();
    expect(inProcess.start).not.toHaveBeenCalled();
  });
});

// A `name` on the spawn adds a SECOND handle rather than replacing the
// type-derived one. That is the property the whole design rests on: if naming
// freed up `explore`, then `@explore fix it` would quietly start a second
// Explore alongside the running one instead of reaching it.
describe("AgentManager — names as additive aliases", () => {
  let manager: AgentManager;

  afterEach(() => manager?.dispose());

  const spawnNamed = (m: AgentManager, type: string, name?: string) =>
    m.spawn(mockPi, mockCtx, type, "go", {
      description: "go",
      ...(name !== undefined && { name }),
      isBackground: true,
    });

  it("assigns the type handle as well as the alias", () => {
    resolvedRun();
    manager = new AgentManager();
    const record = manager.getRecord(spawnNamed(manager, "Explore", "auth-audit"))!;

    expect(record.handle).toBe("explore");
    expect(record.alias).toBe("auth-audit");
  });

  it("reaches the same agent by either name", () => {
    resolvedRun();
    manager = new AgentManager();
    const id = spawnNamed(manager, "Explore", "auth-audit");

    expect(manager.resolveMention("auth-audit")).toMatchObject({ kind: "live", record: { id } });
    expect(manager.resolveMention("explore")).toMatchObject({ kind: "live", record: { id } });
  });

  it("slugs a name that isn't typeable rather than rejecting the spawn", () => {
    resolvedRun();
    manager = new AgentManager();
    const record = manager.getRecord(spawnNamed(manager, "Explore", "Auth Audit!"))!;

    expect(record.alias).toBe("auth-audit");
  });

  it("numbers an alias that collides with its own type handle", () => {
    // `name: "explore"` on an Explore would otherwise produce two identical
    // names on one record, and later a second agent could take one of them.
    resolvedRun();
    manager = new AgentManager();
    const record = manager.getRecord(spawnNamed(manager, "Explore", "explore"))!;

    expect(record.handle).toBe("explore");
    expect(record.alias).toBe("explore-2");
  });

  it("stops a later type handle from colliding with an existing alias", () => {
    resolvedRun();
    manager = new AgentManager();
    spawnNamed(manager, "Plan", "explore"); // alias squats the Explore name
    const second = manager.getRecord(spawnNamed(manager, "Explore"))!;

    expect(second.handle).toBe("explore-2");
  });

  it("refuses to alias an agent to the reserved main handle", () => {
    resolvedRun();
    manager = new AgentManager();
    const record = manager.getRecord(spawnNamed(manager, "Explore", "main"))!;

    expect(record.alias).toBe("main-2");
  });

  it("gives an unnamed agent no alias at all", () => {
    resolvedRun();
    manager = new AgentManager();
    const record = manager.getRecord(spawnNamed(manager, "Explore"))!;

    expect(record.alias).toBeUndefined();
    expect(record.handle).toBe("explore");
  });

  it("never names a nested child, however it was spawned", () => {
    // Nested agents are hidden from every top-level surface; a name would make
    // one addressable through a boundary only its owner may cross.
    resolvedRun();
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "Explore", "go", {
      description: "go",
      name: "child",
      parentAgentId: "parent-1",
      isBackground: true,
    });

    const record = manager.getRecord(id)!;
    expect(record.alias).toBeUndefined();
    expect(record.handle).toBeUndefined();
    expect(manager.resolveMention("child")).toBeUndefined();
  });

  it("captures the session file so the agent can be resumed after eviction", async () => {
    vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, options: any) => {
      options.onSessionCreated?.({
        dispose: vi.fn(),
        sessionFile: "/sessions/explore.jsonl",
      });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false } as any;
    });
    manager = new AgentManager();
    const id = spawnNamed(manager, "Explore");
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.sessionFile).toBe("/sessions/explore.jsonl");
  });

  it("records no session file for an in-memory session", async () => {
    vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, options: any) => {
      options.onSessionCreated?.({ dispose: vi.fn(), sessionFile: undefined });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false } as any;
    });
    manager = new AgentManager();
    const id = spawnNamed(manager, "Explore");
    await manager.getRecord(id)!.promise;

    expect(manager.getRecord(id)!.sessionFile).toBeUndefined();
  });
});

describe("AgentManager — effective model and thinking write-back", () => {
  let manager: AgentManager;

  afterEach(() => {
    manager?.dispose?.();
    vi.restoreAllMocks();
  });

  /** Run a spawn whose session reports the given runtime model/level. */
  async function spawnWithSession(
    invocation: AgentRecord["invocation"],
    runtime: { model?: { provider: string; id: string; name?: string }; thinkingLevel?: string },
  ): Promise<AgentRecord> {
    vi.mocked(runAgent).mockImplementation(async (_ctx: any, _type: any, _prompt: any, options: any) => {
      options.onSessionCreated?.({ dispose: vi.fn(), ...runtime });
      return { responseText: "done", session: mockSession(), aborted: false, steered: false } as any;
    });
    manager = new AgentManager();
    const id = manager.spawn(mockPi, mockCtx, "Explore", "go", {
      description: "go",
      isBackground: true,
      invocation,
    });
    await manager.getRecord(id)!.promise;
    return manager.getRecord(id)!;
  }

  it("relabels the record with the model the session actually runs", async () => {
    const record = await spawnWithSession(
      { modelName: "pre-session", modelId: "pre/session", thinking: "high" },
      { model: { provider: "anthropic", id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6" }, thinkingLevel: "high" },
    );

    expect(record.invocation).toMatchObject({
      modelName: "sonnet 4.6",
      modelId: "anthropic/claude-sonnet-4-6",
      thinking: "high",
    });
  });

  it("keeps the requested level when pi clamps it to what the model supports", async () => {
    const record = await spawnWithSession(
      { thinking: "max" },
      { model: { provider: "anthropic", id: "claude-haiku-4-5" }, thinkingLevel: "high" },
    );

    expect(record.invocation!.thinking).toBe("high");
    expect(record.invocation!.requestedThinking).toBe("max");
  });

  it("records no request when the level was honored", async () => {
    const record = await spawnWithSession(
      { thinking: "high" },
      { model: { provider: "anthropic", id: "claude-haiku-4-5" }, thinkingLevel: "high" },
    );

    expect(record.invocation!.requestedThinking).toBeUndefined();
  });

  it("does not overwrite a request the agent file already overrode", async () => {
    // Frontmatter pinned `low` over a caller's `max`, then the model clamped it
    // again. The caller asked for `max` — that is what the surfaces must say,
    // not the intermediate value frontmatter chose.
    const record = await spawnWithSession(
      { thinking: "low", requestedThinking: "max" },
      { model: { provider: "anthropic", id: "claude-haiku-4-5" }, thinkingLevel: "minimal" },
    );

    expect(record.invocation!.thinking).toBe("minimal");
    expect(record.invocation!.requestedThinking).toBe("max");
  });

  it("gives a spawn that carried no invocation one to display", async () => {
    // Cross-extension RPC and `@handle` spawns pass none, and used to render no
    // metadata at all.
    const record = await spawnWithSession(
      undefined,
      { model: { provider: "openai-codex", id: "gpt-5.6-sol" }, thinkingLevel: "xhigh" },
    );

    expect(record.invocation).toEqual({
      modelName: "gpt-5.6-sol",
      modelId: "openai-codex/gpt-5.6-sol",
      thinking: "xhigh",
    });
  });

  it("keeps the requested level when the session reports no level of its own", async () => {
    // An older pi or a stubbed session degrades to "nothing to say about the
    // level", which must not read as "no level" on every surface.
    const record = await spawnWithSession(
      { thinking: "max" },
      { model: { provider: "anthropic", id: "claude-haiku-4-5" } },
    );

    expect(record.invocation!.thinking).toBe("max");
    expect(record.invocation!.requestedThinking).toBeUndefined();
    expect(record.invocation!.modelName).toBe("claude-haiku-4-5");
  });

  it("leaves the invocation alone when the session reports no model", async () => {
    const record = await spawnWithSession({ thinking: "max" }, {});

    expect(record.invocation).toEqual({ thinking: "max" });
  });
});
