/**
 * `land`: the one mutating verb a model may call, and the four outcomes a human chooses.
 *
 * This verb exists because landing is the step that could not be shared: git merges by name, jj
 * has no merge at all, and neither of the two shapes can be spelled as the same command line. What
 * *is* shared is the decision — merge the work into the base checkout, push it, keep it, or throw
 * it away — so the decision is the interface (`outcome`) and the command sequence stays private to
 * each VCS, exactly as `commit.ts` and `workspace.ts` do it.
 *
 * Three rules shape the code below.
 *
 * **An outcome is confirmed, never invented.** `merge`, `push` and `discard` rewrite, publish or
 * delete somebody's work, so each of them is refused unless `confirm: true` arrived with it, and the
 * refusal names the outcome it refused. The value itself is not a choice this module can make: it
 * is the answer a human just gave in the finishing flow, which is why the check is "was it
 * confirmed" rather than "was it plausible".
 *
 * **The fold advances the base checkout.** `merge` is also how a wave of isolated copies becomes one
 * branch: with `ref` set, the named tip — the branch or bookmark `commit` reported as `ref`, which
 * may carry a suffix — is folded into the directory `main` lives in (`status.base`), never into the
 * copy it came from. On git that is a merge, run where `main` is checked out (a bare repository has
 * no work tree for a merge to run in — this repo's own shape). On jj it is two rebases, because jj
 * has no merge: the tip is rebased onto the base checkout's head — the accumulated tip of the
 * previous folds, which is what makes the second item of a wave land *on top of* the first instead
 * of replacing it — and the base checkout's own working copy then follows onto the folded tip.
 *
 * **git mutates only in a git checkout.** Every write goes through `mutate`, so a jj checkout never
 * runs a mutating git command: its fold is `jj rebase`, its push is `jj git push`. That is the
 * package's invariant, and this verb is where breaking it would be most tempting (git can merge,
 * jj cannot) and most damaging (a `git merge` inside a colocated checkout records the work twice).
 *
 * `discard` is a teardown and nothing more: it removes the isolated copy, through `workspaceRm`, so
 * the uncommitted-work guard and the "forget, then remove the directory" order are the ones already
 * tested there. It refuses the checkout `main` lives in — that shape has no copy to discard, and on
 * jj a "teardown" of it would forget the primary workspace, which nothing here may ever do.
 *
 * `keep` runs no command at all, not even a probe: it is a report, and a report that asked the VCS
 * questions would be a mutation waiting to be written by accident.
 */
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { head } from "./head.ts";
import { mutate, unset } from "./mutate.ts";
import { readOrFail } from "./read.ts";
import {
  GIT_WORKTREE_LIST_ARGV,
  type Listed,
  parseGitWorktreeList,
  status,
  type VcsStatus,
} from "./status.ts";
import { samePath, workspaceRm } from "./workspace.ts";

/** The four outcomes a human picks from. `keep` is the only one that changes nothing. */
export const LAND_OUTCOMES = ["merge", "push", "keep", "discard"] as const;

export type LandOutcome = (typeof LAND_OUTCOMES)[number];

export interface LandOptions {
  /** The checkout the work is in — the isolated copy, or the developer's own checkout. */
  where: string;
  /** The outcome the human chose in the finishing flow. Never one this verb invents. */
  outcome: LandOutcome;
  /**
   * The name of the work: the branch on git, the bookmark on jj. `merge` folds it and `push`
   * publishes it; when it is absent, the name the checkout is on is used (`status.branch`).
   *
   * For the wave fold it is the `ref` `commit` reported — a taken name may have been suffixed, so
   * it is passed rather than re-derived.
   */
  ref?: string;
  /** Required for every mutating outcome: `merge`, `push` and `discard`. Ignored by `keep`. */
  confirm?: boolean;
}

/** `merge`: fast-forwarding is the common case, and a real merge must not open an editor. */
const GIT_MERGE_ARGV = (ref: string): string[] => ["merge", "--no-edit", ref];
/**
 * `-u origin <ref>`: the upstream is what makes the branch findable from a fresh clone, and `origin`
 * is the remote name every shape this repo serves has. A repository with no `origin` fails loudly
 * with this command line and the remote's own words rather than pushing somewhere else.
 */
const GIT_PUSH_ARGV = (ref: string): string[] => ["push", "-u", "origin", ref];

