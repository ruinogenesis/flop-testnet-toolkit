// The terminal display: colours around the lines the toolkit prints, and a
// small status panel pinned at the bottom of the window, updated in place,
// for npm run auto, npm run allday and npm run faucet:claim. npm run balance,
// npm run scout and npm run wallet:check get the colours only.
//
// It only shows what a command already knows. It reads nothing, sends
// nothing, starts nothing and decides nothing: no network, no files, no child
// processes. The log files are written as before, without colour.
//
// It is on only when the output goes to a terminal. It is off, and the output
// is exactly what 0.4.12 printed, when the output goes to a pipe or a file,
// with --plain, with FLOP_TOOLKIT_PLAIN=1, with TERM=dumb and with
// NODE_ENV=test. NO_COLOR (any value) turns the colours off and keeps the
// panel. Plain ASCII and the usual escape codes only, so that the console of
// Windows PowerShell 5.1 shows it as well.
//
// How the panel stays out of the way. Every write to the terminal, of this
// command or of one whose output it passes on (FLOP's CLI under npm run auto),
// goes through one writer: it takes the panel away, writes, and puts the
// panel back once the output ends at the start of a line. The cursor waits at
// the top left of the panel, so the next line of output starts where the
// panel was, and a window that is resized and wraps its lines anew can't
// leave a piece of the panel behind. A command that starts another one in the
// same window (npm run allday) hands the window over first, and takes it back
// when that one has ended; what it prints in the meantime waits until then.
// So there is never more than one panel. As it takes the window back, and as
// it ends itself, it clears everything below the start of the line and shows
// the cursor first, in case the other one ended without doing so (killed
// outright, say). Before a question such as "Type yes to start:" the panel is
// taken away. On every way out (the end, an error, Ctrl+C, an uncaught
// exception) it is cleared and the cursor shown again.
//
// Text from outside that goes to the terminal while the display is on (what
// FLOP's CLI prints under npm run auto, and the faucet's answers) has its
// control characters shown as ?, so that it can neither move the panel nor
// look like it. The log files get that text as it came.
//
// It never stops a command: every function here catches its own errors, and
// the first one turns the display off for the rest of the process.

import { format } from "node:util";

export const PLAIN_ENV = "FLOP_TOOLKIT_PLAIN";
// What npm run allday tells a run or a claim it starts, for its panel: see alldayFacts.
export const ALLDAY_ENV = "TOOLKIT_ALLDAY_PANEL";
const MIN_COLUMNS = 40; // a narrower window gets no panel, only colours
const SPARE_ROWS = 4; // rows a window keeps for output above the panel, at least
const LABEL = 8; // the width of the labels at the left of the panel

const CSI = "\x1b[";
const HIDE = `${CSI}?25l`;
const SHOW = `${CSI}?25h`;
const CLEAR_LINE = `${CSI}K`; // the rest of the line
const CLEAR_DOWN = `${CSI}J`; // the rest of the window
const RESET = `\r${CLEAR_DOWN}${SHOW}`; // back to the start of the line, all below it cleared, the cursor shown
const up = (rows) => (rows > 0 ? `${CSI}${rows}A` : "");

// ---------- never in the way ----------

// Nothing a run decides, spends, waits for or sends depends on the display, so
// nothing in it may stop or hold up a run. Every function here that a command
// calls catches its own errors. The first error turns the display off for the
// rest of the process: the panel is cleared and the cursor shown where that
// can still be done, the writes and the console are given back, and the call
// returns as it would with the display off.
let broken = false; // an error has turned the display off
let live = false; // a display is on in this process (see startDisplay)
let painting = false; // a line in colour is on its way to the terminal (see colourConsole)
const switches = new Set(); // each turns off a display or the colours of this process
function breakDown() {
  if (broken) return;
  broken = true;
  live = false;
  for (const off of [...switches]) {
    try {
      off();
    } catch {}
  }
  switches.clear();
}
// `fn` with its errors caught: after one it returns fallback(...the same arguments).
function guard(fn, fallback) {
  const guarded = function (...args) {
    try {
      return fn.apply(this, args);
    } catch {
      breakDown();
      try {
        return fallback(...args);
      } catch {
        return undefined;
      }
    }
  };
  Object.defineProperty(guarded, "name", { value: fn.name });
  return guarded;
}
const quietly = (fn) => {
  try {
    fn();
  } catch {
    breakDown();
  }
};
const nothing = () => {};

