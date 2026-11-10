/**
 * workspace-isolation-e2e.test.ts — `isolation: "workspace"` through the real
 * stack: a real jj repo, a real pi-mono session, the real extension, real
 * `createWorkspace`/`cleanupWorkspace`, on a faux model.
 *
 * Coverage sat on either side of this seam and never joined it.
 * test/workspace.test.ts drives real jj but calls createWorkspace/cleanupWorkspace
 * directly, with no agent anywhere. test/agent-manager.test.ts (and -gc, and
 * agent-startup-error) mock ../src/workspace.js entirely and assert only the gate
 * and the fail-loud throw. So the chain the feature actually promises was never
 * pinned end to end: spawn → the child's cwd IS the copy → its edits stay out of
 * the main checkout → cleanup bookmarks them → the result names the bookmark and
 * the jj command that brings it in → the copy is gone.
 *
 * Deliberately faux, not live: a live model may decline to spawn at all, which
 * would look like a pass. Each run pins `live: false` rather than trusting the
 * env var to leave it alone — the pre-publish smoke sets PI_E2E_LIVE globally.
 */
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Context } from "@earendil-works/pi-ai";
import { fauxToolCall } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { setWorkspaceIsolationEnabled } from "../src/workspace.js";
import { agentCall, type FauxReply, type PrintModeRun, runPrintMode } from "./helpers/print-mode-runner.js";

vi.setConfig({ testTimeout: 60_000 });

/** The child creates this in whatever cwd it was actually given. */
const MARKER_FILE = "agent-work.txt";
/** Emitted by the child once its edit has landed. */
const CHILD_MARKER = "CHILD-EDITED-ITS-TREE";
const CHILD_PROMPT = "Create the marker file.";

/**
 * A `djo` that records what it was asked and where, so the extension's own spawn is
 * observable. The version probe answers 0 — "installed" — and every other call exits 0.
 *
 * It has to go FIRST on PATH, because a real `djo` lives on this machine: whichever
 * `djo` resolves first is the one that answers, and the real one writes no
 * `$FAKE_DJO_LOG`. That failure mode is loud — the log stays empty and the case
 * fails — but only a fixture that is first on PATH measures this code.
 */
const FAKE_DJO = `#!/bin/sh
{ printf 'cwd=%s' "$PWD"; for a in "$@"; do printf ' arg=%s' "$a"; done; printf '\\n'; } >> "$FAKE_DJO_LOG"
exit 0
`;

/**
 * Any `djo` call the extension made, oldest first, minus the once-per-process
 * `--version` probe (not preparation).
 */
function readDjoCalls(log: string): string[] {
  return existsSync(log)
    ? readFileSync(log, "utf-8")
        .split("\n")
        .filter((line) => line !== "" && !line.endsWith("arg=--version"))
    : [];
}

