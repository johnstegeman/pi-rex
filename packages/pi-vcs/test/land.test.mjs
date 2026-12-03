// The `land` verb: the one mutating verb a model may call, and the four outcomes a human chooses.
//
// Two rules shape every case here.
//
//   - **An outcome is confirmed, never chosen.** `merge`, `push` and `discard` rewrite, publish or
//     delete somebody's work, so each is refused unless `confirm: true` came with it — and the
//     refusal has to name the outcome it refused, because a model that read "confirm" alone would
//     re-send whichever outcome it had in mind. Tests assert both halves, and that a refusal runs
//     no command at all.
//   - **In a jj checkout, git mutates nothing.** Landing is where that invariant costs the most:
//     the fold that lands a wave is a merge on both VCSs — `git merge --no-edit <ref>` on git,
//     `jj new <head> <ref>` (a merge commit) on jj — and a jj checkout that grew a `git merge` on
//     this path would silently record the work twice. So the jj cases assert the absence of a
//     mutating git command line, not just the presence of the jj one.
//
// The exact argv is the contract (as in `commit.test.mjs` and `reads.test.mjs`), and so is the
// directory each command runs in: the fold runs in the **base** checkout — the directory `main`
// lives in — never in the copy it folds.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { VcsError, land } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const JJ_WORKSPACE_LIST = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
// One template for every revision question `land` asks — the commit id, whether the commit is empty,
// and the bookmarks that name it — because each answer needs two of the three: the id is what tells
// the copy's own commit from the base's head, `empty` is what tells "on a commit" from "holding work
// nobody committed", and the bookmarks are the name the fold and the push act on. One key per
// revision, so a table says exactly which commits were read.
const jjFacts = (rev) => `jj log --no-graph -r ${rev} -T commit_id ++ " " ++ empty ++ " " ++ bookmarks ++ "\\n"`;
// "is the tip already in the destination's history?" — git's `merge-base --is-ancestor`, on jj.
const jjInHistory = (tip, destination) => `jj log --no-graph -r ${tip} & ::${destination} -T commit_id ++ "\\n"`;
// The fold commit a merge produces and whether it holds a conflict, and that conflict's paths: `land`
// reads both between the fold's `jj new` and the bookmark advance, because `jj new` exits 0 on a
// conflicting merge.

const FOLD_ID = "9".repeat(40);
const JJ_FOLD_STATE = 'jj log --no-graph -r @ -T commit_id ++ " " ++ conflict ++ "\\n"';
// `land push` asks the commit it is about to publish whether it holds conflicts, so a conflicted
// bookmark is refused in the copy rather than at the remote.
const jjConflictState = (rev, { id = WORK_ID, conflict = "false" } = {}) => ({
  [`jj log --no-graph -r ${rev} -T commit_id ++ " " ++ conflict ++ "\\n"`]: {
    code: 0,
    stdout: `${id} ${conflict}\n`,
  },
});
const JJ_CONFLICT_PATHS = "jj resolve --list -r @";

const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
// Where `main` lives: every worktree of a repository shares the common git dir, whose parent is the
// main checkout, so this one read answers what the old "first or bare entry of `git worktree list`"
// rule answered — and answers it the same way whichever order that list comes in.
const GIT_COMMON_DIR = "git --no-optional-locks rev-parse --git-common-dir";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
const GIT_BRANCH = "git --no-optional-locks symbolic-ref --short HEAD";

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/** The two worktrees of a git repository: the base checkout at `/main`, the copy at `/w`. */
const GIT_WORKTREE_LIST = {
  code: 0,
  stdout:
    "worktree /main\nHEAD 1111\nbranch refs/heads/main\n\nworktree /w\nHEAD 2222\nbranch refs/heads/feat-x\n",
};

/** A git checkout at `/w`, a linked worktree whose base is `/main`, on branch `feat-x`. */
function gitCopy(extra = {}) {
  return {
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    [GIT_WORKTREES]: GIT_WORKTREE_LIST,
    [GIT_COMMON_DIR]: { code: 0, stdout: "/main/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
    // The no-op guard's reads, answering "feat-x is not in the base checkout's history yet".
    ...guardReads("feat-x"),
    ...extra,
  };
}

/** A colocated jj checkout at `/w` (a workspace of the store whose primary is `/main`). */
function jjCopy(extra = {}) {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/w\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/main/.git\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: "default\t/main\nw\t/w\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    // `@` holds no bookmark: this is a copy that committed through the tool, so its working-copy
    // commit is empty and the bookmark `commit` set is at `@-`.
    [jjFacts("@")]: { code: 0, stdout: `${WORK_AT} true\n` },
    [jjFacts("@-")]: { code: 0, stdout: `${WORK_ID} false feat-x\n` },
    ...extra,
  };
}

/** `jjCopy`'s table, for the cwd-aware double: the same answers, keyed per directory. */
function jjCopyRoutes(extra = {}) {
  return jjCopy(extra);
}

/** The commit the base checkout is on — what the fold merges the item's tip into. */
const BASE_HEAD = "abc123abc123abc123abc123abc123abc123abcd";
/**
 * The commit the base checkout's working copy holds, in jj's ordinary shape: an **empty** commit
 * on top of `BASE_HEAD`. The distinction between it and `BASE_HEAD` is the whole point of the fold
 * destination reads — folding onto the working-copy commit would leave it in the history.
 */
const BASE_AT = "f".repeat(40);
/** The copy's own commit: what a copy that has committed holds at `@-`. */
const WORK_ID = "d".repeat(40);
/** The copy's empty working-copy commit: the commit `@` holds above `WORK_ID`. */
const WORK_AT = "b".repeat(40);
/** The base checkout's HEAD, for the git no-op guard. */
const HEAD_ID = "e".repeat(40);

