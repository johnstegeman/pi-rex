// The widget pane is a separately-launched program, not a pi extension: the owner renders
// the widget's lines with the live theme and drops them in frame.json, this program paints
// them and reports the size it got back in geometry.json. So the cases below drive it the way
// the owner does - over the two files - and the spawned ones are real child processes, which
// is the only way to see fs.watch, a real exit code and a real SIGWINCH.
//
// Every spawned case runs with `--poll 50` and a hard timeout, so a pane that hangs fails
// loudly here instead of parking the suite.
import nodeAssert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { FRAME_VERSION, readGeometry, writeFrame } from "../pane/pane-protocol.mjs";
import { resolveRenderArgv } from "../pane/pane-runtime.mjs";
import { main } from "../pane/widget-pane.mjs";
import { countAssertions } from "./assertions.mjs";

const { assert, assertions } = countAssertions(nodeAssert);

const HERE = dirname(fileURLToPath(import.meta.url));
const PROGRAM = join(HERE, "..", "pane", "widget-pane.mjs");
const CLEAR = "\u001b[H\u001b[2J";
const SESSION_ENDED = "Superpowers: session ended";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Poll a predicate until it is truthy, or fail the case with the label that never landed. */
async function waitFor(predicate, label, ms = 4000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = predicate();
    if (value) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await sleep(10);
  }
}

/** A bound on a whole awaited step, so a pane that never exits fails instead of hanging. */
function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    sleep(ms).then(() => {
      throw new Error(`timed out after ${ms}ms: ${label}`);
    }),
  ]);
}

/** A fresh state directory, removed afterwards even when an assertion throws. */
async function withStateDir(run) {
  const dir = mkdtempSync(join(tmpdir(), "widget-pane-"));
  try {
    await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Spawn the program exactly as the owner will, and collect both pipes. */
function startPane(dir, args = []) {
  // resolveRenderArgv, not a bare process.execPath: under a bun-compiled pi the child would
  // start an agent instead of running the script, so this launches on the owner's own argv -
  // which is also what lets this file run on either runtime.
  const [execPath, ...head] = resolveRenderArgv(process.execPath, PROGRAM);
  const child = spawn(execPath, [...head, "--state", dir, "--poll", "50", ...args], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const seen = { out: "", err: "" };
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    seen.out += chunk;
  });
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk) => {
    seen.err += chunk;
  });
  const exited = once(child, "close").then(([code, signal]) => ({ code, signal }));
  return {
    child,
    out: () => seen.out,
    exit: () => withTimeout(exited, 4000, "pane exit").then((result) => ({ ...result, stderr: seen.err })),
    stop() {
      child.kill("SIGKILL");
    },
  };
}

/** A frame as the owner writes it: `{ version, seq, cols, pid, close, lines }`. */
function frame(dir, seq, cols, lines, extra = {}) {
  writeFrame(dir, { version: FRAME_VERSION, seq, cols, pid: process.pid, close: false, lines, ...extra });
}

// ---------- spawned: no frame.json yet (Review Focus 3) ----------
// The pane is born before there is anything to show, so it must report its geometry and
// sit blank rather than crash on a state directory with no frame in it.
await withStateDir(async (dir) => {
  const pane = startPane(dir, ["--cols", "30", "--rows", "12"]);
  try {
    const geometry = await waitFor(() => readGeometry(dir), "geometry.json on start");
    assert.deepEqual(geometry, { seq: 1, cols: 30, rows: 12 });
    assert.equal(pane.out(), "", "nothing is painted before a frame arrives");
    assert.equal(pane.child.exitCode, null, "the pane stays alive with no frame");

    // ---------- spawned: a frame paints exactly its lines, after a clear ----------
    frame(dir, 2, 30, ["A", "B"]);
    const painted = await waitFor(() => (pane.out().includes("\nB") ? pane.out() : null), "first paint", 4000);
    assert.ok(painted.startsWith(CLEAR), `paint starts with clear-home: ${JSON.stringify(painted)}`);
    assert.ok(painted.includes("A\nB"), `lines in order: ${JSON.stringify(painted)}`);

    // ---------- spawned: pre-rendered ANSI passes through, wide lines clamp (Review Focus 5) ----------
    // The owner owns the theme, so the pane must not re-escape or strip: it writes the line's
    // bytes and cuts only by displayed width - 12 bytes of colour codes take no cells, and
    // 16 characters are two too many for a 10-column pane.
    frame(dir, 3, 10, ["\u001b[31mRED\u001b[0m", "0123456789ABCDEF"]);
    const clamped = await waitFor(
      () => (pane.out().includes("RED") && pane.out().includes("0123456789") ? pane.out() : null),
      "ANSI frame paint",
      4000,
    );
    assert.ok(clamped.includes("\u001b[31mRED\u001b[0m"), `ANSI byte-identical: ${JSON.stringify(clamped)}`);
    assert.ok(!clamped.includes("ABCDEF"), `over-wide line clamped: ${JSON.stringify(clamped)}`);

    // ---------- spawned: the pane's own width wins over a wider frame ----------
    // After the pane shrinks the owner's in-flight frame is still rendered for the old, wider
    // size; printing it would wrap the terminal, which is what the clamp is there to prevent.
    const before = pane.out();
    const expected = `${CLEAR}${"0123456789".repeat(3)}`;
    frame(dir, 4, 60, ["0123456789".repeat(4)]); // 40 cells into a pane that asked for 30
    await waitFor(() => (pane.out().slice(before.length) === expected ? true : null), "pane-width clamp paint", 4000);
    assert.equal(
      pane.out().slice(before.length),
      expected,
      `clamped to the pane's 30 columns: ${JSON.stringify(pane.out())}`,
    );

    // ---------- spawned: close: true ends the pane with exit 0 ----------
    frame(dir, 5, 10, [], { close: true });
    const ended = await pane.exit();
    assert.equal(ended.code, 0, `close exits 0, stderr: ${ended.stderr}`);
  } finally {
    pane.stop();
  }
});