/**
 * jj's fold, in two steps, in two directories — both measured on jj 0.47.1, because the obvious
 * single-workspace spelling leaves the copy unusable.
 *
 * `-s` (the named tip **and its descendants**) is deliberate: the copy's own working-copy commit is
 * a descendant of the tip, so it has to come along, and `-r` would leave it sitting on a rewritten
 * parent. Running that command **in the copy** is the other half: jj updates the working copy of
 * whichever workspace the command runs in, so the copy is still readable (and still removable)
 * afterwards. Run from the base checkout instead, the same rebase marks the copy's working copy
 * stale — "Error: The working copy is stale (not updated since operation …)" on every later command
 * there — which is exactly the state a fold must not leave behind.
 *
 * The destination is the base checkout's head, read as an id before the first command because it
 * cannot be spelled `@-`: the two commands run in different directories.
 */
const JJ_FOLD_ARGV = (ref: string, baseHead: string): string[] => ["rebase", "-s", ref, "-d", baseHead];
const JJ_FOLLOW_ARGV = (ref: string): string[] => ["rebase", "-d", ref];
const JJ_PUSH_ARGV = (ref: string): string[] => ["git", "push", "-b", ref];

/**
 * `bookmarks` at `@-`: the name the commit the work is *in* carries.
 *
 * `commit` runs `jj bookmark set <name> -r @-`, and after it `@` is a new, empty working-copy commit
 * with no bookmark — so the bookmark at `@` (`status.branch`) answers "nothing names this work" for
 * a copy whose work was named. That answer sends a caller to commit again, which records the work a
 * second time, so the name is read from `@-` before either outcome refuses.
 */
const JJ_TIP_BOOKMARKS_ARGV = ["log", "--no-graph", "-r", "@-", "-T", 'bookmarks ++ "\\n"'];

/**
 * What a failed git merge could not do, and the state it may have left.
 *
 * A conflicting merge is not a command that did nothing: git leaves the checkout **mid-merge** —
 * `UU <paths>` in a status and a `MERGE_HEAD` in the repository — and the next fold into that
 * checkout fails with "Merging is not possible because you have unmerged files" (exit 128). Both
 * states were measured, so the message says what may be there and where to resolve it, instead of
 * promising a checkout that was left as it was.
 */
const MERGE_FAILED = (ref: string, target: string): string =>
  `${ref} was not merged into ${target}: the merge stopped part-way, so ${target} may now be ` +
  "mid-merge — a merge in progress, possibly with conflicted paths — which the next fold into " +
  `that checkout refuses. Read vcs.status in ${target}, then finish or abandon that merge there ` +
  "before retrying";

/** A full commit id: 40 hex characters, which is what `head` and the SDD ledger carry. */
const COMMIT_ID = /^[0-9a-f]{40}$/;

/** What each mutating outcome does, for the refusal that says what it therefore did not do. */
const MUTATION: Record<Exclude<LandOutcome, "keep">, string> = {
  merge: "merges one checkout's work into another",
  push: "publishes commits to the remote",
  discard: "deletes an isolated workspace copy",
};

