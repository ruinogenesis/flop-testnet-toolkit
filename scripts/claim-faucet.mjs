// Keeps trying FLOP's Testnet faucet politely until one claim is paid,
// following the CLI's own advice after every attempt.
//
//   npm run faucet:claim                       try for up to 360 minutes
//   npm run faucet:claim -- --minutes 720      try for longer (at most 720)
//   npm run faucet:claim -- --nonce <number>   start from the nonce FLOP's
//                                              CLI told you to retry with
//   npm run faucet:claim -- --plain            no colours and no panel at the
//                                              bottom of the window (see display.mjs)
//
// Stop it any time with Ctrl+C. It never claims twice: after an uncertain
// result it only re-checks that same claim, as FLOP's CLI instructs.
//
// Since CLI 0.11.2 a claim goes into the faucet's queue for agents: the faucet
// answers with a receipt and FLOP's CLI asks about it for up to 30 seconds.
// A claim still waiting then is reported as "may be in flight", and this asks
// again about that same claim (same nonce) until it is paid or refused.
//
// The faucet pays from a queue, so a payment can arrive some time after the
// faucet's last answer, or after an answer that never came back. Before every
// attempt this therefore reads the wallet's balance from FLOP's public node,
// and stops as soon as a payment has arrived, without asking the faucet again.

import { spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { chain, localDay, readAccount } from "./auto.mjs";
import { claimPanel, screenText, startDisplay, takeAlldayFacts } from "./display.mjs";
import { takeLock } from "./lock.mjs";

const launcher = fileURLToPath(new URL("./flop.mjs", import.meta.url));
// The pauses between attempts, in seconds. A wait the faucet names is always
// kept: no attempt is made sooner than it asked, and none much later.
const EVERY_SECONDS = 30; // before re-checking a claim whose outcome is uncertain, before jitter
const QUEUED_SECONDS = 12; // before asking again about a claim the faucet holds in its queue, before jitter
const REFUSED_SECONDS = 20; // the shortest after a claim the faucet turned away
const UNSENT_SECONDS = [12, 12, 30, 60, 120, 300]; // after tries that sent no claim, in a row, before jitter
const CLOSED_SECONDS = [60, 60, 120, 300]; // the same while the faucet says it is not paying
const TALLY_EVERY = 25; // attempts between two lines that sum up the answers so far
const MAX_STRANGE_IN_A_ROW = 5; // attempts that end before the faucet is asked, for no known reason, before giving up
const SMALLEST_GRANT = 0.9; // FLOP: a rise of this much or more is a payment (the smallest grant is 1 FLOP)

// Whether a payment arrived between two readings of the balance. `before` and
// `after` are in FLOP, or null when one could not be read.
export const arrived = (before, after) => before !== null && after !== null && after - before >= SMALLEST_GRANT;

// Whether the CLI's answer says the faucet took the claim into its queue and
// had not paid it yet when the CLI stopped asking: the faucet's last answer
// was 202, or the SDK's own words for a receipt that is still waiting or
// whose state could not be read.
export const queued = (result) =>
  result?.code === "FAUCET_OUTCOME_UNKNOWN" &&
  (result.status === 202 || result.reason === "grant_pending" || /grant still pending/i.test(String(result.message ?? "")));

// What the faucet or FLOP's CLI said, from the CLI's message: the part before
// its advice, without the note the CLI adds in brackets. It comes from the
// network, so it is cut to one short line of plain characters, anything
// shaped like an IP address is masked, and an error page is not shown at all.
export function said(message, max = 200) {
  let text = String(message ?? "").split(" Next: ")[0];
  if (/<\s*(?:!doctype|html|head|body|title|script)\b/i.test(text)) return "an error page from the faucet's gateway (not shown)";
  text = text
    .replace(/\s*\(nonce [^)]*\)\.?\s*$/i, "")
    .replace(/^(?:Error: )?Faucet request failed: /, "")
    .replace(/^Error: /, "")
    .replace(/[^\x20-\x7E]+/g, " ")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, "[address]")
    .replace(/\b(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}\b/gi, "[address]")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 3)}...` : text;
}

// The answers of a run so far, as one line. `tally` counts them by kind.
export function tallyLine(tries, tally) {
  const parts = [
    [tally.door, "turned away at the faucet's door"],
    [tally.full, "refused with the faucet's queue full"],
    [tally.unsent, "sent no claim"],
    [tally.closed, "while the faucet was not paying"],
    [tally.queued, "with the claim in the queue"],
    [tally.uncertain, "with an uncertain outcome"],
    [tally.other, "refused for another reason"],
  ].filter(([count]) => count > 0).map(([count, what]) => `${count} ${what}`);
  return `  So far: ${tries} attempt${tries === 1 ? "" : "s"}${parts.length ? `. ${parts.join(", ")}.` : "."}`;
}
const newTally = () => ({ door: 0, full: 0, unsent: 0, closed: 0, queued: 0, uncertain: 0, other: 0 });

function option(name, fallback, min, max) {
  const at = process.argv.indexOf(name);
  if (at < 0) return fallback;
  const value = Number(process.argv[at + 1]);
  if (!Number.isFinite(value) || value < min || value > max) {
    console.error(`${name} must be a number from ${min} to ${max}.`);
    process.exit(1);
  }
  return value;
}

// A nonce is only ever digits; anything else is refused before it reaches the CLI.
function nonceOption() {
  const at = process.argv.indexOf("--nonce");
  if (at < 0) return undefined;
  const value = String(process.argv[at + 1] ?? "");
  if (!/^\d{1,20}$/.test(value)) {
    console.error("--nonce must be the number FLOP's CLI printed, digits only.");
    process.exit(1);
  }
  return value;
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const pause = (ms) => new Promise((done) => setTimeout(done, ms));
const when = (ms) =>
  new Date(ms).toLocaleString(undefined, { weekday: "short", hour: "2-digit", minute: "2-digit" });

function duration(seconds) {
  if (seconds < 90) return `${Math.round(seconds)} s`;
  const total = Math.ceil(seconds / 60);
  const h = Math.floor(total / 60);
  const m = total % 60;
  return h ? `${h} h ${m} min` : `${m} min`;
}

// The CLI prints one JSON object (with --json), possibly after warning lines.
function parseJson(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (!lines[i].trimStart().startsWith("{")) continue;
    try {
      return JSON.parse(lines.slice(i).join("\n"));
    } catch {
      // Not the start of the object; keep looking.
    }
  }
  return undefined;
}

// One request to the faucet through FLOP's CLI. `extra` is for tests only: more options for the CLI.
export function attempt(nonce, extra = []) {
  const args = [launcher, "--wallet", "--network", "testnet", "faucet", "request", "--json", ...extra];
  if (nonce !== undefined) args.push("--nonce", nonce);
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  const paid = run.status === 0;
  return {
    paid,
    result: paid ? parseJson(run.stdout) : parseJson(run.stderr),
    text: `${run.stdout ?? ""}\n${run.stderr ?? ""}`.trim(),
  };
}

// Ends a run from anywhere inside claim(): the lines to print and the exit code.
class Finished extends Error {
  constructor(code, lines) {
    super("finished");
    this.code = code;
    this.lines = lines;
  }
}
function finish(code, lines) {
  throw new Finished(code, lines);
}

// The wallet's public address, read from the wallet file without its password.
// null if it can't be read: the claim itself then reports what is wrong.
async function walletAddress() {
  try {
    const settings = parseEnv(readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8"));
    await cryptoWaitReady();
    return new Keyring({ ss58Format: 42 }).addFromJson(JSON.parse(readFileSync(settings.FLOP_KEYSTORE.trim(), "utf8"))).address;
  } catch {
    return null;
  }
}

// The wallet's balance in FLOP from FLOP's public node, or null if it can't be read in 15 seconds.
export async function balanceOf(address) {
  if (!address) return null;
  const node = chain();
  let timer;
  try {
    const late = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error("no answer")), 15_000);
    });
    return (await Promise.race([readAccount(node, address), late])).free;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    node.close();
  }
}

// One run: keeps trying until a claim is paid, a payment shows up in the
// balance, the time is up, or something needs your attention. `state` holds
// the count of attempts and the last nonce sent, for the Ctrl+C message.
// `attempt` asks the faucet once and `balance` reads the wallet's balance (or
// null); they, `sleep`, `log`, `now` and `random` are the real ones unless a
// test passes its own. `show(facts)`, if given, tells the terminal display
// what is going on (facts() is called only then): it only reads, and nothing
// here depends on it. Resolves to the exit code.
export async function claim({ minutes, nonce, state = { tries: 0, lastSent: nonce }, attempt: ask = attempt, balance, sleep = pause, log = console.log, now = Date.now, random = Math.random, show }) {
  const deadline = now() + minutes * 60_000;
  const tell = (facts) => {
    if (!show) return;
    try {
      show(facts());
    } catch {}
  };
  const stamp = () => new Date(now()).toLocaleTimeString();
  state.tally ??= newTally();
  const heard = new Set(); // the faucet's answers already printed
  let idle = 0; // attempts in a row that sent no claim
  let strange = 0; // attempts in a row where FLOP's CLI ended early for a reason not known here
  try {
    let before = await balance(); // the balance before the first attempt
    log(`Trying FLOP's Testnet faucet for up to ${minutes} min${nonce ? `, starting with nonce ${nonce}` : ""}. Press Ctrl+C to stop.`);
    tell(() => ({ doing: "start", tries: state.tries, deadline, minutes }));

    while (true) {
      // A payment that arrived since the last attempt ends the run here.
      if (state.tries > 0 || before === null) {
        const after = await balance();
        if (arrived(before, after)) {
          finish(0, [`[${stamp()}] The faucet's payment has arrived: the balance went from ${before.toFixed(2)} to ${after.toFixed(2)} FLOP. Nothing more is requested.`]);
        }
        if (before === null) before = after;
      }
      state.tries += 1;
      const tries = state.tries;
      tell(() => ({ doing: "asking", tries }));
      const { paid, result, text } = await ask(nonce);

      if (paid && result) {
        finish(0, [
          `[${stamp()}] Attempt ${tries}: claim paid, ${result.amount} FLOP. Transfer: ${result.transfer}${result.finalized ? " (final)" : ""}.`,
          `  tx_hash: ${result.tx_hash}`,
          `  nonce:   ${result.nonce}`,
          ...(result.next ? [`  next:    ${result.next}`] : []),
        ]);
      }
      if (!result) {
        finish(1, [`[${stamp()}] Attempt ${tries}: unexpected output, stopping. The output was:`, text]);
      }

      if (result.nonce) state.lastSent = String(result.nonce);
      const next = String(result.next ?? "");
      const message = String(result.message ?? "");
      const waiting = queued(result);
      const label = waiting ? "claim in the faucet's queue" : [result.code, result.reason].filter(Boolean).join(" / ") || "no code";

      // Stop for anything a retry cannot fix or that needs your attention.
      if (/genesis|not the signer|does not offer/i.test(message)) {
        finish(1, [`[${stamp()}] Attempt ${tries}: ${label}. Stopping, because this needs checking:`, message]);
      }
      if (result.next_eligible_at) {
        finish(1, [`[${stamp()}] Attempt ${tries}: this wallet has reached the faucet's limit for one wallet in 24 hours. It can claim again at ${result.next_eligible_at}.`]);
      }

      // What kind of answer this is, and the next nonce exactly as the CLI advises.
      //   queued, uncertain  the faucet may hold the claim: only that same claim is asked about again
      //   door, full         the claim was sent and turned away, before the faucet's queue or by it
      //   unsent             no claim was sent: the CLI could not read the faucet's status first
      //   closed             no claim was sent: the faucet says it is not paying right now
      const advisedNonce = next.match(/--nonce (\d+)/)?.[1];
      let kind;
      let why;
      if (/do not sign a new one/.test(next)) {
        nonce = String(result.nonce); // uncertain: only ever re-check this same claim
        kind = waiting ? "queued" : "uncertain";
        why = waiting ? "not paid yet, asking again about the same claim" : "outcome uncertain, re-checking the same claim";
      } else if (/without --nonce/.test(next)) {
        nonce = undefined; // nothing was paid; the CLI says to claim fresh
        kind = "other";
        why = "nothing paid, claiming fresh";
      } else if (result.faucet_status !== undefined) {
        if (advisedNonce) nonce = advisedNonce;
        kind = "closed";
        why = "the faucet is not paying right now, no claim sent";
      } else if (/nothing was sent to the faucet/i.test(next) || /release check unavailable/i.test(message)) {
        if (advisedNonce) nonce = advisedNonce;
        kind = "unsent";
        why = /release check/i.test(message) ? "no claim sent, FLOP's CLI could not reach flop.network" : "no claim sent, the faucet's status could not be read";
      } else if (advisedNonce) {
        nonce = advisedNonce;
        kind = /edge did not forward/i.test(next) ? "door" : result.reason === "faucet_busy" ? "full" : "other";
        why = kind === "door" ? "turned away at the faucet's door, nothing paid" : kind === "full" ? "the faucet's queue was full, nothing paid" : "nothing paid";
      } else if (result.retryable === true) {
        kind = "other"; // keep the current nonce choice
        why = "nothing paid";
      } else if (result.status === undefined) {
        // FLOP's CLI ended before it asked the faucet, for a reason this script
        // doesn't know. It may pass, or it may be the wallet settings: a few tries, then stop.
        strange += 1;
        kind = "unsent";
        why = `FLOP's CLI did not get to the faucet (${strange}/${MAX_STRANGE_IN_A_ROW})`;
        if (strange >= MAX_STRANGE_IN_A_ROW) {
          finish(1, [`[${stamp()}] Attempt ${tries}: FLOP's CLI did not get to the faucet ${strange} times in a row. Stopping:`, message]);
        }
      } else {
        finish(1, [
          `[${stamp()}] Attempt ${tries}: ${label}. The faucet refused the request, stopping:`,
          message,
          // The faucet refills a wallet only after it has paid miners since its last grant.
          ...(/spend/i.test(String(result.reason ?? ""))
            ? [`  The faucet refills a wallet once a session of its own has settled since its last grant. Run one (${npm} run auto), then claim again.`]
            : []),
        ]);
      }
      state.tally[kind] += 1;
      idle = kind === "unsent" || kind === "closed" ? idle + 1 : 0;
      if (!/^FLOP's CLI did not get/.test(why)) strange = 0;

      // How long to wait. The faucet's own wait always stands: the next try
      // comes a few seconds after it, never before. Without one, or with a
      // shorter one, the pause depends on the kind of answer. A try that sent
      // no claim is repeated soon, then less often while that goes on.
      const advisedRaw = Number(result.retry_after_seconds ?? 0);
      const advised = Number.isFinite(advisedRaw) && advisedRaw > 0 ? advisedRaw : 0;
      const draw = random();
      const spread = 0.8 + draw * 0.4;
      const steps = kind === "closed" ? CLOSED_SECONDS : UNSENT_SECONDS;
      const own =
        kind === "queued" ? QUEUED_SECONDS * spread
        : kind === "uncertain" ? EVERY_SECONDS * spread
        : kind === "unsent" || kind === "closed" ? steps[Math.min(idle, steps.length) - 1] * spread
        : REFUSED_SECONDS + 1 + draw * 4;
      const waitMs = Math.round(Math.max(own, advised > 0 ? advised + 1 + draw * 4 : 0) * 1000);
      const left = deadline - now();
      const asked = advised > 0 && kind !== "queued" ? ` (the faucet asks to wait ${duration(advised)})` : "";

      if (advised * 1000 > left) {
        const cooldown = /cooldown/i.test(String(result.reason ?? ""));
        const rerun = [npm, "run", "faucet:claim", "--", ...(nonce ? ["--nonce", nonce] : []), "--minutes", "720"].join(" ");
        finish(1, [
          `[${stamp()}] Attempt ${tries}: ${label}, ${why}.`,
          cooldown
            ? `  The faucet asks this wallet to wait. It can claim again in ${duration(advised)}, at about ${when(now() + advised * 1000)}.`
            : `  FLOP asks to wait ${duration(advised)} (until about ${when(now() + advised * 1000)}), longer than this run has left.`,
          `  After that time, run:`,
          `    ${rerun}`,
        ]);
      }
      if (waitMs > left) {
        finish(1, [
          `[${stamp()}] Attempt ${tries}: ${label}, ${why}. Time is up after ${minutes} min.`,
          ...(next ? [`  FLOP's advice: ${next}`] : []),
          ...(nonce ? [`  To carry on from here: ${npm} run faucet:claim -- --nonce ${nonce} --minutes 720`] : []),
        ]);
      }
      tell(() => ({ doing: "waiting", tries, kind, answer: why, nextAt: now() + waitMs, asked: advised > 0 && kind !== "queued" ? advised : 0 }));
      log(`[${stamp()}] Attempt ${tries}: ${label}, ${why}${asked}. Next try in ${duration(waitMs / 1000)}.`);
      // The faucet's own words, the first time each is seen.
      const words = kind === "queued" ? "" : said(message);
      if (words && !heard.has(words) && heard.size < 20) {
        heard.add(words);
        log(`  The answer was: ${words}`);
      }
      if (idle === 5) log("  Five attempts in a row sent no claim. If this goes on, check this PC's internet connection. Still trying, less often.");
      if (tries % TALLY_EVERY === 0) log(tallyLine(tries, state.tally));
      await sleep(waitMs);
    }
  } catch (end) {
    if (!(end instanceof Finished)) throw end;
    for (const line of end.lines) log(line);
    if (end.code !== 0 && state.tries >= 3) log(tallyLine(state.tries, state.tally));
    return end.code;
  }
}