const GIT_COMMIT_OF = (ref) => `git --no-optional-locks rev-parse --verify --quiet ${ref}^{commit}`;
const GIT_HEAD_ID = "git --no-optional-locks rev-parse HEAD";
const GIT_IS_ANCESTOR = (id) => `git --no-optional-locks merge-base --is-ancestor ${id} HEAD`;

/**
 * The three reads the no-op guard makes: both sides resolved to ids, then the ancestry question.
 * `ancestor: false` is the ordinary fold (a fast-forward or a real merge); `true` is the no-op.
 */
function guardReads(ref, { ancestor = false, tip = WORK_ID, head = HEAD_ID } = {}) {
  return {
    [GIT_COMMIT_OF(ref)]: { code: 0, stdout: `${tip}\n` },
    [GIT_HEAD_ID]: { code: 0, stdout: `${head}\n` },
    [GIT_IS_ANCESTOR(tip)]: { code: ancestor ? 0 : 1, stdout: "" },
  };
}

/** The probes detection runs in the base checkout (a colocated jj workspace whose git root is itself). */
function baseProbes() {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/main\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/main\n" },
  };
}

/**
 * The reads a jj fold makes in the base checkout, and the commands it runs there.
 *
 * `at` is the commit its working copy holds and `destination` the commit it is **on**; they differ
 * in jj's ordinary shape (an empty working-copy commit on top of the head) and are the same commit
 * in the `jj edit main` shape, where `@` *is* main. Both are spelled out per test so a fold that
 * reached for `@-` in the second shape cannot pass by accident.
 */
function jjBase(ref, { at = BASE_AT, destination = BASE_HEAD, tip = WORK_ID, landed = false, bookmarks = "main", atBookmarks, atEmpty, ...extra } = {}) {
  // Whether `@` is empty and which bookmarks it carries: together they are how the fold tells the
  // three shapes apart — on a commit (`@` carries its name), on top of one (empty `@`, no name), or
  // holding work nobody committed (non-empty `@`, no name — refused). `empty` alone answers none of
  // them: an empty commit can carry the bookmark (shape (b)), and a checkout can be on a commit
  // whose content the human is editing.
  const empty = atEmpty ?? at !== destination;
  const names = atBookmarks ?? (at === destination ? bookmarks : "");
  return {
    ...baseProbes(),
    [jjFacts("@")]: { code: 0, stdout: `${at} ${empty}${names === "" ? "" : ` ${names}`}\n` },
    // The commit the checkout is on, when `@` is only the empty working copy above it: `@-` is what
    // the base's head is read from in that shape. In the `jj edit main` shape there is deliberately
    // no answer — `@-` is main's *parent* there, and a read of it would be the bug this case exists
    // to catch, so it fails the table instead.
    ...(at === destination
      ? {}
      : {
          [jjFacts("@-")]: {
            code: 0,
            stdout: `${destination} false${bookmarks === "" ? "" : ` ${bookmarks}`}\n`,
          },
        }),
    // The folded ref, read as an id so the fold can refuse work that is already the base's head.
    [jjFacts(ref)]: { code: 0, stdout: `${tip} false\n` },
    // The head the fold advances, spelled as the id the fold resolved. The names on it are the
    // base's own, and they are read before anything mutates.
    [jjFacts(destination)]: {
      code: 0,
      stdout: `${destination} false${bookmarks === "" ? "" : ` ${bookmarks}`}\n`,
    },
    [jjInHistory(tip, destination)]: { code: 0, stdout: landed ? `${tip}\n` : "" },
    [JJ_FOLD_STATE]: { code: 0, stdout: `${FOLD_ID} false\n` },
    ...extra,
  };
}

/**
 * A jj checkout that is its own base: one workspace, one worktree, so `status.root` and
 * `status.base` are the same directory — the shape `land merge` has to refuse.
 */
function jjAlone(extra = {}) {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/r/.git\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: "default\t/r\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${WORK_AT} false main\n` },
    ...extra,
  };
}

/**
 * The git commands that write VCS state — the ones a jj checkout must never see.
 *
 * The verb has to be the whole word: `\b` matches at a hyphen too, so `merge` used to match
 * `merge-base --is-ancestor`, and the guard reported a *read-only* identity check as a mutation.
 * A detector that cannot tell the two apart fails on correct behaviour, which is worse than not
 * having it — the assertion is here to catch a `git merge` inside a jj checkout, and it has to be
 * empty for a run that only asked git questions.
 */
function gitMutations(recorded) {
  return recorded.filter((line) => /^git --no-optional-locks (merge|push|checkout|reset|branch|commit)(?:\s|$)/.test(line));
}

test("the mutation detector counts writes, and not the read-only identity guard", () => {
  // The whole reason the regex is spelled this way: `merge-base --is-ancestor` is a read that the
  // fold runs in a git checkout, and `branch --show-current` would be a read too. A prefix match
  // calls both a write.
  assert.deepEqual(
    gitMutations([
      "git --no-optional-locks merge-base --is-ancestor abc HEAD",
      "git --no-optional-locks rev-parse HEAD",
      "git --no-optional-locks worktree list --porcelain",
    ]),
    [],
    "no read may be classified as a write",
  );
  assert.deepEqual(
    gitMutations(["git --no-optional-locks merge --no-edit feat-x", "git --no-optional-locks commit -m x"]),
    ["git --no-optional-locks merge --no-edit feat-x", "git --no-optional-locks commit -m x"],
    "every write must still be found",
  );
});

