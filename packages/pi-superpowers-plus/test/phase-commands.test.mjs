import assert from "node:assert/strict";

// ---------- fake pi capturing the "input" transform handler ----------
const handlers = [];
let lastEditorText = "";
const fakePi = {
  on(ev, h) {
    if (ev === "input") handlers.push(h);
  },
  events: { emit() {}, on() {} },
};
const setup = (await import("../extensions/phase-commands.mjs")).default;
setup(fakePi);

assert.equal(handlers.length, 1, "setup must register exactly one input handler");
const input = handlers[0];

const ctx = { hasUI: true, ui: { setEditorText: (t) => (lastEditorText = t), notify() {} } };

// ---------- command table: phase commands transform to /skill:<name>, then close with the first move ----------
const CASES = [
  ["/brainstorming", "/skill:brainstorming"],
  ["/brainstorm", "/skill:brainstorming"],
  ["/plan", "/skill:writing-plans"],
  ["/verify", "/skill:verification-before-completion"],
  ["/review", "/skill:requesting-code-review"],
  ["/finish", "/skill:finishing-a-development-branch"],
];
for (const [typed, target] of CASES) {
  const out = await input({ source: "interactive", text: typed }, ctx);
  assert.equal(out.action, "transform", `transform: ${typed}`);
  // pi appends the arguments after the loaded skill, so the trailer comes after the skill
  // token and ends the message — the last thing the model reads.
  const [head, ...tail] = out.text.split("\n\n");
  assert.equal(head, target, `head is the skill command: ${typed}`);
  const trailer = tail.join("\n\n");
  assert.match(trailer, /^Entered the .* workflow by \//, `trailer names the entered workflow: ${typed}`);
  assert.match(trailer, /First/, `trailer names the first move: ${typed}`);
  assert.doesNotMatch(trailer, /searchTools/, `trailer must not send the model fishing: ${typed}`);
}

// ---------- args preserved, and they stay in front of the trailer ----------
const argsOut = await input({ source: "interactive", text: "/brainstorm build a chat app" }, ctx);
assert.equal(argsOut.action, "transform");
assert.ok(
  argsOut.text.startsWith("/skill:brainstorming build a chat app\n\n"),
  "args stay attached to the skill command",
);
assert.ok(
  argsOut.text.includes("fast-route opt-out — only the human takes it"),
  "the brainstorming trailer forbids reading the request as the opt-out",
);

// ---------- /execute: handled, presents both execution options in the editor ----------
lastEditorText = "";
const execOut = await input({ source: "interactive", text: "/execute" }, ctx);
assert.equal(execOut.action, "handled");
assert.ok(
  lastEditorText.includes("/skill:subagent-driven-development"),
  "/execute editor text must mention subagent-driven-development",
);
assert.ok(lastEditorText.includes("/skill:executing-plans"), "/execute editor text must mention executing-plans");

// ---------- /execute without UI falls back to continue (never silently swallowed) ----------
assert.deepEqual(
  await input({ source: "interactive", text: "/execute" }, { hasUI: false }),
  { action: "continue" },
  "headless /execute must reach the model, not be silently eaten",
);

// ---------- non-command input passes through ----------
assert.deepEqual(await input({ source: "interactive", text: "hello" }, ctx), { action: "continue" });
assert.deepEqual(await input({ source: "interactive", text: "" }, ctx), { action: "continue" });

// ---------- extension-sourced input is skipped entirely ----------
assert.deepEqual(await input({ source: "extension", text: "/plan" }, ctx), { action: "continue" });

console.log("phase-commands.test.mjs: all assertions passed");