export async function land(exec: Exec, opts: LandOptions): Promise<string> {
  const outcome = knownOutcome(opts.outcome);
  const ref = unset(opts.ref);

  // Before anything is read, let alone written: an unconfirmed mutation runs no command at all.
  // `keep` is the exception — it changes nothing, so there is nothing to confirm.
  if (outcome !== "keep") requireConfirmation(outcome, opts.where, opts.confirm);
  if (outcome === "keep") {
    return `kept ${opts.where} as it is — nothing to land: no merge, no push, nothing removed`;
  }

  const state = await status(exec, opts.where);

  switch (outcome) {
    case "merge": {
      const folded = named(ref ?? (await tipName(exec, state)), "merge", opts.where, state.vcs);
      if (state.vcs === "git") {
        const target = await mergeCheckout(exec, state);
        assertNotOwnBranch(target, folded);
        await mutate(exec, {
          vcs: "git",
          root: target.path,
          argv: GIT_MERGE_ARGV(folded),
          verb: "land",
          failure: MERGE_FAILED(folded, target.path),
        });
        return `merged ${folded} into the base checkout at ${target.path}`;
      }
      // A jj fold names the commit twice, and the first rebase rewrites it: a raw commit id would
      // leave the base checkout sitting on the pre-rebase copy while the name moved on.
      if (COMMIT_ID.test(folded)) {
        throw new VcsError(
          `land merge: ${folded} is a commit id, and a jj fold rebases the commit it names — pass ` +
            "the bookmark name that points at it (the ref vcs commit reports); nothing was merged",
          "land",
        );
      }
      const baseHead = await head(exec, state.base);
      await mutate(exec, {
        vcs: "jj",
        root: state.root,
        argv: JJ_FOLD_ARGV(folded, baseHead.id),
        verb: "land",
        failure:
          `${folded} was not rebased onto ${baseHead.id}; nothing was folded, and the copy at ` +
          `${state.root} is still on the commit it was on`,
      });
      await mutate(exec, {
        vcs: "jj",
        root: state.base,
        argv: JJ_FOLLOW_ARGV(folded),
        verb: "land",
        failure:
          `${folded} is now on top of ${baseHead.id}, but the base checkout's working copy did ` +
          "not follow it; run jj rebase -d from the base checkout before reading head",
      });
      return `folded ${folded} onto the base checkout at ${state.base} with jj rebase`;
    }

    case "push": {
      const published = named(ref ?? (await tipName(exec, state)), "push", opts.where, state.vcs);
      const argv = state.vcs === "git" ? GIT_PUSH_ARGV(published) : JJ_PUSH_ARGV(published);
      await mutate(exec, {
        vcs: state.vcs,
        root: state.root,
        argv,
        verb: "land",
        failure: `${published} was not pushed; the remote still holds whatever it held before`,
      });
      return state.vcs === "git"
        ? `pushed ${published} to origin, with an upstream`
        : `pushed the bookmark ${published}`;
    }

    case "discard": {
      // `root === base` means there is no isolated copy here: this is the checkout `main` lives in.
      // Removing it is not a teardown, and on jj it would forget the primary workspace.
      if (samePath(state.root, state.base)) {
        throw new VcsError(
          `land discard: ${state.root} is the base checkout, not an isolated workspace copy — land ` +
            "removes a copy, never the checkout main lives in; nothing was removed",
          "land",
        );
      }
      await workspaceRm(exec, state.root);
      const named = ref ?? state.branch;
      return `discarded the isolated workspace copy at ${state.root}${
        named === undefined ? "" : `; ${named} and the commits it holds are untouched`
      }`;
    }
  }

  // Unreachable: `knownOutcome` has already refused everything outside the four.
  throw new VcsError(`land: unknown outcome: ${String(outcome)}`, "land");
}

/**
 * The directory a git fold runs in: the base checkout when it has a work tree, else the checkout
 * that has `main` checked out.
 *
 * `status.base` is the repository's main worktree, and in this repo's own shape — a **bare**
 * repository with `main` and every feature as sibling worktrees — that is the bare directory
 * itself. A merge cannot run there at all: git answers "fatal: this operation must be run in a work
 * tree" (measured, git 2.54). So the fold follows the branch: the base directory is used when it is
 * a work tree, and otherwise the worktree whose `branch` line is `main` — the same name
 * `mergeBase` measures ranges from — is. A repository where no checkout holds `main` is refused,
 * because there is nowhere the fold could happen and inventing a directory would be worse than
 * saying so.
 */
/** The worktree a git fold runs in, and the branch it has checked out (absent when detached). */
interface MergeCheckout {
  path: string;
  branch?: string;
}

async function mergeCheckout(exec: Exec, state: VcsStatus): Promise<MergeCheckout> {
  const result = await readOrFail(exec, "git", state.root, GIT_WORKTREE_LIST_ARGV, {
    verb: "land",
    consequence: `the checkout ${state.base}'s worktrees live in could not be read`,
    stopped: "land stopped rather than merge somewhere it could not identify",
  });
  const listed = parseGitWorktreeList(result.stdout);

  const base = listed.find((entry) => samePath(entry.path, state.base));
  if (base !== undefined && base.bare !== true) return { path: base.path, branch: branchNameOf(base) };

  const holdsMain = listed.find((entry) => entry.bare !== true && entry.branch === "refs/heads/main");
  if (holdsMain !== undefined) return { path: holdsMain.path, branch: branchNameOf(holdsMain) };

  throw new VcsError(
    `land merge: ${state.base} has no work tree and no checkout in this repository has main ` +
      "checked out, so the work could not be merged anywhere; nothing was merged — check main out " +
      "in a checkout and land from there",
    "land",
  );
}

