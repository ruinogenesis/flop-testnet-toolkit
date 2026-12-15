// Plays a short made-up run through the terminal display, so that you can see
// the colours and the panel at the bottom of the window without a wallet: a
// search for miners, a wait for the fee level, a session that settles, one
// that fails with its escrow back, one whose channel stays locked, a claim
// that waits at the faucet, and Ctrl+C.
//
//   npm run ui:demo
//   npm run ui:demo -- --fast    the same without the pauses
//
// Everything in it is invented: the miners, the model, the channels and every
// figure. It contacts nothing, reads no .env and no wallet file, writes no
// file and spends nothing. Its lines are the toolkit's own wording, so the
// colours are the ones a real run gets. With the display off (output to a
// pipe or a file, --plain, FLOP_TOOLKIT_PLAIN=1, TERM=dumb or NODE_ENV=test)
// it prints the lines alone.

import { alldayPanel, autoPanel, claimPanel, startDisplay } from "./display.mjs";

const fast = process.argv.includes("--fast");
const display = startDisplay();
const realStart = Date.now();
let t = realStart; // the demo's own clock, which runs faster than the real one

const stamp = () => `[${new Date(t).toLocaleTimeString("en-GB", { hour12: false })}]`;
const say = (line) => console.log(`${stamp()} ${line}`);
const plain = (line) => console.log(line);
// Waits `realMs` (none with --fast) while the demo's clock moves on by `demoMs`.
async function pass(realMs, demoMs = realMs) {
  const steps = fast ? 1 : Math.max(1, Math.round(realMs / 100));
  for (let i = 0; i < steps; i += 1) {
    if (!fast) await new Promise((done) => setTimeout(done, realMs / steps));
    t += demoMs / steps;
    display?.update();
  }
}

process.on("SIGINT", () => {
  console.log("\nDemo stopped by Ctrl+C. Nothing was contacted or spent.");
  process.exit(130);
});

const MIN = 60_000;
const end = t + 23 * 60 * MIN;
const runFacts = { doing: "start", deadline: t + 3 * 60 * MIN, allday: { run: 1, end, claims: 0, most: 3, slot: null, next: "a claim if the balance is spent, else the next run" } };
let sessionRunning = false;

plain("flop-testnet-toolkit display demo: a made-up run. Every name and figure below is invented; nothing is contacted, read or spent.");
if (!display) plain("The display is off here, so only the lines are shown. In a terminal the panel stays at the bottom of the window.");
plain("");

// ---- npm run auto, under npm run allday ----
display?.setPanel(() => autoPanel({ ...runFacts, sessionRunning }, t));
const show = (facts) => {
  Object.assign(runFacts, facts);
  display?.update();
};
say("flop-testnet-toolkit auto-session");
show({ doing: "node" });
await pass(1200);
show({ doing: "history", level: 44, balance: 42 });
say("Fee level now: 44x. Reading the last 3 hours of fee levels (about 20 s)...");
await pass(1500, 20_000);
say("  typical 41x, lowest 18x, highest 77x");
show({ doing: "search" });
say("Looking for miners whose signed offers ask 9.99 FLOP or less (the most this balance could lock at a deep dip)...");
await pass(2000, 40_000);
say("  3 listed, 3 asking 9.99 FLOP or less, 3 of the 3 checked have a good record, 3 proved live");
say("  demo-miner-1: FLOP's CLI sees 4 unused offers (answered in 6.0 s)");

const watching = { doing: "watch", target: 30, ready: 3, balance: 42, kept: 0.95, settled: 0, settledFlop: 0, failed: 0, failCost: 0, refused: 0, locked: 0 };
let lowest = Infinity;
async function watchLevels(levels) {
  let previous = null;
  for (const level of levels) {
    lowest = Math.min(lowest, level);
    show({ ...watching, level, lowest, trend: previous === null ? null : level > previous ? "rising" : level < previous ? "falling" : "steady" });
    previous = level;
    await pass(700, 15_000);
  }
}
say("Watching. Leave this window open. Ctrl+C stops it; nothing is spent until it says a session is starting.");
await watchLevels([44, 46, 41, 38]);
say("fee level 38x | goes at 30x or lower | lowest seen 38x | 3 miners ready | 178 min left");
await watchLevels([35, 33, 31, 29]);

// A session that settles.
async function session(n, miner, amount, demoMs) {
  sessionRunning = true;
  say(`SESSION STARTING at fee level 29x: ${amount.toFixed(2)} FLOP to ${miner} (demo/model-8b), with a short question. Session ${n} of up to 3.`);
  say("Do not press Ctrl+C or close this window until it prints the result. That can take 25 minutes if the miner fails.");
  show({ doing: "session", session: { n, most: 3, miner, slug: "demo/model-8b", amount, since: t, longest: 25 } });
  await pass(4000, demoMs);
  sessionRunning = false;
  show({ doing: "result" });
}
await session(1, "demo-miner-1", 1.11, 3 * MIN);
say("The open landed 9 s after starting, at a fee level near 29x.");
say("SETTLED. The 1.11 FLOP session was verified and paid out on-chain. Fee paid: 0.35 FLOP. Balance now 40.54 FLOP.");
say("FLOPScan shows 123,456 G_n of verified compute for this session.");
Object.assign(watching, { balance: 40.54, settled: 1, settledFlop: 1.11 });
say("Session 1 of up to 3 is done. Nothing is locked until it says a session is starting.");
await watchLevels([33, 31, 29]);

