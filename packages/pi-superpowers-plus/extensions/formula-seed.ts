import { existsSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { piExec, status } from "pi-vcs";
import { detectRepoLocalShadow, FORMULA_FILENAME, seedFormula } from "./formula-seed.mjs";

/**
 * Warn when a repo-local formula at bd search path #2 shadows the packaged one seeded at path #3.
 * bd takes the FIRST hit, so a stale `<checkout-root>/.beads/formulas/` copy silently wins while our
 * user-level symlink still looks correct — this is the only place that silence gets broken. The
 * checkout root is resolved the way bd does it, through pi-vcs: `status().base` is the checkout the
 * work is based on — the primary workspace of a git worktree or a jj workspace, never the feature
 * copy the session stands in — in whichever VCS the developer has (a git-only probe cannot see a
 * jj checkout at all). Advisory only: never throws, never writes (beyond the one-time colocation
 * `detect` performs on a non-colocated jj checkout, which `status` reports in its notices), and a
 * missing `pi` or a directory that is no checkout is a silent no-op.
 */
export async function warnOnRepoLocalShadow({ pi, cwd, sourcePath, warn = console.warn }) {
  try {
    if (typeof pi?.exec !== "function") return; // loaded without a pi api: nothing to resolve with
    // The whole api object, not its `exec` method: `pi.exec` is a method, and a detached reference
    // loses its receiver — `piExec({ exec: (...args) => exec(...args) })` calls an unbound function
    // and a host that reads `this` inside `exec` fails in a way that only shows up at runtime.
    const { base } = await status(piExec(pi), cwd);
    if (!base) return; // no checkout here: no checkout root to check
    const shadow = await detectRepoLocalShadow(base, sourcePath);
    if (!shadow) return;
    warn(
      `[pi-superpowers-plus] repo-local formula shadows the packaged one: ${shadow.path} differs from ${shadow.sourcePath}; bd reads the repo-local copy. Remove it, or symlink it to the packaged formula, to track the package.`,
    );
  } catch {
    // advisory check: a failure here must never surface as a startup error
  }
}

// Auto-seeds the bundled superpowers-workflow formula into user-level ~/.beads/formulas/
// (bd formula search path #3) as a symlink into this installed package, so every beads project
// finds it with zero per-project setup. Runs before session_start; a failed seed is a silent
// no-op (never a startup error). The shadow check below is the one thing that must be visible:
// a repo-local copy at search path #2 outranks the seed, and nothing else reports that.
export default function formulaSeed(pi?: ExtensionAPI) {
  const here = fileURLToPath(new URL(".", import.meta.url));
  const source = path.join(here, "..", "formulas", FORMULA_FILENAME);
  if (!existsSync(source)) return; // no bundled formula in this copy — nothing to seed

  const targetDir = path.join(os.homedir(), ".beads", "formulas");
  void seedFormula(source, targetDir).then(({ action }) => {
    if (action === "linked" || action === "relinked") {
      console.log(`[pi-superpowers-plus] seeded formula symlink: ${targetDir}/${FORMULA_FILENAME}`);
    }
  });

  void warnOnRepoLocalShadow({ pi, cwd: process.cwd(), sourcePath: source });
}
