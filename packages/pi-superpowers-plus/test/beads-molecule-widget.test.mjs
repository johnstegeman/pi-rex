import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  applyErrorFrame,
  applyMoleculeFrame,
  canonicalizeWorkspacePath,
  createChangeCoalescer,
  displayWidth,
  hasLockedMolecule,
  isCleanNotFound,
  moleculeScore,
  moleculeWidgetLines,
  moleculeWidgetTitle,
  nextRefreshArgs,
  parseMoleculeCurrent,
  parseMoleculeCurrents,
  parseMoleculeRoots,
  phaseFor,
  pickWorkspaceMolecule,
  topicFor,
  waitingReviewStep,
  workspaceKey,
} from "../extensions/beads-molecule-widget.mjs";

// ---------- workspace key: shared golden fixture ----------
const WORKSPACE_FIXTURE = JSON.parse(
  readFileSync(new URL("../../../scripts/fixtures/workspace-key-vectors.json", import.meta.url), "utf8"),
);
for (const { path: p, key } of WORKSPACE_FIXTURE) {
  assert.equal(workspaceKey(p), key, `workspaceKey(${p}) matches the fixture`);
}
assert.equal(canonicalizeWorkspacePath("  /Users/me/repo/  "), "/Users/me/repo");
assert.equal(workspaceKey("  /Users/me/repo/  "), "35696fd2bb77");

// ---------- parseMoleculeRoots ----------
assert.deepEqual(
  parseMoleculeRoots(
    JSON.stringify([
      { id: "proj-m1", issue_type: "molecule", updated_at: "2026-01-01" },
      { id: "proj-1a2", issue_type: "task", updated_at: "x" },
      { issue_type: "molecule" },
    ]),
  ),
  [{ id: "proj-m1", updated_at: "2026-01-01" }],
);
assert.deepEqual(parseMoleculeRoots("not json"), []);
assert.deepEqual(parseMoleculeRoots("[]"), []);

// ---------- parseMoleculeCurrents / parseMoleculeCurrent ----------
const ONE_MOL = JSON.stringify([
  {
    molecule_id: "m1",
    molecule_title: "t",
    current_step: null,
    next_step: null,
    steps: [
      { issue: { id: "m1.1", title: "s", issue_type: "task", status: "open" }, status: "ready", is_current: false },
    ],
  },
]);
assert.equal(parseMoleculeCurrents("[]").length, 0);
assert.equal(parseMoleculeCurrents("not json").length, 0);
assert.equal(parseMoleculeCurrents(ONE_MOL).length, 1);
assert.equal(parseMoleculeCurrents(ONE_MOL)[0].molecule_id, "m1");
assert.equal(parseMoleculeCurrent(ONE_MOL).molecule_id, "m1");

// ---------- pickWorkspaceMolecule ----------
const frame = (id, current, done, total) => ({ molecule_id: id, current_step: current, doneCount: done, total });
assert.equal(
  pickWorkspaceMolecule([{ frame: frame("m1", { id: "m1.1" }, 0, 3), updatedAt: "2026-01-01" }]).molecule_id,
  "m1",
);
assert.equal(
  pickWorkspaceMolecule([
    { frame: frame("fin", null, 3, 3), updatedAt: "2026-02-01" },
    { frame: frame("act", { id: "a.1" }, 1, 3), updatedAt: "2026-01-01" },
  ]).molecule_id,
  "act",
  "active beats finished",
);
assert.equal(
  pickWorkspaceMolecule([
    { frame: frame("old", { id: "o.1" }, 0, 3), updatedAt: "2026-01-01" },
    { frame: frame("new", { id: "n.1" }, 0, 3), updatedAt: "2026-02-01" },
  ]).molecule_id,
  "new",
  "ties break to the newest updatedAt",
);
assert.equal(
  pickWorkspaceMolecule([
    { frame: frame("f1", null, 2, 2), updatedAt: "2026-01-01" },
    { frame: frame("f2", null, 2, 2), updatedAt: "2026-03-01" },
  ]).molecule_id,
  "f2",
  "finished-only workspace shows the newest finished",
);
assert.equal(pickWorkspaceMolecule([]), null);

// ---------- moleculeScore + preferId ----------
assert.equal(moleculeScore(frame("fin", null, 3, 3)), 0, "finished scores 0");
assert.equal(moleculeScore(frame("idle", null, 0, 3)), 1, "idle scores 1");
assert.equal(moleculeScore(frame("act", { id: "a.1" }, 1, 3)), 2, "active scores 2");
const idle = { frame: frame("lock", null, 0, 3), updatedAt: "2026-01-01" };
const active = { frame: frame("live", { id: "l.1" }, 1, 3), updatedAt: "2025-01-01" };
const newerIdle = { frame: frame("other", null, 0, 3), updatedAt: "2026-09-01" };
assert.equal(
  pickWorkspaceMolecule([idle, active], { preferId: "lock" }).molecule_id,
  "live",
  "a strictly better candidate wins",
);
assert.equal(
  pickWorkspaceMolecule([idle, newerIdle], { preferId: "lock" }).molecule_id,
  "lock",
  "an equal score never switches",
);
assert.equal(pickWorkspaceMolecule([idle, newerIdle], { preferId: "gone" }), null, "an absent preference returns null");
// Review Focus 4: two equal-scoring molecules, both active — no switch either.
const activeOld = { frame: frame("lock2", { id: "x.1" }, 1, 3), updatedAt: "2026-01-01" };
const activeNew = { frame: frame("live2", { id: "y.1" }, 1, 3), updatedAt: "2026-09-01" };
assert.equal(
  pickWorkspaceMolecule([activeOld, activeNew], { preferId: "lock2" }).molecule_id,
  "lock2",
  "an equal active score never switches",
);
// The floor holds against a LOWER-scoring candidate too: a finished molecule never
// displaces an idle lock (only a strictly greater score may).
const finished = { frame: frame("fin", null, 3, 3), updatedAt: "2026-09-01" };
assert.equal(
  pickWorkspaceMolecule([idle, finished], { preferId: "lock" }).molecule_id,
  "lock",
  "a below-floor candidate never displaces the lock",
);
// A blank preference is NO preference (a blank id is never a query target): the
// selector falls through to the normal score/tiebreak path.
assert.equal(
  pickWorkspaceMolecule([idle, newerIdle], { preferId: "" }).molecule_id,
  "other",
  "a blank preference is no preference",
);

// ---------- parser: malformed input never throws ----------
assert.deepEqual(parseMoleculeCurrent(""), null);
assert.deepEqual(parseMoleculeCurrent("not json"), null);
assert.deepEqual(parseMoleculeCurrent("[]"), null);

// ---------- parser: keeps full step data (title/status/is_current/created_at) ----------
const RAW = JSON.stringify([
  {
    molecule_id: "bd-mol-g0z",
    molecule_title: "superpowers-workflow",
    current_step: {
      id: "bd-mol-1vz",
      title: "Play back understanding",
      labels: ["step:playback"],
      status: "in_progress",
      issue_type: "task",
      started_at: "2026-09-02T15:34:18Z",
    },
    next_step: { id: "bd-mol-8y2", title: "Gate: human", issue_type: "gate" },
    steps: [
      {
        issue: {
          id: "bd-mol-meq",
          title: "Draw out intent: Superpowers widget changes",
          labels: ["step:conversation"],
          issue_type: "task",
          status: "closed",
        },
        status: "done",
        is_current: false,
      },
      {
        issue: {
          id: "bd-mol-1vz",
          title: "Play back understanding",
          labels: ["step:playback"],
          issue_type: "task",
          status: "in_progress",
        },
        status: "current",
        is_current: true,
      },
      {
        issue: {
          id: "bd-mol-8y2",
          title: "Gate: human",
          issue_type: "gate",
          status: "open",
          labels: ["step:gate-design-approved"],
        },
        status: "ready",
        is_current: false,
      },
      {
        issue: {
          id: "bd-mol-9ev",
          title: "Implement",
          labels: ["step:implement"],
          issue_type: "task",
          status: "open",
        },
        status: "pending",
        is_current: false,
      },
    ],
  },
]);
const parsed = parseMoleculeCurrent(RAW);
assert.equal(parsed.molecule_id, "bd-mol-g0z");
assert.equal(parsed.doneCount, 1);
assert.equal(parsed.total, 4);
assert.equal(parsed.steps[0].title, "Draw out intent: Superpowers widget changes");
assert.equal(parsed.steps[1].step_status, "current");
assert.equal(parsed.steps[1].is_current, true);
assert.equal(parsed.steps[0].created_at, "");
assert.deepEqual(parsed.steps[2].labels, ["step:gate-design-approved"]);

// ---------- topic + phase helpers ----------
assert.equal(topicFor(parsed), "Superpowers widget changes");
assert.equal(
  topicFor({ ...parsed, steps: parsed.steps.filter((s) => !s.labels.includes("step:conversation")) }),
  "superpowers-workflow",
);
assert.equal(topicFor(null), "");
assert.equal(phaseFor(parsed), "brainstorming"); // implement pending
assert.equal(
  phaseFor({
    ...parsed,
    steps: parsed.steps.map((s) => (s.title === "Implement" ? { ...s, step_status: "current" } : s)),
  }),
  "implementing",
);
assert.equal(
  phaseFor({
    ...parsed,
    steps: parsed.steps.map((s) => (s.title === "Implement" ? { ...s, step_status: "done" } : s)),
  }),
  "finishing",
);

// `implement` done is not the end of the cycle any more: `wrap-up` dispositions the parked
// findings after the final review, and the branch is still changing while it runs.
const withWrapUp = (status) => ({
  ...parsed,
  steps: [
    ...parsed.steps.map((s) => (s.title === "Implement" ? { ...s, step_status: "done" } : s)),
    { id: "s-wrap", title: "Wrap up: disposition all parked findings", step_status: status },
  ],
});
assert.equal(phaseFor(withWrapUp("current")), "implementing", "wrap-up outstanding -> still implementing");
assert.equal(phaseFor(withWrapUp("ready")), "implementing", "wrap-up ready -> still implementing");
// The instant after `implement` closes, before `wrap-up` is ready: the `!== "done"` guard covers it.
assert.equal(phaseFor(withWrapUp("pending")), "implementing", "wrap-up pending -> still implementing");
assert.equal(phaseFor(withWrapUp("done")), "finishing", "wrap-up done -> finishing");
assert.equal(
  phaseFor({
    ...parsed,
    steps: parsed.steps.map((s) => (s.title === "Implement" ? { ...s, step_status: "done" } : s)),
  }),
  "finishing",
  "no wrap-up step (pre-change molecule) -> finishing, as before",
);