/**
 * A cwd-aware `Exec` double: `routes[cwd][command line]`.
 *
 * The jj fold runs its two commands in two different directories — the copy and the base checkout —
 * and they are the same command line only by coincidence of the name. A table keyed by the command
 * line alone cannot see that, and the directories are half of what this verb promises.
 */
function routedExec(routes) {
  const calls = [];
  const exec = async (cmd, argv, opts) => {
    const line = [cmd, ...argv].join(" ");
    calls.push({ line, cwd: opts?.cwd });
    const hit = routes[opts?.cwd]?.[line];
    if (hit === undefined) throw new Error(`unexpected command in ${opts?.cwd}: ${line}`);
    return { code: 0, stdout: "", stderr: "", ...hit };
  };
  return { exec, calls };
}

/** A real, empty directory — what a jj discard actually removes. */
function emptyDir(t) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pi-vcs-land-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------------------------
// The gate: an outcome is the human's answer, and every mutating one is confirmed
// ---------------------------------------------------------------------------------------------

test("every mutating outcome is refused without confirm: true, naming the outcome", async () => {
  // One case per mutating outcome on purpose: a gate written as `outcome !== "keep" && !confirm`
  // passes for all three, and a gate written only for `discard` passes the merge case too. The
  // request is the full one — `where` and `ref` present — so nothing but the missing confirmation
  // can be what refused it.
  for (const outcome of ["merge", "push", "discard"]) {
    const { exec, calls } = fakeExec(gitCopy());
    await assert.rejects(
      land(exec, { where: "/w", outcome, ref: "feat-x", confirm: false }),
      new RegExp(`confirm[^]*${outcome}|${outcome}[^]*confirm`),
      `${outcome} must be refused without confirm: true, naming the outcome`,
    );
    assert.deepEqual(lines(calls), [], `${outcome} refunded without confirmation must run no command`);
  }
});

test("an outcome nobody chose is refused by name, before anything runs", async () => {
  const { exec, calls } = fakeExec(gitCopy());
  await assert.rejects(
    land(exec, { where: "/w", outcome: "squash", confirm: true }),
    /unknown outcome/,
    "a value that is not one of the four outcomes must be refused by name",
  );
  assert.deepEqual(lines(calls), []);
});

// ---------------------------------------------------------------------------------------------
// keep: the one outcome that touches nothing
// ---------------------------------------------------------------------------------------------

test("keep changes nothing, and says so", async () => {
  // No command at all — not even a probe. `keep` is a report, and a report that asked the
  // checkout questions would be a mutation waiting to be written by accident.
  const { exec, calls } = fakeExec({});
  const summary = await land(exec, { where: "/w", outcome: "keep" });
  assert.match(summary, /nothing to land|kept/);
  assert.match(summary, /\/w/);
  assert.deepEqual(lines(calls), []);
});

// ---------------------------------------------------------------------------------------------
// merge: git and jj both merge; the fold runs in the base checkout
// ---------------------------------------------------------------------------------------------

test("merge on git runs a merge in the base checkout, and never in the copy", async () => {
  const { exec, calls } = fakeExec(gitCopy({ "git --no-optional-locks merge --no-edit feat-x": {} }));
  const summary = await land(exec, { where: "/w", outcome: "merge", confirm: true });

  const merge = calls.filter((call) => call.line === "git --no-optional-locks merge --no-edit feat-x");
  assert.equal(merge.length, 1, `exactly one merge must run: ${lines(calls).join(" | ")}`);
  assert.equal(merge[0].cwd, "/main", "the merge runs where main lives, not in the copy it folds");
  assert.match(summary, /feat-x/);
  assert.match(summary, /\/main/);
});

test("merge with ref folds that named tip rather than the copy's own branch", async (t) => {
  // The wave fold: each item commits under the name its implementer chose, and a taken name may
  // have been suffixed — so the tip is named, not re-derived.
  const { exec, calls } = fakeExec(
    gitCopy({
      ...guardReads("pi-agent-abc-17"),
      "git --no-optional-locks merge --no-edit pi-agent-abc-17": {},
    }),
  );
  const summary = await land(exec, { where: "/w", outcome: "merge", ref: "pi-agent-abc-17", confirm: true });
  assert.deepEqual(
    lines(calls).filter((line) => /^git --no-optional-locks merge /.test(line)),
    ["git --no-optional-locks merge --no-edit pi-agent-abc-17"],
  );
  assert.match(summary, /pi-agent-abc-17/);
});

test("merge on jj makes a merge commit on the commit the base checkout is on, and advances its bookmark", async () => {
  // The fold runs **in the base checkout** and touches the copy not at all: `jj new <head> <ref>`
  // is a merge commit (measured on jj 0.47.1 — `jj new A B` creates one commit with both parents),
  // which is `git merge --no-edit <ref>`'s jj spelling and rewrites neither side. Then the base's
  // bookmark advances onto that fold commit, and only after that does the working copy move above
  // it — order matters, see `JJ_FOLLOW_ARGV`: an empty fold commit would be abandoned by `jj new` if
  // no bookmark held it yet.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("pi-agent-abc", {
      [`jj new ${BASE_HEAD} pi-agent-abc -m fold pi-agent-abc`]: {},
      "jj bookmark set main -r @": {},
      "jj new": {},
    }),
  });
  const summary = await land(exec, { where: "/w", outcome: "merge", ref: "pi-agent-abc", confirm: true });

  const writes = calls.filter((call) => /^jj (rebase|new|bookmark set)/.test(call.line));
  assert.deepEqual(
    writes.map((call) => call.line),
    [
      `jj new ${BASE_HEAD} pi-agent-abc -m fold pi-agent-abc`,
      "jj bookmark set main -r @",
      "jj new",
    ],
    "the tip is merged with the base's head, the bookmark follows the merge, then the checkout settles on it",
  );
  assert.deepEqual(
    writes.map((call) => call.cwd),
    ["/main", "/main", "/main"],
    "every write happens in the base checkout; the copy is left exactly as its implementer left it",
  );
  assert.deepEqual(gitMutations(lines(calls)), [], "a jj checkout must see no mutating git command");
  assert.match(summary, /pi-agent-abc/);
  assert.match(summary, /\/main/);
  assert.match(summary, /main now points at it/, "the result must say the bookmark moved with the work");
});

