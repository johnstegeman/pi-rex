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
 * no work tree for a merge to run in — this repo's own shape). On jj it is a merge too: the tip is
 * merged into the commit the base checkout is **on** — the accumulated tip of the previous folds,
 * which is what makes the second item of a wave land *on top of* the first instead of replacing it —
 * the bookmarks that were on the base's head move onto that fold commit, and the base checkout's
 * working copy is then replaced by an empty commit on it, which is jj's "this checkout is on main"
 * state. Neither VCS rewrites a commit, so the id an implementer's `commit` reported stays valid.
 *
 * **A fold advances one name: the base checkout's own.** git advances the single branch it merges
 * into. jj has no notion of a current bookmark (`jj help -k bookmarks`: "There is currently no
 * concept of an active/current/checked-out bookmark"), so "which bookmark is this checkout on" is
 * not a question jj answers — and a head can carry several names, which is why nothing here moves
 * them all: dragging a `wip` or an earlier item's name along is a side effect nobody asked for.
 * What the fold can rely on is that a head *it* made carries only the base's names, because a fold
 * is a *merge* and an item's bookmark therefore never lands on the head a later fold reads (see
 * `JJ_FOLD_ARGV`); and when that head carries more than one name anyway, which one is the base's
 * own is a choice the verb refuses to make (`advancingNames`). That is the one place the two VCSs
 * differ, and it differs only in what it refuses: git merges the branch it is told to, jj moves the
 * base's one name (or stops and asks), and neither rewrites a commit.
 *
 * **git mutates only in a git checkout.** Every write goes through `mutate`, so a jj checkout never
 * runs a mutating git command: its fold is `jj new`, its push is `jj git push`. That is the package's
 * invariant, and this verb is where breaking it would be most tempting (git merges, and a jj fold
 * merges too — in its own spelling) and most damaging (a `git merge` inside a colocated checkout
 * records the work twice).
 *
 * `discard` is a teardown and nothing more: it removes the isolated copy, through `workspaceRm`, so
 * the "forget, then remove the directory" order is the one already tested there — except for the
 * uncommitted-work guard, which the confirmation lifts: `confirm: true` is the human saying "throw
 * this away", and a teardown that then refused the copy's own work would make the one outcome it
 * authorizes impossible. It refuses the checkout `main` lives in — that shape has no copy to
 * discard, and on jj a "teardown" of it would forget the primary workspace, which nothing here may
 * ever do.
 *
 * `keep` runs no command at all, not even a probe: it is a report, and a report that asked the VCS
 * questions would be a mutation waiting to be written by accident.
 */
import { VcsError } from "./errors.ts";
import type { Exec } from "./exec.ts";
import { mutate, unset } from "./mutate.ts";
import { readOrFail } from "./read.ts";
import {
  baseHead,
  COMMIT_ID,
  type CommitFacts,
  commitFacts,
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
   * publishes it; when it is absent, the name the checkout is on is used (`status.ref` — the one
   * definition of "the name this work carries", asked of each VCS in its own words).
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
 * jj's fold: a **merge commit**, the same thing `git merge --no-edit <ref>` makes, run in the base
 * checkout.
 *
 * `jj new <destination> <ref>` creates a commit with both as parents and jj's merge of their trees.
 * It used to be `jj rebase -s <ref> -d <destination>`, run inside the copy, and both of the measured
 * differences are why it is a merge now:
 *
 *   - a rebase **rewrites** the folded item's commit, so the id its implementer reported goes stale
 *     and the bookmark it named travels to the rewritten copy. A merge touches no commit: the item
 *     keeps the id it reported, its copy keeps the working copy it was working in (so it stays
 *     readable and removable with no stale-working-copy dance), and the fold is one new commit whose
 *     parents are the base's head and the item.
 *   - a rebase leaves the item's bookmark on the commit the base's head becomes, so that head then
 *     carries **two kinds** of name — the base's own bookmark and the item's — and the next fold
 *     cannot tell them apart: jj has no notion of a current bookmark, and a re-read of the
 *     destination still shows the earlier items' names (measured on jj 0.47.1: after folding item-b
 *     onto item-a's commit, the names at item-a's commit are still `item-a main`). So "advance the
 *     bookmarks on the base's head" moved every earlier item's ref onto the last item's commit, which
 *     is wrong — each `commit.ref` an implementer reported has to keep naming that item's own commit.
 *     A merge leaves that head carrying only the base's own bookmarks, which is what makes the rule
 *     literally right.
 *
 * `-m` describes the fold commit (`fold <ref>`) instead of leaving "(no description set)" in the
 * base's history — the information git's own "Merge branch '<ref>'" carries.
 */
