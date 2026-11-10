// Behaviour tests for jj workspace isolation.
//
// The fixture is a real jj repo, not a fake: every case exercises what jj
// actually does with workspaces, snapshots, revsets and bookmarks — the three
// teardown bugs this module exists to avoid (a discarded unsnapshotted edit, a
// destroyed committed stack, a clobbered bookmark) are all jj behaviour, and a
// stub would prove nothing about them.
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
 * The whole file runs on a PATH this file builds itself: two binaries, no `djo`.
 *
 * `createWorkspace` runs the destination repo's `djo` hooks on every copy it
 * makes, and `djo` is the human's tool — not a dependency of this package. With
 * the inherited PATH, a host that has one (this machine does) runs the host's
 * `djo hook post-start` and `copy-ignored` against a throwaway repo in every case
 * below, while a host without one exercises a different path altogether: the
 * suite would be testing the machine, not the module. One directory holding a
 * `jj` symlink gives every host the same answer — no djo, so preparation is inert
 * — and the cases that DO need a `djo` prepend their own fixture, which is then
 * the only binary that can answer.
 *
 * `git` is the one other entry, and it is not optional: `jj workspace add` in a
 * colocated repo shells out to the git process on PATH. Both are resolved once,
 * from the host PATH, before the override.
 *
 * A missing `jj` or `git` is a failure stated in words, never a skip: the suite
 * would otherwise pass by testing nothing.
 */
function requireOnPath(bin: string): string {
  try {
    const found = execFileSync("bash", ["-c", `command -v ${bin}`], { encoding: "utf-8" }).trim();
    if (found !== "") return found;
  } catch {
    // fall through to the explicit error
  }
  throw new Error(`${bin} is required for this suite: workspace isolation IS jj behaviour`);
}
/** The isolated PATH entry: `jj`, the `git` it shells out to, and nothing else. */
const jjOnlyBin = mkdtempSync(join(tmpdir(), "pi-ws-bin-"));
for (const bin of ["jj", "git"]) symlinkSync(requireOnPath(bin), join(jjOnlyBin, bin));

let hostPath: string | undefined;
beforeEach(() => {
  hostPath = process.env.PATH;
  process.env.PATH = jjOnlyBin;
});
afterEach(() => {
  // Assigning the string "undefined" when PATH was unset is not the same thing as
  // having no PATH: delete the variable instead.
  if (hostPath === undefined) delete process.env.PATH;
  else process.env.PATH = hostPath;
});
afterAll(() => {
  rmSync(jjOnlyBin, { recursive: true, force: true });
});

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
 * A throwaway base outside any jj repo.
 *
 * Deliberately not `os.tmpdir()`: on macOS that is `/private/tmp`, which is
 * itself a colocated repo on this machine (djo leaves one behind), so a
 * directory created there *is* in a jj workspace and "outside a repo" cannot be
 * tested. `/var/tmp` is the same kind of throwaway location with no repo above
 * it.
 */