test("a jj fold lands on the commit the base checkout is on, not on its parent", async () => {
  // The `jj edit main` shape, which is the jj-idiomatic way to be "on main": `@` **is** main, so
  // `@-` is main's parent. Folding onto `@-` put the item beside main instead of on top of it, for
  // a fold that reported success and landed the work in the wrong place. So the destination has to
  // be `@` itself here, and nothing may be read from `@-`: the table has no answer for `@-`, so a
  // read of it fails this test.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", {
      at: BASE_HEAD,
      destination: BASE_HEAD,
      [`jj new ${BASE_HEAD} item-a -m fold item-a`]: {},
      "jj bookmark set main -r @": {},
      "jj new": {},
    }),
  });
  await land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true });

  assert.ok(
    lines(calls).includes(jjFacts("@")),
    `the commit the base checkout is on must be read from @: ${lines(calls).join(" | ")}`,
  );
  assert.ok(
    lines(calls).includes(`jj new ${BASE_HEAD} item-a -m fold item-a`),
    "the fold lands on the commit the checkout holds, which is main itself here",
  );
  assert.deepEqual(
    lines(calls).filter((line) => /^jj rebase/.test(line)),
    [],
    "nothing may rebase the base checkout's own commit, or any commit: a fold is a merge",
  );
});

test("a jj fold with no bookmark on the base's head says where the work is instead", async () => {
  // No bookmark pointed at the head the work landed on, so there is no name to advance — and
  // inventing one (or moving an unrelated bookmark) is not this verb's choice. The result says the
  // base checkout's `@` is an empty commit on top of the work and that the folded ref is the only
  // name holding it: after the settle step the work is at `@-`, not at `@`, and a caller told
  // otherwise would read the wrong commit.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", { bookmarks: "", [`jj new ${BASE_HEAD} item-a -m fold item-a`]: {}, "jj new": {} }),
  });
  const summary = await land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true });

  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj bookmark set")), []);
  assert.match(summary, /no bookmark pointed at the base checkout's head/);
  assert.match(summary, /@ is an empty commit on top of it/);
  assert.match(summary, /item-a/);
});

test("a jj fold lands on the empty commit a bookmark holds at @, not below it", async () => {
  // The first shape `empty` cannot answer: `jj new -m "start of work"` then `jj bookmark set main -r
  // @` leaves an **empty** commit carrying the bookmark. Reading "empty @ means the checkout is on
  // `@-`" landed the fold one generation *below* main — main never moved, and the summary said "no
  // bookmark pointed at the base checkout's head", the opposite of the truth. A bookmark at `@` is
  // the answer to "which commit is this checkout on", empty or not.
  // `main` is the **empty** commit at `@`, and `@-` is its parent — a different commit, so a fold
  // that reads "empty @ means the checkout is on @-" lands below main and this table says so.
  const EMPTY_MAIN = "c".repeat(40);
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", {
      at: EMPTY_MAIN,
      destination: BASE_HEAD,
      atEmpty: true,
      atBookmarks: "main",
      [`jj new ${EMPTY_MAIN} item-a -m fold item-a`]: {},
      [jjInHistory(WORK_ID, EMPTY_MAIN)]: { code: 0, stdout: "" },
      // The names on the head the fold advances: `main`, which is why the fold lands on `@`.
      [jjFacts(EMPTY_MAIN)]: { code: 0, stdout: `${EMPTY_MAIN} true main\n` },
      "jj bookmark set main -r @": {},
      "jj new": {},
    }),
  });
  const summary = await land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true });

  assert.deepEqual(
    lines(calls).filter((line) => /^jj (new|bookmark set)/.test(line)),
    [`jj new ${EMPTY_MAIN} item-a -m fold item-a`, "jj bookmark set main -r @", "jj new"],
    "the empty commit carrying main is the fold's destination, and main follows it",
  );
  assert.match(summary, /main now points at it/);
  assert.doesNotMatch(summary, /no bookmark pointed/);
});

test("a jj fold refuses a base checkout whose @ holds work nobody committed", async () => {
  // The other shape `empty` cannot answer, and the worse one: an ordinary jj checkout with work in
  // progress has a non-empty `@` carrying no bookmark. `jj new @ <ref>` then makes the fold commit
  // on top of that work, so the item lands on an unreferenced chain beside main, main does not move,
  // and the human's uncommitted work is folded into the landed tree — all reported as success.
  // There is no honest fold destination here, so the verb refuses and names both ways out.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", { at: BASE_AT, destination: BASE_HEAD, atEmpty: false, atBookmarks: "" }),
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true }),
    /holds uncommitted work[^]*vcs commit[^]*jj new[^]*git/i,
    "the refusal must say why, name both remedies, and say what git does with the same shape",
  );
  assert.deepEqual(
    lines(calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)),
    [],
    "a refused fold may run no command that writes",
  );
});