const JJ_FOLD_ARGV = (ref: string, destination: string): string[] => ["new", destination, ref, "-m", `fold ${ref}`];
/**
 * Settling the base checkout, run **in the base checkout** and **after** the bookmark advance: its
 * working copy becomes an empty commit on the folded work.
 *
 * After the bookmark step on purpose: the fold commit is the working-copy commit while it is being
 * made, so naming it with the base's own bookmark before the working copy moves on is what keeps
 * "the bookmark points at the fold" true of the same command sequence that reports it — and a fold
 * whose item carried no change is then a fold commit a name holds, not one that only the working
 * copy remembered.
 *
 * `jj new` with no revision, and not `jj new <folded>`: the fold commit must stay in the history it
 * was made in, and it carries the description the fold gave it (`fold <ref>`) either way.
 *
 * The result is exactly the state jj keeps a checkout in — an empty `@` on top of the work — and
 * `git status --porcelain` in the base checkout empty, because git's HEAD is the bookmark, which now
 * points at the fold.
 */
const JJ_FOLLOW_ARGV = ["new"];
/**
 * `jj log -r <rev> -T 'commit_id ++ " " ++ conflict'`: one commit, and whether it records a conflict.
 *
 * Asked in the two places where a conflict is knowable before it is expensive: the fold commit,
 * **between** the fold and the bookmark advance, and the commit a push is about to publish.
 * `jj new <base> <ref>` records a conflicting merge in the tree and exits **0**, so `mutate` cannot
 * see it and the fold's own result cannot tell a conflict from a clean merge; this read is jj's own
 * answer for the same question. On 0.47.1 the two-item shape (both editing one line) prints
 * `(conflict)` in `jj new`'s output, exits 0, and answers `true` here.
 */
const JJ_CONFLICT_STATE_ARGV = (rev: string): string[] => [
  "log",
  "--no-graph",
  "-r",
  rev,
  "-T",
  'commit_id ++ " " ++ conflict ++ "\\n"',
];
/** `jj resolve --list -r <rev>`: the conflicted paths of one commit, one per line. */
const JJ_CONFLICT_PATHS_ARGV = (rev: string): string[] => ["resolve", "--list", "-r", rev];
const JJ_PUSH_ARGV = (ref: string): string[] => ["git", "push", "-b", ref];

/**
 * Refuse to publish a commit that carries unresolved conflicts.
 *
 * A conflict belongs to the commit in jj, not to a working copy, so a bookmark can name one and
 * `jj git push` reports it at the far end — after the human said "push", in a message about a
 * remote. The fact is one read away here, and the refusal can name the paths and both ways out.
 */
async function assertPublishable(exec: Exec, root: string, published: string): Promise<void> {
  const state = await readOrFail(exec, "jj", root, JJ_CONFLICT_STATE_ARGV(published), {
    verb: "land",
    consequence: `whether ${published} holds conflicts in ${root} could not be read`,
    stopped: "land stopped rather than push a commit it could not inspect",
  });
  const fields = state.stdout.trim().split(/\s+/).filter((field) => field !== "");
  const [id, conflict] = fields;
  if (fields.length !== 2 || !COMMIT_ID.test(id) || (conflict !== "true" && conflict !== "false")) {
    throw new VcsError(
      `${["jj", ...JJ_CONFLICT_STATE_ARGV(published)].join(" ")} answered ` +
        `${JSON.stringify(state.stdout)} in ${root}, which is not a commit id and whether it holds ` +
        "a conflict; land stopped rather than push a commit it could not inspect",
      "land",
    );
  }
  if (conflict === "false") return;
  const paths = await conflictedPaths(exec, root, published);
  throw new VcsError(
    `land push: ${published} (${id}) in ${root} holds unresolved conflicts — ${paths}. A push would ` +
      "either publish them or be refused by the remote, so nothing was pushed: resolve the listed " +
      `paths in ${root} (\`jj resolve <path>\`) and push again, or abandon the work ` +
      `(\`jj abandon ${published}\`) and push nothing`,
    "land",
  );
}