const jj = (cwd: string, ...args: string[]): string =>
  execFileSync("jj", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/** A colocated jj repo with one commit, so `jj workspace add -r @-` has a parent. */
function initJjRepo(): string {
  const dir = mkdtempSync(join(tmpdir(), "ws-iso-e2e-"));
  jj(dir, "git", "init", "--colocate");
  writeFileSync(join(dir, "README.md"), "# Test repo");
  jj(dir, "commit", "-m", "initial");
  return dir;
}

function firstUserText(context: Context): string {
  const first = context.messages.find((m) => m.role === "user");
  const content = first?.content;
  if (typeof content === "string") return content;
  return ((content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? "").join("");
}

function toolResultNames(context: Context): string[] {
  return context.messages
    .filter((m) => m.role === "toolResult")
    .map((m) => (m as { toolName?: string }).toolName ?? "");
}

/** Every Agent tool result the parent session received, concatenated. */
function agentResultText(session: Context): string {
  return session.messages
    .filter((m) => m.role === "toolResult" && (m as { toolName?: string }).toolName === "Agent")
    .flatMap((m) => ((m.content ?? []) as Array<{ text?: string }>).map((b) => b.text ?? ""))
    .join("\n");
}

/**
 * One responder for both sessions, split on the first user message.
 *
 * The child writes through the REAL bash tool rather than having the test touch
 * the filesystem for it: the whole question is which directory the agent's own
 * tools resolve against, and writing the file from the test would answer it by
 * assumption.
 */
function respondSpawning(isolation: "workspace" | undefined): (context: Context) => FauxReply {
  return (context: Context): FauxReply => {
    if (firstUserText(context).includes(CHILD_PROMPT)) {
      if (!toolResultNames(context).includes("bash")) {
        return fauxToolCall("bash", { command: `echo isolated > ${MARKER_FILE}` });
      }
      return CHILD_MARKER;
    }
    // Parent: spawn once, then echo the tool result so a lost one fails loudly.
    if (toolResultNames(context).includes("Agent")) {
      return `parent saw: ${agentResultText(context)}`;
    }
    return agentCall({
      // Foreground: this test reads the child's marker out of the parent's
      // inline Agent tool result, which a background spawn replaces with a
      // "started in background" receipt.
      run_in_background: false,
      description: "workspace work",
      prompt: CHILD_PROMPT,
      ...(isolation ? { isolation } : {}),
    });
  };
}

/** How many jj working copies the repo has left besides its own. */
function extraWorkspaces(repo: string): string[] {
  return jj(repo, "workspace", "list")
    .split("\n")
    .filter((line) => line.trim() !== "" && !line.startsWith("default"));
}

describe("workspace isolation e2e (real jj, real pi-mono, faux model)", () => {
  let run: PrintModeRun | undefined;
  const repos: string[] = [];

  afterEach(async () => {
    await run?.dispose();
    run = undefined;
    // Module-level switch: applySettings only applies keys that are PRESENT, so
    // a later run without the key would otherwise inherit whatever this one set.
    setWorkspaceIsolationEnabled(true);
    for (const dir of repos.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("runs the child in the copy and lands its changes on a bookmark, not the main checkout", async () => {
    const repo = initJjRepo();
    repos.push(repo);

    run = await runPrintMode({
      prompt: "Delegate the work.",
      cwd: repo,
      respond: respondSpawning("workspace"),
      live: false,
    });

    // The child's own tools resolved against the copy — the main checkout never
    // saw the file. This is the guarantee; everything below is its bookkeeping.
    expect(existsSync(join(repo, MARKER_FILE))).toBe(false);

    const result = agentResultText(run.parentSession);
    expect(result).toContain(CHILD_MARKER);

    // The result names a bookmark and the jj command that brings it in — the
    // only artifact, since the workspace directory does not survive.
    const bookmark = /Changes are on bookmark `(pi-agent-[^`]+)`/.exec(result)?.[1];
    expect(bookmark).toBeTruthy();
    expect(result).toContain(`jj rebase -r ${bookmark} -d @`);

    // That bookmark exists in the MAIN repo and carries the child's file.
    expect(jj(repo, "log", "-r", bookmark!, "--no-graph", "-T", "bookmarks")).toContain(bookmark!);
    expect(jj(repo, "diff", "-r", bookmark!, "--summary")).toContain(MARKER_FILE);

    // And the copy is gone: the repo is back to its one working copy.
    expect(extraWorkspaces(repo)).toEqual([]);
  });

  it("downgrades to the main checkout when the project set workspaceIsolation: false", async () => {
    const repo = initJjRepo();
    repos.push(repo);
    mkdirSync(join(repo, ".pi"), { recursive: true });
    writeFileSync(join(repo, ".pi", "subagents.json"), JSON.stringify({ workspaceIsolation: false }));

    // The caller passes `isolation: "workspace"` even though the setting drops
    // the parameter from the schema — exactly what a model holding a cached tool
    // spec does, and the case the downgrade (rather than a throw) exists for.
    //
    // Mutation note: the resolver gate (invocation-config) and the manager gate
    // (agent-manager) are redundant on THIS path, so removing either one alone
    // leaves this test green — verified, not assumed. That is the point of the
    // second gate, which exists for cross-extension RPC, where options skip the
    // resolver entirely. This test pins the behaviour and goes red when both are
    // gone; each gate is pinned individually by its own unit test.
    run = await runPrintMode({
      prompt: "Delegate the work.",
      cwd: repo,
      respond: respondSpawning("workspace"),
      live: false,
    });

    const result = agentResultText(run.parentSession);
    expect(result).toContain(CHILD_MARKER);

    // Ran in the main checkout: the file is right there, and no bookmark was made.
    expect(existsSync(join(repo, MARKER_FILE))).toBe(true);
    expect(jj(repo, "log", "-r", "bookmarks(glob:'pi-agent-*')", "--no-graph", "-T", "change_id")).toBe("");
    expect(extraWorkspaces(repo)).toEqual([]);

    // Silent by design — no per-result note, which is why the tool description
    // drops the isolation bullet alongside the parameter (see index.ts).
    expect(result).not.toContain("Changes are on bookmark");
  });

  // What an isolated workspace is *prepared with* is the destination repo's business, and the
  // chain is `jj workspace add` → `djo hook post-start` → `djo copy-ignored --from <caller's
  // workspace>`. test/workspace.test.ts pins that ordering against an injected `exec`; this
  // pins it against the spawn a real run makes. The fake goes first on PATH so the log is the
  // pins it against the spawn a real run makes. The hazard is order, not silence: whichever
  // `djo` resolves first answers, so the fixture must be first — a real `djo` earlier on PATH
  // runs instead and writes no `$FAKE_DJO_LOG`, which fails this case loudly on its empty log
  // rather than letting it pass on a foreign binary's good behaviour.
  it("runs the repo's djo hooks inside the workspace it just made", async () => {
    const repo = initJjRepo();
    repos.push(repo);
    const binDir = mkdtempSync(join(tmpdir(), "ws-iso-djo-"));
    const log = join(binDir, "calls.log");
    writeFileSync(join(binDir, "djo"), FAKE_DJO);
    chmodSync(join(binDir, "djo"), 0o755);

    const savedPath = process.env.PATH;
    process.env.FAKE_DJO_LOG = log;
    process.env.PATH = `${binDir}:${savedPath ?? ""}`;
    let calls: string[];
    let afterDispose: string[];
    try {
      run = await runPrintMode({
        prompt: "Delegate the work.",
        cwd: repo,
        respond: respondSpawning("workspace"),
        live: false,
      });
      // Minus the once-per-process `--version` probe, which is not preparation.
      calls = readDjoCalls(log);
      // Teardown, in the open: the read above happened while the run was still
      // alive, so a `djo` call made by the dispose hook would land AFTER it and be
      // invisible there. Reading again once the workspace is disposed is what makes
      // "no preparation after the copy" checkable rather than asserted.
      await run.dispose();
      run = undefined;
      afterDispose = readDjoCalls(log);
    } finally {
      // Assigning the string "undefined" when PATH was unset is not the same thing
      // as having no PATH: delete the variable instead.
      if (savedPath === undefined) delete process.env.PATH;
      else process.env.PATH = savedPath;
      delete process.env.FAKE_DJO_LOG;
      rmSync(binDir, { recursive: true, force: true });
    }

    // The two preparations, in this order — and, asserted below, the whole of them.
    expect(calls).toHaveLength(2);
    const workspacePath = /^cwd=(.+?) arg=hook arg=post-start$/.exec(calls[0])?.[1];
    expect(workspacePath, calls[0]).toBeTruthy();
    // In the NEW workspace: the copy the agent will use, named `pi-agent-*` by
    // createWorkspace and never the caller's own checkout.
    expect(workspacePath!.split("/").pop()).toMatch(/^pi-agent-.+-[0-9a-f]{8}$/);
    expect(workspacePath).not.toBe(repo);
    // The source is the workspace this run was called FROM — a fixture repo whose only
    // workspace is jj's `default` — not the literal `main` a hardcoded call would name.
    expect(calls[1]).toBe(`cwd=${workspacePath} arg=copy-ignored arg=--from arg=default`);
    // Teardown hooks do not run either: the same log, read again after the
    // workspace was disposed, still names exactly these two calls.
    expect(afterDispose).toEqual(calls);
  });
});
