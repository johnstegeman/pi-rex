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
//     the fold that lands a wave is a merge on git and a rebase on jj, and a jj checkout that grew
//     a `git merge` on this path would silently record the work twice. So the jj cases assert the
//     absence of a mutating git command line, not just the presence of the jj one.
//
// The exact argv is the contract (as in `commit.test.mjs` and `reads.test.mjs`), and so is the
// directory each command runs in: the fold runs in the **base** checkout — the directory `main`
// lives in — never in the copy it folds.
import assert from "node:assert/strict";
import { mkdtempSync, realpathSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { land } from "../src/index.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";

const JJ_ROOT = "jj workspace root";
const JJ_WORKSPACE_LIST = 'jj workspace list -T name ++ "\\t" ++ root ++ "\\n"';
const JJ_DIFF = "jj diff --from @- --to @ --name-only";
const JJ_BOOKMARK_AT = 'jj log --no-graph -r @ -T bookmarks ++ "\\n"';
// `land` asks for one revision's commit id *and* its bookmarks: `@` first (a working copy may carry
// a name), then `@-` — the commit `commit`'s bookmark option names — and the id is what tells the
// copy's own commit from the base's head.
const jjNamed = (rev) => `jj log --no-graph -r ${rev} -T commit_id ++ " " ++ bookmarks ++ "\\n"`;
const JJ_HEAD = 'jj log --no-graph -r @- -T commit_id ++ " " ++ change_id.short() ++ "\\n"';

const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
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
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /main\nHEAD 1111\nbranch refs/heads/main\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: "default\t/main\nw\t/w\n" },
    [JJ_DIFF]: { code: 0, stdout: "" },
    // `@` holds no bookmark: this is a copy that committed through the tool, so its working-copy
    // commit is empty and the bookmark `commit` set is at `@-`.
    [JJ_BOOKMARK_AT]: { code: 0, stdout: "\n" },
    [jjNamed("@")]: { code: 0, stdout: `${WORK_ID} \n` },
    [jjNamed("@-")]: { code: 0, stdout: `${WORK_ID} feat-x\n` },
    ...extra,
  };
}

/** `jjCopy`'s table, for the cwd-aware double: the same answers, keyed per directory. */
function jjCopyRoutes(extra = {}) {
  return jjCopy(extra);
}

/** The commit the base checkout is on — what the fold rebases the item's tip onto. */
const BASE_HEAD = "abc123abc123abc123abc123abc123abc123abcd";
/** The copy's own commit: what a copy that has committed holds at `@-`. */
const WORK_ID = "d".repeat(40);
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

/** The git commands that write VCS state — the ones a jj checkout must never see. */
function gitMutations(recorded) {
  return recorded.filter((line) => /^git --no-optional-locks (merge|push|checkout|reset|branch|commit)\b/.test(line));
}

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
// merge: git merges; jj rebases; the fold runs in the base checkout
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

