// The default agents' prompts describe the checkout the way pi-rex serves it: one `vcs` tool,
// whichever VCS the developer's checkout has. A prompt that says "run git status" is a prompt that
// tells a child to be git-specific — and in a jj checkout those commands read the wrong shape or do
// not exist at all. So the rule is asserted on the strings themselves: no default agent names a git
// read, and the read-only research agent is pointed at the vcs tool's verbs by name.

import { describe, expect, it } from "vitest";
import { DEFAULT_AGENTS } from "../src/default-agents.js";

const promptOf = (name: string): string => DEFAULT_AGENTS.get(name)?.systemPrompt ?? "";

describe("default agent prompts are VCS-neutral", () => {
  it("no default agent tells a child to run git status, git log or git diff", () => {
    for (const [name, config] of DEFAULT_AGENTS) {
      expect(config.systemPrompt, `${name} names no git read`).not.toMatch(/\bgit (status|log|diff)\b/);
    }
  });

  it("the Explore agent inspects history with the vcs tool, by verb", () => {
    const prompt = promptOf("Explore");
    expect(prompt).toMatch(/vcs tool/);
    expect(prompt).toMatch(/vcs status.*vcs head.*vcs mergeBase/);
  });
});
