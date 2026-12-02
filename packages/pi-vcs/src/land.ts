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
 * One jj revision, as its commit id and the bookmarks on it: `<commit_id> <names…>`.
 *
 * The commit id is not decoration. `@-` of a copy that has committed nothing is the **base's own
 * head**, carrying the base's bookmark (`main`, or a previous item's) — so a name read from `@-`
 * alone would fold or publish the base's work under the base's name. Comparing the id to the base
 * head is what makes "the name the work carries" literally true.
 */
const JJ_NAMED_REV_ARGV = (rev: string): string[] => [
  "log",
  "--no-graph",
  "-r",
  rev,
  "-T",
  'commit_id ++ " " ++ bookmarks ++ "\\n"',
];

/**
 * The three questions a git fold asks before it declares a merge a no-op.
 *
 * `git merge --no-edit <own branch>` prints "Already up to date" and exits **0**, so no exit code
 * distinguishes a no-op from a merge. The names do not either: `feat-x`, `refs/heads/feat-x`,
 * `origin/feat-x` and a raw commit id are four spellings of the same tip, and only the ids say so.
 * `merge-base --is-ancestor` is the identity test — exit 0 means the tip is already in HEAD's
 * history (nothing to land), exit 1 means it is new (a fast-forward or a real merge).
 */