// A session that fails, with its escrow back.
await session(2, "demo-miner-2", 2.22, 25 * MIN);
say("The session with demo-miner-2 failed (SESSION_FAILED: the demo miner did not answer).");
say("FLOPScan shows channel 0xDEMO-CHANNEL-2 as timedout.");
say("Nothing is locked: the escrow of 2.22 FLOP is back in the wallet. It cost 0.77 FLOP in fees. Balance now 39.77 FLOP.");
Object.assign(watching, { balance: 39.77, failed: 1, failCost: 0.77 });
say("demo-miner-2 is left out for the rest of this run. Looking at the next miner.");
await watchLevels([31, 30]);

// A session whose channel stays locked.
await session(3, "demo-miner-3", 3.33, 2 * MIN);
say("FLOP's CLI ended before this session's outcome was known (no code: demo: the connection to the node dropped).");
say("FLOPScan shows channel 0xDEMO-CHANNEL-3 as open. The escrow of 3.33 FLOP is locked in it, not lost: the miner can still settle the session, and the escrow comes back if the channel is timed out.");
say("Watching the channel for up to about 50 minutes from its open (its 1200 blocks, and 300 more). Nothing else is opened meanwhile.");
for (let blocks = 1460; blocks > 0; blocks -= 365) {
  show({ doing: "channel-watch", channel: "0xDEMO-CHANNEL-3", blocks, minutes: Math.ceil((blocks * 2) / 60), locked: 3.33 });
  await pass(1500, 12 * MIN);
}
say("The channel is still open, about 1200 blocks after its open. Still watching.");
show({ doing: "result" });
say("The session did NOT settle (demo: the channel stayed open).");
say("The escrow of 3.33 FLOP has not come back yet. It is locked in channel 0xDEMO-CHANNEL-3, not lost: it returns when the channel is refunded.");
say("Stopping here so you can look before anything else is spent.");
await pass(2000, 5_000);

// ---- npm run allday, between steps, then the claim it starts ----
const dayFacts = { doing: "claim", runs: 1, end, claims: 0, most: 3, slot: t };
let stopping = false;
display?.setPanel(() => alldayPanel({ ...dayFacts, stopping }, t));
say("The balance is spent. Claiming from the faucet: npm run faucet:claim. Claim 1 of at most 3 in 24 hours.");
await pass(1500, 10_000);

const claimFacts = { minutes: 360, deadline: t + 360 * MIN, tries: 0, allday: { run: null, end, claims: 1, most: 3, slot: null, next: "the next run" } };
display?.setPanel(() => claimPanel(claimFacts, t));
const claimStamp = () => `[${new Date(t).toLocaleTimeString()}]`;
plain("Trying FLOP's Testnet faucet for up to 360 min. Press Ctrl+C to stop.");
async function tryOnce(tries, line, facts, waitMs) {
  Object.assign(claimFacts, { doing: "asking", tries });
  display?.update();
  await pass(1200, 8_000);
  if (!facts) return;
  Object.assign(claimFacts, { doing: "waiting", ...facts, nextAt: t + waitMs });
  plain(`${claimStamp()} Attempt ${tries}: ${line}`);
  await pass(Math.min(5000, waitMs / 5), waitMs);
}
await tryOnce(1, "no code, turned away at the faucet's door, nothing paid (the faucet asks to wait 20 s). Next try in 23 s.", { kind: "door", answer: "turned away at the faucet's door, nothing paid", asked: 20 }, 23_000);
plain("  The answer was: The claim queue is full. This attempt did not reach the faucet. (demo)");
await tryOnce(2, "claim in the faucet's queue, not paid yet, asking again about the same claim. Next try in 12 s.", { kind: "queued", answer: "not paid yet, asking again about the same claim", asked: 0 }, 12_000);
await tryOnce(3, null, null, 0);
plain(`${claimStamp()} Attempt 3: claim paid, 10 FLOP. Transfer: included (final).`);
await pass(1500, 5_000);

display?.setPanel(() => alldayPanel({ ...dayFacts, stopping }, t));
Object.assign(dayFacts, { doing: "pause", claims: 1, until: t + 4 * MIN });
say("The claim was paid. The next run starts after a pause.");
await pass(3000, 30_000);
stopping = true;
say("Ctrl+C: nothing new starts. If a run or a claim is going, it is left to end by itself, and then this stops.");
await pass(1500, 2_000);
say("Stopped by Ctrl+C. No run or claim was started after it.");
plain("");
plain(`Demo finished in ${Math.round((Date.now() - realStart) / 1000)} s. Nothing was contacted, read or spent.`);
process.exit(0);
