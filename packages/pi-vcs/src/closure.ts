/**
 * The sentence a finished copy's result carries once the copy is gone and only its name survives.
 *
 * This is the one place a human is told what to do next with an agent's work, and it used to be a
 * fixed string in the caller: "Changes saved to branch `X`. Merge with: `git merge X`". On a jj
 * checkout that tells a jj developer to run git — a command their checkout does not have — and it
 * names an artifact ("branch") the copy never made, since jj keeps work under a bookmark. It lives
 * here, in the one package allowed to name a VCS, because a sentence that names a VCS command *is*
 * VCS knowledge: the guard test that forbids `git <verb>` and `jj <verb>` everywhere else cannot
 * distinguish a legitimate branch-on-VCS product sentence from a violation, and an allowlist row
 * for it is a permanent exemption from the rule instead of a fix.
 *
 * What the sentence says, in each VCS's own terms:
 *
 *   - git: the branch, and the merge that brings it into what is checked out here;
 *   - jj: the bookmark, and the verb that lands it — `vcs land merge` with the ref this sentence
 *     names, which is exactly the `ref` that verb takes. A one-line manual fallback spells the
 *     same thing for a human at a shell, because the alternative that used to be spelled
 *     (`jj rebase -b <name> -d @`) is not the same operation: it **rewrites** the commit this
 *     sentence has just named, so the id the implementer reported stops pointing at anything, and
 *     it leaves the item's bookmark on the head it rebased onto, so `main` then names the item
 *     rather than the merged result. `jj new <base-head> <name>` is a merge commit: the name keeps
 *     naming the item's own commit. `status.ref` is where the name the fallback advances comes
 *     from; when the work carries no name, it says to point a bookmark at the merge commit rather
 *     than inventing one.
 *
 * Nothing is guessed: a value the module did not report is described as absent, and `<base-head>`
 * stays a placeholder because the commit that checkout is on is a question for the human's own
 * checkout, not for this sentence.
 */
import type { VcsStatus } from "./status.ts";

export function closureSentence(at: VcsStatus, name: string, repoNote = ""): string {
  if (at.vcs === "git") {
    return `Changes saved to branch \`${name}\`${repoNote}. Merge with: \`git merge ${name}\``;
  }
  const move = at.ref === undefined
    ? "then point a bookmark at the merge commit (`jj bookmark set <bookmark> -r @`)"
    : `then \`jj bookmark set ${at.ref} -r @\``;
  return (
    `Changes saved to bookmark \`${name}\`${repoNote}. Land it with \`vcs land merge\` and ref ` +
    `\`${name}\` — or by hand in the checkout main lives in: \`jj new <base-head> ${name}\` (a merge ` +
    `commit, where <base-head> is the commit that checkout is on), ${move}, then \`jj new\` to leave ` +
    "the checkout empty above the landed work"
  );
}