// ---------- render: nothing to draw ----------
assert.deepEqual(moleculeWidgetLines(null, 80), []);
assert.deepEqual(moleculeWidgetLines(parsed, 0), []);

// ---------- formula v1 molecules (pre-label-rename): legacy rows still resolve ----------
// A v1 molecule (step ids explore/clarify/approaches/design) carries none of the v2
// `step:conversation`/`step:playback` labels. Without a legacy-key fallback its leading rows
// drop out, `design-approved` becomes the first surviving row, and its open gate makes the
// widget report "Waiting on you: User approves design" — marking the wrong step as current.
const v1Step = (key, title, over = {}) => ({
  id: `mol-v1.${key}`,
  title,
  labels: [`step:${key}`],
  status: "open",
  issue_type: "task",
  created_at: "",
  step_status: "pending",
  is_current: false,
  ...over,
});
const v1Gate = (label, over = {}) => ({
  id: `mol-v1.${label}`,
  title: "Gate: human",
  labels: [label],
  status: "open",
  issue_type: "gate",
  created_at: "",
  step_status: "pending",
  is_current: false,
  ...over,
});
// Just poured: `explore` is ready, nothing is claimed yet.
const v1 = {
  molecule_id: "mol-v1",
  molecule_title: "superpowers-workflow",
  current_step: null,
  next_step: null,
  doneCount: 0,
  total: 13,
  steps: [
    v1Step("explore", "Explore project context: Legacy topic", { step_status: "ready" }),
    v1Step("clarify", "Ask clarifying questions"),
    v1Step("approaches", "Propose approaches"),
    v1Step("design", "Present design sections"),
    v1Step("design-approved", "User approves design"),
    v1Gate("step:gate-design-approved", { step_status: "ready" }),
    v1Step("write-spec", "Write spec to docs/superpowers/specs/"),
    v1Step("spec-review", "Spec self-review"),
    v1Step("spec-approved", "User reviews written spec"),
    v1Gate("step:gate-spec-approved"),
    v1Step("implement", "Implement Legacy topic"),
    v1Step("wrap-up", "Wrap up: disposition all parked findings"),
    v1Step("verify", "Verify"),
  ],
};

assert.equal(topicFor(v1), "Legacy topic", "a v1 molecule's topic resolves from the explore step title");
const v1Lines = moleculeWidgetLines(v1, 200);
const exploreIdx = v1Lines.findIndex((l) => l.includes("Explore project context"));
const designApprovedIdx = v1Lines.findIndex((l) => l.includes("User approves design"));
assert.ok(exploreIdx !== -1, `v1 explore row renders: ${v1Lines.join(" | ")}`);
assert.ok(exploreIdx < designApprovedIdx, `v1 explore row leads, before design-approved: ${v1Lines.join(" | ")}`);
assert.ok(v1Lines[exploreIdx].includes("\u25d0"), `v1 live step leads with the active marker: ${v1Lines[exploreIdx]}`);
assert.equal(
  v1Lines.filter((l) => l.includes("Explore project context")).length,
  1,
  `a fresh v1 molecule renders its explore row exactly once: ${v1Lines.join(" | ")}`,
);
assert.ok(
  !v1Lines[designApprovedIdx].includes("\u25d0"),
  `v1 design-approved is not marked current: ${v1Lines[designApprovedIdx]}`,
);
assert.ok(
  !v1Lines.some((l) => l.includes("Waiting on you:")),
  `no false gate wait on a v1 molecule: ${v1Lines.join(" | ")}`,
);

// Mid-conversation: the live step is `clarify`, which the collapsed `conversation` row must follow.
const v1Mid = {
  ...v1,
  current_step: { id: "mol-v1.clarify", title: "Ask clarifying questions", status: "in_progress", issue_type: "task" },
  doneCount: 1,
  steps: v1.steps.map((s) =>
    s.id === "mol-v1.explore"
      ? { ...s, status: "closed", step_status: "done" }
      : s.id === "mol-v1.clarify"
        ? { ...s, status: "in_progress", step_status: "current", is_current: true }
        : s,
  ),
};
const v1MidLines = moleculeWidgetLines(v1Mid, 200);
const clarifyIdx = v1MidLines.findIndex((l) => l.includes("Ask clarifying questions"));
assert.ok(clarifyIdx !== -1, `v1 clarify row renders: ${v1MidLines.join(" | ")}`);
assert.ok(v1MidLines[clarifyIdx].includes("\u25d0"), `v1 live conversation step leads: ${v1MidLines[clarifyIdx]}`);
assert.ok(
  !v1MidLines.some((l) => l.includes("Explore project context")),
  "the folded v1 rows collapse to the live step",
);

// Review Focus 2: v1 mid-folded-phase — exactly one folded row, the live step leading it.
assert.equal(
  v1MidLines.filter((l) => /Explore project context|Ask clarifying questions|Propose approaches/.test(l)).length,
  1,
  `one folded row mid-phase: ${v1MidLines.join(" | ")}`,
);

// Review Focus 3: v1 with the whole folded phase closed — one row, the last of the three.
const v1Closed = {
  ...v1,
  steps: v1.steps.map((s) =>
    ["mol-v1.explore", "mol-v1.clarify", "mol-v1.approaches"].includes(s.id)
      ? { ...s, status: "closed", step_status: "done" }
      : s,
  ),
};
const v1ClosedLines = moleculeWidgetLines(v1Closed, 200);
assert.equal(
  v1ClosedLines.filter((l) => /Explore project context|Ask clarifying questions|Propose approaches/.test(l)).length,
  1,
  `one folded row when the phase is closed: ${v1ClosedLines.join(" | ")}`,
);
assert.ok(
  v1ClosedLines.some((l) => l.includes("Propose approaches")),
  `the folded row is the last v1 step when all are closed: ${v1ClosedLines.join(" | ")}`,
);

// A partial v1 molecule (step:clarify, no step:explore) still renders a non-empty folded
// row. It does NOT exercise the dedup below: with no labelled `explore`,
// `legacyStepFor("explore")` is undefined, so only the `conversation` key resolves.
const v1Partial = { ...v1, steps: v1.steps.filter((s) => s.id !== "mol-v1.explore") };
const v1PartialLines = moleculeWidgetLines(v1Partial, 200);
assert.equal(
  v1PartialLines.filter((l) => /Explore project context|Ask clarifying questions|Propose approaches/.test(l)).length,
  1,
  `a partial v1 molecule renders one folded row: ${v1PartialLines.join(" | ")}`,
);

// Review Focus 5 (dedup): a molecule carrying BOTH a labelled `explore` step and the folded
// v1 steps must render that phase once. `explore` resolves AND `conversation` resolves
// to the same step through its legacy fallback, so a `resolveRows` without the `seen`
// guard renders the row twice.
const v1Dedup = {
  ...v1,
  steps: [
    v1Step("explore", "Explore project context", { step_status: "in_progress", is_current: true }),
    v1Step("clarify", "Ask clarifying questions"),
    v1Step("approaches", "Propose approaches"),
    v1Step("design", "Present design sections"),
  ],
};
const v1DedupLines = moleculeWidgetLines(v1Dedup, 200);
assert.equal(
  v1DedupLines.filter((l) => l.includes("mol-v1.explore")).length,
  1,
  `a labelled explore step plus the folded steps renders once: ${v1DedupLines.join(" | ")}`,
);
assert.ok(
  !v1DedupLines.some((l) => /Ask clarifying questions|Propose approaches/.test(l)),
  `the folded steps collapse into the explore row: ${v1DedupLines.join(" | ")}`,
);