test("merge on jj rebases the tip onto the base checkout and runs no mutating git", async () => {
  // The routes are per directory on purpose: the first rebase runs **in the copy** (so jj keeps the
  // copy's working copy fresh instead of marking it stale) and the second **in the base checkout**
  // (so the checkout main lives in follows the fold).
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ [`jj rebase -s pi-agent-abc -d ${BASE_HEAD}`]: {} }),
    "/main": {
      ...baseProbes(),
      [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` },
      "jj rebase -d pi-agent-abc": {},
    },
  });
  const summary = await land(exec, { where: "/w", outcome: "merge", ref: "pi-agent-abc", confirm: true });

  const rebases = calls.filter((call) => call.line.startsWith("jj rebase"));
  // Two commands, in this order: the tip is put on top of the base checkout's head, and only then
  // does the base checkout's working copy follow onto it — that order is what accumulates a wave
  // instead of replacing it with its last item.
  assert.deepEqual(
    rebases.map((call) => call.line),
    [`jj rebase -s pi-agent-abc -d ${BASE_HEAD}`, "jj rebase -d pi-agent-abc"],
    "the destination is the base checkout's head, read as an id before either command runs",
  );
  assert.deepEqual(
    rebases.map((call) => call.cwd),
    ["/w", "/main"],
    "ascending in the copy keeps it usable; following runs in the base checkout",
  );
  assert.deepEqual(gitMutations(lines(calls)), [], "a jj checkout must see no mutating git command");
  assert.match(summary, /pi-agent-abc/);
  assert.match(summary, /\/main/);
});

test("merge falls back to the name that names the copy when ref is absent", async () => {
  // git: the checkout's branch. jj: the bookmark at `@-` — the commit `commit` named. Reading the
  // bookmark at `@` instead is what made this fall back to nothing: `@` is the copy's empty
  // working-copy commit, so a copy whose work *was* named refused with "nothing names the work".
  const git = fakeExec(gitCopy({ "git --no-optional-locks merge --no-edit feat-x": {} }));
  await land(git.exec, { where: "/w", outcome: "merge", confirm: true });
  assert.ok(lines(git.calls).includes("git --no-optional-locks merge --no-edit feat-x"));

  const jj = routedExec({
    "/w": jjCopyRoutes({ [`jj rebase -s feat-x -d ${BASE_HEAD}`]: {} }),
    "/main": {
      ...baseProbes(),
      [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` },
      "jj rebase -d feat-x": {},
    },
  });
  await land(jj.exec, { where: "/w", outcome: "merge", confirm: true });
  assert.ok(
    lines(jj.calls).includes(jjNamed("@-")),
    `the name must come from the commit the work is in: ${lines(jj.calls).join(" | ")}`,
  );
  // And it must be told apart from the base's own head before it is used as the work's name.
  assert.ok(
    lines(jj.calls).includes(JJ_HEAD),
    `the copy's commit must be compared with the base head: ${lines(jj.calls).join(" | ")}`,
  );
  assert.deepEqual(
    lines(jj.calls).filter((line) => line.startsWith("jj rebase")),
    [`jj rebase -s feat-x -d ${BASE_HEAD}`, "jj rebase -d feat-x"],
  );
  assert.deepEqual(gitMutations(lines(jj.calls)), []);
});

test("merge with no ref and no name refuses, naming both remedies", async () => {
  const git = fakeExec(gitCopy({ [GIT_BRANCH]: { code: 1, stdout: "" } }));
  await assert.rejects(land(git.exec, { where: "/w", outcome: "merge", confirm: true }), /ref/);
  assert.deepEqual(gitMutations(lines(git.calls)), [], "nothing may be merged without knowing what");

  // jj: neither `@` nor `@-` carries a bookmark, so there is genuinely nothing to fold.
  const jj = routedExec({
    "/w": jjCopyRoutes({ [jjNamed("@-")]: { code: 0, stdout: `${WORK_ID} \n` } }),
    "/main": { ...baseProbes(), [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` } },
  });
  await assert.rejects(land(jj.exec, { where: "/w", outcome: "merge", confirm: true }), /ref/);
  assert.deepEqual(lines(jj.calls).filter((line) => line.startsWith("jj rebase")), []);
});

test("a jj copy that has committed nothing has no name of its own to land", async () => {
  // `@-` of a fresh copy is the base's head, so it carries the base's bookmark — `main`. Folding or
  // publishing under that name would land the base's own work under the base's own name; before the
  // commit id was compared, that is exactly what this fallback did.
  const freshCopy = () =>
    jjCopy({
      [jjNamed("@")]: { code: 0, stdout: `${BASE_HEAD} \n` },
      [jjNamed("@-")]: { code: 0, stdout: `${BASE_HEAD} main\n` },
    });
  const base = { ...baseProbes(), [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` } };

  const merge = routedExec({ "/w": freshCopy(), "/main": base });
  await assert.rejects(
    land(merge.exec, { where: "/w", outcome: "merge", confirm: true }),
    /ref/,
    "the base's own head is not this copy's work",
  );
  assert.deepEqual(lines(merge.calls).filter((line) => line.startsWith("jj rebase")), []);

  const push = routedExec({ "/w": freshCopy(), "/main": base });
  await assert.rejects(land(push.exec, { where: "/w", outcome: "push", confirm: true }), /ref/);
  assert.deepEqual(lines(push.calls).filter((line) => line.startsWith("jj git push")), []);
});

test("a jj commit carrying two bookmarks is refused, and both are named", async () => {
  // Picking the alphabetically first would publish or fold a name the caller may not have meant;
  // the caller passes the one they mean.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ [jjNamed("@-")]: { code: 0, stdout: `${WORK_ID} item-a item-b\n` } }),
    "/main": { ...baseProbes(), [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` } },
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", confirm: true }),
    /item-a, item-b/,
    "the refusal must name every bookmark it will not choose between",
  );
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj rebase")), []);
});

test("merge on jj refuses a raw commit id, which a rebase would rewrite", async () => {
  // A fold names the commit twice on jj, and the first command rewrites it. A commit id would point
  // at the pre-rebase copy afterwards, so the base checkout would sit on a commit the item's name no
  // longer carries — a silent, wrong fold.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes(),
    "/main": { ...baseProbes(), [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` } },
  });
  await assert.rejects(
    land(exec, { where: "/w", outcome: "merge", ref: "a".repeat(40), confirm: true }),
    /bookmark name/,
  );
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj rebase")), []);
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

  const jj = fakeExec(jjCopy({ "jj git push -b pi-agent-abc": {} }));
  const jjSummary = await land(jj.exec, { where: "/w", outcome: "push", ref: "pi-agent-abc", confirm: true });
  assert.deepEqual(lines(jj.calls).filter((line) => line.startsWith("jj git push")), ["jj git push -b pi-agent-abc"]);
  assert.deepEqual(gitMutations(lines(jj.calls)), [], "a jj checkout must see no mutating git command");
  assert.match(jjSummary, /pi-agent-abc/);
});

