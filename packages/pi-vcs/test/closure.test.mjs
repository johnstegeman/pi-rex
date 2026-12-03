// The closure sentence: the one place a human is told what to do with a finished copy's work.
//
// Two things make it worth its own tests. It is the sentence a jj developer either can or cannot
// act on — a fixed "Merge with: `git merge X`" told them to run a command their checkout does not
// have — so every case asserts the *positive* ("this VCS's own words are here") and the negative
// ("the other VCS's are not"). And it hangs off `status`, so the statuses below are the real field
// set: `ref` absent is a fact the sentence has to survive, not a case to fill in.
//
// The sentence lives in this package because the guard test forbids `git <verb>` and `jj <verb>`
// everywhere outside it: a row in that allowlist for a caller's product sentence would be a
// permanent exemption from the rule rather than a fix.
import assert from "node:assert/strict";
import { test } from "node:test";
import { closureSentence } from "../src/index.ts";

/** The fields of a status that shape the sentence; the rest is not what this renders. */
function at(vcs, ref) {
  return {
    vcs,
    root: "/r",
    base: "/r",
    dirty: false,
    worktree: vcs === "git" ? "/r" : "default",
    notices: [],
    ...(ref === undefined ? {} : { ref }),
  };
}

test("git: the branch, and the merge command that brings it in", () => {
  assert.equal(
    closureSentence(at("git", "feat-0qhx"), "pi-agent-a"),
    "Changes saved to branch `pi-agent-a`. Merge with: `git merge pi-agent-a`",
  );
});

test("git: the sentence says which repo the merge runs in when the caller named one", () => {
  const note = closureSentence(at("git", "feat-0qhx"), "pi-agent-a", " in `/other`");
  assert.match(note, /Changes saved to branch `pi-agent-a` in `\/other`/);
  assert.match(note, /Merge with: `git merge pi-agent-a`/);
});

test("jj: the bookmark, and a landing step jj can actually run", () => {
  const note = closureSentence(at("jj", "feat"), "pi-agent-a");

  assert.match(note, /Changes saved to bookmark `pi-agent-a`/);
  // The landing step is the verb, with the ref this sentence just named: `land merge` takes
  // exactly that. A rebase would not be the same operation — it rewrites the commit this sentence
  // names, so the id the implementer reported would stop pointing at anything — so it is not
  // offered, by name or as the fallback.
  assert.match(note, /`vcs land merge` and ref `pi-agent-a`/);
  assert.ok(!note.includes("rebase"), `a rebase must never be offered: ${note}`);
  // The manual fallback spells the same merge for a human at a shell: a merge commit on the base
  // checkout's head, the bookmark moved onto it, then an empty working copy above it.
  assert.match(note, /`jj new <base-head> pi-agent-a`/);
  assert.match(note, /`jj bookmark set feat -r @`/);
  assert.match(note, /`jj new`/);
  // The obligation this sentence exists for: a jj developer is never handed a git command.
  assert.ok(!/git merge/.test(note), `a jj note must not name git: ${note}`);
  assert.ok(!note.includes("branch"), `a jj note must not call the work a branch: ${note}`);
});

test("jj: a landing step is still named when the work carries no bookmark", () => {
  const note = closureSentence(at("jj"), "pi-agent-a");

  assert.match(note, /Changes saved to bookmark `pi-agent-a`/);
  assert.match(note, /`vcs land merge` and ref `pi-agent-a`/);
  assert.match(note, /`jj new <base-head> pi-agent-a`/);
  // `status.ref` absent means the name the fallback would advance is unknown, so it stays a
  // placeholder rather than inventing one.
  assert.match(note, /point a bookmark at the merge commit/);
  assert.ok(!/git merge/.test(note) && !note.includes("rebase"), `jj note: ${note}`);
});