function tmpBase(): string {
  return existsSync("/var/tmp") ? "/var/tmp" : tmpdir();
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
    // In a repo-free base: a directory inside `/private/tmp`'s own repo would
    // answer "yes" for the wrong reason (its parent cannot be snapshotted) and
    // the test would pass without ever reaching the not-a-workspace branch.
    const plain = mkdtempSync(join(tmpBase(), "pi-ws-plain-"));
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

  it("pruneWorkspaces snapshots a workspace's unsnapshotted edit before forgetting it", async () => {
    // The shutdown prune can run over a workspace no jj command ever ran in — a
    // crash, or a quit mid-run — and `jj workspace forget` discards exactly those
    // edits. Snapshotting first is what keeps the prune from being a delete.
    const ws = await newWorkspace("prune-snapshot");
    const change = jj(ws.path, "log", "-r", "@", "--no-graph", "-T", "change_id");
    writeFileSync(join(ws.path, "never-seen.txt"), "written and never snapshotted\n");

    await pruneWorkspaces(pi, repoDir, [ws.name]);

    expect(jj(repoDir, "workspace", "list")).not.toContain(ws.name);
    expect(existsSync(ws.path)).toBe(false);
    expect(jj(repoDir, "diff", "-r", change, "--summary")).toContain("never-seen.txt");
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

// The two shapes the plan's hostile cases ask for: a teardown that cannot name
// one stack, and a `workspace add` that failed after it registered something.
describe("workspace — chain shapes and failed creation", () => {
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
    for (const name of leftoverAgentWorkspaces("diamond")) {
      rmSync(join(tmpdir(), name), { recursive: true, force: true });
    }
  });

  async function workspaceFor(agentId: string) {
    const ws = (await createWorkspace(pi, repoDir, agentId))!;
    expect(ws).toBeDefined();
    created.push(ws.path);
    return ws;
  }

  it("keeps the workspace and names no bookmark when roots() finds two stacks", async () => {
    // The agent left its own change at @, and a second child of the base sits
    // beside it — a diamond, not a chain. One bookmark cannot carry both, and
    // picking either silently would drop the other on a rebase, so teardown
    // stops and leaves the only copy of all of it on disk.
    const ws = await workspaceFor("diamond");
    writeFileSync(join(ws.path, "agent.txt"), "agent work\n");
    const agentChange = jj(ws.path, "log", "-r", "@", "--no-graph", "-T", "change_id");
    jj(ws.path, "describe", "-m", "agent work");
    jj(ws.path, "new", "-m", "sibling", "-r", ws.baseChange);
    jj(ws.path, "new", "-m", "merge", agentChange, "@");

    const result = await cleanupWorkspace(pi, repoDir, ws, "left a diamond");

    expect(result.hasChanges).toBe(true);
    expect(result.bookmark).toBeUndefined();
    expect(result.changeIds?.length).toBe(3);
    expect(existsSync(join(ws.path, "agent.txt"))).toBe(true);
    expect(jj(repoDir, "workspace", "list")).toContain(ws.name);
    // Nothing half-done: no bookmark was placed on either stack.
    const bookmarks = jj(repoDir, "bookmark", "list", "glob:pi-agent-*", "-T", 'name ++ "\n"');
    expect(bookmarks).toBe("");
  });

  it("forgets a workspace whose add reported failure after registering it", async () => {
    // `jj workspace add` can die after it has written the registration and the
    // directory — a timeout kills jj, not what it already did. Nothing else
    // ever names that workspace, so creation has to clean it up itself.
    const real = realPi();
    const addThenFail = {
      exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        const result = await real.exec(command, args, options);
        if (args.includes("workspace") && args.includes("add")) {
          return { stdout: result.stdout, stderr: "timed out", code: 1, killed: false };
        }
        return result;
      }),
    } as unknown as ExtensionAPI;

    await expect(createWorkspace(addThenFail, repoDir, "diamond-add-fails")).resolves.toBeUndefined();

    expect(jj(repoDir, "workspace", "list")).not.toContain("pi-agent-diamond-add-fails");
    expect(leftoverAgentWorkspaces("diamond-add-fails")).toEqual([]);
  });
});

/** Agent-named directories still under the temp dir for one id — leaks from a failed create. */
function leftoverAgentWorkspaces(agentId: string): string[] {
  return readdirSync(tmpdir()).filter((name) => name.startsWith(`pi-agent-${agentId}-`));
}