// Prints a line and adds it to a log file, each of its lines with the date on
// this PC's clock. The helper's lines go to claim.log beside auto.log this
// way: a PowerShell transcript of a night turned out to hold none of them.
export function logTo(file, print = console.log, now = Date.now) {
  return (line) => {
    print(line);
    try {
      const dated = String(line).split("\n").filter((part) => part.trim()).map((part) => `${localDay(now())} ${part}`);
      if (dated.length) appendFileSync(file, `${dated.join("\n")}\n`);
    } catch {}
  };
}

async function main() {
  // Colours and the panel, only in a terminal (see display.mjs). Null when off: then nothing changes.
  const display = startDisplay();
  // What npm run allday tells this claim for its panel, read once and taken out
  // of the environment before FLOP's CLI is started: it never reaches it.
  const fromAllday = takeAlldayFacts();
  const minutes = option("--minutes", 360, 1, 720);
  const nonce = nonceOption(); // undefined: the CLI picks a fresh nonce and checks the faucet is open first
  // One command at a time (see lock.mjs).
  const lock = takeLock("faucet:claim", { log: (line) => console.log(line) });
  if (lock.held) {
    console.error(lock.message);
    process.exit(1);
  }
  process.on("exit", lock.release);
  const state = { tries: 0, lastSent: nonce, tally: newTally() };
  // With the display on, the faucet's answers reach the terminal with their
  // control characters shown as ? (see display.mjs); claim.log gets them as they came.
  const log = logTo(fileURLToPath(new URL("../claim.log", import.meta.url)), display ? (line) => console.log(screenText(line)) : undefined);
  // What the panel shows. A try holds up this process until FLOP's CLI has
  // answered, so the panel is drawn at once before it.
  const facts = { minutes, allday: fromAllday };
  display?.setPanel((at) => claimPanel(facts, at));
  const show = display
    ? (update) => {
        Object.assign(facts, update);
        display.update({ atOnce: update.doing === "asking" });
      }
    : undefined;
  process.on("SIGINT", () => {
    log(`\nStopped by you after ${state.tries} attempt(s).`);
    if (state.tries >= 3) log(tallyLine(state.tries, state.tally));
    if (state.lastSent) {
      log(`Last nonce sent: ${state.lastSent}. To see whether a payment arrived: ${npm} run balance`);
      log("To check that attempt with the faucet, without claiming again:");
      log(`  ${npm} run flop -- --wallet --network testnet faucet request --nonce ${state.lastSent}`);
    }
    process.exit(130);
  });
  const address = await walletAddress();
  process.exit(await claim({ minutes, nonce, state, log, balance: () => balanceOf(address), show }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
