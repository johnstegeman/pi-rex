/**
 * agent-result-workspace.test.ts — where an isolated agent's work can be found, as a **field**.
 *
 * The closure sentence ("Changes saved to branch `pi-agent-x`. Merge with: …") is prose written for
 * a reader. A consumer that has to land the work — another extension, a workflow gate, a model
 * following the finishing flow — needed the name, and digging it out of a sentence with a regex is
 * not an interface: the wording is free to change, and a `workspace` field is not.
 *
 * So both surfaces carry it: the `Agent` tool result's details (what the TUI and another extension
 * read) and `get_subagent_result`'s `structuredContent` (what the codemode surface reads). It is
 * present only when the teardown actually recorded a name — an untouched copy has no artifact, and
 * an absent field is the honest shape for that.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../src/agent-runner.js", async () => {
  const actual = await vi.importActual<typeof import("../src/agent-runner.js")>("../src/agent-runner.js");
  return { ...actual, runAgent: vi.fn(), resumeAgent: vi.fn() };
});

vi.mock("../src/worktree.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/worktree.js")>();
  return {
    ...actual,
    createWorktree: vi.fn(),
    cleanupWorktree: vi.fn(),
    // The extension consults this at registration; a real project setting would make the
    // `isolation` parameter disappear from the schema entirely.
    isWorktreeIsolationEnabled: vi.fn(() => true),
  };
});

import { resumeAgent, runAgent } from "../src/agent-runner.js";
import subagentsExtension from "../src/index.js";
import { cleanupWorktree, createWorktree } from "../src/worktree.js";
import { ctx, flush, type Hermetic, hermeticDir, makePi, textOf } from "./helpers/boot-extension.js";

const MANAGER_KEY = Symbol.for("pi-subagents:manager");

let hermetic: Hermetic | undefined;
let lifecycle: Map<string, any> | undefined;

const COPY = { path: "/wt/a", workspace: "pi-agent-abc", baseSha: "abc", workPath: "/wt/a" };

function fakeSession() {
  return {
    steer: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn(),
    subscribe: vi.fn(() => () => {}),
    messages: [],
    getActiveToolNames: vi.fn(() => []),
  } as any;
}

beforeEach(() => {
  hermetic = hermeticDir({ settings: { outputTranscript: false } });
  vi.mocked(runAgent).mockReset();
  vi.mocked(resumeAgent).mockReset();
  vi.mocked(createWorktree).mockResolvedValue(COPY as never);
  vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: true, workspace: "pi-agent-abc", path: "/wt/a" });
  vi.mocked(runAgent).mockResolvedValue({
    responseText: "I edited two files",
    session: fakeSession(),
    aborted: false,
    steered: false,
  } as never);
});

afterEach(async () => {
  await lifecycle?.get("session_shutdown")?.();
  delete (globalThis as any)[MANAGER_KEY];
  lifecycle = undefined;
  hermetic?.restore();
  hermetic = undefined;
  vi.mocked(createWorktree).mockReset();
  vi.mocked(cleanupWorktree).mockReset();
});

function boot() {
  const b = makePi();
  subagentsExtension(b.pi);
  lifecycle = b.lifecycle;
  return b;
}

/** Spawn one isolated agent, blocking so the tool result is the finished one. */
async function isolatedAgent(tools: Map<string, any>) {
  return tools.get("Agent").execute(
    "tc-spawn",
    { prompt: "go", description: "do the work", subagent_type: "Explore", run_in_background: false, isolation: "worktree" },
    undefined,
    undefined,
    ctx(),
  );
}

describe("an isolated agent's work is a field on the result", () => {
  it("puts the workspace name in the Agent tool result's details", async () => {
    const { tools } = boot();
    const res = await isolatedAgent(tools);

    expect((res as any).details?.workspace).toBe("pi-agent-abc");
    // The prose is still there for a human, unchanged.
    expect(textOf(res)).toContain("Changes saved to");
  });

  it("puts the workspace name in get_subagent_result's structured payload", async () => {
    const { tools } = boot();
    const res = await isolatedAgent(tools);
    const id = (res as any).details?.agentId as string;
    expect(id).toBeTruthy();

    const read = await tools.get("get_subagent_result").execute("tc-read", { agent_id: id }, undefined, undefined, ctx());
    await flush();
    expect((read as any).structuredContent?.workspace).toBe("pi-agent-abc");
    expect((read as any).structuredContent?.agentId).toBe(id);
  });

  it("omits the field when the teardown recorded no work", async () => {
    // An untouched copy leaves no artifact, and an absent field is the honest shape: `workspace:
    // ""` would read as "a name exists and it is empty".
    vi.mocked(cleanupWorktree).mockResolvedValue({ hasChanges: false });
    const { tools } = boot();
    const res = await isolatedAgent(tools);

    expect((res as any).details?.workspace).toBeUndefined();
    expect(textOf(res)).not.toContain("Changes saved to");
  });
});