test("a jj fold that records a conflict refuses, and leaves the bookmark where it was", async () => {
  // `jj new <base> <ref>` records a conflicting merge in the tree and **exits 0**, so `mutate`
  // cannot see it: the next step moved `main` onto the conflicted commit and `land` reported a
  // successful fold while the base checkout held a conflict. git's path refuses the same shape
  // honestly (a failed merge leaves the checkout mid-merge and the verb says so), so the fold reads
  // the fold commit's own conflict state — after the merge, before any name moves.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-b", {
      [`jj new ${BASE_HEAD} item-b -m fold item-b`]: {},
      [JJ_FOLD_STATE]: { code: 0, stdout: `${FOLD_ID} true\n` },
      [JJ_CONFLICT_PATHS]: { code: 0, stdout: "a.txt    2-sided conflict\n" },
      "jj bookmark set main -r @": {},
    }),
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", ref: "item-b", confirm: true }),
    new RegExp(`a\\.txt[^]*${FOLD_ID}[^]*main[^]*resolv`, "i"),
    "the refusal must name the conflicted path, the fold commit, where the bookmark still points, and how out",
  );
  const writes = lines(calls).filter((line) => /^jj (bookmark set|new$)/.test(line));
  assert.deepEqual(writes, [], `no bookmark may move onto a conflicted commit: ${lines(calls).join(" | ")}`);
});

test("a jj fold reads the fold commit's conflict state before it moves any bookmark", async () => {
  // Order is the whole guard: the read only helps if it happens between the merge and the advance.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", {
      [`jj new ${BASE_HEAD} item-a -m fold item-a`]: {},
      [JJ_FOLD_STATE]: { code: 0, stdout: `${FOLD_ID} false\n` },
      "jj bookmark set main -r @": {},
      "jj new": {},
    }),
  });
  await land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true });
  const recorded = lines(calls);
  const at = (line) => recorded.indexOf(line);
  const fold = `jj new ${BASE_HEAD} item-a -m fold item-a`;
  assert.ok(at(fold) !== -1 && at(JJ_FOLD_STATE) !== -1 && at("jj bookmark set main -r @") !== -1,
    `every step must run: ${recorded.join(" | ")}`);
  assert.ok(at(fold) < at(JJ_FOLD_STATE), "the fold commit must exist before its conflict state is read");
  assert.ok(at(JJ_FOLD_STATE) < at("jj bookmark set main -r @"),
    "the conflict state must be read before the bookmark moves onto it");
});

test("merge refuses a jj checkout that is the base checkout itself", async () => {
  // A jj fold merges one checkout into another; with a single checkout it would be a merge of the
  // base with itself — a commit that changes nothing, reported as a fold that never happened. git
  // refuses the same shape by branch name and by ancestry — this is its jj counterpart, and it runs
  // before any read of the fold.
  const { exec, calls } = fakeExec(jjAlone({ "jj new abc main -m fold main": {} }));
  await assert.rejects(
    land(exec, { where: "/r", outcome: "merge", ref: "main", confirm: true }),
    /base checkout itself|no isolated copy/,
    "a fold inside the base checkout must be refused, not reported as a fold",
  );
  assert.deepEqual(lines(calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);
});

test("merge refuses a jj ref that already is the base's head, and work already in its history", async () => {
  // Both shapes produce "Nothing changed" and exit 0 on jj, exactly like git's "Already up to
  // date": the ref that *is* the commit the base checkout holds (`jj edit main`, folding `main`),
  // and work that landed there on an earlier run.
  const same = routedExec({
    "/w": jjCopyRoutes({ [jjFacts("@-")]: { code: 0, stdout: `${BASE_HEAD} false main\n` } }),
    "/main": jjBase("main", { at: BASE_HEAD, destination: BASE_HEAD, tip: BASE_HEAD }),
  });
  await assert.rejects(
    land(same.exec, { where: "/w", outcome: "merge", ref: "main", confirm: true }),
    /merging it into itself|nothing to land/i,
    "a ref naming the commit the base checkout is on has nothing to fold",
  );
  assert.deepEqual(lines(same.calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);

  const landed = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("item-a", { landed: true }),
  });
  await assert.rejects(
    land(landed.exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true }),
    /already in .*history|nothing to land/i,
    "a re-fold of work that already landed must be refused, not reported as a fold",
  );
  assert.deepEqual(lines(landed.calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);
});

test("merge falls back to the name that names the copy when ref is absent", async () => {
  // git: the checkout's branch. jj: the bookmark at `@-` — the commit `commit` named. Reading the
  // bookmark at `@` instead is what made this fall back to nothing: `@` is the copy's empty
  // working-copy commit, so a copy whose work *was* named refused with "nothing names the work".
  const git = fakeExec(gitCopy({ "git --no-optional-locks merge --no-edit feat-x": {} }));
  await land(git.exec, { where: "/w", outcome: "merge", confirm: true });
  assert.ok(lines(git.calls).includes("git --no-optional-locks merge --no-edit feat-x"));

  const jj = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("feat-x", {
      [`jj new ${BASE_HEAD} feat-x -m fold feat-x`]: {},
      "jj bookmark set main -r @": {},
      "jj new": {},
    }),
  });
  await land(jj.exec, { where: "/w", outcome: "merge", confirm: true });
  assert.ok(
    lines(jj.calls).includes(jjFacts("@-")),
    `the name must come from the commit the work is in: ${lines(jj.calls).join(" | ")}`,
  );
  // And it must be told apart from the commit the base checkout is on before it is used as the
  // work's name.
  assert.ok(
    lines(jj.calls).includes(jjFacts("@")),
    `the copy's commit must be compared with the base's head: ${lines(jj.calls).join(" | ")}`,
  );
  assert.deepEqual(
    lines(jj.calls).filter((line) => /^jj (rebase|new)/.test(line)),
    [`jj new ${BASE_HEAD} feat-x -m fold feat-x`, "jj new"],
  );
  assert.deepEqual(gitMutations(lines(jj.calls)), []);
});

