/**
 * agent-generate-wizard-failure.test.ts — the `/agents → Create new agent →
 * Generate` flow reports a spawn that never started, instead of throwing out of
 * the command handler.
 *
 * The wizard is the one row in this package that awaits `spawnAndWait` from a
 * command rather than a tool call. A spawn that dies before it has a session now
 * rejects (`record.startupFailure`), which is right for a tool call and wrong
 * here: nothing above the wizard catches, so the rejection would leave the
 * command handler and the user would get no report at all. This is also the
 * non-Rex modality — in-process is the ordinary runner there — so the flow must
 * keep saying "Generation failed: …" and says nothing about panes.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// The run itself is not what this test is about: it only has to fail the way a
// run that never produced a session fails.
vi.mock("../src/agent-runner.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/agent-runner.js")>();
  return {
    ...actual,
    runAgent: vi.fn(async () => {
      throw new Error("boom");
    }),
  };
});

import subagentsExtension from "../src/index.js";
import { ctx, type Hermetic, hermeticDir, makePi } from "./helpers/boot-extension.js";

let hermetic: Hermetic;

beforeEach(() => {
  // Before the extension boots: settings are read at activation.
  hermetic = hermeticDir();
});

afterEach(() => {
  delete (globalThis as any)[Symbol.for("pi-subagents:manager")];
  hermetic.restore();
});

describe("/agents → Create new agent → Generate", () => {
  it("notifies the failure instead of rejecting out of the command", async () => {
    const { pi, commands } = makePi();
    subagentsExtension(pi);
    const handler = commands.get("agents")?.handler;
    expect(handler).toBeDefined();

    // The menu path down to the generator: Create new agent, a location, the
    // generate method — then the description and the name.
    const selects = ["Create new agent", "Project (.pi/agents/)", "Generate with Claude (recommended)"];
    const inputs = ["audit dependencies", "dep-auditor"];
    const notify = vi.fn();
    const context = ctx({
      hasUI: true,
      cwd: hermetic.dir,
      ui: {
        setStatus: vi.fn(),
        setWidget: vi.fn(),
        notify,
        select: vi.fn(async () => selects.shift() ?? null),
        input: vi.fn(async () => inputs.shift() ?? null),
        editor: vi.fn(async () => undefined),
        confirm: vi.fn(async () => true),
      },
    });

    await expect(handler("", context)).resolves.toBeUndefined();

    expect(notify).toHaveBeenCalledWith("Generation failed: boom", "warning");
    // In-process is the ordinary modality here: nothing may claim a pane exists.
    // Narrow to the modality claim on purpose — a future benign notification that
    // merely mentions Rex is not this test's business.
    for (const [message] of notify.mock.calls) {
      expect(String(message)).not.toMatch(/no Rex pane|pane for this run/i);
    }
  });
});
