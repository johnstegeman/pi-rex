// Which modality is in force: a subagent as a real `pi` in a Rex pane, or the
// in-process SDK session that has always run it.
//
// Detection sits on the spawn path, so every failure here costs one subagent,
// not a session: an absent, slow or hanging `rex` has to answer quickly rather
// than hang. What a "no" MEANS depends on the answer — outside Rex, and with
// panes switched off, it is a decision to run in-process and nothing more is
// said; inside Rex, a probe that did not answer is a failure the spawn has to
// report. `decideRexPanes` is what names the difference (design Review Focus 1).

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_REX_PROBE_TIMEOUT_MS,
  decideRexPanes,
  detectRexPanes,
  type RexDetectDeps,
  resetRexDetectionForTests,
  rexPaneDecision,
  rexPanesEnabled,
  rexProbe,
  rexTerminalMarkers,
} from "../src/rex/detect.js";
import { loadSettings } from "../src/settings.js";

// `loadSettings` reads files synchronously and can throw on a filesystem that is
// not cooperating, which no fixture can arrange portably. The module is mocked so
// one case can make it throw; every other case delegates to the real reader.
vi.mock("../src/settings.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/settings.js")>();
  return { ...actual, loadSettings: vi.fn(actual.loadSettings) };
});

// Every suite in this package runs off the Rex pane path, whatever terminal it
// was launched from: detection reads the process environment, so a run started
// inside a Rex pane would otherwise inherit the markers and take the pane path
// (and there a missing pane is an error rather than a fall back to in-process).
// `vitest.config.mts` clears the markers for every suite; this pins that it
// stays so, and sits outside the blocks below, which set and restore these same
// variables as their own fixtures.
describe("the suite environment", () => {
  it("carries no ambient Rex markers, so no suite runs on the pane path", () => {
    // `toBeFalsy`, not `toBeUndefined`: vitest's `test.env` assigns, it cannot
    // delete, so the key is present holding "" (v4.1.10). Empty is exactly
    // what `rexTerminalMarkers()` reads as absent, and a non-empty value is
    // the only way a suite could arrive on the pane path — so truthiness is
    // the property worth pinning, and the strongest one that is true.
    expect(process.env.REX_SESSION).toBeFalsy();
    expect(process.env.REX_BLOCK).toBeFalsy();
    // The invariant the two lines above exist for — and no independent signal:
    // it reads the same two variables, so it cannot fail unless one of them did.
    // `isTTY` is passed rather than read, so it cannot pass merely because the
    // suite was launched without a terminal either: with the markers present it
    // would be true.
    expect(rexTerminalMarkers(process.env, true)).toBe(false);
  });

  it("pins the config that clears them, so the pin bites on a markerless runner", async () => {
    // The guard above only fails in an ambient Rex shell. Deleting `env:` from
    // `vitest.config.mts` would therefore pass on a CI runner that has no
    // markers to begin with — the suite would silently start taking the pane
    // path the first time someone ran it inside Rex. So the config itself is
    // the thing pinned.
    const config = await import("../vitest.config.mts");
    expect(config.default.test?.env).toEqual({ REX_SESSION: "", REX_BLOCK: "" });
  });
});

/** A Rex-hosted parent: the block marker, a terminal, the default setting. */
function baseDeps(overrides: Partial<RexDetectDeps> = {}): RexDetectDeps {
  return {
    // The shape a current Rex exports: REX_BLOCK and nothing else. Written as
    // the real thing rather than the old pair, because the pair is the bug.
    env: { REX_BLOCK: "block-1" },
    isTTY: true,
    setting: "auto",
    probe: () => Promise.resolve(true),
    ...overrides,
  };
}

