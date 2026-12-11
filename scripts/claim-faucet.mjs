// Keeps trying FLOP's Testnet faucet politely until one claim is paid,
// following the CLI's own advice after every attempt.
//
//   npm run faucet:claim                       try for up to 120 minutes
//   npm run faucet:claim -- --minutes 300      try for longer (at most 720)
//   npm run faucet:claim -- --nonce <number>   start from the nonce FLOP's
//                                              CLI told you to retry with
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
import { readFileSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseEnv } from "node:util";
import { Keyring } from "@polkadot/keyring";
import { cryptoWaitReady } from "@polkadot/util-crypto";
import { chain, readAccount } from "./auto.mjs";

const launcher = fileURLToPath(new URL("./flop.mjs", import.meta.url));
const EVERY_SECONDS = 30; // shortest pause between attempts, before jitter
const QUEUED_SECONDS = 12; // pause before asking again about a claim the faucet holds in its queue, before jitter
const MAX_UNCLEAR_IN_A_ROW = 5; // failures with no faucet answer before giving up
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
// test passes its own. Resolves to the exit code.
export async function claim({ minutes, nonce, state = { tries: 0, lastSent: nonce }, attempt: ask = attempt, balance, sleep = pause, log = console.log, now = Date.now, random = Math.random }) {
  const deadline = now() + minutes * 60_000;
  const stamp = () => new Date(now()).toLocaleTimeString();
  let unclear = 0;
  try {
    let before = await balance(); // the balance before the first attempt
    log(`Trying FLOP's Testnet faucet for up to ${minutes} min${nonce ? `, starting with nonce ${nonce}` : ""}. Press Ctrl+C to stop.`);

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

      // Work out the next nonce exactly as the CLI advises.
      let why;
      if (/do not sign a new one/.test(next)) {
        nonce = String(result.nonce); // uncertain: only ever re-check this same claim
        why = waiting ? "not paid yet, asking again about the same claim" : "outcome uncertain, re-checking the same claim";
        unclear = 0;
      } else if (/without --nonce/.test(next)) {
        nonce = undefined; // nothing was paid; the CLI says to claim fresh
        why = "nothing paid, claiming fresh";
        unclear = 0;
      } else if (/--nonce (\d+)/.test(next)) {
        nonce = next.match(/--nonce (\d+)/)[1];
        why = "nothing paid";
        unclear = 0;
      } else if (result.retryable === true) {
        why = "faucet not open yet, nothing sent"; // keep the current nonce choice
        unclear = 0;
      } else if (result.status === undefined) {
        unclear += 1; // the faucet was not reached, so nothing was sent
        why = `faucet not reached (${unclear}/${MAX_UNCLEAR_IN_A_ROW})`;
        if (unclear >= MAX_UNCLEAR_IN_A_ROW) {
          finish(1, [`[${stamp()}] Attempt ${tries}: the faucet could not be reached ${unclear} times in a row. Stopping:`, message]);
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

      // FLOP's own wait comes first. A long wait (such as a cooldown) is kept
      // as given, plus a few seconds, so the next try is not too early.
      const advisedRaw = Number(result.retry_after_seconds ?? 0);
      const advised = Number.isFinite(advisedRaw) && advisedRaw > 0 ? advisedRaw : 0;
      // A claim in the queue is asked about again sooner: the faucet already has it.
      const every = waiting ? Math.max(QUEUED_SECONDS, advised) : EVERY_SECONDS;
      const waitMs =
        advised > EVERY_SECONDS
          ? Math.round(advised * 1000 + 5_000 + random() * 55_000)
          : Math.max(Math.round(every * 1000 * (0.8 + random() * 0.4)), advised > 0 ? advised * 1000 + 1_000 : 0); // never sooner than the faucet asked
      const left = deadline - now();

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
      log(`[${stamp()}] Attempt ${tries}: ${label}, ${why}. Next try in ${duration(waitMs / 1000)}.`);
      await sleep(waitMs);
    }
  } catch (end) {
    if (!(end instanceof Finished)) throw end;
    for (const line of end.lines) log(line);
    return end.code;
  }
}

async function main() {
  const minutes = option("--minutes", 120, 1, 720);
  const nonce = nonceOption(); // undefined: the CLI picks a fresh nonce and checks the faucet is open first
  const state = { tries: 0, lastSent: nonce };
  process.on("SIGINT", () => {
    console.log(`\nStopped by you after ${state.tries} attempt(s).`);
    if (state.lastSent) {
      console.log(`Last nonce sent: ${state.lastSent}. To see whether a payment arrived: ${npm} run balance`);
      console.log("To check that attempt with the faucet, without claiming again:");
      console.log(`  ${npm} run flop -- --wallet --network testnet faucet request --nonce ${state.lastSent}`);
    }
    process.exit(130);
  });
  const address = await walletAddress();
  process.exit(await claim({ minutes, nonce, state, balance: () => balanceOf(address) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
