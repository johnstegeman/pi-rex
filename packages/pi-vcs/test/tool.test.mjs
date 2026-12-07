// The `vcs` codemode tool: the one surface a model calls for every checkout question.
//
// Three things are asserted here, and each one is a way this file could quietly stop being true:
//   - the schema. The verb enum is exactly `VCS_VERBS` and the tool is named `vcs` with codemode
//     exposure, because later tasks tell agents and humans to call these verbs *by name* — a
//     renamed verb or a dropped one is a prompt that fails at the model, not at compile time.
//   - the routing. Every verb reaches the module with the arguments the caller named, in the
//     directory it named: `where` is the checkout, `dir` is the workspace, `from`/`name` are the
//     create options. A test that only checked "something ran" would pass while `dir` and `where`
//     were swapped, which on `workspace.rm` deletes the wrong tree.
//   - the failure shape. A module error (a `VcsError`) and an unknown verb both come back as a
//     result carrying `{ error }`, never as a rejected promise: a thrown tool call reaches the
//     model as a crashed tool, and the message — the only actionable part — is lost.
//
// The host is faked at its own boundary: `pi.registerTool` captures the definition, `pi.exec`
// answers from the same table-driven `fakeExec` double the module tests use (so every command line
// is pinned), and no reals checkout is ever touched — the one real path here is an empty
// `os.tmpdir()` directory, which workspace.new's provisioning walks.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { test } from "node:test";
import { VCS_VERBS, registerVcsTool } from "../src/tool.ts";
import { fakeExec, lines } from "./helpers/fake-exec.mjs";
import { withNeutralCwd } from "./helpers/neutral-cwd.mjs";

const JJ_ROOT = "jj workspace root";
const GIT_TOPLEVEL = "git --no-optional-locks rev-parse --show-toplevel";
const GIT_WORKTREES = "git --no-optional-locks worktree list --porcelain";
// Which checkout is the main one: the common git dir, whose parent it is. Every verb that reads
// `status` (or tears a workspace down) spends this one read, so the fixtures carry it.
const GIT_COMMON_DIR = "git --no-optional-locks rev-parse --git-common-dir";
const GIT_STATUS = "git --no-optional-locks status --porcelain";
const GIT_BRANCH = "git --no-optional-locks symbolic-ref --short HEAD";
const GIT_HEAD = "git --no-optional-locks rev-parse HEAD";
const GIT_ADD = "git --no-optional-locks add -A";
const JJ_DIFF = "jj diff --from @- --to @ --name-only";

const JJ_ABSENT = { code: 1, stderr: "Error: no jj repo found" };

/** A plain git checkout at `/r` that is its own main checkout, clean unless `extra` says otherwise. */
function gitCheckout(extra = {}) {
  return {
    [JJ_ROOT]: JJ_ABSENT,
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    ...extra,
  };
}