/**
 * The one name a fold advances: the base checkout's own bookmark.
 *
 * git advances the single branch it merges into. jj has no notion of a current bookmark, so a head
 * a human prepared can carry several names, and moving all of them advances names nobody asked
 * about — a `wip`, a backup, an earlier item's. What a fold must move is the name that makes `main`
 * contain the work; when the head carries more than one, which one that is is a choice this verb
 * cannot make, so it is refused rather than picked.
 */
function advancingNames(facts: CommitFacts, base: string, destination: string): string[] {
  if (facts.names.length <= 1) return facts.names;
  throw new VcsError(
    `land merge: the commit the base checkout at ${base} is on (${destination}) carries ` +
      `${facts.names.length} bookmarks — ${facts.names.join(", ")} — and a fold advances one name, ` +
      "the base's own; which one that is is a choice this verb cannot make. Nothing was folded: " +
      `leave the name this work should land under on ${destination} and land again`,
    "land",
  );
}


/**
 * `jj new <rev>`'s destination read as a history question: does `tip` already appear in
 * `destination`'s ancestry?
 *
 * Both sides are commit ids, spelled literally, because this revset is built from strings this
 * module resolved itself — a bookmark name here would be re-parsed by jj, and `-` is a revset
 * operator (a name like `pi-agent-abc-17` is exactly the shape that ambiguity bites).
 */
const JJ_IN_HISTORY_ARGV = (tip: string, destination: string): string[] => [
  "log",
  "--no-graph",
  "-r",
  `${tip} & ::${destination}`,
  "-T",
  'commit_id ++ "\\n"',
];
/** `jj bookmark set <names…> -r <rev>`: the one way a bookmark advances onto folded work. */
const JJ_BOOKMARK_SET_ARGV = (names: string[], rev: string): string[] => ["bookmark", "set", ...names, "-r", rev];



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

/**
 * The refusal for a base checkout that holds work nobody committed.
 *
 * `jj new @ <ref>` would accept it and exit 0, and the fold commit would land **on top of** that
 * work — see `foldBase`'s table for what that costs. jj offers no third answer, so the verb refuses
 * and names both ways to make the fold possible; git's half of the same situation needs neither,
 * which is worth saying out loud so a reader does not add the refusal to git's path too.
 */
const UNCOMMITTED_BASE = (base: string): string =>
  `land merge: the base checkout at ${base} holds uncommitted work — its @ is a non-empty commit ` +
  "carrying no bookmark, and a jj fold lands on the commit the checkout is on, so folding would " +
  "land the work on top of changes nobody has committed while main stayed where it was. Nothing " +
  "was folded. Commit that work with the vcs commit verb, or empty @ with `jj new` in " +
  `${base}, then land again. On git the same situation needs no refusal: the merge leaves the ` +
  "uncommitted work uncommitted and lands the rest";

/**
 * What a fold that recorded a conflict leaves behind, and the two ways out.
 *
 * Everything here was measured on jj 0.47.1 with two items editing one line: the fold commit is the
 * base checkout's working copy (`@`), it is conflicted, and no bookmark has moved — the advance is
 * what would have published the conflict under `main`'s name, so it never runs. Resolving the
 * conflicted paths in the base checkout and finishing by hand is the same command sequence the
 * fold would have run; `jj undo` reverses the fold's own `jj new` and puts the checkout back on the
 * commit it was on (measured: same ids before and after).
 */
