/**
 * rex-pane-run.test.ts — one subagent run, driven from the outside.
 *
 * The runner is the seam between the manager's `RunHandle` world and a real `pi`
 * in a Rex pane. Everything here drives it the way the manager does — `start`
 * with the per-run wiring — against the fake `rex` and stub child in
 * `helpers/rex-pane-harness.ts`, so the assertions are about what the run does
 * rather than about what some internal helper was called:
 *
 *   - the pane is created with the documented label and cwd and minimized;
 *   - the record settles from the child's result file, and the session handle
 *     redisplays the conversation from the child's own session file;
 *   - a child that dies without a result settles as an error carrying the exit
 *     status and whatever the session tail holds — never an await that cannot
 *     return, and never a pane that has to survive the exit;
 *   - a pane that cannot be minimized, or a `rex` that stops answering, is
 *     reported rather than swallowed;
 *   - abort closes the layer.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ManagerRunner } from "../src/agent-manager.js";
import { getAgentConversation, type RunOptions } from "../src/agent-runner.js";
import { getAgentConfig, getAllTypes, registerAgents } from "../src/agent-types.js";
import { sessionTaskDir } from "../src/output-file.js";
import { paneBoundsForIndex } from "../src/rex/launcher.js";
import { createPaneRunner, isWaitWindowTimeout, type PaneRunDeps } from "../src/rex/pane-run.js";
import { execRex } from "../src/rex/rex-cli.js";
import type { AgentConfig, RunHandle } from "../src/types.js";
import { compileJsonSchema } from "../src/workflow/json-schema.js";
import { type FakeRex, installFakeRex } from "./helpers/rex-pane-harness.js";

const SESSION = "session:pane";
const WINDOW = "window:1";
const MODEL = { provider: "anthropic", id: "claude-sonnet-4", name: "Claude Sonnet 4" } as any;

let fake: FakeRex;
let workDir: string;
let sessionDir: string;
let warnings: string[];
/** The handle the last `start()` announced, which is what the manager stores. */
let announced: RunHandle | undefined;

beforeEach(() => {
  fake = installFakeRex();
  workDir = mkdtempSync(join(tmpdir(), "pi-pane-run-work-"));
  sessionDir = mkdtempSync(join(tmpdir(), "pi-pane-run-sessions-"));
  warnings = [];
  announced = undefined;
});

afterEach(() => {
  fake.restore();
  rmSync(workDir, { recursive: true, force: true });
  rmSync(sessionDir, { recursive: true, force: true });
  vi.restoreAllMocks();
});

/** The `pi` and `ctx` a run needs, with nothing real behind them. */
function harness() {
  const pi = {
    exec: vi.fn(async () => ({ stdout: "", stderr: "", code: 1, killed: false })),
    // The parent's own loaded tools, which is where a pane child's extension
    // paths and its codemode/tool-search answer come from.
    getAllTools: vi.fn(() => []),
  } as any;
  const ctx = {
    cwd: workDir,
    model: undefined,
    modelRegistry: { find: vi.fn(), getAvailable: vi.fn(() => []) },
    getSystemPrompt: vi.fn(() => "the parent prompt"),
    isProjectTrusted: vi.fn(() => true),
    sessionManager: { getSessionId: vi.fn(() => "root-1") },
  } as any;
  return { pi, ctx };
}

/** A runner over the fake rex, plus the per-run wiring the manager passes. */
function runner(
  overrides: Partial<PaneRunDeps> = {},
  options: Partial<RunOptions> = {},
): { runner: ManagerRunner; ctx: any; options: RunOptions } {
  const { pi, ctx } = harness();
  const runOptions = {
    pi,
    agentId: "agent-1",
    handle: "explore",
    description: "find the pane",
    model: MODEL,
    ...options,
    onSessionCreated: (session: RunHandle) => {
      announced = session;
      options.onSessionCreated?.(session);
    },
  } as RunOptions;
  const paneDeps: PaneRunDeps = {
    exec: execRex,
    sessionId: SESSION,
    windowId: WINDOW,
    rootSessionId: "root-1",
    agentSessionDir: sessionDir,
    piBinary: fake.stubBinary,
    onWarning: (message) => warnings.push(message),
    ...overrides,
  };
  return { runner: createPaneRunner(paneDeps), ctx, options: runOptions };
}