// ---------- spawned: a dead owner never leaves a stale widget on screen ----------
// The owner can be killed without a goodbye frame, so the pane polls its pid and ends itself,
// saying so in the pane so the last thing on screen is honest.
await withStateDir(async (dir) => {
  const owner = spawn(process.execPath, ["-e", "0"], { stdio: "ignore" });
  const ownerPid = owner.pid;
  await withTimeout(once(owner, "exit"), 4000, "owner death");

  const pane = startPane(dir, ["--cols", "20", "--rows", "5"]);
  try {
    await waitFor(() => readGeometry(dir), "geometry.json on start");
    writeFrame(dir, { version: FRAME_VERSION, seq: 2, cols: 20, pid: ownerPid, close: false, lines: ["still here"] });
    const ended = await pane.exit();
    assert.equal(ended.code, 0, `a dead owner exits 0, stderr: ${ended.stderr}`);
    assert.ok(pane.out().includes(SESSION_ENDED), `last line explains the exit: ${JSON.stringify(pane.out())}`);
  } finally {
    pane.stop();
  }
});

// ---------- in-process: the exact bytes, on a fake stdout ----------
// `main(argv, io)` takes its stdout and its size from io, so the byte stream can be pinned
// exactly - one clear-home per frame, no trailing newline, no repaint of the same frame when
// fs.watch reports the tmp-then-rename twice.
function fakeIo(columns, rows) {
  const io = {
    out: "",
    columns,
    rows,
    exited: null,
    stdout: {
      write(chunk) {
        io.out += chunk;
      },
    },
    exit(code) {
      io.exited = code;
    },
    setInterval,
    clearInterval,
  };
  return io;
}