/**
 * Refuse a fold of the branch the target checkout already has checked out.
 *
 * Measured, and the worst failure this verb could have: in a plain clone sitting on `feat-x`,
 * `git merge --no-edit feat-x` prints "Already up to date" and **exits 0**, so `land` reported
 * "merged feat-x into the base checkout" while `main` stayed where it was and the tree was still on
 * `feat-x`. The no-op is a successful command, so no exit code catches it — the branch names are the
 * only evidence, and the only honest answer is to stop and name the two ways to do it properly.
 */
function assertNotOwnBranch(target: MergeCheckout, folded: string): void {
  if (target.branch !== folded) return;
  throw new VcsError(
    `land merge: ${target.path} already has ${folded} checked out, so merging it would report ` +
      `"Already up to date" and land nothing. Check out the branch this work should land on in ` +
      `${target.path} — or land from the isolated copy whose branch is ${folded}; nothing was merged`,
    "land",
  );
}

/** `refs/heads/<name>` → `<name>`; anything else is not a branch this module compares by name. */
function branchNameOf(entry: Listed): string | undefined {
  const ref = entry.branch;
  const prefix = "refs/heads/";
  return ref !== undefined && ref.startsWith(prefix) ? ref.slice(prefix.length) : undefined;
}

/**
 * The name the work carries: git's branch, or the bookmark at jj's `@-` — see
 * `JJ_TIP_BOOKMARKS_ARGV` for why `status.branch` is not the same question on jj.
 */
async function tipName(exec: Exec, state: VcsStatus): Promise<string | undefined> {
  if (state.vcs === "git") return state.branch;
  const result = await readOrFail(exec, "jj", state.root, JJ_TIP_BOOKMARKS_ARGV, {
    verb: "land",
    consequence: `the name of the commit at @- in ${state.root} could not be read`,
    stopped: "land stopped rather than land work it could not name",
  });
  const [first] = result.stdout.trim().split(/\s+/);
  return first === undefined || first === "" ? undefined : first;
}

/** The outcome, or a refusal by name — an unrecognised value is never a default. */
function knownOutcome(value: unknown): LandOutcome {
  const found = LAND_OUTCOMES.find((each) => each === value);
  if (found !== undefined) return found;
  throw new VcsError(
    `land: unknown outcome: ${JSON.stringify(value ?? null)} — land takes ` +
      `${LAND_OUTCOMES.slice(0, -1).join(", ")} or ${LAND_OUTCOMES[LAND_OUTCOMES.length - 1]}; ` +
      "the outcome is the one the human chose, never one this verb picks",
    "land",
  );
}

/** Refuse a mutating outcome that did not arrive confirmed, naming the outcome and what it does. */
function requireConfirmation(outcome: LandOutcome, where: string, confirm: boolean | undefined): void {
  if (outcome === "keep" || confirm === true) return;
  throw new VcsError(
    `land: refusing the "${outcome}" outcome for ${where} without confirm: true — ${outcome} ` +
      `${MUTATION[outcome as Exclude<LandOutcome, "keep">]} and cannot be undone by reading, so it ` +
      `is run only once the human has chosen it: call vcs({ verb: "land", outcome: "${outcome}", ` +
      "confirm: true }) with their answer, and with ref when the work has a name",
    "land",
  );
}

/**
 * The name the outcome acts on: the caller's `ref`, else whatever names the copy's work.
 *
 * Neither outcome may guess. A merge with no name would have to pick a branch; a push with no name
 * would have to pick one to publish, and publishing the wrong branch is not recoverable by reading.
 */
function named(name: string | undefined, outcome: "merge" | "push", where: string, vcs: "git" | "jj"): string {
  if (name !== undefined) return name;
  throw new VcsError(
    `land ${outcome}: nothing names the work in ${where} — no ref was given and the checkout is ` +
      `on no ${vcs === "git" ? "branch" : "bookmark"}. Record and name it with the vcs commit verb ` +
      "(its bookmark is the name to pass as ref); nothing was " +
      `${outcome === "merge" ? "merged" : "pushed"}`,
    "land",
  );
}