const JJ_FOLD_CONFLICT = (
  folded: string,
  id: string,
  base: string,
  paths: string,
  advancing: string[],
  destination: string,
): string =>
  `land merge: ${folded} was merged into ${base} and the fold commit has conflicts — ${paths}. ` +
  `The fold commit is ${id}, and no bookmark was moved: ` +
  (advancing.length > 0
    ? `${advancing.join(", ")} still ${advancing.length === 1 ? "points" : "point"} at ${destination}`
    : "no bookmark pointed at the base checkout's head, and none was added") +
  `. Nothing landed. The base checkout's working copy is that fold commit: resolve ${paths} in ` +
  `${base} and then finish by hand (\`jj bookmark set ${advancing.length > 0 ? advancing.join(" ") : "<bookmark>"} -r @\`, ` +
  "`jj new`), or abandon the fold with `jj undo`, which puts the base checkout back on the commit " +
  "it was on";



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
        const folded = named(ref ?? state.ref, "merge", opts.where, state.vcs, state.notices);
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
      // Nothing to fold when the copy *is* the base checkout: a merge of a checkout with itself is
      // a commit that changes nothing, and the verb would report a fold that never happened. git
      // refuses the same shape by name (`assertNotOwnBranch`) and by id (`assertLands`); this is
      // their jj counterpart, and it has to be a directory comparison because a jj fold names no
      // branch of the target to compare against.
      if (samePath(state.root, state.base)) {
        throw new VcsError(
          `land merge: ${state.root} is the base checkout itself, so there is no isolated copy to ` +
            "fold — land merges one checkout's work into the directory main lives in; nothing was merged",
          "land",
        );
      }
      const base = await foldBase(exec, state.base);
      const folded = named(ref ?? state.ref, "merge", opts.where, state.vcs, state.notices);
      // A fold names work by the name its implementer reported, so a raw commit id is refused: it is
      // not a name that report can carry, and the base checkout's bookmark is advanced onto named
      // work. (A merge rewrites nothing, so the command itself would accept an id — this is a policy
      // about what `ref` means, not a limit of the fold.)
      if (COMMIT_ID.test(folded)) {
        throw new VcsError(
          `land merge: ${folded} is a commit id, and a fold names the work by its bookmark — pass ` +
            "the name that points at it (the ref vcs commit reports); nothing was merged",
          "land",
        );
      }
      await assertJjLands(exec, state.base, folded, base);
      // Read before anything mutates, so a failed read is a refusal rather than a half-done fold,
      // and narrowed to the base's own single name: the fold moves what makes `main` contain the
      // work, never every name that happens to sit on the head it lands on.
      const advancing = advancingNames(
        await commitFacts(exec, state.base, base.destination, "land"),
        state.base,
        base.destination,
      );
      await mutate(exec, {
        vcs: "jj",
        root: state.base,
        argv: JJ_FOLD_ARGV(folded, base.destination),
        verb: "land",
        failure:
          `${folded} was not merged into ${base.destination}; nothing was folded, and the base ` +
          `checkout at ${state.base} is still on the commit it was on`,
      });
      // Before the advance, on purpose: the fold's exit code cannot report a conflict, and moving a
      // bookmark onto a conflicted commit is exactly the false success this reads to prevent. A
      // refusal here leaves `main` on the commit it was on, which is recoverable; a conflict named
      // `main` is not.
      await assertFoldClean(exec, state.base, folded, advancing, base.destination);
      if (advancing.length > 0) {
        await mutate(exec, {
          vcs: "jj",
          root: state.base,
          argv: JJ_BOOKMARK_SET_ARGV(advancing, "@"),
          verb: "land",
          failure:
            `the work was merged into ${state.base}, but ${advancing.join(", ")} was not moved onto ` +
            "it; the bookmark still points at the commit the base checkout was on",
        });
      }
      await mutate(exec, {
        vcs: "jj",
        root: state.base,
        argv: JJ_FOLLOW_ARGV,
        verb: "land",
        failure:
          `the work is merged into ${state.base}, but its working copy did not move onto it; run ` +
          "jj new from the base checkout before reading head",
      });
      return (
        `merged ${folded} into the base checkout at ${state.base} with a jj merge` +
        (advancing.length > 0
          ? `; ${advancing.join(", ")} now ${advancing.length === 1 ? "points" : "point"} at it, so ` +
            "the base checkout is on the landed work"
          : "; no bookmark pointed at the base checkout's head, so the base checkout's @ is an " +
            `empty commit on top of it and ${folded} is the only name that holds the work`)
      );
    }

    case "push": {
      const published = named(ref ?? state.ref, "push", opts.where, state.vcs, state.notices);
      // jj only: a conflict lives in the commit there, so a bookmark can name one and the push
      // discovers it at the far end of the flow. git has nothing to publish in that state — it
      // cannot commit with unresolved conflicts, so the same refusal would be dead code.
      if (state.vcs === "jj") await assertPublishable(exec, state.root, published);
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
      await workspaceRm(exec, state.root, { discard: true });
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
 * The commit the base checkout is **on** — the destination a fold lands on — and the commit its
 * working copy holds.
 *
 * `head()` answers `@-` by design, and that is the right destination only in jj's own ordinary
 * state, where `@` is an *empty* working-copy commit on top of the last real commit. `empty` cannot
 * tell the three shapes apart, and two of them land the work somewhere else entirely (both measured
 * on jj 0.47.1):
 *
 *   - **`@` carries a bookmark ⇒ the checkout is on that commit.** `jj edit main` is the
 *     jj-idiomatic way to be "on main" (`@` **is** main, `@-` is main's parent), and
 *     `jj new -m "start of work"` followed by `jj bookmark set main -r @` is the same position
 *     reached the other way — an *empty* `@` that a bookmark holds. Folding onto `@-` put the item
 *     beside main instead of on top of it, for a fold that reported success and landed the work in
 *     the wrong place; in the empty-`@` variant it landed one generation *below* main and the
 *     result said "no bookmark pointed at the base checkout's head", which was the opposite of the
 *     truth. So the destination is `@`.
 *   - **`@` is empty and carries no bookmark ⇒ `@-`.** The ordinary state: `@` is only the working
 *     copy, and the commit the checkout is on is its parent.
 *   - **`@` is not empty and carries no bookmark ⇒ refuse.** This checkout holds work nobody
 *     committed, and `jj new @ <ref>` accepts that and makes the fold commit **on top of** it: main
 *     never moves, the item joins an unreferenced chain beside it, and the human's work is folded
 *     into the tree the fold reports as landed. There is no honest destination here, so the verb
 *     says so and names both ways out (see `UNCOMMITTED_BASE`).
 *
 * `at` is `@`'s own id, kept because a ref that resolves to it has nothing to land.
 */
interface FoldBase {
  destination: string;
  at: string;
}

async function foldBase(exec: Exec, base: string): Promise<FoldBase> {
  const working = await commitFacts(exec, base, "@", "land");
  // The refusal `baseHead` does not make: this checkout holding work nobody committed has no
  // honest destination, and `jj new @ <ref>` would land on top of that work while main stayed put.
  if (working.names.length === 0 && !working.empty) throw new VcsError(UNCOMMITTED_BASE(base), "land");
  return { destination: await baseHead(exec, base, "land"), at: working.id };
}


/**
 * Refuse a jj fold that would do nothing — git's identity guards, in the terms jj has.
 *
 * A merge of the ref with itself, or of work already in the destination, exits **0** and changes
 * nothing a report could honestly call a fold. git is guarded twice against exactly that failure
 * (`assertNotOwnBranch` by name, `assertLands` by ancestry); this is the jj half:
 *
 *   - the ref resolves to the commit the base checkout's working copy is on, or to the commit the
 *     base checkout is on — `land merge` in a checkout there is no second copy of;
 *   - the ref is already in the destination's history, which is the wave re-run and the spellings a
 *     name comparison cannot see.
 */
async function assertJjLands(exec: Exec, base: string, folded: string, fold: FoldBase): Promise<void> {
  const tip = await commitFacts(exec, base, folded, "land");
  if (tip.id === fold.at || tip.id === fold.destination) {
    throw new VcsError(
      `land merge: ${folded} (${tip.id}) is the commit the base checkout at ${base} is on, so ` +
        "merging it into itself reports success and there is nothing to land. Nothing was folded: " +
        `pass the name of work that is not already in ${base}`,
      "land",
    );
  }
  const seen = await readOrFail(exec, "jj", base, JJ_IN_HISTORY_ARGV(tip.id, fold.destination), {
    verb: "land",
    consequence: `whether ${tip.id} is already in ${base}'s history could not be read`,
    stopped: "land stopped rather than fold work it could not compare",
  });
  if (seen.stdout.trim() === "") return;
  throw new VcsError(
    `land merge: ${folded} (${tip.id}) is already in ${base}'s history, so there is nothing to ` +
      "land. Nothing was folded: either this work has landed there already, or the base checkout is " +
      "the checkout that has it",
    "land",
  );
}

/**
 * Refuse a fold whose merge commit records a conflict, leaving every name where it was.
 *
 * `jj new <base> <ref>` records a conflicting merge **in the tree** and exits 0, so the mutation
 * cannot fail and the fold looked like any other: the next step moved the base's bookmark onto the
 * conflicted commit, `status(base)` reported the base clean (the conflict is in the fold commit, not
 * in a working-copy diff), and only a later `land push` refused. git's path is honest about the same
 * situation — its merge exits non-zero, `MERGE_FAILED` says the checkout may be mid-merge — so this
 * is the jj spelling of that honesty, placed between the merge and the advance.
 *
 * The paths are listed rather than counted: a human with two conflicted files needs to know which
 * two, and `jj resolve --list` is jj's own answer for the fold commit the working copy is on.
 */
async function assertFoldClean(
  exec: Exec,
  base: string,
  folded: string,
  advancing: string[],
  destination: string,
): Promise<void> {
  const state = await readOrFail(exec, "jj", base, JJ_CONFLICT_STATE_ARGV("@"), {
    verb: "land",
    consequence: `the fold commit ${folded} produced in ${base} could not be read`,
    stopped:
      "land stopped rather than move a bookmark onto a commit it could not inspect — the base " +
      "checkout's working copy is that fold commit, and no bookmark has moved",
  });
  const fields = state.stdout.trim().split(/\s+/).filter((field) => field !== "");
  const [id, conflict] = fields;
  if (fields.length !== 2 || !COMMIT_ID.test(id) || (conflict !== "true" && conflict !== "false")) {
    throw new VcsError(
      `${["jj", ...JJ_CONFLICT_STATE_ARGV("@")].join(" ")} answered ${JSON.stringify(state.stdout)} in ` +
        `${base}, which is not a commit id and whether it holds a conflict; land stopped rather ` +
        "than move a bookmark onto a commit it could not inspect — no bookmark has moved",
      "land",
    );
  }
  if (conflict === "false") return;
  throw new VcsError(
    JJ_FOLD_CONFLICT(folded, id, base, await conflictedPaths(exec, base, "@"), advancing, destination),
    "land",
  );
}

/** `jj resolve --list -r @`'s paths, for the refusal in `assertFoldClean`. */
async function conflictedPaths(exec: Exec, base: string, rev: string): Promise<string> {
  const result = await readOrFail(exec, "jj", base, JJ_CONFLICT_PATHS_ARGV(rev), {
    verb: "land",
    consequence: `the conflicted paths of ${rev} in ${base} could not be listed`,
    stopped: "land stopped rather than report a conflict it could not name — nothing was landed",
  });
  // jj pads the path and then describes the conflict (`a.txt    2-sided conflict`), so the path is
  // what precedes the padding. A line without it is kept whole: a path is never worth losing.
  const paths = result.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "")
    .map((line) => line.split(/\s{2,}/)[0] ?? line);
  return paths.length === 0 ? "no path was listed" : paths.join(", ");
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
function named(
  name: string | undefined,
  outcome: "merge" | "push",
  where: string,
  vcs: "git" | "jj",
  notices: string[] = [],
): string {
  if (name !== undefined) return name;
  // The notices carry the reason a name is absent rather than missing — a commit with several
  // bookmarks names none of them, and a refusal that said only "no name" would send the caller
  // looking for work that is in fact named twice.
  const why = notices.length === 0 ? "" : ` (${notices.join("; ")})`;
  throw new VcsError(
    `land ${outcome}: nothing names the work in ${where} — no ref was given and the checkout is ` +
      `on no ${vcs === "git" ? "branch" : "bookmark"}${why}. Record and name it with the vcs ` +
      "commit verb (its bookmark is the name to pass as ref); nothing was " +
      `${outcome === "merge" ? "merged" : "pushed"}`,
    "land",
  );
}