await withStateDir(async (dir) => {
  // A frame that predates the pane is painted on start: the owner may win the race.
  frame(dir, 1, 40, ["early"]);
  const io = fakeIo(40, 12);
  const pane = main(["--state", dir, "--poll", "50"], io);
  try {
    await waitFor(() => io.out.includes("early"), "the pre-existing frame is painted");
    assert.equal(io.out, `${CLEAR}early`);

    io.out = "";
    frame(dir, 2, 40, ["A", "B"]);
    await waitFor(() => io.out.includes("\nB"), "second paint");
    assert.equal(io.out, `${CLEAR}A\nB`, "one clear-home and the lines, joined by a newline");

    // Width is displayed width, not characters: each CJK glyph is two cells, so four columns
    // hold two of them - and the colour codes around them are passed through untouched.
    io.out = "";
    frame(dir, 3, 4, ["\u001b[32m\u65e5\u672c\u8a9e\u30c6\u30ad\u30b9\u30c8\u001b[0m"]);
    await waitFor(() => io.out.includes("\u65e5"), "CJK paint");
    assert.equal(io.out, `${CLEAR}\u001b[32m\u65e5\u672c\u001b[0m`);

    // A frame from another version of the protocol cannot be painted honestly, so it is ignored
    // rather than guessed at.
    io.out = "";
    frame(dir, 4, 40, ["from the future"], { version: FRAME_VERSION + 1 });
    await sleep(200);
    assert.equal(io.out, "", "an unknown frame version is not painted");

    // A frame wider than the pane is clamped to the pane's width, not to its own cols: the two
    // agree in steady state, and the pane's real width is the one that decides whether a line
    // wraps.
    io.columns = 10;
    io.out = "";
    frame(dir, 4, 40, ["0123456789ABCDEF"]);
    await waitFor(() => (io.out === `${CLEAR}0123456789` ? true : null), "pane-width clamp paint");
    assert.equal(io.out, `${CLEAR}0123456789`);

    // ---------- in-process: a frame taller than the pane keeps its first rows ----------
    // The header is the row the widget cannot lose. A terminal given more lines than it has rows
    // scrolls to fit them, which pushes the header out of the pane - so the tail is dropped here.
    io.rows = 3;
    io.out = "";
    frame(dir, 6, 40, ["header", "row 1", "row 2", "row 3", "row 4"]);
    await waitFor(() => (io.out.includes("row 2") ? true : null), "rows-clamped paint");
    assert.equal(io.out, `${CLEAR}header\nrow 1\nrow 2`, "only the pane's first rows are painted");
    io.rows = 12;

    // ---------- in-process: SIGWINCH rewrites geometry (the owner learns the real size) ----------
    const before = readGeometry(dir).seq;
    io.columns = 44;
    io.rows = 9;
    process.kill(process.pid, "SIGWINCH");
    const resized = await waitFor(
      () => (readGeometry(dir).cols === 44 ? readGeometry(dir) : null),
      "geometry after SIGWINCH",
    );
    assert.equal(resized.rows, 9);
    assert.ok(resized.seq > before, "a rewrite is a new sequence number, not a silent overwrite");

    // ---------- in-process: close exits 0 ----------
    frame(dir, 5, 44, [], { close: true });
    await waitFor(() => io.exited !== null, "close exit");
    assert.equal(io.exited, 0);
    pane.stop();
    assert.equal(process.listenerCount("SIGWINCH"), 0, "an ended pane leaves no signal listener behind");
  } finally {
    pane.stop();
  }
});

// ---------- in-process: an unreadable frame file is skipped, not a crash ----------
// A pane-protocol read now rethrows a real error (EACCES, EISDIR, ENOTDIR) so the owner can warn
// about it. The pane has no one to warn: its only honest move is to paint nothing and stay up.
await withStateDir(async (dir) => {
  mkdirSync(join(dir, "frame.json"), { recursive: true });
  const io = fakeIo(40, 12);
  let pane;
  assert.doesNotThrow(() => {
    pane = main(["--state", dir, "--poll", "50"], io);
  }, "an unreadable frame does not throw out of the program");
  try {
    await waitFor(() => readGeometry(dir) !== null, "geometry.json on start");
    assert.equal(io.out, "", "nothing is painted from a frame it cannot read");
    assert.equal(io.exited, null, "and the pane stays up for the next frame");
  } finally {
    pane.stop();
  }
});

// ---------- in-process: a close frame needs no body ----------
// `close` is a peer of a paint, not a sub-case of one: a goodbye frame carries nothing to show,
// and gating the flag behind the lines it never has would leave the pane up for as long as the
// owner lives.
await withStateDir(async (dir) => {
  const io = fakeIo(30, 10);
  const pane = main(["--state", dir, "--poll", "50"], io);
  try {
    await waitFor(() => readGeometry(dir), "geometry.json on start");
    writeFrame(dir, { version: FRAME_VERSION, seq: 2, cols: 30, pid: process.pid, close: true });
    await waitFor(() => (io.exited !== null ? true : null), "close exit without a lines key");
    assert.equal(io.exited, 0);
    assert.equal(io.out, "", "a close frame paints nothing");
  } finally {
    pane.stop();
  }
});

// ---------- in-process: an unusable state directory ends the pane quietly ----------
// The directory can be gone, full, or not a directory at all. Reporting that as a Node stack trace
// would paint it inside the user's pane, which is worse than a widget that is simply not there.
await withStateDir(async (dir) => {
  const notADirectory = join(dir, "not-a-directory");
  writeFileSync(notADirectory, "");
  const io = fakeIo(40, 12);
  // This pane quits before its poll timer exists, and a stop() that releases a timer it never
  // made is an error to a clearInterval that does not tolerate null.
  const cleared = [];
  io.clearInterval = (timer) => cleared.push(timer);
  const pane = main(["--state", notADirectory, "--poll", "50"], io);
  try {
    assert.equal(io.exited, 0, "a pane with nowhere to write exits 0");
    assert.deepEqual(cleared, [], "the poll timer it never made is never cleared");
    assert.equal(
      io.out,
      `${SESSION_ENDED}: no state directory at ${notADirectory}\n`,
      "one honest line, not a stack trace",
    );
  } finally {
    pane.stop();
  }
});

console.log(`widget-pane: ${assertions()} assertions passed`);