test("push on jj publishes the bookmark the commit set, when ref is absent", async () => {
  // Same fallback as merge, and for the same reason: `commit` puts the bookmark at `@-`.
  const { exec, calls } = routedExec({
    "/w": jjCopyRoutes({ "jj git push -b feat-x": {} }),
    "/main": { ...baseProbes(), [JJ_HEAD]: { code: 0, stdout: `${BASE_HEAD} vvvvvvvvvv\n` } },
  });
  const summary = await land(exec, { where: "/w", outcome: "push", confirm: true });
  assert.deepEqual(lines(calls).filter((line) => line.startsWith("jj git push")), ["jj git push -b feat-x"]);
  assert.match(summary, /feat-x/);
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
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /main\nHEAD 1111\nbranch refs/heads/main\n" },
    [JJ_WORKSPACE_LIST]: { code: 0, stdout: `default\t/main\nw\t${dir}\n` },
    [JJ_DIFF]: { code: 0, stdout: "" },
    [JJ_BOOKMARK_AT]: { code: 0, stdout: "feat-x\n" },
    "jj workspace forget w": {},
  });
  await land(exec, { where: dir, outcome: "discard", confirm: true });

  const recorded = lines(calls);
  assert.ok(recorded.includes("jj workspace forget w"), `the workspace is unregistered first: ${recorded.join(" | ")}`);
  assert.equal(existsSync(dir), false, "the copy's directory is gone");
  assert.deepEqual(gitMutations(recorded), [], "a jj checkout must see no mutating git command");
});

test("discard refuses the checkout main lives in, and removes nothing", async () => {
  // `root === base` is the one shape where a "teardown" would delete the checkout the human is
  // standing in — on jj it would forget the primary workspace, which no verb here should ever do.
  const { exec, calls } = fakeExec({
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/main\n" },
    [GIT_STATUS]: { code: 0, stdout: "" },
    [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
  });
  await assert.rejects(land(exec, { where: "/r", outcome: "discard", confirm: true }), /main lives in|base checkout/);
  assert.deepEqual(
    lines(calls).filter((line) => /worktree (remove|prune)|workspace forget/.test(line)),
    [],
  );
});