/** A colocated jj checkout at `/r`, which is git's main worktree. */
function jjCheckout(extra = {}) {
  return {
    [JJ_ROOT]: { code: 0, stdout: "/r\n" },
    [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" },
    // Creating a workspace from a jj checkout asks git which checkout is the primary one — the
    // common dir's parent, `/r` here — so no second probe is spent on the store's workspace list.
    [GIT_COMMON_DIR]: { code: 0, stdout: ".git\n" },
    // Clean, so a create without `from` passes the dirty-source refusal instead of being stopped by
    // a command the table does not answer.
    [JJ_DIFF]: { code: 0, stdout: "" },
    ...extra,
  };
}

/**
 * A fake host: the registered tool, and every command the tool ran. `piVcs` is not used here —
 * `registerVcsTool` is the function under test, and one separate case below proves the default
 * export actually calls it.
 */
function host(table) {
  const { exec, calls } = fakeExec(table);
  const tools = [];
  registerVcsTool({ registerTool: (tool) => tools.push(tool), exec });
  assert.equal(tools.length, 1, "registerVcsTool must register exactly one tool");
  return { tool: tools[0], calls };
}

/** The parsed result of one `execute` — the shape a codemode caller reads. */
async function run(table, params) {
  const { tool, calls } = host(table);
  const result = await tool.execute("call-1", params);
  return {
    result,
    text: result.content[0].text,
    details: result.details,
    structured: result.structuredContent,
    calls,
  };
}

/** A real, empty directory in `os.tmpdir()`, removed when the test ends. */
function emptyDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-vcs-tool-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

// ---------------------------------------------------------------------------------------------
// The schema
// ---------------------------------------------------------------------------------------------

test("the tool is named vcs, is codemode, and its verb enum is exactly VCS_VERBS", () => {
  const { tool } = host({});
  assert.equal(tool.name, "vcs");
  assert.equal(tool.exposure, "codemode");
  assert.deepEqual(
    VCS_VERBS,
    [
      "detect",
      "status",
      "changed",
      "head",
      "mergeBase",
      "workspace.new",
      "workspace.rm",
      "commit",
      "land",
    ],
    "VCS_VERBS is the list every prompt and skill names, so it is pinned here rather than trusted",
  );
  assert.deepEqual(tool.parameters.properties.verb.enum, [...VCS_VERBS]);
  // Only the verb is required: every other argument belongs to some verbs and not others, and a
  // schema that required one of them would make the tool unusable for the rest. (`land`'s own
  // `outcome` is required by the verb, and refused there — see the routing tests below.)
  assert.deepEqual(tool.parameters.required, ["verb"]);
  assert.deepEqual(Object.keys(tool.parameters.properties).sort(), [
    "bookmark",
    "confirm",
    "dir",
    "from",
    "message",
    "name",
    "outcome",
    "ref",
    "verb",
    "where",
  ]);
  for (const [name, schema] of Object.entries(tool.parameters.properties)) {
    const expected = name === "confirm" ? "boolean" : "string";
    assert.equal(schema.type, expected, `${name} must be a ${expected} in the schema`);
  }
  // `land` is the one verb with a closed set of answers, and the set is the module's own.
  assert.deepEqual(tool.parameters.properties.outcome.enum, ["merge", "push", "keep", "discard"]);
  // Without this declaration pi hands a codemode script the *text* and discards the structured
  // half, so a script reading `structuredContent` would silently get `undefined` for every verb.
  // With it, every verb needs a key of its own — a script reads the key it already knows.
  assert.equal(tool.outputSchema.type, "object");
  assert.deepEqual(
    Object.keys(tool.outputSchema.properties).sort(),
    ["error", ...VCS_VERBS].sort(),
    "every verb, plus error, must have a key in the output schema",
  );
  assert.deepEqual(tool.outputSchema.properties.land, { type: "string" });
  assert.deepEqual(tool.outputSchema.properties.error, { type: "string" });
});

test("the package's default export registers the tool from tool.ts", async () => {
  const { default: piVcs } = await import("../src/index.ts");
  const tools = [];
  piVcs({ registerTool: (tool) => tools.push(tool), exec: async () => ({ code: 1 }) });
  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, "vcs");
  assert.deepEqual(tools[0].parameters.properties.verb.enum, [...VCS_VERBS]);
});

// ---------------------------------------------------------------------------------------------
// Routing: every verb reaches the module
// ---------------------------------------------------------------------------------------------

test("detect routes through the module with where as the directory", async () => {
  const { text, details, calls } = await run(
    { [JJ_ROOT]: { code: 1 }, [GIT_TOPLEVEL]: { code: 0, stdout: "/r\n" } },
    { verb: "detect", where: "/r" },
  );
  assert.match(text, /git checkout at \/r/);
  assert.deepEqual(details, { detect: { vcs: "git", root: "/r", colocated: false, notices: [] } });
  assert.deepEqual(lines(calls), [JJ_ROOT, GIT_TOPLEVEL]);
  assert.deepEqual(
    calls.map((call) => call.cwd),
    ["/r", "/r"],
    "the probes must run in the directory the caller named",
  );
});

test("status routes through the module and reports the checkout in the text", async () => {
  const { text, details } = await run(
    gitCheckout({
      [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/main\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
    }),
    { verb: "status", where: "/r" },
  );
  assert.match(text, /vcs/);
  assert.match(text, /vcs: git/);
  assert.equal(details.status.vcs, "git");
  assert.equal(details.status.root, "/r");
  assert.equal(details.status.dirty, false);
  // The model-facing label is `workspace`, never `worktree`: a jj workspace is not a git worktree,
  // and the prose rule for this package is "isolated workspace copy".
  assert.match(text, /^workspace: \/r$/m);
  assert.doesNotMatch(text, /worktree/i);
  // The name the work carries prints under the module's own word, `ref`: `branch` is a git word,
  // and the same field answers with a bookmark on a jj checkout — the label may not pick a side.
  assert.match(text, /^ref: main$/m);
});

test("changed routes through the module and lists the paths", async () => {
  const { text, details } = await run(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: " M a.ts\n?? b.md\n" } }), {
    verb: "changed",
    where: "/r",
  });
  assert.deepEqual(details, { changed: ["a.ts", "b.md"] });
  assert.match(text, /a\.ts/);
  assert.match(text, /b\.md/);
});

