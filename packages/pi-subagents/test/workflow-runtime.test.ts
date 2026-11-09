import { readFileSync } from "node:fs";
import { Worker } from "node:worker_threads";
import { describe, expect, it, vi } from "vitest";
import type { WorkflowJournalEntry } from "../src/workflow/journal.js";
import { buildPhaseGroups, type WorkflowAgentEntry, type WorkflowEntry } from "../src/workflow/progress.js";
import {
  assertBoundarySafe,
  assertWorkflowArgs,
  type RunWorkflowOptions,
  runWorkflow,
  WORKFLOW_AGENT_CAP,
  WORKFLOW_ITEM_CAP,
  type WorkflowControl,
  type WorkflowHost,
  type WorkflowRunResult,
  type WorkflowSpawnRequest,
  type WorkflowSpawnResult,
  workflowConcurrency,
} from "../src/workflow/runtime.js";

const HEAD = 'export const meta = { name: "probe", description: "a test workflow" };\n';

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

interface Stub {
  host: WorkflowHost;
  calls: WorkflowSpawnRequest[];
  aborted: string[];
}

/**
 * A host that never spawns anything. `reply` sees each request and decides what
 * comes back; the default echoes the prompt so a script can assert plumbing.
 */
function stubHost(
  reply?: (request: WorkflowSpawnRequest) => Promise<WorkflowSpawnResult> | WorkflowSpawnResult,
): Stub {
  const calls: WorkflowSpawnRequest[] = [];
  const aborted: string[] = [];
  return {
    calls,
    aborted,
    host: {
      async spawnAgent(request) {
        calls.push(request);
        return reply ? await reply(request) : { ok: true, text: `ok:${request.prompt}` };
      },
      abortAgent(agentId) {
        aborted.push(agentId);
      },
    },
  };
}

/** Run `body` as a workflow, with `meta` prepended. */
function run(body: string, options: Omit<RunWorkflowOptions, "script">): Promise<WorkflowRunResult> {
  return runWorkflow({ script: HEAD + body, ...options });
}

const agentEntries = (progress: readonly WorkflowEntry[]): WorkflowAgentEntry[] =>
  progress.filter((entry): entry is WorkflowAgentEntry => entry.type === "workflow_agent");

describe("the worker source itself", () => {
  it("parses as JavaScript", async () => {
    // It is a template literal in a .ts file, so tsc never sees the JavaScript
    // inside it: an unescaped backtick, `\n` where `\\n` was meant, or `\"` in a
    // double-quoted string all type-check cleanly and then fail at runtime as
    // "missing ) after argument list" from inside a worker thread. Parsing it
    // here turns a twenty-minute bisect into a red test.
    const { WORKER_SOURCE } = await import("../src/workflow/worker-source.js");
    expect(() => new Function(WORKER_SOURCE)).not.toThrow();
  });

  it("states the stallTimeout ceiling once, from settings", async () => {
    // Two literals that must agree are two literals that can drift: the worker
    // string is a string, so it cannot import the constant — it interpolates it.
    const source = readFileSync(new URL("../src/workflow/worker-source.ts", import.meta.url), "utf8");
    // Both spellings: the repo writes the ceiling as `86_400`, and `\b86400\b`
    // does not match that (`_` is a word character), so the drift this guards
    // against could come back in the repo's own style unnoticed.
    expect(source).not.toMatch(/\b86_?400\b/);
    // Naming the constant proves nothing on its own — the import alone satisfies
    // it. Pin it where it is used: the comparison and the message's bound.
    expect(source).toContain(`stallTimeout > \${STALL_TIMEOUT_SECS_CEILING}`);
    expect(source).toContain(`[0, \${STALL_TIMEOUT_SECS_CEILING}]`);
  });
});

describe("workflowConcurrency", () => {
  it("never returns zero on a small machine", () => {
    // min(16, cpus - 2) alone is 0 here, and a zero-permit semaphore deadlocks
    // before the first agent instead of failing.
    expect(workflowConcurrency(1)).toBe(1);
    expect(workflowConcurrency(2)).toBe(1);
    expect(workflowConcurrency(3)).toBe(1);
  });

  it("leaves two cores free and caps at 16", () => {
    expect(workflowConcurrency(8)).toBe(6);
    expect(workflowConcurrency(18)).toBe(16);
    expect(workflowConcurrency(64)).toBe(16);
  });
});

describe("script globals", () => {
  it("runs a script, returns its value and reports meta", async () => {
    const { host, calls } = stubHost();
    const result = await run('const answer = await agent("hello");\nreturn { answer };', { host });

    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ answer: "ok:hello" });
    expect(result.meta.name).toBe("probe");
    expect(result.agentCount).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0].agentType).toBe("general-purpose");
    expect(calls[0].label).toBe("hello");
  });

  it("carries opts.effort to the spawn request", async () => {
    const { host, calls } = stubHost();
    const result = await run('await agent("deep", { effort: "xhigh" });\nreturn null;', { host });

    expect(result.status).toBe("completed");
    expect(calls[0].effort).toBe("xhigh");
  });

  it("leaves effort unset when the script does not ask for one", async () => {
    // Unset, not defaulted: the agent definition's `thinking` and then the
    // parent's still decide, exactly as they do for `model`.
    const { host, calls } = stubHost();
    await run('await agent("plain");\nreturn null;', { host });

    expect(calls[0].effort).toBeUndefined();
  });

  it("rejects an effort level pi does not have", async () => {
    const { host, calls } = stubHost();
    const result = await run('await agent("a", { effort: "ultra" });\nreturn null;', { host });

    expect(result.status).toBe("failed");
    expect(result.error).toContain("agent() opts.effort must be one of");
    // Rejected at the call, so nothing was spawned at the wrong depth.
    expect(calls).toHaveLength(0);
  });

  it("rejects a stallTimeout that is not a number of seconds in [0, 86400]", async () => {
    // Rejected at the call, like effort: a typo has to stop the script there
    // rather than run the child at a window nobody meant.
    for (const bad of ["-1", '"5"', "86401"]) {
      const { host, calls } = stubHost();
      const result = await run(`await agent("a", { stallTimeout: ${bad} });\nreturn null;`, { host });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("agent() opts.stallTimeout must be");
      expect(calls).toHaveLength(0);
    }
  });

  it("passes args through verbatim and exposes meta to the script", async () => {
    const { host } = stubHost();
    const result = await run("return { got: args, name: meta.name };", {
      host,
      args: { files: ["a.ts", "b.ts"], depth: 2 },
    });
    expect(result.value).toEqual({ got: { files: ["a.ts", "b.ts"], depth: 2 }, name: "probe" });
  });

  it("records phases, logs and console output", async () => {
    const { host } = stubHost();
    const result = await run(
      [
        'phase("Scan");',
        'log("scanned 41 files");',
        'console.log("a", 1);',
        'await agent("one");',
        'phase("Verify");',
        'await agent("two");',
        'await agent("three", { phase: "Extra" });',
        "return null;",
      ].join("\n"),
      { host, concurrency: 4 },
    );

    expect(result.status).toBe("completed");
    expect(result.progress.filter(e => e.type === "workflow_phase")).toEqual([
      { type: "workflow_phase", index: 0, title: "Scan" },
      { type: "workflow_phase", index: 1, title: "Verify" },
      { type: "workflow_phase", index: 2, title: "Extra" },
    ]);
    expect(result.progress.filter(e => e.type === "workflow_log").map(e => e.message)).toEqual([
      "scanned 41 files",
      "a 1",
    ]);

    const byIndex = new Map(agentEntries(result.progress).map(e => [e.index, e]));
    expect(byIndex.get(0)?.phaseIndex).toBe(0);
    expect(byIndex.get(1)?.phaseIndex).toBe(1);
    // An explicit opts.phase files the agent elsewhere without moving the
    // ambient phase for whatever comes next.
    expect(byIndex.get(2)?.phaseIndex).toBe(2);
    expect(byIndex.get(2)?.phaseTitle).toBe("Extra");
  });

  it("reports line numbers that match the script the author wrote", async () => {
    const { host } = stubHost();
    // meta occupies line 1 and the leading newline is line 2, so the Error is
    // constructed on line 3 — the async wrapper the worker compiles must not
    // shift that.
    const result = await run('\nconst here = new Error("x").stack;\nreturn here;', { host });
    expect(result.value).toContain("workflow.js:3:");
  });

  it("maps a failed agent to null rather than throwing", async () => {
    const { host } = stubHost(request =>
      request.prompt === "bad" ? { ok: false, error: "child exploded" } : { ok: true, text: "fine" },
    );
    const result = await run('return [await agent("bad"), await agent("good")];', { host });

    expect(result.status).toBe("completed");
    expect(result.value).toEqual([null, "fine"]);
    const failed = agentEntries(result.progress).find(e => e.state === "error");
    expect(failed?.error).toBe("child exploded");
  });
});