test("merge with no ref and no name refuses, naming both remedies", async () => {
  const git = fakeExec(gitCopy({ [GIT_BRANCH]: { code: 1, stdout: "" } }));
  await assert.rejects(land(git.exec, { where: "/w", outcome: "merge", confirm: true }), /ref/);
  assert.deepEqual(gitMutations(lines(git.calls)), [], "nothing may be merged without knowing what");

  // jj: neither `@` nor `@-` carries a bookmark, so there is genuinely nothing to fold.
  const jj = routedExec({
    "/w": jjCopyRoutes({ [jjFacts("@-")]: { code: 0, stdout: `${WORK_ID} false\n` } }),
    "/main": jjBase("unused"),
  });
  await assert.rejects(land(jj.exec, { where: "/w", outcome: "merge", confirm: true }), /ref/);
  assert.deepEqual(lines(jj.calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);
});

test("a jj copy that has committed nothing has no name of its own to land", async () => {
  // `@-` of a fresh copy is the base's head, so it carries the base's bookmark — `main`. Folding or
  // publishing under that name would land the base's own work under the base's own name; before the
  // commit id was compared, that is exactly what this fallback did.
  const freshCopy = () =>
    jjCopy({
      [jjFacts("@")]: { code: 0, stdout: `${WORK_AT} true\n` },
      [jjFacts("@-")]: { code: 0, stdout: `${BASE_HEAD} false main\n` },
    });
  const base = jjBase("main");

  const merge = routedExec({ "/w": freshCopy(), "/main": base });
  await assert.rejects(
    land(merge.exec, { where: "/w", outcome: "merge", confirm: true }),
    /ref/,
    "the base's own head is not this copy's work",
  );
  assert.deepEqual(lines(merge.calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);

  const push = routedExec({ "/w": freshCopy(), "/main": base });
  await assert.rejects(land(push.exec, { where: "/w", outcome: "push", confirm: true }), /ref/);
  assert.deepEqual(lines(push.calls).filter((line) => line.startsWith("jj git push")), []);
});

test("a jj commit carrying two bookmarks is refused, and both are named", async () => {
  // Picking the alphabetically first would publish or fold a name the caller may not have meant;
  // the caller passes the one they mean.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ [jjFacts("@-")]: { code: 0, stdout: `${WORK_ID} false item-a item-b\n` } }),
    "/main": jjBase("item-a"),
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", confirm: true }),
    /item-a, item-b/,
    "the refusal must name every bookmark it will not choose between",
  );
  assert.deepEqual(lines(calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);
});

test("merge on jj refuses a raw commit id, because a fold names work by its bookmark", async () => {
  // The `commit.ref` an implementer reports is a name, and the wave recipe passes it back as `ref`.
  // A commit id is not that name: the fold would land work nothing can be told apart from, so it is
  // refused with the remedy rather than accepted because the command happens to allow it.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("unused"),
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", ref: "a".repeat(40), confirm: true }),
    /commit id/,
  );
  assert.deepEqual(lines(calls).filter((line) => /^jj (rebase|new|bookmark set)/.test(line)), []);
});

test("merge lands where main is checked out when the base has no work tree", async () => {
  // This repo's own shape: a bare repository is the base, `main` is a sibling worktree. A merge
  // cannot run in the bare directory at all ("fatal: this operation must be run in a work tree"),
  // so the fold follows `main` to the checkout that has it, and says where it ran.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/repo/copy\n" },
    [GIT_WORKTREES]: {
      code: 0,
      stdout:
        "worktree /repo\nbare\n\nworktree /repo/copy\nHEAD 2222\nbranch refs/heads/feat-x\n\n" +
        "worktree /repo/main\nHEAD 1111\nbranch refs/heads/main\n",
    },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/repo/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
    ...guardReads("feat-x"),
    "git --no-optional-locks merge --no-edit feat-x": {},
  });
  const summary = await land(exec, { where: "/repo/copy", outcome: "merge", confirm: true });
  const merge = calls.filter((call) => call.line === "git --no-optional-locks merge --no-edit feat-x");
  assert.equal(merge.length, 1);
  assert.equal(merge[0].cwd, "/repo/main", "the merge runs where main is checked out, not in the bare base");
  assert.match(summary, /\/repo\/main/);
});

test("merge refuses a bare base whose main no checkout holds", async () => {
  // No work tree holds `main`, so there is nowhere a merge could run. Refusing is the only honest
  // answer: git cannot merge without a work tree, and inventing a directory would be worse.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/repo/copy\n" },
    [GIT_WORKTREES]: {
      code: 0,
      stdout:
        "worktree /repo\nbare\n\nworktree /repo/copy\nHEAD 2222\nbranch refs/heads/feat-x\n",
    },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/repo/.git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
  });
  await assert.rejects(
    land(exec, { where: "/repo/copy", outcome: "merge", confirm: true }),
    /no work tree|work tree/i,
  );
  assert.deepEqual(lines(calls).filter((line) => line.includes(" merge ")), []);
});

/** A plain clone at `/r` — no second checkout, so `root` and `base` are the same directory. */
function plainClone(extra = {}) {
  return {
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/feat-x\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
    ...guardReads("feat-x"),
    ...extra,
  };
}

