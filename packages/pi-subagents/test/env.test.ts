// Behaviour tests for the environment block's inputs.
//
// The fixture is a real jj repo, not a fake: what this module reports is jj's
// own `-T` template output, and a stub would only prove that a stub returns the
// string it was handed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { describe, expect, it } from "vitest";
import { detectEnv } from "../src/env.js";

const jj = (cwd: string, ...args: string[]) =>
  execFileSync("jj", args, { cwd, encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] }).trim();

/**
 * Minimal stand-in for pi.exec(): runs the command for real and — like the
 * host's implementation — REPORTS failure in the result instead of rejecting,
 * so `code`/`killed` are what the source has to read.
 */
function fakePi(): ExtensionAPI {
  return {
    exec: async (command: string, args: string[], options?: { cwd?: string; timeout?: number }) => {
      try {
        const stdout = execFileSync(command, args, {
          cwd: options?.cwd,
          encoding: "utf-8",
          stdio: ["ignore", "pipe", "pipe"],
          timeout: options?.timeout,
        });
        return { stdout, stderr: "", code: 0, killed: false };
      } catch (err: any) {
        return { stdout: "", stderr: err.stderr ?? "", code: err.status ?? 1, killed: false };
      }
    },
  } as unknown as ExtensionAPI;
}

/** A colocated jj repo with one commit, so `@` is an empty change to describe. */
function mkJjRepo(): string {
  const dir = mkdtempSync(join(tmpBase(), "pi-env-jj-"));
  jj(dir, "git", "init", "--colocate");
  jj(dir, "commit", "-m", "base");
  return dir;
}

/**
 * The throwaway base both fixtures below are created in — outside any jj repo.
 *
 * Deliberately not `os.tmpdir()`: on macOS that is `/private/tmp`, which is itself
 * a colocated repo on this machine (djo leaves one behind), and every child of it
 * then *is* in a jj workspace — the "no repo here" case could never be reached.
 * `/var/tmp` is the same kind of throwaway location with no repo above it.
 */
function tmpBase(): string {
  return existsSync("/var/tmp") ? "/var/tmp" : tmpdir();
}

/**
 * A throwaway directory outside any jj repo.
 *
 * Self-checking, because "outside a jj repo" is a property of the machine rather
 * than of this file: a base that grew a repo above it would make the case below
 * untestable, and a silent pass is worse than a loud failure here.
 */
function mkPlainDir(): string {
  const dir = mkdtempSync(join(tmpBase(), "pi-env-plain-"));
  expect(() => jj(dir, "workspace", "root")).toThrow();
  return dir;
}

describe("detectEnv", () => {
  it("reports the change id and bookmark of a jj workspace", async () => {
    const dir = mkJjRepo();
    try {
      jj(dir, "bookmark", "create", "feat/x");
      const env = await detectEnv(fakePi(), dir);
      expect(env.isJjWorkspace).toBe(true);
      expect(env.changeId).toMatch(/^[a-z]+$/);
      expect(env.changeId).toBe(jj(dir, "log", "-r", "@", "--no-graph", "-T", "change_id.short()"));
      expect(env.bookmarks).toBe("feat/x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports an empty bookmark list when @ carries none", async () => {
    const dir = mkJjRepo();
    try {
      const env = await detectEnv(fakePi(), dir);
      expect(env.isJjWorkspace).toBe(true);
      expect(env.bookmarks).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports no workspace outside jj", async () => {
    const dir = mkPlainDir();
    try {
      const env = await detectEnv(fakePi(), dir);
      expect(env.isJjWorkspace).toBe(false);
      expect(env.changeId).toBe("");
      expect(env.bookmarks).toBe("");
      expect(env.platform).toBe(process.platform);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reports the workspace and an unknown change when jj cannot read @", async () => {
    const dir = mkJjRepo();
    try {
      // `killed` with exit code 0 is the shape that looks like success to a
      // caller that only checks the exit code (see the same stub in
      // workspace.test.ts). Word-split stdout so a `killed` read that was
      // skipped would hand back a bogus id instead of an obvious "".
      const killedPi = {
        exec: async (_command: string, args: string[]) =>
          args[0] === "log"
            ? { stdout: "zzzzzzzz\tbogus", stderr: "timeout", code: 0, killed: true }
            : { stdout: dir, stderr: "", code: 0, killed: false },
      } as unknown as ExtensionAPI;

      const env = await detectEnv(killedPi, dir);
      expect(env.isJjWorkspace).toBe(true);
      expect(env.changeId).toBe("");
      expect(env.bookmarks).toBe("");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