test("changed says so, in the text, when nothing is uncommitted", async () => {
  const { text, details } = await run(gitCheckout({ [GIT_STATUS]: { code: 0, stdout: "" } }), {
    verb: "changed",
    where: "/r",
  });
  assert.deepEqual(details, { changed: [] });
  assert.match(text, /nothing/);
});

test("head routes through the module", async () => {
  const id = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const { text, details } = await run(gitCheckout({ [GIT_HEAD]: { code: 0, stdout: `${id}\n` } }), {
    verb: "head",
    where: "/r",
  });
  assert.deepEqual(details, { head: { vcs: "git", id } });
  assert.ok(text.includes(id), `head's id must be in the text: ${text}`);
});

test("mergeBase routes through the module", async () => {
  const base = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
  const { text, details } = await run(
    gitCheckout({
      "git --no-optional-locks rev-parse --verify --quiet origin/main": { code: 0, stdout: "" },
      "git --no-optional-locks merge-base origin/main HEAD": { code: 0, stdout: `${base}\n` },
    }),
    { verb: "mergeBase", where: "/r" },
  );
  assert.deepEqual(details, { mergeBase: base });
  assert.ok(text.includes(base), `mergeBase's id must be in the text: ${text}`);
});

test("workspace.new routes where, dir, from and name to the create", async (t) => {
  const dir = emptyDir(t);
  const name = basename(dir);
  const { text, details } = await run(
    jjCheckout({ [`jj workspace add --colocate --name ${name} -r abc123 ${dir}`]: { code: 0 } }),
    { verb: "workspace.new", where: "/r", dir, from: "abc123" },
  );
  assert.equal(details["workspace.new"].path, dir);
  assert.equal(details["workspace.new"].name, name);
  assert.equal(details["workspace.new"].vcs, "jj");
  assert.ok(text.includes(dir), `the created workspace's path must be in the text: ${text}`);
});

test("workspace.new omits from and name when the caller sends something that is not a string", async (t) => {
  // A model can send any JSON. A non-string `from` handed to the module would reach jj as
  // "[object Object]" in the argv, so it is dropped rather than passed through — the create then
  // runs with its own defaults, which is what "absent" means everywhere else in this module.
  const dir = emptyDir(t);
  const name = basename(dir);
  const { details } = await run(
    jjCheckout({ [`jj workspace add --colocate --name ${name} -r @- ${dir}`]: { code: 0 } }),
    { verb: "workspace.new", where: "/r", dir, from: 42, name: {} },
  );
  assert.equal(details["workspace.new"].name, name);
});