// ---------- full brainstorming fixture (v2-shaped: 6 pre-impl tasks + 2 gates + implement + verify) ----------
// Carries no `step:explore` — it was poured before formula v3 — which is what makes it Review Focus 1's fixture.
const bstate = {
  molecule_id: "bd-mol-g0z",
  molecule_title: "superpowers-workflow",
  current_step: { id: "bd-mol-1vz", title: "Play back understanding", status: "in_progress", issue_type: "task" },
  next_step: null,
  doneCount: 1,
  total: 10,
  steps: [
    {
      id: "s1",
      title: "Draw out intent: Superpowers widget changes",
      labels: ["step:conversation"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "s2",
      title: "Play back understanding",
      labels: ["step:playback"],
      status: "in_progress",
      issue_type: "task",
      created_at: "",
      step_status: "current",
      is_current: true,
    },
    {
      id: "s3",
      title: "User approves the full description",
      labels: ["step:design-approved"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "ready",
      is_current: false,
    },
    {
      id: "g1",
      title: "Gate: human",
      issue_type: "gate",
      labels: ["step:gate-design-approved"],
      status: "open",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "s4",
      title: "Write spec to docs/superpowers/specs/",
      labels: ["step:write-spec"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "s5",
      title: "Builder check",
      labels: ["step:spec-review"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "s6",
      title: "User reviews written spec",
      labels: ["step:spec-approved"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "g2",
      title: "Gate: human",
      labels: ["step:gate-spec-approved"],
      status: "open",
      issue_type: "gate",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "s7",
      title: "Implement Superpowers widget changes",
      labels: ["step:implement"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "s8",
      title: "Verify",
      labels: ["step:verify"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
  ],
};

// ---------- the pane's title: the sentence the body no longer draws ----------
// The pane's label is `Superpowers: <topic>`; the body carries no such row, so the phrase
// exists exactly once on screen and a finished molecule leaves the body empty.
// A real frame (parseMoleculeObject) carries the pour-time `step:<key>` labels, never a
// `step_key` field — that label is what `topicFor` resolves the conversation step by.
const CONVERSATION = (topic) => ({
  steps: [
    { id: "c1", labels: ["step:conversation"], title: `Draw out intent: ${topic}`, step_status: "in_progress" },
  ],
  current_step: { id: "c1", labels: ["step:conversation"], step_status: "in_progress" },
  doneCount: 0,
  total: 1,
});

assert.equal(moleculeWidgetTitle(CONVERSATION("Widget pane title")), "Superpowers: Widget pane title");
assert.equal(moleculeWidgetTitle(null), null);
assert.equal(moleculeWidgetTitle({ steps: [] }), null);

const headerLines = moleculeWidgetLines(bstate, 120);

// Review Focus 1: a v2 molecule (no step:explore) drops the explore row.
assert.ok(!headerLines.some((l) => l.includes("Explore project context")), "a v2 molecule renders no explore row");
// Dropping it must not disturb which step the widget marks current: exactly one row leads,
// it is the step bd reports as current (the row that led before the `explore` key existed),
// and the dropped explore row is not the marked one.
const v2Current = bstate.steps.find((s) => s.is_current);
const v2Marked = headerLines.filter((l) => l.includes("\u25d0"));
assert.equal(v2Marked.length, 1, `exactly one row leads in a v2 molecule: ${headerLines.join(" | ")}`);
assert.ok(v2Marked[0].includes(v2Current.title), `the marked row is still the step bd reports current: ${v2Marked[0]}`);
assert.ok(!v2Marked[0].includes("Explore project context"), "the dropped explore row is not the marked one");

// Review Focus 4: v3 — explore closed, conversation leading — two rows, explore first, and
// the conversation row's ◐ can only come from the lead logic: its own status is `open`
// (`markerFor` gives ○), `is_current` is false, and the gated `design-approved` step is demoted to
// pending so it cannot out-rank conversation as the deepest ready step. Placed here, not with the
// v1 cases, because its fixture spreads `bstate`.
const v3State = {
  ...bstate,
  current_step: {
    id: "s1",
    title: "Draw out intent: Superpowers widget changes",
    status: "in_progress",
    issue_type: "task",
  },
  steps: [
    {
      id: "s0",
      title: "Explore project context",
      labels: ["step:explore"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    ...bstate.steps.map((s) =>
      s.labels.includes("step:conversation")
        ? { ...s, status: "open", step_status: "ready", is_current: false }
        : s.labels.includes("step:playback")
          ? { ...s, status: "closed", step_status: "done", is_current: false }
          : s.labels.includes("step:design-approved")
            ? { ...s, status: "open", step_status: "pending", is_current: false }
            : s,
    ),
  ],
};
const v3Lines = moleculeWidgetLines(v3State, 200);
const v3ExploreIdx = v3Lines.findIndex((l) => l.includes("Explore project context"));
const v3ConvIdx = v3Lines.findIndex((l) => l.includes("Draw out intent"));
assert.ok(
  v3ExploreIdx !== -1 && v3ConvIdx === v3ExploreIdx + 1,
  `v3 explore row leads conversation, adjacent: ${v3Lines.join(" | ")}`,
);
assert.ok(v3Lines[v3ConvIdx].includes("\u25d0"), `v3 conversation row is current: ${v3Lines[v3ConvIdx]}`);
assert.ok(!headerLines.some((line) => line.includes("Superpowers:")), "the body carries no header row");
assert.ok(
  headerLines.some((line) => line.includes("Draw out intent: Superpowers widget changes")),
  `the topic lives in the title, the step rows keep their own titles: ${headerLines.join(" | ")}`,
);
assert.ok(!headerLines.some((line) => line.includes("Brainstorming")), "no phase label in the body");
assert.ok(!headerLines.some((line) => line.includes("1/10")), "no done/total fraction in the body");
assert.ok(!headerLines.some((line) => line.includes("superpowers-workflow")), "formula name not in the body");

// ---------- brainstorming: all 6 tasks incl. done, formula order, markers ----------
assert.ok(headerLines.length <= 15);
const labelAt = (label) => headerLines.findIndex((l) => l.includes(label));
const order = [
  "Draw out intent",
  "Play back understanding",
  "User approves the full description",
  "Write spec",
  "Builder check",
  "User reviews written spec",
].map(labelAt);
for (let i = 1; i < order.length; i++) {
  assert.ok(order[i - 1] !== -1 && order[i] > order[i - 1], `${i} out of order: ${order}`);
}
assert.ok(headerLines[order[0]].includes("✓"), "done conversation row: ✓");
assert.ok(headerLines[order[1]].includes("◐"), "current playback row: ◐");

// ---------- gate as current => waiting line, checklist still shown ----------
const gateCurrent = { ...bstate, current_step: { id: "gate-g", title: "Gate: human", issue_type: "gate" } };
const gLines = moleculeWidgetLines(gateCurrent, 120);
assert.ok(gLines.some((l) => l.includes("Waiting on you:") && l.includes("Gate: human")));
assert.ok(gLines.some((l) => l.includes("Play back understanding")));
const gWait = gLines.find((l) => l.includes("Waiting on you:"));
assert.ok(gWait && gWait.includes("gate-g"), `gate-current footer falls back to gate id (got '${gWait}')`);

// ---------- awaiting human: no current step, ready Human gate -> Waiting on you line ----------
const awaitState = {
  molecule_id: "bd-mol-a1",
  molecule_title: "superpowers-workflow",
  current_step: null,
  next_step: { id: "bd-mol-g2", title: "Gate: human", status: "open", issue_type: "gate" },
  doneCount: 6,
  total: 8,
  steps: [
    {
      id: "a1",
      title: "Draw out intent: widget fixes",
      labels: ["step:conversation"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "a2",
      title: "Write spec to docs/superpowers/specs/",
      labels: ["step:write-spec"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "a3",
      title: "Builder check",
      labels: ["step:spec-review"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "a4",
      title: "User reviews written spec",
      labels: ["step:spec-approved"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
    {
      id: "a5",
      title: "Gate: human",
      status: "open",
      issue_type: "gate",
      labels: ["step:gate-spec-approved"],
      created_at: "",
      step_status: "ready",
      is_current: false,
    },
    {
      id: "a6",
      title: "Implement widget fixes",
      labels: ["step:implement"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const aLines = moleculeWidgetLines(awaitState, 120);
const aWait = aLines.find((l) => l.includes("Waiting on you:"));
assert.ok(aWait && aWait.includes("User reviews written spec"), `footer shows gated step title (got '${aWait}')`);
assert.ok(aWait && !aWait.includes("Gate: human"), `footer does not expose raw gate title (got '${aWait}')`);
assert.ok(aWait && aWait.includes("a4"), `footer carries the gated step id (got '${aWait}')`);
const aIdx = aLines.findIndex((l) => l.includes("User reviews written spec"));
assert.ok(
  aIdx !== -1 && aIdx < aLines.findIndex((l) => l.includes("Waiting on you:")),
  "awaited step rendered as active row",
);
assert.ok(aLines[aIdx].includes("\u25d0"), `awaited row carries the active marker: ${aLines[aIdx]}`);

// ---------- awaiting human: ready gate but gated step already done => no active row ----------
const awaitNullState = {
  ...awaitState,
  steps: awaitState.steps.map((s) => (s.id === "a4" ? { ...s, status: "closed", step_status: "done" } : s)),
};
const anLines = moleculeWidgetLines(awaitNullState, 120);
assert.ok(
  !anLines.some((l) => l.includes("Waiting on you:")),
  `stale gate (gated step done) must NOT show a waiting line: ${anLines.join(" | ")}`,
);
assert.ok(
  !anLines.some((l) => l.includes("\u25d0")),
  `no mis-associated active row when no preceding open gated step: ${anLines.join(" | ")}`,
);

// ---------- Finding 6: footer shows the gated human-review step, not raw gate title ----------
{
  const approveState = {
    molecule_id: "pi-packages-mol-27qs",
    molecule_title: "superpowers-workflow",
    current_step: null,
    next_step: { id: "g.1", title: "Gate: human", status: "open", issue_type: "gate" },
    doneCount: 2,
    total: 5,
    steps: [
      {
        id: "t1",
        title: "Draw out intent: footer test",
        labels: ["step:conversation"],
        status: "closed",
        issue_type: "task",
        created_at: "",
        step_status: "done",
        is_current: false,
      },
      {
        id: "t2",
        title: "Play back understanding",
        labels: ["step:playback"],
        status: "closed",
        issue_type: "task",
        created_at: "",
        step_status: "done",
        is_current: false,
      },
      {
        id: "t5",
        title: "User approves the full description",
        labels: ["step:design-approved"],
        status: "open",
        issue_type: "task",
        created_at: "",
        step_status: "pending",
        is_current: false,
      },
      {
        id: "g.1",
        title: "Gate: human",
        status: "open",
        issue_type: "gate",
        labels: ["step:gate-design-approved"],
        created_at: "",
        step_status: "ready",
        is_current: false,
      },
      {
        id: "t6",
        title: "Write spec to docs/superpowers/specs/",
        labels: ["step:write-spec"],
        status: "open",
        issue_type: "task",
        created_at: "",
        step_status: "pending",
        is_current: false,
      },
    ],
  };
  const approveLines = moleculeWidgetLines(approveState, 200);
  const foot = approveLines.find((l) => l.includes("Waiting on you:"));
  assert.ok(foot, `awaiting footer present: ${approveLines.join(" | ")}`);
  assert.ok(foot.includes("User approves the full description"), `footer shows gated step title (got '${foot}')`);
  assert.ok(!foot.includes("Gate: human"), `footer does not expose raw gate title (got '${foot}')`);
  assert.ok(foot.includes("t5"), `footer carries the gated step id (got '${foot}')`);
}

// ---------- implementing mid-work + overflow: no waiting line, deepest ready kid leads, tail present ----------
const awaitOverflowState = {
  molecule_id: "bd-mol-o1",
  molecule_title: "superpowers-workflow",
  current_step: null,
  next_step: { id: "o.g", title: "Gate: human", status: "open", issue_type: "gate" },
  doneCount: 2,
  total: 30,
  steps: [
    {
      id: "o.i",
      title: "Implement overflow widget",
      labels: ["step:implement"],
      status: "open",
      issue_type: "task",
      created_at: "t0",
      step_status: "current",
      is_current: false,
    },
    ...Array.from({ length: 24 }, (_, i) => ({
      id: `o.i.${i + 1}`,
      title: `Task ${i + 1}: item ${i}`,
      status: "open",
      issue_type: "task",
      created_at: `t${String(i + 1).padStart(2, "0")}`,
      step_status: "ready",
      is_current: false,
    })),
    {
      id: "o.g",
      title: "Gate: human",
      status: "open",
      issue_type: "gate",
      created_at: "t25",
      step_status: "ready",
      is_current: false,
    },
    {
      id: "o.done",
      title: "Finish development branch",
      labels: ["step:finish"],
      status: "open",
      issue_type: "task",
      created_at: "t26",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const aoLines = moleculeWidgetLines(awaitOverflowState, 120);
assert.ok(aoLines.length <= 15, `overflow capped: ${aoLines.length}`);
assert.ok(
  !aoLines.some((l) => l.includes("Waiting on you:")),
  `in-progress implementing phase with open ready gate is NOT a wait: ${aoLines.join(" | ")}`,
);
const aoKidIdx = aoLines.findIndex((l) => l.includes("Task 24: item 23"));
assert.ok(aoKidIdx !== -1, `deepest kid still rendered: ${aoLines.join(" | ")}`);
assert.ok(aoLines[aoKidIdx].includes("\u25d0"), `deepest open kid still leads: ${aoLines[aoKidIdx]}`);
assert.ok(aoLines[aoLines.length - 1].includes(" more"), "overflow tail present");
assert.ok(
  aIdx !== -1 && aIdx < aLines.findIndex((l) => l.includes("Waiting on you:")),
  "awaited step rendered as active row",
);

// ---------- implementing: head row + plan gate first + task beads, current pinned ----------
const implState = {
  molecule_id: "mol-9",
  molecule_title: "superpowers-workflow",
  current_step: { id: "mol-9.i.2", title: "Task 2: build it", status: "in_progress", issue_type: "task" },
  next_step: null,
  doneCount: 10,
  total: 13,
  steps: [
    {
      id: "mol-9.i",
      title: "Implement Superpowers widget changes",
      labels: ["step:implement"],
      status: "in_progress",
      issue_type: "task",
      created_at: "t0",
      step_status: "current",
      is_current: false,
    },
    {
      id: "mol-9.i.1",
      title: "Plan reviewed / ready to execute",
      status: "open",
      issue_type: "task",
      created_at: "t1",
      step_status: "ready",
      is_current: false,
    },
    {
      id: "mol-9.i.2",
      title: "Task 2: build it",
      status: "in_progress",
      issue_type: "task",
      created_at: "t3",
      step_status: "current",
      is_current: true,
    },
    {
      id: "mol-9.i.3",
      title: "Task 1: setup",
      status: "closed",
      issue_type: "task",
      created_at: "t2",
      step_status: "done",
      is_current: false,
    },
    {
      id: "mol-9.u.1",
      title: "Finish development branch",
      labels: ["step:finish"],
      status: "open",
      issue_type: "task",
      created_at: "t9",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const iLines = moleculeWidgetLines(implState, 120);
assert.ok(!iLines.some((line) => line.includes("Superpowers:")), "the body carries no header row");
const iHead = iLines.findIndex((l) => l.includes("Implement Superpowers widget changes"));
const iGate = iLines.findIndex((l) => l.includes("Plan reviewed / ready to execute"));
const iTask2 = iLines.findIndex((l) => l.includes("Task 2: build it"));
const iTask1 = iLines.findIndex((l) => l.includes("Task 1: setup"));
assert.ok(iHead !== -1 && iGate !== -1 && iTask2 !== -1 && iTask1 !== -1);
assert.ok(iGate > iHead, "plan gate after implement head");
assert.ok(iLines[iTask2].includes("◐"), "current task marker ◐");
assert.ok(iLines[iTask1].includes("✓"), "closed task marker ✓");
assert.ok(!iLines.some((l) => l.includes("Finish development branch")), "finishing steps hidden during implementing");
// ---------- implementing = tree: impl head, then ├──/└── task rows ----------
const iC1 = iLines.findIndex((l) => l.includes("├──"));
const iC2 = iLines.findIndex((l) => l.includes("└──"));
assert.ok(iHead < iC1 && iC1 < iC2, `tree rows after impl head: ${iLines.join(" | ")}`);
assert.ok(iLines[iC1].includes("├──"), "first child connector ├──");
assert.ok(iLines[iC2].includes("└──"), "last child connector └──");
assert.ok(iLines[iTask2].includes("◐"), "current child keeps ◐ marker");
assert.ok(iLines[iTask1].includes("✓"), "closed child keeps ✓ marker");

// ---------- implementing, implement done + wrap-up outstanding: the wrap-up row leads ----------
// `wrap-up` is a SIBLING of the implement head, not one of its task beads, so it renders as a
// top-level row — and it is the only active (◐) row, because every task bead is already closed.
const wrapState = {
  ...implState,
  current_step: null,
  steps: [
    ...implState.steps.map((s) => ({ ...s, status: "closed", step_status: "done", is_current: false })),
    {
      id: "mol-9.w",
      title: "Wrap up: disposition all parked findings",
      labels: ["step:wrap-up"],
      status: "open",
      issue_type: "task",
      created_at: "t8",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const wLines = moleculeWidgetLines(wrapState, 120);
const wRow = wLines.findIndex((l) => l.includes("Wrap up: disposition all parked findings"));
assert.ok(wRow !== -1, `wrap-up row rendered: ${wLines.join(" | ")}`);
assert.ok(wLines[wRow].includes("◐"), `wrap-up row carries the ◐ marker: ${wLines[wRow]}`);
assert.ok(
  !wLines[wRow].includes("├──") && !wLines[wRow].includes("└──"),
  `wrap-up reads as a top-level row, not a task-bead child: ${wLines[wRow]}`,
);
const activeRows = wLines.filter((l) => l.includes("◐"));
assert.equal(activeRows.length, 1, `exactly one active row: ${wLines.join(" | ")}`);
assert.ok(activeRows[0].includes("Wrap up"), `the active row is the wrap-up step: ${activeRows[0]}`);

// Negative: no `wrap-up` step at all (a pre-change molecule) — nothing to render, even with
// `implement` done.
const noWrapState = {
  ...wrapState,
  steps: wrapState.steps.filter((s) => !s.title.startsWith("Wrap up")),
};
assert.ok(
  !moleculeWidgetLines(noWrapState, 120).some((l) => l.includes("Wrap up")),
  "no wrap-up step -> no wrap-up row",
);

// Negative: `wrap-up` exists but `implement` is not done yet — the row is premature.
const implNotDoneState = {
  ...implState,
  steps: [
    ...implState.steps,
    {
      id: "mol-9.w",
      title: "Wrap up: disposition all parked findings",
      labels: ["step:wrap-up"],
      status: "open",
      issue_type: "task",
      created_at: "t8",
      step_status: "pending",
      is_current: false,
    },
  ],
};
assert.ok(
  !moleculeWidgetLines(implNotDoneState, 120).some((l) => l.includes("Wrap up")),
  "implement not done -> no wrap-up row",
);

// ---------- finishing: verify/smoke/finish rows only ----------
const finState = {
  molecule_id: "mol-9",
  molecule_title: "superpowers-workflow",
  current_step: { id: "f1", title: "Verify", status: "in_progress", issue_type: "task" },
  next_step: null,
  doneCount: 11,
  total: 13,
  steps: [
    {
      id: "m1",
      title: "Draw out intent: Superpowers widget changes",
      labels: ["step:conversation"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "m2",
      title: "Implement Superpowers widget changes",
      labels: ["step:implement"],
      status: "closed",
      issue_type: "task",
      created_at: "",
      step_status: "done",
      is_current: false,
    },
    {
      id: "f1",
      title: "Verify",
      labels: ["step:verify"],
      status: "in_progress",
      issue_type: "task",
      created_at: "",
      step_status: "current",
      is_current: true,
    },
    {
      id: "f2",
      title: "Smoke test / manual QA sign-off",
      labels: ["step:smoke-test-approved"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "ready",
      is_current: false,
    },
    {
      id: "f3",
      title: "Finish development branch",
      labels: ["step:finish"],
      status: "open",
      issue_type: "task",
      created_at: "",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const fLines = moleculeWidgetLines(finState, 120);
assert.ok(!fLines.some((line) => line.includes("Superpowers:")), "the body carries no header row");
const vIdx = fLines.findIndex((l) => l.includes("Verify"));
const sIdx = fLines.findIndex((l) => l.includes("Smoke test / manual QA sign-off"));
const fIdx = fLines.findIndex((l) => l.includes("Finish development branch"));
assert.ok(vIdx !== -1 && sIdx !== -1 && fIdx !== -1);
assert.ok(vIdx < sIdx && sIdx < fIdx, "finish rows in formula order");
assert.ok(fLines[vIdx].includes("◐"), "verify current");
assert.ok(!fLines.some((l) => l.includes("Draw out intent")), "brainstorming hidden during finishing");

// ---------- fully complete: an empty body ----------
const doneState = {
  ...finState,
  current_step: null,
  steps: finState.steps.map((s) => ({ ...s, status: "closed", step_status: "done" })),
  doneCount: 5,
  total: 5,
};
// Nothing to draw: the pane's title already names the topic, and a finished molecule is
// exactly the state whose pane retires. The cap is irrelevant — no rows, no tail.
assert.deepEqual(moleculeWidgetLines(doneState, 60, null, { maxLines: 10 }), []);
assert.deepEqual(moleculeWidgetLines(doneState, 120), []);

// ---------- cap + open-preference: closed dropped before open, <= 15 lines ----------
const manyTasks = {
  ...implState,
  current_step: { id: "m.i.6", title: "Task 6: item 5", status: "in_progress", issue_type: "task" },
  steps: [
    {
      id: "m",
      title: "Implement Superpowers widget changes",
      labels: ["step:implement"],
      status: "in_progress",
      issue_type: "task",
      created_at: "t0",
      step_status: "current",
      is_current: false,
    },
    ...Array.from({ length: 20 }, (_, i) => ({
      id: `m.i.${i + 1}`,
      title: `Task ${i + 1}: item ${i}`,
      status: i % 2 === 0 ? "open" : "closed",
      issue_type: "task",
      created_at: `t${i + 1}`,
      step_status: i === 5 ? "current" : i % 2 === 0 ? "ready" : "done",
      is_current: i === 5,
    })),
    {
      id: "m.done",
      title: "Finish development branch",
      labels: ["step:finish"],
      status: "open",
      issue_type: "task",
      created_at: "t99",
      step_status: "pending",
      is_current: false,
    },
  ],
};
const manyLines = moleculeWidgetLines(manyTasks, 300);
assert.equal(manyLines.length, 15, `capped at 15 lines, got ${manyLines.length}`);
assert.ok(
  manyLines.some((l) => l.includes("Task 6: item 5")),
  "pinned current task survives overflow",
);
const closedCount = manyLines.filter((l) => l.includes("✓")).length;
const openCount = manyLines.filter((l) => l.includes("◐") || l.includes("○")).length;
assert.ok(openCount > closedCount, `open preferred over closed: open=${openCount} closed=${closedCount}`);
assert.ok(manyLines[manyLines.length - 1].includes(" more"), "overflow tail present");
for (const line of manyLines) assert.ok(displayWidth(line) <= 300);

// width truncation still enforced at narrow width
for (const line of moleculeWidgetLines(implState, 30)) assert.ok(displayWidth(line) <= 30);

// ---------- maxLines option: the pane fits its own height ----------
// `maxLines` caps EVERY rendered line (the `+N more…` tail included); the
// 15-line default is unchanged, so the pi TUI keeps drawing what it drew before.
{
  const implementing = (kids) => ({
    molecule_id: "m1",
    molecule_title: "superpowers-workflow",
    current_step: null,
    steps: [
      {
        id: "m1.1",
        title: "Implement the thing",
        labels: ["step:implement"],
        issue_type: "task",
        status: "open",
        step_status: "ready",
        is_current: false,
        created_at: "2026-01-01T00:00:00Z",
      },
      ...Array.from({ length: kids }, (_, i) => ({
        id: `m1.1.${i + 1}`,
        title: `Task ${i + 1}: thing`,
        labels: [],
        issue_type: "task",
        status: "open",
        step_status: "ready",
        is_current: i === kids - 1,
        created_at: new Date(Date.UTC(2026, 0, 2, 0, 0, i)).toISOString(),
      })),
    ],
  });

  // The pin, not the position: the current kid is the LAST one, which the open-first slice
  // would never reach - so this row surviving is what pinning is for.
  const capped = moleculeWidgetLines(implementing(10), 60, null, { maxLines: 10 });
  assert.equal(capped.length, 10, `10-line cap, got ${capped.length}`);
  assert.match(capped.at(-1), /\+2 more/, `tail counts what it hid: ${capped.at(-1)}`);
  assert.ok(
    capped.some((l) => l.includes("Task 10: thing")),
    "the pinned LAST task survives the 10-line cap",
  );

  // Default stays 15: 21 rows overflow into a full 15-line view.
  assert.equal(moleculeWidgetLines(implementing(20), 60, null).length, 15);
  assert.equal(moleculeWidgetLines(implementing(20), 60, null, { maxLines: 15 }).length, 15);
  // Ten rows is the whole budget now - the header's slot became a content row - so a view that
  // fits uses all ten and grows no tail.
  const exact = moleculeWidgetLines(implementing(9), 60, null, { maxLines: 10 });
  assert.equal(exact.length, 10, `a fitting view fills the 10-line pane: ${exact}`);
  assert.ok(!exact.some((l) => l.includes(" more")), "no tail when nothing was hidden");
  // Below the room the cap leaves, the pinned row and the tail still render: `maxLines: 2`
  // with one pinned row is two lines, which is the exception the option's doc states.
  const underCap = moleculeWidgetLines(implementing(3), 60, null, { maxLines: 2 });
  assert.equal(underCap.length, 2, `a 2-line cap renders the pinned row and the tail: ${underCap}`);
  assert.ok(
    underCap.some((l) => l.includes("Task 3: thing")),
    "the pinned row is never cut",
  );
  assert.match(underCap.at(-1), /\+3 more/, `and the tail still counts what it hid: ${underCap.at(-1)}`);

  // The `⏸ Waiting on you` row is pinned on the same rule: a cap too small to hold it still
  // shows it, with the tail counting what that cost.
  const awaitCapped = moleculeWidgetLines(awaitState, 120, null, { maxLines: 2 });
  assert.ok(
    awaitCapped.some((l) => l.includes("Waiting on you:")),
    `the pinned wait row survives a 2-line cap: ${awaitCapped}`,
  );
  assert.match(awaitCapped.at(-1), /\+3 more/, `and the tail still counts what it hid: ${awaitCapped.at(-1)}`);

  // A null-ish options object is the same as omitting it - the adapter passes whatever it has.
  assert.deepEqual(
    moleculeWidgetLines(implementing(3), 60, null, null),
    moleculeWidgetLines(implementing(3), 60, null),
  );
  assert.equal(moleculeWidgetLines(implementing(3), 60, null, undefined).length, 4);
}

// ---------- Finding 7: bead ids on step rows ----------
// stepRow rows (brainstorming formula steps) append the bead id after the title
{
  const idState = {
    molecule_id: "pi-packages-mol-abc123",
    molecule_title: "superpowers-workflow",
    current_step: {
      id: "pi-packages-mol-abc123.2",
      title: "Play back understanding",
      labels: ["step:playback"],
      status: "in_progress",
      issue_type: "task",
    },
    next_step: null,
    doneCount: 1,
    total: 3,
    steps: [
      {
        id: "pi-packages-mol-abc123.1",
        title: "Draw out intent: bead ids restore",
        labels: ["step:conversation"],
        status: "closed",
        issue_type: "task",
        created_at: "",
        step_status: "done",
        is_current: false,
      },
      {
        id: "pi-packages-mol-abc123.2",
        title: "Play back understanding",
        labels: ["step:playback"],
        status: "in_progress",
        issue_type: "task",
        created_at: "",
        step_status: "current",
        is_current: true,
      },
    ],
  };
  const idLines = moleculeWidgetLines(idState, 200);
  const exploreRow = idLines.find((l) => l.includes("Draw out intent"));
  assert.ok(
    exploreRow && exploreRow.includes("pi-packages-mol-abc123.1"),
    `done step row carries its bead id (got '${exploreRow}')`,
  );
  const clarifyRow = idLines.find((l) => l.includes("Play back understanding"));
  assert.ok(
    clarifyRow && clarifyRow.includes("pi-packages-mol-abc123.2"),
    `current step row carries its bead id (got '${clarifyRow}')`,
  );
  // step rows lead with the bead id right after the status marker (before the title)
  assert.ok(
    exploreRow && exploreRow.indexOf("pi-packages-mol-abc123.1") < exploreRow.indexOf("Draw out intent"),
    `step id precedes title: '${exploreRow}'`,
  );
  assert.ok(
    clarifyRow && clarifyRow.indexOf("pi-packages-mol-abc123.2") < clarifyRow.indexOf("Play back understanding"),
    `step id precedes title: '${clarifyRow}'`,
  );
}

// implementing-view kid-task rows carry the kid's full id (starts with <impl.id>.)
{
  const kidLines = moleculeWidgetLines(implState, 200);
  assert.ok(
    kidLines.some((l) => l.includes("mol-9.i.2") && l.includes("Task 2: build it")),
    `impl kid row carries its full bead id: ${kidLines.join(" | ")}`,
  );
  assert.ok(
    kidLines.some((l) => l.includes("mol-9.i.3") && l.includes("Task 1: setup")),
    `impl kid row carries its full bead id: ${kidLines.join(" | ")}`,
  );
  // the kid id sits right after the status marker, before the title (same line)
  const kid2Line = kidLines.find((l) => l.includes("mol-9.i.2") && l.includes("Task 2: build it"));
  assert.ok(
    kid2Line && kid2Line.indexOf("mol-9.i.2") < kid2Line.indexOf("Task 2: build it"),
    `kid id precedes title: '${kid2Line}'`,
  );
  const kid3Line = kidLines.find((l) => l.includes("mol-9.i.3") && l.includes("Task 1: setup"));
  assert.ok(
    kid3Line && kid3Line.indexOf("mol-9.i.3") < kid3Line.indexOf("Task 1: setup"),
    `kid id precedes title: '${kid3Line}'`,
  );
}

// regression: with SEQUENTIAL ids (created in plan order), kids render Task 1..N
{
  const planOrderState = {
    ...implState,
    // drop the plan gate so the fresh two-task fixture owns mol-9.i.1
    steps: implState.steps
      .filter((s) => s.id !== "mol-9.i.1")
      .map((s) => {
        if (s.id === "mol-9.i.3") return { ...s, id: "mol-9.i.1", title: "Task 1: setup", created_at: "t1" };
        if (s.id === "mol-9.i.2") return { ...s, id: "mol-9.i.2", title: "Task 2: build it", created_at: "t2" };
        return s;
      }),
  };
  const planLines = moleculeWidgetLines(planOrderState, 200);
  const t1Row = planLines.find((l) => l.includes("Task 1: setup"));
  const t2Row = planLines.find((l) => l.includes("Task 2: build it"));
  assert.ok(
    t1Row && t2Row && planLines.indexOf(t1Row) < planLines.indexOf(t2Row),
    `plan order renders Task 1 before Task 2: ${planLines.join(" | ")}`,
  );
  assert.ok(
    t1Row && t1Row.includes("mol-9.i.1") && t2Row && t2Row.includes("mol-9.i.2"),
    `sequential ids carry onto their own rows: ${planLines.join(" | ")}`,
  );
  assert.ok(
    t1Row && t1Row.indexOf("mol-9.i.1") < t1Row.indexOf("Task 1: setup"),
    `plan-order kid id precedes title: '${t1Row}'`,
  );
}

// awaiting footer line carries the ready gate's bead id
{
  const awaitLines2 = moleculeWidgetLines(awaitState, 200);
  const waitLine = awaitLines2.find((l) => l.includes("Waiting on you:"));
  assert.ok(waitLine, `awaiting footer present: ${awaitLines2.join(" | ")}`);
  assert.ok(waitLine.includes("a4"), `awaiting footer carries gated step id (got '${waitLine}')`);
}

// ---------- theme passthrough ----------
// No header row means no `accent` fragment; the step rows still take the caller's theme.
const THEME = { fg: (color, t) => (color === "text" ? t.toUpperCase() : t) };
const themed = moleculeWidgetLines(bstate, 120, THEME);
assert.ok(
  themed.some((line) => line.includes("PLAY BACK UNDERSTANDING")),
  `theme-colored step title (got '${themed.join(" | ")}')`,
);
const plain = moleculeWidgetLines(bstate, 120);
assert.ok(plain.some((line) => line.includes("Play back understanding")), "absent theme renders plain text");
assert.ok(!plain.some((line) => line.includes("PLAY BACK UNDERSTANDING")), "the plain render is unpainted");

// ---------- createChangeCoalescer: leading-edge fire, single trailing timer ----------
{
  let scheduled = null; // { cb, ms }
  const fakeTimers = {
    setTimeout: (cb, ms) => {
      scheduled = { cb, ms };
      return scheduled;
    },
    clearTimeout: (t) => {
      if (t === scheduled) scheduled = null;
    },
  };
  const fires = [];
  const c = createChangeCoalescer(() => fires.push(1), 10000, fakeTimers);

  c.trigger();
  assert.equal(fires.length, 1, "leading-edge trigger fires immediately");
  assert.ok(scheduled && scheduled.ms === 10000, "10s trailing timer started");

  c.trigger();
  c.trigger();
  assert.equal(fires.length, 1, "triggers during the window are coalesced, not fired");

  const timerCb = scheduled.cb;
  timerCb();
  assert.equal(fires.length, 2, "one trailing render after coalescing a burst");
  assert.ok(scheduled && scheduled.ms === 10000, "timer restarts after a dirty trailing fire");

  const timerCb2 = scheduled.cb;
  timerCb2();
  assert.equal(fires.length, 2, "no render when nothing changed during the window");
  assert.equal(scheduled, null, "timer cleared when idle");

  c.trigger();
  assert.equal(fires.length, 3, "trigger after idle is a fresh leading edge");
}

// ---------- coalescer: cancel() ----------
{
  let scheduled = null;
  const fakeTimers = {
    setTimeout: (cb, ms) => {
      scheduled = { cb, ms };
      return scheduled;
    },
    clearTimeout: (t) => {
      if (t === scheduled) scheduled = null;
    },
  };
  const fires = [];
  const c = createChangeCoalescer(() => fires.push(1), 10000, fakeTimers);
  c.trigger();
  c.trigger(); // dirty, timer open
  assert.ok(scheduled, "timer pending before cancel");
  c.cancel();
  assert.equal(scheduled, null, "cancel clears the pending timer");
  c.trigger();
  assert.equal(fires.length, 2, "trigger after cancel is a fresh leading edge");
}

// ---------- coalescer: a throwing onFire must not wedge the chain ----------
{
  let scheduled = null;
  const fakeTimers = {
    setTimeout: (cb, ms) => {
      scheduled = { cb, ms };
      return scheduled;
    },
    clearTimeout: (t) => {
      if (t === scheduled) scheduled = null;
    },
  };
  const warns = [];
  let calls = 0;
  const c = createChangeCoalescer(
    () => {
      calls += 1;
      if (calls === 1) throw new Error("boom");
    },
    10000,
    fakeTimers,
    (...a) => warns.push(a),
  );
  c.trigger();
  assert.equal(calls, 1, "first trigger called onFire");
  assert.equal(warns.length, 1, "throwing onFire is warned");
  assert.ok(scheduled, "timer chain survives the throw");
  c.trigger(); // dirty
  scheduled.cb(); // trailing fire
  assert.equal(calls, 2, "trailing fire still happens after a throw");
}

// ---------- stale-frame fix: args selection ----------
assert.deepEqual(nextRefreshArgs(null), ["mol", "current", "--json"]); // no lock yet -> no-id inference
assert.deepEqual(nextRefreshArgs("bd-mol-abc"), ["mol", "current", "bd-mol-abc", "--json"]); // locked -> by id

// ---------- stale-frame fix: pure refresh transition ----------
{
  const prev = parseMoleculeCurrent(RAW); // real-shaped 4-step molecule (bd-mol-g0z)
  // parsed non-null: adopt the new frame AND lock its molecule_id
  const adopted = applyMoleculeFrame(null, null, prev, false);
  assert.equal(adopted.activeMolecule, prev, "parsed frame adopted");
  assert.equal(adopted.lockedMoleculeId, "bd-mol-g0z", "parsed molecule id locked");

  // parsed non-null replaces an earlier frame and re-locks to the new id
  const future = { ...prev, molecule_id: "bd-mol-fut" };
  const switched = applyMoleculeFrame(prev, "bd-mol-g0z", future, true);
  assert.equal(switched.activeMolecule, future, "with-id refresh adopts the newer frame");
  assert.equal(switched.lockedMoleculeId, "bd-mol-fut", "lock follows the adopted frame");

  // null + queriedById (by-id query found nothing): real molecule gone -> clear widget + lock
  const cleared = applyMoleculeFrame(prev, "bd-mol-g0z", null, true);
  assert.deepEqual(cleared, { activeMolecule: null, lockedMoleculeId: null });

  // null + no-id fallback (no lock yet): inference found nothing, nothing better to show -> keep prior frame
  const kept = applyMoleculeFrame(prev, null, null, false);
  assert.equal(kept.activeMolecule, prev, "no-id null keeps the previous frame");
  assert.equal(kept.lockedMoleculeId, null);
}

// ---------- stale-frame regression (behavior): a by-id refresh must advance a frozen frame ----------
{
  // raw bd JSON captured while Implement was in_progress (the frozen/WIP frame)
  const WIP_RAW = JSON.stringify([
    {
      molecule_id: "bd-mol-g0z",
      molecule_title: "superpowers-workflow",
      current_step: { id: "bd-mol-i", title: "Implement stale-frame fix", status: "in_progress", issue_type: "task" },
      next_step: null,
      steps: [
        {
          issue: {
            id: "bd-mol-e",
            title: "Draw out intent: stale-frame fix",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "bd-mol-i",
            title: "Implement stale-frame fix",
            labels: ["step:implement"],
            issue_type: "task",
            status: "in_progress",
          },
          status: "current",
          is_current: true,
        },
        {
          issue: {
            id: "bd-mol-v",
            title: "Verify",
            labels: ["step:verify"],
            issue_type: "task",
            status: "open",
          },
          status: "ready",
          is_current: false,
        },
        {
          issue: {
            id: "bd-mol-f",
            title: "Finish development branch",
            labels: ["step:finish"],
            issue_type: "task",
            status: "open",
          },
          status: "pending",
          is_current: false,
        },
      ],
    },
  ]);
  // raw bd JSON post-implementation: Implement done + closed, Verify current
  const DONE_RAW = JSON.stringify([
    {
      molecule_id: "bd-mol-g0z",
      molecule_title: "superpowers-workflow",
      current_step: { id: "bd-mol-v", title: "Verify", status: "in_progress", issue_type: "task" },
      next_step: null,
      steps: [
        {
          issue: {
            id: "bd-mol-e",
            title: "Draw out intent: stale-frame fix",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "bd-mol-i",
            title: "Implement stale-frame fix",
            labels: ["step:implement"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "bd-mol-v",
            title: "Verify",
            labels: ["step:verify"],
            issue_type: "task",
            status: "in_progress",
          },
          status: "current",
          is_current: true,
        },
        {
          issue: {
            id: "bd-mol-f",
            title: "Finish development branch",
            labels: ["step:finish"],
            issue_type: "task",
            status: "open",
          },
          status: "pending",
          is_current: false,
        },
      ],
    },
  ]);

  // the widget captured the WIP frame earlier while implement was in_progress;
  // under the fix the id was locked at capture time.
  let active = parseMoleculeCurrent(WIP_RAW);
  let locked = active.molecule_id; // "bd-mol-g0z"
  assert.equal(phaseFor(active), "implementing", "precondition: widget frozen on the implementing frame");

  const calls = [];
  const fakeExec = async (_cmd, args) => {
    calls.push(args);
    // no-id inference drops out post-implementation (nothing in_progress+assigned) -> []
    if (!locked) return { code: 0, stdout: "[]", stderr: "" };
    // a by-id query always returns the full, current molecule
    return { code: 0, stdout: DONE_RAW, stderr: "" };
  };

  // replicate the fixed refreshMolecule decision flow exactly
  async function refresh() {
    const args = nextRefreshArgs(locked);
    const r = await fakeExec("bd", args);
    if (r.code !== 0) return;
    const parsed = parseMoleculeCurrent(r.stdout);
    const queriedById = args.length > 3;
    const nxt = applyMoleculeFrame(active, locked, parsed, queriedById);
    active = nxt.activeMolecule;
    locked = nxt.lockedMoleculeId;
  }

  await refresh();

  assert.deepEqual(
    calls.at(-1),
    ["mol", "current", "bd-mol-g0z", "--json"],
    "refresh re-queries by the locked id, never no-id inference after capture",
  );
  assert.equal(phaseFor(active), "finishing", "frozen implementing frame advanced to finishing");
  const rLines = moleculeWidgetLines(active, 120);
  assert.ok(
    !rLines.some((line) => line.includes("Superpowers:")),
    `the body carries no header row: ${rLines.join(" | ")}`,
  );
  assert.ok(
    rLines.some((l) => l.includes("Verify")),
    `Verify visible in finishing view: ${rLines.join(" | ")}`,
  );
  assert.ok(
    !rLines.some((l) => l.includes("Implement stale-frame fix")),
    `Implement-WIP row gone from finishing view: ${rLines.join(" | ")}`,
  );
}

// ---------- lock predicate: null / undefined / empty all mean "no lock" ----------
{
  const NO_ID = ["mol", "current", "--json"];
  assert.deepEqual(nextRefreshArgs(null), NO_ID);
  assert.deepEqual(nextRefreshArgs(undefined), NO_ID);
  assert.deepEqual(nextRefreshArgs(""), NO_ID, "empty-string lock falls back to no-id inference");
  assert.deepEqual(nextRefreshArgs("bd-mol-abc"), ["mol", "current", "bd-mol-abc", "--json"]);
  assert.equal(hasLockedMolecule(null), false);
  assert.equal(hasLockedMolecule(undefined), false);
  assert.equal(hasLockedMolecule(""), false, "empty string is not a usable lock");
  assert.equal(hasLockedMolecule("bd-mol-abc"), true);
}

// ---------- Finding 1a: a fully-done by-id frame releases the lock ----------
{
  const prev = parseMoleculeCurrent(RAW); // parsed RAW 4-step molecule (bd-mol-g0z)
  const done = {
    ...prev,
    current_step: null,
    next_step: null,
    steps: prev.steps.map((s) => ({ ...s, step_status: "done", status: "closed" })),
    doneCount: prev.total,
  };
  assert.equal(done.doneCount, done.total, "precondition: fixture is fully done");
  const released = applyMoleculeFrame(prev, "bd-mol-g0z", done, true);
  assert.equal(released.activeMolecule, done, "finished frame still shown (once)");
  assert.equal(released.lockedMoleculeId, null, "fully-done by-id frame releases the lock");
  assert.deepEqual(
    nextRefreshArgs(released.lockedMoleculeId),
    ["mol", "current", "--json"],
    "next refresh after a finished molecule is no-id inference",
  );

  // a by-id frame still in progress keeps locking (existing pin behavior preserved)
  const still = applyMoleculeFrame(prev, "bd-mol-g0z", prev, true);
  assert.equal(still.lockedMoleculeId, "bd-mol-g0z", "in-progress by-id frame stays locked");
  // a fully-done frame is never re-locked, even by a no-id refresh
  const never = applyMoleculeFrame(done, null, done, false);
  assert.equal(never.lockedMoleculeId, null, "finished frame never re-locks");
}

// ---------- Finding 1a (behavior): finish A -> pour B, lock moves to B ----------
{
  const A_DONE_RAW = JSON.stringify([
    {
      molecule_id: "bd-mol-A",
      molecule_title: "superpowers-workflow",
      current_step: null,
      next_step: null,
      steps: [
        {
          issue: {
            id: "A.1",
            title: "Draw out intent: A",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "A.2",
            title: "Implement A",
            labels: ["step:implement"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
      ],
    },
  ]);
  const B_RAW = JSON.stringify([
    {
      molecule_id: "bd-mol-B",
      molecule_title: "superpowers-workflow",
      current_step: { id: "B.2", title: "Implement B", status: "in_progress", issue_type: "task" },
      next_step: null,
      steps: [
        {
          issue: {
            id: "B.1",
            title: "Draw out intent: B",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "B.2",
            title: "Implement B",
            labels: ["step:implement"],
            issue_type: "task",
            status: "in_progress",
          },
          status: "current",
          is_current: true,
        },
      ],
    },
  ]);

  let locked = "bd-mol-A";
  let active = null;
  let bActive = false;
  const calls = [];
  const fakeExec = async (_c, args) => {
    calls.push(args);
    if (locked === "bd-mol-A") return { code: 0, stdout: A_DONE_RAW, stderr: "" };
    if (locked === "bd-mol-B") return { code: 0, stdout: B_RAW, stderr: "" };
    return bActive ? { code: 0, stdout: B_RAW, stderr: "" } : { code: 0, stdout: "[]", stderr: "" };
  };
  async function refresh() {
    const args = nextRefreshArgs(locked);
    const r = await fakeExec("bd", args);
    if (r.code !== 0) return;
    const parsed = parseMoleculeCurrent(r.stdout);
    const queriedById = hasLockedMolecule(locked);
    const nxt = applyMoleculeFrame(active, locked, parsed, queriedById);
    active = nxt.activeMolecule;
    locked = nxt.lockedMoleculeId;
  }

  await refresh(); // A finishes -> the lock must drop
  assert.equal(locked, null, "fully-done A releases the lock");
  assert.equal(active.molecule_id, "bd-mol-A", "finished frame still shown once");
  assert.deepEqual(calls.at(-1), ["mol", "current", "bd-mol-A", "--json"]);

  await refresh(); // idle -> no-id inference finds nothing, finished frame persists
  assert.equal(active.molecule_id, "bd-mol-A", "finished frame persists while nothing new is active");
  assert.deepEqual(calls.at(-1), ["mol", "current", "--json"], "after release, refresh is no-id");

  bActive = true;
  await refresh(); // B poured -> no-id inference re-locks B
  assert.equal(locked, "bd-mol-B", "fresh molecule B re-locks via no-id inference");
  assert.equal(active.molecule_id, "bd-mol-B", "widget switches to B");

  await refresh(); // B stays pinned by id while in progress
  assert.equal(locked, "bd-mol-B", "B stays locked while in progress");
  assert.deepEqual(calls.at(-1), ["mol", "current", "bd-mol-B", "--json"], "in-progress B is queried by id");
}

// ---------- Finding 1b: error-path not-found (in stdout OR stderr) clears lock + widget ----------
{
  const prev = parseMoleculeCurrent(RAW);
  // bd writes some errors ("not found", "no active molecule") to STDOUT, not stderr
  const clearedStdout = applyErrorFrame(prev, "bd-mol-g0z", {
    code: 1,
    stdout: "molecule bd-mol-g0z not found",
    stderr: "",
  });
  assert.deepEqual(clearedStdout, { activeMolecule: null, lockedMoleculeId: null }, "not-found in stdout clears both");

  const clearedNoActive = applyErrorFrame(prev, "bd-mol-g0z", {
    code: 1,
    stdout: "no active molecule",
    stderr: "",
  });
  assert.deepEqual(
    clearedNoActive,
    { activeMolecule: null, lockedMoleculeId: null },
    "no-active in stdout clears both",
  );

  const clearedStderr = applyErrorFrame(prev, "bd-mol-g0z", {
    code: 1,
    stdout: "",
    stderr: "no active molecule",
  });
  assert.deepEqual(clearedStderr, { activeMolecule: null, lockedMoleculeId: null }, "no-active in stderr clears both");

  // arbitrary/transient failure keeps the frame AND the lock
  const kept = applyErrorFrame(prev, "bd-mol-g0z", { code: 1, stdout: "connection refused", stderr: "" });
  assert.equal(kept.activeMolecule, prev, "transient failure keeps the frame");
  assert.equal(kept.lockedMoleculeId, "bd-mol-g0z", "transient failure keeps the lock");

  // null result (bd binary unreachable) keeps everything
  const keptNull = applyErrorFrame(prev, "bd-mol-g0z", null);
  assert.equal(keptNull.activeMolecule, prev);
  assert.equal(keptNull.lockedMoleculeId, "bd-mol-g0z");
}

// ---------- M10: transient errors (bd missing) must NOT clear the widget ----------
{
  const prev = parseMoleculeCurrent(RAW);
  const bdMissing = applyErrorFrame(prev, "bd-mol-g0z", {
    code: 127,
    stdout: "",
    stderr: "bd: command not found",
  });
  assert.equal(bdMissing.activeMolecule, prev, "bd: command not found keeps the frame");
  assert.equal(bdMissing.lockedMoleculeId, "bd-mol-g0z", "bd: command not found keeps the lock");

  // predicate: clean signals true, transient/generic "not found" false
  assert.equal(isCleanNotFound({ code: 127, stdout: "", stderr: "bd: command not found" }), false);
  assert.equal(isCleanNotFound({ code: 1, stdout: "molecule bd-mol-g0z not found", stderr: "" }), true);
  assert.equal(isCleanNotFound({ code: 1, stdout: "molecule not found", stderr: "" }), true);
  assert.equal(isCleanNotFound({ code: 1, stdout: "", stderr: "no active molecule" }), true);
  assert.equal(isCleanNotFound({ code: 1, stdout: "connection refused", stderr: "" }), false);
  // beads not initialized in this directory: nothing to show, not a failure
  assert.equal(
    isCleanNotFound({ code: 1, stdout: "Error: no beads database found", stderr: "" }),
    true,
    "no beads database found is clean",
  );
  assert.deepEqual(
    applyErrorFrame(prev, null, { code: 1, stdout: "Error: no beads database found", stderr: "" }),
    { activeMolecule: null, lockedMoleculeId: null },
    "no beads database found clears with no frame to keep",
  );
  assert.equal(isCleanNotFound(null), false);
  // captured real bd output: exit 1, single-line JSON error on stdout
  assert.equal(
    isCleanNotFound({
      code: 1,
      stdout: `{"error": "molecule 'bd-mol-g0z' not found", "status": "error"}`,
      stderr: "",
    }),
    true,
    "captured real-bd JSON not-found on stdout is clean",
  );
  // "molecule" in stdout must not pair with "not found" in stderr across the newline
  assert.equal(isCleanNotFound({ code: 1, stdout: "molecule x", stderr: "not found" }), false);
}

// ---------- lock-release guard: total counts only parsed steps ----------
{
  const RAW_WITH_MALFORMED = JSON.stringify([
    {
      molecule_id: "bd-mol-mal",
      molecule_title: "superpowers-workflow",
      current_step: null,
      next_step: null,
      steps: [
        {
          issue: {
            id: "mal.1",
            title: "Draw out intent: x",
            labels: ["step:conversation"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        {
          issue: {
            id: "mal.2",
            title: "Implement x",
            labels: ["step:implement"],
            issue_type: "task",
            status: "closed",
          },
          status: "done",
          is_current: false,
        },
        { status: "done", is_current: false }, // malformed raw step: no `issue`
      ],
    },
  ]);
  const malformed = parseMoleculeCurrent(RAW_WITH_MALFORMED);
  assert.equal(malformed.total, 2, "total counts only parsed steps");
  assert.equal(malformed.doneCount, 2, "both parsed steps are done");
  const released = applyMoleculeFrame(null, "bd-mol-mal", malformed, true);
  assert.equal(released.lockedMoleculeId, null, "fully-done molecule with a malformed raw step releases the lock");
}

// ---------- lock-release guard boundary: all-malformed steps => total 0, lock released ----------
{
  // CONTROLLER RULING: a molecule whose `steps` are ALL malformed parses to an
  // empty frame (total 0, doneCount 0); applyMoleculeFrame treats it as finished
  // and releases the lock. Boundary pinned deliberately — no parsed steps to
  // display, so the finished frame is shown once and the next refresh re-infers.
  const RAW_ALL_MALFORMED = JSON.stringify([
    {
      molecule_id: "bd-mol-nosteps",
      molecule_title: "superpowers-workflow",
      current_step: null,
      next_step: null,
      steps: [{ status: "done" }, { foo: "bar" }],
    },
  ]);
  const parsed = parseMoleculeCurrent(RAW_ALL_MALFORMED);
  assert.equal(parsed.total, 0, "all-malformed steps yield total 0");
  assert.equal(parsed.doneCount, 0, "all-malformed steps yield doneCount 0");
  const applied = applyMoleculeFrame(null, "bd-mol-nosteps", parsed, true);
  assert.equal(applied.activeMolecule, parsed, "the empty frame is still displayed once");
  assert.equal(applied.lockedMoleculeId, null, "all-malformed steps release the lock");
}

// ---------- Finding 2: current-row staleness fallback (close-as-you-go gap) ----------
// No step is_current and no awaitingStep: the DEEPEST open/ready (non-done, non-gate) step
// in the view's render set leads, instead of nothing being marked active.
{
  // brainstorm: s2 and s3 just closed, so s4 is the next open/ready step; s5..s8 still pending.
  const gapState = {
    ...bstate,
    current_step: null,
    next_step: null,
    steps: bstate.steps.map((s) =>
      s.id === "s2" || s.id === "s3"
        ? { ...s, status: "closed", step_status: "done", is_current: false }
        : {
            ...s,
            is_current: false,
            ...(s.id === "s4" ? { step_status: "ready", status: "open" } : {}),
          },
    ),
  };
  const gapLines = moleculeWidgetLines(gapState, 200);
  // no gate is open ahead of s4, so this is the fallback path, not the awaiting path.
  assert.ok(
    !gapLines.some((l) => l.includes("Waiting on you:")),
    `no awaiting line: the deepest open/ready step leads: ${gapLines.join(" | ")}`,
  );
  const writeIdx = gapLines.findIndex((l) => l.includes("Write spec"));
  assert.ok(writeIdx !== -1, `next ready row rendered: ${gapLines.join(" | ")}`);
  assert.ok(gapLines[writeIdx].includes("\u25d0"), `fallback step carries the active marker: ${gapLines[writeIdx]}`);
  const gapActive = gapLines.filter((l) => l.includes("\u25d0")).length;
  assert.equal(gapActive, 1, `exactly one active row, got ${gapActive}: ${gapLines.join(" | ")}`);
}

{
  // two open/ready steps (s4, s6); the deeper one (s6) wins, s4 is the shallower decoy.
  const deepState = {
    ...bstate,
    current_step: null,
    next_step: null,
    steps: bstate.steps.map((s) =>
      s.id === "s2" || s.id === "s3" || s.id === "s5"
        ? { ...s, status: "closed", step_status: "done", is_current: false }
        : {
            ...s,
            is_current: false,
            ...(s.id === "s4" || s.id === "s6" ? { step_status: "ready", status: "open" } : {}),
          },
    ),
  };
  const deepLines = moleculeWidgetLines(deepState, 200);
  // g1 is a real gate, but it gates the now-closed s3: no wait, so the fallback leads.
  assert.ok(
    !deepLines.some((l) => l.includes("Waiting on you:")),
    `no awaiting line: the deepest open/ready step leads: ${deepLines.join(" | ")}`,
  );
  const s4Idx = deepLines.findIndex((l) => l.includes("Write spec"));
  const s6Idx = deepLines.findIndex((l) => l.includes("User reviews written spec"));
  assert.ok(s4Idx !== -1 && s6Idx !== -1, `deep rows rendered: ${deepLines.join(" | ")}`);
  assert.ok(deepLines[s6Idx].includes("\u25d0"), `deepest open/ready step leads: ${deepLines[s6Idx]}`);
  assert.ok(!deepLines[s4Idx].includes("\u25d0"), `shallower ready step must not lead: ${deepLines[s4Idx]}`);
}

// a step marked is_current still wins over any open/ready fallback (no regression).
{
  const lines = moleculeWidgetLines(bstate, 200); // s2 is_current:true, s3 open+ready
  const playbackIdx = lines.findIndex((l) => l.includes("Play back understanding"));
  const approveIdx = lines.findIndex((l) => l.includes("User approves the full description"));
  assert.ok(playbackIdx !== -1 && approveIdx !== -1);
  assert.ok(lines[playbackIdx].includes("\u25d0"), `is_current row keeps the marker: ${lines[playbackIdx]}`);
  assert.ok(!lines[approveIdx].includes("\u25d0"), `fallback must not steal from is_current: ${lines[approveIdx]}`);
  const activeCount = lines.filter((l) => l.includes("\u25d0")).length;
  assert.equal(activeCount, 1, `only the is_current step is active: ${lines.join(" | ")}`);
}

// implementing: impl step open/ready + no kid in_progress => deepest open kid leads;
// the impl head itself must NOT be falsely pinned/active.
{
  const gapImplState = {
    ...implState,
    current_step: null,
    steps: implState.steps.map((s) => {
      if (s.id === "mol-9.i") return { ...s, status: "open", step_status: "ready", is_current: false };
      if (s.id === "mol-9.i.2") return { ...s, status: "closed", step_status: "done", is_current: false };
      return { ...s, is_current: false };
    }),
  };
  const gapImplLines = moleculeWidgetLines(gapImplState, 200);
  const giImpl = gapImplLines.findIndex((l) => l.includes("Implement Superpowers widget changes"));
  const giGate = gapImplLines.findIndex((l) => l.includes("Plan reviewed / ready to execute"));
  assert.ok(giImpl !== -1 && giGate !== -1, `impl rows rendered: ${gapImplLines.join(" | ")}`);
  assert.ok(
    !gapImplLines[giImpl].includes("\u25d0"),
    `impl head must not be falsely active (status open => ○): ${gapImplLines[giImpl]}`,
  );
  assert.ok(gapImplLines[giGate].includes("\u25d0"), `deepest open kid leads: ${gapImplLines[giGate]}`);
}

// ---------- Finding 2 regression (a): gate is the current step ----------
// When the gate itself carries is_current and NO other step is_current, the ⏸
// Waiting-on-you gate row is the ONLY active row. The stale-fallback must NOT
// fire (awaitingStep is null here and the gate is not in the brainstorming view
// set), so no view step may render ◐ alongside the pinned gate row.
{
  const gateCurrentState = {
    ...bstate,
    current_step: { id: "gG", title: "Gate: human", issue_type: "gate" },
    next_step: null,
    doneCount: 2,
    steps: bstate.steps.map((s) => ({
      ...s,
      is_current: false,
      ...(s.id === "s2" ? { status: "closed", step_status: "done" } : {}),
      ...(s.id === "g1" ? { is_current: true, step_status: "ready", status: "open" } : {}),
    })),
  };
  const gcLines = moleculeWidgetLines(gateCurrentState, 200);
  const gcWait = gcLines.find((l) => l.includes("Waiting on you:"));
  assert.ok(gcWait && gcWait.includes("Gate: human"), `gate-current waiting row rendered: ${gcLines.join(" | ")}`);
  assert.equal(
    gcLines.filter((l) => l.includes("\u25d0")).length,
    0,
    `no view step double-marked ◐ when the gate itself is current: ${gcLines.join(" | ")}`,
  );
}

// ---------- Finding 2 regression (b): impl head is the only current step ----------
// When the impl head carries is_current and no kid does, the head's ◐ must be the
// ONLY active row. The kids-lead fallback must NOT double-mark a kid (e.g. the
// open/ready "Plan reviewed / ready to execute" kid) alongside the head's ◐.
{
  const headCurrentState = {
    ...implState,
    current_step: {
      id: "mol-9.i",
      title: "Implement Superpowers widget changes",
      labels: ["step:implement"],
      status: "in_progress",
      issue_type: "task",
    },
    steps: implState.steps.map((s) => ({
      ...s,
      is_current: s.id === "mol-9.i",
      ...(s.id === "mol-9.i.2" ? { status: "open", step_status: "pending" } : {}),
    })),
  };
  const hcLines = moleculeWidgetLines(headCurrentState, 200);
  const hcHead = hcLines.findIndex((l) => l.includes("Implement Superpowers widget changes"));
  assert.ok(hcHead !== -1, `impl head row rendered: ${hcLines.join(" | ")}`);
  assert.ok(hcLines[hcHead].includes("\u25d0"), `impl head (is_current) stays the active row: ${hcLines[hcHead]}`);
  const hcActive = hcLines.filter((l) => l.includes("\u25d0")).length;
  assert.equal(hcActive, 1, `head's ◐ is the only active row, got ${hcActive}: ${hcLines.join(" | ")}`);
}

console.log("beads-molecule-widget: all assertions passed");

// ---------- waitingReviewStep: genuine waits only ----------
const reviewState = {
  steps: [
    {
      id: "r1",
      title: "Draw out intent: x",
      labels: ["step:conversation"],
      status: "closed",
      issue_type: "task",
      step_status: "done",
    },
    {
      id: "r2",
      title: "User approves the full description",
      labels: ["step:design-approved"],
      status: "open",
      issue_type: "task",
      step_status: "pending",
    },
    {
      id: "r3",
      title: "Gate: human",
      status: "open",
      issue_type: "gate",
      step_status: "ready",
      labels: ["step:gate-design-approved"],
    },
    {
      id: "r4",
      title: "Write spec to docs/superpowers/specs/",
      labels: ["step:write-spec"],
      status: "open",
      issue_type: "task",
      step_status: "pending",
    },
  ],
};
const reviewChain = [reviewState.steps[0], reviewState.steps[1], reviewState.steps[3]]; // view/plan order, gates excluded
assert.equal(
  waitingReviewStep(reviewState, reviewChain),
  reviewState.steps[1],
  "gated review step is the awaited step",
);

// in-progress task => not waiting
assert.equal(
  waitingReviewStep(
    {
      steps: reviewState.steps.map((s) =>
        s.id === "r1" ? { ...s, status: "in_progress", step_status: "current" } : s,
      ),
    },
    reviewChain,
  ),
  null,
  "in-progress step means not waiting",
);

// first open step is not a review step => not waiting
assert.equal(
  waitingReviewStep(reviewState, [reviewState.steps[0], reviewState.steps[3]]),
  null,
  "non-review first open step is no wait",
);

// stale gate: review step already done => not waiting
{
  // chainOrder is derived from the state under test (as the renderer's
  // chainForPhase will), so it must reflect the remapped r2 -> closed/done.
  const staleState = {
    steps: reviewState.steps.map((s) => (s.id === "r2" ? { ...s, status: "closed", step_status: "done" } : s)),
  };
  const staleChain = [staleState.steps[0], staleState.steps[1], staleState.steps[3]];
  assert.equal(waitingReviewStep(staleState, staleChain), null, "stale gate with done review step is no wait");
}

// gate closed => not waiting
assert.equal(
  waitingReviewStep(
    { steps: reviewState.steps.map((s) => (s.id === "r3" ? { ...s, status: "closed", step_status: "done" } : s)) },
    reviewChain,
  ),
  null,
  "closed gate is no wait",
);

// ---------- regression: task in_progress + open ready gate => NO waiting line ----------
{
  const midWorkState = {
    ...awaitState,
    steps: awaitState.steps.map((s) =>
      s.id === "a1" ? { ...s, status: "in_progress", step_status: "current", is_current: true } : s,
    ),
  };
  const midLines = moleculeWidgetLines(midWorkState, 120);
  assert.ok(
    !midLines.some((l) => l.includes("Waiting on you:")),
    `mid-work must not show the waiting line: ${midLines.join(" | ")}`,
  );
  assert.ok(
    midLines.some((l) => l.includes("\u25d0")),
    `in-progress step still leads: ${midLines.join(" | ")}`,
  );
}

// ---------- finishing: genuine wait on the smoke-test gate => waiting line ----------
{
  const smokeWaitState = {
    molecule_id: "bd-mol-sw",
    molecule_title: "superpowers-workflow",
    current_step: null,
    next_step: { id: "sw.g", title: "Gate: human", status: "open", issue_type: "gate" },
    doneCount: 4,
    total: 7,
    steps: [
      {
        id: "sw.1",
        title: "Implement widget fixes",
        labels: ["step:implement"],
        status: "closed",
        issue_type: "task",
        created_at: "",
        step_status: "done",
        is_current: false,
      },
      {
        id: "sw.2",
        title: "Verify",
        labels: ["step:verify"],
        status: "closed",
        issue_type: "task",
        created_at: "",
        step_status: "done",
        is_current: false,
      },
      {
        id: "sw.3",
        title: "Smoke test / manual QA sign-off",
        labels: ["step:smoke-test-approved"],
        status: "open",
        issue_type: "task",
        created_at: "",
        step_status: "pending",
        is_current: false,
      },
      {
        id: "sw.g",
        title: "Gate: human",
        status: "open",
        issue_type: "gate",
        created_at: "",
        step_status: "ready",
        is_current: false,
        labels: ["step:gate-smoke-test-approved"],
      },
      {
        id: "sw.4",
        title: "Finish development branch",
        labels: ["step:finish"],
        status: "open",
        issue_type: "task",
        created_at: "",
        step_status: "pending",
        is_current: false,
      },
    ],
  };
  const swLines = moleculeWidgetLines(smokeWaitState, 120);
  const swWait = swLines.find((l) => l.includes("Waiting on you:"));
  assert.ok(swWait, `smoke wait footer present: ${swLines.join(" | ")}`);
  assert.ok(swWait.includes("Smoke test / manual QA sign-off"), `footer names smoke step (got '${swWait}')`);
  assert.ok(!swWait.includes("Gate: human"), `footer does not expose raw gate title (got '${swWait}')`);
  assert.ok(swWait.includes("sw.3"), `footer carries smoke step id (got '${swWait}')`);
  const swIdx = swLines.findIndex((l) => l.includes("Smoke test / manual QA sign-off"));
  assert.ok(
    swIdx !== -1 && swLines[swIdx].includes("\u25d0"),
    `smoke row carries the active marker: ${swLines[swIdx]}`,
  );
}