describe("detectRexPanes", () => {
  it("picks the pane path when every condition holds", async () => {
    const counting = { calls: 0 };
    const deps = baseDeps({
      probe: () => {
        counting.calls += 1;
        return Promise.resolve(true);
      },
    });
    await expect(detectRexPanes(deps)).resolves.toBe(true);
    expect(counting.calls).toBe(1);
  });

  it("picks the pane path when the setting is unset — auto is the default", async () => {
    await expect(detectRexPanes(baseDeps({ setting: undefined }))).resolves.toBe(true);
  });

  // The shape Rex 0.1.0-preview.26 actually exports, which is why this file has
  // two tests for it: REX_BLOCK set, REX_SESSION absent, a terminal. Rex dropped
  // the session marker the gate used to require, and every spawn inside Rex ran
  // in-process without saying so until this row was pinned. Do not put
  // REX_SESSION back into `rexTerminalMarkers()` without deleting this test and
  // the rows below first.
  it("picks the pane path in the real Rex environment, where only REX_BLOCK is set", async () => {
    const real: RexDetectDeps = {
      env: { REX_BLOCK: "block:01a23c11-9888-7192-bfcd-682df1cac542" },
      isTTY: true,
      setting: "auto",
      probe: () => Promise.resolve(true),
    };

    await expect(decideRexPanes(real)).resolves.toEqual({ panes: true });
    expect(rexTerminalMarkers(real.env, real.isTTY)).toBe(true);
  });

  // One row per reason to stay in-process. Each is a single missing half of the
  // answer, so a regression in any one of them names itself.
  const staysInProcess: Array<[string, Partial<RexDetectDeps>]> = [
    ["REX_BLOCK is missing", { env: {} }],
    // Empty counts as absent, so `REX_BLOCK=` in a wrapper script is not a pane.
    ["REX_BLOCK is empty", { env: { REX_BLOCK: "" } }],
    // A stale REX_SESSION alone is not a pane either: Rex may still export it
    // for a session whose terminal this is not, and the block is the marker
    // that names the pane.
    ["only REX_SESSION is set", { env: { REX_SESSION: "sess-1" } }],
    // Print mode and RPC-driven parents keep the in-process runner: nobody is
    // watching capsules, and the parent may exit mid-run.
    ["stdout is not a terminal", { isTTY: false }],
    // Children inherit REX_BLOCK/TTY, so without this a child would spawn panes
    // of its own.
    [
      "a child spec is already in the environment",
      { env: { REX_BLOCK: "block-1", PI_SUBAGENTS_CHILD_SPEC: "/tmp/spec.json" } },
    ],
    ["the setting is off", { setting: "off" }],
    ["the probe finds no Rex server", { probe: () => Promise.resolve(false) }],
  ];

  for (const [name, overrides] of staysInProcess) {
    it(`stays in-process when ${name}`, async () => {
      await expect(detectRexPanes(baseDeps(overrides))).resolves.toBe(false);
    });
  }

  it("stays in-process when the probe rejects", async () => {
    const deps = baseDeps({ probe: () => Promise.reject(new Error("boom")) });
    await expect(detectRexPanes(deps)).resolves.toBe(false);
  });

  it("stays in-process when the probe hangs past the timeout", async () => {
    vi.useFakeTimers();
    try {
      const never = baseDeps({
        probe: () =>
          new Promise<boolean>((resolve) => {
            setTimeout(() => resolve(true), DEFAULT_REX_PROBE_TIMEOUT_MS * 10);
          }),
      });
      const pending = detectRexPanes(never);
      await vi.advanceTimersByTimeAsync(DEFAULT_REX_PROBE_TIMEOUT_MS + 1);
      await expect(pending).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  // The probe costs a subprocess, so a condition we already know about must not
  // be paid for.
  it("does not probe when a cheap condition already says no", async () => {
    let calls = 0;
    const probe = () => {
      calls += 1;
      return Promise.resolve(true);
    };
    await detectRexPanes(baseDeps({ probe, isTTY: false }));
    await detectRexPanes(baseDeps({ probe, setting: "off" }));
    await detectRexPanes(baseDeps({ probe, env: { PI_SUBAGENTS_CHILD_SPEC: "/tmp/spec.json" } }));
    expect(calls).toBe(0);
  });
});

// The same matrix, read for the reason rather than the boolean: two of the
// reasons mean "run in-process, this is ordinary", the other two mean something
// is wrong inside Rex and the spawn has to say so instead of quietly taking
// the in-process path.
describe("decideRexPanes", () => {
  it("names why there are no panes", async () => {
    await expect(decideRexPanes(baseDeps({ env: {}, isTTY: true }))).resolves.toEqual({
      panes: false,
      reason: "outside-rex",
    });
    await expect(decideRexPanes(baseDeps({ setting: "off" }))).resolves.toEqual({
      panes: false,
      reason: "setting-off",
    });
    await expect(decideRexPanes(baseDeps({ probe: async () => false }))).resolves.toEqual({
      panes: false,
      reason: "probe-failed",
    });
    await expect(decideRexPanes(baseDeps({ probe: async () => true }))).resolves.toEqual({ panes: true });
  });

  // The distinction the reasons exist for, in one place: a missing marker or a
  // switched-off setting is a decision, and a Rex that does not answer is not.
  it("separates a decision from a failure, whatever the boolean says", async () => {
    const reasons = await Promise.all([
      decideRexPanes(baseDeps({ env: { PI_SUBAGENTS_CHILD_SPEC: "/tmp/spec.json" } })),
      decideRexPanes(baseDeps({ isTTY: false })),
      decideRexPanes(baseDeps({ probe: () => Promise.reject(new Error("boom")) })),
    ]);
    expect(reasons.map((decision) => (decision.panes ? "panes" : decision.reason))).toEqual([
      "outside-rex",
      "outside-rex",
      "probe-failed",
    ]);
  });
});

describe("rexProbe", () => {
  let binDir: string;
  let savedPath: string | undefined;

  /** Install a fake `rex` executable as the first entry on PATH. */
  function fakeRex(script: string): void {
    const file = join(binDir, "rex");
    writeFileSync(file, script);
    chmodSync(file, 0o755);
    process.env.PATH = `${binDir}:/usr/bin:/bin`;
  }

  beforeEach(() => {
    binDir = mkdtempSync(join(tmpdir(), "pi-rex-probe-"));
    savedPath = process.env.PATH;
  });

  afterEach(() => {
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    rmSync(binDir, { recursive: true, force: true });
  });

  it("is true when the CLI exits 0 with whoami JSON", async () => {
    fakeRex('#!/bin/sh\necho \'{"rex_version":"0.0.1793420730","session_id":"sess-1"}\'\n');
    await expect(rexProbe()).resolves.toBe(true);
  });

  it("is false when the CLI exits non-zero, even if it printed a body", async () => {
    // Exit status is the answer, so a body must not rescue it: a CLI that
    // prints whoami JSON and then fails is still saying there is no server to
    // talk to.
    fakeRex('#!/bin/sh\necho \'{"rex_version":"0.0.1793420730"}\'\nexit 1\n');
    await expect(rexProbe()).resolves.toBe(false);
  });

  // A CLI that exits 0 while printing valid JSON of the wrong shape is a
  // different CLI, not a Rex server: whoami answers with an object.
  for (const body of ["no server", "true", "null", '"0.0.1793420730"', "[]"]) {
    it(`is false when exit 0 carries ${body}`, async () => {
      fakeRex(`#!/bin/sh\necho '${body}'\n`);
      await expect(rexProbe()).resolves.toBe(false);
    });
  }

  it("is false when exit 0 carries something that is not JSON", async () => {
    fakeRex("#!/bin/sh\necho 'no server'\n");
    await expect(rexProbe()).resolves.toBe(false);
  });

  it("is false when rex is not installed", async () => {
    process.env.PATH = binDir;
    await expect(rexProbe()).resolves.toBe(false);
  });

  // The 1500 ms ceiling bounds time, not memory: a CLI that chatters for a second
  // and a half must not be able to grow the captured body without limit, so past
  // the cap nothing is appended and the shape check rejects what survived.
  it("is false for a body past the capture cap, which cannot be a whoami answer", async () => {
    const body = `{"rex_version":"0.0.1793420730","pad":"${"x".repeat(70 * 1024)}"}`;
    writeFileSync(join(binDir, "body.json"), body);
    fakeRex(`#!/bin/sh\ncat '${join(binDir, "body.json")}'\n`);

    await expect(rexProbe()).resolves.toBe(false);
  });

  it("is false and gives up when the CLI hangs", async () => {
    // `exec` so the kill reaches the thing that is actually sleeping, which is
    // what makes this test finish instead of leaking a process for five seconds.
    fakeRex("#!/bin/sh\nexec sleep 5\n");
    await expect(rexProbe(50)).resolves.toBe(false);
  });
});

describe("rexPanesEnabled", () => {
  // A fake `rex` on PATH that counts its invocations: the memoization contract
  // is about how often the spawn path pays for the subprocess, so counting
  // probes is the only honest way to assert it.
  let root: string;
  let callLog: string;
  let saved: { path?: string; agentDir?: string; session?: string; block?: string; childSpec?: string };
  let savedIsTTY: PropertyDescriptor | undefined;

  const probeCount = () =>
    existsSync(callLog)
      ? readFileSync(callLog, "utf-8")
          .split("\n")
          .filter((line) => line.trim() !== "").length
      : 0;

  beforeEach(() => {
    resetRexDetectionForTests();
    root = mkdtempSync(join(tmpdir(), "pi-rex-enabled-"));
    callLog = join(root, "calls.log");
    const rex = join(root, "rex");
    writeFileSync(rex, `#!/bin/sh\nprintf 'call\\n' >> ${callLog}\necho '{"rex_version":"0.0.1793420730"}'\n`);
    chmodSync(rex, 0o755);
    mkdirSync(join(root, "agent"), { recursive: true });

    saved = {
      path: process.env.PATH,
      agentDir: process.env.PI_CODING_AGENT_DIR,
      session: process.env.REX_SESSION,
      block: process.env.REX_BLOCK,
      childSpec: process.env.PI_SUBAGENTS_CHILD_SPEC,
    };
    process.env.PATH = `${root}:/usr/bin:/bin`;
    // Keep the developer's own ~/.pi/agent/subagents.json out of the answer.
    process.env.PI_CODING_AGENT_DIR = join(root, "agent");
    // The shape a current Rex exports: the block, and no session marker.
    delete process.env.REX_SESSION;
    process.env.REX_BLOCK = "block-1";
    delete process.env.PI_SUBAGENTS_CHILD_SPEC;

    savedIsTTY = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
  });

  afterEach(() => {
    resetRexDetectionForTests();
    if (savedIsTTY) Object.defineProperty(process.stdout, "isTTY", savedIsTTY);
    else Reflect.deleteProperty(process.stdout, "isTTY");
    for (const [key, value] of [
      ["PATH", saved.path],
      ["PI_CODING_AGENT_DIR", saved.agentDir],
      ["REX_SESSION", saved.session],
      ["REX_BLOCK", saved.block],
      ["PI_SUBAGENTS_CHILD_SPEC", saved.childSpec],
    ] as const) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  });

  it("probes once for the process, and probes again only after a reset", async () => {
    await expect(rexPanesEnabled(root)).resolves.toBe(true);
    await expect(rexPanesEnabled(root)).resolves.toBe(true);
    expect(probeCount()).toBe(1);

    resetRexDetectionForTests();
    await expect(rexPanesEnabled(root)).resolves.toBe(true);
    expect(probeCount()).toBe(2);
  });

  // The boolean view answers `false` here; the decision names
  // `settings-unreadable` instead, and that distinction is the whole point. The
  // spawn path is the one place that must not act on this "no" as if it meant
  // "in-process by design": inside Rex an unreadable settings file is a failure
  // to answer, and `discoverPaneTarget` turns it into a failed spawn. The
  // boolean is only for a caller with nothing to say about a "no".
  it("answers the boolean false, without probing, when the settings cannot be read", async () => {
    vi.mocked(loadSettings).mockImplementationOnce(() => {
      throw new Error("EACCES: the agent dir is not readable");
    });

    await expect(rexPanesEnabled(root)).resolves.toBe(false);
    expect(probeCount()).toBe(0);
  });
  describe("rexPaneDecision", () => {
    // The memo is a per-process optimisation over a subprocess, so the one thing
    // it must never do is turn one unlucky probe into the session's answer: a
    // server that was busy for 1500 ms must cost one spawn, not every spawn
    // until pi restarts.
    it("does not cache a failed probe, so one timeout cannot fail the whole session", async () => {
      const rex = join(root, "rex");
      // The shape of a probe that found nothing to talk to.
      writeFileSync(rex, "#!/bin/sh\nexit 1\n");
      chmodSync(rex, 0o755);
      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: false, reason: "probe-failed" });
      expect(probeCount()).toBe(0);

      // The server answers again: the next spawn asks the CLI again rather than
      // serving the cached "no".
      writeFileSync(rex, `#!/bin/sh\nprintf 'call\\n' >> ${callLog}\necho '{"rex_version":"0.0.1793420730"}'\n`);
      chmodSync(rex, 0o755);
      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: true });
      expect(probeCount()).toBe(1);

      // And now that there is an answer worth keeping, the subprocess is not paid
      // for again.
      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: true });
      expect(probeCount()).toBe(1);
    });

    // A settings file that cannot be read is a failure to answer, not a "no":
    // the caller has to be able to say so rather than claim panes are off. The
    // markers are set (the suite's fixture above), which is the case this reason
    // exists for: inside Rex, a spawn that cannot tell whether panes were wanted
    // must not be turned into an in-process run.
    it("names a settings file it could not read, and probes nothing", async () => {
      vi.mocked(loadSettings).mockImplementationOnce(() => {
        throw new Error("EACCES: the agent dir is not readable");
      });

      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: false, reason: "settings-unreadable" });
      expect(probeCount()).toBe(0);
    });

    // The other side of that rule, and the reason the marker check comes first:
    // outside Rex in-process is the ordinary modality whatever the settings file
    // holds, so an unreadable one there is not a failure to answer about panes
    // this process was never going to use.
    it("answers outside-rex without reading settings, even when that read would fail", async () => {
      vi.mocked(loadSettings).mockImplementationOnce(() => {
        throw new Error("EACCES: the agent dir is not readable");
      });
      vi.mocked(loadSettings).mockClear();
      delete process.env.REX_SESSION;
      delete process.env.REX_BLOCK;

      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: false, reason: "outside-rex" });
      // Never read: the markers are asked before the settings, so the throw above
      // is not reached and nothing is probed.
      expect(loadSettings).not.toHaveBeenCalled();
      expect(probeCount()).toBe(0);
      // And it would have thrown: spending the queued failure here is what shows
      // the answer above did not depend on a read that happened to succeed.
      expect(() => loadSettings(root)).toThrow("EACCES");
    });

    // `rexPanesEnabled` is the boolean view of the same memo: two callers must
    // not disagree, so a true decision is served from the one probe.
    it("answers the boolean from the same decision", async () => {
      await expect(rexPanesEnabled(root)).resolves.toBe(true);
      await expect(rexPaneDecision(root)).resolves.toEqual({ panes: true });
      expect(probeCount()).toBe(1);
    });
  });
});