test("merge refuses to merge the branch the base checkout already has", async () => {
  // Measured, and the worst failure this verb could have: in a plain clone sitting on `feat-x`,
  // `git merge --no-edit feat-x` prints "Already up to date", exits 0 — and `land` reported a merge
  // that did not happen while `main` stayed behind. Nothing may be run, let alone reported.
  const { exec, calls } = fakeExec(plainClone());
  await assert.rejects(
    land(exec, { where: "/r", outcome: "merge", confirm: true }),
    /already has|its own branch/,
    "a fold of the base checkout's own branch must be refused, not reported as a merge",
  );
  assert.deepEqual(lines(calls).filter((line) => line.includes(" merge ")), []);
});

test("merge refuses every spelling of a tip that is already in the base's history", async () => {
  // The branch *name* is only one of the ways to say the same tip, and the false "merged" report
  // came from comparing names. `refs/heads/feat-x`, `origin/feat-x` and the raw commit id are three
  // more spellings, and all four are the same commit — so the guard compares ids.
  for (const spelling of ["refs/heads/feat-x", "origin/feat-x", "a".repeat(40)]) {
    const { exec, calls } = fakeExec(
      plainClone({ ...guardReads(spelling, { ancestor: true, tip: HEAD_ID, head: HEAD_ID }) }),
    );
    await assert.rejects(
      land(exec, { where: "/r", outcome: "merge", ref: spelling, confirm: true }),
      /Already up to date|nothing to land/i,
      `${spelling} names the tip the checkout is on, so the fold must be refused`,
    );
    assert.deepEqual(
      lines(calls).filter((line) => /^git --no-optional-locks merge /.test(line)),
      [],
      `${spelling}: no merge may run`,
    );
  }
});

test("merge refuses to re-fold work that has already landed", async () => {
  // The wave re-run: nothing collides by name, so only the ancestry says the work is already in
  // the base checkout — and reporting a merge there would be the same false success.
  const { exec, calls } = fakeExec(gitCopy({ ...guardReads("item-a", { ancestor: true, tip: WORK_ID }) }));
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", ref: "item-a", confirm: true }),
    /nothing to land/i,
  );
  assert.deepEqual(lines(calls).filter((line) => /^git --no-optional-locks merge /.test(line)), []);
});

test("merge in a plain clone on main merges the named copy branch", async () => {
  // The same clone, with the base branch checked out: the merge is the ordinary local one, so it
  // must still run — the guard is about the target's own branch, not about `root === base`.
  const { exec, calls } = fakeExec(
    plainClone({
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
      [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/main\n" },
      "git --no-optional-locks merge --no-edit feat-x": {},
    }),
  );
  const summary = await land(exec, { where: "/r", outcome: "merge", ref: "feat-x", confirm: true });
  const merge = calls.filter((call) => call.line === "git --no-optional-locks merge --no-edit feat-x");
  assert.equal(merge.length, 1, `the merge must run: ${lines(calls).join(" | ")}`);
  assert.equal(merge[0].cwd, "/r");
  assert.match(summary, /feat-x/);
});

// ---------------------------------------------------------------------------------------------
// push: the named ref goes to the remote, through the owning VCS
// ---------------------------------------------------------------------------------------------

test("push on git pushes the named ref with an upstream, and on jj pushes the bookmark", async () => {
  const git = fakeExec(gitCopy({ "git --no-optional-locks push -u origin feat-x": {} }));
  const gitSummary = await land(git.exec, { where: "/w", outcome: "push", confirm: true });
  assert.deepEqual(
    lines(git.calls).filter((line) => line.startsWith("git --no-optional-locks push")),
    ["git --no-optional-locks push -u origin feat-x"],
  );
  assert.match(gitSummary, /feat-x/);

  // `ref` is passed, so nothing is read to name the work — but `status` still reads the copy, and the
  // base it is based on, so both directories answer.
  const jj = routedExec({
    "/w": jjCopyRoutes({ "jj git push -b pi-agent-abc": {}, ...jjConflictState("pi-agent-abc") }),
    "/main": jjBase("feat-x"),
  });
  const jjSummary = await land(jj.exec, { where: "/w", outcome: "push", ref: "pi-agent-abc", confirm: true });
  assert.deepEqual(lines(jj.calls).filter((line) => line.startsWith("jj git push")), ["jj git push -b pi-agent-abc"]);
  assert.deepEqual(gitMutations(lines(jj.calls)), [], "a jj checkout must see no mutating git command");
  assert.match(jjSummary, /pi-agent-abc/);
});

test("push on jj publishes the bookmark the commit set, when ref is absent", async () => {
  // Same fallback as merge, and for the same reason: `commit` puts the bookmark at `@-`.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ "jj git push -b feat-x": {}, ...jjConflictState("feat-x") }),
    "/main": jjBase("feat-x"),
  });
  const summary = await land(exec, { where: "/w", outcome: "push", confirm: true });
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj git push")), ["jj git push -b feat-x"]);
  assert.match(summary, /feat-x/);
});

test("push is not refused by work in progress in the base checkout", async () => {
  // The fold's shape-(a) refusal is about folding: it would land on top of work nobody committed.
  // A push lands nothing and moves no name in the base, so the same base state must not refuse it —
  // which is why the name comparison reads the base's commit through `baseOnCommit`, not through
  // `foldBase`. A push routed through the fold's read would start refusing for no reason.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ "jj git push -b feat-x": {}, ...jjConflictState("feat-x") }),
    "/main": jjBase("feat-x", { at: BASE_AT, destination: BASE_HEAD, atEmpty: false, atBookmarks: "" }),
  });
  const summary = await land(exec, { where: "/w", outcome: "push", confirm: true });
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj git push")), ["jj git push -b feat-x"]);
  assert.match(summary, /feat-x/);
});

