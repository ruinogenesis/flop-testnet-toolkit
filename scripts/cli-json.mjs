// Reading what FLOP's CLI prints with --json: one JSON object, on stdout
// when a command succeeds and on stderr when it fails. Other lines can come
// before it or after it on the same stream: the warnings of the CLI's release
// check, and the log lines of the polkadot library the CLI talks to FLOP's
// node with. That library can log a line as the CLI disconnects, after its
// result. Up to 0.4.13 the toolkit read from the first line that starts with
// { to the end of the text, so such a line after the object left it with no
// result at all, and a run took a session the chain had refused for one
// whose escrow might be locked.
//
// Text from outside reaches these streams as well: a miner's reply and its
// error texts, which FLOP's CLI prints inside the strings of its JSON (where
// they are escaped, so they can't start a line of their own), and the words of
// FLOP's node and of the release check in those warnings and log lines. So an
// object counts only where it stands on lines of its own: its { is the first
// character of a line, as FLOP's CLI prints its result, its closing } ends a
// line, the lines between parse as one object, and each of them is indented,
// as FLOP's CLI prints them (JSON.stringify with two spaces), so that lines
// printed before and after the CLI's own object can't wrap it into another.
// And the CLI's result is taken only when it is the one such object in all
// that the CLI printed. With none, or with more than one, the outcome is
// unknown, and npm run auto goes the careful way (see attempt in auto.mjs).
//
// What this can't tell: a log line carries the node's words as they came, and
// they can hold line breaks, so an object of the CLI's shape can stand on lines
// of its own in what the CLI printed without being the CLI's. Beside the CLI's
// own result that makes two objects, and so no result. So npm run auto takes
// nothing from a session's output before the CLI has ended, when its own
// result is there too, and takes an attempt for one that sent nothing, or for
// an open the chain refused, only when the wallet, read after the CLI has
// ended, agrees (see launch and attempt in auto.mjs).
//
// This file reads text only. It imports nothing and starts nothing.

const STARTS = /^\{/; // a line that can start an object: FLOP's CLI prints its result from the first column
const MOST_LINES = 50_000; // FLOP's CLI prints far fewer; output longer than this is not read
// Node's own report of a crash ends with this line. Then the CLI did not end
// the way it was written to, and whatever stands before it, which can carry
// text from outside, is not taken for its result.
const CRASH = /^Node\.js v\d/m;

// Where the object that starts at `from` (a {) ends: the index of its closing
// }, or -1. Strings are skipped, with their escapes. `budget` counts the
// characters looked at, so that no text can make this slow: once it is spent,
// it stops.
function closingBrace(text, from, budget) {
  let depth = 0;
  let inString = false;
  for (let i = from; i < text.length; i += 1) {
    if ((budget.left -= 1) < 0) return -1;
    const char = text[i];
    if (inString) {
      if (char === "\\") i += 1;
      else if (char === '"') inString = false;
      else if (char === "\n") return -1; // a string can't hold a raw line break
    } else if (char === '"') inString = true;
    else if (char === "{" || char === "[") depth += 1;
    else if (char === "}" || char === "]") {
      depth -= 1;
      if (depth === 0) return char === "}" ? i : -1;
      if (depth < 0) return -1;
    }
  }
  return -1;
}

// Every object in `text` that stands on lines of its own, in order, each as
// { value, from, to } with the offsets of its first and last character. Null
// when the text is too long or too tangled to look through: then nothing in it
// is taken for a result.
export function jsonObjects(text) {
  const all = String(text ?? "");
  const budget = { left: 8 * all.length + 65_536 };
  const found = [];
  let lines = 0;
  for (let start = 0; start <= all.length; ) {
    if ((lines += 1) > MOST_LINES) return null;
    const newline = all.indexOf("\n", start);
    const end = newline === -1 ? all.length : newline;
    const line = all.slice(start, end);
    let next = newline === -1 ? all.length + 1 : newline + 1;
    if (STARTS.test(line)) {
      const open = start + line.indexOf("{");
      const close = closingBrace(all, open, budget);
      if (budget.left < 0) return null;
      if (close !== -1) {
        // The rest of the line the object ends on has to be blank, and every line inside it indented.
        const after = all.indexOf("\n", close);
        const rest = all.slice(close + 1, after === -1 ? all.length : after);
        if (/^[ \t\r]*$/.test(rest) && !/\n[^ \t]/.test(all.slice(open, close))) {
          let value;
          try {
            value = JSON.parse(all.slice(open, close + 1));
          } catch {
            value = undefined;
          }
          if (value && typeof value === "object" && !Array.isArray(value)) {
            found.push({ value, from: open, to: close });
            next = after === -1 ? all.length + 1 : after + 1;
          }
        }
      }
    }
    start = next;
  }
  return found;
}

// The one object in `text` that stands on lines of its own, or undefined when
// there is none or more than one.
export function parseJson(text) {
  const found = jsonObjects(text);
  return found && found.length === 1 ? found[0].value : undefined;
}

// Whether Node reported a crash of the CLI in `stderr`.
export const crashed = (stderr) => CRASH.test(String(stderr ?? ""));

// The result of a command FLOP's CLI ran, from what it printed on `stdout` and
// `stderr`, or undefined when that can't be told. It has to be the one object
// standing on lines of its own in both streams together, and the CLI must not
// have crashed. On stderr, where FLOP's CLI prints only failures and where the
// log lines go, it counts only as a failure: "ok" false, and nothing about a
// cooperative settlement. So a session counts as settled only by what stood
// on stdout.
export function cliResult({ stdout, stderr } = {}) {
  if (crashed(stderr)) return undefined;
  const out = jsonObjects(stdout);
  const err = jsonObjects(stderr);
  if (out === null || err === null || out.length + err.length !== 1) return undefined;
  if (out.length === 1) return out[0].value;
  const value = err[0].value;
  return value.ok === false && !Object.hasOwn(value, "cooperative") ? value : undefined;
}