// A new workspace is a copy of tracked files and nothing else, so an isolated
// agent that needs `npm test` lands without a dependency tree. The repo's own
// `djo` is what prepares it — and `djo` is the human's tool, absent on most
// hosts, so its absence has to be silent while its failures must never cost the
// spawn its workspace.
describe("createWorkspace — the repo's djo hooks", () => {
  let repoDir: string;
  let binDir: string;
  let logFile: string;
  let savedPath: string | undefined;
  let created: string[];
  /** What the code under test printed: warnings and errors are both captured. */
  let warnSpy: ReturnType<typeof vi.spyOn>;
  let printed: ReturnType<typeof vi.spyOn>[];

  /**
   * A `djo` that records what it was asked, where, and fails on demand.
   *
   * The version probe answers 0 so the fixture is "installed" unless
   * FAKE_DJO_VERSION_EXIT says otherwise; `hook` exits with FAKE_DJO_HOOK_EXIT,
   * and the stderr line it leaves behind is what the one warning has to quote.
   */
  const FAKE_DJO = `#!/bin/sh
{ printf 'cwd=%s' "$PWD"; for a in "$@"; do printf ' arg=%s' "$a"; done; printf '\\n'; } >> "$FAKE_DJO_LOG"
case "$1" in
  --version) exit "\${FAKE_DJO_VERSION_EXIT:-0}" ;;
  hook) echo "hook output" >&2; exit "\${FAKE_DJO_HOOK_EXIT:-0}" ;;
  copy-ignored) echo "copy output" >&2; exit "\${FAKE_DJO_COPY_EXIT:-0}" ;;
  *) exit 0 ;;
esac
`;

  /** Install the fixture as the first `djo` on PATH; jj stays where it was. */
  function installFakeDjo(): void {
    const file = join(binDir, "djo");
    writeFileSync(file, FAKE_DJO);
    chmodSync(file, 0o755);
    process.env.PATH = `${binDir}:${savedPath}`;
  }

  /**
   * The PATH with no `djo` in it.
   *
   * Absence needs no derivation here: the file-level fixture path IS a `jj`
   * symlink and nothing else (see the top of this file). Filtering the host PATH
   * down to directories that hold no `djo` would also drop `jj` on a host where
   * both share a bin directory, leaving the case unable to create the workspace
   * it is meant to observe.
   */
  function pathWithoutDjo(): string {
    return jjOnlyBin;
  }

  /** Every recorded djo call, oldest first, minus the once-per-process probe. */
  function djoCalls(): string[] {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, "utf-8")
      .split("\n")
      .filter((line) => line && !line.endsWith("arg=--version"));
  }

  function versionCalls(): string[] {
    if (!existsSync(logFile)) return [];
    return readFileSync(logFile, "utf-8")
      .split("\n")
      .filter((line) => line.endsWith("arg=--version"));
  }

  function warnings(): string[] {
    return warnSpy.mock.calls.map((call: unknown[]) => call.map(String).join(" "));
  }

  // A fresh module per test: the `djo --version` answer is cached for the life of
  // the module, and this block installs and removes djo between tests — the
  // cache has to start empty or "no djo" would reuse the previous test's answer.
  let mod: typeof import("../src/workspace.js");
  beforeEach(async () => {
    repoDir = mkRepo();
    binDir = mkdtempSync(join(tmpdir(), "pi-djo-bin-"));
    logFile = join(binDir, "calls.log");
    savedPath = process.env.PATH;
    created = [];
    process.env.FAKE_DJO_LOG = logFile;
    delete process.env.FAKE_DJO_HOOK_EXIT;
    delete process.env.FAKE_DJO_COPY_EXIT;
    delete process.env.FAKE_DJO_VERSION_EXIT;
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    printed = [warnSpy, vi.spyOn(console, "error").mockImplementation(() => {})];
    vi.resetModules();
    mod = await import("../src/workspace.js");
  });

  afterEach(() => {
    for (const spy of printed) spy.mockRestore();
    if (savedPath === undefined) delete process.env.PATH;
    else process.env.PATH = savedPath;
    delete process.env.FAKE_DJO_LOG;
    delete process.env.FAKE_DJO_HOOK_EXIT;
    delete process.env.FAKE_DJO_COPY_EXIT;
    delete process.env.FAKE_DJO_VERSION_EXIT;
    for (const path of created) rmSync(path, { recursive: true, force: true });
    rmSync(binDir, { recursive: true, force: true });
    rmSync(repoDir, { recursive: true, force: true });
  });

  /** Create a workspace with the fresh module and track it for cleanup. */
  async function createOne(agentId: string, pi: ExtensionAPI = realPi(), caller = repoDir) {
    const ws = await mod.createWorkspace(pi, caller, agentId);
    expect(ws).toBeDefined();
    created.push(ws!.path);
    return ws!;
  }

  it("runs the hook and the copy in the new workspace, from the caller's name", async () => {
    installFakeDjo();
    // A sibling that sorts BEFORE `default` in `jj workspace list`, so the
    // caller's own line is not the first one: the name handed to djo has to come
    // from matching the caller's root against the listing, not from "the first
    // line". The premise holds on every jj: whatever marker a release prints,
    // the caller's line still starts with its own name.
    const siblingRoot = mkdtempSync(join(tmpdir(), "pi-ws-sibling-"));
    created.push(siblingRoot);
    const sibling = join(siblingRoot, "sibling");
    jj(repoDir, "workspace", "add", sibling, "--name", "aaa-sibling");
    expect(
      jj(repoDir, "workspace", "list")
        .split("\n")
        .findIndex((line) => line.startsWith("default")),
    ).toBeGreaterThan(0);

    const ws = await createOne("djo-hooks");

    // In order, and in the workspace — not in the caller's directory: a hook run
    // in the source would prepare the wrong copy (or fail on a dirty @).
    // The fixture logs the shell's `$PWD`, which is the physical directory — on
    // macOS `tmpdir()` is a symlink, so both sides are realpath'd.
    const at = realpathSync(ws.path);
    expect(djoCalls()).toEqual([
      `cwd=${at} arg=hook arg=post-start`,
      `cwd=${at} arg=copy-ignored arg=--from arg=default`,
    ]);
    expect(warnings()).toEqual([]);
  });

  it("probes djo --version once for the whole process", async () => {
    installFakeDjo();

    await createOne("djo-probe-1");
    await createOne("djo-probe-2");

    expect(versionCalls().length).toBe(1);
    expect(djoCalls().length).toBe(4);
  });

  it("says nothing and still returns the workspace without djo", async () => {
    // Every directory holding a djo is gone; jj is not, so creation still works.
    process.env.PATH = pathWithoutDjo();

    const ws = await createOne("no-djo");

    expect(existsSync(ws.path)).toBe(true);
    expect(djoCalls()).toEqual([]);
    expect(warnings()).toEqual([]);
    expect(printed[1]).not.toHaveBeenCalled();
  });

  // The caller's workspace name is only ever consumed by `djo copy-ignored --from`,
  // and reading it is a `jj workspace list` child process. Without djo nothing can
  // read the result, so the spawn must not happen at all.
  it("does not probe the caller's workspace name without djo", async () => {
    process.env.PATH = pathWithoutDjo();
    const real = realPi();
    const commands: string[] = [];
    const recording = {
      exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        commands.push(`${command} ${args.join(" ")}`);
        return real.exec(command, args, options);
      }),
    } as unknown as ExtensionAPI;

    const ws = await createOne("no-djo-no-name", recording);

    expect(existsSync(ws.path)).toBe(true);
    expect(commands.filter((line) => line.startsWith("jj workspace list") || line === "jj workspace root")).toEqual([]);
    expect(warnings()).toEqual([]);
  });

  it("warns once about a failing hook and still returns the workspace", async () => {
    installFakeDjo();
    process.env.FAKE_DJO_HOOK_EXIT = "1";

    const ws = await createOne("djo-hook-fails");

    // The unprepared copy is what the agent got before this existed: worth one
    // warning, never the spawn's workspace.
    expect(existsSync(ws.path)).toBe(true);
    const hookWarnings = warnings().filter((line) => line.includes("djo hook post-start"));
    expect(hookWarnings.length).toBe(1);
    expect(hookWarnings[0]).toContain("hook output"); // the stderr line, named
    // And the copy still ran: one failure does not cancel the other step.
    expect(djoCalls().filter((line) => line.includes("copy-ignored")).length).toBe(1);
  });

  it("warns once about a failing copy and still returns the workspace", async () => {
    installFakeDjo();
    process.env.FAKE_DJO_COPY_EXIT = "2";

    const ws = await createOne("djo-copy-fails");

    expect(existsSync(ws.path)).toBe(true);
    const copyWarnings = warnings().filter((line) => line.includes("djo copy-ignored"));
    expect(copyWarnings.length).toBe(1);
    expect(copyWarnings[0]).toContain("copy output");
    // The hook succeeded, so it has nothing to say: one warning, not two.
    expect(warnings().length).toBe(1);
  });

  // A listing from which no caller can be derived: jj answers `workspace root`
  // with a path no line names, so there is nothing to copy from. The hook needs
  // no source and still runs, and nothing is said about the copy that was
  // skipped — a source that cannot be derived is not a failure.
  it("runs the hook and skips the copy when no listed workspace is the caller's", async () => {
    installFakeDjo();
    const real = realPi();
    const unlisted = {
      exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        const result = await real.exec(command, args, options);
        // Only the bare `workspace root` — the probe the name lookup asks. The
        // `--ignore-working-copy` probe createWorkspace makes must keep
        // answering truthfully, or no workspace would be created at all.
        if (command === "jj" && args.join(" ") === "workspace root") {
          return { ...result, stdout: `${tmpdir()}/pi-ws-no-such-workspace\n` };
        }
        return result;
      }),
    } as unknown as ExtensionAPI;

    const ws = await createOne("djo-no-current", unlisted);

    expect(djoCalls()).toEqual([`cwd=${realpathSync(ws.path)} arg=hook arg=post-start`]);
    expect(warnings()).toEqual([]);
    expect(printed[1]).not.toHaveBeenCalled();
  });

  // `jj workspace list` QUOTES a name that needs it, so a caller in such a
  // workspace is listed as `"my feature"` — the name handed to djo must be the
  // name, not jj's printing of it, or every spawn in that repo warns because
  // `--from '"my feature"'` names no workspace.
  it("passes a quoted caller name unquoted", async () => {
    installFakeDjo();
    const quotedRoot = mkdtempSync(join(tmpdir(), "pi-ws-quoted-"));
    created.push(quotedRoot);
    const quoted = join(quotedRoot, "my-feature");
    jj(repoDir, "workspace", "add", quoted, "--name", "my feature");
    // The premise, and it holds on every jj: a name with a space in it is printed
    // quoted, in the template form too. Without the quotes there is nothing to
    // unquote and the case would prove nothing.
    expect(jj(quoted, "workspace", "list")).toContain('"my feature"');

    const ws = await createOne("djo-quoted", realPi(), quoted);

    expect(djoCalls()).toEqual([
      `cwd=${realpathSync(ws.path)} arg=hook arg=post-start`,
      `cwd=${realpathSync(ws.path)} arg=copy-ignored arg=--from arg=my feature`,
    ]);
    expect(warnings()).toEqual([]);
  });

  // A name field this parse does not know is NOT a workspace name. jj's printed
  // text handed to `djo copy-ignored --from` names no workspace, so every spawn in
  // such a repo would fail the copy and warn about it; no name copies nothing, and
  // the hook — which needs no source — still runs.
  it("skips the copy when a quoted caller name cannot be unquoted", async () => {
    installFakeDjo();
    const real = realPi();
    const unparseable = {
      exec: vi.fn(async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
        const result = await real.exec(command, args, options);
        if (command !== "jj") return result;
        const asked = args.join(" ");
        // The caller's root, and a listing that names it with a name field that
        // is an unterminated quote — a quoting style the parse does not know.
        if (asked === "workspace root") return { ...result, stdout: "/tmp/pi-ws-unquoted\n" };
        if (asked.startsWith("workspace list")) {
          return { ...result, stdout: '"broken\t/tmp/pi-ws-unquoted\n' };
        }
        return result;
      }),
    } as unknown as ExtensionAPI;

    const ws = await createOne("djo-bad-quote", unparseable);

    expect(djoCalls()).toEqual([`cwd=${realpathSync(ws.path)} arg=hook arg=post-start`]);
    expect(warnings()).toEqual([]);
  });

  // A name may contain the marker's own text: a sibling called `a (current) b` is
  // a name, not a marker, and must not be mistaken for the caller — the caller is
  // found by its root, so no line's spelling can steal it.
  it("does not let a sibling named like the marker steal the caller's name", async () => {
    installFakeDjo();
    const siblingRoot = mkdtempSync(join(tmpdir(), "pi-ws-marker-"));
    created.push(siblingRoot);
    const sibling = join(siblingRoot, "sibling");
    jj(repoDir, "workspace", "add", sibling, "--name", "a (current) b");
    // It sorts first, which is the least forgiving position for it to sit in.
    expect(jj(repoDir, "workspace", "list").split("\n")[0]).toContain("a (current) b");

    const ws = await createOne("djo-marker-sibling");

    expect(djoCalls()).toEqual([
      `cwd=${realpathSync(ws.path)} arg=hook arg=post-start`,
      `cwd=${realpathSync(ws.path)} arg=copy-ignored arg=--from arg=default`,
    ]);
  });

  // The caller's own name may contain the marker's text too: a caller named
  // `x (current)` is found by its root like any other, and its name reaches djo
  // verbatim as one argument.
  it("reads a caller whose own name contains the marker", async () => {
    installFakeDjo();
    const markerRoot = mkdtempSync(join(tmpdir(), "pi-ws-named-marker-"));
    created.push(markerRoot);
    const named = join(markerRoot, "x-current");
    jj(repoDir, "workspace", "add", named, "--name", "x (current)");
    expect(jj(named, "workspace", "list")).toContain('"x (current)"');

    const ws = await createOne("djo-named-marker", realPi(), named);

    expect(djoCalls()).toEqual([
      `cwd=${realpathSync(ws.path)} arg=hook arg=post-start`,
      `cwd=${realpathSync(ws.path)} arg=copy-ignored arg=--from arg=x (current)`,
    ]);
    expect(warnings()).toEqual([]);
  });

  // A `djo` that cannot say what it is is not a working one: no hook, no copy,
  // and no output — the same silence a host without djo gets.
  it("says nothing about a djo that cannot report its version", async () => {
    installFakeDjo();
    process.env.FAKE_DJO_VERSION_EXIT = "1";

    const ws = await createOne("djo-unusable");

    expect(existsSync(ws.path)).toBe(true);
    expect(versionCalls().length).toBe(1); // it was asked once …
    expect(djoCalls()).toEqual([]); // … and nothing followed
    expect(warnings()).toEqual([]);
    expect(printed[1]).not.toHaveBeenCalled();
  });
});