const GIT_COMMIT_OF_ARGV = (ref: string): string[] => ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`];
const GIT_HEAD_ARGV = ["rev-parse", "HEAD"];
const GIT_IS_ANCESTOR_ARGV = (id: string): string[] => ["merge-base", "--is-ancestor", id, "HEAD"];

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
      if (state.vcs === "git") {
        const folded = named(ref ?? state.branch, "merge", opts.where, state.vcs);
        const target = await mergeCheckout(exec, state);
        assertNotOwnBranch(target, folded);
        await assertLands(exec, target, folded);
        await mutate(exec, {
          vcs: "git",
          root: target.path,
          argv: GIT_MERGE_ARGV(folded),
          verb: "land",
          failure: MERGE_FAILED(folded, target.path),
        });
        return `merged ${folded} into the base checkout at ${target.path}`;
      }
      // Read once, before the name: the fold needs the base's head as its destination, and the name
      // read needs it to tell the work's own commit from the base's (`tipName`).
      const baseHead = await head(exec, state.base);
      const folded = named(ref ?? (await tipName(exec, state, baseHead.id)), "merge", opts.where, state.vcs);
      // A jj fold names the commit twice, and the first rebase rewrites it: a raw commit id would
      // leave the base checkout sitting on the pre-rebase copy while the name moved on.
      if (COMMIT_ID.test(folded)) {
        throw new VcsError(
          `land merge: ${folded} is a commit id, and a jj fold rebases the commit it names — pass ` +
            "the bookmark name that points at it (the ref vcs commit reports); nothing was merged",
          "land",
        );
      }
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
      // No name is reported here, and nothing is read to find one: the whole outcome is true
      // without it (the copy goes, the commits do not), and a copy whose reads fail — a stale jj
      // working copy, a store mid-operation — is exactly the copy a discard still has to remove.
      // A name read that could throw would turn the one reversible teardown into a refusal.
      return (
        `discarded the isolated workspace copy at ${state.root}; its commits, and any name that ` +
        "pointed at them, are untouched"
      );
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
 * Refuse a fold whose tip is already in the target's history — the spelling-proof gate.
 *
 * `assertNotOwnBranch` compares names, which catches the friendly case; this compares **ids**, and
 * is what actually gates the merge. A no-op fold is a successful command ("Already up to date",
 * exit 0) whose shape depends only on whether the tip is already reachable from `HEAD`:
 *
 *   - `refs/heads/feat-x`, `origin/feat-x` and `<40-hex id>` are three more spellings of the branch
 *     `assertNotOwnBranch` already refused, and none of them looks like its name;
 *   - re-folding a wave item that has landed once is the same no-op with no name collision at all.
 *
 * `merge-base --is-ancestor` answers exactly that question, and a legitimate fast-forward or real
 * merge always has the tip *outside* HEAD's history — so those still run.
 *
 * The ids are read as questions: a name that does not resolve (`--verify --quiet` exits 1) or a
 * checkout with no commit yet is left to the merge, whose refusal names the ref with git's own
 * words. Guessing that either is "already landed" would refuse real work.
 */
async function assertLands(exec: Exec, target: MergeCheckout, folded: string): Promise<void> {
  const tip = await readOrFail(exec, "git", target.path, GIT_COMMIT_OF_ARGV(folded), {
    verb: "land",
    consequence: `whether ${folded} resolves to a commit in ${target.path} could not be read`,
    stopped: "land stopped rather than merge a ref it could not resolve",
    answerExits: [1],
  });
  if (tip.code !== 0) return;

  const head = await readOrFail(exec, "git", target.path, GIT_HEAD_ARGV, {
    verb: "land",
    consequence: `the commit ${target.path} is on could not be read`,
    stopped: "land stopped rather than merge into a checkout it could not read",
    answerExits: [128],
  });
  if (head.code !== 0) return;

  const tipId = tip.stdout.trim();
  const ancestor = await readOrFail(exec, "git", target.path, GIT_IS_ANCESTOR_ARGV(tipId), {
    verb: "land",
    consequence: `whether ${tipId} is already in ${target.path}'s history could not be read`,
    stopped: "land stopped rather than merge something it could not compare",
    answerExits: [1],
  });
  if (ancestor.code !== 0) return;

  throw new VcsError(
    `land merge: ${folded} (${tipId}) is already in ${target.path}'s history — "Already up to ` +
      `date", so there is nothing to land. Nothing was merged: either this work has landed there ` +
      `already, or ${target.path} is the checkout that has it checked out`,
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
 * The name **the work** carries: git's branch, or the bookmark the copy's own commit holds.
 *
 * `status.branch` is the bookmark at jj's `@`, and after `commit` that is an empty commit with
 * none — so on its own it answers "nothing names this work" for a copy whose work was named, and
 * the caller's remedy for that (commit again) records the work twice. So `@` is asked first, then
 * `@-` — and `@-` only counts when its commit is **not** the base's head: a copy that has committed
 * nothing sits on the base's head, whose bookmarks are the base's (`main`, or a previous item's),
 * and folding or pushing under those names is not this copy's work.
 *
 * A commit carrying several bookmarks is refused rather than resolved: the first alphabetically is
 * not a choice this module can make for a caller who meant the other one.
 */
async function tipName(exec: Exec, state: VcsStatus, baseHead?: string): Promise<string | undefined> {
  if (state.vcs === "git") return state.branch;
  const working = await namedRev(exec, state.root, "@");
  if (working.name !== undefined) return working.name;
  const tip = await namedRev(exec, state.root, "@-");
  if (tip.name === undefined || tip.commitId === undefined) return undefined;
  const base = baseHead ?? (await head(exec, state.base)).id;
  return tip.commitId === base ? undefined : tip.name;
}

/** One revision's `{ commitId, name }`, or the refusal for a commit that carries several names. */
async function namedRev(
  exec: Exec,
  root: string,
  rev: string,
): Promise<{ commitId?: string; name?: string }> {
  const result = await readOrFail(exec, "jj", root, JJ_NAMED_REV_ARGV(rev), {
    verb: "land",
    consequence: `the name of the commit at ${rev} in ${root} could not be read`,
    stopped: "land stopped rather than land work it could not name",
  });
  const [commitId, ...names] = result.stdout.trim().split(/\s+/).filter((field) => field !== "");
  if (names.length > 1) {
    throw new VcsError(
      `land: the commit at ${rev} in ${root} carries ${names.length} bookmarks ` +
        `(${names.join(", ")}), so which one is the work's name is a choice this verb cannot make ` +
        "— pass the one you mean as ref; nothing was landed",
      "land",
    );
  }
  return { commitId, name: names[0] };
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