test("push on jj refuses a conflicted bookmark, naming the paths and both ways out", async () => {
  // A conflict belongs to the commit in jj, not to a working copy, so a bookmark can name one. The
  // remote would find out for us — after the human said "push" — so the copy answers first.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({
      ...jjConflictState("feat-x", { conflict: "true" }),
      "jj resolve --list -r feat-x": { code: 0, stdout: "src/a.ts  2-sided conflict\n" },
    }),
    "/main": jjBase("feat-x"),
  });
  await assert.rejects(
    () => land(exec, { where: "/w", outcome: "push", confirm: true }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "land" &&
      /src\/a\.ts/.test(error.message) &&
      /jj resolve/.test(error.message) &&
      /jj abandon/.test(error.message),
    "a conflicted bookmark must be refused here, with the paths and both ways out",
  );
  assert.deepEqual(
    lines(calls).filter((line) => line.startsWith("jj git push")),
    [],
    "a refused push must publish nothing",
  );
});

test("a fold advances one name, and refuses a base head carrying several", async () => {
  // git advances the one branch it merges into; jj has no current bookmark, so moving every name on
  // the base's head would advance names nobody asked about. Which one is the base's own is not this
  // verb's choice, so several names is a refusal — and it happens before anything mutates.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": jjBase("feat-x", { bookmarks: "main wip" }),
  });
  await assert.rejects(
    () => land(exec, { where: "/w", outcome: "merge", confirm: true }),
    (error) =>
      error instanceof VcsError &&
      error.verb === "land" &&
      /2 bookmarks/.test(error.message) &&
      /main, wip/.test(error.message),
    "an ambiguous advance must be refused, naming every name it found",
  );
  assert.deepEqual(
    lines(calls).filter((line) => /^(jj new|jj bookmark set)/.test(line)),
    [],
    "a refusal must fold nothing and move no name",
  );
});

test("push refuses when nothing names the work", async () => {
  const { exec, calls } = fakeExec(gitCopy({ [GIT_BRANCH]: { code: 1, stdout: "" } }));
  await assert.rejects(land(exec, { where: "/w", outcome: "push", confirm: true }), /ref/);
  assert.deepEqual(lines(calls).filter((line) => line.includes(" push ")), []);
});

// ---------------------------------------------------------------------------------------------
// discard: the copy goes, and only the copy
// ---------------------------------------------------------------------------------------------

test("discard removes the isolated copy on git, through the teardown", async () => {
  const { exec, calls } = fakeExec(
    gitCopy({
      "git --no-optional-locks worktree remove --force /w": {},
      "git --no-optional-locks worktree prune": {},
    }),
  );
  const summary = await land(exec, { where: "/w", outcome: "discard", confirm: true });
  // The sentence must say what the verb did and, as importantly, what it did not: the copy goes,
  // the commits and any name that pointed at them do not.
  assert.match(summary, /discarded the isolated workspace copy at \/w/);
  assert.match(summary, /untouched/);
  const recorded = lines(calls);
  assert.ok(recorded.includes("git --no-optional-locks worktree remove --force /w"));
  assert.ok(recorded.includes("git --no-optional-locks worktree prune"));
  assert.match(summary, /\/w/);
});

test("discard removes the copy's directory on jj, after forgetting the workspace", async (t) => {
  const dir = emptyDir(t);
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: `${dir}\n` },
    [GIT_TOPLEVEL]: { code: 0, stdout: `${dir}\n` },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/main/.git\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: `default\t/main\nw\t${dir}\n` },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [jjFacts("@")]: { code: 0, stdout: `${WORK_AT} false feat-x\n` },
    "jj workspace forget w": {},
  });
  await land(exec, { where: dir, outcome: "discard", confirm: true });

  const recorded = lines(calls);
  assert.ok(recorded.includes("jj workspace forget w"), `the workspace is unregistered first: ${recorded.join(" | ")}`);
  assert.equal(existsSync(dir), false, "the copy's directory is gone");
  assert.deepEqual(gitMutations(recorded), [], "a jj checkout must see no mutating git command");
});

test("discard removes a copy that holds work, because the confirmation is the authorization", async (t) => {
  // The confirmed discard used to be refused by the copy's own work — the teardown's dirty guard —
  // so the one outcome that exists to throw work away could not throw away the only copy that ever
  // needed it, and its remedy ("discard it deliberately") named nothing a caller could run.
  const dir = emptyDir(t);
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: { code: 0, stdout: `${dir}\n` },
    [GIT_TOPLEVEL]: { code: 0, stdout: `${dir}\n` },
    [GIT_COMMON_DIR]: { code: 0, stdout: "/main/.git\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: `default\t/main\nw\t${dir}\n` },
    // The copy holds uncommitted work: exactly what the teardown refuses and `discard` must not.
    [JJ_DIFF]: { code: 0, stdout: "a.ts\n" },
    [jjFacts("@")]: { code: 0, stdout: `${WORK_AT} false feat-x\n` },
    "jj workspace forget w": {},
  });

  const summary = await land(exec, { where: dir, outcome: "discard", confirm: true });

  assert.ok(lines(calls).includes("jj workspace forget w"), "the workspace is unregistered");
  assert.equal(existsSync(dir), false, "the copy's directory is gone, work and all");
  assert.match(summary, /discarded the isolated workspace copy/);
});

test("discard refuses the checkout main lives in, and removes nothing", async () => {
  // `root === base` is the one shape where a "teardown" would delete the checkout the human is
  // standing in — on jj it would forget the primary workspace, which no verb here should ever do.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/main\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
  });
  await assert.rejects(land(exec, { where: "/r", outcome: "discard", confirm: true }), /main lives in|base checkout/);
  assert.deepEqual(
    lines(calls).filter((line) => /worktree (remove|prune)|workspace forget/.test(line)),
    [],
  );
});