// ---------- on or off ----------

// Whether the display is on, and the colours. `off` says why not, or is null.
export const displayMode = guard(function displayMode({ argv = process.argv, env = process.env, stream = process.stdout } = {}) {
  if (broken) return { on: false, colour: false, off: "the display failed earlier" };
  const plain = String(env[PLAIN_ENV] ?? "");
  let off = null;
  if (argv.includes("--plain")) off = "--plain";
  else if (plain !== "" && plain !== "0") off = `${PLAIN_ENV}=${plain.slice(0, 10)}`;
  else if (env.TERM === "dumb") off = "TERM=dumb";
  else if (env.NODE_ENV === "test") off = "NODE_ENV=test";
  else if (!stream?.isTTY) off = "the output is not a terminal";
  return { on: off === null, colour: off === null && env.NO_COLOR === undefined, off };
}, () => ({ on: false, colour: false, off: "the display failed" }));

// ---------- colours ----------

// Settled and paid: green. Stops, failures and anything locked: red. Waiting
// and warnings: yellow. Neutral facts: plain, or dim.
const SGR = { good: "92", bad: "91", wait: "93", dim: "90", bold: "1" };
const PAINTED = /\x1b\[(?:0|1|9[0-7])m/g; // what paint() puts around a text
export const paint = guard((text, tone, on = true) => (on && text && SGR[tone] ? `${CSI}${SGR[tone]}m${text}${CSI}0m` : text), (text) => text);

// Which colour a line gets, from its words: the lines stay as they were, the
// colour is put around them. The first rule that matches counts. A line's
// time stamp, "[14:02:11] ", is left out before this and shown dim.
const RULES = [
  // Paid and settled
  [/^SETTLED/, "good"],
  [/^Finished: /, "good"],
  [/^Session \d+ of up to \d+ is done/, "good"],
  [/^The claim was paid/, "good"],
  [/^Attempt \d+: claim paid/, "good"],
  [/^The faucet's payment has arrived/, "good"],
  [/^FLOPScan shows [\d,]+ G_n of verified compute/, "good"],
  [/^FLOPScan shows .* settled: /, "good"],
  [/^Wallet file and password match/, "good"],
  [/^ {2}\S.*: ready, proof signed/, "good"],
  // Stopped by Ctrl+C, and asked a question: yellow, ahead of the stops below
  [/^Stopped by (Ctrl\+C|you)/, "wait"],
  [/^Stopped\. No session is in progress/, "wait"],
  [/^A session is in progress, so this is not stopping/, "wait"],
  [/^Ctrl\+C/, "wait"],
  [/^Not started/, "wait"],
  [/^Start it from a terminal/, "wait"],
  [/^Could not copy /, "wait"],
  // Stops, failures and anything locked
  [/^Stopping/, "bad"],
  [/^Stopped: /, "bad"],
  [/did NOT settle/, "bad"],
  [/has not come back/, "bad"],
  [/^Fees so far: /, "bad"],
  [/is locked in it, not lost/, "bad"],
  [/the escrow stays locked/, "bad"],
  [/^The chain refused the open/, "bad"],
  [/^The session with .* failed/, "bad"],
  [/^The sessions of this run that failed/, "bad"],
  [/^FLOP upgraded the network/, "bad"],
  [/^Attempt \d+: .*(stopping|Stopping|Time is up after|reached the faucet's limit)/, "bad"],
  [/^(Could not|No \.env file|Set FLOP_KEYSTORE|Refused: |Another command of this toolkit is running|FLOP's CLI is not installed|This needs Node|The password in \.env|The file at FLOP_KEYSTORE)/, "bad"],
  [/^--[a-z-]+ (must|needs|is given|can't|takes)/, "bad"],
  [/ is not an option of npm run allday/, "bad"],
  // Waiting and warnings
  [/^SESSION STARTING/, "wait"],
  [/^Do not press Ctrl\+C/, "wait"],
  [/^Watching/, "wait"],
  [/^fee level .* \| goes at /, "wait"],
  [/Still (looking|watching|trying)/, "wait"],
  [/^That attempt sent nothing/, "wait"],
  [/^Two searches in a row/, "wait"],
  [/signed offer was taken a moment ago/, "wait"],
  [/capacity is fully booked/, "wait"],
  [/^The balance (can't cover|is spent)/, "wait"],
  [/^Run \d+ (says the balance|stopped on)/, "wait"],
  [/^Time is up and no moment/, "wait"],
  [/^FLOP's CLI (ended before|could not tell)/, "wait"],
  [/^Nothing of it is on the chain so far/, "wait"],
  [/^The channel is still open/, "wait"],
  [/^Nothing from this wallet on the chain yet/, "wait"],
  [/^(FLOP's node is not answering|FLOPScan is not showing the channel)/, "wait"],
  [/ failed \(.*\)\. Trying again in /, "wait"],
  [/^This PC or its connection paused/, "wait"],
  [/^Can't read the fee level/, "wait"],
  [/^For the rest of this run each session/, "wait"],
  [/is left out for the rest of this run/, "wait"],
  [/^(settings\.json|FLOPScan could not be read|FLOPScan's list of this wallet|This PC's record of claims|FLOPScan's \d+ newest|Replaced a lock)/, "wait"],
  [/^Attempt \d+: /, "wait"],
  [/Five attempts in a row sent no claim/, "wait"],
  [/^Goes when +never/, "wait"],
  [/NOT been that low/, "wait"],
  [/^Note +/, "wait"],
  [/^ {2}none$/, "wait"],
  [/^(No listed miner settled enough|No miner passed the live check|Careful: |If a result prints a channel ID)/, "wait"],
  [/^ {2}\S.*: (endpoint did not answer|its proof did not check out|no signed offer)/, "wait"],
  // Detail
  [/^ {2}(So far|The answer was): /, "dim"],
  [/^ {2}\d+ listed, /, "dim"],
  [/^ {2}\(/, "dim"],
  [/^ {2}\S.*: FLOP's (CLI|node) /, "dim"],
  [/^ {2}typical .*, lowest .*, highest /, "dim"],
  [/^ {2}Timed FLOP's CLI on /, "dim"],
  [/^(Looking for miners|Settle transaction: |Check it: |In effect: |Address: |FLOPScan: )/, "dim"],
];
export const toneOf = guard(function toneOf(line) {
  const text = String(line ?? "");
  for (const [rule, tone] of RULES) if (rule.test(text)) return tone;
  return null;
}, () => null);

// One line in its colour, its time stamp dim.
export const paintLine = guard(function paintLine(line, on = true) {
  if (!on || !line) return line;
  const stamp = /^\[[^\]\n]{1,24}\] /.exec(line)?.[0] ?? "";
  const rest = line.slice(stamp.length);
  return `${paint(stamp, "dim")}${paint(rest, toneOf(rest))}`;
}, (line) => line);
export const paintText = guard((text, on = true) => (on ? String(text).split("\n").map((line) => paintLine(line, on)).join("\n") : text), (text) => text);

// console.log in colour where standard output is a terminal, and
// console.error and console.warn where standard error is one: a stream sent
// to a file or a pipe gets no colour codes. Does nothing with the colours off.
// Returns a function that puts them back.
export const colourConsole = guard(function colourConsole(mode, target = console, { out = process.stdout, err = process.stderr } = {}) {
  if (!mode?.colour || broken) return nothing;
  const names = [...(out?.isTTY ? ["log"] : []), ...(err?.isTTY ? ["error", "warn"] : [])];
  if (!names.length) return nothing;
  const saved = Object.fromEntries(names.map((name) => [name, target[name]]));
  let given = false; // put back
  const restore = () => {
    given = true;
    switches.delete(restore);
    Object.assign(target, saved);
  };
  for (const [name, original] of Object.entries(saved)) {
    target[name] = (...args) => {
      if (broken || given) return original.apply(target, args);
      let text;
      try {
        text = paintText(args.length === 1 && typeof args[0] === "string" ? args[0] : format(...args));
      } catch {
        breakDown();
        return original.apply(target, args);
      }
      painting = true;
      try {
        return original.call(target, text);
      } finally {
        painting = false;
      }
    };
  }
  switches.add(restore);
  return restore;
}, () => nothing);
// The colours alone, for npm run balance, npm run scout and npm run wallet:check.
export const colourOutput = guard(() => colourConsole(displayMode()), () => nothing);

// ---------- text from outside ----------

// Control characters other than a line feed and a tab: they could move the
// cursor, clear the window, or draw something that looks like the panel.
const CONTROLS = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// A line with text from outside in it (the faucet's answers), as it goes to the
// terminal: with the display on, each control character but a line feed and a
// tab is shown as ?. With it off, the line as it is. Log files get it as it is.
export const screenText = guard((text) => (live && !broken ? String(text).replace(CONTROLS, "?") : text), (text) => text);
// The same for FLOP's CLI's output that npm run auto echoes to `stream`, a
// piece at a time: a function from each piece to what is written. It is the
// piece itself unless the display is on and `stream` is the terminal. A
// character cut between two pieces waits for the rest of it; once the display
// has turned itself off, what waited goes out with the next piece, as it came.
// A carriage return right before a line feed only ends the line, so there it
// goes through (up to 0.4.13 it showed as ?, at the end of each such line).
// Any other carriage return could take the cursor back over a line, and is
// shown as ?. One at the end of a piece waits to see what follows it.
const ECHO_CONTROLS = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]|\r(?!\n)/g;
const wholeUpTo = (bytes) => {
  for (let back = 1; back <= Math.min(3, bytes.length); back += 1) {
    const byte = bytes[bytes.length - back];
    if ((byte & 0xc0) === 0x80) continue; // inside a character
    const length = byte >= 0xf0 ? 4 : byte >= 0xe0 ? 3 : byte >= 0xc0 ? 2 : 1;
    return length > back ? bytes.length - back : bytes.length;
  }
  return bytes.length;
};
export const screenChunks = guard((stream) => {
  if (!live || broken || !stream?.isTTY) return (chunk) => chunk;
  const decoder = new TextDecoder();
  let waiting = null; // the start of a character cut off at the end of the last piece, or a carriage return there
  return (chunk) => {
    try {
      if (broken && !waiting) return chunk;
      if (typeof chunk === "string" && !waiting && !chunk.endsWith("\r")) return chunk.replace(ECHO_CONTROLS, "?");
      const bytes = waiting ? Buffer.concat([waiting, Buffer.from(chunk)]) : Buffer.from(chunk);
      waiting = null;
      if (broken) return bytes;
      let end = wholeUpTo(bytes);
      if (end === bytes.length && end > 0 && bytes[end - 1] === 0x0d) end -= 1;
      if (end < bytes.length) waiting = bytes.subarray(end);
      return decoder.decode(bytes.subarray(0, end)).replace(ECHO_CONTROLS, "?");
    } catch {
      breakDown();
      return chunk;
    }
  };
}, () => (chunk) => chunk);

// ---------- the panel ----------

// A line of the panel: a label and parts, each [text, tone].
const ascii = (text) => String(text ?? "").replace(/[^\x20-\x7e]+/g, "?");
export const row = guard((label, ...parts) => [[label.padEnd(LABEL), "dim"], ...parts.filter(Boolean).map((part) => (Array.isArray(part) ? [ascii(part[0]), part[1] ?? null] : [ascii(part), null]))], () => []);

// A panel line cut to `width` characters, in colour or not. Never wider than
// `width`, so that no line wraps.
export const fitLine = guard(function fitLine(line, width, colour = true) {
  const parts = typeof line === "string" ? [[ascii(line), null]] : line;
  const whole = parts.map(([text]) => text).join("");
  const room = whole.length > width ? Math.max(0, width - 3) : width;
  let used = 0;
  let out = "";
  for (const [text, tone] of parts) {
    if (used >= room) break;
    const piece = text.slice(0, room - used);
    used += piece.length;
    out += paint(piece, tone, colour);
  }
  return whole.length > width ? `${out}${"...".slice(0, width - used)}` : out;
}, () => "");

// A display that does nothing, for when one could not be made.
const inert = () => ({
  mode: { on: false, colour: false, off: "the display failed" },
  drawn: false,
  install() {
    return this;
  },
  setPanel: nothing,
  update: nothing,
  hold: nothing,
  release: nothing,
  handOver: nothing,
  takeBack: nothing,
  close: nothing,
});

// `out` and `err` are the streams (the real ones but in tests). `mode` from
// displayMode. `now` the clock. `later(fn, ms)` and `cancel` put off a redraw,
// `every(fn, ms)` and `stop` repeat one; tests pass their own.
export const createDisplay = guard(function createDisplay({
  out = process.stdout,
  err = process.stderr,
  mode = displayMode(),
  now = Date.now,
  later = (fn, ms) => {
    const timer = setTimeout(fn, ms);
    timer.unref?.();
    return timer;
  },
  cancel = (timer) => clearTimeout(timer),
  every = (fn, ms) => {
    const timer = setInterval(fn, ms);
    timer.unref?.();
    return timer;
  },
  stop = (timer) => clearInterval(timer),
} = {}) {
  const writers = new Map(); // stream -> its own write
  let render = null; // (now, columns) -> the panel's lines
  let drawn = false; // the panel is on the screen, and the cursor at its top left
  let shown = ""; // what was drawn last
  let hidden = false; // the cursor is hidden
  let lineStart = true; // the output so far ends at the start of a line
  let held = false; // taken away for a question
  let handed = false; // another command has the window
  let reflowed = false; // the window was resized since the last draw
  let closed = broken; // ended, or turned off; one made after an error never starts
  let pending = null;
  let ticker = null;
  const queue = [];

  const raw = (text) => (writers.get(out) ?? out.write).call(out, text);
  const size = () => {
    let columns = Number(out.columns) || 0;
    let rows = Number(out.rows) || 0;
    if (typeof out.getWindowSize === "function") {
      try {
        const [c, r] = out.getWindowSize();
        if (c > 0) columns = c;
        if (r > 0) rows = r;
      } catch {}
    }
    return { columns, rows };
  };
  const track = (chunk) => {
    if (typeof chunk === "string") {
      if (chunk.length) lineStart = chunk.endsWith("\n");
    } else if (chunk?.length) {
      lineStart = chunk[chunk.length - 1] === 10;
    }
  };
  const erase = () => {
    if (!drawn) return;
    raw(`\r${CLEAR_DOWN}`);
    drawn = false;
    shown = "";
  };
  const showCursor = () => {
    if (!hidden) return;
    raw(SHOW);
    hidden = false;
  };
  // The panel as it should be now, or none. An error in `render` turns the display off (see guard).
  const frame = () => {
    const { columns, rows } = size();
    if (!render || columns < MIN_COLUMNS) return [];
    const lines = (render(now(), columns) ?? []).filter(Boolean);
    if (rows < lines.length + SPARE_ROWS) return [];
    return lines.map((line) => fitLine(line, columns - 1, mode.colour));
  };
  const draw = guard(() => {
    pending = null;
    if (closed || held || handed || !lineStart) return;
    const lines = frame();
    if (!lines.length) return erase();
    const text = `\r${lines.join(`${CLEAR_LINE}\n`)}${CLEAR_LINE}${CLEAR_DOWN}${up(lines.length - 1)}\r`;
    if (drawn && text === shown) return;
    // After a resize the window may have wrapped the old panel anew: it goes first.
    raw(`${hidden ? "" : HIDE}${drawn && reflowed ? `\r${CLEAR_DOWN}` : ""}${text}`);
    reflowed = false;
    hidden = true;
    drawn = true;
    shown = text;
  }, nothing);
  const soon = () => {
    if (!pending && !closed) pending = later(draw, 25);
  };
  // A write of this command's: the panel goes, the text is written, the panel
  // comes back. The command's own write fails, if it does, as it would without
  // the display. Only a line the display put in colour is written once more,
  // without its colours, once the display has turned itself off.
  const through = (stream, own) =>
    function write(chunk, encoding, callback) {
      if (closed) return own.call(stream, chunk, encoding, callback);
      if (handed) {
        queue.push([stream, own, chunk, encoding, callback]);
        return true;
      }
      quietly(erase);
      let result;
      try {
        result = own.call(stream, chunk, encoding, callback);
      } catch (error) {
        if (!painting) throw error;
        breakDown();
        return own.call(stream, typeof chunk === "string" ? chunk.replace(PAINTED, "") : chunk, encoding, callback);
      }
      quietly(() => {
        track(chunk);
        soon();
      });
      return result;
    };
  // This command's writes kept while another one had the window, in order.
  const flush = () => {
    while (queue.length) {
      const [stream, own, chunk, encoding, callback] = queue.shift();
      track(chunk);
      own.call(stream, chunk, encoding, callback);
    }
  };
  const resized = guard(() => {
    shown = "";
    reflowed = true;
    soon();
  }, nothing);
  // Off for good: by close(), or after an error. The writes are given back, the
  // panel cleared and the cursor shown, where that still can be done, unless
  // another command has the window; then what this one kept is written now, as
  // it would have been with the display off.
  const off = () => {
    if (closed) return;
    closed = true;
    switches.delete(off);
    try {
      if (pending) cancel(pending);
    } catch {}
    try {
      if (ticker) stop(ticker);
    } catch {}
    pending = null;
    ticker = null;
    const ownOut = writers.get(out) ?? out.write;
    for (const [stream, own] of writers) {
      try {
        stream.write = own;
      } catch {}
    }
    writers.clear();
    try {
      out.off?.("resize", resized);
    } catch {}
    if (!handed && (drawn || hidden)) {
      try {
        ownOut.call(out, `${drawn ? `\r${CLEAR_DOWN}` : ""}${hidden ? SHOW : ""}`);
      } catch {}
    }
    drawn = false;
    hidden = false;
    handed = false;
    while (queue.length) {
      const [stream, own, chunk, encoding, callback] = queue.shift();
      try {
        own.call(stream, chunk, encoding, callback);
      } catch {}
    }
  };

  const display = {
    mode,
    get drawn() {
      return drawn;
    },
    // Takes over the writes of `out`, and of `err` where that is the terminal too.
    install: guard(function install() {
      if (closed) return display;
      switches.add(off);
      for (const stream of [out, err]) {
        if (!stream || writers.has(stream) || (stream !== out && !stream.isTTY)) continue;
        const own = stream.write;
        writers.set(stream, own);
        stream.write = through(stream, own);
      }
      out.on?.("resize", resized);
      ticker = every(() => display.update(), 1000);
      return display;
    }, () => display),
    // What the panel shows: `fn(now, columns)` returns its lines (see row).
    setPanel: guard(function setPanel(fn) {
      if (closed) return;
      render = fn;
      shown = "";
      soon();
    }, nothing),
    // Draws the panel again: soon, or with `at once`, now, as before a step that holds up this process.
    update: guard(function update({ atOnce = false } = {}) {
      if (closed) return;
      if (!atOnce) return soon();
      if (pending) cancel(pending);
      draw();
    }, nothing),
    // The panel goes away, for a question, until release().
    hold: guard(function hold() {
      if (closed) return;
      held = true;
      erase();
      showCursor();
    }, nothing),
    release: guard(function release() {
      if (closed) return;
      held = false;
      soon();
    }, nothing),
    // Another command is about to write to this window: the panel goes, and this
    // command's writes wait until takeBack().
    handOver: guard(function handOver() {
      if (closed) return;
      erase();
      showCursor();
      handed = true;
    }, nothing),
    // The other command has ended, perhaps without clearing its panel or
    // showing the cursor (killed outright, say): back to the start of the line,
    // everything below it cleared and the cursor shown, before anything else is
    // written. Then the writes kept meanwhile, and this command's panel.
    takeBack: guard(function takeBack() {
      if (closed || !handed) return;
      handed = false;
      lineStart = true;
      raw(RESET);
      drawn = false;
      hidden = false;
      flush();
      shown = "";
      soon();
    }, nothing),
    // The end, whatever it is. The panel is cleared, a half-written line ended
    // and the cursor shown, whatever this process last drew: a command it
    // started may have left a panel or a hidden cursor behind. Writes are this
    // process's own again.
    close: guard(function close() {
      if (closed) return;
      if (handed) {
        handed = false;
        lineStart = true;
        raw(RESET);
        hidden = false;
      }
      flush();
      raw(`${lineStart ? "" : "\n"}${RESET}`);
      drawn = false;
      hidden = false;
      lineStart = true;
      off();
    }, nothing),
  };
  return display;
}, inert);

// For a command: the display if it is on, with the colours and its exit
// cleared, or null when it is off. Then nothing at all is changed.
export const startDisplay = guard(function startDisplay({ argv = process.argv, env = process.env } = {}) {
  if (broken) return null;
  const mode = displayMode({ argv, env, stream: process.stdout });
  if (!mode.on) return null;
  colourConsole(mode);
  const display = createDisplay({ mode }).install();
  process.on("exit", () => display.close());
  // Before Node prints an uncaught error (this only watches; it changes nothing else).
  process.on("uncaughtExceptionMonitor", () => display.close());
  if (broken) return null;
  live = true;
  return display;
}, () => null);

// ---------- what the panels say ----------

export const levelText = guard((level) => `${level < 10 ? level.toFixed(1) : Math.round(level)}x`, () => "?");
const flop = (n) => `${Number(n).toFixed(2)} FLOP`;
// A length of time: 45 s, 3 min 05 s, 2 h 10 min.
export const span = guard(function span(ms) {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  if (s < 3600) return `${Math.floor(s / 60)} min ${String(s % 60).padStart(2, "0")} s`;
  const m = Math.floor(s / 60);
  return `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}, () => "?");
const hm = (ms) => new Date(ms).toLocaleTimeString("en-GB", { hour12: false }).slice(0, 5);
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// The facts npm run allday hands a run or a claim it starts, for that one's
// panel: which run it is, when the all-day command ends, the claims of the
// last 24 hours and when a slot is free, and what comes after. From the
// environment, so checked like anything else from outside: numbers and a
// short text, or null.
export const alldayFacts = guard(function alldayFacts(env = process.env) {
  let body;
  try {
    body = JSON.parse(String(env[ALLDAY_ENV] ?? ""));
  } catch {
    return null;
  }
  if (!body || typeof body !== "object") return null;
  const number = (v) => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null);
  const facts = { run: number(body.run), end: number(body.end), claims: number(body.claims), most: number(body.most), slot: number(body.slot), next: ascii(body.next).slice(0, 80) };
  return facts.end === null ? null : facts;
}, () => null);
// The same, read once as a run or a claim starts, and taken out of its
// environment at once: it goes no further, not to FLOP's CLI nor to any other
// process this one starts. It is internal to the display.
export const takeAlldayFacts = guard(function takeAlldayFacts(env = process.env) {
  const facts = alldayFacts(env);
  delete env[ALLDAY_ENV];
  return facts;
}, (env = process.env) => {
  try {
    delete env[ALLDAY_ENV];
  } catch {}
  return null;
});
const alldayRow = (all, now) =>
  all &&
  row(
    "ALL DAY",
    all.run ? `run ${all.run} | ` : "",
    // Ctrl+C reached npm run allday too: it starts nothing new once this has ended.
    all.stopping ? ["Ctrl+C pressed: nothing new starts after this | ", "wait"] : "",
    `${span(all.end - now)} left in all`,
    all.claims !== null ? ` | claims ${all.claims}${all.most ? ` of ${all.most}` : ""} in 24 h, ${all.slot === null || all.slot <= now ? "a slot is free" : `next slot ${hm(all.slot)}`}` : "",
    !all.stopping && all.next ? [` | then: ${all.next}`, "dim"] : "",
  );

// npm run auto. `f` holds what the run has shown so far (see watch in auto.mjs).
export const autoPanel = guard(function autoPanel(f, now) {
  const lines = [];
  const session = f.session;
  if (f.doing === "session" && session) {
    lines.push(
      row(
        "NOW",
        [`SESSION ${session.n}${session.most > 1 ? ` of up to ${session.most}` : ""}`, "wait"],
        ` with ${session.miner} (${session.slug}), ${flop(session.amount)} | running ${span(now - session.since)}, can take up to ${session.longest} min`,
      ),
    );
  } else if (f.doing === "open-watch") {
    lines.push(row("NOW", [`watching this wallet: the open can still land for about ${f.blocks} blocks (${f.minutes} min)`, "wait"]));
  } else if (f.doing === "channel-watch") {
    lines.push(row("NOW", [`watching ${f.channel ? `channel ${String(f.channel).slice(0, 12)}...` : "the channel"}: about ${f.blocks} blocks (${f.minutes} min) of the watch left`, "wait"]));
  } else if (f.doing === "watch") {
    lines.push(row("NOW", `watching the fee level | `, [plural(f.ready ?? 0, "miner") + " ready", f.ready ? "good" : "wait"], f.searching ? " | looking for miners" : ""));
  } else {
    const words = { node: "reading FLOP's node", history: "reading the last 3 hours of fee levels", search: "looking for miners", plan: "the plan", result: "the session has ended: reading its result" };
    lines.push(row("NOW", words[f.doing] ?? "starting"));
  }
  if (typeof f.level === "number") {
    const low = typeof f.target === "number" && f.target > 0 && f.level <= f.target;
    lines.push(
      row(
        "FEE",
        [`${levelText(f.level)}${f.doing === "watch" ? " now" : " last read"}`, f.target > 0 ? (low ? "good" : "wait") : null],
        f.trend ? `, ${f.trend}` : "",
        f.target > 0 ? ` | goes at ${levelText(f.target)} or lower` : "",
        Number.isFinite(f.lowest) ? ` | lowest seen ${levelText(f.lowest)}` : "",
      ),
    );
  }
  if (typeof f.balance === "number") lines.push(row("WALLET", `${flop(f.balance)}`, f.kept > 0 ? ` | ${flop(f.kept)} kept back at this fee level` : ""));
  const settled = f.settled ?? 0;
  const failed = f.failed ?? 0;
  lines.push(
    row(
      "RUN",
      [`settled ${settled}${settled ? ` (${flop(f.settledFlop ?? 0)})` : ""}`, settled ? "good" : null],
      " | ",
      [`failed ${failed}${failed ? ` (${flop(f.failCost ?? 0)} in fees)` : ""}`, failed ? "bad" : null],
      f.refused ? [` | refused opens ${f.refused}`, "bad"] : "",
      " | ",
      f.locked > 0 ? [`${flop(f.locked)} locked in a channel`, "bad"] : "nothing locked",
      typeof f.deadline === "number" ? ` | ${span(f.deadline - now)} left` : "",
    ),
  );
  const all = alldayRow(f.allday, now);
  if (all) lines.push(all);
  if (f.sessionRunning) lines.push(row("CTRL+C", ["do not press Ctrl+C: a session is in progress", "bad"]));
  else if (f.doing === "open-watch" || f.doing === "channel-watch") lines.push(row("CTRL+C", ["stops the run now; no session is in progress, nothing more is spent", "wait"]));
  else lines.push(row("CTRL+C", ["safe now: it stops the run, and nothing is spent until a session starts", "good"]));
  return lines;
}, () => []);

// npm run faucet:claim. `f` holds what claim() in claim-faucet.mjs has shown.
export const claimPanel = guard(function claimPanel(f, now) {
  const lines = [];
  const tone = f.kind === "paid" ? "good" : f.kind === "stopped" ? "bad" : "wait";
  lines.push(row("CLAIM", `try ${f.tries ?? 0}`, f.doing === "asking" ? [" | asking the faucet now", "wait"] : f.answer ? [` | last answer: ${f.answer}`, tone] : ""));
  if (f.doing === "waiting" && typeof f.nextAt === "number") {
    lines.push(row("NEXT", [`next try in ${span(f.nextAt - now)}, at ${hm(f.nextAt)}`, "wait"], f.asked ? ` | the faucet asked to wait ${span(f.asked * 1000)}` : "", f.kind === "queued" ? " | the claim is in the faucet's queue" : ""));
  }
  if (typeof f.deadline === "number") lines.push(row("TIME", `${span(f.deadline - now)} left of ${f.minutes} min`));
  const all = alldayRow(f.allday, now);
  if (all) lines.push(all);
  lines.push(row("CTRL+C", ["safe: it stops trying, and prints the last nonce sent", "good"]));
  return lines;
}, () => []);

// npm run allday, between its runs and claims. `f` holds what allday() in allday.mjs has shown.
// No panel until it has started (after its question).
export const alldayPanel = guard(function alldayPanel(f, now) {
  if (typeof f.end !== "number") return [];
  const lines = [];
  lines.push(row("ALL DAY", `${f.runs ? `${plural(f.runs, "run")} so far` : "no run yet"}`, ` | ${span(f.end - now)} left, until ${hm(f.end)}`));
  if (typeof f.claims === "number") lines.push(row("CLAIMS", `${f.claims} in the last 24 hours, at most ${f.most ?? 3}`, " | ", typeof f.slot === "number" && f.slot > now ? [`next slot at ${hm(f.slot)}`, "wait"] : ["a slot is free", "good"]));
  const until = typeof f.until === "number" ? ` in ${span(f.until - now)}, at ${hm(f.until)}` : "";
  const next = {
    pause: [`run ${(f.runs ?? 0) + 1} starts${until}`, null],
    "after-stop": [`run ${(f.runs ?? 0) + 1} starts${until}, after a run that stopped with nothing locked`, "wait"],
    slot: [`claims when the next slot opens${until}`, "wait"],
    rate: [`claims again${until}, as the faucet's rate limit allows`, "wait"],
    paused: [`settings.json says pause; it looks again${until}`, "wait"],
    starting: ["run 1 starts now", null],
  }[f.doing];
  if (next) lines.push(row("NEXT", next));
  lines.push(f.stopping ? row("CTRL+C", ["pressed: nothing new starts, and it stops", "wait"]) : row("CTRL+C", ["safe now: nothing new starts, and it stops", "good"]));
  return lines;
}, () => []);