/** Every `api call` method the fake observed, in order. */
const methods = () => fake.paneCalls().map((call) => call[4]);

/** The one `session.new_layer` request, parsed. */
function createRequest(): any {
  const create = fake.paneCalls().find((call) => call[4] === "session.new_layer");
  if (!create) throw new Error("no pane was created");
  return JSON.parse(create[5]);
}

/** The block id behind the pane's layer id — the fake derives both from one suffix. */
function blockIdOf(layerId: string): string {
  return `block-${layerId.replace(/^layer-/, "")}`;
}

/** The layer ids the run asked to minimize and to close. */
function lifecycle(): { minimized?: string; closed?: string } {
  const minimised = fake.paneCalls().find((call) => call[4] === "session.set_layer_state");
  const closed = fake.paneCalls().find((call) => call[4] === "session.close_layer");
  return {
    minimized: minimised ? JSON.parse(minimised[5]).layer_id : undefined,
    closed: closed ? JSON.parse(closed[5]).layer_id : undefined,
  };
}

/** The task file the child was handed, read back off its argv. */
function readPromptFile(): string {
  const command: string[] = createRequest().layout.block.options.command;
  const promptArg = command[command.length - 1];
  return readFileSync(promptArg.slice(1), "utf-8");
}

/** Wait for the run to announce its handle, without racing the tail's poll. */
async function waitForSession(): Promise<RunHandle> {
  for (let i = 0; i < 500; i++) {
    if (announced !== undefined) return announced;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error("the run never announced a session");
}

describe("a pane run that succeeds", () => {
  it("creates one pane with the documented label and cwd, minimizes it, and settles from the result file", async () => {
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    // The result file is the success signal.
    expect(result.responseText).toBe("the answer");
    expect(result.aborted).toBe(false);
    expect(result.steered).toBe(false);
    // Keys the child had nothing to say about stay absent, not null.
    expect(result.structuredJson).toBeUndefined();
    expect(result.failure).toBeUndefined();

    const request = createRequest();
    expect(request.session_id).toBe(SESSION);
    expect(request.window_id).toBe(WINDOW);
    expect(request.focus).toBe(false);
    expect(request.layout.block.label).toBe("explore · find the pane");
    expect(request.layout.block.options.cwd).toBe(workDir);
    // No `shell` key: it would run the command under /usr/bin/login and report
    // exit 0 for every outcome, including a crash.
    expect(Object.keys(request.layout.block.options).sort()).toEqual(["command", "cwd", "exit"]);
    expect(request.layout.block.options.exit).toEqual({ on_completion: true });

    const command: string[] = request.layout.block.options.command;
    expect(command[0]).toBe("/usr/bin/env");
    expect(command[1]).toMatch(/^PI_SUBAGENTS_CHILD_SPEC=/);
    expect(command[2]).toBe(fake.stubBinary);
    expect(command).toContain("--session-id");
    expect(command).toContain("--session-dir");
    // The parent session trusts the project, so the child is told so: a pane has
    // nobody to answer a trust prompt.
    expect(command).toContain("-a");
    expect(command).not.toContain("-na");
    // The task travels as a file, so argv stays small.
    expect(command[command.length - 1]).toMatch(/^@.*prompt\.md$/);

    // One create, its own minimize, and the layer closed only at the very end —
    // after the pane this run created was on record.
    expect(methods()).toEqual(["session.new_layer", "session.set_layer_state", "session.close_layer"]);
    const { minimized, closed } = lifecycle();
    expect(minimized).toBeTruthy();
    expect(closed).toBe(minimized);

    // The handle the manager stores, and the transcript it can reopen later.
    expect(announced).toBe(result.session);
    expect(result.session.sessionFile).toContain(sessionDir);
    expect(getAgentConversation(result.session)).toContain("[Assistant]: the answer");
    // The pane was minimized, so there is nothing to report.
    expect(warnings).toEqual([]);
  });

  it("feeds the manager's activity wiring from the child's session file", async () => {
    const turnEnds: number[] = [];
    const usage: unknown[] = [];
    const toolActivity: unknown[] = [];
    const { runner: run, ctx, options } = runner({}, {
      onToolActivity: (activity) => toolActivity.push(activity),
      onTurnEnd: (count) => turnEnds.push(count),
      onAssistantUsage: (entry) => usage.push(entry),
    });

    await run.start(ctx, "Explore", "find the pane", options);

    // The child's assistant message is the run's first (and only) turn, and its
    // spend reaches the manager in pi's own units.
    expect(turnEnds).toEqual([1]);
    expect(usage).toEqual([{ input: 10, output: 20, cacheWrite: 5, cacheRead: 1, cost: 0.25 }]);
    // No tool calls were made, so no activity is invented.
    expect(toolActivity).toEqual([]);
  });

  it("hands a first spawn its schema file, creating the directory it goes in", async () => {
    // The normal case for `agent({ schema })`: a fresh agent id has no directory
    // under the task dir (`sessionTaskDir()` creates only `<…>/tasks`). A writer
    // that assumed one exists cost every structured run its pane.
    const compiled = compileJsonSchema({
      type: "object",
      properties: { answer: { type: "string" } },
      required: ["answer"],
    });
    if (!compiled.ok) throw new Error(compiled.message);
    const { runner: run, ctx, options } = runner({}, { structuredOutput: compiled.compiled });

    const result = await run.start(ctx, "Explore", "find the pane", options);

    // A pane, launched, minimized and settled from the child's own result file.
    expect(result.responseText).toBe("the answer");
    expect(methods()).toEqual(["session.new_layer", "session.set_layer_state", "session.close_layer"]);
    const dir = join(sessionTaskDir(workDir, "root-1"), "agent-1");
    expect(JSON.parse(readFileSync(join(dir, "spec.json"), "utf-8")).structuredSchemaPath).toBe(
      join(dir, "schema.json"),
    );
    expect(JSON.parse(readFileSync(join(dir, "schema.json"), "utf-8"))).toEqual(compiled.compiled.schema);
  });

  it("relays structured output and its retry flag from the result file", async () => {
    process.env.STUB_MODE = "structured";
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    expect(result.structuredJson).toBe('{"answer":"42"}');
    expect(result.structuredRetried).toBe(true);
  });

  it("settles a run whose result file arrives while the child is still alive", async () => {
    // The stub writes its result and then stays up for 30 s: a run that waited
    // for the exit would not come back inside this test.
    process.env.STUB_MODE = "result-early";
    const { runner: run, ctx, options } = runner();

    const started = Date.now();
    const result = await run.start(ctx, "Explore", "find the pane", options);

    expect(result.responseText).toBe("the answer");
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe("a child that dies without a result file", () => {
  it("settles as an error carrying the exit status and the session tail", async () => {
    process.env.STUB_MODE = "no-result";
    const { runner: run, ctx, options } = runner();

    // `.then(ok, err)` rather than `rejects.toThrow`, here and in the cases below
    // that also assert what did NOT happen: it keeps the rejection as a value, so
    // the test can prove what was thrown instead of only what it said.
    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );

    expect(outcome).toBeInstanceOf(Error);
    const message = (outcome as Error).message;
    // The status comes from `rex wait` / the `child_exited` payload, not from a
    // pane that had to survive the exit.
    expect(message).toContain("3");
    expect(message).toMatch(/exit status/i);
    // And the last thing the child said is read from its own session file.
    expect(message).toContain("the answer");
    expect(fake.calls().some((call) => call[0] === "wait")).toBe(true);
    // The layer is closed even on the failure path.
    expect(methods()).toContain("session.close_layer");
  });

  it("reports an unobservable exit status when the pane closed with the child", async () => {
    // A failing `pi` closes its own pane within a second or two, so the status
    // goes with it: `{ lastExit: null, status: null }` means "not observable",
    // never "still running".
    process.env.STUB_MODE = "no-result";
    process.env.REX_FAKE_FAST_CLOSE = "1";
    const { runner: run, ctx, options } = runner();

    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );

    expect(outcome).toBeInstanceOf(Error);
    expect((outcome as Error).message).toMatch(/exit status/i);
    expect((outcome as Error).message).toMatch(/unobserv|unknown|could not/i);
    expect((outcome as Error).message).toContain("the answer");
  });
});

describe("a pane that could not be minimized", () => {
  it("is reported to the caller instead of being claimed as minimized", async () => {
    process.env.REX_FAKE_SET_LAYER_STATE = "bad_request";
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    // The agent is unaffected: the child is running and its result still lands.
    expect(result.responseText).toBe("the answer");
    // But the user is told the pane is still on screen, with Rex's own reason.
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain("could not be minimized");
    expect(warnings[0]).toContain("bad_request: a window must keep a visible pane");
  });
});

describe("a rex that stops answering mid-run", () => {
  it("still settles from the result file and records the warning", async () => {
    // The child takes a moment; the server goes away in the meantime.
    process.env.STUB_MODE = "slow-result";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    // Once the pane exists and is minimized, the server goes away.
    for (let i = 0; i < 500 && fake.paneCalls().length < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(fake.paneCalls().length).toBe(2);
    process.env.REX_FAKE_UNAVAILABLE = "1";
    const result = await started;

    expect(result.responseText).toBe("the answer");
    expect(warnings.some((message) => /could not be reached|could not be watched/i.test(message))).toBe(true);
  });
});

describe("a wait window that expires while the child is still running", () => {
  it("treats an expired wait window as normal and still settles from the result file", async () => {
    process.env.STUB_MODE = "slow-result";
    process.env.REX_FAKE_WAIT = "timeout";
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    expect(result.responseText).toBe("the answer");
    // The window ending told us nothing about the pane, so it must say nothing.
    expect(warnings).toEqual([]);
    expect(fake.calls().some((call) => call[0] === "wait")).toBe(true);
  });
});

describe("isWaitWindowTimeout — the window ending, as opposed to a failure", () => {
  it("recognises the error Rex prints when the `--for` window expires", () => {
    const timedOut = { code: 1, stdout: "", stderr: "Error: wait timed out after 30s: context deadline exceeded" };
    expect(isWaitWindowTimeout(timedOut)).toBe(true);
  });

  it("does not take this repo's own call-kill for an expired window", () => {
    // `execRex` SIGKILLs a `rex wait` at its own 35 s deadline and appends this
    // marker: the server accepted the call and hung, which has to be reported.
    const killed = { code: -1, stdout: "", stderr: "rex wait timed out after 35000 ms" };
    expect(isWaitWindowTimeout(killed)).toBe(false);
  });
});

describe("a rex wait that fails for a reason that is not the window", () => {
  it("still warns exactly once and the run settles from the result file", async () => {
    // The guard on the fix above: only the window expiring is silent. A `wait`
    // that cannot reach the server is a genuine failure and must be reported —
    // once, not once per attempt — while the run still settles from its result
    // file. `REX_FAKE_WAIT=error` breaks `wait` alone, so the pane exists and the
    // knob is in place before the run's first wait: no race.
    // `result-early` rather than `slow-result`: the child writes at 1500 ms and
    // then stays up for 30 s, so it is certainly alive at the first failed wait,
    // whatever this machine's scheduling does.
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_WAIT = "error";
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    expect(result.responseText).toBe("the answer");
    expect(warnings.filter((message) => /could not be reached/.test(message))).toHaveLength(1);
  });
});

describe("a spawn that reopens an existing conversation", () => {
  it("launches the child on that session file rather than a fresh one", async () => {
    // The evicted-record reopen paths (`@handle` on a tombstone, `Agent({ resume })`)
    // hand the run `resumeSessionFile`. Dropping it starts a blank conversation
    // inside Rex while telling the user their conversation was reopened.
    const replayed = join(workDir, "2026-11-02T00-00-00-000Z_old-agent.jsonl");
    writeFileSync(replayed, "", "utf-8");
    const { runner: run, ctx, options } = runner({}, { resumeSessionFile: replayed });

    const result = await run.start(ctx, "Explore", "go on", options);

    const command: string[] = createRequest().layout.block.options.command;
    expect(command[command.indexOf("--session") + 1]).toBe(replayed);
    expect(command).not.toContain("--session-id");
    expect(command).not.toContain("--session-dir");
    // The handle names the file the child actually appends to: the live view
    // then reads the reopened conversation instead of a guessed path the child
    // never writes — which is also the path a later relaunch would pass on.
    expect(result.session.sessionFile).toBe(replayed);
    expect(getAgentConversation(result.session)).toContain("[Assistant]: the answer");
  });
});

describe("a spawn pointed at another project", () => {
  it("is not told to trust that project's `.pi` files", async () => {
    // The parent's trust covers *its* project. A `cwd:` spawn into a foreign
    // repo would otherwise have this run vouch for files pi would have asked a
    // human about.
    const other = mkdtempSync(join(tmpdir(), "pi-pane-run-other-"));
    try {
      // `cwd:` with the config left in the parent's project, exactly as the
      // manager builds it for a custom-cwd spawn.
      const { runner: run, ctx, options } = runner({}, { cwd: other, configCwd: workDir });

      await run.start(ctx, "Explore", "find the pane", options);

      const command: string[] = createRequest().layout.block.options.command;
      expect(command).toContain("-na");
      expect(command).not.toContain("-a");
      expect(createRequest().layout.block.options.cwd).toBe(other);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });
});

describe("steering", () => {
  it("sends the text and Enter into the child's pane while it is working", async () => {
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_PROGRAM_STATUS = "working";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();
    await session.steer("keep going");
    await started;

    const sent = fake.calls().filter((call) => call[0] === "send" || call[0] === "send-key");
    expect(sent.map((call) => call[0])).toEqual(["send", "send-key"]);
    expect(sent[0]).toContain("keep going");
    expect(sent[1]).toContain("enter");
  });

  it("passes the message as one positional after `--`, so a leading dash is not a flag", async () => {
    // Measured: `rex send -s S -b B "--help"` prints help and drops the steer,
    // and a message starting with `-b other` retargets the send.
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_PROGRAM_STATUS = "working";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();
    await session.steer("-b someone-else --help");
    await started;

    const sent = fake.calls().find((call) => call[0] === "send");
    if (!sent) throw new Error("no send was made");
    expect(sent[sent.length - 2]).toBe("--");
    expect(sent[sent.length - 1]).toBe("-b someone-else --help");
    // The target is still the block it asked for, not the message's `-b`.
    expect(sent[sent.indexOf("-b") + 1]).toBe(blockIdOf(lifecycle().minimized as string));
  });

  it("refuses a message a pane cannot take as one prompt", async () => {
    // A newline submits the prompt in the pane, so the trailing `enter` would
    // submit a second, empty one; every other control character is untypeable.
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_PROGRAM_STATUS = "working";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();

    await expect(session.steer("first line\nsecond line")).rejects.toThrow(/line break|control/i);
    await expect(session.steer("bell\u0007here")).rejects.toThrow(/control/i);
    expect(fake.calls().some((call) => call[0] === "send")).toBe(false);
    await started;
  });

  it("refuses while the child is blocked, so text never lands in a dialog", async () => {
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_PROGRAM_STATUS = "blocked";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();

    await expect(session.steer("keep going")).rejects.toThrow(/blocked|waiting/i);
    expect(fake.calls().some((call) => call[0] === "send")).toBe(false);
    await started;
  });
});

describe("a pane that will not close", () => {
  it("is reported once, though close() and closeAll() both see it", async () => {
    // Both shutdown levers reach the same run — the record's handle and the
    // runner's own register — and the close is memoized, so they get the same
    // failure. Reported from both, a user sees the same warning twice about one
    // pane, which reads as two panes.
    process.env.STUB_MODE = "result-early";
    process.env.REX_FAKE_CLOSE_LAYER = "error";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();

    await run.close(session);
    await run.closeAll();

    const unclosed = warnings.filter((message) => /could not be closed/.test(message));
    expect(unclosed).toHaveLength(1);
    expect(unclosed[0]).toContain("internal: the server is wedged");
    // The run still settles from its result file, with the child it always had.
    expect((await started).responseText).toBe("the answer");
  }, 20_000);
});

describe("abort", () => {
  it("closes the layer and settles as an aborted run rather than a failure", async () => {
    // The child is still alive when the abort lands, so only the abort can end
    // this run — which is the case the manager records as "stopped".
    process.env.STUB_MODE = "result-early";
    const controller = new AbortController();
    const { runner: run, ctx, options } = runner({}, { signal: controller.signal });

    const started = run.start(ctx, "Explore", "find the pane", options);
    await waitForSession();
    controller.abort();

    const outcome = await started.then(
      (value) => value,
      (error: Error) => error,
    );
    expect(outcome).not.toBeInstanceOf(Error);
    expect((outcome as { aborted: boolean }).aborted).toBe(true);
    const closed = fake.paneCalls().filter((call) => call[4] === "session.close_layer");
    expect(closed).toHaveLength(1);
    expect(JSON.parse(closed[0][5]).layer_id).toBe(lifecycle().minimized);
  });
});

describe("aborting a resume", () => {
  it("settles as a stop instead of a crash about a missing result file", async () => {
    // A resumed child ends when its layer is closed, so it exits without ever
    // writing a result file. That is exactly what an abort asks for, and the
    // docs promise `stopped` — reporting it as "exited without writing its
    // result file" turns a user stop into a crash.
    const { runner: run, ctx, options } = runner();
    const first = await run.start(ctx, "Explore", "find the pane", options);

    // The resumed child reports nothing and stays up: only closing its layer
    // can end it, so it cannot race this test with a result file.
    process.env.STUB_MODE = "hold";
    const controller = new AbortController();
    const resuming = run.resume(first.session, "go on", { signal: controller.signal });
    const creates = () => fake.paneCalls().filter((call) => call[4] === "session.new_layer").length;
    for (let i = 0; i < 500 && creates() < 2; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(creates()).toBe(2);
    controller.abort();

    const outcome = await resuming.then(
      (value) => value,
      (error: Error) => error,
    );
    expect(outcome).not.toBeInstanceOf(Error);
    expect(typeof (outcome as { text: string }).text).toBe("string");
    // Both layers were closed: the first run's and the resumed one's.
    expect(fake.paneCalls().filter((call) => call[4] === "session.close_layer")).toHaveLength(2);
  }, 20_000);
});

describe("the root session a run is filed under", () => {
  it("is the runner's, so a nested child's own session cannot move the transcript store", async () => {
    // A grandchild's `ctx` is its own session, while the cascade's transcripts
    // live under the root the runner was built for. The spec's `rootSessionId`
    // is what names result files and the pane's `session-dir`, so it has to come
    // from the runner.
    const { runner: run, ctx, options } = runner();
    ctx.sessionManager.getSessionId = vi.fn(() => "some-other-session");

    await run.start(ctx, "Explore", "find the pane", options);

    const spec = JSON.parse(
      readFileSync(join(sessionTaskDir(workDir, "root-1"), "agent-1", "spec.json"), "utf-8"),
    );
    expect(spec.rootSessionId).toBe("root-1");
  });
});

describe("the memory block a child is told about", () => {
  it("is chosen from the tool set the child actually gets, not the type's raw list", async () => {
    // `tools: read, write` with `write` denied: the effective set cannot write,
    // so the child must get the read-only block — the same rule the in-process
    // runner applies — instead of being told to write memory it cannot write.
    const existing = new Map(getAllTypes().map((name) => [name, getAgentConfig(name)!]));
    registerAgents(
      new Map([
        ...existing,
        [
          "memory-probe",
          {
            name: "memory-probe",
            description: "a memory agent whose write tool is denied",
            extensions: true,
            skills: true,
            systemPrompt: "",
            promptMode: "replace",
            memory: "project",
            builtinToolNames: ["read", "write"],
            disallowedTools: ["write"],
          } as AgentConfig,
        ],
      ]),
    );
    try {
      const { runner: run, ctx, options } = runner();

      await run.start(ctx, "memory-probe", "find the pane", options);

      const system = readFileSync(join(sessionTaskDir(workDir, "root-1"), "agent-1", "system.md"), "utf-8");
      expect(system).toContain("Agent Memory (read-only)");
      expect(system).not.toContain("persistent memory directory");
    } finally {
      registerAgents(existing);
    }
  });
});

describe("a pane that cannot be built", () => {
  it("fails the run when no pane could be created", async () => {
    process.env.REX_FAKE_NEW_LAYER = "fail";
    const { runner: run, ctx, options } = runner();

    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );

    expect(outcome).toBeInstanceOf(Error);
    // The message names the agent and the cause, so the tool result says which
    // pane failed and why — there is no in-process run to speak for it.
    expect((outcome as Error).message).toContain("explore · find the pane");
    expect((outcome as Error).message).toMatch(/could not get a Rex pane/);
    // The create was attempted and nothing else: no minimize to watch, and no
    // in-process run standing in for the pane that failed.
    expect(methods()).toEqual(["session.new_layer"]);
    expect(warnings.filter((message) => /in-process/.test(message))).toEqual([]);
  });

  it("gives the cascade place back when a pane could not be created", async () => {
    // The place a pane takes is what puts the next one a row lower. A run that
    // never got a pane has no capsule to give up later, so it must not hold one
    // either — otherwise every spawn after it is placed one row too low for the
    // rest of the process's life.
    process.env.REX_FAKE_NEW_LAYER = "fail";
    const { runner: run, ctx, options } = runner();

    await expect(run.start(ctx, "Explore", "no pane", options)).rejects.toThrow(/could not get a Rex pane/);
    delete process.env.REX_FAKE_NEW_LAYER;
    await run.start(ctx, "Explore", "a pane this time", { ...options, agentId: "agent-2" });

    const creates = fake.paneCalls().filter((call) => call[4] === "session.new_layer");
    expect(creates).toHaveLength(2);
    // The one that succeeded is the first live pane, so it sits at the origin.
    expect(JSON.parse(creates[1][5]).bounds).toEqual(paneBoundsForIndex(0));
  });

  // A reply with a layer id and no block id is a pane that exists: the child is
  // already running in it. The spawn still fails — nothing can watch a block it
  // has no id for — but the wording the caller reads is the same failure as any
  // other, and the layer does not outlive it.
  it("fails the run with the same message when only the layer id came back, and closes that layer", async () => {
    process.env.REX_FAKE_NEW_LAYER = "no_block_ids";
    const { runner: run, ctx, options } = runner();

    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );

    expect((outcome as Error).message).toContain("explore · find the pane");
    expect((outcome as Error).message).toMatch(/could not get a Rex pane: creating it failed/);
    // Created, not minimized, then closed: the pane the reply named is gone.
    expect(methods()).toEqual(["session.new_layer", "session.close_layer"]);
  });

  it("fails the run when the structured-output schema will not survive the round trip", async () => {
    // A schema the child could not compile would leave it with no
    // `StructuredOutput` tool at all — prose its caller cannot read. The parent
    // proves the file first, and a schema that cannot be handed over fails the
    // spawn rather than quietly running a different kind of agent.
    // A *file* where the agent's directory must go, so the schema cannot be
    // written at all. Deliberately not a directory at the schema path: that
    // would create `<taskDir>/<agentId>/` and hide an ordering bug in the writer.
    writeFileSync(join(sessionTaskDir(workDir, "root-1"), "agent-1"), "not a directory", "utf-8");
    const compiled = compileJsonSchema({ type: "object" });
    if (!compiled.ok) throw new Error(compiled.message);
    const { runner: run, ctx, options } = runner({}, { structuredOutput: compiled.compiled });

    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );
    // The label as well as the cause, as in the pane-creation failure: a caller
    // learns which agent failed, not only why.
    expect((outcome as Error).message).toContain("explore · find the pane");
    expect((outcome as Error).message).toMatch(/could not be handed its structured-output schema/);
    // Nothing was launched, and nothing ran in-process instead.
    expect(fake.calls()).toEqual([]);
    expect(warnings.filter((message) => /in-process/.test(message))).toEqual([]);
  });

  it("fails the run when no model could be resolved for the child", async () => {
    const { runner: run, ctx, options } = runner({}, { model: undefined });

    const outcome = await run.start(ctx, "Explore", "find the pane", options).then(
      () => undefined,
      (error: Error) => error,
    );
    expect((outcome as Error).message).toContain("explore · find the pane");
    expect((outcome as Error).message).toMatch(/could not be given a model/);
    expect(fake.calls()).toEqual([]);
    expect(warnings.filter((message) => /in-process/.test(message))).toEqual([]);
  });
});

describe("a resume this runner did not start", () => {
  it("refuses a handle another runner created", async () => {
    // A handle from somewhere else — an in-process session, or another
    // runner's — has no pane here, and there is no longer anything to fall
    // through to: the resume is refused instead.
    const { runner: run } = runner();

    await expect(run.resume({ messages: [] } as never, "again")).rejects.toThrow(/not this runner/);
  });
});

describe("a launch that throws", () => {
  it("does not leave its place in the cascade taken", async () => {
    // `start()` takes the cascade place before the launch and gives it back in
    // its `finally` — the only arm that runs when the launch itself throws, here
    // through inputs the child's command cannot be built from. A leaked place
    // puts every later pane one row lower, for the life of the process.
    let binaryBroken = true;
    const deps: PaneRunDeps = {
      exec: execRex,
      sessionId: SESSION,
      windowId: WINDOW,
      rootSessionId: "root-1",
      agentSessionDir: sessionDir,
      get piBinary(): string {
        if (binaryBroken) throw new Error("the pi binary could not be resolved");
        return fake.stubBinary;
      },
      onWarning: (message) => warnings.push(message),
    };
    const run = createPaneRunner(deps);
    const { pi, ctx } = harness();
    const options = {
      pi,
      agentId: "agent-1",
      handle: "explore",
      description: "find the pane",
      model: MODEL,
    } as RunOptions;

    await expect(run.start(ctx, "Explore", "find the pane", options)).rejects.toThrow(/pi binary/);

    binaryBroken = false;
    const result = await run.start(ctx, "Explore", "find the pane", { ...options, agentId: "agent-2" });
    expect(result.responseText).toBe("the answer");

    const creates = fake.paneCalls().filter((call) => call[4] === "session.new_layer");
    expect(creates).toHaveLength(1);
    expect(JSON.parse(creates[0][5]).bounds).toEqual(paneBoundsForIndex(0));
  });
});

describe("the parent conversation", () => {
  it("is prepended to the task when the spawn asked to inherit it", async () => {
    const { runner: run, ctx, options } = runner({}, { inheritContext: true });
    // The parent's branch, as `buildParentContext()` reads it.
    ctx.sessionManager.getBranch = vi.fn(() => [
      { type: "message", message: { role: "user", content: "we picked the pane path" } },
      { type: "message", message: { role: "assistant", content: [{ type: "text", text: "agreed" }] } },
    ]);

    await run.start(ctx, "Explore", "find the pane", options);

    const prompt = readPromptFile();
    // Byte for byte what the in-process runner would have prompted with: the
    // context, then the task, in that order.
    expect(prompt).toContain("# Parent Conversation Context");
    expect(prompt).toContain("[User]: we picked the pane path");
    expect(prompt).toContain("[Assistant]: agreed");
    expect(prompt.indexOf("we picked the pane path")).toBeLessThan(prompt.indexOf("find the pane"));
  });

  it("stays out of the task when the spawn did not ask for it", async () => {
    const { runner: run, ctx, options } = runner();
    ctx.sessionManager.getBranch = vi.fn(() => [
      { type: "message", message: { role: "user", content: "we picked the pane path" } },
    ]);

    await run.start(ctx, "Explore", "find the pane", options);

    expect(readPromptFile()).toBe("find the pane");
    // Never asked, so never read: the branch walk is not free.
    expect(ctx.sessionManager.getBranch).not.toHaveBeenCalled();
  });
});

describe("a child that writes its session file late", () => {
  it("follows the file that finally appears, so the live view is not left empty", async () => {
    // The session file lands after the 2 s grace window, and the result file
    // after that: discovery on a deadline alone would bind the tail to a path
    // that never exists.
    process.env.STUB_MODE = "slow-start";
    const { runner: run, ctx, options } = runner();

    const result = await run.start(ctx, "Explore", "find the pane", options);

    expect(result.responseText).toBe("the answer");
    // The handle names the child's real file, not the guess.
    expect(result.session.sessionFile.endsWith("_agent-1.jsonl")).toBe(true);
    expect(result.session.sessionFile).toContain(sessionDir);
    expect(existsSync(result.session.sessionFile)).toBe(true);
    // And the tail followed it there: the conversation and the spend are there.
    expect(getAgentConversation(result.session)).toContain("[Assistant]: the answer");
    expect(result.session.getSessionStats()?.tokens.output).toBe(20);
  }, 20_000);
});

describe("a steer that arrives before the child has reported a state", () => {
  it("waits for one instead of refusing a child that is merely still starting", async () => {
    process.env.STUB_MODE = "result-early";
    // Nothing reports a state yet; it starts reporting 300 ms in.
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();
    setTimeout(() => {
      process.env.REX_FAKE_PROGRAM_STATUS = "working";
    }, 300);

    await session.steer("keep going");
    await started;

    const sent = fake.calls().filter((call) => call[0] === "send");
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("keep going");
  });

  it("refuses a state it cannot vouch for, naming it", async () => {
    process.env.STUB_MODE = "result-early";
    // `done` is not blocked, but it is also not taking input: the gate is a
    // whitelist, so anything outside it is refused.
    process.env.REX_FAKE_PROGRAM_STATUS = "done";
    const { runner: run, ctx, options } = runner();

    const started = run.start(ctx, "Explore", "find the pane", options);
    const session = await waitForSession();

    await expect(session.steer("keep going")).rejects.toThrow(/done/);
    expect(fake.calls().some((call) => call[0] === "send")).toBe(false);
    await started;
  });
});
