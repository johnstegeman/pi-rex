/**
 * Phase-command input transforms for the superpowers workflow.
 * Plain JS (no TS) so it's directly runnable/testable by node.
 *
 * Rewrites phase-entry commands (`/brainstorming`, `/plan`, ...) to
 * `/skill:<name>` before pi's skill expansion, so the hidden phase skills load
 * on demand. `/execute` presents the SDD-vs-executing choice in the editor and
 * blocks (handled) so the user picks. Pure text rewriting — no state tracking,
 * no bead writes, no registerCommand.
 */

const PHASE_SKILL_MAP = {
  "/brainstorming": "/skill:brainstorming",
  "/brainstorm": "/skill:brainstorming",
  "/plan": "/skill:writing-plans",
  "/verify": "/skill:verification-before-completion",
  "/review": "/skill:requesting-code-review",
  "/finish": "/skill:finishing-a-development-branch",
};

// A phase command must mean the phase, however detailed the rest of the message is.
// pi appends the arguments after the loaded skill, so the user's own words end up as
// the last thing the model reads — and a detailed work order there gets read as "just
// do it". This trailer is appended after those words, so the message closes with the
// skill's first move.
const PHASE_FIRST_MOVE = {
  "/skill:brainstorming":
    "Entered the brainstorming workflow by /brainstorming. First, before reading any file or " +
    'running any command: call set_phase({ phase: "brainstorming" }), then one codemode ' +
    'script running await tools.beads_mol_pour({ proto: "superpowers-workflow", ' +
    'vars: { topic: "<topic>" } }). ' +
    "Nothing in the request above takes the fast-route opt-out — only the human takes it.",
  "/skill:writing-plans":
    "Entered the writing-plans workflow by /plan. First, before reading any file: call " +
    'set_phase({ phase: "brainstorming" }), then follow the skill above. Nothing in the ' +
    "request above cancels it.",
  "/skill:verification-before-completion":
    "Entered the verification workflow by /verify. First: claim the molecule's verify step " +
    'from a codemode script (await tools.beads_update({ id: "<verify-step-id>", claim: true })), ' +
    "then follow the skill above.",
  "/skill:requesting-code-review":
    'Entered the code-review workflow by /review. First: call set_phase({ phase: "development" }), ' +
    "then follow the skill above.",
  "/skill:finishing-a-development-branch":
    'Entered the finishing workflow by /finish. First: call set_phase({ phase: "development" }), ' +
    "then follow the skill above.",
};

const EXECUTE_CHOICE =
  "Implementation phase. Two execution options:\n\n" +
  "1. /skill:subagent-driven-development (recommended, same session)\n" +
  "2. /skill:executing-plans (parallel session, batched)\n\n" +
  "Type the /skill: command for your chosen approach.";

export default function setupPhaseCommands(pi) {
  pi.on("input", async (event, ctx) => {
    if (event.source === "extension") return { action: "continue" };

    const trimmed = (event.text ?? "").trim();
    const first = trimmed.split(/\s+/, 1)[0];

    if (PHASE_SKILL_MAP[first]) {
      const rest = trimmed.slice(first.length).trim();
      const skill = PHASE_SKILL_MAP[first];
      const head = rest ? `${skill} ${rest}` : skill;
      return { action: "transform", text: `${head}\n\n${PHASE_FIRST_MOVE[skill]}` };
    }

    if (first === "/execute") {
      // Headless / piped / programmatic runs have no UI: a silent "handled"
      // no-op would eat the command with no error and no guidance. Fall back to
      // "continue" so the phrase reaches the model instead of vanishing.
      if (!ctx?.hasUI) return { action: "continue" };
      ctx.ui.setEditorText(EXECUTE_CHOICE);
      ctx.ui.notify("Stage set to execute. Pick an execution approach.", "info");
      return { action: "handled" };
    }

    return { action: "continue" };
  });
}