describe("parallel", () => {
  it("is a barrier and folds a throwing thunk to null", async () => {
    const { host } = stubHost(async request => {
      if (request.prompt === "slow") await sleep(60);
      return { ok: true, text: `ok:${request.prompt}` };
    });

    const result = await run(
      [
        "const order = [];",
        "const values = await parallel([",
        '  async () => { const r = await agent("fast"); order.push("fast"); return r; },',
        '  async () => { throw new Error("thunk exploded"); },',
        '  async () => { const r = await agent("slow"); order.push("slow"); return r; },',
        "]);",
        'order.push("after");',
        "return { values, order };",
      ].join("\n"),
      { host, concurrency: 4 },
    );

    expect(result.status).toBe("completed");
    const value = result.value as { values: (string | null)[]; order: string[] };
    // The thrown thunk becomes null; its siblings are untouched.
    expect(value.values).toEqual(["ok:fast", null, "ok:slow"]);
    // "after" last is the barrier: nothing past the await runs early.
    expect(value.order).toEqual(["fast", "slow", "after"]);
  });

  it("rejects more items than the cap allows", async () => {
    const { host } = stubHost();
    const result = await run("return await parallel(new Array(9).fill(async () => 1));", {
      host,
      itemCap: 8,
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("9 items, over the limit of 8");
  });

  it("defaults the item cap to 4096", () => {
    expect(WORKFLOW_ITEM_CAP).toBe(4096);
  });
});

describe("pipeline", () => {
  it("overlaps stages — item A reaches stage 2 before item B leaves stage 1", async () => {
    // The whole reason pipeline exists. With a barrier between stages, B's slow
    // stage-1 agent would hold A out of stage 2.
    const { host } = stubHost(async request => {
      if (request.prompt === "s1:B") await sleep(80);
      return { ok: true, text: `ok:${request.prompt}` };
    });

    const result = await run(
      [
        "const order = [];",
        'const out = await pipeline(["A", "B"],',
        '  async (value) => { await agent("s1:" + value); order.push("s1-out:" + value); return value; },',
        '  async (value, item, index) => { order.push("s2-in:" + item + ":" + index); return value + "!"; },',
        ");",
        "return { order, out };",
      ].join("\n"),
      { host, concurrency: 4 },
    );

    expect(result.status).toBe("completed");
    const value = result.value as { order: string[]; out: string[] };
    expect(value.out).toEqual(["A!", "B!"]);
    expect(value.order.indexOf("s2-in:A:0")).toBeGreaterThanOrEqual(0);
    expect(value.order.indexOf("s1-out:B")).toBeGreaterThanOrEqual(0);
    expect(value.order.indexOf("s2-in:A:0")).toBeLessThan(value.order.indexOf("s1-out:B"));
    expect(value.order).toEqual(["s1-out:A", "s2-in:A:0", "s1-out:B", "s2-in:B:1"]);
  });

  it("hands every stage (previous, original, index)", async () => {
    const { host } = stubHost();
    const result = await run(
      [
        'return await pipeline(["x", "y"],',
        "  async (value) => value.toUpperCase(),",
        "  async (value, item, index) => [value, item, index].join(\"/\"),",
        ");",
      ].join("\n"),
      { host },
    );
    expect(result.value).toEqual(["X/x/0", "Y/y/1"]);
  });

  it("drops a throwing item to null without touching its siblings", async () => {
    const { host } = stubHost();
    const result = await run(
      [
        'return await pipeline(["keep", "drop"],',
        '  async (value) => { if (value === "drop") throw new Error("stage failed"); return value; },',
        '  async (value) => value + ":done",',
        ");",
      ].join("\n"),
      { host },
    );
    expect(result.value).toEqual(["keep:done", null]);
  });

  it("rejects more items than the cap allows", async () => {
    const { host } = stubHost();
    const result = await run("return await pipeline(new Array(5).fill(1), async v => v);", {
      host,
      itemCap: 4,
    });
    expect(result.status).toBe("failed");
    expect(result.error).toContain("over the limit of 4");
  });
});

describe("semaphore", () => {
  it("never exceeds the configured concurrency under a large fan-out", async () => {
    let active = 0;
    let peak = 0;
    const { host } = stubHost(async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(5);
      active--;
      return { ok: true, text: "done" };
    });

    const result = await run(
      'return (await parallel(new Array(24).fill(0).map((_, i) => () => agent("a" + i)))).length;',
      { host, concurrency: 3 },
    );

    expect(result.status).toBe("completed");
    expect(result.value).toBe(24);
    expect(peak).toBe(3);
  });

  it("holds the cap when fresh agents arrive while others are still queued", async () => {
    // A pipeline whose stages both spawn: stage-2 agents ask for a slot long
    // after the stage-1 fan-out queued up, so a permit that is released rather
    // than handed straight to a waiter lets the pool overfill.
    let active = 0;
    let peak = 0;
    const { host } = stubHost(async () => {
      active++;
      peak = Math.max(peak, active);
      await sleep(5);
      active--;
      return { ok: true, text: "done" };
    });

    const result = await run(
      [
        "return (await pipeline([0, 1, 2, 3, 4, 5],",
        '  async (item) => await agent("s1:" + item),',
        '  async (previous, item) => await agent("s2:" + item),',
        ")).length;",
      ].join("\n"),
      { host, concurrency: 2 },
    );

    expect(result.status).toBe("completed");
    expect(result.value).toBe(6);
    expect(peak).toBe(2);
  });

  it("queues agents it cannot start yet", async () => {
    const { host } = stubHost(async () => {
      await sleep(10);
      return { ok: true, text: "done" };
    });
    const result = await run(
      'return (await parallel(new Array(4).fill(0).map((_, i) => () => agent("a" + i)))).length;',
      { host, concurrency: 1 },
    );
    const queuedOnly = agentEntries(result.progress).filter(e => e.queuedAt != null && e.startedAt == null);
    expect(queuedOnly.length).toBeGreaterThan(0);
  });
});

describe("determinism prelude", () => {
  it("makes Date.now, new Date() and Math.random throw with guidance", async () => {
    const { host } = stubHost();
    const result = await run(
      [
        "const messages = [];",
        "const capture = (fn) => { try { fn(); messages.push(null); } catch (error) { messages.push(error.message); } };",
        "capture(() => Date.now());",
        "capture(() => new Date());",
        "capture(() => Math.random());",
        "return { messages, stamped: new Date(0).getTime() };",
      ].join("\n"),
      { host },
    );

    expect(result.status).toBe("completed");
    const value = result.value as { messages: string[]; stamped: number };
    expect(value.messages).toHaveLength(3);
    for (const message of value.messages) {
      expect(message).toContain("unavailable in workflow scripts (breaks resume)");
      expect(message).toContain(
        "Stamp results after the workflow returns, or pass timestamps via `args`.",
      );
    }
    expect(value.messages[0]).toContain("Date.now()");
    expect(value.messages[1]).toContain("new Date()");
    expect(value.messages[2]).toContain("Math.random()");
    // An explicit timestamp still works — only the clock reads are blocked.
    expect(value.stamped).toBe(0);
  });

  it("blocks code generation from strings", async () => {
    const { host } = stubHost();
    const result = await run(
      [
        "const seen = [];",
        'const capture = (fn) => { try { fn(); seen.push("no-throw"); } catch (error) { seen.push(error.name + ":" + (error instanceof EvalError)); } };',
        'capture(() => eval("1"));',
        'capture(() => Function("return 1"));',
        "return seen;",
      ].join("\n"),
      { host },
    );
    expect(result.value).toEqual(["EvalError:true", "EvalError:true"]);
  });
});

describe("the JSON boundary", () => {
  const cases: [string, string, string][] = [
    ["a cycle", "const a = {}; a.self = a; return a;", "a circular structure"],
    ["a BigInt", "return { n: 1n };", "a BigInt"],
    ["a function", "return () => 1;", "a function"],
    ["a Map", "return new Map();", "a non-plain object"],
    ["a sparse array", "const a = []; a[2] = 1; return a;", "a sparse array"],
    ["NaN", "return { n: 0 / 0 };", "a non-finite number"],
  ];

  for (const [name, body, expected] of cases) {
    it(`rejects ${name} on the way out`, async () => {
      const { host } = stubHost();
      const result = await run(body, { host });
      expect(result.status).toBe("failed");
      expect(result.error).toContain(expected);
      expect(result.error).toContain("across the workflow VM boundary");
    });
  }

  it("rejects args that cannot cross, before the worker starts", async () => {
    const { host } = stubHost();
    await expect(run("return 1;", { host, args: { when: new Date(0) } })).rejects.toThrow(
      /across the workflow VM boundary/,
    );
  });

  it("rejects a scalar args before the worker starts", async () => {
    const { host } = stubHost();
    await expect(run("return 1;", { host, args: '{"base":"c311606"}' })).rejects.toThrow(
      /Workflow `args` must be an object or an array, not string/,
    );
  });

  it("accepts an object, an array and undefined, and rejects every scalar", () => {
    expect(() => assertWorkflowArgs(undefined)).not.toThrow();
    expect(() => assertWorkflowArgs({ root: "src/" })).not.toThrow();
    expect(() => assertWorkflowArgs(["a.ts", "b.ts"])).not.toThrow();
    expect(() => assertWorkflowArgs('{"root":"src/"}')).toThrow(/not string/);
    expect(() => assertWorkflowArgs('{"root":"src/"}')).toThrow(/not a JSON-encoded string/);
    expect(() => assertWorkflowArgs(7)).toThrow(/not number/);
    expect(() => assertWorkflowArgs(true)).toThrow(/not boolean/);
    expect(() => assertWorkflowArgs(null)).toThrow(/not null/);
  });

  it("accepts plain JSON in both directions", () => {
    expect(() => assertBoundarySafe({ a: [1, "two", null, { b: true }] }, "args")).not.toThrow();
    expect(() => assertBoundarySafe(undefined, "args")).not.toThrow();
  });
});

describe("caps and validation", () => {
  it("defaults the agent cap to 1000", () => {
    expect(WORKFLOW_AGENT_CAP).toBe(1000);
  });

  it("fails the run when the agent cap is hit, rather than returning null", async () => {
    const { host, calls } = stubHost();
    const result = await run(
      'const seen = []; for (let i = 0; i < 4; i++) seen.push(await agent("a" + i)); return seen;',
      { host, agentCap: 2 },
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("cap of 2 agents");
    expect(calls).toHaveLength(2);
  });

  it("does not let parallel swallow a cap breach into a null", async () => {
    const { host } = stubHost();
    const result = await run(
      'return await parallel([() => agent("a"), () => agent("b"), () => agent("c")]);',
      { host, agentCap: 1, concurrency: 1 },
    );
    expect(result.status).toBe("failed");
    expect(result.error).toContain("cap of 1 agents");
  });

  it("rejects a script with control characters", async () => {
    const { host } = stubHost();
    await expect(runWorkflow({ script: `${HEAD}return "a\u0007b";`, host })).rejects.toThrow(
      /control characters/,
    );
  });

  it("rejects a script over the size limit", async () => {
    const { host } = stubHost();
    const script = HEAD + `return "${"x".repeat(600_000)}";`;
    await expect(runWorkflow({ script, host })).rejects.toThrow(/over the limit of 524288/);
  });

  it("rejects a script with no meta block", async () => {
    const { host } = stubHost();
    await expect(runWorkflow({ script: "return 1;", host })).rejects.toThrow(/must begin with/);
  });

  it("reports a script that throws as a failed run", async () => {
    const { host } = stubHost();
    const result = await run('throw new Error("script blew up");', { host });
    expect(result.status).toBe("failed");
    expect(result.error).toBe("script blew up");
  });
});

describe("abort", () => {
  it("terminates the run and aborts every in-flight child", async () => {
    const controller = new AbortController();
    const { host, aborted } = stubHost(() => new Promise<WorkflowSpawnResult>(() => {}));

    let started = () => {};
    const running = new Promise<void>(resolve => {
      started = resolve;
    });

    const promise = run('await agent("hangs forever");\nreturn "unreachable";', {
      host,
      signal: controller.signal,
      onProgress(entries) {
        if (entries.some(e => e.type === "workflow_agent" && e.startedAt != null)) started();
      },
    });

    await running;
    controller.abort();
    const result = await promise;

    expect(result.status).toBe("killed");
    expect(result.error).toBe("Workflow aborted.");
    expect(aborted).toEqual(["wf-agent-0"]);
  });

  // #168 in a workflow: a row must name the model the child ACTUALLY ran on, not
  // the string the script asked for. The correction has to land while the agent
  // is still running — waiting for the spawn to resolve would leave an
  // inherited-model row blank for the whole run, which is the complaint itself.
  describe("effective configuration reported mid-run", () => {
    const rowsFor = (seen: WorkflowEntry[][], index: number): WorkflowAgentEntry[] =>
      seen.flat().filter((e): e is WorkflowAgentEntry => e.type === "workflow_agent" && e.index === index);

    it("replaces the requested model with the effective one, before the agent settles", async () => {
      const seen: WorkflowEntry[][] = [];
      const host = {
        async spawnAgent(request: any) {
          // Exactly where the real host fires it: the child's session now exists.
          request.onResolved?.({ modelName: "haiku 4.5", modelId: "anthropic/claude-haiku-4-5" });
          return { ok: true, text: "done", outputTokens: 1 };
        },
        abortAgent() {},
      };

      const result = await run('return await agent("go", { model: "haiku" });', {
        host,
        onProgress(entries) { seen.push([...entries]); },
      });
      expect(result.status).toBe("completed");

      const rows = rowsFor(seen, 0);
      // The fuzzy request is what the row starts with...
      expect(rows[0]?.model).toBe("haiku");
      // ...and the resolved id is what it ends with, on a row still running.
      const corrected = rows.find(r => r.model === "haiku 4.5");
      expect(corrected).toBeDefined();
      expect(corrected?.state).not.toBe("done");
      expect(corrected?.modelId).toBe("anthropic/claude-haiku-4-5");
      // The settle path spreads the same object, so it carries them too.
      expect(rows.at(-1)?.model).toBe("haiku 4.5");
    });

    it("fills in a row for an agent that named no model at all", async () => {
      const seen: WorkflowEntry[][] = [];
      const host = {
        async spawnAgent(request: any) {
          request.onResolved?.({ modelName: "sonnet 4.6", thinking: "high" });
          return { ok: true, text: "done", outputTokens: 1 };
        },
        abortAgent() {},
      };

      await run('return await agent("go");', { host, onProgress(e) { seen.push([...e]); } });

      const rows = rowsFor(seen, 0);
      // The inherited case: blank before, named after. This is the one #168 was
      // filed about, and the one a settle-time-only fix would never reach.
      expect(rows[0]?.model).toBeUndefined();
      expect(rows.at(-1)?.model).toBe("sonnet 4.6");
      expect(rows.at(-1)?.thinking).toBe("high");
    });

    it("carries the request forward when it was not honoured (#182)", async () => {
      const seen: WorkflowEntry[][] = [];
      const host = {
        async spawnAgent(request: any) {
          request.onResolved?.({ modelName: "haiku 4.5", thinking: "low", requestedThinking: "max" });
          return { ok: true, text: "done", outputTokens: 1 };
        },
        abortAgent() {},
      };

      await run('return await agent("go", { effort: "max" });', { host, onProgress(e) { seen.push([...e]); } });

      const last = rowsFor(seen, 0).at(-1);
      expect(last?.thinking).toBe("low");
      expect(last?.requestedThinking).toBe("max");
    });

    it("keeps a resumed row saying what the row it continues said", async () => {
      // CompletedChild's own contract: "the progress entry has to show the same
      // thing the first entry showed". A resumed call never goes through
      // spawnAgent, so without reporting on the resume path too the continuation
      // of a child would fall back to the model the script asked for.
      const seen: WorkflowEntry[][] = [];
      const host = {
        async spawnAgent(request: any) {
          request.onResolved?.({ modelName: "haiku 4.5" });
          return { ok: true, text: "first", outputTokens: 1 };
        },
        async resumeAgent(_id: string, _prompt: string, onResolved?: (i: any) => void) {
          onResolved?.({ modelName: "haiku 4.5" });
          return { ok: true, text: "second", outputTokens: 1 };
        },
        abortAgent() {},
      };

      const result = await run(
        'await agent("go", { label: "impl", model: "haiku" });\nreturn await agent("again", { resume: "impl" });',
        { host, onProgress(e) { seen.push([...e]); } },
      );
      expect(result.status).toBe("completed");

      // Index 1 is the resumed call — the same child, so the same label.
      expect(rowsFor(seen, 1).at(-1)?.model).toBe("haiku 4.5");
    });

    it("ignores a report that arrives after the agent settled", async () => {
      // The emit carries `base.state`, which is still "start" — so a late report
      // would revert a finished row to running under last-write-wins.
      const seen: WorkflowEntry[][] = [];
      let late: (() => void) | undefined;
      const host = {
        async spawnAgent(request: any) {
          late = () => request.onResolved?.({ modelName: "too late" });
          return { ok: true, text: "done", outputTokens: 1 };
        },
        abortAgent() {},
      };

      const result = await run('return await agent("go");', { host, onProgress(e) { seen.push([...e]); } });
      late?.();

      expect(result.status).toBe("completed");
      const rows = rowsFor(seen, 0);
      expect(rows.at(-1)?.state).toBe("done");
      expect(rows.some(r => r.model === "too late")).toBe(false);
    });

    it("leaves the row alone when the host reports nothing", async () => {
      // `onResolved` is optional; a host that never calls it must not blank the
      // requested values the row already had.
      const seen: WorkflowEntry[][] = [];
      const { host } = stubHost();

      await run('return await agent("go", { model: "haiku" });', { host, onProgress(e) { seen.push([...e]); } });

      expect(rowsFor(seen, 0).at(-1)?.model).toBe("haiku");
    });
  });

  it("settles a script that never yields", async () => {
    const controller = new AbortController();
    const { host } = stubHost();

    let spinning = () => {};
    const running = new Promise<void>(resolve => {
      spinning = resolve;
    });

    // The agent call is the last thing the worker's event loop gets to do — the
    // loop below never yields, so nothing scheduled after it would ever run.
    const promise = run('await agent("start");\nfor (;;) {}', {
      host,
      signal: controller.signal,
      onProgress(entries) {
        if (entries.some(e => e.type === "workflow_agent" && e.state === "done")) spinning();
      },
    });

    await running;
    const baseline = process.cpuUsage();
    controller.abort();
    // Only terminate() can stop a synchronous loop; an in-process vm timeout
    // cannot, which is why the script runs on its own thread.
    expect((await promise).status).toBe("killed");

    // And the thread really is gone, not merely detached: cpuUsage() covers
    // every thread in the process, so a worker still spinning on `for (;;)`
    // would burn most of this window.
    await sleep(250);
    const spent = process.cpuUsage(baseline);
    expect((spent.user + spent.system) / 1000).toBeLessThan(150);
  });

  it("settles immediately when the signal is already aborted", async () => {
    const { host, calls } = stubHost();
    const result = await run('await agent("never");', { host, signal: AbortSignal.abort() });
    expect(result.status).toBe("killed");
    expect(calls).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------------- *
 * Live control — pause, skip, retry
 * ------------------------------------------------------------------------- */

describe("run control", () => {
  /** A host whose children hang until the test lets them go, or are aborted. */
  function controllableHost() {
    const started: string[] = [];
    const aborted: string[] = [];
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    const host: WorkflowHost = {
      spawnAgent(request) {
        started.push(request.agentId);
        return new Promise<WorkflowSpawnResult>(resolve => {
          release.set(request.agentId, resolve);
        });
      },
      abortAgent(agentId) {
        aborted.push(agentId);
        // What the real host does: the child is stopped, and a stopped child
        // comes back as a skipped result rather than a failure.
        release.get(agentId)?.({ ok: false, skipped: true, error: "Stopped." });
      },
    };
    return {
      host,
      started: () => started,
      aborted: () => aborted,
      finish: (agentId: string, text: string) => release.get(agentId)?.({ ok: true, text }),
    };
  }

  /** Wait until `predicate` holds, so a test never races the worker thread. */
  async function until(predicate: () => boolean, what: string): Promise<void> {
    for (let i = 0; i < 400; i++) {
      if (predicate()) return;
      await sleep(5);
    }
    throw new Error(`timed out waiting for ${what}`);
  }

  it("stops starting agents while paused, and starts them again on resume", async () => {
    const stub = controllableHost();
    let control: WorkflowControl | undefined;
    const done = run(
      "const a = await agent('one'); const b = await agent('two'); return [a, b].join('|');",
      {
        host: stub.host,
        concurrency: 4,
        onControl: c => { control = c; },
      },
    );

    await until(() => stub.started().length === 1, "the first agent to start");
    control?.pause();
    expect(control?.isPaused()).toBe(true);
    stub.finish("wf-agent-0", "first");

    // The second call is held at the gate — it must not reach the host.
    await sleep(60);
    expect(stub.started()).toEqual(["wf-agent-0"]);

    control?.resume();
    await until(() => stub.started().length === 2, "the second agent to start");
    stub.finish("wf-agent-1", "second");

    expect((await done).value).toBe("first|second");
  });

  it("skips a running agent, so its call returns null", async () => {
    const stub = controllableHost();
    let control: WorkflowControl | undefined;
    const done = run("return await agent('one');", {
      host: stub.host,
      onControl: c => { control = c; },
    });

    await until(() => stub.started().length === 1, "the agent to start");
    expect(control?.skip(0)).toBe(true);

    const result = await done;
    expect(stub.aborted()).toEqual(["wf-agent-0"]);
    expect(result.value).toBeNull();
    expect(agentEntries(result.progress).at(-1)).toMatchObject({ state: "error", skipped: true });
  });

  it("skips an agent held at a pause without waiting for the resume", async () => {
    const stub = controllableHost();
    let control: WorkflowControl | undefined;
    const done = run(
      "const a = await agent('one'); const b = await agent('two'); return JSON.stringify([a, b]);",
      { host: stub.host, onControl: c => { control = c; } },
    );

    await until(() => stub.started().length === 1, "the first agent to start");
    control?.pause();
    stub.finish("wf-agent-0", "first");
    await until(() => control?.skip(1) === true, "the second call to reach the gate");

    const result = await done;
    // Never handed to the host at all, and the script saw a null for it.
    expect(stub.started()).toEqual(["wf-agent-0"]);
    expect(result.value).toBe('["first",null]');
  });

  it("retries a running agent into the same call", async () => {
    const stub = controllableHost();
    let control: WorkflowControl | undefined;
    const done = run("return await agent('one');", {
      host: stub.host,
      onControl: c => { control = c; },
    });

    await until(() => stub.started().length === 1, "the first attempt to start");
    expect(control?.retry(0)).toBe(true);

    // Same call, run again — the script is still awaiting it, which is the only
    // reason a retry can deliver anything.
    await until(() => stub.started().length === 2, "the second attempt to start");
    stub.finish("wf-agent-0", "second time lucky");

    const result = await done;
    expect(result.value).toBe("second time lucky");
    expect(agentEntries(result.progress).at(-1)).toMatchObject({
      state: "done",
      attempt: 2,
      lastAttemptReason: "user-retry",
    });
  });

  it("refuses to act on an agent that is not live", async () => {
    const stub = controllableHost();
    let control: WorkflowControl | undefined;
    const done = run("return await agent('one');", {
      host: stub.host,
      onControl: c => { control = c; },
    });

    await until(() => stub.started().length === 1, "the agent to start");
    // Nothing at index 9, and a retry needs a child to stop.
    expect(control?.skip(9)).toBe(false);
    expect(control?.retry(9)).toBe(false);

    stub.finish("wf-agent-0", "done");
    await done;
    // Settled: its value is already the script's, so there is nothing to redo.
    expect(control?.skip(0)).toBe(false);
    expect(control?.retry(0)).toBe(false);
  });

  it("does not leave an agent parked when a paused run is aborted", async () => {
    const stub = controllableHost();
    const abort = new AbortController();
    let control: WorkflowControl | undefined;
    const done = run(
      "const a = await agent('one'); return await agent('two');",
      { host: stub.host, signal: abort.signal, onControl: c => { control = c; } },
    );

    await until(() => stub.started().length === 1, "the first agent to start");
    control?.pause();
    stub.finish("wf-agent-0", "first");
    await sleep(40);

    abort.abort();
    // Resolves at all: a held agent must not outlive the run it belongs to.
    expect((await done).status).toBe("killed");
  });
});

describe("pause and the concurrency limit", () => {
  /** A host whose children hang until the test lets them go. */
  function holdingHost() {
    const started: string[] = [];
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    const host: WorkflowHost = {
      spawnAgent(request) {
        started.push(request.agentId);
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        release.get(agentId)?.({ ok: false, skipped: true, error: "Stopped." });
      },
    };
    return { host, started: () => started, finish: (id: string, text: string) => release.get(id)?.({ ok: true, text }) };
  }

  it("holds back an agent that was already queued behind the limit", async () => {
    // The gate is before the semaphore, so an agent waiting for a permit when
    // the pause lands never passed it. Without a second look after the permit
    // arrives, a pause leaks exactly as many agents as happened to be queued.
    const stub = holdingHost();
    let control: WorkflowControl | undefined;
    const done = run(
      "const r = await parallel([() => agent('a'), () => agent('b')]); return JSON.stringify(r);",
      { host: stub.host, concurrency: 1, onControl: c => { control = c; } },
    );

    // One permit, so 'a' runs and 'b' is queued behind it.
    for (let i = 0; i < 40 && stub.started().length < 1; i++) await sleep(5);
    expect(stub.started()).toEqual(["wf-agent-0"]);

    control?.pause();
    stub.finish("wf-agent-0", "first");
    await sleep(80);
    // The freed permit must not start 'b' — the run is paused.
    expect(stub.started()).toEqual(["wf-agent-0"]);

    control?.resume();
    for (let i = 0; i < 40 && stub.started().length < 2; i++) await sleep(5);
    stub.finish("wf-agent-1", "second");
    expect((await done).value).toBe('["first","second"]');
  });
});

/* ------------------------------------------------------------------------- *
 * Scripts written for Claude Code
 * ------------------------------------------------------------------------- */

describe("Claude Code option compatibility", () => {
  it("names a misspelt option rather than ignoring it", async () => {
    const stub = stubHost();
    const result = await run("return await agent('go', { agenttype: 'Explore' });", { host: stub.host });

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/agenttype/);
    expect(result.error).toMatch(/agentType/);
  });

  it("accepts every option a Claude Code script actually uses", async () => {
    const stub = stubHost();
    const result = await run(
      "return await agent('go', { label: 'L', phase: 'P', agentType: 'general-purpose', model: 'haiku', effort: 'high', isolation: 'worktree' });",
      { host: stub.host },
    );

    expect(result.status).toBe("completed");
    expect(stub.calls[0]).toMatchObject({ label: "L", agentType: "general-purpose", effort: "high" });
  });

  it("accepts the documented isolation value and the pre-0.5 spelling alike", async () => {
    // The tool description teaches `isolation: 'workspace'`, so a workflow
    // script that follows it must isolate. `'worktree'` is still honoured, because
    // scripts written before the rename carry it.
    const documented = stubHost();
    const current = await run(
      "return await agent('go', { isolation: 'workspace' });",
      { host: documented.host },
    );
    expect(current.status).toBe("completed");
    expect(documented.calls[0]).toMatchObject({ isolation: "workspace" });

    const legacy = stubHost();
    const old = await run("return await agent('go', { isolation: 'worktree' });", { host: legacy.host });
    expect(old.status).toBe("completed");
    expect(legacy.calls[0]).toMatchObject({ isolation: "workspace" });
  });

  it("names the isolation values when a script asks for an unknown one", async () => {
    const result = await run("return await agent('go', { isolation: 'sandbox' });", { host: stubHost().host });

    expect(result.status).toBe("failed");
    expect(result.error).toContain('agent() opts.isolation must be "workspace"');
  });

  it("passes each pipeline stage (previous, item, index), as Claude Code does", async () => {
    const result = await run(
      "return JSON.stringify(await pipeline(['a','b'], (p, item, i) => item + i, (p, item, i) => p + '/' + item + i));",
      { host: stubHost().host },
    );

    expect(result.value).toBe('["a0/a0","b1/b1"]');
  });
});

/* ------------------------------------------------------------------------- *
 * budget
 * ------------------------------------------------------------------------- */

describe("the budget global", () => {
  it("reports no target, because pi has none to report", () => {
    // Claude Code sets `budget.total` from a "+500k" directive. pi has no such
    // directive, so "no target set" is not a gap here — it is the permanent
    // correct answer, and it is the state every documented guard is written
    // against.
    // Asserted as booleans, not through JSON: `JSON.stringify(Infinity)` is
    // "null", which would pass this test for a `remaining()` that returned null.
    return run(
      "return JSON.stringify({ noTarget: budget.total === null, unbounded: budget.remaining() === Infinity, spent: budget.spent() });",
      { host: stubHost().host },
    ).then(result => {
      expect(result.status).toBe("completed");
      expect(JSON.parse(result.value as string)).toEqual({ noTarget: true, unbounded: true, spent: 0 });
    });
  });

  it("counts the output tokens of settled agents, and only those", () => {
    // Claude Code's budget counts *output* tokens. `getLifetimeTotal` sums
    // input + output + cacheWrite, so reusing it here would over-report by an
    // order of magnitude on a cache-heavy run.
    const stub = stubHost(() => ({ ok: true, text: "x", tokens: 9_000, outputTokens: 300 }));
    return run("await agent('a'); await agent('b'); return budget.spent();", {
      host: stub.host,
    }).then(result => {
      expect(result.value).toBe(600);
    });
  });

  it("runs Claude Code's loop-until-budget pattern verbatim", () => {
    // Copied from the Workflow tool description. With no target the loop must
    // not execute — `budget.total` is the guard, exactly as written there.
    const stub = stubHost();
    return run(
      "const found = [];\n"
        + "while (budget.total && budget.remaining() > 50_000) { found.push(await agent('find')); }\n"
        + "return found.length;",
      { host: stub.host },
    ).then(result => {
      expect(result.status).toBe("completed");
      expect(result.value).toBe(0);
      expect(stub.calls).toHaveLength(0);
    });
  });

  it("runs Claude Code's static-scaling pattern verbatim", () => {
    return run("return budget.total ? Math.floor(budget.total / 100_000) : 5;", {
      host: stubHost().host,
    }).then(result => {
      expect(result.value).toBe(5);
    });
  });
});

/* ------------------------------------------------------------------------- *
 * agent({ schema })
 * ------------------------------------------------------------------------- */

describe("structured output", () => {
  const FINDINGS = {
    type: "object",
    properties: { findings: { type: "array", items: { type: "string" } } },
    required: ["findings"],
  };
  const schemaLiteral = JSON.stringify(FINDINGS);

  it("hands the script an object, not a string", async () => {
    // The whole point of the option. `instanceof` is the assertion that matters:
    // it only holds if the value was parsed *inside* the script's own realm.
    const stub = stubHost(() => ({ ok: true, text: '{"findings":["a","b"]}' }));
    const result = await run(
      `const r = await agent('go', { schema: ${schemaLiteral} });\n`
        + "return JSON.stringify([typeof r, r instanceof Object, r.findings instanceof Array, r.findings.length]);",
      { host: stub.host },
    );

    expect(result.status).toBe("completed");
    expect(JSON.parse(result.value as string)).toEqual(["object", true, true, 2]);
  });

  it("passes the compiled schema to the host", async () => {
    const stub = stubHost(() => ({ ok: true, text: '{"findings":[]}' }));
    await run(`return await agent('go', { schema: ${schemaLiteral} });`, { host: stub.host });

    expect(stub.calls[0].schema).toBeDefined();
    expect(stub.calls[0].schema?.schema).toEqual(FINDINGS);
  });

  it("fails the call when the host returns prose instead", async () => {
    // A host that ignores `schema` must fail loudly. The runtime is the one
    // place that can promise the script the shape it asked for.
    const stub = stubHost(() => ({ ok: true, text: "I found two things." }));
    const result = await run(
      `const r = await agent('go', { schema: ${schemaLiteral} });\nreturn r === null;`,
      { host: stub.host },
    );

    expect(result.value).toBe(true);
    expect(agentEntries(result.progress).at(-1)).toMatchObject({ state: "error" });
    expect(String(agentEntries(result.progress).at(-1)?.error)).toMatch(/not JSON|did not match/);
  });

  it("fails the call when the answer parses but does not match", async () => {
    const stub = stubHost(() => ({ ok: true, text: '{"wrong":1}' }));
    const result = await run(
      `const r = await agent('go', { schema: ${schemaLiteral} });\nreturn r === null;`,
      { host: stub.host },
    );

    expect(result.value).toBe(true);
    expect(String(agentEntries(result.progress).at(-1)?.error)).toMatch(/findings/);
  });

  it("rejects a schema that cannot be one, before spending a model call", async () => {
    for (const bad of ["5", "'x'", "[]", "{ type: 'array' }"]) {
      const stub = stubHost();
      const result = await run(`return await agent('go', { schema: ${bad} });`, { host: stub.host });
      expect(result.status, `schema ${bad}`).toBe("failed");
      expect(result.error).toMatch(/schema/);
      expect(stub.calls, `schema ${bad}`).toHaveLength(0);
    }
  });

  it("refuses schema together with resume", async () => {
    // A resumed child re-prompts a session whose tool set was fixed when it
    // started, so it has no StructuredOutput tool to answer through.
    const stub = stubHost();
    const result = await run(
      "await agent('first', { label: 'a' });\n"
        + `return await agent('again', { resume: 'a', schema: ${schemaLiteral} });`,
      { host: stub.host },
    );

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/mutually exclusive/);
  });

  it("gives a schema call its own journal key", async () => {
    const plain: WorkflowJournalEntry[] = [];
    await run("return await agent('go');", {
      host: stubHost().host,
      journal: { append: entry => plain.push(entry) },
    });

    const schemad: WorkflowJournalEntry[] = [];
    await run(`return await agent('go', { schema: ${schemaLiteral} });`, {
      host: stubHost(() => ({ ok: true, text: '{"findings":[]}' })).host,
      journal: { append: entry => schemad.push(entry) },
    });

    // Same prompt, different contract — a resume must not replay one as the other.
    expect(schemad[0].key).not.toBe(plain[0].key);
  });

  it("declines a replayed answer that no longer matches", async () => {
    // The key covers a schema that changed; this covers a journal that was
    // edited, or torn mid-write. Either would hand the script a null from an
    // entry the journal claims succeeded.
    const stub = stubHost(() => ({ ok: true, text: '{"findings":["fresh"]}' }));
    const stale: WorkflowJournalEntry[] = [];
    await run(`return await agent('go', { schema: ${schemaLiteral} });`, {
      host: stubHost(() => ({ ok: true, text: '{"findings":["old"]}' })).host,
      journal: { append: entry => stale.push(entry) },
    });
    stale[0] = { ...stale[0], text: "not json at all" };

    const result = await run(`return (await agent('go', { schema: ${schemaLiteral} })).findings[0];`, {
      host: stub.host,
      journal: { entries: stale },
    });

    expect(result.value).toBe("fresh");
    expect(result.replayedCount).toBe(0);
    expect(stub.calls).toHaveLength(1);
  });
});

/* ------------------------------------------------------------------------- *
 * nested workflow()
 * ------------------------------------------------------------------------- */

describe("nested workflow()", () => {
  /** A stub host that also serves saved workflows out of a map. */
  function nestingHost(
    library: Record<string, string>,
    reply?: (request: WorkflowSpawnRequest) => WorkflowSpawnResult,
  ) {
    const stub = stubHost(reply);
    const asked: unknown[] = [];
    return {
      calls: stub.calls,
      aborted: stub.aborted,
      asked,
      host: {
        ...stub.host,
        loadWorkflow(ref: { name?: string; scriptPath?: string }) {
          asked.push(ref);
          const script = ref.name !== undefined ? library[ref.name] : undefined;
          return script !== undefined
            ? { ok: true as const, script }
            : { ok: false as const, message: `No saved workflow named "${ref.name}".` };
        },
      } satisfies WorkflowHost,
    };
  }

  const child = (name: string, body: string) =>
    `export const meta = { name: "${name}", description: "d" };\n${body}\n`;

  it("runs the child and returns its value", async () => {
    const stub = nestingHost({ audit: child("audit", "return 'from the child';") });
    const result = await run("return await workflow('audit');", { host: stub.host });

    expect(result.status).toBe("completed");
    expect(result.value).toBe("from the child");
    expect(stub.asked).toEqual([{ name: "audit" }]);
  });

  it("passes args and exposes the child's own meta", async () => {
    const stub = nestingHost({
      audit: child("audit", "return JSON.stringify([args.n, meta.name]);"),
    });
    const result = await run("return await workflow('audit', { n: 7 });", { host: stub.host });

    expect(JSON.parse(result.value as string)).toEqual([7, "audit"]);
  });

  it("rejects every scalar at the nested boundary, naming the child", async () => {
    const cases: [string, string][] = [
      ["'plain string'", "not string"],
      ["null", "not null"],
      ["7", "not number"],
      ["true", "not boolean"],
    ];
    for (const [literal, expected] of cases) {
      const stub = nestingHost({ audit: child("audit", "return args;") });
      const result = await run(`return await workflow('audit', ${literal});`, { host: stub.host });

      expect(result.status).toBe("failed");
      expect(result.error).toContain(
        `workflow("audit") args must be an object or an array, ${expected}`,
      );
      if (expected === "not string") {
        expect(result.error).toContain("Pass the value itself, not a JSON-encoded string.");
      }
    }
  });

  it("shares the parent's agent counter, so ids never collide", async () => {
    const stub = nestingHost({ audit: child("audit", "await agent('child-a'); return 1;") });
    const result = await run("await agent('parent'); await workflow('audit'); return 1;", {
      host: stub.host,
    });

    const ids = agentEntries(result.progress).map(entry => entry.agentId);
    expect(new Set(ids).size).toBe(new Set(ids).size);
    expect([...new Set(ids)]).toEqual(["wf-agent-0", "wf-agent-1"]);
    // The run reports both as its own — there is only one run.
    expect(result.agentCount).toBe(2);
  });

  it("shares the parent's concurrency limit", async () => {
    // One permit across the boundary: the child's agent cannot start until the
    // parent's has finished. This is free under one-worker nesting and would
    // have had to be plumbed under any design with two.
    let live = 0;
    let peak = 0;
    const stub = nestingHost({ audit: child("audit", "await agent('child'); return 1;") }, () => {
      live++;
      peak = Math.max(peak, live);
      live--;
      return { ok: true, text: "x" };
    });
    await run("await parallel([() => agent('a'), () => workflow('audit')]); return 1;", {
      host: stub.host,
      concurrency: 1,
    });

    expect(peak).toBe(1);
  });

  it("files the child's agents under their own phase group", async () => {
    const stub = nestingHost({ audit: child("audit", "await agent('scan'); return 1;") });
    const result = await run("phase('Review'); await agent('a'); await workflow('audit'); return 1;", {
      host: stub.host,
    });

    const titles = result.progress
      .filter((entry): entry is Extract<WorkflowEntry, { type: "workflow_phase" }> =>
        entry.type === "workflow_phase")
      .map(entry => entry.title);
    expect(titles).toContain("Review");
    expect(titles).toContain("▸ audit");
    // Distinct indices, or the two would collapse into one group.
    const groups = buildPhaseGroups(result.progress);
    expect(groups.map(group => group.title)).toEqual(["Review", "▸ audit"]);
    expect(groups[1].agents).toHaveLength(1);
  });

  it("does not let the child's phase leak back to the parent", async () => {
    const stub = nestingHost({ audit: child("audit", "phase('Scan'); await agent('c'); return 1;") });
    const result = await run(
      "phase('Review'); await workflow('audit'); await agent('after'); return 1;",
      { host: stub.host },
    );

    const after = agentEntries(result.progress).find(entry => entry.label === "after");
    expect(after?.phaseTitle).toBe("Review");
  });

  it("keeps a child's phase from aliasing a parent phase of the same name", async () => {
    const stub = nestingHost({ audit: child("audit", "phase('Scan'); await agent('c'); return 1;") });
    const result = await run("phase('Scan'); await agent('p'); await workflow('audit'); return 1;", {
      host: stub.host,
    });

    const entries = agentEntries(result.progress);
    const parent = entries.find(entry => entry.label === "p");
    const nested = entries.find(entry => entry.label === "c");
    expect(parent?.phaseIndex).not.toBe(nested?.phaseIndex);
    expect(nested?.phaseTitle).toBe("▸ audit › Scan");
  });

  it("refuses to nest more than one level, by name", async () => {
    const stub = nestingHost({
      outer: child("outer", "return await workflow('inner');"),
      inner: child("inner", "return 1;"),
    });
    const result = await run("try { await workflow('outer'); return 'no throw'; } "
      + "catch (error) { return error.message; }", { host: stub.host });

    expect(String(result.value)).toMatch(/cannot be nested more than one level/);
    expect(String(result.value)).toContain("outer");
  });

  it("lets a script catch an unknown name", async () => {
    const stub = nestingHost({});
    const result = await run(
      "try { await workflow('nope'); return 'no throw'; } catch (error) { return error.message; }",
      { host: stub.host },
    );

    expect(result.status).toBe("completed");
    expect(String(result.value)).toContain("nope");
  });

  it("lets a script catch a child that is not a workflow", async () => {
    const stub = nestingHost({ broken: "return 1;" });
    const result = await run(
      "try { await workflow('broken'); return 'no throw'; } catch (error) { return error.message; }",
      { host: stub.host },
    );

    expect(result.status).toBe("completed");
    expect(String(result.value)).toMatch(/meta/i);
  });

  it("is fatal on a host that cannot load workflows at all", async () => {
    // A missing capability is a wiring error, not a runtime condition — same
    // treatment as a `gate` on a host with no runGate. "Fatal" means
    // parallel/pipeline rethrow rather than folding it to null; a script's own
    // try/catch can still swallow it, exactly as for a fatal agent() error.
    const result = await run("return await workflow('audit');", { host: stubHost().host });

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/cannot run nested workflows/);
  });

  it("does not let parallel fold a fatal nested error into a null", async () => {
    const result = await run(
      "const r = await parallel([() => workflow('audit')]);\nreturn JSON.stringify(r);",
      { host: stubHost().host },
    );

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/cannot run nested workflows/);
  });

  it("caps how many nested runs one workflow may make", async () => {
    const stub = nestingHost({ audit: child("audit", "return 1;") });
    const result = await run(
      "for (let i = 0; i < 5; i++) await workflow('audit');\nreturn 'done';",
      { host: stub.host, nestedCap: 2 },
    );

    expect(result.status).toBe("failed");
    expect(result.error).toMatch(/cap of 2 nested/);
  });

  it("journals the child's agents as the run's own", async () => {
    const entries: WorkflowJournalEntry[] = [];
    const script = "await agent('parent'); await workflow('audit'); return 1;";
    const library = { audit: child("audit", "await agent('child'); return 1;") };
    await run(script, { host: nestingHost(library).host, journal: { append: e => entries.push(e) } });

    expect(entries.map(entry => entry.index)).toEqual([0, 1]);

    const replayHost = nestingHost(library);
    const replayed = await run(script, { host: replayHost.host, journal: { entries } });
    expect(replayed.replayedCount).toBe(2);
    expect(replayHost.calls).toHaveLength(0);
  });
});

/* ------------------------------------------------------------------------- *
 * Stall watchdog
 * ------------------------------------------------------------------------- */

describe("stall watchdog", () => {
  it("aborts a silent child and returns null instead of hanging", async () => {
    const stub = stubHost(() => new Promise<WorkflowSpawnResult>(() => {})); // never resolves
    const result = await run('const a = await agent("hang"); return { got: a };', {
      host: stub.host, stallTimeoutMs: 50, stallCheckIntervalMs: 10,
    });
    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ got: null });
    expect(stub.aborted).toEqual(["wf-agent-0"]);
    expect(agentEntries(result.progress).at(-1)).toMatchObject({ state: "error", timedOut: true });
  });

  it("keeps a child alive while it reports activity", async () => {
    const stub = stubHost(async (request) => {
      for (let i = 0; i < 8; i++) { request.onActivity?.(); await sleep(15); }
      return { ok: true, text: "ok" };
    });
    const result = await run('const a = await agent("busy"); return a;', {
      host: stub.host, stallTimeoutMs: 60, stallCheckIntervalMs: 10,
    });
    expect(result.value).toBe("ok");
    expect(stub.aborted).toEqual([]);
  });

  it("keeps a resumed child alive while it reports activity", async () => {
    // The resume branch forwards its own activity hook. Without it a resumed
    // child's window is armed once and never refreshed, so a healthy long
    // continuation is aborted at exactly the window — the bug the SDD
    // `fix-loop.js` resume (stallTimeout: 3600) would have hit.
    const aborted: string[] = [];
    const host: WorkflowHost = {
      async spawnAgent() {
        return { ok: true, text: "first" };
      },
      async resumeAgent(_id, _prompt, _onResolved, onActivity) {
        for (let i = 0; i < 8; i++) { onActivity?.(); await sleep(15); }
        return { ok: true, text: "resumed" };
      },
      abortAgent(agentId) { aborted.push(agentId); },
    };
    const result = await run(
      'await agent("go", { label: "impl" });\nreturn await agent("again", { resume: "impl" });',
      { host, stallTimeoutMs: 60, stallCheckIntervalMs: 10 },
    );
    expect(result.status).toBe("completed");
    expect(result.value).toBe("resumed");
    expect(aborted).toEqual([]);
  });

  it("does not watch a child when the window is zero", async () => {
    const stub = stubHost(async () => {
      // Far past the window every other test here uses, and still a child
      // nobody should touch: `0` means the watchdog is off for the run.
      await sleep(120);
      return { ok: true, text: "slow" };
    });
    const result = await run('const a = await agent("slow"); return a;', {
      host: stub.host, stallTimeoutMs: 0, stallCheckIntervalMs: 10,
    });
    expect(result.value).toBe("slow");
    expect(stub.aborted).toEqual([]);
  });

  it("lets a per-call stallTimeout override the run's window", async () => {
    // The run says 1000 ms; this call says 50 ms. The child must go at 50 ms,
    // which the row's own duration proves without the test racing a clock.
    const stub = stubHost(() => new Promise<WorkflowSpawnResult>(() => {})); // never resolves
    const result = await run('const a = await agent("hang", { stallTimeout: 0.05 }); return { got: a };', {
      host: stub.host, stallTimeoutMs: 1000, stallCheckIntervalMs: 10,
    });

    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ got: null });
    expect(stub.aborted).toEqual(["wf-agent-0"]);
    const terminal = agentEntries(result.progress).at(-1);
    expect(terminal).toMatchObject({ state: "error", timedOut: true });
    // Far below the run's 1000 ms window: the per-call 50 ms one fired.
    expect(terminal?.durationMs ?? Number.POSITIVE_INFINITY).toBeLessThan(500);
  });

  it("renders a sub-second window as a duration, not as 0s", async () => {
    // `Math.round(200 / 1000)` printed "Timed out after 0s", which reads as a
    // watchdog that fired instantly rather than one with a 200 ms window.
    const stub = stubHost(() => new Promise<WorkflowSpawnResult>(() => {})); // never resolves
    const result = await run('const a = await agent("hang", { stallTimeout: 0.2 }); return { got: a };', {
      host: stub.host, stallTimeoutMs: 1000, stallCheckIntervalMs: 10,
    });
    expect(agentEntries(result.progress).at(-1)?.error).toBe("Timed out after 200ms of inactivity.");
  });

  it("lets a per-call stallTimeout of zero opt out of the run's window", async () => {
    // The run says 40 ms; this call says off. Far past that window the child is
    // still pending — so `0` disabled the watchdog rather than merely delaying it.
    const release = new Map<string, (result: WorkflowSpawnResult) => void>();
    const aborted: string[] = [];
    const host: WorkflowHost = {
      spawnAgent(request) {
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        aborted.push(agentId);
        release.get(agentId)?.({ ok: false, skipped: true, error: "Stopped." });
      },
    };
    let control: WorkflowControl | undefined;
    const done = run('const a = await agent("hang", { stallTimeout: 0 }); return { got: a };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10, onControl: c => { control = c; },
    });

    await sleep(120);
    expect(aborted).toEqual([]);
    // Release the still-pending run so the test does not leak a worker thread.
    expect(control?.skip(0)).toBe(true);
    expect((await done).value).toEqual({ got: null });
  });

  it("lets a user skip win a race with the watchdog, with one row", async () => {
    // A host that never answers, so the skip arrives while the call is still
    // pending: the watchdog has already stopped the child, and the user's
    // intent has to beat a verdict that is already in flight.
    const stub = stubHost(() => new Promise<WorkflowSpawnResult>(() => {}));
    let control: WorkflowControl | undefined;
    const done = run('const a = await agent("hang"); return { got: a };', {
      host: stub.host,
      stallTimeoutMs: 40,
      stallCheckIntervalMs: 40,
      onControl: c => { control = c; },
    });

    for (let i = 0; i < 200 && stub.aborted.length === 0; i++) await sleep(2);
    expect(stub.aborted).toEqual(["wf-agent-0"]);
    expect(control?.skip(0)).toBe(true);

    const result = await done;
    expect(result.status).toBe("completed");
    // Exactly one terminal row, and it is the user's: the watchdog does not
    // report over an intent the user already expressed.
    const terminal = agentEntries(result.progress).filter(e => e.index === 0 && e.state !== "start");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ state: "error", skipped: true });
    expect(terminal[0]?.timedOut).toBeUndefined();
  });

  it("reports a user skip as a skip even when the child resolves ok as it is aborted", async () => {
    // The watchdog marks the child timedOut and aborts it; the child's own
    // result lands in the same instant, and the user's skip is already in
    // flight. The skip wins: the gate never ran, so the script must get the
    // same null a plain skip gives rather than text nothing verified.
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    let gateRan = false;
    let control: WorkflowControl | undefined;
    const host: WorkflowHost = {
      spawnAgent(request) {
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        // Recorded before the settle path sees the result — this is what makes
        // the race deterministic instead of timing-dependent.
        control?.skip(0);
        release.get(agentId)?.({ ok: true, text: "late" });
      },
      async runGate() {
        gateRan = true;
        return { ok: true, output: "" };
      },
    };
    const result = await run('const a = await agent("gated", { gate: "true" }); return { got: a };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10, onControl: c => { control = c; },
    });

    expect(result.value).toEqual({ got: null });
    expect(gateRan).toBe(false);
    const terminal = agentEntries(result.progress).filter(e => e.index === 0 && e.state !== "start");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ state: "error", skipped: true });
    expect(terminal[0]?.timedOut).toBeUndefined();
  });

  it("marks the stop as a timeout even when the host reports it as skipped", async () => {
    // The real host reports every stop as `skipped` — a user's skip and the
    // watchdog's abort are indistinguishable in the result. The row still has
    // to say which one it was, or a degraded review reads as one the user
    // dismissed.
    const aborted: string[] = [];
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    const host: WorkflowHost = {
      spawnAgent(request) {
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        aborted.push(agentId);
        release.get(agentId)?.({ ok: false, skipped: true, error: "Stopped." });
      },
    };
    const result = await run('const a = await agent("hang"); return { got: a };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
    });

    expect(result.value).toEqual({ got: null });
    expect(aborted).toEqual(["wf-agent-0"]);
    expect(agentEntries(result.progress).at(-1)).toMatchObject({ state: "error", timedOut: true });
  });

  it("counts a timed-out child's output tokens", async () => {
    // The child ran and burned tokens before the watchdog stopped it; the
    // timed-out branch returns before the shared accumulation, so without its
    // own `+=` the spend would vanish from `budget.spent()`.
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    const host: WorkflowHost = {
      spawnAgent(request) {
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        release.get(agentId)?.({ ok: false, skipped: true, error: "Stopped.", outputTokens: 30 });
      },
    };
    const result = await run('const a = await agent("hang"); return { got: a, spent: budget.spent() };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
    });
    expect(result.value).toEqual({ got: null, spent: 30 });
  });

  it("lets the timeout verdict win when the child resolves ok in the same instant", async () => {
    // A child can finish at the exact moment the watchdog stops it. The
    // timeout wins: registering it as completed (resumable) or running its
    // gate would let a stopped child read as a clean pass.
    const release = new Map<string, (r: WorkflowSpawnResult) => void>();
    const aborted: string[] = [];
    let gateRan = false;
    const host: WorkflowHost = {
      spawnAgent(request) {
        return new Promise<WorkflowSpawnResult>(resolve => release.set(request.agentId, resolve));
      },
      abortAgent(agentId) {
        aborted.push(agentId);
        // The child "finishes" exactly as the watchdog stops it.
        release.get(agentId)?.({ ok: true, text: "late", outputTokens: 5 });
      },
      async runGate() {
        gateRan = true;
        return { ok: true, output: "" };
      },
    };
    const result = await run('const a = await agent("gated", { gate: "true" }); return { got: a, spent: budget.spent() };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
    });

    expect(result.value).toEqual({ got: null, spent: 5 });
    expect(aborted).toEqual(["wf-agent-0"]);
    expect(gateRan).toBe(false);
    const terminal = agentEntries(result.progress).filter(e => e.index === 0 && e.state !== "start");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ state: "error", timedOut: true });
  });

  it("warns when a child ignores its abort and is force-completed", async () => {
    // Force-completion is the one path that can leak: the child never stopped,
    // so it may still hold a process or a workspace. A leak nobody can name is a
    // leak nobody can clean up, so the watchdog names the child (design §2).
    const stub = stubHost(() => new Promise<WorkflowSpawnResult>(() => {}));
    const result = await run('const a = await agent("hang"); return { got: a };', {
      host: stub.host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
    });

    expect(result.value).toEqual({ got: null });
    const logs = result.progress.filter(e => e.type === "workflow_log").map(e => e.message);
    expect(logs.some(message => message.includes("wf-agent-0") && /force-completed/.test(message))).toBe(true);
  });

  it("retries a timed-out child without force-settling the new attempt", async () => {
    // The first attempt ignores its abort, so only the watchdog's force-settle
    // frees it. The user's retry lands in that window: the new attempt must get
    // its own window rather than inheriting the verdict on the attempt before
    // it (`live.timedOut = false`), or the next tick kills it outright.
    let calls = 0;
    const aborted: string[] = [];
    let abortedOnce!: () => void;
    const sawAbort = new Promise<void>(resolve => { abortedOnce = resolve; });
    const host: WorkflowHost = {
      spawnAgent(request) {
        calls++;
        if (calls === 1) return new Promise<WorkflowSpawnResult>(() => {});
        return (async () => {
          // ~10x headroom between heartbeats and the window below: on a loaded
          // box the old 15 ms/40 ms pairing could starve the attempt and fail
          // the test for the scheduler's reasons rather than the code's.
          for (let i = 0; i < 4; i++) {
            request.onActivity?.();
            await sleep(15);
          }
          return { ok: true, text: "retried" };
        })();
      },
      abortAgent(agentId) {
        aborted.push(agentId);
        abortedOnce();
      },
    };

    let control: WorkflowControl | undefined;
    const done = run('const a = await agent("hang"); return { got: a };', {
      host, stallTimeoutMs: 200, stallCheckIntervalMs: 50,
      onControl: c => { control = c; },
    });

    // No poll loop: the abort itself is the event, so a loaded box can only make
    // the test slower, never flakier.
    await sawAbort;
    expect(aborted).toEqual(["wf-agent-0"]);
    expect(control?.retry(0)).toBe(true);

    const result = await done;
    expect(result.status).toBe("completed");
    expect(result.value).toEqual({ got: "retried" });
    // One terminal row, and it is the retry's own success — not a timeout row
    // written over it by the verdict on the attempt before.
    const terminal = agentEntries(result.progress).filter(e => e.index === 0 && e.state !== "start");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ state: "done" });
    expect(terminal[0]?.timedOut).toBeUndefined();
  });

  it("does not time out a completed child while its gate runs", async () => {
    // The watchdog guards the child, not its gate. The child is done the moment
    // it settles, so a gate longer than the stall window must not be read as the
    // child going silent: that would abort a finished child and throw the gate's
    // verdict away with it.
    const stub = stubHost(() => ({ ok: true, text: "work" }));
    let gateRan = false;
    const host: WorkflowHost = {
      ...stub.host,
      async runGate() {
        gateRan = true;
        await sleep(80); // far past the stall window below
        return { ok: true, output: "" };
      },
    };
    const result = await run('const a = await agent("gated", { gate: "true" }); return { got: a };', {
      host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
    });

    expect(gateRan).toBe(true);
    expect(result.value).toEqual({ got: "work" });
    expect(stub.aborted).toEqual([]);
    const terminal = agentEntries(result.progress).filter(e => e.state !== "start");
    expect(terminal).toHaveLength(1);
    expect(terminal[0]).toMatchObject({ state: "done" });
    expect(terminal[0]?.timedOut).toBeUndefined();
  });
  it("does not fail a run whose only child is long but silent to the parent", async () => {
    // The worker posts one `call` and then awaits the child; while that child
    // runs, the parent hears nothing from the worker at all. Two margins keep
    // this a test of run-level silence rather than of worker boot: the 500 ms
    // window sits well above cold start (thread spawn, realm and compile: >50 ms
    // on a saturated 2-core, ~10 ms locally), and the child stays silent for 2 s
    // — four times the window. So a run-level check that ignored in-flight
    // children would cap — and fail — a healthy long call, defeating the
    // `agent({ stallTimeout })` window Task 8 hands the implementer, while boot
    // alone can never be what trips the window. Only the per-child watchdog may
    // judge a running child.
    const stub = stubHost(async () => {
      await sleep(2000); // 4× the run window below, all of it silent to the parent
      return { ok: true, text: "slow but alive" };
    });
    const result = await run('const a = await agent("slow"); return a;', {
      host: stub.host,
      runStallTimeoutMs: 500,
      stallCheckIntervalMs: 50,
    });
    expect(result.status).toBe("completed");
    expect(result.value).toBe("slow but alive");
    expect(stub.aborted).toEqual([]);
    // 8 s for a 2 s child: the same ~4x slack the 15 s ceiling gave, without a
    // ceiling that a hung worker could sit in for a quarter of a minute.
  }, 8000);


  it("fails a wedged worker instead of hanging", async () => {
    // A worker that spins before it ever calls an agent posts nothing at all,
    // so no per-child watchdog can see it: only the run-level pulse can.
    const stub = stubHost();
    const terminateSpy = vi.spyOn(Worker.prototype, "terminate");
    try {
      const result = await run("while (true) {}", {
        host: stub.host,
        runStallTimeoutMs: 50,
        stallCheckIntervalMs: 10,
      });
      expect(result.status).toBe("failed");
      expect(result.error).toContain("Workflow stalled");
      // "Failed" is only half of it: the thread has to be down, or the run
      // leaves a spinning worker behind for the rest of the session.
      expect(terminateSpy).toHaveBeenCalledTimes(1);
    } finally {
      terminateSpy.mockRestore();
    }
  }, 5000);

  it("renders the run-level stall message with the same formatter", async () => {
    const stub = stubHost();
    const result = await run("while (true) {}", {
      host: stub.host, runStallTimeoutMs: 200, stallCheckIntervalMs: 10,
    });
    expect(result.status).toBe("failed");
    expect(result.error).toBe("Workflow stalled: no progress for 200ms.");
  });

  it.each([
    ["NaN", Number.NaN],
    ["Infinity", Number.POSITIVE_INFINITY],
  ])("treats a %s run-level window as unset", async (_label, window) => {
    // NaN fails every run on the very first tick and Infinity never fails one;
    // both are programmatic-only values (the setting is sanitized and production
    // derives the option from it) and neither is a window. A wedged worker must
    // therefore outlive many ticks instead of being failed instantly.
    const stub = stubHost();
    const abort = new AbortController();
    const done = run("while (true) {}", {
      host: stub.host,
      runStallTimeoutMs: window,
      stallCheckIntervalMs: 10,
      signal: abort.signal,
    });
    const early = await Promise.race([done.then(() => "settled" as const), sleep(120).then(() => "pending" as const)]);
    expect(early).toBe("pending");
    abort.abort();
    expect((await done).status).toBe("killed");
  });

  it("starts the run-level silence clock after the worker exists", async () => {
    // Not observable in black-box timing — the difference is the host-side cost
    // of `new Worker`, sub-millisecond here — so pin the order at the source:
    // a seed before the constructor counts time the worker could not have spent.
    const source = readFileSync(new URL("../src/workflow/runtime.ts", import.meta.url), "utf8");
    const ctor = source.indexOf("new Worker(WORKER_SOURCE");
    expect(ctor).toBeGreaterThan(-1);
    // Pinned between the constructor and the run's promise: the bare pattern's
    // first match is the `resume` re-arm, defined above the constructor and
    // meant to stay there, so an indexOf from the top cannot fail.
    expect(source.slice(ctor, source.indexOf("return await new Promise", ctor))).toContain("lastWorkerMessageAt = Date.now()");
    // The clock starts at the sentinel, so a missing seed fails every run
    // instantly instead of reading as "recently alive".
    expect(source).toContain("let lastWorkerMessageAt = 0;");
  });

  it("does not fail a run that is paused", async () => {
    // A paused run is silent by design. Paused before the first agent, the run
    // must outlive the run-level window; without the suspension it settles
    // `failed` at the first tick. Resume then proves it was suspended, not
    // merely slow, and that the silence clock restarts rather than counting
    // the whole pause.
    const stub = stubHost();
    let control: WorkflowControl | undefined;
    const done = run('const a = await agent("x"); return a;', {
      host: stub.host,
      runStallTimeoutMs: 50,
      stallCheckIntervalMs: 10,
      onControl: c => {
        control = c;
        c.pause();
      },
    });

    const early = await Promise.race([done, sleep(150).then(() => "pending" as const)]);
    expect(early).toBe("pending");

    control?.resume();
    const result = await done;
    expect(result.status).toBe("completed");
    expect(result.value).toBe("ok:x");
  });

  it("lets a zero run-level window disable the check", async () => {
    // `0` means off here exactly as it does for the per-child window. A worker
    // that spins silently must not be failed by the run-level check — only the
    // caller's own abort ends this run.
    const stub = stubHost();
    const abort = new AbortController();
    const done = run("while (true) {}", {
      host: stub.host,
      runStallTimeoutMs: 0,
      stallCheckIntervalMs: 10,
      signal: abort.signal,
    });

    await sleep(80); // far past the interval, and still running
    abort.abort();
    const result = await done;
    expect(result.status).toBe("killed");
    expect(result.error).toBe("Workflow aborted.");
  });

  it("clears both watchdog intervals when the run settles", async () => {
    // Timer hygiene (design R13): one unref'd interval per active run, and none
    // left behind once it settles. A leaked interval keeps the process up for
    // nothing and, worse, could abort a child of a later run.
    const setSpy = vi.spyOn(globalThis, "setInterval");
    const clearSpy = vi.spyOn(globalThis, "clearInterval");
    try {
      const stub = stubHost(async () => {
        await sleep(30);
        return { ok: true, text: "ok" };
      });
      const result = await run('const a = await agent("x"); return a;', {
        host: stub.host, stallTimeoutMs: 40, stallCheckIntervalMs: 10,
      });
      expect(result.status).toBe("completed");

      const created = setSpy.mock.results.map(r => r.value);
      // Two intervals for one child — one per-child and one run-level — so this
      // pins that both watchdogs were *armed*, not merely that whatever was armed
      // got cleared.
      expect(created.length).toBe(2);
      const cleared = new Set(clearSpy.mock.calls.map(c => c[0]));
      for (const timer of created) expect(cleared.has(timer)).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
  });
});