test("workspace.rm routes dir to the teardown, and its refusal becomes an error result", async () => {
  // The checkout is at `/w`, so a teardown that received `where` instead of `dir` would be asking
  // about `/r` — and the message, which names the path it acted on, would say so.
  const { result, text, calls } = await run(
    { [JJ_ROOT]: JJ_ABSENT, [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" }, [GIT_STATUS]: { code: 0, stdout: "?? a.ts\n" } },
    { verb: "workspace.rm", dir: "/w" },
  );
  // A dirty workspace is refused by the module; what matters here is that the refusal names the
  // workspace the caller named, so `dir` reached the teardown and not `where`.
  assert.match(text, /uncommitted/);
  assert.match(text, /\/w/);
  assert.equal(result.details.error, text);
  assert.deepEqual(
    lines(calls).filter((line) => /worktree (remove|prune)|workspace forget/.test(line)),
    [],
    "a refused teardown must not touch the workspace",
  );
});

test("commit routes where, message and bookmark to the commit", async () => {
  const id = "cccccccccccccccccccccccccccccccccccccccc";
  const { text, details } = await run(
    jjCheckout({
      "jj commit -m ship it": { code: 0 },
      'jj log --no-graph -r @- -T commit_id ++ " " ++ change_id.short() ++ "\\n"': {
        code: 0,
        stdout: `${id} knpqrstuvw\n`,
      },
      "jj bookmark set pi-agent-abc -r @-": { code: 0 },
    }),
    { verb: "commit", where: "/r", message: "ship it", bookmark: "pi-agent-abc" },
  );
  assert.equal(details.commit.id, id);
  assert.ok(text.includes(id), `the commit's id must be in the text: ${text}`);
  assert.match(text, /pi-agent-abc/);
});

test("commit with a bookmark on git reports the branch it created", async () => {
  // The line is "the name that now exists", not "the name that was asked for": on git the name is a
  // branch, and a taken one gets a suffix. Reporting the request would name a ref that may not be
  // this commit's.
  const id = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
  const { text, details } = await run(
    gitCheckout({
      [GIT_ADD]: { code: 0 },
      "git --no-optional-locks commit --no-verify -m ship it": { code: 0 },
      "git --no-optional-locks branch pi-agent-abc": { code: 0 },
      [GIT_HEAD]: { code: 0, stdout: `${id}\n` },
    }),
    { verb: "commit", where: "/r", message: "ship it", bookmark: "pi-agent-abc" },
  );
  assert.equal(details.commit.id, id);
  assert.equal(details.commit.ref, "pi-agent-abc");
  assert.match(text, /named: pi-agent-abc/, `the created name must be in the text: ${text}`);
});

test("commit on git stages, records, and returns the new head", async () => {
  const id = "dddddddddddddddddddddddddddddddddddddddd";
  const { text, details, calls } = await run(
    gitCheckout({
      [GIT_ADD]: { code: 0 },
      "git --no-optional-locks commit --no-verify -m ship it": { code: 0 },
      [GIT_HEAD]: { code: 0, stdout: `${id}\n` },
    }),
    { verb: "commit", where: "/r", message: "ship it" },
  );
  assert.equal(details.commit.id, id);
  assert.ok(text.includes(id), `the commit's id must be in the text: ${text}`);
  assert.ok(lines(calls).includes(GIT_ADD));
});

test("a codemode script reads the same data as structuredContent", async () => {
  // pi's rule: a tool that declares `outputSchema` has its `structuredContent` handed to scripts
  // instead of its text. Both must carry the data, because the model reads one and a script reads
  // the other, and a script that received `undefined` would read a real answer as no answer.
  const { details, structured, text } = await run(
    gitCheckout({
      [GIT_WORKTREES]: { code: 0, stdout: "worktree /r\nHEAD 1111\nbranch refs/heads/main\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "main\n" },
    }),
    { verb: "status", where: "/r" },
  );
  assert.deepEqual(structured, details);
  assert.equal(structured.status.vcs, "git");
  assert.match(text, /vcs: git/);
});

test("a failed verb carries the failure to a script too", async () => {
  // The failure path is a return, not a throw, so it must set the structured half as well — the
  // rule "every return path" is exactly where a structured result goes missing.
  const { text, details, structured } = await run(gitCheckout(), { verb: "nope", where: "/r" });
  assert.deepEqual(structured, details);
  assert.equal(structured.error, text);
});

test("workspace.rm reports the workspace it removed", async () => {
  const { text, details } = await run(
    {
      [JJ_ROOT]: JJ_ABSENT,
      [GIT_TOPLEVEL]: { code: 0, stdout: "/w\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      // `/w` is a linked worktree of the repository whose main checkout is `/primary` — where the
      // removal and the prune both have to run.
      [GIT_COMMON_DIR]: { code: 0, stdout: "/primary/.git\n" },
      "git --no-optional-locks worktree remove --force /w": { code: 0 },
      "git --no-optional-locks worktree prune": { code: 0 },
    },
    { verb: "workspace.rm", dir: "/w" },
  );
  assert.deepEqual(details, { "workspace.rm": { removed: "/w" } });
  assert.ok(text.includes("/w"), `the removed workspace must be named in the text: ${text}`);
});

test("land routes where, outcome, ref and confirm to the verb", async () => {
  const { text, details, calls } = await run(
    gitCheckout({
      [GIT_WORKTREES]: { code: 0, stdout: "worktree /main\nHEAD 1111\nbranch refs/heads/main\n" },
      [GIT_STATUS]: { code: 0, stdout: "" },
      [GIT_BRANCH]: { code: 0, stdout: "feat-x\n" },
      // The no-op guard's three reads: both sides resolved to ids, and "not in HEAD's history yet" —
      // the state in which a fold is real work. The guard itself is `land.test.mjs`'s subject; here
      // the point is only that the tool routes the call and hands back the sentence.
      "git --no-optional-locks rev-parse --verify --quiet pi-agent-abc^{commit}": {
        code: 0,
        stdout: `${"d".repeat(40)}\n`,
      },
      "git --no-optional-locks rev-parse HEAD": { code: 0, stdout: `${"e".repeat(40)}\n` },
      [`git --no-optional-locks merge-base --is-ancestor ${"d".repeat(40)} HEAD`]: { code: 1, stdout: "" },
      "git --no-optional-locks merge --no-edit pi-agent-abc": { code: 0 },
    }),
    { verb: "land", where: "/r", outcome: "merge", ref: "pi-agent-abc", confirm: true },
  );
  assert.ok(lines(calls).includes("git --no-optional-locks merge --no-edit pi-agent-abc"));
  // A script reads the sentence under the verb's own key, exactly as it reads `{ status: … }`.
  assert.equal(typeof details.land, "string");
  assert.equal(details.land, text);
  assert.match(text, /pi-agent-abc/);
});

test("land refuses a mutating outcome without confirm, and runs nothing", async () => {
  // The gate is the module's, and it runs before any probe — so a model that sends `"true"` (a
  // string, which no human typed) is refused exactly like one that sends nothing.
  for (const confirm of [undefined, false, "true"]) {
    const { text, details, calls } = await run(gitCheckout(), {
      verb: "land",
      where: "/r",
      outcome: "push",
      confirm,
    });
    assert.match(details.error, /confirm/);
    assert.match(details.error, /push/, "the refusal must name the outcome it was asked for");
    assert.equal(text, details.error);
    assert.deepEqual(lines(calls), []);
  }
});

test("land without an outcome is refused before any command runs", async () => {
  const { text, calls } = await run(gitCheckout(), { verb: "land", where: "/r", confirm: true });
  assert.match(text, /land/);
  assert.match(text, /outcome/);
  assert.deepEqual(lines(calls), []);
});

// ---------------------------------------------------------------------------------------------
// Failures come back as results
// ---------------------------------------------------------------------------------------------

test("an unknown verb returns an error result instead of throwing", async () => {
  // A verb that will never exist, so this case keeps testing what it says it does even after `land`
  // is added in Task 14 (a missing `land` would fail for a different, passing reason).
  const { result, text, details, calls } = await run(gitCheckout(), { verb: "nope", where: "/r" });
  assert.notEqual(details.error, "");
  assert.equal(typeof details.error, "string");
  assert.equal(text, details.error);
  assert.match(text, /nope/);
  assert.deepEqual(lines(calls), [], "an unknown verb must not run a command");
});

test("a module error (a VcsError) becomes a result carrying its message", async () => {
  const { result, text, details } = await run(
    {
      [JJ_ROOT]: { code: 1, stderr: "Error: no jj repo found" },
      [GIT_TOPLEVEL]: { code: 128, stderr: "fatal: not a git repository" },
    },
    { verb: "detect", where: "/nowhere" },
  );
  assert.match(details.error, /not a git or jj checkout/);
  assert.equal(text, details.error);
  assert.equal(result.details.error, text, "the text and the structured error must agree");
});

test("a path a verb cannot work without is refused before any command runs", async () => {
  // `workspace.new`/`workspace.rm` resolve `dir` and `commit` reads `message`; each of those would
  // throw a TypeError out of the module if a model sent a number, and a TypeError is not a message
  // a model can act on.
  for (const params of [
    { verb: "workspace.new", where: "/r", dir: 42 },
    { verb: "workspace.rm", dir: {} },
    { verb: "commit", where: "/r", message: 42 },
  ]) {
    const { text, calls } = await run(gitCheckout(), params);
    assert.match(text, new RegExp(params.verb.replace(".", "\\.")), `the error must name the verb: ${text}`);
    assert.deepEqual(lines(calls), [], `no command may run for ${JSON.stringify(params)}`);
  }
});

test("a where that is not a usable string falls back to the current directory", async () => {
  // The current directory is lent by the helper rather than inherited: an absent `where` has to
  // mean "here", and it is detection — not the test — that asks the filesystem whether "here"
  // holds a `.jj`. Run this suite from a jj checkout, as in this repo's own workspace, and the
  // inherited directory answers that question with a checkout the fixture never described, so
  // the second probe of each call never runs and the four calls below become two. The helper
  // lends a fresh empty temp directory, so the assertion is about the fallback and not about
  // which checkout the machine happens to run the suite in.
  await withNeutralCwd(async () => {
    const cwds = [];
    const tools = [];
    const exec = async (cmd, argv, opts) => {
      const key = [cmd, ...argv].join(" ");
      cwds.push(opts?.cwd);
      if (key === JJ_ROOT) return { code: 1 };
      if (key === GIT_TOPLEVEL) return { code: 0, stdout: "/r\n" };
      throw new Error("unexpected command: " + key);
    };
    registerVcsTool({ registerTool: (tool) => tools.push(tool), exec });
    // A model can send any JSON for an optional string; neither a non-string nor "" is a usable
    // directory, and neither may reach exec as one.
    await tools[0].execute("call-1", { verb: "detect", where: 42 });
    await tools[0].execute("call-2", { verb: "detect", where: "" });
    assert.deepEqual(cwds, [process.cwd(), process.cwd(), process.cwd(), process.cwd()]);
  });
});
